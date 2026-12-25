'use strict';
// Offline Node 20+ test of the actual standalone worker. Only generated records.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const viewer = process.argv[2] || process.env.LOD_VIEWER ||
  path.join(__dirname, '../../_build/moonpcd-viewer.html');
const html = fs.readFileSync(viewer, 'utf8');
const section = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a) + a.length));
const decoder = Function('const exports={};' +
  html.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1] + ';return exports;')();
const getters = Function('return ' + html.match(/const getters = (\{[^}]*\})/)[1])();
// Diagnostics exist only in this test worker. Do not add hooks to the package.
function inspect() {
  const stores = new Set();
  let windows = 0, boxes = 0, returns = 0;
  for (const part of resident?.values() ?? []) {
    if (!stores.has(part.bytes.buffer)) {
      stores.add(part.bytes.buffer);
      windows += part.bytes.buffer.byteLength;
    }
    boxes += part.boxes?.bounds.byteLength ?? 0;
  }
  for (const item of [current, previous]) {
    if (!item) continue;
    returns += item.detail.bytes.buffer.byteLength + item.detail.indexes.buffer.byteLength;
    for (const check of item.checks) returns += check.row.buffer.byteLength;
  }
  return { windows, boxes, returns, paused, prepared:!!prepared, projected:projected.length,
    scratch:!!rimScratch, slots:resident?.size ?? 0, header:saved?.header.byteLength ?? 0,
    tree:index.info.recordLimitBytes, dispersed:dispersed?.bytes.byteLength ?? 0 };
}
const start = Function('self', 'navigator', 'decoder', 'getters',
  section('function cameraProjection(', 'function inEditBox(') +
  section('function lodScore(', 'function lodWheelDelay(').replace(
    'function runLodWorker(decoder, getters) {', '$& self.inspect=' + inspect.toString() + ';') + '\nrunLodWorker(decoder, getters);');
const MiB = 1024 ** 2;
const camera = {width:560, height:360, normal:{center:[0,0,0], magnitude:1, span:2},
  size:2.4, pixel:2.4, mode:'depth', enhance:false, refine:true};
const pose = (zoom, yaw=0, panX=0) => ({...camera, view:{yaw, pitch:1.1, zoom, panX, panY:0}});
const A = pose(4), B = pose(4.01);
async function run(mixed) {
  const n = 1050001, stride = mixed ? 18 : 14;
  const header = Buffer.from(['VERSION .7','FIELDS tag z y x tail','SIZE 1 4 4 ' + (mixed ? 8 : 4) + ' 1',
    'TYPE U F F F U','COUNT 1 1 1 1 1','WIDTH ' + n,'HEIGHT 1','POINTS ' + n,'DATA binary',''].join('\n'));
  const buf = Buffer.alloc(header.length + n * stride);
  header.copy(buf);
  for (let id=0, at=header.length; id<n; id++, at+=stride) {
    // Alternating compact runs on either side of the viewport and samples
    // on the edges of each 64-row block. Include all-invalid and mixed boxes.
    const block = Math.floor(id / 64);
    const x = block % 5 === 0 ? .86 : block % 5 === 1 ? -.9 : (id % 64 - 32) / 200;
    buf[at] = 12;
    buf.writeFloatLE(block % 91 === 53 ? NaN : id % 257 === 66 ? NaN : (id % 7 - 3) / 200, at + 1);
    buf.writeFloatLE((block % 77 - 38) / 200, at + 5);
    if (mixed) buf.writeDoubleLE(x, at + 9);
    else buf.writeFloatLE(x, at + 9);
    buf[at + stride - 1] = id % 239;
  }
  let last, id=0, previous, bytes, calls, probes, fault, unlock;
  const self = {postMessage(m, transfer) { last = structuredClone(m, {transfer:transfer || []}); }};
  start(self, {hardwareConcurrency:1}, decoder, getters);
  const send = data => self.onmessage({data});
  class Input extends File {
    slice(lo, hi) {
      const src = super.slice(lo, hi);
      return {async arrayBuffer() {
        bytes += hi - lo;
        calls++;
        const row = hi - lo === stride;
        if (row) probes++;
        const action = (row ? fault : fault === 'read' ? fault : '');
        if (action) fault = '';
        if (action === 'hold') await new Promise(r => { unlock = r; });
        if (action === 'throw') throw Error('injected');
        const b = await src.arrayBuffer();
        if (action === 'short' || action === 'read') return b.slice(0,-1);
        if (action === 'change') new Uint8Array(b)[0] ^= 1;
        return b;
      }};
    }
  }
  function checkState(idle=false) {
    const m = self.inspect();
    assert.equal(m.paused, idle);
    assert(m.returns <= 3 * MiB && m.windows + m.boxes <= 12 * MiB && m.slots <= 64);
    assert(m.tree + m.header + m.dispersed + m.windows + m.boxes + m.returns <= 32 * MiB);
    if (idle) {
      assert(m.tree + m.dispersed <= 24 * MiB);
      assert(!m.prepared && !m.projected && !m.scratch);
      assert.equal(m.windows + m.boxes + m.returns + m.slots, 0);
    }
    return m;
  }
  async function pause() {
    await send({pause:true});
    const state = checkState(true);
    assert.equal(state.header,header.length);
    const before = last;
    await send({camera:A, id:++id, previous});
    await send({prepare:A, id:++id});
    assert.equal(last,before);
    checkState(true);
  }
  async function resume() {
    bytes = calls = probes = 0;
    await send({resume:true});
    assert(last.kind === 'ready' && last.reused);
    assert.equal(bytes,header.length + stride * 3);
    assert.equal(last.readBytes,bytes);
    assert.equal(calls,4);
    const state = checkState();
    assert.equal(state.windows + state.boxes + state.returns, 0);
  }
  async function open() {
    fault = '';
    await send({file:new Input([buf], 'same.pcd', {lastModified:9})});
    assert.equal(last.kind, 'ready', last.error);
    assert(last.diskRefine && !last.cacheBytes && last.reusable);
  }
  async function view(cam, kind, trigger='') {
    fault = trigger;
    bytes = calls = probes = 0;
    const pending = send({camera:cam, id:++id, previous});
    if (trigger === 'hold') {
      assert(unlock);
      await send({cancel:id});
      unlock();
    }
    await pending;
    const memory = checkState();
    if (trigger || kind === 'off') assert.equal(memory.windows + memory.returns + memory.boxes,0);
    if (trigger === 'hold') return assert.equal(last.kind, 'cancelled');
    assert.equal(last.kind,'view',last.error);
    assert.equal(bytes,last.extraReadBytes);
    assert(calls<=64 && bytes<=16*MiB);
    if (kind !== 'reject') previous = id;
    if (trigger) return assert(last.warning && !last.added && !fault);
    assert(!last.warning);
    if (kind === 'off') return assert.equal(bytes,0);
    if (kind === 'cold') assert(bytes>12*MiB && !probes);
    if (kind === 'warm') assert(probes>0 && bytes<12*MiB && bytes>MiB);
    if (kind === 'return') assert(probes>0 && bytes===probes*stride);
    if (kind === 'cold' || kind === 'warm') {
      assert(memory.windows>0);
      assert.equal(memory.boxes>0, !mixed);
    }
    assert(last.added>0);
    for (let i=0; i<last.indexes.length; i++) {
      const row = last.indexes[i], offset=header.length+row*stride;
      assert(!i || row>last.indexes[i-1]);
      assert.equal(buf.compare(last.bytes, i*stride, (i+1)*stride, offset, offset + stride), 0);
    }
    return [last.indexes, last.bytes];
  }
  await open();
  const a = await view(A,'cold'), b = await view(B,'warm');
  assert.deepEqual(await view(A,'return'),a);
  assert.deepEqual(await view(B,'return'),b);
  await send({discard:true});
  assert.deepEqual(await view(A,'cold'),a);
  assert.deepEqual(await view(B,'warm'),b);
  assert(checkState().returns && checkState().windows);
  await pause();
  await resume();
  // Even a malicious old acknowledgement cannot resurrect a parked result.
  assert.deepEqual(await view(A,'cold'),a);
  assert.deepEqual(await view(B,'warm'),b);
  assert.deepEqual(await view(A,'return'),a);
  await pause();
  await resume();
  assert.deepEqual(await view(B,'cold'),b);
  for (const cam of [B, pose(5,.3),pose(4.8,-.28,.37),pose(3.5,.1,-.25)]) {
    await send({discard:true});
    await view(A,'cold');
    const warm = await view(cam,'warm');
    await send({discard:true});
    assert.deepEqual(await view(cam,'cold'),warm);
  }
  await view({...B,refine:false},'off');
  await view(A,'cold');
  await view(B,'reject');
  await view(A,'cold');
  // Force an overlap which a settled UI normally guards against.
  for (const action of ['pause','discard']) {
    fault='hold'; unlock=null;
    const before=last;
    const old=send({camera:B, id:++id, previous});
    assert(unlock);
    if (action === 'pause') await pause();
    else await send({discard:true});
    unlock();
    await old;
    if (action === 'pause') {
      assert.equal(last,before);
      checkState(true);
      await resume();
    }
    assert.equal(checkState().windows+checkState().returns,0);
    assert.deepEqual(await view(A,'cold'),a);
  }
  // Short or modified rows in the resume checks must not publish ready.
  await pause();
  fault='short';
  await send({resume:true});
  assert.equal(last.kind,'error');
  assert.equal(checkState(true).header,0);
  await open();
  assert.deepEqual(await view(A,'cold'),a);
  await pause();
  fault='change';
  await send({resume:true});
  assert.equal(last.kind,'error');
  assert.equal(checkState(true).header,0);
  await open();
  assert.deepEqual(await view(A,'cold'),a);
  // Probe failures after a successful resume must clear both histories.
  await pause(); await resume();
  assert.deepEqual(await view(A,'cold'),a);
  for (const event of ['hold','short','throw','change','read']) {
    await view(B,'fault',event);
    assert.deepEqual(await view(A,'cold'),a);
  }
  // Reopen another source before an old validation returns.
  await open();
  await view(A,'cold');
  await pause();
  fault='hold'; unlock=null;
  const stale=send({resume:true});
  for (let n=0; n<100 && !unlock; n++) await new Promise(r=>setTimeout(r,2));
  assert(unlock);
  for (let pos=header.length; pos<buf.length; pos+=stride) buf[pos]=99;
  await open();
  const ready=last;
  unlock();
  await stale;
  assert.equal(last,ready);
  assert(!last.reused);
  const newer = await view(B,'cold');
  assert.deepEqual(newer[0],b[0]); assert.notDeepEqual(newer[1],b[1]);
  console.log(mixed ? 'mixed' : 'F32', 'pause, resume, discard, budget, stale reply, adjacent, exact return, clipping, cancellation, probes, misses and replacement passed');
}
(async () => {await run(false);await run(true);})().catch(e=>{console.error(e);process.exitCode=1});
