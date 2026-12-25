'use strict';
// Optional geometry from the resident tree must never enter the fitted
// point array. No file I/O is provided to the mock index.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = p => fs.readFileSync(p, 'utf8');
const lod = read(process.argv[2] || path.join(__dirname, 'web', 'lod.js'));
const projection = read(process.argv[3] || path.join(__dirname, 'web', 'full-edit.js'));
const { lodRecordReader, lodDispersedRows, lodRimSupport } = Function(projection + '\n' + lod +
  '\nreturn { lodRecordReader, lodDispersedRows, lodRimSupport };')();
const normal = { magnitude: 1, center: [0, 0, 0], span: 2 };
const camera = { width: 800, height: 520, normal, view: { yaw: 0, pitch: 0, zoom: 1 }, refine: true };
const box = [630, 180, 896, 400];
function test(n, stride, expectedCap) {
  const info = { points: n, stride, recordLimitBytes: 8 * 1024 ** 2,
    fields: ['x','y','z'].map((name,i) => ({ name, type: 'F32', offset: i * 4 })) };
  const rows = lodDispersedRows(info), reader = lodRecordReader(info);
  const bytes = Buffer.alloc(n * stride);
  for (let i = 0; i < n; i++) bytes.writeFloatLE(1.5, i * stride);
  rows.record(0, bytes);
  rows.finish(reader);
  const run = index => lodRimSupport(camera, box, rows, reader, stride, undefined, index);
  const plain = run();
  let queries = 0;
  const result = run({ view(cap, score) {
    queries++;
    assert.equal(cap, expectedCap);
    assert.ok(score(1.625, 0, 0, 1.625, 0, 0) >= 0);
    const xs = [1.625, 1, 2, NaN].slice(0, cap);
    const records = Buffer.alloc(xs.length * stride);
    xs.forEach((x, i) => records.writeFloatLE(x, i * stride));
    return { info: { indexes: xs.map((_, i) => i) }, bytes: records };
  } });
  assert.equal(queries, expectedCap ? 1 : 0);
  if (!expectedCap) return assert.deepEqual(result, plain);
  const copy = structuredClone(result, { transfer: [result.samples.buffer, result.tree.buffer] });
  assert.deepEqual(copy.samples, plain);
  assert.deepEqual(copy.tree, Float64Array.of(868, 520 * .48, 0));
  assert.ok(copy.samples.length + copy.tree.length < 3 * 16384);
  assert.deepEqual(run({ view() { throw new Error('unavailable'); } }), plain);
  assert.deepEqual(run({ view() { return { info: { indexes: [0] }, bytes: bytes.subarray(0, 1) }; } }), plain);
}
test(16, 12, 2048);
test(16, 2048, 512);
test(16381, 12, 2);
test(16383, 12, 0);
test(16384, 12, 0);
console.log('Resident tree support: independent transfer, bounded records and unchanged fallback passed.');
