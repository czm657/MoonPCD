'use strict';
// Synthetic tilted plate with a different foreground layer above the gap.
// Run alongside web/infer.js. No external point cloud or browser is needed.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, 'web/infer.js'), 'utf8');
const { inferLodSurfaces, extendLodBoundary } = Function(source +
  '\nreturn { inferLodSurfaces, extendLodBoundary };')();

function test(mirror, slot) {
  const w = 800, h = 520, zoom = 8, scale = 288 * zoom;
  let seed = 31;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2**31 - 1);
  const xyz = [], rgb = [], extra = [], rim = {};
  for (let i = -620; i < 202; i += 2) for (let j = -160; j < 160; j += 2) {
    const u = i + .8 * random(), v = j + .8 * random(), noise = .23 * random();
    if (Math.abs(i) < 140 && Math.abs(j) < 40) continue;
    if (slot && i > 0 && Math.abs(j) < 3) continue;
    const d = 80 + .18*u + .28*v + noise + (j <= -40 ? 78 : 0);
    const x = mirror ? w - 660 - u : 660 + u;
    const p = [x, 262 + v, d / (scale + .22*d)];
    if (x < 0 || x >= w) extra.push(...p);
    else { xyz.push(...p); rgb.push(...(j <= -40 ? [.7,.3,.1] : [.2,.7,.8])); }
  }
  const p = Float64Array.from(xyz), c = Float32Array.from(rgb);
  const previous = inferLodSurfaces(p, c, w, h, zoom, true, true, true, 400, 249.6, { rim });
  const out = extendLodBoundary(previous, rim, Float64Array.from(extra), p, c, w, h, zoom, 400, 249.6);
  if (slot) {
    assert.equal(out, previous, 'Through opening was sealed');
    return 0;
  }
  const core = new Set(rim.cells);
  let added = 0;
  const v = out.vertices, f = out.indices;
  assert.ok(f.length - previous.indices.length <= 6 * core.size);
  assert.deepEqual(f.slice(0, previous.indices.length), previous.indices);
  assert.deepEqual(v.slice(0, previous.vertices.length), previous.vertices);
  for (let j = previous.indices.length; j < f.length; j += 6) {
    const q = f[j] * 6, x = v[q] + 1, y = v[q+1] + 1;
    if (core.has(Math.floor(y/2) * rim.cols + Math.floor(x/2))) continue;
    added++;
    assert.ok(x > 0 && x < w && y > 0 && y < h);
    const u = mirror ? w - 660 - x : x - 660;
    const d = 80 + .18*u + .28*(y - 262);
    let neighbours = 0;
    for (let i = 0; i < p.length; i += 3) {
      const dx = p[i] - x, dy = p[i+1] - y;
      if (dx*dx + dy*dy > 64) continue;
      const expected = d + .18*(mirror ? -dx : dx) + .28*dy;
      assert.ok(Math.abs(scale*p[i+2]/(1-.22*p[i+2]) - expected) < 1, 'Crossed a depth break');
      neighbours++;
    }
    assert.ok(neighbours >= 3);
    for (let t = j; t < j + 6; t++) {
      const a = 6*f[t], z = scale*v[a+2]/(1-.22*v[a+2]);
      const expected = d + .18*(v[a]-x)*(mirror ? -1 : 1) + .28*(v[a+1]-y);
      assert.ok(Math.abs(z-expected) < 1);
      assert.ok(Math.abs(v[a+3]-.2) < 1e-5 && Math.abs(v[a+4]-.7) < 1e-5 && Math.abs(v[a+5]-.8) < 1e-5);
    }
  }
  return added;
}

const count = test(false, false) + test(true, false);
assert.ok(count > 0, 'No supported extension was exercised');
test(false, true);
test(true, true);
console.log('Covered', count, 'observed edge cells; mirrored open channels stayed open.');
