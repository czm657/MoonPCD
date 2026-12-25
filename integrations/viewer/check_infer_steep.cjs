
'use strict';
// Offline. No point cloud, browser, or file access beyond the viewer source.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const source = fs.readFileSync(process.argv[2] || path.join(__dirname, 'web', 'infer.js'), 'utf8');
const infer = Function(source + ';return inferLodSurfaces')();
const size = 120;
function plate(angle = 0, cut = 0, jump = 0, other = false, width = size) {
  const scale = 5 * Math.min(.36 * width, .60 * size);
  const shift = Math.floor((width - size) / 4) * 2;
  const a = Math.sin(angle), b = Math.cos(angle);
  const distance = (x, y) => (x - 60) * a + (y - 60) * b - .1;
  const depth = (x, y) => 2.45 * (y - 60) + .4 * (x - 60);
  const points = [], colors = [];
  for (let y = 10; y < 111; y += 2) for (let x = 10; x < 111; x += 2) {
    if (Math.abs(distance(x, y)) < cut / 2) continue;
    const z = depth(x, y) + (distance(x, y) >= 0 ? jump : 0);
    points.push(x + shift, y, z / (scale + .22 * z));
    colors.push(.25, .5, .75);
    if (other) {
      points.push(x + shift, y, (z - 8) / (scale + .22 * (z - 8)));
      colors.push(1, 0, 0);
    }
  }
  const result = infer(Float64Array.from(points), Float32Array.from(colors), width, size, 5);
  const { vertices: v, indices: f } = result;
  if (other) return assert.equal(f.length, 0);
  assert.ok(f.length > 6 * 400);
  for (let i = 0; i < f.length; i += 3) {
    let lo = Infinity, hi = -Infinity;
    for (let j = i; j < i + 3; j++) {
      const k = f[j] * 6, x = v[k] - shift, y = v[k + 1], d = v[k + 2];
      const t = distance(x, y);
      lo = Math.min(lo, t); hi = Math.max(hi, t);
      assert.ok(x >= 10 && y >= 10 && x <= 110 && y <= 110);
      if (!jump) assert.ok(Math.abs(scale*d / (1 - .22*d) - depth(x, y)) < .0001);
    }
    if (cut || jump) assert.ok(hi <= -cut / 2 || lo >= cut / 2, [angle, cut, jump].join(' '));
  }
  return f.length;
}
const original = plate();
// The same steep surface stays dense even when the viewport grows.
// Check the 1024px transition and both sides of internal tile edges.
for (const width of [1024, 1025, 1200, 1440, 3840]) {
  assert.equal(plate(0, 0, 0, false, width), original);
  plate(.4, 3, 0, false, width);
  plate(.8, 0, 2, false, width);
  plate(0, 0, 0, true, width);
}
plate(0, 0, 0, true);
for (const angle of [0, .2, .4, .6, .8, 1, 1.2, 1.4, Math.PI / 2]) {
  plate(angle, 3);
  plate(angle, 0, 2);
  plate(angle, 0, 8);
}
console.log('Steep surfaces: closed, coincident layers, open slots and steps passed.');
