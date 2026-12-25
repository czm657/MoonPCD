'use strict';

// A 280 x 80 gap on a tilted sheet, with a second layer along the upper rim.
// Check the inferred vertices against the analytical surface, not a stored image.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, 'web', 'infer.js'), 'utf8');
const infer = Function('"use strict";\n' + src + '\nreturn inferLodSurfaces;')();

const scale = 288 * 7;
const depth = (x, y) => 80 + .18 * x + .28 * y;
const color = [.56, .48, .28];
function makeSheet({ jump = 78, noise = .25, slit, split, both, spike, border }) {
  const xyz = [], rgb = [];
  let seed = 31;
  const jitter = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 31 - 1);
  for (let u = -199; u < 200; u += 2) for (let v = -139; v < 140; v += 2) {
    const x = u + .8 * jitter(), y = v + .8 * jitter(), e = noise * jitter();
    if (Math.abs(u) < 140 && Math.abs(v) < 40) continue;
    if (slit && Math.abs(u) < 2 && (slit === 'through' || v < 0)) continue;
    const px = (border ? 685 : 400) + x;
    if (px >= 800) continue;
    const other = v < -40 || (both && v > 40);
    const h = depth(x, y) + (other ? jump : 0) + (split && x >= 0 ? 20 : 0) + e;
    xyz.push(px, 258 + y, h / (scale + .22 * h));
    rgb.push(...(other ? [.2, .7, .6] : color));
  }
  if (spike) {
    xyz.push(400, 258, .42);
    rgb.push(1, 0, 0);
  }
  return [Float64Array.from(xyz), Float32Array.from(rgb), 800, 520, 7, true];
}

for (const config of [{}, { noise: .5 }, { jump: -78 }]) {
  const input = makeSheet(config);
  assert.equal(infer(...input, false).indices.length, 0);
  const { vertices: v, indices } = infer(...input, true);
  assert.ok(indices.length > 6000);
  let central = false;
  for (let i = 0; i < v.length; i += 6) {
    const x = v[i] - 400, y = v[i + 1] - 258;
    if (Math.abs(x) < 4 && Math.abs(y) < 4) central = true;
    const actual = scale * v[i + 2] / (1 - .22 * v[i + 2]);
    assert.ok(Math.abs(actual - depth(x, y)) < .25);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(v[i + k + 3] - color[k]) < 1e-5);
  }
  assert.ok(central);
}
for (const config of [{ slit: 'through' }, { slit: 'open' }, { split: true }, { both: true },
    { spike: true }, { border: true }, { noise: 12 }]) {
  assert.equal(infer(...makeSheet(config), true).indices.length, 0, JSON.stringify(config));
}
console.log('Wide gaps, layer separation, open rims, depth conflicts and frame borders passed.');
