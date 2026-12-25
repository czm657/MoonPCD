'use strict';

// A wavy scan can fragment one long, narrow opening into several apparent holes.
// Never pass the missing region or its orientation to the estimator.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, 'web', 'infer.js'), 'utf8');
const infer = Function('"use strict";\n' + src + '\nreturn inferLodSurfaces;')();

const opened = [
  (x, y) => Math.abs(x) < 3,
  (x, y) => Math.abs(x - y) < 3 * Math.SQRT2,
  (x, y) => Math.abs(Math.hypot(x, y) - 62) < 3,
];
const closed = (x, y) => Math.abs(x) < 30 && Math.abs(y) < 18;
for (const omit of [...opened, closed]) {
  const xyz = [];
  for (let j = -75; j <= 75; j++) for (let i = -94; i <= 94; i++) {
    const x = 2.55 * i + .88 * Math.sin(i * 7 + j * 9);
    const y = 2.55 * j + .88 * Math.cos(i * 13 - j * 3);
    const z = 50 + .24 * x - .19 * y;
    if (omit(x, y)) continue;
    xyz.push(250 + x, 200 + y, z / (900 + .22 * z));
  }
  const result = infer(Float64Array.from(xyz), new Float32Array(xyz.length), 500, 400, 5);
  if (omit !== closed) assert.equal(result.indices.length, 0);
  else {
    assert.equal(result.patches, 1);
    assert.ok(result.indices.length > 6 * 500);
  }
}
console.log('Jittered straight, diagonal and annular slits and a closed sheet passed.');
