'use strict';

// Feed screen coordinates directly to the production disk refinement worker.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, 'web', 'lod.js'), 'utf8');
const project = () => (sx, sy, depth, p) => Object.assign(p, { sx, sy, depth });
const { lodRecordReader, lodRefineScreen, refineLodView } = Function('cameraProjection',
  source + '\nreturn { lodRecordReader, lodRefineScreen, refineLodView };')(project);
const info = { stride: 12, fields: ['x', 'y', 'z'].map((name, i) => ({ name, type: 'F32', offset: i * 4 })) };
const reader = lodRecordReader(info);

for (const cols of [79, 80]) {
  const rows = [], base = [], thin = new Set(), rim = new Set(), sparse = new Set();
  const camera = { width: cols * 2, height: 144, view: { zoom: 16 },
    normal: { span: 2, magnitude: 1, center: [0, 0, 0] } };
  let budget = 0;
  // A rough patch on the left, a one-cell foreground strip, and an opening
  // in a flat sheet with tightly clustered returns on adjacent cells.
  for (let y = 0; y < 72; y++) for (let x = 0; x < cols; x++) {
    if (x >= 56 && x < 64 && y >= 32 && y < 40) continue;
    const id = rows.length;
    const pos = i => i * 2 + (x < 22 ? 1 : i % 2 ? .15 : 1.85);
    rows.push([pos(x), pos(y), x === 34 ? .2 : x < 22 ? (x * 19 + y * 7) % 13 * .1 : 0]);
    if (id % 53 === 3) base.push(id);
    else if ((x + y) % 2 === 0) budget++;
    if (x < 22) sparse.add(id);
    if (x === 34) thin.add(id);
    if (x >= 48 && x < 72 && y >= 24 && y < 48) rim.add(id);
  }
  const bytes = ids => new Uint8Array(new Float32Array(Array.from(ids).flatMap(i => rows[i])).buffer);
  const all = rows.map((_, i) => i), ids = all.filter(i => i % 11 === 0);
  const windows = [{ first: 0, count: all.length, bytes: bytes(all) }];
  const cache = { count: ids.length, ids: Int32Array.from(ids), bytes: bytes(ids) };
  const tree = { info: { indexes: Int32Array.from(base) }, bytes: bytes(base) };
  function run(dispersed, limit = base.length + budget) {
    const screen = lodRefineScreen(camera, info, tree, reader);
    const result = refineLodView(windows, info, tree, limit, reader, screen, dispersed);
    assert.equal(result.added, limit - base.length);
    assert.equal(result.indexes.length, limit);
    assert.ok(result.indexes.every((id, i, a) => id >= 0 && id < all.length && (!i || id > a[i - 1])));
    assert.deepEqual(result.bytes, bytes(result.indexes));
    const kept = new Set(result.indexes);
    assert.ok(base.every(id => kept.has(id)), 'Lost a tree representative');
    return kept;
  }
  // Both paths have all IDs, but only the final disk+cache pass redistributes.
  const before = run(null), after = run(cache);
  assert.deepEqual(after, run(cache));
  assert.equal(run(cache, all.length).size, all.length);
  const lost = [...before].filter(id => !after.has(id));
  assert.ok(lost.length > 0 && lost.length <= budget * .08, 'Unexpected exchange count');
  assert.ok(lost.every(id => !thin.has(id) && !rim.has(id)), 'Thinned a foreground strip or opening rim');
  assert.ok([...sparse].some(id => !before.has(id) && after.has(id)), 'No extra coverage on rough patch');
  console.log('LOD selection passed:', cols, 'columns,', budget, 'extra slots,', lost.length, 'exchanges');
}
