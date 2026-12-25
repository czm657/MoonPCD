'use strict';

// Offline Chromium regression. Set SURFACE_PCD to the local Autzen file and
// SURFACE_OUT to a test directory to include real views and screenshots.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const viewer = path.resolve(process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html'));
const out = process.env.SURFACE_OUT;
const report = { html: require('node:crypto').createHash('sha256').update(fs.readFileSync(viewer)).digest('hex') };
const errors = [];
const toggle = '#surface-preview', compare = '#surface-points';

function fixture(name = 'gap.pcd') {
  const rows = [[-1, -1, -1], [1, 1, 1]];
  for (let j = 0; j < 90; j++) for (let i = 0; i < 160; i++) {
    if (i >= 70 && i < 90 && j >= 40 && j < 49) continue;
    rows.push([(82.5 + 4 * i - 400) / 1440, (74.5 + 4 * j - 249.6) / 1440, 0]);
  }
  const unit = (1 - .22 * .45) / 1440;
  rows.push([(376.5 - 400) * unit, (250.5 - 249.6) * unit, .45]);
  const n = rows.length, bytes = Buffer.alloc(n * 20);
  const header = Buffer.from(['VERSION 0.7', 'FIELDS x y z rgb id', 'SIZE 4 4 4 4 4',
    'TYPE F F F U U', 'WIDTH ' + n, 'HEIGHT 1', 'POINTS ' + n, 'DATA binary', ''].join('\n'));
  rows.forEach(([x, y, z], i) => {
    const p = i * 20;
    bytes.writeFloatLE(x, p); bytes.writeFloatLE(y, p + 4); bytes.writeFloatLE(z, p + 8);
    bytes.writeUInt32LE(0x4082b0 + i % 77, p + 12); bytes.writeUInt32LE(i, p + 16);
  });
  return { name, mimeType: 'application/octet-stream', buffer: Buffer.concat([header, bytes]) };
}

function instrument() {
  const send = Worker.prototype.postMessage;
  const log = window.surfaceLog = { posts: 0, views: [], fail: false, delay: false };
  Worker.prototype.postMessage = function(msg, ...rest) {
    log.posts++;
    if (msg.camera) log.views.push({ id: msg.id, refine: msg.camera.refine });
    if (log.fail && msg.file instanceof File) {
      log.fail = false;
      const receive = this.onmessage;
      queueMicrotask(() => receive.call(this, { data: { kind: 'error', error: '模拟索引失败' } }));
      return;
    }
    if (msg.rgb && msg.xyz && log.delay) {
      log.delay = false;
      const receive = this.onmessage;
      this.onmessage = event => { log.late = () => receive.call(this, event); };
    }
    return send.call(this, msg, ...rest);
  };
}

function settings() {
  return { mode: renderMode.value, camera: { ...view },
    values: ['lod-enable', 'lod-refine', 'lod-coverage', 'lod-reconstruct', 'lod-mesh',
      'lod-infer', 'lod-infer-mark'].map(id => byId(id).checked) };
}

async function open(browser, noGL = false) {
  const p = await browser.newPage({ offline: true, hasTouch: true,
    viewport: { width: 1380, height: 980 }, deviceScaleFactor: 1 });
  p.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
  p.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
  if (noGL) await p.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(kind, ...args) {
      return kind === 'webgl2' ? null : original.call(this, kind, ...args);
    };
  });
  await p.goto(pathToFileURL(viewer).href);
  await p.waitForFunction(() => scene?.info.points && !editor.inputBusy());
  await p.evaluate(instrument);
  return p;
}

async function load(p, file, count) {
  await p.locator('#file').setInputFiles(file);
  await p.waitForFunction(n => scene?.info.points === n && !editor.inputBusy(), count);
  assert.ok(await p.isHidden('#notice'), await p.textContent('#notice'));
  await p.selectOption('#field', 'rgb');
  await p.evaluate(() => { pointSize.value = 2.4; edl.value = .8; schedule(); syncFrame(); });
  assert.equal(await p.getAttribute(toggle, 'aria-pressed'), 'false');
}

async function ready(p) {
  await p.waitForFunction(() => scene.lod?.inferReady && scene.lod.meshTriangles > 0 &&
    !scene.lod.preview && !byId('surface-points').disabled && !frame &&
    scene.lod.width === canvas.clientWidth && scene.lod.height === canvas.clientHeight);
  assert.match(await p.textContent('#lod-status'), /已显示/);
}

// Compare WebGL pixels and the complete pick-ID attachment. Capture the
// selected rows and source bytes separately from either render layer.
async function capture() {
  const original = depthRenderer.draw;
  let gl, rgba, pass;
  depthRenderer.draw = (...args) => {
    const layer = original(...args);
    gl = layer.getContext('webgl2');
    rgba = new Uint8Array(layer.width * layer.height * 4);
    gl.readPixels(0, 0, layer.width, layer.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    pass = { points: args[0] === scene.points, fit: args[11], mesh: (args[12]?.length ?? 0) / 3,
      infer: (args[13]?.indices.length ?? 0) / 3, raw: !!args[15] };
    return layer;
  };
  try { schedule(); syncFrame(); } finally { depthRenderer.draw = original; }
  if (!pass?.points || !rgba?.some(Boolean)) throw Error('Expected current view records');
  const ids = new Uint8Array(rgba.length), read = gl.readPixels;
  gl.readPixels = function(...args) {
    read.call(this, 0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, ids);
    return read.apply(this, args);
  };
  try { pickPoint(canvas.clientWidth / 2, canvas.clientHeight / 2); }
  finally { delete gl.readPixels; }
  if (gl.getError() || !ids.some(Boolean)) throw Error('Missing selection attachment');
  const hash = async arr => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', arr)),
    v => v.toString(16).padStart(2, '0')).join('');
  return { ...pass, image: await hash(rgba), picks: await hash(ids), indexes: await hash(scene.info.indexes),
    data: await hash(scene.data), viewId: scene.lod.viewId, count: scene.info.count,
    posts: window.surfaceLog.posts, bytes: scene.lod.extraReadBytes, selected: [...selected] };
}

function sameRecords(before, now) {
  for (const key of ['posts', 'viewId', 'indexes', 'data', 'bytes', 'count', 'selected']) {
    assert.deepEqual(now[key], before[key], key);
  }
}

async function compareLayers(p, reference = null, shots = false) {
  await ready(p);
  const normal = await p.evaluate(capture);
  assert.ok(!normal.raw && normal.mesh > 0 && normal.infer > 0);
  await p.evaluate(() => {
    window.sameSet = [scene.data, scene.info.indexes, scene.points, editor.source(), lodGeometry,
      meshJob.indices, inferJob.surface];
  });
  if (shots) await shot(p, 'desktop-surface');
  const button = p.locator(compare);
  await button.scrollIntoViewIfNeeded();
  const b = await button.boundingBox();
  await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await p.mouse.down();
  assert.equal(await button.getAttribute('aria-pressed'), 'true');
  const raw = await p.evaluate(capture);
  assert.ok(raw.raw && !raw.fit && !raw.mesh && !raw.infer);
  sameRecords(normal, raw);
  assert.notEqual(raw.image, normal.image);
  if (reference) {
    assert.equal(raw.image, reference.image, 'Point-only pixels differ from coverage off');
    assert.equal(raw.picks, reference.picks, 'Point-only IDs differ from coverage off');
  }
  if (shots) await shot(p, 'desktop-points');
  await p.mouse.move(5, 5);
  await p.mouse.up();
  assert.deepEqual(await p.evaluate(capture), normal);
  await p.focus('#lod-infer-hold');
  await p.keyboard.down('Space');
  const noEstimate = await p.evaluate(capture);
  sameRecords(normal, noEstimate);
  assert.ok(!noEstimate.raw && noEstimate.mesh === normal.mesh && !noEstimate.infer);
  assert.equal(noEstimate.picks, normal.picks);
  assert.notEqual(noEstimate.image, raw.image);
  await p.keyboard.up('Space');
  assert.deepEqual(await p.evaluate(capture), normal);
  await button.focus();
  await p.keyboard.down('Enter');
  await p.keyboard.down('Enter');
  assert.deepEqual(await p.evaluate(capture), raw);
  await p.keyboard.press('Escape');
  await p.keyboard.up('Enter');
  assert.deepEqual(await p.evaluate(capture), normal);
  await p.keyboard.down('Space');
  await p.focus(toggle);
  await p.keyboard.up('Space');
  assert.deepEqual(await p.evaluate(capture), normal);
  assert.ok(await p.evaluate(() => [scene.data, scene.info.indexes, scene.points, editor.source(),
    lodGeometry, meshJob.indices, inferJob.surface].every((v, i) => v === window.sameSet[i])));
  return { normal, raw, noEstimate };
}

async function directViews(browser) {
  const p = await open(browser);
  await p.addStyleTag({ content: '.stage, #canvas {width:800px;height:520px}' });
  await load(p, fixture(), 14223);
  await p.click(toggle);
  const choices = p.locator('#bookmark-layers');
  const layer = key => choices.locator('[data-layer="' + key + '"]');
  await p.click('#surface-adjust');
  assert.ok(await choices.isHidden() && await p.isHidden('#bookmark-undo'));
  await p.evaluate(() => { view = { yaw: 0, pitch: Math.PI / 2, zoom: 5 }; schedule(); });
  const { normal, raw, noEstimate } = await compareLayers(p);
  assert.ok(await choices.isVisible() && await p.isHidden('#bookmark-undo'));
  const stable = async (key, reference) => {
    await p.waitForFunction(() => !frame);
    assert.equal(await layer(key).getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await p.evaluate(capture), reference);
    assert.ok(await p.evaluate(() => [scene.data, scene.info.indexes, scene.points, editor.source(),
      lodGeometry, meshJob.indices, inferJob.surface].every((v, i) => v === window.sameSet[i])));
  };
  await layer('mesh').tap();
  await stable('mesh', noEstimate);
  await layer('points').tap();
  await stable('points', raw);
  await p.keyboard.press('Escape');
  await stable('all', normal);
  await layer('points').press('Enter');
  await stable('points', raw);
  await p.click('#box');
  await choices.waitFor({ state: 'hidden' });
  assert.ok(!await p.evaluate(() => pinnedLayer));
  await p.click('#box');
  await stable('all', normal);
  await layer('mesh').tap();
  await p.click('#surface-adjust');
  assert.ok(await choices.isHidden());
  assert.deepEqual(await p.evaluate(capture), normal);
  await p.click('#surface-adjust');
  await layer('points').tap();
  await p.focus('#canvas');
  await p.keyboard.press('-');
  await p.waitForFunction(() => scene.lod?.camera.zoom < 5 && !frame);
  assert.ok(await p.evaluate(() => !pinnedLayer));
  await p.evaluate(() => { view.zoom = 5; schedule(); });
  await ready(p);
  await layer('mesh').tap();
  await load(p, fixture('new-scan.pcd'), 14223);
  await p.waitForFunction(() => byId('source').textContent.includes('new-scan.pcd'));
  assert.ok(await choices.isHidden() && !await p.evaluate(() => pinnedLayer));
  await p.close();
  console.log('Direct layers passed: no bookmark, hold equivalence, edit, escape, zoom and file change');
}


async function pinnedViews(browser) {
  const p = await open(browser);
  await p.addStyleTag({ content: '.stage, #canvas {width:800px;height:520px}' });
  await load(p, fixture(), 14223);
  await p.evaluate(() => { view = { yaw: 0, pitch: Math.PI / 2, zoom: 5 }; schedule(); });
  await p.click(toggle);
  await ready(p);
  await p.click('#surface-adjust');
  const controls = p.locator('#bookmark-layers');
  assert.ok(await controls.isVisible());
  await p.click('#view-bookmark');
  const [file] = await Promise.all([p.waitForEvent('download'), p.click('#bookmark-save')]);
  await p.locator('#bookmark-file').setInputFiles({
    name: 'view.json', mimeType: 'application/json', buffer: fs.readFileSync(await file.path()),
  });
  await p.click('#bookmark-load');
  await p.waitForFunction(() => !byId('bookmark-dialog').open);
  await ready(p);
  const { normal, raw, noEstimate } = await compareLayers(p);
  const before = await p.evaluate(settings);
  const mode = id => controls.locator('[data-layer="' + id + '"]');
  const state = async (id, reference) => {
    await p.waitForFunction(() => !frame);
    assert.equal(await mode(id).getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await p.evaluate(capture), reference);
    assert.deepEqual(await p.evaluate(settings), before);
  };
  await mode('mesh').tap();
  await state('mesh', noEstimate);
  await mode('points').tap();
  await state('points', raw);
  await p.focus('#lod-infer-hold');
  await p.keyboard.down('Space');
  await state('mesh', noEstimate);
  await p.keyboard.up('Space');
  await state('points', raw);
  await p.focus('#canvas');
  await p.keyboard.press('Escape');
  await state('all', normal);
  await mode('points').click();
  await p.click('#surface-adjust');
  assert.ok(await controls.isHidden());
  assert.deepEqual(await p.evaluate(capture), normal);
  await p.click('#surface-adjust');
  await mode('mesh').press('Enter');
  await state('mesh', noEstimate);
  await mode('all').click();
  await state('all', normal);
  await mode('points').click();
  await load(p, fixture('different-source.pcd'), 14223);
  await p.waitForFunction(() => byId('source').textContent.includes('different-source.pcd'));
  assert.ok(await controls.isHidden() && await p.isHidden('#bookmark-undo'));
  await p.evaluate(() => { view = { yaw: 0, pitch: Math.PI / 2, zoom: 5 }; schedule(); });
  await p.click(toggle);
  await ready(p);
  assert.ok(!(await p.evaluate(capture)).raw);
  await p.close();
  console.log('Bookmark comparison passed: same rows, pixels, IDs, worker traffic, settings, holds, touch, escape and file replacement');
}

async function synthetic(browser) {
  const p = await open(browser);
  await p.addStyleTag({ content: '.stage, #canvas {width:800px;height:520px}' });
  await load(p, fixture(), 14223);
  assert.ok(await p.isVisible(toggle) && !await p.isChecked('#lod-enable') && !await p.isChecked('#lod-infer'));
  await p.selectOption('#render-mode', 'raw');
  const saved = await p.evaluate(settings);
  await p.evaluate(() => { byId('surface-preview').click(); byId('surface-preview').click(); });
  assert.deepEqual(await p.evaluate(settings), saved);
  await p.evaluate(() => { window.surfaceLog.fail = true; });
  await p.click(toggle);
  await p.locator('#lod-status').filter({ hasText: '模拟索引失败' }).waitFor();
  assert.deepEqual(await p.evaluate(settings), saved);
  assert.equal(await p.getAttribute(toggle, 'aria-pressed'), 'false');
  await p.click(toggle);
  await p.waitForFunction(() => scene.lod && !scene.lod.preview);
  const enabled = await p.evaluate(settings);
  assert.equal(await p.textContent(toggle + ' span'), '退出预览');
  assert.ok(await p.locator(toggle).evaluate(b =>
    getComputedStyle(b.querySelector('span')).color !== getComputedStyle(b).backgroundColor));
  assert.equal(enabled.mode, 'depth');
  assert.deepEqual(enabled.camera, saved.camera);
  assert.ok([0, 2, 4, 5, 6].every(i => enabled.values[i]));
  assert.match(await p.textContent('#surface-note'), /2 倍/);
  assert.equal(await p.evaluate(() => !!meshJob || !!inferJob), false);
  await p.click(toggle);
  assert.deepEqual(await p.evaluate(settings), saved);
  await p.evaluate(() => { setRangeBusy(true); });
  assert.ok(await p.isDisabled(toggle));
  await p.evaluate(() => {
    setRangeBusy(false);
    selected.add(2); showSelection(); schedule(); syncFrame();
  });
  assert.ok(await p.isDisabled(toggle));
  assert.deepEqual(await p.evaluate(() => [...selected]), [2]);
  await p.click('#clear');
  await p.selectOption('#render-mode', 'depth');
  await p.evaluate(() => { view = { yaw: 0, pitch: Math.PI / 2, zoom: 5 }; schedule(); });
  await p.check('#lod-enable');
  await p.waitForFunction(() => scene.lod?.camera.zoom === 5);
  await p.check('#lod-reconstruct');
  await p.uncheck('#lod-coverage');
  const manual = await p.evaluate(settings), reference = await p.evaluate(capture);
  await p.click(toggle);
  assert.ok(await p.isHidden('#surface-options'));
  report.synthetic = await compareLayers(p, reference);
  await p.click('#surface-adjust');
  assert.ok(await p.isVisible('#lod-infer') && await p.isVisible('#lod-coverage'));
  await p.uncheck('#lod-infer-mark');
  await p.uncheck('#lod-mesh');
  await p.waitForFunction(() => !meshJob && !inferJob);
  await p.click(toggle);
  assert.deepEqual(await p.evaluate(settings), manual);
  assert.equal((await p.evaluate(capture)).image, reference.image);
  await p.evaluate(() => { window.surfaceLog.delay = true; });
  await p.click(toggle);
  await p.waitForFunction(() => window.surfaceLog.late);
  await p.click(toggle);
  await p.evaluate(() => { window.surfaceLog.late(); syncFrame(); });
  assert.deepEqual(await p.evaluate(settings), manual);
  assert.ok(await p.evaluate(() => !inferJob && !meshJob && !idleLodGeometry.size));
  await p.uncheck('#lod-enable');
  await p.click(toggle);
  await ready(p);
  await p.selectOption('#render-mode', 'raw');
  assert.ok(!await p.isChecked('#lod-enable') && !await p.isChecked('#lod-infer'));
  assert.equal(await p.getAttribute(toggle, 'aria-pressed'), 'false');
  await p.click(toggle);
  await ready(p);
  await p.focus(compare);
  await p.keyboard.down('Space');
  await load(p, fixture('replacement.pcd'), 14223);
  await p.keyboard.up('Space');
  assert.equal(await p.getAttribute(compare, 'aria-pressed'), 'false');
  assert.ok(!await p.isChecked('#lod-enable') && !await p.isChecked('#lod-infer'));
  await p.evaluate(() => demoDiff());
  await p.waitForFunction(() => scene?.info.compared !== undefined && !editor.inputBusy());
  assert.ok(await p.isHidden(toggle) && await p.isHidden(compare));
  await p.close();
}

async function shot(p, name) {
  await p.evaluate(() => {
    const top = document.querySelector('.stage').getBoundingClientRect().top + scrollY;
    window.scrollTo(0, Math.max(0, top - 6));
  });
  const stage = await p.locator('.stage').boundingBox();
  const tools = await p.locator('.viewer-lod').boundingBox();
  await p.screenshot({ path: path.join(out, name + '.png'), clip: {
    x: stage.x, y: stage.y, width: stage.width,
    height: tools.y + tools.height - stage.y } });
}

async function real(browser) {
  assert.ok(out, 'SURFACE_OUT is required for screenshots');
  const p = await open(browser);
  await load(p, path.resolve(process.env.SURFACE_PCD), 10653336);
  await p.evaluate(() => { view = { yaw: .48, pitch: .73, zoom: 4 }; schedule(); syncFrame(); });
  const start = await p.evaluate(settings);
  await shot(p, 'desktop-entry');
  await p.click(toggle);
  await ready(p);
  assert.deepEqual((await p.evaluate(settings)).camera, start.camera);
  assert.equal(await p.isChecked('#lod-refine'), false);
  const desktop = await compareLayers(p, null, true);
  assert.equal(desktop.normal.bytes, 0);
  await p.click('#surface-adjust');
  assert.ok(await p.isVisible('#lod-refine') && !await p.isChecked('#lod-refine'));
  await p.click('#surface-adjust');
  await p.setViewportSize({ width: 390, height: 844 });
  await p.waitForFunction(id => scene.lod.viewId > id, desktop.normal.viewId);
  await ready(p);
  const narrow = await p.evaluate(capture);
  assert.ok(narrow.mesh && !narrow.bytes);
  for (const id of [toggle, '#surface-adjust', compare, '#lod-infer-hold']) {
    const box = await p.locator(id).boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390 && box.height >= 44, id);
  }
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot(p, 'mobile-surface');
  const b = await p.locator(compare).boundingBox();
  const cdp = await p.context().newCDPSession(p);
  try {
    for (const type of ['touchEnd', 'touchCancel']) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart',
        touchPoints: [{ x: b.x + b.width / 2, y: b.y + b.height / 2 }] });
      const plain = await p.evaluate(capture);
      assert.ok(plain.raw && !plain.mesh && !plain.infer && plain.image !== narrow.image);
      sameRecords(narrow, plain);
      if (type === 'touchEnd') await shot(p, 'mobile-points');
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [] });
      assert.deepEqual(await p.evaluate(capture), narrow);
    }
  } finally { await cdp.detach(); }
  const reads = await p.evaluate(() => window.surfaceLog.views);
  assert.ok(reads.length >= 2 && reads.every(v => !v.refine));
  await p.click(toggle);
  assert.deepEqual(await p.evaluate(settings), start);
  assert.ok(await p.evaluate(() => !scene.lod && !meshJob && !inferJob && !idleLodGeometry.size));
  report.real = { desktop, narrow, reads, camera: start.camera };
  await p.close();
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    report.chrome = browser.version();
    if (out) fs.mkdirSync(out, { recursive: true });
    await synthetic(browser);
    await directViews(browser);
    await pinnedViews(browser);
    const unsupported = await open(browser, true);
    assert.ok(await unsupported.isDisabled(toggle));
    assert.match(await unsupported.textContent('#surface-note'), /WebGL2/);
    await unsupported.close();
    if (process.env.SURFACE_PCD) await real(browser);
    assert.deepEqual(errors, []);
    if (out) fs.writeFileSync(path.join(out, 'surface.json'), JSON.stringify(report, null, 2));
    console.log('Surface preview passed', report.synthetic.normal.count, report.real?.desktop.normal.count);
  } finally { await browser.close(); }
}

run().catch(e => { console.error(e); process.exitCode = 1; });
