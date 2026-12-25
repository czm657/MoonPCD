'use strict';

// Compare the worker's direct Float32 path with the scalar reader contract.
// This test needs only Node and the adjacent viewer source.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const src = fs.readFileSync(path.join(__dirname, 'web', 'lod.js'), 'utf8');
const project = (w, h, view) => (x, y, z, out) =>
  Object.assign(out, { sx: x + view.panX, sy: y + view.panY, depth: z });
const { lodRecordReader, lodRefineScreen, lodCandidates, lodDraft, refineLodView } =
  Function('cameraProjection', src +
    '\nreturn { lodRecordReader, lodRefineScreen, lodCandidates, lodDraft, refineLodView };')(project);

const n = 97003, stride = 21;
const tree = Int32Array.from({ length: 911 }, (_, i) => i * 103);
const ids = Int32Array.from({ length: Math.ceil(n / 3) }, (_, i) => i * 3);
const fields = [
  { name: 'z', type: 'F32', offset: 1 }, { name: 'y', type: 'F32', offset: 5 },
  { name: 'x', type: 'F32', offset: 9 }
];
for (const type of ['F32', 'F64']) {
  fields[2].type = type;
  const info = { stride, fields };
  const raw = new Uint8Array(n * stride + 11).subarray(7, 7 + n * stride);
  const data = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  for (let id = 0; id < n; id++) {
    const p = id * stride;
    data.setUint8(p, id % 239);
    data.setFloat32(p + 1, id % 149 === 0 ? 3 : (id % 7) / 100, true);
    data.setFloat32(p + 5, 2 * Math.floor(id / 400) + .25, true);
    const x = id % 719 ? 2 * (id % 400) + .75 : NaN;
    if (type === 'F32') data.setFloat32(p + 9, x, true);
    else data.setFloat64(p + 9, x, true);
    data.setUint32(p + 17, id, true);
  }
  function rows(ix) {
    const out = new Uint8Array(ix.length * stride);
    ix.forEach((id, i) => out.set(raw.subarray(id * stride, (id + 1) * stride), i * stride));
    return out;
  }
  const result = { info: { indexes: tree }, bytes: rows(tree) };
  const cache = { ids, count: ids.length, bytes: rows(ids) };
  const windows = [];
  for (let first = 0; first < n; first += 4096) {
    const count = Math.min(4096, n - first);
    windows.push({ first, count, bytes: raw.subarray(first * stride, (first + count) * stride) });
  }
  const reader = lodRecordReader(info, { F32: 'getFloat32', F64: 'getFloat64' });
  const scalar = (bytes, visit) => reader(bytes, visit);
  for (const panX of [0, 11.75, -12.5]) {
    const camera = { width: 800, height: 520, view: { zoom: 4, panX, panY: -panX },
      normal: { magnitude: 1, center: [0, 0, 0], span: 2 } };
    function run(read) {
      const screen = lodRefineScreen(camera, info, result, read);
      const batch = lodCandidates(windows, info, result, read, screen, cache);
      const preview = lodDraft(batch, screen, cache, stride, 65000);
      for (const part of windows) batch.gather(part);
      const final = refineLodView(windows, info, result, 65000, read, screen, cache, batch);
      assert.ok(preview && final.indexes.length === 65000);
      assert.deepEqual(preview.bytes, rows(preview.indexes));
      assert.deepEqual(final.bytes, rows(final.indexes));
      const kept = new Set(final.indexes);
      assert.ok(tree.every(id => kept.has(id)));
      assert.ok(final.indexes.every((id, i, a) => i === 0 || id > a[i - 1]));
      return { preview, final, offered: batch.offered, available: batch.available,
        ids: batch.candidates.slice(0, batch.available), cells: batch.cells.slice(0, batch.available) };
    }
    const expected = run(scalar);
    assert.deepEqual(run(reader), expected);
    console.log(type, panX, expected.available, expected.offered, 'candidate order and records matched');
  }
}
