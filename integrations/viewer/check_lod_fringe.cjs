'use strict';

// Use the real disk pass with an identity projection to test half-open edges.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, 'web', 'lod.js'), 'utf8');
const project = () => (sx, sy, depth, p) => Object.assign(p, { sx, sy, depth });
const { lodRefineScreen, lodCandidates, lodRecordReader } = Function('cameraProjection',
  src + '\nreturn { lodRefineScreen, lodCandidates, lodRecordReader };')(project);
const info = { stride: 12, fields: ['x', 'y', 'z'].map((name, i) => ({ name, type: 'F32', offset: 4 * i })) };
const reader = lodRecordReader(info);
const bytes = rows => new Uint8Array(new Float32Array(rows.flat()).buffer);
const base = { info: { indexes: Int32Array.of(0) }, bytes: bytes([[-6, 20, 0]]) };
const resident = { count: 1, ids: Int32Array.of(1), bytes: bytes([[12, -4, 0]]) };

function run(width, height, rows, cache = resident) {
  const screen = lodRefineScreen({ width, height, view: { zoom: 4 },
    normal: { span: 2, magnitude: 1, center: [0, 0, 0] } }, info, base, reader);
  const w = { first: 0, count: rows.length, bytes: bytes(rows) };
  const batch = lodCandidates([w], info, base, reader, screen, cache);
  batch.gather(w);
  return { fringe: screen.fringe && Array.from(screen.fringe.values()),
    ids: Array.from(batch.candidates.subarray(0, batch.available)) };
}

const rows = [[-6, 20, 0], [12, -4, 0], [0, 0, 0], [64, 48, 0],
  [-8, 8, -2], [-7, 9, .5], [65, 1, 0], [7, -8, 2], [64, 49, 0],
  [-8.25, 2, .1], [73, 16, 0], [22, 57, 0], [22, -8.25, 0], [-3, 22, 2.25]];
const expected = [[-8, 8, -2], [65, 1, 0], [7, -8, 2], [64, 49, 0]];
assert.deepEqual(run(65, 49, rows), { fringe: expected, ids: [2, 3] });
assert.deepEqual(run(65, 49, rows, null), { fringe: undefined, ids: [2, 3] });
assert.equal(run(2048, 1152, rows).fringe, undefined);
assert.deepEqual(run(65, 49, rows.slice(0, 4)), { fringe: [], ids: [2, 3] });
// One extra entry signals overflow. The worker discards the whole fringe.
const strip = Array.from({ length: 5000 }, (_, i) => [4 * i, -1, 0]);
const large = run(20000, 40, rows.slice(0, 2).concat(strip));
assert.equal(large.fringe.length, 4097);
assert.deepEqual(large.ids, []);
console.log('Window-only margin, per-cell deduplication, depth, overflow and point selection passed.');
