'use strict';
// A jittered, sloping plate reaches beyond the right (or left) edge.
// A second sheet bounds the top. Add a detached foreground strip over a
// known slit, and repeat with real backing points behind that same strip.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(process.argv[2] || path.join(__dirname, 'web', 'infer.js'), 'utf8');
const { inferLodSurfaces, extendLodBoundary } =
  Function(source + '\nreturn {inferLodSurfaces, extendLodBoundary};')();

function plate({ cx = 666, roll = 0, mirror = false, strip = false, slit = false, single = false } = {}) {
  const w = 800, h = 520, zoom = 8, scale = 288 * zoom;
  const cos = Math.cos(roll), sin = Math.sin(roll);
  let seed = 31;
  const jitter = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2**31 - 1);
  const points = [], colors = [], outside = [];
  const plane = (x, y) => 80 + .18 * x + .28 * y;
  function put(x, y, d) {
    const u = cx + cos * x - sin * y, v = 262 + sin * x + cos * y;
    (u >= w ? outside : points).push(mirror ? w - u : u, v, d / (scale + .22 * d));
    if (u < w) colors.push(.3, .7, .8);
  }
  for (let i = -430; i < 258; i += 2) for (let j = -160; j < 160; j += 2) {
    const x = i + .8 * jitter(), y = j + .8 * jitter(), noise = .23 * jitter();
    if (Math.abs(i) < 140 && Math.abs(j) < 40) continue;
    if (slit && x > 0 && Math.abs(y) < 6) continue;
    put(x, y, plane(x, y) + noise + (j <= -40 ? 78 : 0));
  }
  if (single) outside.push(mirror ? -7 : 807, 263, .4);
  if (strip) for (let i = 0; i < 2; i++) for (let j = 0; j < 7; j++) {
    const x = 148 + 2 * i + .1 * jitter(), y = 2 * j - 6 + .1 * jitter();
    put(x, y, plane(x, y) + 78 + .05 * jitter());
  }
  const xyz = Float64Array.from(points), rgb = Float32Array.from(colors), rim = {};
  const base = inferLodSurfaces(xyz, rgb, w, h, zoom, true, true, true, w / 2, h * .48, { rim });
  const mesh = extendLodBoundary(base, rim, Float64Array.from(outside), xyz, rgb, w, h, zoom, w / 2, h * .48);
  let intrusions = 0;
  for (let k = base.indices.length; k < mesh.indices.length; k += 3) {
    let px = 0, py = 0, depth = 0;
    for (let j = 0; j < 3; j++) {
      const p = 6 * mesh.indices[k + j], v = mesh.vertices;
      px += v[p] / 3; py += v[p + 1] / 3;
      depth += v[p + 2] * scale / (1 - .22 * v[p + 2]) / 3;
    }
    const u = (mirror ? w - px : px) - cx, v = py - 262;
    const x = u * cos + v * sin, y = v * cos - u * sin;
    if (slit && x > 0 && Math.abs(y) < 6) intrusions++;
    assert.ok(Math.abs(depth - plane(x, y)) < .1, 'the foreground leaked into the sheet depth');
  }
  return { count: (mesh.indices.length - base.indices.length) / 3, intrusions };
}
const clean = plate();
assert.ok(clean.count > 9000);
assert.deepEqual(plate({ single: true }), clean, 'a lone return beyond the rim must not erase the sheet');
assert.ok(plate({ cx: 690 }).count > 8000);
assert.equal(plate({ cx: 690, single: true }).count, 0, 'preserve the rejection inside the cavity');
for (const params of [{}, { mirror: true }, { roll: -.13 }]) {
  const closed = plate({ ...params, strip: true });
  const open = plate({ ...params, strip: true, slit: true });
  assert.equal(open.intrusions, 0, 'triangles over an opening masked by a separate foreground strip');
  assert.ok(closed.count > 9000, 'lost the measured backing behind the strip');
  assert.ok(open.count > .65 * closed.count, 'too much supported sheet removed outside the slit');
}
console.log('Isolated returns, connected foreground over a slit, mirrored and tilted plates passed.');
