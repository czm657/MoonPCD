import assert from 'node:assert/strict';
import { estimate, STRIDE } from './surface.js';

function grid(x0, x1, y0, y1, dx, dy, transform = (x, y) => [x, y, 0]) {
  const points = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) points.push(transform(x * dx, y * dy));
  const index = (x, y) => (y - y0) * (x1 - x0 + 1) + x - x0;
  return { points, index };
}

function analyze(...pointSets) {
  const coordinates = Float32Array.from(pointSets.flat().flat());
  const output = estimate(coordinates);
  return i => output.subarray(i * STRIDE, (i + 1) * STRIDE);
}

function radius(record, axis) {
  const [nx, ny, nz, ux, uy, uz, u, v, depth] = record;
  if (u === 0) return depth;
  const vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux;
  const [x, y, z] = axis;
  return Math.hypot(u * (ux * x + uy * y + uz * z),
    v * (vx * x + vy * y + vz * z), depth * (nx * x + ny * y + nz * z));
}

const stripes = grid(-12, 12, -8, 8, .005, .012);
const stripeAt = analyze(stripes.points);
const center = stripeAt(stripes.index(0, 0));
assert.ok(radius(center, [0, 1, 0]) > 1.35 * radius(center, [1, 0, 0]), 'cover the wider inter-row spacing');
assert.ok(radius(center, [0, 0, 1]) < .20 * radius(center, [1, 0, 0]), 'stay thin through the plane');

const edge = grid(0, 12, -12, 12, .007, .007);
const edgeAt = analyze(edge.points);
const rim = edgeAt(edge.index(0, 0));
const interior = edgeAt(edge.index(6, 0));
assert.ok(rim[6] > 0, 'a planar edge still has support along the wall');
assert.ok(radius(rim, [1, 0, 0]) < .80 * radius(interior, [1, 0, 0]), 'shorten coverage across a free edge');
assert.ok(radius(rim, [0, 1, 0]) > 1.20 * radius(rim, [1, 0, 0]), 'keep more coverage along the edge than across it');

const slotted = grid(-20, 22, -15, 15, .005, .010).points.filter(([x, y]) =>
  !(x >= 0 && x <= .010 && Math.abs(y) <= .070));
const slitAt = analyze(slotted);
const slitEdge = slotted.findIndex(([x, y]) => x === -.005 && y === 0);
const solid = slotted.findIndex(([x, y]) => x === -.05 && y === 0);
const acrossSlit = radius(slitAt(slitEdge), [1, 0, 0]);
assert.ok(acrossSlit < .67 * radius(slitAt(solid), [1, 0, 0]), 'a distant return across a slit must not restore interior coverage');
assert.ok(radius(slitAt(slitEdge), [0, 1, 0]) > acrossSlit, 'independent row spacing still supports coverage along the slit');

const flat = grid(0, 12, -12, 12, .007, .007);
const upright = grid(1, 12, -12, 12, .007, .007, (x, y) => [0, y, x]);
const cornerAt = analyze(flat.points, upright.points);
assert.equal(cornerAt(flat.index(0, 0))[6], 0, 'an ambiguous 90-degree crease must use the compact fallback');
assert.ok(cornerAt(flat.index(7, 0))[6] > 0, 'the nearby flat face should still render as a surface');

const rotated = grid(-9, 9, -9, 9, .006, .010, (x, y) => [x * .6, y, x * .8]);
const rotatedFit = analyze(rotated.points)(rotated.index(0, 0));
assert.ok(Math.abs(-.8 * rotatedFit[0] + .6 * rotatedFit[2]) > .995, 'preserve the normal on a tilted face');

const lower = grid(-10, 10, -10, 10, .007, .007);
const upper = grid(-10, 10, -10, 10, .007, .007, (x, y) => [x + .001, y, .004]);
const sheetsAt = analyze(lower.points, upper.points);
for (const i of [lower.index(0, 0), lower.points.length + upper.index(0, 0)]) {
  assert.ok(radius(sheetsAt(i), [0, 0, 1]) <= .00115, 'do not span the gap between thin parallel faces');
}

const line = Array.from({ length: 21 }, (_, i) => [i * .005, 0, 0]);
const coincident = Array.from({ length: 30 }, () => [-.8, 0, 0]);
const sparseAt = analyze(line, coincident, [[.8, .8, .8]]);
for (const i of [10, 21, 51]) {
  const splat = sparseAt(i);
  assert.equal(splat[6], 0);
  assert.ok(splat.every(Number.isFinite) && splat[8] >= .00045 && splat[8] <= .00113, 'bound the fallback');
}
console.log('Uneven sampling, free edge, slit, crease, tilted and parallel planes, filament, duplicates and isolated return passed');
