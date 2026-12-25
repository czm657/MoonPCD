'use strict';
// Check that margin witnesses copy actual XYZ from index chunks without
// changing window votes or replacing observations already in the tree.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (arg, name) => fs.readFileSync(process.argv[arg] || path.join(__dirname, 'web', name), 'utf8');
const { lodWindowHints, lodWindowLayout, lodRecordReader, lodDispersedRows, lodRimSupport } =
  Function(read(3, 'full-edit.js') + '\n' + read(2, 'lod.js') +
    '\nreturn {lodWindowHints,lodWindowLayout,lodRecordReader,lodDispersedRows,lodRimSupport}')();
const budget = 3 * 1024 ** 2;
for (const type of ['F32', 'F64']) {
  const size = type === 'F32' ? 4 : 8, stride = 3 * size + 1;
  const info = { points: 300133, stride, fields: ['z','x','y'].map((name, i) => ({ name, type, offset: 1 + i * size })) };
  const reader = lodRecordReader(info, { F64: 'getFloat64' });
  const layout = lodWindowLayout(info);
  const hints = lodWindowHints(info, layout, reader);
  assert.equal(hints.perWindow, 32);
  assert.equal(hints.witnesses.BYTES_PER_ELEMENT, size);
  assert.ok(hints.coords.byteLength + hints.witnesses.byteLength + (hints.boxes?.byteLength ?? 0) <= budget);
  const count = hints.witnesses.length / 3;
  const write = type === 'F32' ? 'writeFloatLE' : 'writeDoubleLE';
  const delta = type === 'F32' ? 0 : 2 ** -20;
  for (let first = 0; first < info.points; first += 8191) {
    const end = Math.min(info.points, first + 8191), chunk = Buffer.alloc((end - first) * stride);
    for (let i = first; i < end; i++) {
      const j = (i - first) * stride + 1;
      chunk[write](-i - .5, j);
      chunk[write](i + delta, j + size);
      chunk[write](i * 2, j + size * 2);
    }
    hints.record(first, chunk);
  }
  function check(a, i, id) {
    assert.equal(a[3*i], id + delta);
    assert.equal(a[3*i + 1], id * 2);
    assert.equal(a[3*i + 2], -id - .5);
  }
  const phase = i => ((Math.imul(i + 1, 2654435761) >>> 0) + .5) / 4294967296;
  for (let i = 0; i < count; i++) check(hints.witnesses, i, Math.floor((i + phase(i)) * info.points / count));
  for (let i = 0; i < hints.coords.length / 3; i++) {
    const start = Math.floor(i / 32) * layout.rows;
    const n = Math.min(layout.rows, info.points - start);
    check(hints.coords, i, start + Math.floor((i % 32 + phase(i)) * n / 32));
  }
  const full = lodWindowHints(info, { rows: 512, total: 4096 }, reader);
  assert.equal(full.witnesses.length, 0);
  assert.equal(lodWindowHints(info, { rows: 512, total: 131073 }, reader), null);
}
const normal = { magnitude: 1, center: [0,0,0], span: 2 };
const camera = { width: 800, height: 520, normal, view: { yaw: 0, pitch: 0, zoom: 1 }, refine: true };
for (const n of [16, 12286, 16381]) {
  const info = { points: n, stride: 12, recordLimitBytes: 8 * 1024 ** 2,
    fields: ['x','y','z'].map((name,i) => ({name, type: 'F32', offset: i * 4})) };
  const rows = lodDispersedRows(info), reader = lodRecordReader(info);
  const block = Buffer.alloc(n * 12);
  for (let i = 0; i < n; i++) block.writeFloatLE(1.5, i * 12);
  rows.record(0, block);
  rows.finish(reader);
  const index = { view() {
    const bytes = Buffer.alloc(12);
    bytes.writeFloatLE(1.625, 0);
    return { bytes, info: { indexes: [3] } };
  } };
  const support = (witnesses, tree) => lodRimSupport(camera, [630,180,896,400],
    rows, reader, info.stride, undefined, tree, { witnesses, group: 128 });
  const witnesses = new Float32Array(3 * 5000);
  for (let i = 0; i < witnesses.length; i += 3) witnesses[i] = 1.5;
  witnesses.set([1,0,0, 3,0,0, NaN,0,0, 1.5625,0,0]);
  const a = support(undefined, index), b = support(witnesses, index);
  assert.deepEqual(support(witnesses, null), a.samples);
  assert.deepEqual(a.samples, b.samples);
  assert.deepEqual(b.tree.subarray(0, 3), a.tree);
  assert.equal(b.tree.length, Math.max(1, Math.min(2048, 16383 - n - 4096)) * 3);
  if (b.tree.length > 3) assert.deepEqual(b.tree.subarray(3, 6), Float64Array.of(850, 520 * .48, 0));
  assert.ok(b.samples.length + b.tree.length < 3 * 16384);
}
console.log('LOD witnesses passed: exact chunked F32/F64 XYZ, window votes, budgets, tree priority and fallback.');
// A discarded box may never remove a visible measurement. Include
// an all-NaN group, a short last group and an off-centre camera.
{
  const info = { points: 1537, stride: 12, recordLimitBytes: 8 * 1024 ** 2,
    fields: ['x','y','z'].map((name,i) => ({name, type: 'F32', offset: i * 4})) };
  const reader = lodRecordReader(info), block = Buffer.alloc(12 * info.points);
  const hints = lodWindowHints(info, lodWindowLayout(info), reader);
  assert.ok(hints.boxes?.length);
  for (let i = 0; i < info.points; i++) {
    const g = Math.floor(i / hints.group);
    block.writeFloatLE(!g ? NaN : g % 3 === 0 ? 1.5 + (i % 11) * .002 : -1, i * 12);
  }
  hints.record(0, block);
  assert.equal(hints.boxes[0], Infinity);
  const one = block.subarray(-12), rows = lodDispersedRows({ ...info, points: 1 });
  rows.record(0, one); rows.finish(reader);
  const index = { view() { return { bytes: one, info: { indexes: [info.points - 1] } }; } };
  for (const yaw of [0, .09, -.06]) {
    const shot = { ...camera, view: { yaw, pitch: .05, zoom: 1, panX: -.02 } };
    const run = h => lodRimSupport(shot, [630,180,896,400], rows, reader, 12, undefined, index, h);
    const brute = run({ ...hints, boxes: null });
    assert.ok(brute.tree.length > 3);
    assert.deepEqual(run(hints), brute);
  }
}
console.log('Grouped witnesses match unculled measurements.');
