'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const artifact = path.resolve(__dirname, '../../_build/moonpcd-viewer.html');
const MiB = 1024 * 1024;
const readLimit = 9 * MiB;
const stride = 16;
const pointsPerTile = MiB / stride;
const number = new Intl.NumberFormat('en-US');

function installReadAudit(limit) {
  const ranges = new WeakMap();
  const reads = [];
  let total = 0;
  let heldRead;
  let workerMessages = 0;
  const workers = new WeakSet();
  window.decoderCount = 0;
  window.takeLargePreviewReads = () => {
    total = 0;
    return reads.splice(0);
  };
  window.holdLargePreviewRead = name => {
    let resume;
    const gate = new Promise(resolve => { resume = resolve; });
    heldRead = { name, gate, resume };
  };
  window.largePreviewReadHeld = () => Boolean(heldRead?.result);
  window.releaseLargePreviewRead = async () => {
    const { resume, result } = heldRead;
    heldRead = null;
    const before = workerMessages;
    resume();
    // The viewer was already awaiting this same result. Its continuation runs
    // before the test checks whether the obsolete request reached a worker.
    await result;
    return workerMessages - before;
  };

  const postMessage = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (...args) {
    workerMessages++;
    if (!workers.has(this) && (args[0]?.prefix || Array.isArray(args[0]))) {
      workers.add(this);
      window.decoderCount++;
    }
    return postMessage.apply(this, args);
  };

  function rangeOf(blob) {
    return ranges.get(blob) || (blob instanceof File && blob.name.startsWith('large-')
      ? { name: blob.name, start: 0, end: blob.size } : null);
  }

  const slice = Blob.prototype.slice;
  Blob.prototype.slice = function (start = 0, ...args) {
    const part = slice.call(this, start, ...args);
    const range = rangeOf(this);
    if (range) {
      // Mirror Blob's clipping of start, including slices made from prior slices.
      const offset = start < 0 ? Math.max(this.size + start, 0) : Math.min(start, this.size);
      const absolute = range.start + offset;
      ranges.set(part, { name: range.name, start: absolute, end: absolute + part.size });
    }
    return part;
  };

  function record(blob) {
    const range = rangeOf(blob);
    if (!range) return;
    reads.push(range);
    total += range.end - range.start;
    // Record a regression before it can materialize the synthetic GiB in memory.
    if (total >= limit) throw new Error(`Test read budget exceeded: ${total} bytes`);
    return range;
  }

  for (const method of ['arrayBuffer', 'bytes', 'text', 'stream']) {
    const read = Blob.prototype[method];
    if (!read) continue;
    Blob.prototype[method] = function (...args) {
      const range = record(this);
      if (method === 'arrayBuffer' && range?.start === 0 && heldRead?.name === range.name && !heldRead.result) {
        heldRead.result = heldRead.gate.then(() => read.apply(this, args));
        return heldRead.result;
      }
      return read.apply(this, args);
    };
  }
  for (const method of ['readAsArrayBuffer', 'readAsBinaryString', 'readAsText', 'readAsDataURL']) {
    const read = FileReader.prototype[method];
    FileReader.prototype[method] = function (blob, ...args) {
      const range = record(blob);
      if (range?.name === 'large-abort.pcd') {
        // Switch just after the first batch starts, before any load event.
        if (!window.readBatch) {
          window.readBatch = { started: 0, aborted: 0 };
          queueMicrotask(() => document.querySelector('#demo').click());
        }
        window.readBatch.started++;
        this.addEventListener('abort', () => window.readBatch.aborted++);
      }
      return read.call(this, blob, ...args);
    };
  }
}

async function chooseLarge(page, options) {
  const points = options.tiles * pointsPerTile;
  const fixture = await page.evaluate(({ name, tiles, points, stride, pointsPerTile, markers = [], sizeDelta = 0, invalidType }) => {
    const header = new TextEncoder().encode('VERSION 0.7\r\nFIELDS x y z ring\r\n' +
      `SIZE 4 4 4 4\r\nTYPE F F F ${invalidType ? 'Q' : 'U'}\r\nCOUNT 1 1 1 1\r\n` +
      `WIDTH ${points}\r\nHEIGHT 1\r\nPOINTS ${points}\r\nDATA binary\r\n`);
    const write = (view, pos, [x, y, z, ring]) => {
      view.setFloat32(pos, x, true);
      view.setFloat32(pos + 4, y, true);
      view.setFloat32(pos + 8, z, true);
      view.setUint32(pos + 12, ring, true);
    };
    const grid = new DataView(new ArrayBuffer(pointsPerTile * stride));
    for (let i = 0; i < pointsPerTile; i++) {
      write(grid, i * stride, [i % 256, Math.floor(i / 256), (i % 32) / 8, i % 32]);
    }
    // Every repeated tile references the same Blob. Only sentinel records add bytes.
    const chunks = Array(tiles).fill(new Blob([grid]));
    for (const { index, values, infinite } of markers) {
      const block = Math.floor(index / pointsPerTile);
      const offset = (index % pointsPerTile) * stride;
      const record = new DataView(new ArrayBuffer(stride));
      write(record, 0, infinite ? [7, 11, Infinity, 123] : values);
      const tile = chunks[block];
      chunks[block] = new Blob([tile.slice(0, offset), record, tile.slice(offset + stride)]);
    }
    if (sizeDelta < 0) chunks.push(chunks.pop().slice(0, sizeDelta));
    if (sizeDelta > 0) chunks.push(new Uint8Array(sizeDelta));
    const file = new File([header, ...chunks], name, { type: 'application/octet-stream' });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const input = document.querySelector('#file');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { headerBytes: header.length, bytes: file.size };
  }, { ...options, points, stride, pointsPerTile });
  assert.equal(fixture.bytes, fixture.headerBytes + points * stride + (options.sizeDelta ?? 0));
  return { ...fixture, name: options.name, points };
}

async function readsWithinBudget(page, operation, required = true) {
  const reads = await page.evaluate(() => window.takeLargePreviewReads());
  const bytes = reads.reduce((total, { start, end }) => total + end - start, 0);
  assert.ok(bytes < readLimit, `${operation} requested ${bytes} bytes, expected less than ${readLimit}`);
  if (required) assert.ok(bytes > 0, `${operation} did not read any file bytes`);
  return reads;
}

function readsPoint(reads, fixture, index) {
  const start = fixture.headerBytes + index * stride;
  return reads.some(range => range.start <= start && range.end >= start + stride);
}

async function waitForOverview(page, fixture) {
  await page.waitForFunction(name => {
    return document.querySelector('#source').textContent === name || !document.querySelector('#notice').hidden;
  }, fixture.name);
  const notice = page.locator('#notice');
  assert.ok(await notice.isHidden(), `${fixture.name}: ${await notice.textContent()}`);
  await page.locator('#range-controls').waitFor();
  const summary = await page.locator('#summary').textContent();
  assert.ok(summary.includes(`${number.format(fixture.points)} 点`), summary);
  assert.match(summary, /binary/i);
  assert.match(summary, /局部|分块|抽样|采样/);
  const rangeStatus = await page.locator('#range-status').textContent();
  assert.match(rangeStatus, /读取/);
  assert.match(rangeStatus, /仅校验/);
  const overview = await page.evaluate(() => ({ total: scene.info.points, indexes: Array.from(scene.info.indexes) }));
  assert.equal(overview.total, fixture.points);
  assert.ok(overview.indexes.length > 0 && overview.indexes.length <= 30_000);
  assert.ok(overview.indexes.every((p, i) => Number.isInteger(p) && p >= 0 && p < fixture.points &&
    (i === 0 || overview.indexes[i - 1] < p)), 'Overview indexes must be increasing and refer to the original file');
  return overview.indexes;
}

async function requestPoint(page, oneBased) {
  await page.locator('#point-number').fill(String(oneBased));
  await page.locator('#locate-point').click();
}

async function locate(page, fixture, marker, overviewReads) {
  const point = marker.index + 1;
  await requestPoint(page, point);
  await page.locator('#selection').filter({ hasText: `第 ${number.format(point)} 点` }).waitFor();
  assert.ok(await page.locator('#notice').isHidden());
  assert.deepEqual(await page.locator('#values dd').allTextContents(), marker.values.map(String));
  assert.equal(await page.evaluate(index => Array.from(scene.info.indexes).includes(index), marker.index), true);
  const reads = await readsWithinBudget(page, `Locate point ${point}`, !readsPoint(overviewReads, fixture, marker.index));
  assert.ok(readsPoint([...overviewReads, ...reads], fixture, marker.index), `Record ${point} was outside the read ranges`);
}

async function rejectPoint(page, point) {
  const selection = await page.locator('#selection').textContent();
  await requestPoint(page, point);
  const notice = page.locator('#notice');
  await notice.waitFor();
  assert.match(await notice.textContent(), /点号|范围|range/i);
  assert.deepEqual(await readsWithinBudget(page, `Reject point ${point}`, false), []);
  assert.equal(await page.locator('#selection').textContent(), selection);
}

async function rejectFile(page, options, expectedReason, previousSource) {
  await chooseLarge(page, options);
  const notice = page.locator('#notice').filter({ hasText: options.name });
  await notice.waitFor();
  assert.match(await notice.textContent(), expectedReason);
  await readsWithinBudget(page, `Reject ${options.name}`);
  assert.equal(await page.locator('#source').textContent(), previousSource);
  assert.ok(await page.locator('#range-controls').isVisible());
  await assertRangeDisabled(page, false);
}

async function assertRangeDisabled(page, disabled) {
  for (const id of ['#point-number', '#locate-point', '#show-overview']) {
    assert.equal(await page.locator(id).isDisabled(), disabled, `${id} disabled state`);
  }
}

async function checkRequestSwitching(page, previous, previousReads) {
  await locate(page, previous, { index: 0, values: [0, 0, 0, 0] }, previousReads);
  assert.ok(await page.locator('#show-overview').isVisible());

  const pendingName = 'large-pending.pcd';
  await page.evaluate(name => window.holdLargePreviewRead(name), pendingName);
  await chooseLarge(page, { name: pendingName, tiles: 70 });
  assert.equal(await page.evaluate(() => window.largePreviewReadHeld()), true);
  await assertRangeDisabled(page, true);
  await readsWithinBudget(page, 'Start the superseded file');

  const marker = { index: 0, values: [13.5, -19.25, 2, 16909060] };
  const winner = await chooseLarge(page, { name: 'large-latest.pcd', tiles: 65, markers: [marker] });
  await waitForOverview(page, winner);
  await assertRangeDisabled(page, false);
  const reads = await readsWithinBudget(page, 'Open the replacement file');

  const staleWorkerMessages = await page.evaluate(() => window.releaseLargePreviewRead());
  assert.equal(staleWorkerMessages, 0, 'A superseded file header reached the decoder');
  assert.equal(await page.locator('#source').textContent(), winner.name);
  assert.equal(await page.evaluate(() => scene.info.points), winner.points);
  assert.ok(await page.locator('#notice').isHidden());
  await locate(page, winner, marker, reads);

  await chooseLarge(page, { name: 'large-abort.pcd', tiles: 70 });
  await page.locator('#summary').filter({ hasText: '显示 4,972' }).waitFor();
  const batch = await page.evaluate(() => window.readBatch);
  assert.ok(batch.started > 0 && batch.started <= 8);
  assert.equal(batch.aborted, batch.started);
  assert.ok(await page.locator('#range-controls').isHidden());
  assert.ok(await page.locator('#notice').isHidden());
  await readsWithinBudget(page, 'Cancel active range reads');
}

async function checkGiB(page) {
  const total = 1024 * pointsPerTile;
  const first = { index: 0, values: [-13.25, 10.5, -4.125, 4294967295] };
  const last = { index: total - 1, values: [62.125, -55.75, 0.5, 305419896] };
  // Several nearby sentinels let the test locate a genuine overview gap without
  // coupling this check to a particular overview sampling layout.
  const middles = Array.from({ length: 10 }, (_, i) => ({
    index: total / 2 + pointsPerTile * (i - 5) + 57,
    values: [i + 0.625, -18.25, -90.5, 2309737967 + i],
  }));
  const cloud = await chooseLarge(page, { name: 'large-gib.pcd', tiles: 1024, markers: [first, ...middles, last] });
  const overview = await waitForOverview(page, cloud);
  const reads = await readsWithinBudget(page, 'Open 1 GiB point data');
  const middle = middles.find(point => !readsPoint(reads, cloud, point.index));
  assert.ok(middle, 'Expected a point near the middle that the overview did not read');

  await locate(page, cloud, first, reads);
  await rejectPoint(page, 0);
  await locate(page, cloud, middle, reads);
  await locate(page, cloud, last, reads);
  await rejectPoint(page, cloud.points + 1);
  assert.equal(await page.evaluate(() => window.decoderCount), 1,
    'The demo, overview and rapid point jumps should share one decoder');
  const camera = await page.evaluate(() => ({ ...view }));
  const dense = page.locator('#range-dense');
  await dense.check();
  await page.waitForFunction(() => scene.info.count === 240000 && scene.range.dense);
  assert.equal(await page.evaluate(() => idleDecoder === null), true, 'Release dense decoder');
  const detailReads = await readsWithinBudget(page, 'Dense original records');
  assert.ok(readsPoint(detailReads, cloud, last.index));
  assert.equal(await page.locator('#size').inputValue(), '3.8');
  assert.deepEqual(await page.locator('#values dd').allTextContents(), last.values.map(String));
  assert.deepEqual(await page.evaluate(() => ({ ...view })), camera);
  await page.locator('#show-overview').click();
  await page.waitForFunction(() => scene.range.focus === -1 && scene.info.count === 240000);
  await readsWithinBudget(page, 'Dense overview');
  await dense.uncheck();
  await page.waitForFunction(() => !scene.range.dense && scene.info.count === 30000);
  assert.equal(await page.locator('#size').inputValue(), '2.4');
  await page.waitForFunction(expected => {
    const indexes = scene.info.indexes;
    return indexes.length === expected.length && indexes.every((point, i) => point === expected[i]);
  }, overview);
  await readsWithinBudget(page, 'Return to overview', false);
  assert.ok(await page.locator('#notice').isHidden());
}

async function checkValidation(page) {
  const tiles = 96;
  const medium = await chooseLarge(page, { name: 'large-96mib.pcd', tiles });
  assert.ok(medium.bytes > 64 * MiB && medium.bytes <= 128 * MiB);
  await waitForOverview(page, medium);
  const reads = await readsWithinBudget(page, 'Open 96 MiB point data');
  await rejectFile(page, { name: 'large-short.pcd', tiles, sizeDelta: -1 },
    /TruncatedPayload|截断|偏短|不足/i, medium.name);
  assert.equal(await page.evaluate(() => idleDecoder === null), true, 'Discard failed decoder');
  await rejectFile(page, { name: 'large-extra.pcd', tiles, sizeDelta: 1 },
    /TrailingData|多余|尾随|偏长/i, medium.name);
  await rejectFile(page, { name: 'large-type.pcd', tiles, invalidType: true }, /TYPE|字段类型/i, medium.name);
  await checkRequestSwitching(page, medium, reads);

  const unread = Array.from({ length: tiles }, (_, i) => i * pointsPerTile + 17)
    .find(index => !readsPoint(reads, medium, index));
  assert.notEqual(unread, undefined, 'Expected an unread record for the local value validation check');
  const damaged = await chooseLarge(page, { name: 'large-infinity.pcd', tiles, markers: [{ index: unread, infinite: true }] });
  await waitForOverview(page, damaged);
  await readsWithinBudget(page, 'Open a file with infinity outside the overview');
  await requestPoint(page, unread + 1);
  const notice = page.locator('#notice').filter({ hasText: /infinity|无穷/i });
  await notice.waitFor();
  const localReads = await readsWithinBudget(page, 'Reject infinity inside the read window');
  assert.ok(readsPoint(localReads, damaged, unread));
  assert.equal(await page.locator('#source').textContent(), damaged.name);
  assert.ok(await page.locator('#range-controls').isVisible());
}

async function checkReadOrdering(page) {
  // Keep one request pending until the ninth starts. Waiting on the entire
  // first batch would stall here. No timing assumptions about disk speed.
  await page.evaluate(() => {
    const original = readBlock;
    const stats = window.pipeline = { started: 0, active: 0, peak: 0 };
    let release;
    const ninth = new Promise(resolve => { release = resolve; });
    readBlock = async blob => {
      const n = ++stats.started;
      stats.peak = Math.max(stats.peak, ++stats.active);
      if (n === 9) release();
      const bytes = await original(blob);
      if (n === 1) await ninth;
      stats.active--;
      return bytes;
    };
    window.restoreReads = () => { readBlock = original; };
  });
  const fixture = await chooseLarge(page, { name: 'large-order.pcd', tiles: 72 });
  await waitForOverview(page, fixture);
  await readsWithinBudget(page, 'Out-of-order preview');
  const result = await page.evaluate(() => {
    window.restoreReads();
    for (let i = 0; i < scene.info.count; i++) {
      const offset = i * scene.info.stride, j = scene.info.indexes[i] % 65536;
      if (scene.data.getFloat32(offset, true) !== j % 256 ||
          scene.data.getFloat32(offset + 4, true) !== Math.floor(j / 256) ||
          scene.data.getFloat32(offset + 8, true) !== (j % 32) / 8 ||
          scene.data.getUint32(offset + 12, true) !== j % 32) throw Error('Mismatched row ' + i);
    }
    return { ...window.pipeline, count: scene.info.count };
  });
  assert.equal(result.active, 0);
  assert.ok(result.peak <= 8 && result.started >= 9);
  assert.equal(result.count, 30000);
  console.log('Out-of-order overview: all 30,000 rows and original IDs correct, peak reads', result.peak);
}

async function checkSmallRecovery(page) {
  await page.locator('#file').setInputFiles({ name: 'recovery.pcd', mimeType: 'text/plain',
    buffer: Buffer.from('VERSION 0.7\nFIELDS x y z ring\nSIZE 4 4 4 4\nTYPE F F F U\n' +
      'WIDTH 1\nHEIGHT 1\nPOINTS 1\nDATA ascii\n1.5 -3 2 73\n') });
  await page.locator('#source').filter({ hasText: 'recovery.pcd' }).waitFor();
  await page.locator('#summary').filter({ hasText: '显示 1' }).waitFor();
  assert.ok(await page.locator('#range-controls').isHidden());
  assert.ok(await page.locator('#notice').isHidden());
  const { x, y, width, height } = await page.locator('#canvas').boundingBox();
  await page.mouse.click(x + width / 2, y + height * .48);
  await page.locator('#selection').filter({ hasText: '第 1 点' }).waitFor();
  assert.deepEqual(await page.locator('#values dd').allTextContents(), ['1.5', '-3', '2', '73']);
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(15_000);
    const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
    await page.addInitScript(installReadAudit, readLimit);
    await page.goto(pathToFileURL(artifact).href);
    await page.locator('#summary').filter({ hasText: '显示 4,972' }).waitFor();
    await checkGiB(page);
    await checkValidation(page);
    await checkReadOrdering(page);
    const decoders = await page.evaluate(() => window.decoderCount);
    await checkSmallRecovery(page);
    assert.equal(await page.evaluate(() => window.decoderCount), decoders,
      'A new ASCII file must decode on the same worker without stale range metadata');
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, []);
    console.log('Offline large PCD: 1 GiB and 96 MiB, bounded reads, original point numbers and values, malformed input, request switching, and small-file recovery');
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
