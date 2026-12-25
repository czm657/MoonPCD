'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const read = p => fs.readFileSync(p, 'utf8');
const lod = read(process.argv[2] || path.join(__dirname, 'web', 'lod.js'));
const projection = read(process.argv[3] || path.join(__dirname, 'web', 'full-edit.js'));
const { cameraProjection, lodDispersedRows, lodRecordReader, lodRimSupport } = Function(
  projection + '\n' + lod + '\nreturn {cameraProjection, lodDispersedRows, lodRecordReader, lodRimSupport};')();
const scratch = new Float64Array(3 * 4096);
const normal = { magnitude: 1, center: [0, 0, 0], span: 2 };
const camera = { width: 800, height: 520, normal, view: { yaw: 0, pitch: 0, zoom: 1 }, refine: true };
const box = [630, 180, 896, 400];
const mixed = { F64: 'getFloat64', F32: 'getFloat32', I16: 'getInt16' };

function exercise(n, type, pose, crop, boundary) {
  const fields = [{ name: 'y', offset: 1, type }, { name: 'z', offset: 9, type }, { name: 'x', offset: 17, type }];
  const stride = 27, info = { fields, points: n, stride, recordLimitBytes: n * stride };
  const rows = lodDispersedRows(info), reader = lodRecordReader(info, mixed);

  const data = new DataView(rows.bytes.buffer, rows.bytes.byteOffset, rows.bytes.length);
  const write = data[mixed[type].replace('get', 'set')].bind(data);
  const project = cameraProjection(800, 520, pose), expected = [];
  const fixed = pose === camera.view;
  for (let i = 0; i < n; i++) {
    const x = boundary ? (boundary.sx - 400) / 288 : fixed ? 1.5 : (i % 301) / 70 - 2;
    const y = fixed ? 0 : (i % 115) / 57 - 1;
    const z = boundary ? (249.6 - boundary.sy) / 288 : fixed ? 0 : (i % 191) / 99 - 1;
    write(stride * i + 17, !fixed && i % 283 === 0 ? NaN : x, true);
    write(stride * i + 1, y, true);
    write(stride * i + 9, z, true);
  }
  rows.finish(reader);
  const padded = new Uint8Array(rows.bytes.length + 17).subarray(17);
  padded.set(rows.bytes);
  rows.bytes = padded;
  const visit = reader(rows.bytes, (x, y, z) => {
    const {sx, sy, depth} = project(x, y, z, {});
    if (sx >= crop[0] && sx < crop[2] && sy >= crop[1] && sy < crop[3] &&
        Math.abs(depth) <= 2 && (sx < 0 || sx >= 800 || sy < 0 || sy >= 520)) expected.push(sx, sy, depth);
  });
  for (let i = 0; i < n; i++) visit(i * stride);
  const truth = expected.length && expected.length < 3 * 16384 ? Float64Array.from(expected) : null;
  const actual = lodRimSupport({ ...camera, view: pose }, crop, rows, reader, stride, scratch);
  assert.deepEqual(actual, truth);
  if (boundary) {
    // The rejected crop strictly contains the working one. Its projected
    // sample must still be in range, so an empty answer tests the guard.
    assert.equal(actual?.length, 3, boundary.label);
    assert.equal(lodRimSupport(camera, boundary.invalid, rows, reader, stride, scratch), null, boundary.label);
  }
  if (actual) {
    assert.equal(actual.buffer.byteLength, actual.byteLength);
    assert.deepEqual(structuredClone(actual, { transfer: [actual.buffer] }), truth);
    assert.equal(scratch.byteLength, 3 * 4096 * 8);
  }
  assert.equal(lodRimSupport({ ...camera, refine: false }, crop, rows, reader, stride, scratch), null);
  assert.equal(lodRimSupport(camera, crop, { ...rows, count: 1048577 }, reader, stride, scratch), null);
}

for (const type of ['F32', 'F64']) {
  for (const n of [1, 4095, 4096, 4097, 16383, 16384, 16385]) exercise(n, type, camera.view, box);
  // The grid rounds the right and bottom edges up by one for odd canvas sizes.
  for (const [label, sx, sy, crop, invalid] of [
    ['left', -127.5, 120, [-128, 2, 80, 200], [-129, 2, 80, 200]],
    ['top', 150, -127.5, [120, -128, 280, 80], [120, -129, 280, 80]],
    ['right', 928.5, 120, [710, 2, 929, 200], [710, 2, 930, 200]],
    ['bottom', 150, 648.5, [120, 450, 280, 649], [120, 450, 280, 650]],
    ['width', -8, 120, [-128, 2, 514, 200], [-128, 2, 515, 200]],
    ['height', 150, -8, [120, -128, 280, 514], [120, -128, 280, 515]],
  ]) exercise(1, type, camera.view, crop, { label, sx, sy, invalid });
}
for (const type of ['F32', 'F64', 'I16']) {
  for (const crop of [box, [-96, 155, 255, 481], [188, -96, 643, 54], [422, 304, 896, 616],
    [-98, 2, 80, 200], [-128, -128, 514, 514], [287, 7, 929, 649]]) {
    exercise(20000, type, { yaw: .48, pitch: .73, zoom: 1.2, panX: -.17, panY: .04 }, crop);
  }
}
console.log('Rim projection, reordered coordinates, transfer ownership and capacity limits passed.');
