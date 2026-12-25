'use strict';

// Offline pixel-corner and occlusion check. Run next to web/depth.js.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { chromium } = require('playwright-core');

function exercise({ ratio, source }) {
  const create = Function(source + '\nreturn createDepthRenderer;')();
  const renderer = create(() => { throw Error('WebGL lost'); });
  const w = 311, h = 213, W = Math.round(w * ratio), H = Math.round(h * ratio);
  const pts = [];
  function add(x, y, diameter, depth, rgb, surfaceSupport = false) {
    pts.push(Object.freeze({ sx: x * w / W, sy: y * h / H, depth, rgb, surfaceSupport, i: pts.length,
      sizeFactor: diameter / (2.4 * ratio * (1 + depth * .17)) }));
  }
  const red = [1,0,0], blue = [0,0,1], green = [0,1,0];
  add(7.01, 8.01, 1, 0, red);
  add(18.98, 8.98, 1.2, 0, blue);
  add(28, 8, 1, 0, red);
  add(38.01, 8.01, 1, -.5, red);
  add(38.5, 8.5, 2, .5, green);
  add(48.5, 8.5, 2, -.5, blue);
  add(48.01, 8.01, 1, .5, red);
  add(58.01, 8.01, 1, .5, green);
  add(58.01, 8.01, 1, -.5, red);
  add(68.01, 8.01, 7, 0, red);
  add(-.05, 10.01, 1, 0, red);
  add(89.01, 8.01, 1, 2.5, red);
  // A supported foreground bounds the gap, a same-layer neighbor does not.
  add(100.01, 8.01, 1, -.5, red);
  add(102.2, 8.5, 2.4, .5, green, true);
  add(110.01, 8.01, 1, .5, red);
  add(112.2, 8.5, 2.4, .5, green, true);
  const paint = samples => renderer.draw(Object.freeze(pts), w, h, ratio, 2.4, 0, false,
    { zoom: 8, yaw: 0, pitch: 0 }, false, false, false, false, null, null, true, false, null, false, samples);
  const target = paint(null);
  const gl = target.getContext('webgl2');
  const color = new Uint8Array(W * H * 4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, color);
  const counts = pts.map(() => 0);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const k = ((H - 1 - y) * W + x) * 4;
    if (!color[k + 3]) continue;
    const id = renderer.pick((x + .5) * w / W, (y + .5) * h / H, w, h, .01);
    if (id === null || pts[id].rgb.some((c,i) => color[k+i] !== 255*c)) throw Error('Color / pick mismatch');
    counts[id]++;
  }
  for (const i of [0,1,2,7,14]) {
    if (renderer.pick(pts[i].sx, pts[i].sy, w, h, .01) !== i) throw Error('Wrong center for ' + i);
  }
  // A real sample under the rescued primary must not change its display or ID.
  const samples = { w: W, h: H, pixels: new Uint32Array([8*W+7, 8*W+130]),
    stride: 3, bytes: new Uint8Array([0,0,255, 0,0,255]), offsets: [0,1,2] };
  const actual = new Uint8Array(4);
  for (const x of [7,130]) {
    samples.probe = { x, y: 8 };
    paint(samples);
    if (samples.failed || samples.probe.visible !== (x === 130)) throw Error('Invalid sample probe');
    gl.readPixels(x, H-9, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, actual);
    const hit = renderer.pick((x+.5)*w/W, 8.5*h/H, w, h, .01);
    if (hit !== (x === 7 ? 0 : null) || actual[x === 7 ? 0 : 2] !== 255) throw Error('Sample stole a primary ID');
  }
  if (gl.getError()) throw Error('WebGL error');
  return counts;
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const source = fs.readFileSync(path.join(__dirname, 'web/depth.js'), 'utf8');
    for (const ratio of [1, 1.25, 1.5, 2]) {
      const page = await browser.newPage({ offline: true, deviceScaleFactor: ratio });
      const counts = await page.evaluate(exercise, { ratio, source });
      for (const i of [0,1,2,7,14]) assert.equal(counts[i], 1, 'Missing or oversized point');
      for (const i of [3,6,8,10,11,12]) assert.equal(counts[i], 0, 'Unexpected clipped or competing point');
      for (const i of [4,5,9,13,15]) assert.ok(counts[i] > 1, 'Larger sprite was lost');
      await page.close();
    }
    console.log('Tiny LOD points, occlusion, clipping, colors and strict picking passed at four device scales.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
