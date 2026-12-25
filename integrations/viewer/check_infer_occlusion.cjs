'use strict';

// Tilted sheet with a recessed cut in its upper edge. All visible samples
// outside the cut come from the same sheet, except for the upper bank.
// No colour cue, camera history, hidden samples or precomputed masks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const file = process.argv[2] || path.join(__dirname, 'web', 'infer.js');
const infer = Function('"use strict";\n' + fs.readFileSync(file, 'utf8') + '\nreturn inferLodSurfaces;')();

function test(angle, mode) {
  const xyz = [], rgb = [], cs = Math.cos(angle), sn = Math.sin(angle);
  let seed = 1234;
  const rand = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2**32 - .5;
  for (let i = -228; i < 228; i += 2) for (let j = -138; j < 138; j += 2) {
    const x = i + rand() * 1.6, y = j + rand() * 1.6, noise = .2 * rand();
    if ((Math.abs(x) < 62 && Math.abs(y) < 18) ||
        (Math.abs(x) < 36 && y < 0 && y > -34)) continue;
    let z = 50 + .13 * x + .32 * y + noise;
    if (y < -18 && Math.abs(x) < 62) {
      if (mode === 'mixed') z += (i + j) % 4 ? 75 : -75;
      else if (mode === 'back') z -= 75;
      else if (mode === 'spike' && i === 0 && j === -50) z -= 75;
      else z += 75;
    }
    xyz.push(x * cs - y * sn + 400, y * cs + x * sn + 260, z / (1440 + .22 * z));
    rgb.push(.25, .5, .75);
  }
  const { vertices: v, indices: f } = infer(Float64Array.from(xyz), Float32Array.from(rgb), 800, 520, 5);
  let exposed = 0, center = 0;
  for (let i = 0; i < f.length; i += 3) {
    let x = -400, y = -260;
    for (let j = i; j < i + 3; j++) {
      x += v[6 * f[j]] / 3;
      y += v[6 * f[j] + 1] / 3;
    }
    const u = x * cs + y * sn, t = y * cs - x * sn;
    if (Math.abs(u) < 33 && t < -21) exposed++;
    if (Math.abs(u) < 50 && Math.abs(t) < 12) center++;
  }
  assert(center > 1800, 'Interior sheet lost');
  if (mode === 'mixed') assert.equal(exposed, 0, 'Extrapolation across a mixed-depth edge');
  else assert(exposed > 700, 'Single-sided blocker rejected');
}

for (const mode of ['mixed', 'front', 'back', 'spike']) {
  test(0, mode);
  for (const angle of [.26, -.15, Math.PI / 2, Math.PI]) test(angle, mode);
}
console.log('Conflicting depth, single-sided occluders, isolated return and supported interior passed.');
