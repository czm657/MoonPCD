'use strict';

// Offline WebGL regression on a synthetic plate, a through-slot and a lone return.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const viewer = process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html');

function fixture() {
  // Off-screen anchors fix normalization. At 5x the front-facing plate has
  // a 10 px pitch, with two missing columns at x = 370.5 and 380.5.
  const rows = [[-1, -1, -1], [1, 1, 1]];
  const add = (x, y) => rows.push([(x - 400) / 1440, (y - 249.6) / 1440, 0]);
  for (let j = 0; j < 36; j++) for (let i = 0; i < 64; i++) {
    if (i !== 30 && i !== 31) add(70.5 + 10 * i, 80.5 + 10 * j);
  }
  add(754.5, 250.5);
  const count = rows.length;
  const header = Buffer.from(['VERSION 0.7', 'FIELDS x y z rgb id', 'SIZE 4 4 4 4 4',
    'TYPE F F F U U', 'WIDTH ' + count, 'HEIGHT 1', 'POINTS ' + count, 'DATA binary', ''].join('\n'));
  const bytes = Buffer.alloc(count * 20);
  rows.forEach(([x, y, z], i) => {
    const at = i * 20;
    bytes.writeFloatLE(x, at);
    bytes.writeFloatLE(y, at + 4);
    bytes.writeFloatLE(z, at + 8);
    bytes.writeUInt32LE(0x60c3ed, at + 12);
    bytes.writeUInt32LE(i, at + 16);
  });
  return { count, file: { name: 'mesh-slot.pcd', mimeType: 'application/octet-stream',
    buffer: Buffer.concat([header, bytes]) } };
}

// Capture the normal draw path before the grid and overlays are composited.
function capture(zoom) {
  const target = document.createElement('canvas');
  target.width = 800;
  target.height = 520;
  const ctx = target.getContext('2d');
  const render = depthRenderer.draw;
  let pass;
  depthRenderer.draw = (...args) => {
    const layer = render(...args);
    const indices = args[12];
    if (layer.width !== 800 || layer.height !== 520 || layer.getContext('webgl2').getError()) {
      throw Error('Unexpected WebGL viewport or error');
    }
    if (indices != null && (!(indices instanceof Uint16Array) || indices.length % 3 ||
        indices.some(i => i >= scene.points.length))) throw Error('Invalid mesh indices');
    pass = { moving: args[10], fit: Boolean(args[11]), triangles: indices ? indices.length / 3 : 0 };
    ctx.drawImage(layer, 0, 0);
    return layer;
  };
  try {
    if (zoom) view.zoom = zoom;
    schedule();
    syncFrame();
  } finally { depthRenderer.draw = render; }
  if (!pass || !depthRenderer) throw Error('Expected a WebGL frame');
  if (view.zoom !== 5 || pass.moving) return pass;

  const ids = Array.from(scene.info.indexes);
  if (ids.some((id, i) => scene.data.getUint32(20 * i + 16, true) !== id)) throw Error('Wrong source record');
  const picks = [[130, 140], [235, 145], [375, 200], [754, 250]].map(([x, y]) => {
    const hit = depthRenderer.pick(x + .5, y + .5, 800, 520, .25);
    return hit == null ? null : ids[hit];
  });
  const pixels = ctx.getImageData(0, 0, 800, 520).data;
  const base = window.meshBaseline ??= pixels;
  let added = 0, lost = 0, spill = 0;
  for (let y = 0; y < 520; y++) for (let x = 0; x < 800; x++) {
    const a = (y * 800 + x) * 4 + 3;
    if (pixels[a] && !base[a]) added++;
    if (base[a] && !pixels[a]) lost++;
    if (pixels[a] && ((x >= 368 && x <= 383) || (x >= 712 && x < 746))) spill++;
  }
  const filled = Boolean(pixels[(145 * 800 + 235) * 4 + 3]);
  return { ...pass, ids, picks, added, lost, spill, filled, restored: base.every((v, i) => v === pixels[i]) };
}

// Hold a real result at the UI boundary, even if the viewer terminates
// its worker on a pose change. Replay only after a replacement has landed.
function holdMesh() {
  const send = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function(message, ...rest) {
    if (message.xyz) {
      Worker.prototype.postMessage = send;
      const receive = this.onmessage;
      this.onmessage = event => {
        if (!(event.data instanceof Uint16Array) || !event.data.length) throw Error('Empty mesh reply');
        window.releaseMesh = () => receive.call(this, event);
      };
    }
    return send.call(this, message, ...rest);
  };
}

async function exercise(page) {
  const { count, file } = fixture();
  const mesh = page.locator('#lod-mesh');
  const ready = () => page.waitForFunction(() => scene.lod?.meshReady && scene.lod.meshTriangles > 0);
  await page.goto(pathToFileURL(path.resolve(viewer)).href);
  await page.waitForFunction(() => scene?.info.points && !editor.inputBusy());
  await page.addStyleTag({ content: '#canvas { width: 800px; height: 520px }' });
  await page.locator('#file').setInputFiles(file);
  await page.waitForFunction(n => scene?.info.points === n && !editor.inputBusy(), count);
  assert.ok(await mesh.isHidden() && !await mesh.isChecked());
  await page.evaluate(() => {
    edl.value = 0;
    pointSize.value = 1;
    view = { yaw: 0, pitch: Math.PI / 2, zoom: 5 };
    schedule();
  });
  await page.check('#lod-enable');
  await page.waitForFunction(() => scene.lod?.camera.zoom === 5);
  assert.ok(await mesh.isVisible() && await mesh.isEnabled() && !await mesh.isChecked());
  const base = await page.evaluate(capture);
  assert.equal(base.triangles, 0);
  assert.equal(base.filled, false);
  assert.deepEqual(base.ids, Array.from({ length: count - 2 }, (_, i) => i + 2));
  assert.deepEqual(base.picks, [380, null, null, count - 1]);

  await page.evaluate(holdMesh);
  await mesh.check();
  await page.waitForFunction(() => window.releaseMesh);
  assert.deepEqual(await page.evaluate(capture, 1.5), { moving: true, fit: false, triangles: 0 });
  await page.waitForFunction(() => scene.lod.camera.zoom === 1.5);
  assert.equal((await page.evaluate(capture)).triangles, 0);
  await page.evaluate(capture, 5);
  await ready();
  const triangles = await page.evaluate(() => {
    window.releaseMesh();
    return scene.lod.meshReady && scene.lod.meshTriangles;
  });
  assert.ok(triangles > 0 && await page.isVisible('#lod-mesh-status'));
  for (const fit of [false, true]) {
    if (fit) await page.check('#lod-reconstruct');
    const result = await page.evaluate(capture);
    assert.equal(result.fit, fit);
    assert.equal(result.triangles, triangles);
    assert.deepEqual(result.ids, base.ids);
    assert.deepEqual(result.picks, base.picks);
    assert.ok(result.filled, 'The interpolated probe should be visible but remain unpickable');
    assert.ok(result.added > 0 && !result.lost && !result.spill, 'Fill the plate but keep both gaps open');
  }
  // Leave a completed mesh while still above 2x. A zoom threshold alone
  // cannot protect the moving frame from the previous pose's triangles.
  assert.deepEqual(await page.evaluate(capture, 3), { moving: true, fit: false, triangles: 0 });
  await page.waitForFunction(() => scene.lod.camera.zoom === 3);
  await ready();
  await page.evaluate(capture, 5);
  await page.waitForFunction(() => scene.lod.camera.zoom === 5);
  await ready();
  await page.uncheck('#lod-reconstruct');
  await page.uncheck('#lod-coverage');
  assert.ok(await mesh.isDisabled());
  assert.equal((await page.evaluate(capture)).triangles, 0);
  await page.check('#lod-coverage');
  await ready();
  assert.equal((await page.evaluate(capture)).triangles, triangles);
  await mesh.uncheck();
  assert.ok((await page.evaluate(capture)).restored, 'Disabling the mesh must restore every original pixel');
  assert.ok(await page.isHidden('#lod-mesh-status'));
  await page.uncheck('#lod-enable');
  assert.ok(await mesh.isHidden());
  console.log('Offline mesh, stale worker, slot, picking and restoration passed', { count, triangles });
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 1280, height: 840 }, deviceScaleFactor: 1 });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
    await exercise(page);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
