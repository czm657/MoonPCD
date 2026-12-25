'use strict';
// Offline worker test for a built viewer, Node 20+. All files are generated in memory.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const html = readFileSync(process.argv[2] || process.env.LOD_VIEWER ||
  join(__dirname, '../../_build/moonpcd-viewer.html'), 'utf8');
const decoder = Function('const exports={};' +
  html.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1] + ';return exports;')();
const getters = Function('return ' + html.match(/const getters = (\{[^}]*\})/)[1])();
const section = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a) + a.length));
const start = Function('self', 'navigator', 'decoder', 'getters', 'Worker', 'URL',
  section('function cameraProjection(', 'function inEditBox(') +
  section('function lodScore(', 'function lodWheelDelay(') + '\nrunLodWorker(decoder, getters);');
const n = 256013, stride = 84, capacity = Math.floor(4 * 1024 ** 2 / stride);
const header = Buffer.from(['VERSION .7', 'FIELDS tag z y x bytes aux', 'SIZE 1 4 4 8 1 8',
  'TYPE U F F F U F', 'COUNT 1 1 1 1 51 2', 'WIDTH ' + n, 'HEIGHT 1',
  'POINTS ' + n, 'DATA binary', ''].join('\n'));
const raw = Buffer.alloc(header.length + n * stride);
header.copy(raw);
for (let i = 0, p = header.length; i < n; ++i, p += stride) {
  raw[p] = i % 251;
  raw.writeFloatLE(-0, p + 1);
  raw.writeFloatLE((i % 64 - 32) / 32, p + 5);
  raw.writeDoubleLE(i % 983 ? ((i >> 6) % 64 - 32) / 32 : NaN, p + 9);
  raw.writeUInt32LE(i, p + 17);
  raw.writeDoubleLE(1 + i * Number.EPSILON, p + 76);
}
const ranges = [];
for (let i = 0; i < n; i += capacity) {
  ranges.push([header.length + i * stride, header.length + Math.min(i + capacity, n) * stride]);
}
const prefix = [0, 65536], expected = [prefix, ...ranges, ...ranges], blocks = ranges.length;
async function checkBlockLimit() {
  // No huge allocation: a valid synthetic prefix with a declared size one row over budget.
  const count = 16384 * 1024 + 1;
  const head = Buffer.from(['VERSION .7', 'FIELDS x y z payload', 'SIZE 4 4 4 1',
    'TYPE F F F U', 'COUNT 1 1 1 4084', 'WIDTH ' + count, 'HEIGHT 1',
    'POINTS ' + count, 'DATA binary', ''].join('\n'));
  const calls = [];
  class Large extends File {
    get size() { return head.length + count * 4096; }
    slice(a,b) { calls.push([a,b]); return super.slice(a,b); }
  }
  const self = {postMessage(m) { this.last = m; }};
  start(self, {hardwareConcurrency:4}, decoder, getters);
  await self.onmessage({data:{file:new Large([head, new Uint8Array(65536)],'limit.pcd')}});
  assert.equal(self.last.kind, 'error');
  assert.match(self.last.error,/16,384/);
  assert.deepEqual(calls, [prefix]);
}
function checkRows() {
  const {lodDispersedRows, lodRecordReader} = Function(
    section('function lodRecordReader(', 'function lodWindowHints(') +
    'return {lodDispersedRows,lodRecordReader};')();
  for (const stride of [15, 64, 65]) {
    const points = 515;
    const fields = ['x','y','z'].map((name,i) => ({name,type:'F32',offset:1+4*i}));
    const data = Buffer.alloc(points * stride, 0x8c);
    const rows = lodDispersedRows({points,stride,recordLimitBytes:0});
    for (let i = 0; i < points; ++i) {
      data.writeFloatLE(i < 256 ? NaN : i, i*stride+1);
      data.writeFloatLE(-0, i*stride+5);
      data.writeFloatLE(-i, i*stride+9);
      data[i*stride+stride-1] = i % 251;
    }
    for (let i = 0; i < points; i += 37) rows.record(i,data.subarray(i*stride,(i+37)*stride));
    rows.finish(lodRecordReader({fields},getters));
    assert.equal(data.compare(rows.bytes),0);
    assert.deepEqual([...rows.bounds], [
      Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity,
      256,-0,-511,511,-0,-256,512,-0,-514,514,-0,-512
    ]);
  }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function exercise(mode, faultAt = -1, reason) {
  const reads = [], messages = [];
  let created = 0, stopped = 0, sent = 0, revoked = 0, transferred = 0, busy = false;
  // Run the actual embedded child script. Transfer its result exactly once.
  class Reader {
    constructor(blob) {
      if (mode === 'blocked') throw Error('disabled');
      created++;
      const child = this.child = { postMessage: (data, transfer = []) => {
        if (this.closed) return;
        const result = structuredClone(data, {transfer});
        if (transfer.length) {
          assert.equal(data.byteLength, 0);
          transferred++;
        }
        if (data !== null) busy = false;
        queueMicrotask(() => { if (!this.closed) this.onmessage({data:result}); });
      }};
      blob.text().then(script => {
        if (mode === 'startup') this.onerror({preventDefault() {}});
        else Function('self', script)(child);
      });
    }
    postMessage(data) {
      assert(!this.closed && !busy);
      busy = true;
      sent++;
      if (mode === 'channel') queueMicrotask(() => this.onmessageerror({preventDefault() {}}));
      else queueMicrotask(() => { if (!this.closed) this.child.onmessage({data}); });
    }
    terminate() {
      if (!this.closed) stopped++;
      this.closed = true;
    }
  }
  const url = { createObjectURL:b => b, revokeObjectURL() { revoked++; } };
  class Input extends File {
    slice(lo, hi) {
      const part = super.slice(lo, hi);
      const which = reads.length;
      reads.push([lo, hi]);
      return {async arrayBuffer() {
        await tick();
        const data = await part.arrayBuffer();
        if (which === faultAt) {
          if (mode === 'short') return data.slice(0, -1);
          if (mode === 'reject') throw Error('injected failure');
          if (mode === 'bad') new DataView(data).setFloat64(data.byteLength - 8, Infinity, true);
          if (mode === 'out') new DataView(data).setFloat32(data.byteLength - stride + 5, 9, true);
        }
        return data;
      }};
    }
  }
  const self = {postMessage(m, transfer = []) { messages.push(structuredClone(m, {transfer})); }};
  start(self, {hardwareConcurrency:mode === 'single' ? 1 : 4}, decoder, getters,
    mode === 'missing' ? undefined : Reader, url);
  const file = new Input(mode === 'tail' ? [raw, Uint8Array.of(0)] : [raw], 'same.pcd');
  await self.onmessage({data:{file}});
  const last = messages.at(-1);
  assert.deepEqual(reads, expected.slice(0, reads.length));
  assert.equal(created, stopped);
  assert.equal(revoked, mode === 'blocked' ? 1 : created);
  if (reason) {
    assert.equal(last.kind, 'error', mode);
    assert.match(last.error, reason);
    assert(!messages.some(m => m.kind === 'ready'));
    if (mode === 'tail') assert.equal(reads.length, 1);
    else if (mode === 'channel') assert.equal(sent, 1);
    else {
      assert(sent > 0);
      // Only validation may have issued the original one-block lookahead.
      const ahead = mode === 'bad' && faultAt % blocks ? 1 : 0;
      assert.equal(reads.length, faultAt + 1 + ahead);
    }
    return;
  }
  assert.equal(last.kind, 'ready', last.error);
  assert.equal(last.readBytes, 65536 + 2 * n * stride);
  assert.deepEqual(reads, expected);
  assert.equal(sent, transferred);
  if (mode === 'pipeline') assert(sent >= blocks);
  else assert.equal(sent, 0);
  const camera = {width:480, height:300, normal:{center:[0,0,0], magnitude:1, span:2},
    size:2.4, pixel:2.4, mode:'depth', enhance:false, refine:false,
    view:{yaw:0, pitch:Math.PI / 2, zoom:1, panX:0, panY:0}};
  await self.onmessage({data:{id:1, camera}});
  const {kind, indexes, bytes, error} = messages.at(-1);
  assert.equal(kind, 'view', error);
  assert(indexes.length > 0 && indexes.length <= 65000);
  for (let i = 0; i < indexes.length; ++i) {
    const p = header.length + indexes[i] * stride;
    assert.equal(raw.compare(bytes, i * stride, (i + 1) * stride, p, p + stride), 0);
  }
  return {samples:last.samples, depth:last.depth, indexes, bytes};
}
(async () => {
  checkRows();
  await checkBlockLimit();
  const base = await exercise('missing');
  for (const mode of ['pipeline','single','blocked','startup']) {
    assert.deepEqual(await exercise(mode), base);
  }
  await exercise('channel', -1, /线程/);
  await exercise('tail', -1, /./);
  for (const block of [blocks, 2 * blocks]) {
    await exercise('short', block, /短读/);
    await exercise('reject', block, /injected failure/);
    await exercise('bad', block, /point 256013 aux\[1\]: infinity/);
  }
  await exercise('bad', 2, /infinity/);
  await exercise('out', 2 * blocks, /outside bounds/);
  assert.deepEqual(await exercise('pipeline'), base);
  console.log('LOD pipeline OK', {blocks, samples:base.samples, visible:base.indexes.length});
})().catch(e => { console.error(e); process.exitCode = 1; });
