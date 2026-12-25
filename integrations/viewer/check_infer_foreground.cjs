'use strict';
// A sloping plate meets four surfaces of different depths. The two
// long edges near the corners have locally competing measurements.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(process.argv[2] || path.join(__dirname, 'web', 'infer.js'), 'utf8');
const infer = Function('"use strict";\n' + src + '\nreturn inferLodSurfaces;')();

function test(mode, quarterTurn) {
  const xyz = [], rgb = [];
  let seed = 94;
  const noise = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2**32 - .5);
  for (let j = -46; j <= 46; j++) for (let i = -60; i <= 60; i++) {
    const x = 2*i + 1.7*noise(), y = 2*j + 1.7*noise(), error = .1*noise();
    if (Math.abs(x) < 18 && Math.abs(y) < 10) continue;
    const sector = 2 * (Math.atan2(y / 10, x / 18) + Math.PI) / Math.PI;
    const layer = sector % 1 < .55 ? 24 * (1 + Math.floor(sector)) : 0;
    const shift = mode === 'front' ? layer : mode === 'behind' ? -layer :
      mode === 'single' && i === 0 && j === -8 ? 65 : 0;
    const d = 50 + .15*x + .92*y + error + shift;
    xyz.push(200 + (quarterTurn ? -y : x), 150 + (quarterTurn ? x : y), d / (720 + .22*d));
    rgb.push(.2, .6, .8);
  }
  const { vertices: v, indices: f } = infer(Float64Array.from(xyz), Float32Array.from(rgb), 400, 300, 5);
  let exposed = 0, inside = 0;
  for (let i = 0; i < f.length; i += 3) {
    let u = 0, t = 0;
    for (let j = 0; j < 3; j++) {
      u += v[6*f[i+j]] - 200;
      t += v[6*f[i+j]+1] - 150;
    }
    const x = (quarterTurn ? t : u) / 3, y = (quarterTurn ? -u : t) / 3;
    if (Math.abs(x) < 9 && Math.abs(y) < 5) inside++;
    // Two opposed 2px squares inside the known raised sectors.
    if (Math.abs(Math.abs(x) - 17) < 1 && Math.abs(y - Math.sign(x)*7) < 1) exposed++;
  }
  assert(inside >= 80, 'The supported middle of the plate was lost');
  assert.equal(exposed, mode === 'front' ? 0 : 4, mode);
}

for (const mode of ['front', 'behind', 'flat', 'single']) {
  for (const rotated of [false, true]) test(mode, rotated);
}
console.log('Foreground collar, rear layer, isolated return and rotation passed.');
