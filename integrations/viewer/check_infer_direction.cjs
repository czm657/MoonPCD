'use strict';

// A tilted plate has a rectangular gap reaching past the viewport. A
// raised layer covers the near corner and part of the far, offscreen rim.
// Evaluate the real worker functions without exposing test labels to them.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(process.argv[2] || path.join(__dirname, 'web', 'infer.js'), 'utf8');
const { inferLodSurfaces, extendLodBoundary } =
  Function(source + '\nreturn {inferLodSurfaces, extendLodBoundary};')();

function plate({ mirror, sparse, slit, slope = 0, offset = 0, cx = 310, both, split, spike } = {}) {
  const w = 400, h = 240, zoom = 8, scale = .36 * w * zoom, cy = 120;
  const plane = (x, y) => 80 + .18 * x + .28 * y;
  const xyz = [], rgb = [], extra = [], color = [.2, .7, .8];
  let seed = 31;
  const jitter = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 31 - 1);
  function put(x, y, depth, foreground) {
    const u = cx + x;
    (u >= w ? extra : xyz).push(mirror ? w - u : u, cy + y, depth / (scale + .22 * depth));
    if (u < w) rgb.push(...(foreground ? [.7, .3, .1] : color));
  }
  for (let i = -182; i <= 214; i += 2) for (let j = -108; j <= 108; j += 2) {
    const x = i + .8 * jitter(), y = j + .8 * jitter(), noise = .23 * jitter();
    if (Math.abs(i) < 140 && Math.abs(j) < 40) continue;
    // Generate all jitter before deleting observations. A sparse outside
    // ring can still wind across a 3px channel between adjacent rays.
    if (sparse && cx + x >= w && Math.abs(y) > 12 && (i % 4 || j % 4)) continue;
    if (slit && x > 0 && Math.abs(y - offset - slope * (x - 140)) < 1.5 * Math.hypot(1, slope)) continue;
    const other = (j <= -40 && i <= -30) || (i >= 140 && j <= -10) || (both && j >= 40);
    put(x, y, plane(x, y) + noise + (other ? 78 : 0) + (split && i > 0 ? 50 : 0), other);
  }
  if (spike) put(0, 0, 320, true);
  const p = Float64Array.from(xyz), c = Float32Array.from(rgb), rim = {};
  const base = inferLodSurfaces(p, c, w, h, zoom, true, true, true, w / 2, .48 * h, { rim });
  const result = extendLodBoundary(base, rim, Float64Array.from(extra), p, c, w, h, zoom, w / 2, .48 * h);
  assert.equal(base.indices.length, 0);
  const v = result.vertices;
  for (let i = 0; i < v.length; i += 6) {
    assert.ok(v[i] >= 0 && v[i] <= w && v[i+1] >= 0 && v[i+1] <= h);
    const d = v[i+2] * scale / (1 - .22 * v[i+2]);
    const x = (mirror ? w - v[i] : v[i]) - cx;
    assert.ok(Math.abs(d - plane(x, v[i+1] - cy)) < .1, 'wrong plate depth');
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(v[i+3+k] - color[k]) < 1e-5, 'wrong plate color');
  }
  return result.indices.length / 3;
}

for (const mirror of [false, true]) {
  assert.ok(plate({ mirror }) > 7500, 'lost a bounded plate with a distant second layer');
  assert.ok(plate({ mirror, sparse: true }) > 7500, 'lost the uncut sparse control');
  for (const slope of [0, .2]) {
    assert.equal(plate({ mirror, sparse: true, slit: true, slope }), 0, 'crossed a 3px slit');
  }
}
// Shift the cut without moving any surviving returns. Half-pixel bins
// alone can miss these exits even with a winding around the cavity.
for (const slope of [-.31, -.2, -.1, 0, .1, .2, .31]) {
  for (const offset of [0, 4]) {
    assert.equal(plate({ sparse: true, slit: true, slope, offset }), 0,
      'crossed a 3px slit at slope ' + slope + ', offset ' + offset);
  }
}
for (const settings of [{ cx: 266 }, { both: true }, { split: true }, { spike: true }]) {
  assert.equal(plate(settings), 0, JSON.stringify(settings));
}
console.log('Distant rim, mirrored and oblique openings, depth and on-screen conflicts passed.');
