'use strict';
// A tilted plate extends beyond the viewport. Compare a closed hole with
// the same observations minus one row from the far bank through the edge.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(process.argv[2] || path.join(__dirname, 'web', 'infer.js'), 'utf8');
const { inferLodSurfaces, extendLodBoundary } =
  Function(source + '\nreturn {inferLodSurfaces, extendLodBoundary};')();

function test(center, mirror, open) {
  const xyz = [], rgb = [], observations = [];
  const w = 800, h = 520, zoom = 8, scale = 288 * zoom;
  let seed = 31;
  const jitter = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2**31 - 1);
  for (let i = -430; i < 258; i += 2) for (let j = -160; j < 160; j += 2) {
    const u = i + .8 * jitter(), v = j + .8 * jitter(), noise = .23 * jitter();
    if (Math.abs(i) < 140 && Math.abs(j) < 40) continue;
    if (open && i > 0 && j === 0) continue;
    const depth = 80 + .18 * u + .28 * v + (j <= -40 ? 78 : 0) + noise;
    const x = mirror ? w - center - u : center + u;
    const y = 262 + v, z = depth / (scale + .22 * depth);
    if (x < 0 || x >= w) observations.push(x, y, z);
    else { xyz.push(x, y, z); rgb.push(.3, .7, .8); }
  }
  const p = Float64Array.from(xyz), color = Float32Array.from(rgb), rim = {};
  const base = inferLodSurfaces(p, color, w, h, zoom, true, true, true, w / 2, h * .48, { rim });
  assert.ok(rim.box);
  const result = extendLodBoundary(base, rim, Float64Array.from(observations),
    p, color, w, h, zoom, w / 2, h * .48);
  if (open) assert.equal(result.indices.length, base.indices.length, 'Missing row was bridged');
  else assert.ok(result.indices.length > base.indices.length + 8000 * 3, 'Closed sheet was lost');
}

for (const center of [666, 690]) for (const mirror of [false, true]) {
  test(center, mirror, false);
  test(center, mirror, true);
}
console.log('Dense jittered rim: four closed sheets retained and four missing rows kept open.');
