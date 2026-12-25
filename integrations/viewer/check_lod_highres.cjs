'use strict';

// Exercise the actual worker helpers with deterministic screen-space XYZ.
// The test uses only Node built-ins and the adjacent viewer source.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, 'web', 'lod.js'), 'utf8');
const project = () => (sx, sy, depth, out) => Object.assign(out, { sx, sy, depth });
const { lodRecordReader, lodRefineScreen, lodCandidates, lodDraft, lodBalancedSelection, refineLodView } =
  Function('cameraProjection', source +
    '\nreturn { lodRecordReader, lodRefineScreen, lodCandidates, lodDraft, lodBalancedSelection, refineLodView };')(project);

// A slotted sheet with a cutout, two foreground lines, a step in depth,
// and an overloaded tile. One in nine tiles has only a second-parity hit.
const cloud = [], tree = [], protectedIds = new Set();
function point(x, y, u, v, z, fixed = false) {
  const id = cloud.length;
  cloud.push([8 * x + u, 8 * y + v, z]);
  if (fixed || id % 89 === 0) tree.push(id);
  if (x === 30 || x === y + 30 || x === 19 || x === 20 ||
      (x >= 62 && x <= 75 && y >= 35 && y <= 53) ||
      (x >= 100 && x <= 102) || (x === 25 && y === 23)) protectedIds.add(id);
}
for (let y = 0; y < 150; y++) for (let x = 0; x < 220; x++) {
  if ((x > 62 && x < 75 && y > 35 && y < 53) || x === 101) continue;
  const z = x === 30 || x === y + 30 ? .5 : x < 20 ? -.25 : 0;
  if (x === 25 && y === 23) for (let n = 0; n < 20; n++) point(x, y, 1.8, 1.8, z, true);
  if (x > 40 && x % 3 === 0 && y % 3 === 0) {
    point(x, y, 3, 5, z);
    continue;
  }
  point(x, y, 1.85, 1.85, z);
  point(x, y, 2.15, 2.15, z);
  point(x, y, 5.1, 3.3, z);
}

// Unaligned mixed records carry a separate payload that must survive swaps.
const stride = 21;
const info = { stride, fields: [
  { name: 'z', type: 'F32', offset: 1 }, { name: 'x', type: 'F64', offset: 5 },
  { name: 'y', type: 'F32', offset: 13 }
] };
const reader = lodRecordReader(info, { F32: 'getFloat32', F64: 'getFloat64' });
const raw = new Uint8Array(cloud.length * stride + 3).subarray(3);
const data = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
for (let id = 0; id < cloud.length; id++) {
  const [x, y, z] = cloud[id], pos = id * stride;
  data.setUint8(pos, id % 251);
  data.setFloat32(pos + 1, z, true);
  data.setFloat64(pos + 5, x, true);
  data.setFloat32(pos + 13, y, true);
  data.setUint32(pos + 17, id, true);
}
function rows(ids) {
  const bytes = new Uint8Array(ids.length * stride);
  for (let i = 0; i < ids.length; i++) {
    const start = ids[i] * stride;
    bytes.set(raw.subarray(start, start + stride), i * stride);
  }
  return bytes;
}
const indexes = Int32Array.from(tree), result = { info: { indexes }, bytes: rows(tree) };
const ids = Int32Array.from({ length: Math.ceil(cloud.length / 3) }, (_, i) => i * 3);
const cache = { ids, bytes: rows(ids), count: ids.length };
const windows = [];
for (let first = 0; first < cloud.length; first += 3072) {
  const count = Math.min(3072, cloud.length - first);
  windows.push({ first, count, bytes: raw.subarray(first * stride, (first + count) * stride) });
}

function check(width, height, limit, exchange, cached = cache) {
  const camera = { width, height, normal: { center: [0, 0, 0], magnitude: 1, span: 2 }, view: { zoom: 5 } };
  const screen = () => lodRefineScreen(camera, info, result, reader);
  const s = screen(), batch = lodCandidates(windows, info, result, reader, s, cached);
  const draft = cached && lodDraft(batch, s, cached, stride, limit);
  if (draft) assert.deepEqual(draft.bytes, rows(draft.indexes));
  for (const part of windows) batch.gather(part);
  // Reference the normal first-hit selection on a separate occupancy table.
  const added = limit - indexes.length;
  const picks = lodBalancedSelection(batch.candidates, batch.cells, batch.available, added, screen());
  const expected = new Int32Array(limit);
  expected.set(indexes);
  expected.set(picks, indexes.length);
  expected.sort();

  const direct = refineLodView(windows, info, result, limit, reader, screen(), cached);
  const prepared = refineLodView(windows, info, result, limit, reader, s, cached, batch);
  assert.deepEqual(direct, prepared);
  // Exercise both the bounded allocation above and an existing buffer with
  // a nonzero offset and dirty spare capacity. Neither input rows nor the
  // live prefix of the candidate list may be used as scratch.
  if (exchange) {
    const arena = new Uint32Array(batch.available + 500002).fill(0xdeadbeef);
    const cells = arena.subarray(1, arena.length - 1);
    const active = batch.cells.slice(0, batch.available);
    cells.set(active);
    const padded = { candidates: batch.candidates, cells, available: batch.available };
    const reused = refineLodView(windows, info, result, limit, reader, screen(), cached, padded);
    assert.deepEqual(reused, direct);
    assert.deepEqual(cells.subarray(0, active.length), active);
    assert.equal(arena[0], 0xdeadbeef);
    assert.equal(arena[arena.length - 1], 0xdeadbeef);
  }
  assert.equal(prepared.added, added);
  const now = prepared.indexes;
  assert.equal(now.length, limit);
  assert.ok(now.every((id, i) => id >= 0 && id < cloud.length && (!i || id > now[i - 1])));
  assert.deepEqual(prepared.bytes, rows(now));
  const kept = new Set(now);
  assert.ok(tree.every(id => kept.has(id)));
  const lost = expected.filter(id => !kept.has(id));
  if (exchange) {
    assert.ok(lost.length > 0 && lost.length <= added * .08);
    assert.ok(lost.every(id => !protectedIds.has(id)), 'Lost a line, opening rim, step or saturated tile');
  } else {
    assert.deepEqual(now, expected, 'Sparse or budget-limited view changed');
  }
  console.log(width, height, limit, 'points,', lost.length, 'exchanges');
}

check(2560, 1440, 60000, true);
check(2559, 1441, 60000, true);
check(3840, 2160, 65000, false);
check(2560, 1440, 30000, false);
check(2560, 1440, 43199, false);
check(2560, 1440, 43200, true);
check(2560, 1440, 60000, false, null);
