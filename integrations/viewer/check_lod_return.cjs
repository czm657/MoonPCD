'use strict';
// Offline regression against a built viewer. Node 20+; no browser or external data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const viewer = process.argv[2] || process.env.LOD_VIEWER ||
  path.join(__dirname, '../../_build/moonpcd-viewer.html');
const html = fs.readFileSync(viewer, 'utf8');
const section = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a) + a.length));
const decoder = Function('const exports={};' +
  html.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1] + ';return exports;')();
const getters = Function('return ' + html.match(/const getters = (\{[^}]*\})/)[1])();
const start = Function('self', 'navigator', 'decoder', 'getters',
  section('function cameraProjection(', 'function inEditBox(') +
  section('function lodScore(', 'function lodWheelDelay(') + '\nrunLodWorker(decoder, getters);');
const camera = {width:480, height:300, normal:{center:[0,0,0], magnitude:1, span:2},
  size:2.4, pixel:2.4, mode:'depth', enhance:false, refine:true,
  view:{yaw:0, pitch:Math.PI / 2, zoom:4, panX:0, panY:0}};
const A = camera, B = {...A, view:{...A.view, zoom:5}};
const hash = b => createHash('sha256').update(b).digest('hex');
function fixture(tag, wide) {
  const n = wide ? 360013 : 1048577, stride = wide ? 48 : 18;
  const head = Buffer.from(['VERSION .7','FIELDS tag z y x extra','SIZE 1 4 4 8 1','TYPE U F F F U',
    'COUNT 1 1 1 1 ' + (stride - 17),'WIDTH ' + n,'HEIGHT 1','POINTS ' + n,'DATA binary',''].join('\n'));
  const buf = Buffer.alloc(head.length + n * stride);
  head.copy(buf);
  for (let i = 0; i < n; i++) {
    const j = head.length + stride * i;
    buf[j] = tag;
    buf.writeFloatLE(-0, j + 1);
    buf.writeFloatLE(i < 2 ? i * 2 - 1 : (i % 64 - 32) / 512, j + 5);
    buf.writeDoubleLE(i < 2 ? i * 2 - 1 : ((i >> 6) % 64 - 32) / 512, j + 9);
    buf[j + stride - 1] = i % 253;
  }
  return {buf, stride, start:head.length};
}
async function run(wide) {
  let latest, mode, released, readBytes = 0, calls = 0, id = 0, previous;
  const self = {postMessage(m, transfer) { latest = structuredClone(m, {transfer:transfer || []}); }};
  start(self, {hardwareConcurrency:1}, decoder, getters);
  const send = data => self.onmessage({data});
  // Inject faults only in this synthetic source. Leave all built-in prototypes intact.
  class Input extends File {
    slice(lo, hi) {
      const blob = super.slice(lo, hi);
      return {async arrayBuffer() {
        const fault = mode; mode = '';
        readBytes += hi - lo; calls++;
        if (fault === 'wait') await new Promise(r => { released = r; });
        if (fault === 'error') throw Error('injected failure');
        const bytes = await blob.arrayBuffer();
        if (fault === 'short') return bytes.slice(0, -1);
        if (fault === 'changed') new Uint8Array(bytes)[0] ^= 1;
        return bytes;
      }};
    }
  }
  let src;
  async function open(tag) {
    src = fixture(tag, wide);
    await send({file:new Input([src.buf], 'same.pcd', {lastModified:7})});
    assert.equal(latest.kind, 'ready', latest.error);
    assert(latest.diskRefine && !latest.cacheBytes);
    assert.equal(latest.readBytes, 65536 + 2 * (src.buf.length - src.start));
  }
  async function view(pose, expected, fault = '') {
    mode = fault; calls = readBytes = 0;
    const pending = send({id:++id, previous, camera:pose});
    if (fault === 'wait') {
      assert(released);
      await send({cancel:id});
      released();
    }
    await pending;
    if (expected === 'cancel') return assert.equal(latest.kind, 'cancelled');
    assert.equal(latest.kind, 'view', latest.error);
    assert.equal(latest.id, id);
    assert.equal(latest.extraReadBytes, readBytes);
    assert(readBytes <= 16 * 1024 ** 2 && calls <= 64);
    if (expected !== 'reject') previous = id;
    if (expected === 'error') {
      assert(latest.warning && !latest.added);
      assert(readBytes <= 64 * src.stride);
      return;
    }
    assert(!latest.warning);
    if (expected === 'off') return assert.equal(readBytes, 0);
    if (expected === 'hit') assert(readBytes > 0 && readBytes === calls * src.stride);
    else assert(readBytes > 1024 * 1024);
    const {indexes, bytes, added} = latest;
    assert(added > 0 && indexes.length <= 65000);
    for (let i = 0; i < indexes.length; i++) {
      assert(!i || indexes[i] > indexes[i - 1]);
      const p = src.start + indexes[i] * src.stride;
      assert.equal(src.buf.compare(bytes, i * src.stride, (i + 1) * src.stride, p, p + src.stride), 0);
    }
    const result = [hash(indexes), hash(bytes), added];
    // The UI's copy must not be the worker's history.
    bytes.fill(0); indexes.fill(0);
    return result;
  }
  await open(12);
  const a = await view(A, 'miss'), b = await view(B, 'miss');
  assert.deepEqual(await view(A, wide ? 'miss' : 'hit'), a);
  if (wide) return;
  assert.deepEqual(await view(B, 'hit'), b);
  await view({...A, view:{...A.view, panX:1e-12}}, 'miss');
  await view({...A, width:A.width + 1}, 'miss');
  await view(B, 'miss');
  await view({...A, mode:'raw'}, 'miss');
  await view(B, 'miss');
  await view({...A, size:2.41}, 'miss');
  await view(B, 'miss');
  await view({...A, refine:false}, 'off');
  await view(A, 'miss'); await view(B, 'reject');
  await view(A, 'miss'); await view(B, 'miss');
  await view(A, 'cancel', 'wait');
  for (const fault of ['short', 'error', 'changed']) {
    assert.deepEqual(await view(A, 'miss'), a);
    assert.deepEqual(await view(B, 'miss'), b);
    await view(A, 'error', fault);
  }
  await view(A, 'miss'); await view(B, 'miss');
  await open(99);
  const newer = await view(A, 'miss');
  assert.equal(newer[0], a[0]); assert.notEqual(newer[1], a[1]);
}
(async () => {
  await run(false); await run(true);
  console.log('LOD return: exact rows, toggles, dimensions, pose, rejection, cancel, failed probes, reopen and cap passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
