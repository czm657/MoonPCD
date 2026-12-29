'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '../..');
const work = path.join(root, '_build/persistent-index-20261225');
const html = path.resolve(process.env.LOD_VIEWER || path.join(work, 'MoonPCD.html'));
const output = path.resolve(process.env.LOD_INDEX_OUTPUT || path.join(work, 'browser'));
const autzen = path.resolve(process.env.LOD_INDEX_AUTZEN || path.join(root, '_build/phase11-real/Autzen.pcd'));
const suite = process.argv[2] || 'synthetic';
const timeout = 180000;
const MiB = 1024 ** 2;
const pose = { yaw: 0, pitch: Math.PI / 2, zoom: 3 };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Attach at the application's Worker dispatch boundary. In the behavioral
// suite only, prepend a passive probe to Blob scripts to count actual reads,
// including Blob reads in the LOD worker's optional child reader.
function attachIndexProbe(countReads) {
  const prefix = `(${attachIndexProbe})(true);\n`;
  const inPage = typeof document !== 'undefined';
  const key = '__persistentIndexRead';
  const originalWorker = globalThis.Worker;
  if (inPage) globalThis.indexProbe = { runs: [], holdNext: false };
  if (countReads) {
    const blobUrl = URL.createObjectURL;
    URL.createObjectURL = function (blob) {
      if (blob.type === 'text/javascript') blob = new Blob([prefix, blob], { type: blob.type });
      return blobUrl.call(this, blob);
    };
    if (!inPage) {
      const arrayBuffer = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = async function () {
        const result = await arrayBuffer.call(this);
        self.postMessage({ [key]: result.byteLength });
        return result;
      };
    }
  }
  globalThis.Worker = class extends originalWorker {
    constructor(...args) {
      super(...args);
      this.probeUrl = String(args[0]);
      this.addEventListener('message', event => {
        const data = event.data;
        if (data && Object.hasOwn(data, key)) {
          event.stopImmediatePropagation();
          if (inPage) {
            if (this.indexRun) this.indexRun.blobBytes += data[key];
          } else self.postMessage(data);
        } else if (this.indexRun && data?.kind) {
          const run = this.indexRun;
          run.kinds.push(data.kind);
          if (data.kind === 'ready') {
            run.ready = data;
            run.blobBytesAtReady = run.blobBytes;
            run.readyAt = performance.now();
          } else if (data.kind === 'view' && run.firstViewAt === undefined) {
            run.firstViewAt = performance.now();
          }
        }
      });
    }

    postMessage(data, ...rest) {
      if (inPage && data?.file instanceof File) {
        const probe = globalThis.indexProbe;
        const run = this.indexRun = { started: performance.now(), blobBytes: 0, kinds: [],
          workerUrl: this.probeUrl, held: probe.holdNext };
        probe.runs.push(run);
        probe.holdNext = false;
        if (run.held) return;
      }
      super.postMessage(data, ...rest);
    }

    terminate() {
      if (this.indexRun) this.indexRun.terminated = true;
      return super.terminate();
    }
  };
}

function readBinary(file) {
  const bytes = fs.readFileSync(file);
  const marker = /(?:^|\n)DATA binary\r?\n/.exec(bytes.toString('ascii', 0, 65536));
  assert.ok(marker, `Expected DATA binary in ${file}`);
  const dataOffset = marker.index + marker[0].length;
  const header = bytes.toString('ascii', 0, dataOffset);
  const points = Number(/^POINTS (\d+)\r?$/m.exec(header)[1]);
  const stride = (bytes.length - dataOffset) / points;
  assert.ok(Number.isSafeInteger(stride) && stride >= 3);
  return { file, bytes, points, stride, dataOffset };
}

function makeSynthetic(folder, points) {
  const stride = 84;
  const header = Buffer.from([
    'VERSION 0.7', 'FIELDS label z y x id stamp payload', 'SIZE 1 4 4 8 4 8 1',
    'TYPE U F F F U F U', 'COUNT 1 1 1 1 1 1 55', 'WIDTH ' + points, 'HEIGHT 1',
    'VIEWPOINT 2 -3 7 1 0 0 0', 'POINTS ' + points, 'DATA binary', '',
  ].join('\n'));
  const bytes = Buffer.alloc(header.length + points * stride);
  header.copy(bytes);
  for (let id = 0, pos = header.length; id < points; id++, pos += stride) {
    const permutation = Math.imul(id, 567403) & 1048575;
    let x = (permutation % 1024 - 511.5) / 540;
    let y = ((permutation >> 10) - 511.5) / 540;
    if (id % 64 < 2) x = y = id % 2 ? 1 : -1;
    if (id % 997 === 73) x = NaN;
    bytes[pos] = id % 251;
    bytes.writeFloatLE(-0, pos + 1);
    bytes.writeFloatLE(y, pos + 5);
    bytes.writeDoubleLE(x, pos + 9);
    bytes.writeUInt32LE(id, pos + 17);
    bytes.writeDoubleLE(1 + id * Number.EPSILON, pos + 21);
    for (let k = 29; k < stride; k++) bytes[pos + k] = (permutation + k * 37) & 255;
  }
  const file = path.join(folder, 'mixed-shuffled.pcd');
  const modified = new Date('2025-02-03T04:05:06.000Z');
  fs.writeFileSync(file, bytes, { flag: 'wx' });
  fs.utimesSync(file, modified, modified);
  return { file, bytes, points, stride, dataOffset: header.length, modified };
}

async function freshPage(browser, source, countReads, use) {
  const context = await browser.newContext({ offline: true, acceptDownloads: true,
    viewport: { width: 1280, height: 840 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('request', request => { if (/^https?:/.test(request.url())) errors.push(request.url()); });
  page.setDefaultTimeout(timeout);
  try {
    await page.addInitScript(attachIndexProbe, countReads);
    await page.goto(pathToFileURL(html).href);
    await page.waitForFunction(() => scene?.info?.points && !editor.inputBusy());
    await page.addStyleTag({ content: '#canvas { width: 800px; height: 520px }' });
    await page.locator('#file').setInputFiles(source.file);
    await page.waitForFunction(n => (scene?.info.points === n && !editor.inputBusy()) ||
      !document.querySelector('#notice').hidden, source.points);
    assert.ok(await page.isHidden('#notice'), await page.textContent('#notice'));
    await page.evaluate(camera => { view = camera; schedule(); }, pose);
    const result = await use(page);
    assert.deepEqual(errors, []);
    return result;
  } finally {
    await context.close();
  }
}

async function importIndex(page, cache, full = false) {
  await page.locator('#lod-load-index').click();
  await page.locator('#lod-index-file').setInputFiles(cache);
  await page.locator('#lod-index-full').setChecked(full);
  await page.locator('#lod-index-import').click();
}

async function saveIndex(page, file) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#lod-save-index').click()]);
  assert.match(download.suggestedFilename(), /\.mpcidx$/i);
  await download.saveAs(file);
  assert.equal(await download.failure(), null);
}

async function waitView(page, after = 0) {
  await page.waitForFunction(id => (scene?.lod?.viewId > id && lod.currentView()) ||
    document.querySelector('#lod-status').textContent.includes('未应用') ||
    document.querySelector('#lod-index-status').textContent.includes('索引导入失败'), after);
  assert.ok(await page.evaluate(id => scene?.lod?.viewId > id, after), [
    await page.textContent('#lod-status'), await page.textContent('#lod-index-status'),
  ].join(' / '));
}

async function readView(page, source) {
  const snapshot = await page.evaluate(() => {
    const bytes = new Uint8Array(scene.data.buffer, scene.data.byteOffset, scene.data.byteLength);
    const ids = Array.from(scene.info.indexes);
    const i = Math.floor(ids.length / 2);
    let raw = '';
    for (let at = 0; at < bytes.length; at += 16384) raw += String.fromCharCode(...bytes.subarray(at, at + 16384));
    const fields = scene.info.fields.map(field => ({ ...field, values: [
      readValue(scene.data, scene.info.stride, i, field),
      readValue(scene.data, scene.info.stride, i, field, field.count - 1),
    ] }));
    return { ids, raw: btoa(raw), fields, ready: scene.lod, point: ids[i] + 1,
      width: canvas.clientWidth, height: canvas.clientHeight,
      trace: globalThis.indexProbe.runs.at(-1) };
  });
  const { ids, fields, point, ready } = snapshot;
  const bytes = Buffer.from(snapshot.raw, 'base64');
  assert.ok(ids.length > 0 && ids.length <= 65000);
  assert.equal(bytes.length, ids.length * source.stride);
  assert.deepEqual([ready.camera.yaw, ready.camera.pitch, ready.camera.zoom], [pose.yaw, pose.pitch, pose.zoom]);
  assert.deepEqual([snapshot.width, snapshot.height], [800, 520]);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    assert.ok(Number.isInteger(id) && id >= 0 && id < source.points && (i === 0 || id > ids[i - 1]));
    const offset = source.dataOffset + id * source.stride;
    assert.ok(bytes.subarray(i * source.stride, (i + 1) * source.stride)
      .equals(source.bytes.subarray(offset, offset + source.stride)), 'Original bytes differ at point ' + (id + 1));
  }
  const offset = source.dataOffset + (point - 1) * source.stride;
  const methods = { I8: 'readInt8', U8: 'readUInt8', I16: 'readInt16LE', U16: 'readUInt16LE',
    I32: 'readInt32LE', U32: 'readUInt32LE', F32: 'readFloatLE', F64: 'readDoubleLE' };
  for (const field of fields) {
    const first = offset + field.offset;
    const last = first + (field.count - 1) * field.size;
    const method = methods[field.type];
    assert.deepEqual(field.values, [source.bytes[method](first), source.bytes[method](last)], field.name);
  }
  const idsBytes = Buffer.alloc(ids.length * 4);
  for (let i = 0; i < ids.length; i++) idsBytes.writeUInt32LE(ids[i], i * 4);
  return { ids, ready, trace: snapshot.trace, recordSha256: sha256(bytes), pointIdSha256: sha256(idsBytes),
    knownPoint: { point, bytesHex: source.bytes.subarray(offset, offset + source.stride).toString('hex'),
      fields: Object.fromEntries(fields.map(field => [field.name,
        field.values.map(value => Object.is(value, -0) ? '-0' : value)])) } };
}

function assertMatchingView(actual, expected) {
  assert.deepEqual(actual.ids, expected.ids);
  assert.equal(actual.recordSha256, expected.recordSha256);
  assert.deepEqual(actual.knownPoint, expected.knownPoint);
}

function assertBuild(view, source, measuredReads = false) {
  const { ready, trace } = view;
  assert.ok(!ready.persisted && !ready.reused);
  assert.ok(trace.kinds.includes('bounds') && trace.kinds.includes('index'));
  assert.ok(ready.readBytes >= source.bytes.length);
  if (measuredReads) assert.equal(trace.blobBytesAtReady, ready.readBytes);
}

function assertReuse(view, source, cache, full, measuredReads = false) {
  const { ready, trace } = view;
  assert.equal(ready.persisted, true);
  assert.equal(ready.reused, true);
  assert.ok(!trace.kinds.some(kind => kind === 'bounds' || kind === 'index'), 'Import unexpectedly ran a build pass');
  assert.equal(ready.indexReadBytes, fs.statSync(cache).size);
  if (full) assert.ok(ready.readBytes >= source.bytes.length && ready.readBytes <= source.bytes.length + 65536);
  else assert.ok(ready.readBytes > 0 && ready.readBytes <= 4 * 65536);
  if (measuredReads) assert.equal(trace.blobBytesAtReady, ready.readBytes + ready.indexReadBytes);
}

async function expectRejected(page, cache, reason, full = false) {
  await importIndex(page, cache, full);
  const status = page.locator('#lod-index-status').filter({ hasText: '索引导入失败' });
  await status.waitFor({ state: 'visible' });
  const text = await status.textContent();
  assert.match(text, reason);
  assert.ok(!await page.locator('#lod-enable').isChecked());
  const state = await page.evaluate(() => ({ active: Boolean(scene.lod), run: indexProbe.runs.at(-1) }));
  assert.ok(!state.active);
  assert.ok(!state.run?.kinds.some(kind => ['ready', 'bounds', 'index'].includes(kind)));
  return text;
}

async function checkLocate(page, source, sampled) {
  const known = new Set(sampled.ids);
  let id = Math.floor(source.points * 0.43);
  while (known.has(id) || !Number.isFinite(source.bytes.readDoubleLE(source.dataOffset + id * source.stride + 9))) id++;
  const offset = source.dataOffset + id * source.stride;
  await page.locator('#point-number').fill(String(id + 1));
  await page.locator('#point-focus').click();
  await page.waitForFunction(index => detailBack?.index === index && lod.currentView(), id);
  const selected = await page.evaluate(() => ({ id: detailBack.index, bytes: Array.from(new Uint8Array(
    detailBack.record.buffer, detailBack.record.byteOffset, detailBack.record.byteLength)) }));
  assert.equal(selected.id, id);
  assert.ok(Buffer.from(selected.bytes).equals(source.bytes.subarray(offset, offset + source.stride)));
  return id + 1;
}

function variant(source, folder, label, offset) {
  const dir = path.join(folder, label);
  fs.mkdirSync(dir);
  const file = path.join(dir, path.basename(source.file));
  fs.copyFileSync(source.file, file, fs.constants.COPYFILE_EXCL);
  const fd = fs.openSync(file, 'r+');
  try {
    const one = Buffer.from([source.bytes[offset] ^ 1]);
    assert.equal(fs.writeSync(fd, one, 0, 1, offset), 1);
  } finally {
    fs.closeSync(fd);
  }
  fs.utimesSync(file, source.modified, source.modified);
  assert.equal(fs.statSync(file).mtimeMs, fs.statSync(source.file).mtimeMs);
  return { ...source, file };
}

async function synthetic(browser, folder) {
  const source = makeSynthetic(folder, 802013);
  assert.ok(source.bytes.length > 64 * MiB);
  const cache = path.join(folder, 'mixed-shuffled.mpcidx');
  let refined;
  const baseline = await freshPage(browser, source, true, async page => {
    await page.locator('#lod-enable').check();
    await waitView(page);
    const view = await readView(page, source);
    assertBuild(view, source, true);
    await saveIndex(page, cache);
    await page.locator('#lod-refine').check();
    await waitView(page, view.ready.viewId);
    refined = await readView(page, source);
    assert.ok(refined.ready.extraReadBytes > 0);
    return view;
  });

  const quick = await freshPage(browser, source, true, async page => {
    await importIndex(page, cache);
    await waitView(page);
    assert.match(await page.textContent('#lod-index-status'), /已导入索引.*快速核验/);
    const restored = await readView(page, source);
    assertReuse(restored, source, cache, false, true);
    assertMatchingView(restored, baseline);
    await page.locator('#lod-refine').check();
    await waitView(page, restored.ready.viewId);
    const close = await readView(page, source);
    assertMatchingView(close, refined);
    assert.equal(close.ready.extraReadBytes, refined.ready.extraReadBytes);
    return { bytes: restored.ready.readBytes, focused: await checkLocate(page, source, close) };
  });

  const fullReadBytes = await freshPage(browser, source, true, async page => {
    await importIndex(page, cache, true);
    await waitView(page);
    assert.match(await page.textContent('#lod-index-status'), /已导入索引.*完整核验/);
    const restored = await readView(page, source);
    assertReuse(restored, source, cache, true, true);
    assertMatchingView(restored, baseline);
    return restored.ready.readBytes;
  });

  const bytes = fs.readFileSync(cache);
  assert.equal(bytes.toString('ascii', 0, 8), 'MPCDIDX\0');
  const truncated = path.join(folder, 'truncated.mpcidx');
  const corrupt = path.join(folder, 'corrupt.mpcidx');
  const future = path.join(folder, 'future.mpcidx');
  fs.writeFileSync(truncated, bytes.subarray(0, bytes.length - 17));
  const damaged = Buffer.from(bytes);
  damaged[Math.floor(bytes.length / 2)] ^= 1;
  fs.writeFileSync(corrupt, damaged);
  const versioned = Buffer.from(bytes);
  assert.equal(versioned.readInt32LE(8), 1);
  versioned.writeInt32LE(2, 8);
  const payload = versioned.subarray(0, -32);
  assert.ok(bytes.subarray(-32).equals(createHash('sha256').update(bytes.subarray(0, -32)).digest()));
  createHash('sha256').update(payload).digest().copy(versioned, payload.length);
  fs.writeFileSync(future, versioned);

  const rejected = await freshPage(browser, source, false, async page => {
    const mismatches = {};
    mismatches.truncated = await expectRejected(page, truncated, /截断|长度|完整性|校验|损坏/i);
    mismatches.corrupt = await expectRejected(page, corrupt, /完整性|校验|损坏/i);
    mismatches.version = await expectRejected(page, future, /版本|version/i);
    await page.locator('#lod-load-index').click();
    await page.locator('#lod-index-file').setInputFiles(cache);
    await page.locator('#lod-index-cancel').click();
    const before = await page.evaluate(() => indexProbe.runs.length);
    assert.ok(!await page.locator('#lod-enable').isChecked());
    await page.evaluate(() => { indexProbe.holdNext = true; });
    await importIndex(page, cache);
    await page.waitForFunction(count => indexProbe.runs.length > count && indexProbe.runs.at(-1).held, before);
    await page.locator('#lod-enable').uncheck();
    assert.ok(await page.evaluate(() => indexProbe.runs.at(-1).terminated && !scene.lod));
    assert.ok(await page.locator('#lod-enable').isEnabled());
    await page.locator('#lod-enable').check();
    await waitView(page);
    const rebuilt = await readView(page, source);
    assertBuild(rebuilt, source);
    assertMatchingView(rebuilt, baseline);
    return mismatches;
  });

  const sampledEdit = variant(source, folder, 'sampled-change', source.dataOffset + 37);
  rejected.sampledSourceChange = await freshPage(browser, sampledEdit, false,
    page => expectRejected(page, cache, /原件|源文件|指纹|内容|核验|摘要/));
  // This change leaves the path basename, length, mtime and canonical
  // first/middle/last sampling windows unchanged. The quick check is a
  // documented heuristic. Full verification must catch the edited payload.
  const unsampledEdit = variant(source, folder, 'unsampled-change',
    source.dataOffset + Math.floor(source.points / 4) * source.stride + 37);
  await freshPage(browser, unsampledEdit, false, async page => {
    await importIndex(page, cache);
    await waitView(page);
    assert.ok(await page.evaluate(() => scene.lod.persisted && scene.lod.reused));
  });
  rejected.unsampledFullSourceChange = await freshPage(browser, unsampledEdit, false,
    page => expectRejected(page, cache, /原件|源文件|指纹|内容|核验|摘要/, true));
  assert.equal(sha256(fs.readFileSync(source.file)), sha256(source.bytes));
  assert.equal(sha256(fs.readFileSync(cache)), sha256(bytes));
  const cached = await checkContiguousCache(browser, folder);
  return { source: source.file, points: source.points, sourceBytes: source.bytes.length, indexBytes: bytes.length,
    checkedRows: baseline.ids.length, checkedRefinedRows: refined.ids.length, focusedUnsampledPoint: quick.focused,
    buildReadBytes: baseline.ready.readBytes, refinedReadBytes: refined.ready.extraReadBytes,
    quickReadBytes: quick.bytes, fullReadBytes, knownPoint: baseline.knownPoint, rejected,
    cancelledPickerAndImport: true, manualRebuildAfterRejection: true,
    quickAcceptsUnsampledEdit: true, sourceUntouched: true, cached };
}

async function checkContiguousCache(browser, folder) {
  const directory = path.join(folder, 'cached');
  fs.mkdirSync(directory);
  const source = makeSynthetic(directory, 78007);
  const cache = path.join(directory, 'mixed-shuffled.mpcidx');
  const baseline = await freshPage(browser, source, true, async page => {
    await page.locator('#lod-enable').check();
    await waitView(page);
    const view = await readView(page, source);
    assertBuild(view, source, true);
    assert.equal(view.ready.cacheBytes, source.points * source.stride);
    assert.equal(view.ready.extraReadBytes, 0);
    await saveIndex(page, cache);
    return view;
  });
  const touched = new Date(source.modified.getTime() + 60000);
  fs.utimesSync(source.file, touched, touched);
  try {
    return await freshPage(browser, source, true, async page => {
      const quickRejection = await expectRejected(page, cache, /修改时间/);
      await importIndex(page, cache, true);
      await waitView(page);
      const restored = await readView(page, source);
      assertReuse(restored, source, cache, true, true);
      assertMatchingView(restored, baseline);
      assert.equal(restored.ready.cacheBytes, baseline.ready.cacheBytes);
      assert.equal(restored.ready.extraReadBytes, 0);
      return { points: source.points, checkedRows: restored.ids.length, payloadCacheBytes: restored.ready.cacheBytes,
        quickRejection, fullAcceptsMtimeChange: true };
    });
  } finally {
    fs.utimesSync(source.file, source.modified, source.modified);
  }
}

async function heapUsage(browser, page) {
  const workerUrl = await page.evaluate(() => indexProbe.runs.at(-1).workerUrl);
  const main = await page.context().newCDPSession(page);
  const mainHeap = await main.send('Runtime.getHeapUsage');
  await main.detach();
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const targets = targetInfos.filter(t => t.type === 'worker' && workerUrl === t.url);
    if (targets.length !== 1) return { main: mainHeap, worker: null, note: `${targets.length} worker targets` };
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: targets[0].targetId, flatten: false });
    const response = new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), 2000);
      cdp.on('Target.receivedMessageFromTarget', message => {
        if (message.sessionId !== sessionId) return;
        const reply = JSON.parse(message.message);
        if (reply.id !== 1) return;
        clearTimeout(timer);
        resolve(reply.result ?? null);
      });
    });
    await cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: 1, method: 'Runtime.getHeapUsage' }) });
    return { main: mainHeap, worker: await response };
  } catch (error) {
    return { main: mainHeap, worker: null, note: error.message.split('\n')[0] };
  } finally {
    await cdp.detach();
  }
}

// Touch every byte in both files before either arm, using one scratch block.
function warm(file, scratch) {
  const fd = fs.openSync(file, 'r');
  try {
    while (fs.readSync(fd, scratch, 0, scratch.length, null) > 0) { /* read through */ }
  } finally {
    fs.closeSync(fd);
  }
}

async function benchmark(browser, folder) {
  const source = readBinary(autzen);
  const viewerSha256 = sha256(fs.readFileSync(html));
  const cache = path.join(folder, 'Autzen.pcd.mpcidx');
  const scratch = Buffer.alloc(4 * MiB);
  const baseline = await freshPage(browser, source, true, async page => {
    await page.locator('#lod-enable').check();
    await waitView(page);
    const snapshot = await readView(page, source);
    assertBuild(snapshot, source, true);
    await saveIndex(page, cache);
    return snapshot;
  });
  await freshPage(browser, source, true, async page => {
    await importIndex(page, cache);
    await waitView(page);
    const snapshot = await readView(page, source);
    assertReuse(snapshot, source, cache, false, true);
    assertMatchingView(snapshot, baseline);
  });
  const runs = [];
  for (const [pair, order] of [['build', 'reuse'], ['reuse', 'build'], ['build', 'reuse']].entries()) {
    for (const arm of order) {
      warm(source.file, scratch);
      warm(cache, scratch);
      const run = await freshPage(browser, source, false, async page => {
        if (arm === 'build') await page.locator('#lod-enable').check();
        else await importIndex(page, cache);
        await waitView(page);
        const heap = await heapUsage(browser, page);
        const snapshot = await readView(page, source);
        if (arm === 'build') assertBuild(snapshot, source);
        else assertReuse(snapshot, source, cache, false);
        assertMatchingView(snapshot, baseline);
        const { trace, ready } = snapshot;
        assert.deepEqual(trace.kinds.filter(k => k === 'ready'), ['ready']);
        return { pair: pair + 1, arm, workerMs: ready.ms,
          workerMessageToReadyMs: Math.round(trace.readyAt - trace.started),
          workerMessageToFirstViewMs: Math.round(trace.firstViewAt - trace.started),
          sourceReadBytes: ready.readBytes, indexReadBytes: ready.indexReadBytes ?? 0,
          extraReadBytes: ready.extraReadBytes, treeRecordBytes: ready.recordBytes,
          dispersedRecordBytes: ready.dispersedBytes, contiguousCacheBytes: ready.cacheBytes,
          serializedAuxiliaryBytes: ready.auxBytes, viewBytes: ready.viewBytes, heap };
      });
      runs.push(run);
      console.log(JSON.stringify(run));
    }
  }
  assert.equal(sha256(fs.readFileSync(html)), viewerSha256, 'Viewer was modified during measurement');
  return { browser: browser.version(), platform: `${os.platform()} ${os.release()}`, cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length, ramBytes: os.totalmem(), html, viewerSha256,
    source: source.file, sourceSha256: sha256(source.bytes), points: source.points, sourceBytes: source.bytes.length,
    headerBytes: source.dataOffset, stride: source.stride, index: cache, indexBytes: fs.statSync(cache).size,
    indexSha256: sha256(fs.readFileSync(cache)), canvas: [800, 520], pose,
    verifiedRowsPerRun: baseline.ids.length, pointIdSha256: baseline.pointIdSha256,
    recordsSha256: baseline.recordSha256, knownPoint: baseline.knownPoint,
    method: { warmup: 'one build and one reuse, successful Blob reads independently counted, excluded from timings',
      inputs: 'both source and index read immediately before opening each fresh offline context',
      bytes: 'successful Blob reads during LOD task, excluding common ordinary PCD preview and file chooser',
      heap: 'settled CDP V8 isolate sizes without forced GC, excludes native RSS and transient peaks' }, runs };
}

(async () => {
  assert.ok(['synthetic', 'autzen', 'all'].includes(suite), 'Usage: node check_persistent_index.cjs [synthetic|autzen|all]');
  fs.mkdirSync(output, { recursive: true });
  const folder = fs.mkdtempSync(path.join(output, `${suite}-`));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    if (suite !== 'autzen') {
      const result = await synthetic(browser, folder);
      fs.writeFileSync(path.join(folder, 'synthetic.json'), JSON.stringify(result, null, 2) + '\n');
      console.log('Synthetic persistence, provenance, cancellation and rejection checks passed', result);
    }
    if (suite !== 'synthetic') {
      const result = await benchmark(browser, folder);
      fs.writeFileSync(path.join(folder, 'autzen.json'), JSON.stringify(result, null, 2) + '\n');
      console.log('Autzen alternating build and reuse passed', folder);
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
