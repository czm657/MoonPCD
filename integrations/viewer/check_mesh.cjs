'use strict';

// Offline geometry tests. Execute the same standalone function text that a
// worker can receive, without a canvas, WebGL, a bundler or a point-cloud file.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const source = fs.readFileSync(path.join(__dirname, 'web', 'mesh.js'), 'utf8');
const routine = Function('"use strict";\n' + source + '\nreturn buildLodMesh;')();
const build = Function('"use strict"; return (' + routine.toString() + ');')();
const width = 800, height = 520, zoom = 5, scale = 1440;
const x0 = 122.25, y0 = 97.75, step = 6, cols = 75, rows = 49;

function plane(keep = () => true, depth = () => 0, jitter = 0) {
  const cloud = [];
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    if (!keep(i, j)) continue;
    const x = x0 + step * (i + jitter * Math.sin(5 * i + 17 * j));
    const y = y0 + step * (j + jitter * Math.cos(13 * i - 3 * j));
    cloud.push(x, y, depth(x, y, i, j));
  }
  return Float64Array.from(cloud);
}

function check(points, inspect = () => {}) {
  const snapshot = points.slice();
  const faces = build(points, width, height, zoom);
  assert.deepEqual(points, snapshot);
  assert.ok(faces instanceof Uint16Array);
  assert.equal(faces.length % 3, 0);
  const edges = new Set();
  let area = 0, shared = 0;
  for (let f = 0; f < faces.length; f += 3) {
    const a = 3 * faces[f], b = 3 * faces[f + 1], c = 3 * faces[f + 2];
    const twice = (points[b] - points[a]) * (points[c + 1] - points[a + 1]) -
      (points[b + 1] - points[a + 1]) * (points[c] - points[a]);
    assert.ok(twice > 0, 'Degenerate or reversed triangle');
    area += twice * .5;
    for (let k = 0; k < 3; k++) {
      const u = faces[f + k], v = faces[f + (k + 1) % 3];
      assert.ok(u < points.length / 3 && u !== v);
      assert.ok(!edges.has(65536 * u + v), 'Repeated directed edge');
      if (edges.has(65536 * v + u)) shared++;
      edges.add(65536 * u + v);
      const dx = points[3 * u] - points[3 * v], dy = points[3 * u + 1] - points[3 * v + 1];
      assert.ok(twice >= .084 * (dx * dx + dy * dy), 'Sliver');
      inspect(u, v, points);
    }
  }
  return { faces, area, boundary: edges.size - 2 * shared };
}

for (const p of [[], [1, 1, 0], [0, 0, 0, 1, 1, 0], [1, 1, 0, 1, 2, 0, 2, 1, 0],
  [1, 1, 0, 2, 1, 0, 3, 1, 0, 4, 1, 0], [0, 0, 0, 4, 0, 0, 5, .01, 0, 9, 0, 0]]) {
  assert.equal(check(Float64Array.from(p)).faces.length, 0);
}

// On a planar surface depth / (1 - .22 * depth) is affine in screen x,y.
function slope(x, y) {
  const d = (.34 * (x - 400) + .18 * (y - 250)) / scale;
  return d / (1 + .22 * d);
}
const intact = plane(undefined, slope);
const sheet = check(intact);
const fullArea = (cols - 1) * (rows - 1) * step * step;
assert.equal(sheet.area, fullArea);
assert.equal(sheet.boundary, 2 * (cols + rows - 2));
assert.equal(sheet.faces.length, 6 * (cols - 1) * (rows - 1));
assert.deepEqual(build(intact, width, height, zoom), sheet.faces);

// The 24px span of a deleted 3x3 patch is substantially larger than the
// footprint of a sample. It must close using only the surrounding vertices.
const patch = plane((i, j) => Math.abs(i - 32) > 1 || Math.abs(j - 24) > 1, slope);
const closed = check(patch);
assert.equal(closed.area, fullArea);
assert.equal(closed.boundary, sheet.boundary);
assert.equal(closed.faces.length, sheet.faces.length - 6 * 9);
const sparse = plane((i, j) => i % 9 !== 4 || j % 8 !== 4, slope, .13);
assert.ok(check(sparse).area > .99 * fullArea);

const voids = plane((i, j) => Math.abs(i - 32) > 6 || Math.abs(j - 24) > 6);
const large = check(voids, (u, v, p) => {
  const mx = ((p[3 * u] + p[3 * v]) * .5 - x0) / step;
  const my = ((p[3 * u + 1] + p[3 * v + 1]) * .5 - y0) / step;
  assert.ok(Math.max(Math.abs(mx - 32), Math.abs(my - 24)) > 6, 'Unsupported void');
});
assert.ok(large.area < fullArea - 13 * 13 * step * step && large.area > .92 * fullArea);

for (const jitter of [0, .1]) {
  const slots = plane((i, j) => i !== 14 && j !== 26 && j !== 27, slope, jitter);
  const strips = check(slots, (u, v, p) => {
    assert.ok(Math.abs(p[3 * u] - p[3 * v]) < step * 1.5, 'Crossed vertical slot');
    assert.ok(Math.abs(p[3 * u + 1] - p[3 * v + 1]) < step * 1.5, 'Crossed horizontal slot');
  });
  assert.ok(strips.area > .89 * fullArea);
}

const split = plane(undefined, (x, y, i) => i < 33 ? .4 : -.15);
const levels = check(split, (u, v, p) => assert.equal(p[3 * u + 2], p[3 * v + 2]));
assert.ok(levels.area > .97 * fullArea);

// A small step in two flat plates can pass a slope test on its own.
// Repeat at a denser pitch to exercise both short edges and the layer retry.
for (const spacing of [2, 3, 6]) {
  for (const jump of [0, .5, 1.5]) {
    const points = [];
    for (let j = -15; j <= 15; j++) for (let i = -24; i <= 24; i++) {
      if (!jump && i === 0) continue;
      points.push(400 + spacing * i, 250 + spacing * j, i >= 0 ? 0 : jump * spacing / scale);
    }
    const plate = check(Float64Array.from(points), (u, v, p) =>
      assert.equal(p[3 * u] < 400, p[3 * v] < 400, 'Bridged a narrow slot or shallow step'));
    assert.ok(plate.area > .9 * 48 * 30 * spacing ** 2);
  }
}

// Duplicate screen samples select the frontmost original ID, irrespective
// of input order. Include an isolated point, bad rows, and a distant layer.
const both = Float64Array.from([...plane(), ...plane(undefined, () => .45),
  670, 234, .45, NaN, 50, 0, 50, Infinity, 0, 123, 123, 3]);
const front = check(both, u => assert.ok(u >= cols * rows && u < 2 * cols * rows));
assert.equal(front.area, fullArea);
const reversed = Float64Array.from([...plane(undefined, () => .45), ...plane()]);
assert.equal(check(reversed, u => assert.ok(u < cols * rows)).area, fullArea);

// Time only mesh generation. Avoid a hardware-specific deadline in CI.
const bench = new Float64Array(65000 * 3);
for (let k = 0; k < 65000; k++) {
  const i = k % 260, j = Math.floor(k / 260);
  bench[3 * k] = 8 + 3 * i;
  bench[3 * k + 1] = 8 + 2 * j;
  bench[3 * k + 2] = slope(bench[3 * k], bench[3 * k + 1]);
}
const times = [];
for (let pass = 0; pass < 5; pass++) {
  const start = performance.now();
  const faces = build(bench, width, height, zoom);
  times.push(performance.now() - start);
  assert.equal(faces.length, 6 * 259 * 249);
  assert.ok(faces.includes(64999));
}
times.sort((a, b) => a - b);
console.log('LOD mesh geometry passed. 65,000 points, 128,982 faces, median of five runs',
  times[2].toFixed(1), 'ms.');
