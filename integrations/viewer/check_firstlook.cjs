'use strict';

// Offline. Set FIRSTLOOK_PCD to the local Autzen file for both viewport tests.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const viewer = path.resolve(process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html'));
const out = process.env.FIRSTLOOK_OUT, button = '#detail-focus';
const results = { html: require('node:crypto').createHash('sha256').update(fs.readFileSync(viewer)).digest('hex') };
const errors = [];

function sample(name = 'gap.pcd', ascii = false) {
  const points = [[-1, -1, -1], [1, 1, 1]];
  for (let j = 0; j < 90; j++) for (let i = 0; i < 160; i++) {
    if (i < 70 || i >= 90 || j < 40 || j >= 49)
      points.push([(82.5 + 4*i - 400) / 1440, (74.5 + 4*j - 249.6) / 1440, 0]);
  }
  const unit = (1 - .22 * .45) / 1440;
  points.push([(376.5 - 400) * unit, (250.5 - 249.6) * unit, .45]);
  const n = points.length;
  const header = Buffer.from(['VERSION 0.7', 'FIELDS x y z rgb id', 'SIZE 4 4 4 4 4', 'TYPE F F F U U',
    'WIDTH ' + n, 'HEIGHT 1', 'POINTS ' + n, 'DATA ' + (ascii ? 'ascii' : 'binary'), ''].join('\n'));
  const body = ascii ? Buffer.from(points.map((p,i) => [...p, 0x4082b0, i].join(' ')).join('\n') + '\n')
    : Buffer.alloc(n * 20);
  if (!ascii) points.forEach((p, i) => {
    p.forEach((v,j) => body.writeFloatLE(v, i*20 + j*4));
    body.writeUInt32LE(0x4082b0 + i%77, i*20 + 12);
    body.writeUInt32LE(i, i*20 + 16);
  });
  return { name, mimeType:'application/octet-stream', buffer: Buffer.concat([header, body]) };
}

async function open(browser) {
  const p = await browser.newPage({ offline: true, hasTouch: true,
    viewport: { width: 1380, height: 980 }, deviceScaleFactor: 1 });
  p.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
  p.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
  await p.goto(pathToFileURL(viewer).href);
  await p.waitForFunction(() => scene?.points.length && !editor.inputBusy());
  await p.evaluate(() => {
    const send = Worker.prototype.postMessage;
    const log = window.firstReads = { starts: 0, views: 0, refine: 0 };
    Worker.prototype.postMessage = function(m, ...args) {
      if (m.file instanceof File) log.starts++;
      if (m.camera) { log.views++; if (m.camera.refine) log.refine++; }
      return send.call(this, m, ...args);
    };
  });
  return p;
}
async function load(p, file) {
  const name = typeof file === 'string' ? path.basename(file) : file.name;
  await p.locator('#file').setInputFiles(file);
  await p.waitForFunction(n => byId('source').textContent === n && !editor.inputBusy() && !frame, name);
  assert.ok(await p.isHidden('#notice'), await p.textContent('#notice'));
  assert.ok(await p.isHidden(button));
  assert.ok(!await p.isChecked('#lod-enable') && !await p.isChecked('#lod-infer'));
  await p.evaluate(() => { window.originalFile = editor.source(); });
}
async function steady(p, id = -1, mesh = false) {
  await p.waitForFunction(([id, mesh]) => scene.lod?.viewId > id && lod.currentView() && !frame &&
    !scene.lod.preview && sameCamera(scene.lod.camera, view) && (!mesh || scene.lod.inferReady), [id, mesh]);
}

async function state() {
  const hash = async b => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', b)),
    v => v.toString(16).padStart(2,'0')).join('');
  return { view: { ...view }, indexHash: await hash(Uint32Array.from(scene.info.indexes)), recordHash: await hash(scene.data),
    selected: [...selected], clean: editor.source() === window.originalFile && byId('edit-undo').disabled &&
      byId('edit-delete').disabled && byId('edit-save').disabled,
    total: scene.info.points, count: scene.info.count, bytes: scene.data.byteLength,
    viewId: scene.lod?.viewId, extra: scene.lod?.extraReadBytes, mesh: scene.lod?.meshTriangles,
    infer: scene.lod?.inferTriangles, focus: detailBack?.index, armed: locating,
    hint: byId('detail-hint').textContent, reads: { ...window.firstReads } };
}
function clean(s) { assert.ok(s.clean); assert.deepEqual(s.selected, []); }
function restored(a, b) {
  clean(b);
  for (const key of ['view','indexHash','recordHash','count','total','bytes','extra','selected']) {
    assert.deepEqual(b[key], a[key], key);
  }
  assert.equal(b.focus, undefined);
  assert.ok(!b.armed);
}
async function shot(p, name) {
  if (!out) return;
  const bar = await p.locator('.viewbar').boundingBox(), bottom = await p.locator('.viewer-lod').boundingBox();
  await p.screenshot({ path: path.join(out, name + '.png'), fullPage: true, clip: {
    x: bar.x, y: bar.y + await p.evaluate(() => scrollY), width: bar.width,
    height: bottom.y + bottom.height - bar.y } });
}
async function tap(p, where, touch = false, twice = false) {
  await p.locator('#canvas').scrollIntoViewIfNeeded();
  const rect = await p.locator('#canvas').boundingBox();
  const x = rect.x + where.x + .25, y = rect.y + where.y + .25;
  if (touch) await p.touchscreen.tap(x, y);
  else if (twice) await p.mouse.dblclick(x, y);
  else await p.mouse.click(x, y);
}
async function target(p, desired = [.36,.41]) {
  return p.evaluate(([u,v]) => {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const weight = q => (q.sx-w*u)**2 + (q.sy-h*v)**2;
    const a = scene.points.reduce((best, q) => weight(q) < weight(best) ? q : best);
    const x = Math.floor(a.sx), y = Math.floor(a.sy);
    const i = pickPoint(x+.25, y+.25), point = scene.points[i];
    if (!point || i !== point.i || point.depth >= 1/.22) throw Error('Missing measured target');
    const xyz = ['x','y','z'].map(name => readValue(scene.data, scene.info.stride, i,
      scene.info.fields.find(f => f.name === name)));
    return { x, y, coord: point.coord, xyz, depth: point.depth, index: scene.info.indexes[i] };
  }, desired);
}
async function checkFocus(p, start, measured, mesh = false) {
  await steady(p, start.viewId, mesh);
  const current = await p.evaluate(state);
  clean(current);
  assert.equal(current.focus, measured.index);
  assert.equal(current.view.yaw, start.view.yaw);
  assert.equal(current.view.pitch, start.view.pitch);
  assert.equal(current.view.zoom, Math.min(12, Math.max(4, start.view.zoom*2)));
  const check = await p.evaluate(q => {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const { sx, sy, depth } = projection(w,h)(q.coord);
    const i = scene.info.indexes.indexOf(q.index);
    const xyz = i < 0 ? null : ['x','y','z'].map(name => readValue(scene.data, scene.info.stride, i,
      scene.info.fields.find(f => f.name === name)));
    return { dx: sx-w/2, dy: sy-h/2, depth, xyz };
  }, measured);
  assert.ok(Math.hypot(check.dx, check.dy) < 1e-8, JSON.stringify(check));
  assert.equal(check.depth, measured.depth);
  if (check.xyz) assert.deepEqual(check.xyz, measured.xyz);
  assert.equal(await p.textContent(button), '返回视角');
  return { current, check };
}
async function back(p, start, at, touch = false) {
  if (touch) await p.tap(button);
  else await p.click(button);
  await steady(p, at.viewId);
  const result = await p.evaluate(state);
  restored(start, result);
  assert.equal(await p.textContent(button), '定位细节');
  return result;
}

async function pan(p, dx, dy) {
  const id = await p.evaluate(() => scene.lod.viewId);
  const rect = await p.locator('#canvas').boundingBox();
  const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
  await p.mouse.move(x, y);
  await p.mouse.down({ button:'middle' });
  await p.mouse.move(x+dx, y+dy, { steps:3 });
  await p.mouse.up({ button:'middle' });
  await steady(p, id);
}

async function simulated(browser) {
  const p = await open(browser);
  await p.addStyleTag({ content: '.stage, #canvas{width:800px;height:520px}' });
  await load(p, sample());
  await p.evaluate(() => { pointSize.value = 2.4; view = {yaw:0,pitch:Math.PI/2,zoom:5}; schedule(); });
  await p.click('#surface-preview');
  await steady(p, -1, true);
  const gap = await p.evaluate(state);
  assert.ok(gap.mesh > 0 && gap.infer > 0);
  await p.click(button);
  // Find an actual filled pixel next to a point. A normal click's 8px
  // tolerance would pick that neighbour. Locating must reject the hole.
  const hole = await p.evaluate(() => {
    const w = canvas.clientWidth, h = canvas.clientHeight, { vertices, indices } = inferJob.surface;
    for (let j = 0; j < indices.length; j += 3) {
      const offset = k => Math.floor((vertices[indices[j]*6+k] + vertices[indices[j+1]*6+k] +
        vertices[indices[j+2]*6+k]) / 3);
      const x = offset(0), y = offset(1);
      if (depthRenderer.pick(x,y,w,h,.01) === null && pickPoint(x,y) !== null) return { x,y };
    }
  });
  assert.ok(hole);
  await tap(p, hole);
  assert.match(await p.textContent('#detail-hint'), /未找到实测点/);
  const missed = await p.evaluate(state);
  assert.ok(missed.armed && missed.focus === undefined);
  assert.deepEqual(missed.view, gap.view);
  assert.deepEqual(missed.reads, gap.reads);
  clean(missed);
  await p.keyboard.press('Escape');
  restored(gap, await p.evaluate(state));
  const near = await target(p, [376/800,250/520]);
  assert.ok(near.depth > .4 && near.index === 14222);
  await p.click(button);
  await tap(p, near, false, true);
  const focused = await checkFocus(p, gap, near);
  assert.ok(focused.check.xyz);
  await back(p, gap, focused.current);
  await p.click('#box');
  assert.ok(await p.isDisabled(button));
  await p.click('#box');
  await p.selectOption('#edit-scope','all');
  assert.ok(await p.isDisabled(button));
  await p.selectOption('#edit-scope','preview');
  if (await p.getAttribute('#box','aria-pressed') === 'true') await p.click('#box');
  await p.click(button);
  await p.keyboard.down('Shift');
  await tap(p, near);
  await p.keyboard.up('Shift');
  await p.waitForFunction(() => selected.size === 1);
  assert.ok(await p.isDisabled(button));
  await p.keyboard.down('Alt');
  await tap(p, near);
  await p.keyboard.up('Alt');
  await p.waitForFunction(() => !selected.size && !frame);
  restored(gap, await p.evaluate(state));
  await p.click(button);
  await tap(p, near);
  await p.click(button);
  await steady(p);
  restored(gap, await p.evaluate(state));
  await p.click(button);
  await tap(p, near);
  await steady(p);
  await p.click('#reset');
  await steady(p);
  assert.ok(await p.evaluate(() => !detailBack && !locating && sameCamera(initialView, view)));
  await p.click(button);
  await tap(p, await target(p));
  await steady(p);
  await p.click('#surface-preview');
  await p.waitForFunction(() => !scene.lod && !frame);
  assert.ok(await p.evaluate(() => !detailBack && !locating && !selected.size && sameCamera(initialView,view)));
  await load(p, sample('ascii.pcd', true));
  await p.selectOption('#render-mode', 'raw');
  await p.check('#lod-enable');
  await steady(p);
  await pan(p, 24, -17);
  const raw = await p.evaluate(state);
  assert.ok(raw.view.panX && raw.view.panY);
  const rawPoint = await target(p);
  await p.click(button);
  await tap(p, rawPoint);
  const canvasFocus = await checkFocus(p, raw, rawPoint);
  await pan(p, -31, 24);
  const shifted = await p.evaluate(state);
  assert.notDeepEqual(shifted.view, canvasFocus.current.view);
  const backToPan = await back(p, raw, shifted);
  await p.click(button);
  await tap(p, rawPoint);
  await steady(p, backToPan.viewId);
  await load(p, sample('replacement.pcd'));
  assert.ok(await p.evaluate(() => !locating && !detailBack && !selected.size && sameCamera(initialView,view)));
  await p.check('#lod-enable');
  await steady(p);
  await p.click(button);
  await load(p, sample('new.pcd'));
  assert.ok(await p.evaluate(() => !locating && !detailBack && !selected.size && sameCamera(initialView,view)));
  await p.evaluate(() => demoDiff());
  await p.waitForFunction(() => scene.info.compared !== undefined && !editor.inputBusy());
  assert.ok(await p.isHidden(button) && await p.isHidden('#surface-preview'));
  results.synthetic = { gap, hole, near, focused, raw, rawPoint, canvasFocus, shifted, backToPan };
  await p.close();
}

async function real(browser) {
  const p = await open(browser);
  await load(p, path.resolve(process.env.FIRSTLOOK_PCD));
  const initial = await p.evaluate(state);
  assert.equal(initial.total, 10653336);
  assert.equal(initial.reads.starts, 0);
  assert.ok(!initial.viewId);
  assert.match(await p.textContent('#surface-note'), /条带/);
  const overview = await p.evaluate(() => ({ ranges:scene.info.ranges.length, label: byId('range-status').textContent,
    first:scene.info.indexes[0], last:scene.info.indexes.at(-1), size: editor.source().size }));
  await shot(p, 'entry');
  await p.click('#surface-preview');
  await steady(p);
  assert.deepEqual((await p.evaluate(state)).view,initial.view);
  const cases = [];
  for (const touch of [false,true]) {
    const name = touch ? 'narrow' : 'desktop';
    if (touch) {
      const last = await p.evaluate(() => scene.lod.viewId);
      await p.setViewportSize({width:390,height:844});
      await steady(p,last);
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      for (const id of [button, '#box','#reset','#surface-preview']) {
        const rect = await p.locator(id).boundingBox();
        assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= 390, id);
        if (id === button) assert.ok(rect.height >= 44);
      }
    }
    const start = await p.evaluate(state);
    const measured = await target(p,[.53,.49]);
    if (touch) await p.tap(button); else await p.click(button);
    await shot(p, name+'-locate');
    await tap(p, measured, touch);
    const f = await checkFocus(p, start, measured, true);
    assert.ok(f.check.xyz, 'Expected real source row at the focused pose');
    assert.ok(f.current.mesh > 0 && !f.current.extra && f.current.reads.refine === 0);
    await shot(p, name+'-detail');
    const after = await back(p, start, f.current, touch);
    cases.push({name,start,measured,...f,after});
  }
  await p.click('#surface-preview');
  await p.waitForFunction(() => !scene.lod && !frame);
  const exit = await p.evaluate(state);
  restored(initial,exit);
  assert.ok(exit.reads.starts === 1 && exit.reads.refine === 0);
  results.autzen = {initial,overview,cases,exit};
  await p.close();
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader'] });
  try {
    results.chrome = browser.version();
    if (out) fs.mkdirSync(out, { recursive:true });
    await simulated(browser);
    console.log('Synthetic focus, cancellation, selection, file switch and restoration passed');
    if (process.env.FIRSTLOOK_PCD) await real(browser);
    assert.deepEqual(errors, []);
    if (out) fs.writeFileSync(path.join(out,'results.json'), JSON.stringify(results,null,2));
    console.log('First look passed', results.autzen?.cases.map(r => [r.name,r.measured.index+1,r.current.count,r.check]));
  } finally { await browser.close(); }
}
run().catch(e => { console.error(e); process.exitCode=1; });
