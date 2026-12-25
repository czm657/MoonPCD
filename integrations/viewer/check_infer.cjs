'use strict';

// Offline geometry checks. Re-parse the function alone, as in a blob worker.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const source = fs.readFileSync(path.join(__dirname, 'web', 'infer.js'), 'utf8');
const routine = Function('"use strict";\n' + source + '\nreturn inferLodSurfaces;')();
const infer = Function('"use strict"; return (' + routine.toString() + ');')();
const width = 320, height = 240, zoom = 5, scale = 576;
const depth = z => z / (scale + .22 * z);
const hole = (x, y) => Math.abs(x) < 30 && Math.abs(y) < 18;
const slope = (x, y) => depth(50 + .31 * x - .22 * y);
const green = [.25, .75, .125], red = [1, 0, 0];

function sheet(drop = hole, layer = slope, colour = () => green) {
  const points = [], colours = [];
  for (let y = -112; y <= 112; y += 3) for (let x = -152; x <= 152; x += 3) {
    if (drop(x, y)) continue;
    points.push(160 + x, 120 + y, layer(x, y));
    colours.push(...colour(x, y));
  }
  return [Float64Array.from(points), Float32Array.from(colours)];
}

function check([xyz, rgb = new Float32Array(xyz.length)], w = width, h = height, mag = zoom) {
  const original = xyz.slice(), colours = rgb.slice();
  const result = infer(xyz, rgb, w, h, mag);
  assert.deepEqual(xyz, original);
  assert.deepEqual(rgb, colours);
  const { vertices: v, indices: f, patches } = result;
  assert.ok(v instanceof Float32Array && f instanceof Uint32Array);
  assert.equal(v.length % 6, 0);
  assert.equal(f.length % 3, 0);
  assert.ok(Number.isInteger(patches) && patches >= 0);
  assert.equal(!patches, !v.length);
  assert.equal(!patches, !f.length);
  for (let i = 0; i < v.length; i += 6) {
    assert.ok(v[i] >= 0 && v[i] <= w && v[i + 1] >= 0 && v[i + 1] <= h);
    assert.ok(Math.abs(v[i + 2]) <= 2);
    for (let j = 3; j < 6; j++) assert.ok(v[i + j] >= 0 && v[i + j] <= 1);
  }
  for (let i = 0; i < f.length; i += 3) {
    const a = 6 * f[i], b = 6 * f[i + 1], c = 6 * f[i + 2];
    assert.ok(Math.max(a, b, c) < v.length);
    assert.ok((v[b] - v[a]) * (v[c + 1] - v[a + 1]) >
      (v[c] - v[a]) * (v[b + 1] - v[a + 1]), 'Degenerate or reversed face');
  }
  return result;
}

function reject(cloud, ...args) {
  assert.equal(check(cloud, ...args).patches, 0);
}

function verifyPlane(result, layer) {
  const v = result.vertices;
  assert.equal(result.patches, 1);
  for (let i = 0; i < v.length; i += 6) {
    assert.ok(Math.abs(v[i + 2] - layer(v[i] - 160, v[i + 1] - 120)) < 1e-6,
      'Estimated depth left the supporting layer');
    for (let j = 0; j < 3; j++) assert.ok(Math.abs(v[i + 3 + j] - green[j]) < 1e-6);
  }
}

// A perspective plane with a missing rectangle. Rasterize at pixel centres
// and check that the detection margin did not become an unfilled black rim.
const cloud = sheet(), patch = check(cloud);
assert.deepEqual(check(cloud), patch);
verifyPlane(patch, slope);
const mask = new Uint8Array(width * height);
const { vertices: v, indices: f } = patch;
function edge(a, b, x, y) {
  return (v[b] - v[a]) * (y - v[a + 1]) - (v[b + 1] - v[a + 1]) * (x - v[a]);
}
for (let i = 0; i < f.length; i += 3) {
  const a = f[i] * 6, b = f[i + 1] * 6, c = f[i + 2] * 6;
  for (let y = Math.floor(Math.min(v[a + 1], v[b + 1], v[c + 1])); y < Math.max(v[a + 1], v[b + 1], v[c + 1]); y++) {
    for (let x = Math.floor(Math.min(v[a], v[b], v[c])); x < Math.max(v[a], v[b], v[c]); x++) {
      if (edge(a, b, x + .5, y + .5) >= 0 && edge(b, c, x + .5, y + .5) >= 0 &&
          edge(c, a, x + .5, y + .5) >= 0) mask[y * width + x] = 1;
    }
  }
}
for (let y = 104; y < 136; y++) for (let x = 132; x < 188; x++) assert.ok(mask[y * width + x]);
assert.equal(mask[120 * width + 100], 0);

// One occluding edge must not contaminate either depth or colour.
const roof = (x, y) => y <= -18 && Math.abs(x) < 29;
verifyPlane(check(sheet(hole, (x, y) => roof(x, y) ? .5 : slope(x, y),
  (x, y) => roof(x, y) ? red : green)), slope);
const isolated = [Float64Array.from([...cloud[0], 160, 120, .9]),
  Float32Array.from([...cloud[1], ...red])];
verifyPlane(check(isolated), slope);

// Red has a sharp edge on each sheet. Green labels the entire sheet, so
// any colour leaking across the depth discontinuity changes this channel.
function checkEdgeColour(layer, strip, reference) {
  const [xyz, rgb] = sheet(hole, layer, x => [Number(x >= (strip(x) ? 0 : 16)), Number(strip(x)), 0]);
  const positions = xyz.slice(), colours = rgb.slice();
  const plain = infer(xyz, rgb, width, height, zoom, false);
  assert.deepEqual(xyz, positions);
  assert.deepEqual(rgb, colours);
  const sharp = check([xyz, rgb]);
  for (const result of [plain, sharp]) {
    assert.equal(result.patches, reference.patches);
    assert.deepEqual(result.indices, reference.indices);
    assert.equal(result.vertices.length, reference.vertices.length);
  }
  const changed = new Set();
  for (let i = 0; i < reference.vertices.length; i += 6) {
    // The constant-colour reference identifies the layer even at shared XY.
    const onStrip = Number(reference.vertices[i + 3] === red[0]);
    for (const v of [plain.vertices, sharp.vertices]) {
      for (let c = 0; c < 3; c++) assert.equal(v[i + c], reference.vertices[i + c]);
      assert.equal(v[i + 4], onStrip, 'Colour crossed depth layers');
    }
    if (Math.abs(sharp.vertices[i + 3] - plain.vertices[i + 3]) > .01) changed.add(onStrip);
  }
  assert.equal(changed.size, strip(0) ? 2 : 1, 'Expected a visible edge change on each sheet');
}
checkEdgeColour(slope, () => false, patch);

// The same narrow strip is observed at opposite ends of the gap. Its
// interior must use its own colour and depth, with no ramp at the seam.
for (const jump of [29, -29]) {
  const strip = x => Math.abs(x) < 9;
  const raised = (x, y) => depth(40 + .23 * x - .16 * y + (strip(x) ? jump : 0));
  const stripCloud = sheet(hole, raised, x => strip(x) ? red : green);
  const result = check(stripCloud);
  assert.deepEqual(check(stripCloud), result);
  checkEdgeColour(raised, strip, result);
  const { vertices, indices } = result;
  assert.equal(result.patches, 1);
  const seen = new Set(), seam = new Map();
  let middle = false, outer = false;
  for (let i = 0; i < vertices.length; i += 6) {
    const x = vertices[i] - 160, y = vertices[i + 1] - 120;
    const onStrip = vertices[i + 3] === red[0];
    const key = [x, y].join(',');
    assert.ok(!seen.has(key + onStrip), 'Repeated vertex within a layer');
    seen.add(key + onStrip);
    seam.set(key, (seam.get(key) || 0) + 1);
    const expected = depth(40 + .23 * x - .16 * y + (onStrip ? jump : 0));
    assert.ok(Math.abs(vertices[i + 2] - expected) < 1e-6);
    for (let c = 0; c < 3; c++) assert.equal(vertices[i + 3 + c], (onStrip ? red : green)[c]);
    if (Math.abs(x) < 2 && Math.abs(y) < 2 && onStrip) middle = true;
    if (Math.abs(x) > 18 && Math.abs(y) < 2 && !onStrip) outer = true;
  }
  assert.ok(middle && outer && Array.from(seam.values()).includes(2));
  for (let i = 0; i < indices.length; i += 3) {
    const colour = j => vertices[6 * indices[i + j] + 3];
    assert.ok(colour(0) === colour(1) && colour(1) === colour(2), 'Cross-layer triangle');
  }
}

// A gentle bend departs from any single affine fit. Check relief in
// projected depth units against the analytic surface over the cavity.
const curved = (x, y) => 40 + .23 * x - .16 * y + .0016 * x * x;
const bend = check(sheet(hole, (x, y) => depth(curved(x, y)))).vertices;
let totalError = 0, inside = 0;
for (let i = 0; i < bend.length; i += 6) {
  const x = bend[i] - 160, y = bend[i + 1] - 120;
  if (!hole(x, y)) continue;
  const d = bend[i + 2];
  totalError += Math.abs(scale * d / (1 - .22 * d) - curved(x, y));
  inside++;
}
assert.ok(inside > 300 && totalError / inside < .4);

// Separate cavities must retain separate depths and independent vertex IDs.
const pair = check(sheet((x, y) => hole(x - 65, y) || hole(x + 65, y),
  x => x < 0 ? .3 : -.2, x => x < 0 ? green : red));
assert.equal(pair.patches, 2);
for (let i = 0; i < pair.vertices.length; i += 6) {
  const left = pair.vertices[i] < 160;
  assert.ok(Math.abs(pair.vertices[i + 2] - (left ? .3 : -.2)) < 1e-6);
  assert.equal(pair.vertices[i + 3], left ? green[0] : red[0]);
}

// The same apparent gradient corresponds to different 3D tilts with depth.
for (const d of [.6, -.6]) {
  const tilt = x => depth(d * scale / (1 - .22 * d) + 1.9 * x);
  if (d > 0) verifyPlane(check(sheet(hole, tilt)), tilt);
  else reject(sheet(hole, tilt));
}

reject(sheet(() => false));
reject(sheet(x => Math.abs(x) < 10));
reject(sheet((x, y) => Math.abs(x) < 30 && y > -18));
reject(sheet((x, y) => hole(x, y) || Math.abs(x) < 8 && y > 0));
// A missing row opens the hole to the exterior even when dilating the
// remaining points seals that row. Repeat after rotation and mild jitter.
for (const spacing of [2, 3, 6, 10]) for (const angle of [0, .45]) {
  for (const exit of ['none', 'straight', 'diagonal', 'through']) {
    const samples = [];
    for (let i = -28; i <= 28; i++) for (let j = -20; j <= 20; j++) {
      if (Math.abs(i) < 9 && Math.abs(j) < 6) continue;
      if (exit === 'straight' && i === 0 && j > 0) continue;
      if (exit === 'diagonal' && i === j && j > 0) continue;
      if (exit === 'through' && i === 0) continue;
      const jitter = angle || spacing === 2 ? .05 : 0;
      const x = spacing * (i + jitter * Math.sin(5 * i + 13 * j));
      const y = spacing * (j + jitter * Math.cos(7 * j - 9 * i));
      samples.push(400 + x * Math.cos(angle) - y * Math.sin(angle),
        260 + x * Math.sin(angle) + y * Math.cos(angle), slope(x, y));
    }
    const result = check([Float64Array.from(samples)], 800, 520);
    assert.equal(result.patches, exit === 'none' ? 1 : 0, [spacing, angle, exit].join(' '));
  }
}
// Even with a sparse scan, two precise levels separated by just one
// camera pixel do not justify a sloping surface between them.
const shallow = [];
for (let i = -29; i <= 29; i++) for (let j = -20; j <= 20; j++) {
  if (Math.abs(i) < 9 && Math.abs(j) < 6) continue;
  shallow.push(400.24 + 10 * i, 260.23 + 10 * j, i < 0 ? 1 / (1440 + .22) : 0);
}
reject([Float64Array.from(shallow)], 800, 520);
reject(sheet(hole, (x, y) => x + y > 0 ? .15 : -.15));
reject(sheet(hole, x => x < 0 ? .4 : -.2));
reject(sheet(hole, x => x < 0 ? depth(2) : 0));
reject(sheet(hole, (x, y) => depth(3 * x + y)));
reject(sheet((x, y) => Math.abs(x) < 135 && Math.abs(y) < 80));

const wire = [];
for (let i = 0; i < 84; i++) {
  const a = i * Math.PI * 2 / 84;
  wire.push(160 + 40 * Math.cos(a), 120 + 40 * Math.sin(a), 0);
}
reject([Float64Array.from(wire)]);
reject([new Float64Array()]);
reject([new Float64Array(300).fill(NaN)]);
reject([new Float64Array(300).fill(1)]);
reject([Float64Array.from([1, 2, 0, 32, 2, 0, 55, 4, 0])]);
reject(cloud, 1e9, 1e9);
reject(cloud, width, height, 0);
reject(cloud, Infinity, 500);
assert.throws(() => infer(new Float64Array(4), new Float32Array(4), 1, 1, 1), RangeError);
assert.throws(() => infer(cloud[0], new Float32Array(1), width, height, zoom), RangeError);
assert.throws(() => infer(new Float64Array(65001 * 3), new Float32Array(65001 * 3), 1, 1, 1), RangeError);

const bench = new Float64Array(65000 * 3);
for (let i = 0; i < 65000; i++) {
  bench[3 * i] = 10 + (i % 260) * 3;
  bench[3 * i + 1] = 10 + Math.floor(i / 260) * 2;
}
const start = performance.now();
reject([bench], 800, 520, 4);
console.log('LOD surface inference passed. Full 65,000-point sheet checked in',
  (performance.now() - start).toFixed(1), 'ms.');
