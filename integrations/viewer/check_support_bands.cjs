'use strict';

// node integrations/viewer/check_support_bands.cjs
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, 'web/depth.js'), 'utf8');
const bands = Function(source + '\nreturn inferenceSupportBands;')();
const point = (sx, sy, depth = 0) => Object.freeze({ sx, sy, depth });
let cases = 0, pixels = 0;

function check(points, width, height, x0 = 0, y0 = 0, x1 = width, y1 = height) {
  const vertices = Float32Array.of(x0, y0, 0, 0, 0, 0, x1, y1, 0, 0, 0, 0);
  const map = bands(Object.freeze(points), width, height, vertices);
  const stride = (width + 3) & ~3;
  assert.equal(map.length, stride * height);
  const observed = points.filter(p => p.sx >= 0 && p.sx < width && p.sy >= 0 &&
    p.sy < height && Math.abs(p.depth) <= 2);
  for (let y = Math.floor(y0); y < y1; y++) {
    for (let x = Math.floor(x0); x < x1; x++) {
      let d2 = Infinity;
      for (const p of observed) {
        d2 = Math.min(d2, (Math.floor(p.sx) - x) ** 2 + (Math.floor(p.sy) - y) ** 2);
      }
      assert.equal(map[y * stride + x], d2 <= 64 ? 255 : d2 <= 576 ? 128 : 0);
      pixels++;
    }
  }
  cases++;
}

check([], 1, 1);
check([point(30.9, 28.5)], 65, 59);
check([point(0, 0), point(52.99, 58.99, -2), point(2, 58, 2)], 53, 59);
check([point(2, 1, 2.001), point(-.01, 8), point(20, 8), point(2, Infinity),
  point(2, 20), point(18, 7, NaN)], 20, 20);
check([point(20.7, 50), point(95.2, 50), point(50, 15.8), point(62, 90.1)],
  123, 130, 44.2, 39.8, 71.6, 66.9);
// Compare the small sweep and the packed raster path with a front point
// closer in the image than the surface itself. Distance is screen-only.
// The longer row has padding and the lower-right point tests clipping.
for (const [w, h] of [[105, 72], [1117, 1019]]) {
  const front = point(22.7, 29.2, 1.8), rear = point(45.9, 29.7);
  check([front, rear, point(22.98, 29.06, -.5), point(w - .1, h - .5, 2),
    point(w, 52), point(51, h), point(45, 12, NaN)], w, h);
  const vertices = Float32Array.of(0, 0, 0, 0, 0, 0, w, h, 0, 0, 0, 0);
  const index = 29 * ((w + 3) & ~3) + 25;
  assert.equal(bands([front, rear], w, h, vertices)[index], 255);
  assert.equal(bands([rear], w, h, vertices)[index], 128);
}
let seed = 57;
const random = () => ((seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 4294967296);
for (let i = 0; i < 48; i++) {
  const w = 41 + i % 35, h = 23 + i;
  check(Array.from({ length: i + 1 }, () => point(random() * (w + 2) - 1,
    random() * (h + 2) - 1, random() * 5 - 2.5)), w, h);
}
console.log('PASS', cases, 'cases', pixels, 'CSS cells against brute-force nearest centers');
