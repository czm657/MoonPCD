'use strict';
// Offline browser test. Uses only generated binary files. LOD_VIEWER selects a standalone build.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const build = process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html');
const n = 1048601;
function fixture(tag, count = n, stride = 16) {
  const header = Buffer.from(['VERSION .7', 'FIELDS x y z tag', 'SIZE 4 4 4 1', 'TYPE F F F U',
    'COUNT 1 1 1 ' + (stride - 12), 'WIDTH ' + count, 'HEIGHT 1', 'POINTS ' + count, 'DATA binary', ''].join('\n'));
  const bytes = Buffer.alloc(header.length + count * stride);
  header.copy(bytes);
  for (let i = 0, j = header.length; i < count; ++i, j += stride) {
    bytes.writeFloatLE((i % 128) / 64 - 1, j);
    bytes.writeFloatLE(((i >> 7) % 128) / 64 - 1, j + 4);
    bytes[j + 12] = tag;
  }
  return { bytes, head: header.length };
}
async function check(page, folder) {
  const original = fixture(1), replacement = fixture(2);
  const a = path.join(folder, 'A', 'same.pcd'), b = path.join(folder, 'B', 'same.pcd');
  const stamp = new Date(Date.now() - 60000);
  for (const [name, input] of [[a, original], [b, replacement]]) {
    fs.mkdirSync(path.dirname(name));
    fs.writeFileSync(name, input.bytes, { flag: 'wx' });
    fs.utimesSync(name, stamp, stamp);
  }
  const open = async (input, count = n) => {
    await page.evaluate(() => { window.lastScene = scene; });
    await page.locator('#file').setInputFiles(input);
    await page.waitForFunction(count => scene !== window.lastScene && scene?.info.points === count &&
      !editor.inputBusy() && !frame, count);
    assert(await page.isHidden('#lod-release'));
  };
  const click = id => page.evaluate(id => document.getElementById(id).click(), id);
  const settled = () => page.waitForFunction(() => lod.currentView() && !frame, null, { timeout: 60000 });
  const snapshot = () => page.evaluate(() => ({
    tag: scene.data.getUint8(12), reused: !!scene.lod.reused, read: scene.lod.readBytes,
    eligible: scene.lod.reusable, refine: document.getElementById('lod-refine').checked,
    extra: scene.lod.extraReadBytes, count: scene.info.count, ids: Array.from(scene.info.indexes),
  }));
  async function cold(tag = 1, eligible = true) {
    const [worker] = await Promise.all([page.waitForEvent('worker'), click('lod-enable')]);
    await settled();
    const s = await snapshot();
    assert.equal(s.tag, tag);
    assert(!s.reused && s.count > 0);
    assert.equal(s.eligible, eligible);
    if (eligible) assert(!s.refine && !s.extra && s.read > 32 * 1024 ** 2);
    return worker;
  }
  async function off(park = true) {
    await click('lod-enable');
    await page.waitForFunction(() => !scene.lod && !frame);
    assert.equal(await page.isVisible('#lod-release'), park);
  }
  async function resume(tag = 1) {
    await click('lod-enable');
    await settled();
    const s = await snapshot();
    assert(s.reused && !s.refine && !s.extra);
    assert.equal(s.read, original.head + 3 * 16);
    assert.equal(s.tag, tag);
  }
  async function closed(worker, run, ms = 10000) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Index worker still alive')), ms);
    });
    const done = new Promise(resolve => worker.once('close', () => resolve(true)));
    try {
      await run();
      await Promise.race([done, timeout]);
      assert(await page.isHidden('#lod-release'));
    } finally { clearTimeout(timer); }
  }
  async function fault(worker, type) {
    // Inject only into the isolated test worker. The picked files stay intact.
    await worker.evaluate(type => {
      const original = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = async function () {
        const bytes = await original.call(this);
        self.sawRead = true;
        if (type === 'hold') return new Promise(() => {});
        if (type === 'short') return bytes.slice(0, -1);
        if (bytes.byteLength === 16) new Uint8Array(bytes)[12] ^= 1;
        return bytes;
      };
    }, type);
  }
  await page.goto(pathToFileURL(build).href);
  await page.waitForFunction(() => scene?.info.points && !editor.inputBusy() && !frame);
  await open(a);
  const [building] = await Promise.all([page.waitForEvent('worker'), click('lod-enable')]);
  await closed(building, () => off(false));
  let worker = await cold();
  const first = await snapshot();
  await off();
  await resume();
  assert.deepEqual((await snapshot()).ids, first.ids);
  await off();
  await closed(worker, () => click('lod-release'));
  console.log('cancel, reuse and explicit release passed');
  worker = await cold();
  await off();
  await click('surface-preview');
  await settled();
  assert((await snapshot()).reused);
  await click('surface-preview');
  await page.waitForFunction(() => !scene.lod && !frame);
  assert(await page.isVisible('#lod-release'));
  await closed(worker, () => open(b));
  worker = await cold(2);
  await off();
  await closed(worker, () => open(a));
  console.log('surface preview and identical name, size and mtime passed');

  worker = await cold();
  await off();
  await closed(worker, () => page.evaluate(() => {
    selected.add(0); showSelection(); editor.refresh();
    document.getElementById('edit-delete').click();
  }));
  await page.waitForFunction(n => scene?.info.points === n - 1 && !editor.inputBusy(), n);
  worker = await cold();
  await off();
  await closed(worker, () => click('edit-undo'));
  await page.waitForFunction(n => scene?.info.points === n && !editor.inputBusy(), n);
  worker = await cold();
  await off();
  await closed(worker, () => click('edit-redo'));
  await page.waitForFunction(n => scene?.info.points === n - 1 && !editor.inputBusy(), n);
  await click('edit-undo');
  await page.waitForFunction(n => scene?.info.points === n && !editor.inputBusy(), n);
  console.log('edit, undo and redo passed');

  for (const type of ['short', 'changed', 'hold', 'swap', 'mtime']) {
    worker = await cold();
    await off();
    if (type === 'mtime') fs.utimesSync(a, new Date(), new Date());
    else await fault(worker, type === 'swap' ? 'hold' : type);
    await closed(worker, async () => {
      await click('lod-enable');
      if (type === 'hold' || type === 'swap') {
        await worker.evaluate(async () => { while (!self.sawRead) await new Promise(r => setTimeout(r, 10)); });
        if (type === 'hold') await off(false);
        else await open(b);
      } else {
        await page.locator('#lod-status').filter({hasText: '复用失败'}).waitFor();
        assert.equal(await page.evaluate(() => !!scene.lod || lodEnabled.checked), false);
      }
    });
    if (type === 'swap' || type === 'mtime') await open(a);
    console.log(type, 'passed');
  }
  worker = await cold();
  await page.evaluate(() => { view.zoom = 4; lod.consider(true); schedule(); });
  await settled();
  await fault(worker, 'short');
  await click('lod-refine');
  await page.waitForFunction(() => !!scene.lod?.warning);
  await closed(worker, () => off(false));
  worker = await cold();
  await off();
  await closed(worker, () => page.evaluate(() => window.dispatchEvent(new Event('pagehide'))));
  worker = await cold();
  const start = Date.now();
  await closed(worker, () => off(), 23000);
  assert(Date.now() - start >= 14800);
  console.log('warning, page close and expiry passed');
  for (const [count, stride] of [[1237, 16], [270001, 72]]) {
    await open({ name:'same.pcd', mimeType:'application/octet-stream',
      buffer:fixture(3, count, stride).bytes }, count);
    worker = await cold(3, false);
    await closed(worker, () => off(false));
  }
  console.log('small and over-budget fallback passed');
}

(async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lod-reuse-'));
  let browser;
  try {
    browser = await chromium.launch({executablePath:process.env.CHROME_BIN, args:['--enable-unsafe-swiftshader']});
    const page = await browser.newPage({offline:true, viewport:{width:1280, height:840}});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => d.accept());
    await check(page, folder);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    for (const sub of ['A','B']) {
      const name = path.join(folder, sub, 'same.pcd');
      if (fs.existsSync(name)) fs.unlinkSync(name);
      if (fs.existsSync(path.dirname(name))) fs.rmdirSync(path.dirname(name));
    }
    fs.rmdirSync(folder);
  }
})().catch(e => { console.error(e); process.exitCode=1; });
