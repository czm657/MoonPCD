'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const artifact = path.resolve(__dirname, '../../_build/moonpcd-viewer.html');
const limit = 8192;
const stride = 16;
const tile = 65536;

// Independent exhaustive reference for make_report_demo.py (XYZ + intensity).
// Sort one tile and the current best candidates at a time. Visiting the anchor
// tile first gives a useful cutoff, but every record still gets evaluated.
function reference(file, anchor) {
  const start = performance.now();
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(tile * stride);
    const read = (offset, length) => {
      assert.equal(fs.readSync(fd, buffer, 0, length, offset), length);
    };
    read(0, 1024);
    const tag = 'DATA binary\n';
    const offset = buffer.indexOf(tag) + tag.length;
    const count = (fs.fstatSync(fd).size - offset) / stride;
    assert.ok(offset > tag.length && count % tile === 0 && anchor >= 0 && anchor < count);
    read(offset + anchor * stride, stride);
    const x = buffer.readFloatLE(0), y = buffer.readFloatLE(4), z = buffer.readFloatLE(8);
    const best = [];
    for (let j = 0; j < count; j += tile) {
      const first = (Math.floor(anchor / tile) * tile + j) % count;
      read(offset + first * stride, buffer.length);
      const cutoff = best.length < limit ? Infinity : best[limit - 1].d;
      for (let i = 0; i < tile; i++) {
        const pos = i * stride;
        const dx = buffer.readFloatLE(pos) - x;
        const dy = buffer.readFloatLE(pos + 4) - y;
        const dz = buffer.readFloatLE(pos + 8) - z;
        const d = dx * dx + dy * dy + dz * dz;
        if (d <= cutoff) best.push({ d, index: first + i });
      }
      if (best.length > limit) {
        best.sort((a, b) => a.d - b.d || a.index - b.index);
        best.length = limit;
      }
    }
    const indexes = best.map(p => p.index).sort((a, b) => a - b);
    return { indexes, referenceMs: Math.round(performance.now() - start) };
  } finally {
    fs.closeSync(fd);
  }
}

async function openPair(page, before, after, report, index) {
  await page.click('#compare');
  await page.locator('#before-file').setInputFiles(before);
  await page.locator('#after-file').setInputFiles(after);
  await page.locator('#report-file').setInputFiles(report);
  await page.selectOption('#report-detail', String(index));
  await page.click('#start-pair');
}

async function waitForScene(page, point, spatial) {
  await page.waitForFunction(({ point, spatial }) => !document.querySelector('#notice').hidden ||
    (scene?.range?.focus === point - 1 && Boolean(scene.range.spatial) === spatial &&
      document.querySelector('#point-number:enabled')?.value === String(point)), { point, spatial });
  assert.ok(await page.isHidden('#notice'), await page.textContent('#notice'));
}

async function globalView(page, point, count, expected, cached) {
  await page.click('#report-global');
  await waitForScene(page, point, true);
  const result = await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { total: scene.info.points, indexes: Array.from(scene.info.indexes),
      stats: scene.range.spatial, mainJsHeapAfter: performance.memory.usedJSHeapSize };
  });
  assert.equal(result.total, count);
  assert.equal(result.indexes.length, expected.length);
  const firstBad = expected.findIndex((id, i) => id !== result.indexes[i]);
  assert.equal(firstBad, -1, `Source index at ${firstBad}: expected ${expected[firstBad]}, got ${result.indexes[firstBad]}`);
  assert.ok((await page.innerText('#selection')).includes(point.toLocaleString('en-US')));
  assert.equal(result.stats.cached, cached);
  const { observedBytes, headerBytes, scanBytes, gatherBytes } = result.stats;
  assert.equal(observedBytes, headerBytes + scanBytes + gatherBytes);
  assert.equal(result.stats.observedGatherReads, result.stats.gatherReads);
  assert.ok(result.stats.peakBytes <= 8 * 1048576);
  return result;
}

// Optional cold-query profiling, separate from the timing run. Page heap
// snapshots miss the dedicated worker and its ArrayBuffer backing stores.
async function profileQuery(page, runQuery) {
  const cdp = await page.context().browser().newBrowserCDPSession();
  const sample = { intervalMs: 50, samples: 0, maxUsed: 0, maxBacking: 0 };
  let timer;
  try {
    const worker = page.waitForEvent('worker');
    const result = runQuery();
    const profile = async () => {
      const url = (await worker).url();
      const { targetInfos } = await cdp.send('Target.getTargets');
      const target = targetInfos.find(t => t.type === 'worker' && t.url === url);
      assert.ok(target, 'Use a large terrain fixture for SPATIAL_HEAP');
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: false });
      cdp.on('Target.receivedMessageFromTarget', event => {
        if (event.sessionId !== sessionId) return;
        const usage = JSON.parse(event.message).result;
        if (!usage || !Number.isFinite(usage.backingStorageSize)) return;
        sample.samples++;
        sample.maxUsed = Math.max(sample.maxUsed, usage.usedSize);
        sample.maxBacking = Math.max(sample.maxBacking, usage.backingStorageSize);
      });
      let id = 0;
      timer = setInterval(() => {
        const message = JSON.stringify({ id: ++id, method: 'Runtime.getHeapUsage' });
        // The worker exits as soon as it posts the result.
        cdp.send('Target.sendMessageToTarget', { sessionId, message }).catch(() => clearInterval(timer));
      }, sample.intervalMs);
    };
    const [view] = await Promise.all([result, profile()]);
    assert.ok(sample.samples > 0, 'No heap samples. Use a larger file or a Chrome with backingStorageSize.');
    view.stats.workerHeap = sample;
    return view;
  } finally {
    clearInterval(timer);
    await cdp.detach();
  }
}

async function checkTerrain(page, dir) {
  const before = path.resolve(dir, 'before/terrain.pcd');
  const after = path.resolve(dir, 'after/terrain.pcd');
  const count = Math.floor(fs.statSync(after).size / 1024 ** 2) * tile;
  const points = [1, count / 2 + 1, count];
  await openPair(page, before, after, path.resolve(dir, 'diff.jsonl'), 1);
  for (const index of [1, 0, 2]) {
    const point = points[index];
    if (index !== 1) await page.selectOption('#report-jump', String(index));
    await waitForScene(page, point, false);
    await page.check('#report-near');
    const local = new Set(await page.evaluate(() => scene.points.map(p => scene.info.indexes[p.i])));
    const { indexes, referenceMs } = reference(after, point - 1);
    const localHits = indexes.filter(id => local.has(id)).length;
    assert.equal(local.size, limit);
    if (index === 1) {
      assert.ok(localHits < limit, 'Fixture must contain nearer points outside the point-order window');
      if (process.env.SPATIAL_LOCAL_SCREENSHOT) await page.screenshot({ path: process.env.SPATIAL_LOCAL_SCREENSHOT });
      // Cancel synchronously, before the worker can finish even on a tiny file.
      await page.evaluate(() => {
        const button = document.querySelector('#report-global');
        button.click();
        if (button.textContent !== '取消查询') throw Error('Expected a cancellable query');
        button.click();
      });
      await waitForScene(page, point, false);
      await page.locator('#file').setInputFiles({ name: 'broken.pcd', mimeType: 'application/octet-stream',
        buffer: Buffer.from('not a point cloud') });
      await page.locator('#notice').filter({ hasText: 'broken.pcd' }).waitFor();
    }
    const runQuery = () => globalView(page, point, count, indexes, index !== 1);
    const { stats, mainJsHeapAfter } = index === 1 && process.env.SPATIAL_HEAP
      ? await profileQuery(page, runQuery) : await runQuery();
    assert.equal(await page.textContent('#source'), 'terrain.pcd');
    assert.equal(await page.getAttribute('#source', 'title'), 'terrain.pcd');
    const base = (index + 1) * 10;
    assert.deepEqual(await page.locator('#changes tbody td').allTextContents(),
      ['intensity', String(base + 0.25), String(base + 1.5)]);
    console.log(JSON.stringify({ count, point, localHits, globalHits: indexes.length, referenceMs, mainJsHeapAfter, ...stats }));
    if (index === 1 && process.env.SPATIAL_SCREENSHOT) await page.screenshot({ path: process.env.SPATIAL_SCREENSHOT });
    await page.click('#report-global');
    await waitForScene(page, point, false);
    if (index === 1) {
      const repeat = await globalView(page, point, count, indexes, true);
      console.log(JSON.stringify({ count, point, localHits, globalHits: indexes.length,
        mainJsHeapAfter: repeat.mainJsHeapAfter, repeat: true, ...repeat.stats }));
      await page.click('#report-global');
      await waitForScene(page, point, false);
    }
  }
}

// Same names and sizes, different coordinates. Only the latter File object's
// geometry may drive the search. A NaN after-coordinate has no spatial rank,
// even though its before-coordinate is drawable in the ordinary diff view.
async function checkTies(page) {
  const n = 2 * tile + 9000;
  const header = Buffer.from('VERSION 0.7\nFIELDS x y z intensity\nSIZE 4 4 4 4\nTYPE F F F F\n' +
    `COUNT 1 1 1 1\nWIDTH ${n}\nHEIGHT 1\nPOINTS ${n}\nDATA binary\n`);
  const fixture = (before, nan, invalid = -1) => {
    const bytes = Buffer.alloc(n * stride);
    for (let i = 0; i < n; i++) {
      bytes.writeFloatLE(before ? i : i === nan ? NaN : i >= tile && i < 2 * tile ? 500 : 0, i * stride);
      bytes.writeFloatLE(i, i * stride + 12);
    }
    if (invalid >= 0) bytes.writeFloatLE(Infinity, invalid * stride);
    return { name: 'ties.pcd', mimeType: 'application/octet-stream', buffer: Buffer.concat([header, bytes]) };
  };
  const row = { type: 'file', path: 'ties.pcd', status: 'different', points_compared: true,
    details: [{ kind: 'component', point: n, field: 'x', component: 0, expected: String(n - 1), actual: '0' }] };
  const report = { name: 'ties.jsonl', mimeType: 'application/x-ndjson', buffer: Buffer.from(JSON.stringify(row)) };
  for (const nan of [0, 5]) {
    await openPair(page, fixture(true), fixture(false, nan), report, 0);
    await waitForScene(page, n, false);
    // Reserve the focus, then break all distance ties by original source index.
    const expected = Array.from({ length: limit }, (_, i) => i).filter(i => i !== nan).concat(n - 1);
    await globalView(page, n, n, expected, false);
    assert.deepEqual(await page.locator('#changes tbody td').allTextContents(), ['x', String(n - 1), '0']);
    assert.ok(await page.evaluate(() => scene.info.indexes.every((id, i) => scene.data.getFloat32(i * 16 + 12, true) === id)));
    await page.click('#report-global');
    await waitForScene(page, n, false);
    const repeat = await globalView(page, n, n, expected, true);
    assert.equal(repeat.stats.visited, 2, 'Only the distant middle block can be pruned on ties');
  }
  // A broken float outside the local window must not replace the old scene.
  await openPair(page, fixture(true), fixture(false, 5, 0), report, 0);
  await waitForScene(page, n, false);
  await page.click('#report-global');
  await page.locator('#notice').filter({ hasText: 'point 1 x[0]: infinity' }).waitFor();
  assert.equal(await page.evaluate(() => Boolean(scene.range.spatial)), false);
  assert.equal(await page.inputValue('#point-number:enabled'), String(n));
  assert.match(await page.textContent('#global-hint'), /首次/);
  // Point 1 is NaN in the after-file, so source point 2 becomes packed row 1.
  await openPair(page, fixture(true, null, 1), fixture(false, 0), report, 0);
  await waitForScene(page, n, false);
  await page.click('#report-global');
  await page.locator('#notice').filter({ hasText: '变更前 · point 2 x[0]: infinity' }).waitFor({ timeout: 10000 });
  assert.equal(await page.evaluate(() => Boolean(scene.range.spatial)), false);
}

// 32 near records followed by a gap of 65 * 129 = 8,385 bytes, repeated
// 256 times. The nearest set is known independently of the read order.
async function checkScattered(page) {
  const width = 129, n = 97 * 256, focus = 97 * 128 + 5;
  const expected = Array.from({ length: limit }, (_, i) => Math.floor(i / 32) * 97 + i % 32);
  const fixture = before => {
    const layout = before
      ? 'FIELDS feature stamp z y x tag\nSIZE 4 8 4 4 4 1\nTYPE U F F F F U\nCOUNT 27 1 1 1 1 1'
      : 'FIELDS tag x y z stamp feature\nSIZE 1 4 4 4 8 4\nTYPE U F F F F U\nCOUNT 1 1 1 1 1 27';
    const header = Buffer.from(`VERSION 0.7\n${layout}\nWIDTH ${n}\nHEIGHT 1\nPOINTS ${n}\nDATA binary\n`);
    const body = Buffer.alloc(n * width);
    for (let id = 0; id < n; id++) {
      const base = id * width;
      body[base + (before ? 128 : 0)] = id === focus && !before ? 7 : 3;
      body.writeFloatLE(id % 97 < 32 ? (37 * id) % limit : 20000 + id, base + (before ? 124 : 1));
      body.writeFloatLE(id % 31, base + (before ? 120 : 5));
      body.writeFloatLE(id % 13, base + (before ? 116 : 9));
      body.writeDoubleLE(1700000000.125 + id / 65536, base + (before ? 108 : 13));
      body.writeUInt32LE(0xffffffff - id, base + (before ? 104 : 125));
    }
    return { name: 'scattered.pcd', mimeType: 'application/octet-stream', buffer: Buffer.concat([header, body]) };
  };
  const row = { type: 'file', path: 'scattered.pcd', status: 'different', points_compared: true,
    details: [{ kind: 'component', point: focus + 1, field: 'tag', component: 0, expected: '3', actual: '7' }] };
  const report = { name: 'scattered.jsonl', mimeType: 'application/x-ndjson', buffer: Buffer.from(JSON.stringify(row)) };
  await openPair(page, fixture(true), fixture(false), report, 0);
  await waitForScene(page, focus + 1, false);
  // Cancel while reads are outstanding, then inject a short read. Neither
  // attempt may replace the local scene or publish a partial block index.
  await page.evaluate(() => { window.gatherMode = 'stall'; });
  await page.click('#report-global');
  await page.locator('#global-hint').filter({ hasText: '近邻记录' }).waitFor({ timeout: 10000 });
  await page.click('#report-global');
  await waitForScene(page, focus + 1, false);
  await page.evaluate(() => { window.gatherMode = 'short'; });
  await page.click('#report-global');
  await page.locator('#notice').filter({ hasText: '不完整' }).waitFor({ timeout: 10000 });
  assert.equal(await page.inputValue('#point-number:enabled'), String(focus + 1));
  assert.equal(await page.evaluate(() => Boolean(scene.range.spatial)), false);
  await page.evaluate(() => { window.gatherMode = 'reorder'; });
  const { stats } = await globalView(page, focus + 1, n, expected, false);
  await page.evaluate(() => { delete window.gatherMode; });
  assert.equal(stats.visited, 4);
  assert.equal(stats.scanBytes, n * width);
  assert.equal(stats.gatherBytes, limit * width, 'Read only the before-rows');
  assert.equal(stats.gatherReads, 256);
  assert.ok(stats.peakReads > 1, 'Scattered records must not be read serially');
  assert.deepEqual(await page.locator('#changes tbody td').allTextContents(), ['tag', '3', '7']);
  assert.ok(await page.evaluate(() => scene.info.indexes.every((id, i) => {
    const base = i * scene.info.stride;
    const stamp = 1700000000.125 + id / 65536;
    return scene.beforeData.getFloat64(base + 108, true) === stamp &&
      scene.data.getFloat64(base + 13, true) === stamp &&
      scene.beforeData.getUint32(base + 104, true) === 0xffffffff - id &&
      scene.data.getUint32(base + 125, true) === 0xffffffff - id;
  })));
  console.log(JSON.stringify({ case: 'scattered', ...stats }));
  // Opening another cloud during a cached gather must discard its worker.
  await page.click('#report-global');
  await waitForScene(page, focus + 1, false);
  await page.evaluate(() => { window.gatherMode = 'stall'; });
  await page.click('#report-global');
  await page.locator('#global-hint').filter({ hasText: '近邻记录' }).waitFor({ timeout: 10000 });
  await page.click('#demo');
  await page.waitForFunction(() => !activeWorker && !scene.range && scene.info.points === 4972);
  await page.evaluate(() => { delete window.gatherMode; });
  assert.equal(await page.textContent('#source'), '合成道路');
  assert.ok(await page.isHidden('#report-global'));
}

async function run() {
  assert.ok(process.env.VIEWER_REPORT_DIR, 'Set VIEWER_REPORT_DIR to a make_report_demo.py directory with diff.jsonl');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-precise-memory-info'] });
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(120000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:/.test(request.url())) errors.push(request.url()); });
    // Record actual Blob reads inside the worker independently of its counters.
    await page.addInitScript(() => {
      function audit(mode) {
        const readBlob = Blob.prototype.arrayBuffer, send = self.postMessage.bind(self);
        const counts = { observedBytes: 0, observedGatherReads: 0, peakReads: 0, peakBytes: 0 };
        let pending = 0, pendingBytes = 0, gathering = false, release;
        const second = new Promise(resolve => { release = resolve; });
        Blob.prototype.arrayBuffer = async function () {
          if (this.size > 1048576) throw Error('Worker exceeded the 1 MiB slice limit');
          counts.observedBytes += this.size;
          if (!gathering) return readBlob.call(this);
          const index = ++counts.observedGatherReads;
          counts.peakReads = Math.max(counts.peakReads, ++pending);
          pendingBytes += this.size;
          counts.peakBytes = Math.max(counts.peakBytes, pendingBytes);
          if (pending > 8) throw Error('Worker exceeded the 8-read gather limit');
          try {
            if (mode === 'stall') return await new Promise(() => {});
            const bytes = await readBlob.call(this);
            if (mode === 'short' && index === 2) return bytes.slice(0, -1);
            // Force the second result to reach the decoder before the first.
            if (mode === 'reorder' && index === 2) setTimeout(release, 0);
            if (mode === 'reorder' && index === 1) await Promise.race([
              second, new Promise((_, reject) => setTimeout(() => reject(Error('No parallel read')), 3000)),
            ]);
            return bytes;
          } finally {
            pending--;
            pendingBytes -= this.size;
          }
        };
        self.postMessage = (message, ...rest) => {
          if (message.progress?.gathering) gathering = true;
          if (message.stats) Object.assign(message.stats, counts);
          send(message, ...rest);
        };
      }
      const create = URL.createObjectURL;
      URL.createObjectURL = blob => create.call(URL, blob.type === 'text/javascript'
        ? new Blob([`(${audit})(${JSON.stringify(window.gatherMode)});\n`, blob], { type: blob.type }) : blob);
    });
    await page.goto(pathToFileURL(artifact).href);
    await page.locator('#summary').filter({ hasText: '显示 4,972' }).waitFor();
    await checkTerrain(page, process.env.VIEWER_REPORT_DIR);
    await checkScattered(page);
    await checkTies(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  run().catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { profileQuery };
