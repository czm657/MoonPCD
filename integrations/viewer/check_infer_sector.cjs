'use strict';
// Two sampling pitches and an elevated occluder, as in check_infer_layerpatch.
// The large cavity meets two viewport edges. A separate small hole ensures
// that keeping the ordinary mesh intact is a non-vacuous assertion.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const source = fs.readFileSync(process.argv[2] || path.join(__dirname, 'web', 'infer.js'), 'utf8');
const { inferLodSurfaces, extendLodBoundary } =
  Function('"use strict";\n' + source + '\nreturn {inferLodSurfaces, extendLodBoundary};')();

// Mirroring must keep the fitted side in the original, unflipped coordinates.
const retainedSide = new Map();
function scene(mirror, { cut, isolated, short, wide, omit } = {}) {
  const w = 450, h = 268, cx = w - 120, cy = h - 39, zoom = 8.4;
  const scale = Math.min(w * .36, h * .6) * zoom;
  const plane = (x, y) => 70 + .18*x + .29*y;
  const norm = Math.hypot(1, .15);
  const outlet = (x, y) => (y - .15*(x - 144)) / norm;
  // The second cut exits beyond the available bottom sample band when
  // extended to the right. Checking just the outer banks misses this slit.
  const diagonal = (x, y) => (x + 100 - 1.6*y) / Math.hypot(1, 1.6);
  const channel = cut === 'diagonal' ? diagonal : (x, y) => (x + 60 - .15*y) / norm;
  const flip = x => mirror ? w - x : x;
  const xyz = [], rgb = [], extra = [], floor = [.2, .7, .8];
  function push(x, y, dz, front) {
    const u = cx + x, v = cy + y, z = plane(x, y) + dz;
    const seen = u < w && v < h;
    if ((omit === 'bottom' && v >= h) || (omit === 'side' && u >= w)) return;
    if (short && Math.max(u - w, v - h) > 36) return;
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
    if (x > 0 && Math.abs(outlet(x, y)) < (wide ? 3.5 : 2)) continue;
    if (cut && Math.abs(channel(x, y)) < 1.5) continue;
    const front = j <= -40 && i <= 100;
    push(x, y, noise + (front ? 78 : 0), front);
  }
  // Move the same tip from the upper sheet into the interior.
  if (isolated) push(-65, 2, 78, true);
  else push(0, -31, 78, true);

  const p = Float64Array.from(xyz), c = Float32Array.from(rgb), rim = {};
  const support = Float64Array.from(extra);
  const base = inferLodSurfaces(p, c, w, h, zoom, true, true, true, w/2, h*.48, {rim});
  assert(base.indices.length && rim.cells.length && extra.length, 'empty test fixture');
  const original = structuredClone(base);
  const mesh = extendLodBoundary(base, rim, support, p, c, w, h, zoom, w/2, h*.48);
  assert.deepEqual(base, original);
  assert.deepEqual(p, Float64Array.from(xyz));
  assert.deepEqual(c, Float32Array.from(rgb));
  assert.deepEqual(support, Float64Array.from(extra));
  for (const key of ['vertices', 'indices']) {
    assert.deepEqual(mesh[key].subarray(0, base[key].length), base[key]);
  }
  if (isolated || short || wide || omit) {
    assert.deepEqual(mesh, base, 'unsupported sector must leave the original mesh intact');
    return 0;
  }

  const v = mesh.vertices, ix = mesh.indices, cells = new Set(), allowed = new Set(rim.cells);
  for (let i = 0; i < p.length; i += 3) {
    allowed.delete(Math.floor(p[i]/2) + rim.cols * Math.floor(p[i+1]/2));
  }
  let low = Infinity, high = -Infinity, diagLow = Infinity, diagHigh = -Infinity;
  // A cell is two complementary triangles. Ignore index order and winding.
  const partial = new Map();
  for (let i = base.indices.length; i < ix.length; i += 3) {
    const tri = [6*ix[i], 6*ix[i+1], 6*ix[i+2]];
    const x0 = Math.min(...tri.map(k => v[k])), y0 = Math.min(...tri.map(k => v[k+1]));
    assert(x0 % 2 === 0 && y0 % 2 === 0);
    const id = x0/2 + rim.cols*y0/2;
    assert(allowed.has(id) && !cells.has(id), 'duplicate, measured or exterior cell');
    let corners = 0;
    for (const k of tri) {
      const u = v[k] - x0, t = v[k+1] - y0;
      assert((u === 0 || u === 2) && (t === 0 || t === 2), 'off-grid vertex');
      corners |= 1 << (u/2 + t);
      assert(v[k] >= 0 && v[k] <= w && v[k+1] >= 0 && v[k+1] <= h);
      const x = flip(v[k]) - cx, y = v[k+1] - cy, d = v[k+2];
      const side = channel(x, y);
      low = Math.min(low, side);
      high = Math.max(high, side);
      diagLow = Math.min(diagLow, diagonal(x, y));
      diagHigh = Math.max(diagHigh, diagonal(x, y));
      assert(outlet(x, y) >= 2, 'crossed the outlet');
      assert(Math.abs(d*scale/(1 - .22*d) - plane(x, y)) < .1, 'wrong depth layer');
      for (const [a, value] of floor.entries()) {
        assert(Math.abs(v[k+3+a] - value) < 1e-5, 'foreground colour leaked');
      }
    }
    const missing = 15 ^ corners;
    assert([1, 2, 4, 8].includes(missing), 'degenerate triangle');
    if (partial.has(id)) {
      // Opposite missing corners imply one shared diagonal.
      assert([6, 9].includes(partial.get(id) | missing), 'overlapping triangles');
      partial.delete(id);
      cells.add(id);
    } else partial.set(id, missing);
  }
  assert.equal(partial.size, 0, 'incomplete cell');
  assert(cells.size >= 32 && 5*cells.size <= rim.cells.length, 'missing or oversized sector');
  assert.equal(mesh.patches, base.patches + 1);
  // The intact control covers both sides. After removing a 3px through
  // channel every vertex must lie strictly on its supported side.
  if (cut) {
    assert(high < -1.5 || low > 1.5, 'crossed the 3px through channel');
    if (mirror) assert.equal(low > 0, retainedSide.get(cut), 'reflection swapped the retained side');
    else retainedSide.set(cut, low > 0);
  } else assert(low < -8 && high > 8 && diagLow < -8 && diagHigh > 8, 'test cut misses the unmodified surface');
  if (cut === 'diagonal') {
    // Halfway from the slit (x = -100 at y = 0) to the cavity centre,
    // the supported bank should reach across a 2-by-1 pitch rectangle.
    // Check whole cells, including their mirror, rather than mesh size.
    for (let x = -49; x < -42; x += 2) for (const y of [0, 2]) {
      const id = (flip(cx + x) - 1)/2 + rim.cols * ((cy + y - 1)/2);
      assert(cells.has(id), 'missing supported slope at (' + x + ', ' + y + ')');
    }
  }
  const todo = [cells.values().next().value], count = cells.size;
  cells.delete(todo[0]);
  for (const id of todo) {
    for (const j of [id - 1, id + 1, id - rim.cols, id + rim.cols]) {
      if (cells.delete(j)) todo.push(j);
    }
  }
  assert.equal(cells.size, 0, 'disconnected islands');
  return count;
}

for (const mirror of [false, true]) {
  const intact = scene(mirror), cut = scene(mirror, {cut:true});
  const diagonal = scene(mirror, {cut:'diagonal'});
  assert(diagonal < intact && cut < intact, 'through channel should trim the sector');
  // The same gap with just one exterior strip cannot establish a rim.
  for (const omit of ['bottom', 'side']) scene(mirror, {cut:'diagonal', omit});
  for (const flag of ['isolated', 'short', 'wide']) scene(mirror, {[flag]:true});
  console.log('Connected sector, channel and support guards passed.', { mirror, intact, cut, diagonal });
}
