'use strict';
// A large opening in the samples, a foreground sheet,
// and a 3px through-channel. The same scene as check_infer_sector.cjs,
// with index samples only along the *offscreen continuation* of the slit.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const source = fs.readFileSync(process.argv[2] || path.join(__dirname, 'web', 'infer.js'), 'utf8');
const { inferLodSurfaces, extendLodBoundary } =
  Function('"use strict";\n' + source + '\nreturn {inferLodSurfaces, extendLodBoundary};')();

function scene(mirror) {
  const w = 450, h = 268, cx = w - 120, cy = h - 39, zoom = 8.4;
  const scale = Math.min(w * .36, h * .6) * zoom;
  const plane = (x, y) => 70 + .18*x + .29*y;
  const norm = Math.hypot(1, .15);
  const outlet = (x, y) => (y - .15*(x - 144)) / norm;
  const channel = (x, y) => (x + 60 - .15*y) / norm;
  const flip = x => mirror ? w - x : x;
  const xyz = [], rgb = [], extra = [], floor = [.2, .7, .8];
  function push(x, y, dz, front) {
    const u = cx + x, v = cy + y, z = plane(x, y) + dz;
    const seen = u < w && v < h;
    (seen ? xyz : extra).push(flip(u), v, z / (scale + .22*z));
    if (seen) rgb.push(...(front ? [1, 0, 0] : floor));
  }
  let seed = 27;
  const jitter = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2**31 - 1;
  for (let i = -304; i <= 214; i += 2) for (let j = -204; j <= 118; j += 2) {
    const x = i + .8*jitter(), y = j + .8*jitter(), noise = .23*jitter();
    if ((i + 215)**2 + (j + 142)**2 < 14**2) continue;
    if (Math.abs(i) < 144 && j > -40 && j < 40 + .14*i) continue;
    const coarse = y >= h - cy ||
      (x >= 90 && Math.abs(y) > 12 && (y > -68 || x >= 120)) ||
      (x >= -50 && x < 90 && Math.abs(y) <= 66);
    if (coarse && (i % 4 || j % 4)) continue;
    if (x > 0 && Math.abs(outlet(x, y)) < 2) continue;
    if (Math.abs(channel(x, y)) < 1.5) continue;
    const front = j <= -40 && i <= 100;
    push(x, y, noise + (front ? 78 : 0), front);
  }
  push(0, -31, 78, true);
  const p = Float64Array.from(xyz), c = Float32Array.from(rgb), rim = {};
  const base = inferLodSurfaces(p, c, w, h, zoom, true, true, true, w/2, h*.48, {rim});
  assert(base.indices.length && rim.cells.length && extra.length, 'empty test fixture');
  const original = structuredClone(base);
  const points = [], reversed = [];
  for (let y = 43; y < 118; y += 3) {
    const x = -60 + .15*y, z = plane(x, y);
    const row = [flip(cx + x), cy + y, z / (scale + .22*z)];
    points.push(...row);
    reversed.unshift(...row);
  }

  function solve(rows) {
    const support = {samples: Float64Array.from(extra), tree: Float64Array.from(rows)};
    const mesh = extendLodBoundary(base, rim, support, p, c, w, h, zoom, w/2, h*.48);
    assert.deepEqual(base, original);
    const cells = (mesh.indices.length - base.indices.length) / 6;
    assert(Number.isInteger(cells) && cells >= 32 && 5*cells <= rim.cells.length);
    assert.equal(mesh.patches, base.patches + 1);
    return mesh;
  }

  const prior = solve([]), next = solve(points);
  assert(next.indices.length > prior.indices.length, 'missing supported growth');
  for (const field of ['vertices', 'indices'])
    assert.deepEqual(next[field].subarray(0, prior[field].length), prior[field]);
  assert.deepEqual(solve(reversed), next);
  const conflict = points.map((v, i) => i % 3 === 2 ? v + .13 : v);
  // No bilateral proof from repeated, same-cell mixed or nearby points.
  for (const rows of [points.slice(0, 3), points.slice(0, 18), conflict,
    points.concat(conflict), points.concat(points), points.concat([0]),
    points.concat(new Array(2049*3 - points.length).fill(0))])
    assert.deepEqual(solve(rows), prior);

  const v = next.vertices;
  let side = 0, clearance = Infinity;
  for (let k = base.indices.length; k < next.indices.length; k++) {
    const j = 6*next.indices[k], x = flip(v[j]) - cx, y = v[j+1] - cy;
    const d = v[j+2], t = channel(x, y);
    if (!side) side = Math.sign(t);
    assert(t*side > 1.5 && outlet(x, y) >= 2, 'crossed a channel');
    clearance = Math.min(clearance, t*side);
    assert(Math.abs(d*scale/(1 - .22*d) - plane(x, y)) < .1, 'wrong depth');
    for (let i = 0; i < 3; i++) assert(Math.abs(v[j+3+i] - floor[i]) < 1e-5);
  }
  const count = q => (q.indices.length - base.indices.length)/6;
  console.log({mirror, before: count(prior), after: count(next), clearance});
  return side;
}
assert.equal(scene(false), scene(true), 'mirroring switched the accepted side');
