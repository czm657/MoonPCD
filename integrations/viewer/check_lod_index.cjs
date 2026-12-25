'use strict';
// Offline cold LOD regression. Pass the built HTML, or set LOD_VIEWER.
// Only synthetic, unaligned rows are used. No installed test packages.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const viewer = process.argv[2] || process.env.LOD_VIEWER ||
  path.join(__dirname, '../../_build/moonpcd-viewer.html');
const script = fs.readFileSync(viewer, 'utf8').match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1];
const decoder = Function('const exports={};' + script + ';return exports;')();
function make(points, mixed, tag = 7) {
  const stride = mixed ? 37 : 33;
  const header = Buffer.from('VERSION .7\nFIELDS tag z y x id aux\nSIZE 1 4 4 ' +
    (mixed ? 8 : 4) + ' 4 8\nTYPE U F F F U F\nCOUNT 1 1 1 1 1 2\nWIDTH ' +
    points + '\nHEIGHT 1\nPOINTS ' + points + '\nDATA binary\n');
  const data = Buffer.alloc(points * stride + 3).subarray(3);
  for (let i = 0; i < points; i++) {
    const p = i * stride;
    const j = Math.imul(i, 567403) & 1048575;
    const x = i < 2 ? i * 2 - 1 : i % 91 === 0 ? NaN : (j % 1024 - 512) / 512;
    data[p] = tag;
    data.writeFloatLE(i < 2 ? x : -0, p + 1);
    data.writeFloatLE(i < 2 ? x : ((j >> 10) - 512) / 512, p + 5);
    if (mixed) data.writeDoubleLE(x, p + 9);
    else data.writeFloatLE(x, p + 9);
    data.writeUInt32LE(i, p + stride - 20);
    data.writeDoubleLE(1 + i * Number.EPSILON, p + stride - 16);
    data.writeBigUInt64LE(0x7ff8000000001234n, p + stride - 8);
  }
  return { data, points, stride, mixed, open: () => decoder.lod_session(header, header.length + data.length) };
}
function check(f) {
  const { data, points, stride, mixed } = f;
  const s = f.open();
  const pass = (fn, n) => {
    for (let first = 0; first < points; first += n) {
      const block = Uint8Array.from(data.subarray(first * stride, (first + n) * stride));
      assert.equal(fn(first, block), '');
      block.fill(0); // the builder cannot borrow a caller's working buffer
    }
  };
  pass(s.scan, 27877);
  assert.equal(s.begin(), '');
  pass(s.add, 5639);
  const { samples, depth, recordBytes } = s.finish().info;
  assert(samples > 0 && samples <= 262144 && recordBytes === samples * stride);
  assert(recordBytes <= 33554432);
  if (points > 262144) assert(depth < 10);
  // Determine the finest allowed grid independently of the builder. Bounds
  // are exactly [-1,1] from the first two rows. Keep the first row per cell.
  function representatives(d) {
    const side = 2 ** d;
    const cell = v => Math.min(side - 1, Math.floor((v + 1) * side / 2));
    const seen = new Set(), ids = [];
    for (let i = 0; i < points; i++) {
      const p = i * stride;
      const x = mixed ? data.readDoubleLE(p + 9) : data.readFloatLE(p + 9);
      if (Number.isNaN(x)) continue;
      const key = (cell(x) * side + cell(data.readFloatLE(p + 5))) * side + cell(data.readFloatLE(p + 1));
      if (!seen.has(key)) { seen.add(key); ids.push(i); }
    }
    return ids;
  }
  const ids = representatives(depth);
  assert.equal(ids.length, samples);
  if (depth < 10) assert(representatives(depth + 1).length > 262144);
  const rows = s.view(samples, () => 1);
  assert.deepEqual(rows.info.indexes, ids);
  for (let i = 0; i < ids.length; i++) {
    const p = ids[i] * stride;
    assert.equal(data.compare(rows.bytes, i * stride, (i + 1) * stride, p, p + stride), 0);
  }
  assert.deepEqual(s.view(1, () => 1).info.indexes, [0]);
  assert.deepEqual(s.view(1, () => -1).info.indexes, []);
  assert(s.finish().info.error);
  console.log(JSON.stringify({ mixed, points, samples, depth, recordBytes }));
}
for (const mixed of [false, true]) {
  check(make(47, mixed));
  check(make(277777, mixed));
  const f = make(21, mixed);
  const { data, stride } = f;
  const start = () => {
    const s = f.open();
    assert.equal(s.scan(0, data), '');
    assert.equal(s.begin(), '');
    return s;
  };
  assert(f.open().scan(0, data.subarray(1)));
  assert(f.open().scan(1, data.subarray(stride)));
  assert(f.open().begin());
  assert(start().add(0, data.subarray(1)));
  assert(start().add(1, data.subarray(stride)));
  assert(start().finish().info.error);
  for (const axis of [true, false]) {
    const bad = Buffer.from(data);
    if (axis) bad.writeFloatLE(Infinity, 4 * stride + 5);
    else bad.writeDoubleLE(-Infinity, 5 * stride - 8);
    const reason = axis ? /point 5 y\[0\]: infinity/ : /point 5 aux\[1\]: infinity/;
    assert.match(f.open().scan(0, bad), reason);
    assert.match(start().add(0, bad), reason);
  }
  const outside = Buffer.from(data);
  outside.writeFloatLE(-2, 9 * stride + 1);
  assert.match(start().add(0, outside), /outside bounds at point 10/);
  for (let p = 0; p < data.length; p += stride) outside.writeFloatLE(NaN, p + 5);
  const empty = f.open();
  assert.equal(empty.scan(0, outside), '');
  assert(empty.begin());
  check(make(47, mixed, 89));
}
console.log('LOD index OK');
