'use strict';

// Offline camera and picking regression, independent of private point clouds.
// NAV_PCD and NAV_OUT additionally enable a local, read-only large-file check.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const viewer = path.resolve(process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html'));
const output = process.env.NAV_OUT;
const report = { viewer: require('node:crypto').createHash('sha256').update(fs.readFileSync(viewer)).digest('hex') };
const close = (a, b, tolerance = 1e-7) => assert.ok(Math.abs(a - b) <= tolerance, a + ' vs ' + b);

function fixture(name, points) {
  const n = points.length, bytes = Buffer.alloc(n * 20);
  const header = Buffer.from(['VERSION 0.7', 'FIELDS x y z rgb id', 'SIZE 4 4 4 4 4',
    'TYPE F F F U U', 'WIDTH ' + n, 'HEIGHT 1', 'POINTS ' + n, 'DATA binary', ''].join('\n'));
  points.forEach(([x, y, z], i) => {
    const at = i * 20;
    bytes.writeFloatLE(x, at);
    bytes.writeFloatLE(y, at + 4);
    bytes.writeFloatLE(z, at + 8);
    bytes.writeUInt32LE(0x5083b1, at + 12);
    bytes.writeUInt32LE(i, at + 16);
  });
  return { name, mimeType: 'application/octet-stream', buffer: Buffer.concat([header, bytes]) };
}

async function load(page, file, n) {
  await page.locator('#file').setInputFiles(file);
  await page.waitForFunction(n => scene?.info.points === n && !editor.inputBusy(), n);
  assert.ok(await page.isHidden('#notice'), await page.textContent('#notice'));
  assert.ok(await page.evaluate(() => !view.panX && !view.panY && !gesture));
  await page.selectOption('#field', 'rgb');
}

async function pose(page, zoom = 1) {
  await page.evaluate(zoom => {
    view = { yaw: 0, pitch: Math.PI / 2, zoom };
    pointSize.value = 2.4;
    schedule(); syncFrame();
  }, zoom);
}

async function bounds(page) {
  const c = page.locator('#canvas');
  await c.scrollIntoViewIfNeeded();
  const b = await c.boundingBox();
  assert.equal(b.width, 800); assert.equal(b.height, 520);
  return b;
}

async function drag(page, dx, dy, button = 'middle', x = 395, y = 255, abort = '') {
  const b = await bounds(page);
  const space = button === 'space';
  if (space) {
    button = 'left';
    await page.focus('#canvas');
    await page.keyboard.down('Space');
  }
  await page.mouse.move(b.x + x, b.y + y);
  await page.mouse.down({ button });
  await page.mouse.move(b.x + x + dx, b.y + y + dy, { steps: 3 });
  if (abort === 'escape') await page.keyboard.press('Escape');
  if (abort === 'cancel') await page.evaluate(() =>
    canvas.dispatchEvent(new PointerEvent('pointercancel', { pointerId: gesture.id })));
  await page.mouse.up({ button });
  if (space) await page.keyboard.up('Space');
  await page.evaluate(() => syncFrame());
}

async function wheel(page, x, y, delta, alt) {
  const b = await bounds(page);
  await page.mouse.move(b.x + x, b.y + y);
  await page.evaluate(() => {
    window.lastWheel = null;
    canvas.addEventListener('wheel', e => {
      window.lastWheel = { x: e.offsetX, y: e.offsetY, alt: e.altKey, trusted: e.isTrusted };
    }, { once: true });
  });
  if (alt) await page.keyboard.down('Alt');
  try {
    await page.mouse.wheel(0, delta);
    await page.waitForFunction(() => window.lastWheel !== null);
  } finally { if (alt) await page.keyboard.up('Alt'); }
  const ev = await page.evaluate(() => { syncFrame(); return window.lastWheel; });
  assert.ok(ev.trusted && ev.alt === alt);
  return ev;
}

function snapshot() {
  syncFrame();
  return { view: { ...view }, selected: [...selected],
    pixels: scene.points.slice(0, 7).map(p => [p.sx, p.sy, p.depth]) };
}

async function small(page) {
  const rows = [[0, 0, 0], [-.35, .2, .35], [.1, -.3, -.3], [.2, .35, .2],
    [.5, -.1, .15], [-1, -1, -1], [1, 1, 1]];
  await load(page, fixture('depth.pcd', rows), rows.length);
  await pose(page);
  const a = await page.evaluate(snapshot);
  close(a.pixels[0][0], 400); close(a.pixels[0][1], 249.6);
  await drag(page, 94, -36);
  const b = await page.evaluate(snapshot);
  for (let i = 0; i < rows.length; i++) {
    close(b.pixels[i][0] - a.pixels[i][0], 94);
    close(b.pixels[i][1] - a.pixels[i][1], -36);
    close(b.pixels[i][2], a.pixels[i][2]);
  }
  close(b.view.yaw, a.view.yaw); close(b.view.pitch, a.view.pitch);
  assert.deepEqual(b.selected, []);
  for (const mode of ['depth', 'raw']) {
    await page.selectOption('#render-mode', mode);
    const c = await bounds(page);
    await page.mouse.click(c.x + 494, c.y + 214);
    assert.deepEqual((await page.evaluate(snapshot)).selected, [0], mode);
    await drag(page, 52, 31, 'middle', 400, 230, 'escape');
    assert.deepEqual((await page.evaluate(snapshot)).selected, [0]);
    await page.click('#clear');
    await drag(page, -32, 45, 'middle', 400, 230, 'cancel');
    assert.deepEqual(await page.evaluate(snapshot), b);
  }
  await drag(page, -71, 53, 'space');
  const c = await page.evaluate(snapshot);
  close(c.pixels[0][0], 423); close(c.pixels[0][1], 266.6);
  const ev = await wheel(page, 278, 203, -400, true);
  const d = await page.evaluate(snapshot), ratio = d.view.zoom / c.view.zoom;
  close(ratio, Math.exp(.6));
  let maxError = 0;
  for (let i = 0; i < rows.length; i++) for (const [axis, anchor] of [ev.x, ev.y].entries()) {
    const actual = d.pixels[i][axis], target = anchor + ratio * (c.pixels[i][axis] - anchor);
    maxError = Math.max(maxError, Math.abs(actual - target));
    close(actual, target);
  }
  await wheel(page, 100, 400, 150, false);
  const e = await page.evaluate(snapshot);
  close(e.view.zoom, d.view.zoom * Math.exp(-.225));
  close(e.view.panX, d.view.panX); close(e.view.panY, d.view.panY);
  await page.locator('#canvas').press('ArrowRight');
  await page.locator('#canvas').press('=');
  const f = await page.evaluate(snapshot);
  close(f.view.yaw, .12); close(f.view.zoom, e.view.zoom * 1.15);
  await drag(page, 42, -13, 'left');
  assert.ok((await page.evaluate(snapshot)).view.yaw > f.view.yaw);
  await page.click('#reset');
  assert.ok(await page.evaluate(() => !view.panX && !view.panY && view.zoom === 1));
  await pose(page);
  for (let i = 0; i < 4; i++) await drag(page, 590, 0, 'middle', 110, 195);
  const limited = await page.evaluate(snapshot);
  close(limited.pixels[0][0], 720);
  await page.selectOption('#render-mode', 'depth');
  report.synthetic = { pointCount: rows.length, middle: [94, -36], space: [-71, 53],
    anchor: ev, maxError, boundary: limited.pixels[0][0], picked: ['depth', 'raw'] };
}

async function box(page) {
  const rows = Array.from({ length: 60000 }, (_, i) => [i < 2 ? 0 : 4, 0, 0]);
  await load(page, fixture('range.pcd', rows), rows.length);
  await pose(page);
  await drag(page, 137, -40);
  await page.click('#box');
  await drag(page, 20, 20, 'left', 239, 200);
  assert.equal(await page.evaluate(() => selected.size), 1);
  await page.selectOption('#edit-scope', 'all');
  await drag(page, 20, 20, 'left', 239, 200);
  await page.locator('#edit-count').filter({ hasText: /预览选中 1 点 · 全量命中 2 / }).waitFor();
  report.box = await page.textContent('#edit-count');
  await page.selectOption('#edit-scope', 'preview');
  if (await page.getAttribute('#box', 'aria-pressed') === 'true') await page.click('#box');
}

function watchGeometry() {
  const send = Worker.prototype.postMessage;
  const trace = window.navTrace = { messages: [], stale: null, delay: false };
  Worker.prototype.postMessage = function(message, ...rest) {
    if (trace.holdView && message.camera && message.id) {
      trace.holdView = false;
      const receive = this.onmessage;
      this.onmessage = event => {
        if (event.data.kind !== 'view') return receive.call(this, event);
        this.onmessage = receive;
        trace.view = () => receive.call(this, event);
      };
    }
    if (message.xyz && message.size === undefined) {
      const { width, height, zoom, originX, originY, xyz } = message;
      const k = Math.min(.36 * width, .60 * height) * zoom;
      if (Math.abs(originX - (width / 2 + k * (view.panX || 0))) > 1e-7 ||
          Math.abs(originY - (.48 * height + k * (view.panY || 0))) > 1e-7 ||
          xyz.length !== 3 * scene.points.length) throw Error('Incorrect geometry origin');
      for (let i = 0; i < scene.points.length; i += 53) {
        const p = scene.points[i];
        if (p.sx !== xyz[3 * i] || p.sy !== xyz[3 * i + 1] || p.depth !== xyz[3 * i + 2]) {
          throw Error('Geometry disagrees with current point projection');
        }
      }
      trace.messages.push({ kind: message.rgb ? 'infer' : 'mesh', id: scene.lod.viewId, originX, originY });
      if (message.rgb && trace.delay) {
        trace.delay = false;
        const receive = this.onmessage;
        this.onmessage = event => { trace.stale = () => receive.call(this, event); };
      }
    }
    return send.call(this, message, ...rest);
  };
}

async function settled(page, previous = -1) {
  await page.waitForFunction(id => scene.lod?.viewId > id && !scene.lod.preview &&
    scene.lod.camera.yaw === view.yaw && scene.lod.camera.pitch === view.pitch &&
    scene.lod.camera.zoom === view.zoom && (scene.lod.camera.panX || 0) === (view.panX || 0) &&
    (scene.lod.camera.panY || 0) === (view.panY || 0) && scene.lod.meshTriangles > 0 && scene.lod.inferReady,
    previous, { timeout: 25000 });
  return page.evaluate(() => {
    syncFrame();
    return { id: scene.lod.viewId, pose: { ...view }, count: scene.info.count, added: scene.lod.added,
      mesh: scene.lod.meshTriangles, infer: scene.lod.inferTriangles, status: byId('lod-status').textContent };
  });
}

async function enable(page) {
  await page.check('#lod-enable');
  await page.waitForFunction(() => scene.lod && !scene.lod.preview);
  if (await page.isVisible('#lod-refine') && !await page.isChecked('#lod-refine')) {
    const previous = await page.evaluate(() => scene.lod.viewId);
    await page.check('#lod-refine');
    await page.waitForFunction(id => scene.lod.viewId > id && !scene.lod.preview &&
      scene.lod.added > 0, previous);
  }
  await page.check('#lod-mesh');
  await page.check('#lod-infer');
  return settled(page);
}

async function geometry(page) {
  const rows = [[-1, -1, -1], [1, 1, 1]];
  for (let y = 0; y < 90; y++) for (let x = 0; x < 160; x++) {
    if (x >= 70 && x < 90 && y >= 40 && y < 49) continue;
    rows.push([(82.5 + 4 * x - 400) / 1440, (74.5 + 4 * y - 249.6) / 1440, 0]);
  }
  await load(page, fixture('hole.pcd', rows), rows.length);
  await pose(page, 5);
  await page.evaluate(watchGeometry);
  const original = await enable(page);
  assert.ok(original.infer > 0);
  await page.focus('#lod-infer-hold');
  await page.keyboard.down('Space');
  assert.ok(await page.evaluate(() => heldBy === ' ' && !panKey));
  await page.keyboard.up('Space');
  await page.evaluate(() => { window.navTrace.delay = true; });
  await drag(page, 35, 16);
  await page.waitForFunction(() => window.navTrace.stale);
  const delayed = await page.evaluate(() => scene.lod.viewId);
  await drag(page, -72, -28, 'space');
  const final = await settled(page, delayed);
  assert.ok(final.infer > 0);
  const evidence = await page.evaluate(() => {
    const s = inferJob.surface, m = meshJob.indices;
    window.navTrace.stale(); syncFrame();
    const px = scene.points.find(p => scene.info.indexes[p.i] === 44);
    return { unchanged: s === inferJob.surface && m === meshJob.indices,
      sample: [px.sx, px.sy], messages: window.navTrace.messages };
  });
  assert.ok(evidence.unchanged);
  close(evidence.sample[0], 82.5 + 42 * 4 - 37, 1e-4);
  close(evidence.sample[1], 74.5 - 12, 1e-4);
  assert.equal(evidence.messages.length, 6);
  for (const o of evidence.messages.slice(-2)) { close(o.originX, 363); close(o.originY, 237.6); }
  report.geometry = { original, delayed, final, ...evidence };
  await page.evaluate(() => { window.navTrace.holdView = true; });
  await drag(page, 18, 14);
  await page.waitForFunction(() => window.navTrace.view);
  const b = await bounds(page);
  await page.mouse.move(b.x + 410, b.y + 250);
  await page.mouse.down({ button: 'middle' });
  await page.evaluate(() => window.navTrace.view());
  assert.equal(await page.evaluate(() => scene.lod.viewId), final.id);
  await page.mouse.up({ button: 'middle' });
  const resumed = await settled(page, final.id);
  close(resumed.pose.panX * 1440, -19);
  close(resumed.pose.panY * 1440, 2);
  assert.equal(await page.evaluate(() => selected.size), 0);
  report.geometry.resumed = resumed;
  await page.uncheck('#lod-enable');
}

// Compare original row identities across independently selected views.
// Inspect every common record, not just the sample nearest the pointer.
async function inspectView({ dx, dy, wheel } = {}) {
  syncFrame();
  const old = window.navCloud, next = new Map();
  const ratio = old ? view.zoom / old.zoom : 1;
  let common = 0, maxError = 0, depthError = 0, visible = 0;
  let closest = null, distance = Infinity;
  for (const p of scene.points) {
    const id = scene.info.indexes[p.i], before = old?.points.get(id);
    if (p.sx >= 0 && p.sy >= 0 && p.sx < 800 && p.sy < 520) visible++;
    if (before) {
      const x = wheel ? wheel.x + ratio * (before.x - wheel.x) : before.x + dx;
      const y = wheel ? wheel.y + ratio * (before.y - wheel.y) : before.y + dy;
      maxError = Math.max(maxError, Math.abs(x - p.sx), Math.abs(y - p.sy));
      depthError = Math.max(depthError, Math.abs(before.d - p.depth));
      common++;
      if (wheel) {
        const dist = Math.hypot(before.x - wheel.x, before.y - wheel.y);
        if (dist < distance) {
          closest = { id, before: [before.x, before.y], after: [p.sx, p.sy], expected: [x, y] };
          distance = dist;
        }
      }
    }
    next.set(id, { x: p.sx, y: p.sy, d: p.depth });
  }
  window.navCloud = { points: next, zoom: view.zoom };
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', scene.info.indexes)),
    v => v.toString(16).padStart(2, '0')).join('');
  return { hash, common, visible, maxError, depthError, closest, ratio };
}

async function real(page) {
  assert.ok(output, 'NAV_OUT required for local screenshots');
  await page.reload();
  await page.waitForFunction(() => scene?.info.points && !editor.inputBusy());
  await page.addStyleTag({ content: '.stage, #canvas {width:800px;height:520px}' });
  await load(page, path.resolve(process.env.NAV_PCD), 10653336);
  await page.evaluate(() => {
    view = { yaw: .48, pitch: .73, zoom: 4 };
    pointSize.value = 2.4; edl.value = .8;
    schedule(); syncFrame();
  });
  await page.evaluate(watchGeometry);
  const shot = async name => {
    await bounds(page);
    await page.locator('#canvas').screenshot({ path: path.join(output, name + '.png') });
  };
  const a = await enable(page);
  Object.assign(a, await page.evaluate(inspectView));
  await shot('01-center');
  await drag(page, 178, -74);
  const b = await settled(page, a.id);
  Object.assign(b, await page.evaluate(inspectView, { dx: 178, dy: -74 }));
  await shot('02-pan');
  const anchor = await wheel(page, 280, 202, -370, true);
  const c = await settled(page, b.id);
  Object.assign(c, await page.evaluate(inspectView, { wheel: anchor }));
  await shot('03-anchor');
  const packets = await page.evaluate(() => window.navTrace.messages);
  report.real = { before: a, after: b, wheel: anchor, zoomed: c, packets };
  console.log('Autzen', JSON.stringify(report.real));
  for (const item of [a, b, c]) {
    assert.equal(item.count, 65000);
    assert.ok(item.added > 0 && item.mesh > 0 && item.infer > 0);
    assert.ok(packets.some(m => m.id === item.id && m.kind === 'mesh'));
    assert.ok(packets.some(m => m.id === item.id && m.kind === 'infer'));
  }
  assert.notEqual(a.hash, b.hash);
  assert.notEqual(b.hash, c.hash);
  close(c.ratio, Math.exp(.555));
  for (const item of [b, c]) {
    assert.ok(item.common > 500 && item.maxError < 1e-7 && item.depthError < 1e-10);
  }
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 1380, height: 950 }, deviceScaleFactor: 1 });
    const errors = [];
    page.on('pageerror', e => { console.error(e.message); errors.push(e.message); });
    page.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
    await page.goto(pathToFileURL(viewer).href);
    await page.waitForFunction(() => scene?.info.points && !editor.inputBusy());
    await page.addStyleTag({ content: '.stage, #canvas {width:800px;height:520px}' });
    if (output) fs.mkdirSync(output, { recursive: true });
    report.chrome = browser.version();
    await small(page);
    await box(page);
    await geometry(page);
    if (process.env.NAV_PCD) await real(page);
    assert.deepEqual(errors, []);
    if (output) fs.writeFileSync(path.join(output, 'navigation.json'), JSON.stringify(report, null, 2));
    console.log('Navigation passed', report.synthetic, report.box, report.geometry.final);
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
