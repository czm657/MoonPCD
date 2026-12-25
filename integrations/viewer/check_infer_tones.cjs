'use strict';
// A colour sample can shade a proven sheet, never decide its geometry.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const read = (arg, name) => fs.readFileSync(process.argv[arg] || path.join(__dirname, 'web', name), 'utf8');
const { inferLodSurfaces, extendLodBoundary, lodRecordReader, lodDispersedRows, lodRimSupport } =
  Function(read(2, 'infer.js') + '\n' + read(3, 'lod.js') + '\n' + read(4, 'full-edit.js') +
    '\nreturn {inferLodSurfaces,extendLodBoundary,lodRecordReader,lodDispersedRows,lodRimSupport}')();
const camera = { width: 800, height: 520, refine: true, view: { yaw: 0, pitch: 0, zoom: 1 },
  normal: { magnitude: 1, center: [0,0,0], span: 2 } };
for (const count of [3, 16384, 16385]) {
  const info = { stride: 15, recordLimitBytes: 8 * 1024 ** 2, points: count,
    fields: ['x','y','z'].map((name, i) => ({ name, offset: 4 * i, type: 'F32' })) };
  const reader = lodRecordReader(info), rows = lodDispersedRows(info);
  const bytes = Buffer.alloc(count * 15);
  for (let i = 0; i < count; i++) {
    // Make projection errors visible even when the colour bytes match.
    bytes.writeFloatLE((i % 3 - 1) / 8, 15*i);
    bytes.writeFloatLE((i % 5 - 2) / 16, 15*i+4);
    bytes.writeFloatLE((i % 7 - 3) / 16, 15*i+8);
    bytes[15*i+12] = 254;
    bytes[15*i+13] = i & 255;
    bytes[15*i+14] = 255;
  }
  rows.record(0, bytes); rows.finish(reader);
  const q = tint => lodRimSupport(camera, [220,140,610,440], rows, reader, 15, undefined, null, null, tint);
  assert.equal(q(), null);
  const output = q({ r: 14, g: 12, b: 13, only: true });
  if (count > 16384) assert.equal(output, null);
  else {
    assert.equal(output.tones.length, count * 4);
    for (let i = 0; i < count; i++) {
      const depth = (i % 5 - 2) / 16;
      const focal = 288 / (1 - .22 * depth);
      assert.equal(output.tones[4*i], Math.fround(400 + (i % 3 - 1) / 8 * focal));
      assert.equal(output.tones[4*i+1], Math.fround(.48 * 520 - (i % 7 - 3) / 16 * focal));
      assert.equal(output.tones[4*i+2], depth);
      assert.equal(output.tones[4*i+3], 0xfffe00 | (i&255));
    }
  }
}
for (const slit of [false, true]) {
  const xyz = [], rgb = [], extra = [], rim = {};
  let seed = 31;
  const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2**31 - 1);
  const depth = z => z / (2304 + .22 * z);
  for (let i = -620; i < 202; i += 2) for (let j = -160; j < 160; j += 2) {
    const u = i + .8 * rand(), v = j + .8 * rand(), noise = .23 * rand();
    if ((Math.abs(i) < 140 && Math.abs(j) < 40) || (slit && i > 0 && Math.abs(j) < 3)) continue;
    const p = [660+u, 262+v, depth(80 + .18*u + .28*v + noise + (j <= -40 ? 78 : 0))];
    if (p[0] < 0 || p[0] >= 800) extra.push(...p);
    else { xyz.push(...p); rgb.push(...(j <= -40 ? [.7,.3,.1] : [.2,.7,.8])); }
  }
  const p = Float64Array.from(xyz), c = Float32Array.from(rgb);
  const base = inferLodSurfaces(p, c, 800, 520, 8, true, true, true, 400, 249.6, { rim });
  const out = { samples: Float64Array.from(extra), tree: new Float64Array() };
  const run = tones => extendLodBoundary(base, rim, { ...out, tones }, p, c, 800, 520, 8, 400, 249.6);
  const ref = run(), tint = 0x3bb3cc;
  const point = (v, delta=0, color=tint) => Float32Array.of(660,262+v,depth(80+.28*v+delta),color);
  if (slit) {
    assert.equal(run(point(36)), base);
    continue;
  }
  for (const x of [point(36, 50), point(36, -50), point(36, 0, 0xaa3322), point(0),
    Float32Array.of(660,298,NaN,tint), new Float32Array(4*16385)]) {
    assert.ok(Buffer.from(run(x).vertices.buffer).equals(Buffer.from(ref.vertices.buffer)));
  }
  const trial = run(point(36));
  assert.deepEqual(ref.indices, trial.indices);
  let changes = 0;
  for (let i = 0; i < ref.vertices.length; i++) if (ref.vertices[i] !== trial.vertices[i]) {
    assert.ok(i % 6 >= 3);
    const q = i - i % 6;
    assert.ok(Math.hypot(660-ref.vertices[q],298-ref.vertices[q+1]) < 12);
    changes++;
  }
  assert.ok(changes > 0);
}
console.log('Measured RGB anchors: U8 packing, cap, layer checks, slit veto and unchanged geometry passed.');
