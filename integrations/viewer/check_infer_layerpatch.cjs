'use strict';
// A noisy plate touching two canvas edges, an upper occluder and an oblique outlet.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const src = fs.readFileSync(process.argv[2] || path.join(__dirname, 'web', 'infer.js'), 'utf8');
const { inferLodSurfaces, extendLodBoundary } =
  Function('"use strict";\n' + src + '\nreturn {inferLodSurfaces, extendLodBoundary}')();

function scene(mirror, tilt, { spike, corner, displace, pair, tips = [], gap = 1.8 } = {}) {
  const w = 434, h = 254, zoom = 8, scale = Math.min(w*.36, h*.6)*zoom, cx = 314, cy = 215;
  const xyz = [], rgb = [], extra = [];
  const plane = (x, y) => 80 + .18*x + .28*y;
  const slit = (x, y) => (y - tilt*(x - 140)) / Math.hypot(1, tilt);
  let seed = 31;
  const jitter = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2**31 - 1;
  for (let i = -304; i <= 214; i += 2) for (let j = -204; j <= 118; j += 2) {
    const x = i + .8*jitter(), y = j + .8*jitter(), noise = .23*jitter();
    if (Math.abs(i) < 140 && j > -40 && j < 40 + .14*i) continue;
    // Use two sampling pitches, retaining observations on the banks of the slit.
    if (y >= h - cy && (i%4 || j%4)) continue;
    if (x >= 90 && Math.abs(y) > 12 && (y > -68 || x >= 120) && (i%4 || j%4)) continue;
    if (x >= -50 && x < 90 && Math.abs(y) <= 66 && (i%4 || j%4)) continue;
    if (x > 0 && Math.abs(slit(x, y)) < gap) continue;
    if (corner && x < 0 && y > 0 && Math.abs(x + 85) < 2) continue;
    const foreground = j <= -40 && i <= 100;
    const z = plane(x, y) + noise + (foreground ? 78 : 0) + (displace && x < -110 && y > 0 ? 60 : 0);
    const u = cx+x, v = cy+y, seen = u < w && v < h;
    (seen ? xyz : extra).push(mirror ? w-u : u, v, z/(scale + .22*z));
    if (seen) rgb.push(...(foreground ? [1,0,0] : [.2,.7,.8]));
  }
  for (const [x, y, dz] of tips) {
    const z = plane(x,y) + dz;
    xyz.push(mirror ? w-cx-x : cx+x, cy+y, z/(scale+.22*z));
    rgb.push(1,0,0);
  }
  if (spike) {
    xyz.push(mirror ? w-cx+100 : cx-100, cy+1, .4);
    rgb.push(1,0,0);
  }
  // The lip and the floor share a 2px bin but fall in different pixels.
  if (pair) for (const side of [-1, 1]) {
    const x = -129 + .89*side, y = 10 - .89*side;
    const z = plane(x, y) - (side < 0 ? 48 : 0);
    xyz.push(mirror ? w-cx-x : cx+x, cy+y, z/(scale + .22*z));
    rgb.push(.2,.7,.8);
  }
  const p = Float64Array.from(xyz), c = Float32Array.from(rgb), rim = {};
  const base = inferLodSurfaces(p, c, w, h, zoom, true, true, true, w/2, h*.48, {rim});
  const mesh = extendLodBoundary(base, rim, Float64Array.from(extra), p, c, w, h, zoom, w/2, h*.48);
  const v = mesh.vertices;
  let worst = 0;
  for (let i = base.indices.length; i < mesh.indices.length; i += 3) {
    let sign = 0;
    for (let j = i; j < i + 3; j++) {
      const k = 6*mesh.indices[j], x = (mirror ? w-v[k] : v[k])-cx, y = v[k+1]-cy;
      const z = v[k+2]*scale/(1-.22*v[k+2]), offset = slit(x,y);
      if (!sign) sign = Math.sign(offset);
      assert(sign*offset >= 8, 'triangle crossed the outlet');
      if (pair) assert(Math.hypot(x + 129.89, y - 10.89) > 3, 'patch too close to a deeper return');
      worst = Math.max(worst, Math.abs(z-plane(x,y)));
      for (const [t, expected] of [.2,.7,.8].entries()) {
        assert(Math.abs(v[k+3+t]-expected) < 1e-5, 'foreground colour leaked');
      }
    }
  }
  return {n:(mesh.indices.length-base.indices.length)/3, worst, mesh};
}

for (const mirror of [false,true]) for (const tilt of [.15,.4]) {
  const r = scene(mirror, tilt);
  assert(r.n > 0 && r.worst < .1, 'independent fit missing or wrong depth');
  assert.deepEqual(scene(mirror, tilt), r);
  const guarded = scene(mirror, tilt, {pair:true});
  // Both sampling directions of the shallow outlet have a dense far bank.
  // A single extra tip must not switch the entire bank on or off.
  if (tilt === .15) {
    const moved = scene(mirror, tilt, {tips:[[0,-31,78]]});
    assert(r.n > 256 && guarded.n > 256, 'dense far bank suppressed');
    assert(Math.abs(moved.n - r.n) <= r.n * .1, 'a single tip toggled the bank');
  }
  assert(guarded.n > 0 && guarded.worst < .1, 'lost independently supported cells');
  for (const change of [{spike:true},{displace:true},{corner:true},{gap:4}]) {
    assert.equal(scene(mirror, tilt, change).n, 0, JSON.stringify(change));
  }
  console.log('Local patch OK', {mirror, tilt, count:r.n, worst:r.worst});
}

// Move a measured tip of the upper occluder one pitch into the cavity.
// Only the independently supported far bank may survive the displacement.
for (const mirror of [false,true]) {
  for (const y of [-32,-31,-30]) {
    const tip = [0,y,78];
    const r = scene(mirror,.15,{tips:[tip]});
    assert(r.n > 0 && r.worst < .1, 'connected tip suppressed the whole bank');
    assert.deepEqual(scene(mirror,.15,{tips:[tip]}), r);
    for (const tips of [[[0,y,-78]], [[0,y,138]], [tip, [12,y,78]], [tip, [-100,1,78]]]) {
      assert.equal(scene(mirror,.15,{tips}).n, 0, 'isolated or repeated conflict');
    }
    for (const change of [{displace:true},{corner:true},{gap:4}]) {
      assert.equal(scene(mirror,.15,{tips:[tip], ...change}).n, 0, JSON.stringify(change));
    }
    console.log('Moving tip OK', {mirror, y, count:r.n, worst:r.worst});
  }
}
