'use strict';
// Tilted plate with a coarser scan region, an upper foreground sheet
// and a 3px exit. Give each side a different observed colour.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const source = fs.readFileSync(process.argv[2] || path.join(__dirname, 'web', 'infer.js'), 'utf8');
const { inferLodSurfaces, extendLodBoundary } =
  Function(source + '\nreturn {inferLodSurfaces, extendLodBoundary};')();

function scene({ mirror = false, slope = .1, fault = false, corner = 0, spike = false } = {}) {
  const w = 400, h = 240, zoom = 8, scale = .36 * w * zoom, cx = 310, cy = 120;
  const plane = (x, y) => 80 + .18*x + .28*y;
  const gap = (x, y) => (y - 4 - slope * (x - 140)) / Math.hypot(1, slope);
  const xyz = [], rgb = [], extra = [];
  let seed = 31;
  const jitter = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2**31 - 1;
  for (let i = -182; i <= 214; i += 2) for (let j = -108; j <= 108; j += 2) {
    const x = i + .8*jitter(), y = j + .8*jitter(), noise = .23*jitter();
    if (Math.abs(i) < 140 && Math.abs(j) < 40) continue;
    if (x >= 90 && Math.abs(y) > 12 && (i % 4 || j % 4)) continue;
    if (x >= -50 && x < 90 && Math.abs(y) <= 72 && (i % 4 || j % 4)) continue;
    if (x > 0 && Math.abs(gap(x, y)) < 1.5) continue;
    if (corner && Math.abs(x - corner) < 3 && gap(x, y) > 0) continue;
    const front = j <= -40 && (i <= 120 || i >= 140);
    const z = plane(x, y) + noise + (front ? 78 : 0) + (fault && x > 0 ? 50 : 0);
    const u = cx + x;
    (u >= w ? extra : xyz).push(mirror ? w - u : u, cy + y, z / (scale + .22 * z));
    if (u < w) rgb.push(...(front ? [1, 0, 0] : gap(x, y) > 0 ? [.2, .7, .8] : [.8, .1, .6]));
  }
  if (spike) { xyz.push(mirror ? w - cx : cx, cy, .4); rgb.push(1, 0, 0); }
  const p = Float64Array.from(xyz), c = Float32Array.from(rgb), rim = {};
  const base = inferLodSurfaces(p, c, w, h, zoom, true, true, true, w/2, h*.48, { rim });
  const mesh = extendLodBoundary(base, rim, Float64Array.from(extra), p, c, w, h, zoom, w/2, h*.48);
  let min = Infinity, lower = 0, upper = 0, worst = 0;
  for (let j = base.indices.length; j < mesh.indices.length; j++) {
    const k = 6 * mesh.indices[j], v = mesh.vertices;
    const x = (mirror ? w - v[k] : v[k]) - cx, y = v[k+1] - cy;
    const d = v[k+2] * scale / (1 - .22*v[k+2]);
    worst = Math.max(worst, Math.abs(d - plane(x, y)));
    const offset = gap(x, y);
    min = Math.min(min, Math.abs(offset));
    if (offset > 0) lower++; else upper++;
    const expected = offset > 0 ? [.2, .7, .8] : [.8, .1, .6];
    for (let a = 0; a < 3; a++) {
      assert.ok(Math.abs(v[k+3+a] - expected[a]) < 1e-5, 'colour crossed the exit');
    }
  }
  return { count: (mesh.indices.length - base.indices.length) / 3, min, lower, upper, worst };
}
for (const mirror of [false, true]) for (const slope of [.1, .2]) {
  const r = scene({ mirror, slope });
  assert.ok(r.count > 3000, 'missing independently supported bank');
  assert.ok(r.lower > 0 && !r.upper && r.min >= 8 && r.worst < .1, 'unsafe local fit');
}
for (const options of [{ spike: true }, { fault: true }, { corner: 15 }, { corner: 55 }]) {
  assert.equal(scene(options).count, 0, 'ambiguous opening or layer: ' + JSON.stringify(options));
}
console.log('Independent side fits, mirrored clearances, colour, depth and turned exits passed.');
