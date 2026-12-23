'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const artifact = path.resolve(__dirname, '../../_build/moonpcd-viewer.html');
const stride = 16;
const total = 1024 ** 3 / stride;
const budget = 65_536 + 30_000 * stride;
const details = [1, total / 2 + 1, total].map((point, i) => ({
  kind: 'component', point, field: 'echo', component: 1, location: `point ${point} echo[1]`,
  expected: String(1234 + i), actual: String(65432 + i),
}));

function reportFile(changes = details) {
  const row = { type: 'file', path: 'route/scan.pcd', status: 'different', expected_listed: true,
    actual_listed: true, difference_count: changes.length, points_compared: true, details: changes };
  const summary = { type: 'summary', status: 'different', exit_code: 4, files: 1, different: 1 };
  return { name: 'changes.jsonl', mimeType: 'application/x-ndjson',
    buffer: Buffer.from(`${JSON.stringify(row)}\n${JSON.stringify(summary)}\n`) };
}

function setup({ stride, budget, total, details }) {
  const sides = new WeakMap();
  const slice = Blob.prototype.slice;
  Blob.prototype.slice = function (...args) {
    const part = slice.apply(this, args);
    if (sides.has(this)) sides.set(part, sides.get(this));
    return part;
  };
  function audit(blob) {
    const side = sides.get(blob);
    if (side) {
      window.reads[side] += blob.size;
      if (window.reads[side] > (window.readLimit ?? budget)) throw new Error(`Read budget exceeded for ${side}`);
    }
  }
  for (const method of ['arrayBuffer', 'bytes', 'text', 'stream']) {
    const read = Blob.prototype[method];
    if (!read) continue;
    Blob.prototype[method] = function (...args) { audit(this); return read.apply(this, args); };
  }
  for (const method of ['readAsArrayBuffer', 'readAsText', 'readAsDataURL', 'readAsBinaryString']) {
    const read = FileReader.prototype[method];
    FileReader.prototype[method] = function (blob, ...args) { audit(blob); return read.call(this, blob, ...args); };
  }

  // The two 1 GiB payloads share a repeated 1 MiB tile. Only the sentinels differ.
  const base = new Blob(Array(1024).fill(new Blob([new Uint8Array(1024 ** 2)])));
  function cloud(before, fault) {
    const layout = before ? 'FIELDS echo x y z\nSIZE 2 4 4 4\nTYPE U F F F\nCOUNT 2 1 1 1'
      : 'FIELDS x y z echo\nSIZE 4 4 4 2\nTYPE F F F U\nCOUNT 1 1 1 2';
    const header = `VERSION 0.7\n${layout}\nWIDTH ${total}\nHEIGHT 1\nPOINTS ${total}\nDATA binary\n`;
    const chunks = [header];
    let offset = 0;
    for (const { point, expected, actual } of details) {
      // The point just after the middle sentinel has identical XYZ. Swap the
      // two records in the negative case to catch coordinate-based matching.
      const start = (point - 1) * stride;
      chunks.push(base.slice(offset, start));
      const middle = point === total / 2 + 1;
      const values = [before ? expected : actual];
      if (middle) values.push(4567);
      if (middle && !before && fault === 'swapped') values.reverse();
      for (const value of values) {
        const row = new DataView(new ArrayBuffer(stride));
        row.setUint16(before ? 0 : 12, 9, true);
        row.setUint16(before ? 2 : 14, Number(value), true);
        row.setFloat32(before ? 4 : 0, !before && fault === 'infinity' && point === total ? Infinity : 1.25, true);
        chunks.push(row);
      }
      offset = start + stride * values.length;
    }
    if (!before && fault === 'short') chunks.push(chunks.pop().buffer.slice(0, -1));
    const file = new File(chunks, before && fault === 'name' ? 'wrong.pcd' : 'scan.pcd');
    if (file.size !== header.length + base.size - Number(!before && fault === 'short')) throw Error('Bad fixture');
    return file;
  }
  window.choosePair = fault => {
    window.reads = { before: 0, after: 0 };
    for (const side of ['before', 'after']) {
      const transfer = new DataTransfer();
      transfer.items.add(cloud(side === 'before', fault));
      const input = document.querySelector(`#${side}-file`);
      input.files = transfer.files;
      sides.set(input.files[0], side);
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  };
  window.trackPair = () => {
    window.reads = { before: 0, after: 0 };
    for (const side of ['before', 'after']) {
      sides.set(document.querySelector(`#${side}-file`).files[0], side);
    }
  };
}

async function submit(page, index, fault, changes) {
  await page.click('#compare');
  await page.evaluate(fault => window.choosePair(fault), fault);
  await page.locator('#report-file').setInputFiles(reportFile(changes));
  await page.locator('#report-detail').selectOption(String(index));
  await page.click('#pair-form [type=submit]');
}

async function check(page) {
  assert.ok(await page.evaluate(() =>
    matchesLabel('nan', NaN, 'F32') && matchesLabel('-0.0', -0, 'F64') &&
    !matchesLabel('-0.0', 0, 'F64') && !matchesLabel('1e-999', 0, 'F64') &&
    matchesLabel('0.10000000149011612', Math.fround(.1), 'F32') &&
    !matchesLabel('0.1', Math.fround(.1), 'F32') &&
    matchesLabel('4294967295', 4294967295, 'U32')));
  for (const [index, { point, expected, actual }] of details.entries()) {
    await submit(page, index);
    await page.waitForFunction(point => document.querySelector('#point-number').value === String(point)
      || !document.querySelector('#notice').hidden, point);
    assert.ok(await page.locator('#notice').isHidden(), await page.textContent('#notice'));
    const status = await page.innerText('#report-status');
    for (const value of ['echo', expected, actual]) assert.ok(status.includes(value), status);
    assert.ok((await page.textContent('#selection')).includes(point.toLocaleString('en-US')));
    assert.deepEqual(await page.locator('#values dd').allTextContents(), ['1.25', '0', '0', `9, ${actual}`]);
    assert.deepEqual(await page.locator('#changes tbody td').allTextContents(), ['echo[1]', expected, actual]);
    const reads = await page.evaluate(() => window.reads);
    for (const count of Object.values(reads)) assert.ok(count > 0 && count <= budget, JSON.stringify(reads));
    if (index === 1) {
      await page.check('#report-near');
      await page.locator('#summary').filter({ hasText: '最近 8,192 点' }).waitFor();
      assert.deepEqual(await page.locator('#changes tbody td').allTextContents(), ['echo[1]', expected, actual]);
      assert.equal(await page.inputValue('#point-number'), String(point));
      await page.uncheck('#report-near');
      assert.deepEqual(await page.evaluate(() => window.reads), reads);
    }
  }

  const oldSelection = await page.textContent('#selection');
  for (const [fault, override] of [['swapped'], ['short'], ['name'], ['stale', { expected: '123' }],
    ['rounded', { expected: '1235.00000000000000001' }],
    ['component', { component: 2, location: `point ${details[1].point} echo[2]` }]]) {
    await submit(page, 0, fault, [{ ...details[1], ...override }]);
    await page.locator('#notice').waitFor();
    assert.equal(await page.textContent('#selection'), oldSelection, fault);
    assert.equal(await page.inputValue('#point-number'), String(total), fault);
    const reads = await page.evaluate(() => window.reads);
    for (const count of Object.values(reads)) assert.ok(count <= budget, JSON.stringify(reads));
  }
  await submit(page, 2, 'infinity');
  await page.locator('#notice').filter({ hasText: /变更后.*point 67108864.*infinity/ }).waitFor();
  assert.equal(await page.textContent('#selection'), oldSelection);

  // Failed jumps within one report must preserve the prior point and detail.
  await submit(page, 0, null, [details[0], { ...details[1], actual: '0' }]);
  await page.waitForFunction(() => document.querySelector('#point-number').value === '1');
  for (const manual of [false, true]) {
    await page.evaluate(() => { window.reads = { before: 0, after: 0 }; });
    if (manual) {
      await page.fill('#point-number', String(details[1].point));
      await page.click('#locate-point');
    } else {
      await page.selectOption('#report-jump', '1');
    }
    await page.locator('#notice').filter({ hasText: '与报告不符' }).waitFor();
    assert.equal(await page.inputValue('#point-number'), '1');
    assert.equal(await page.inputValue('#report-jump'), '0');
    assert.deepEqual(await page.locator('#changes tbody td').allTextContents(), ['echo[1]', '1234', '65432']);
  }
  await page.click('#compare');
  for (const buffer of [Buffer.from('{'), Buffer.alloc(4 * 1024 ** 2 + 1), reportFile([]).buffer]) {
    await page.locator('#report-file').setInputFiles({ buffer, name: 'invalid.jsonl', mimeType: 'text/plain' });
    await page.locator('#report-hint.invalid').waitFor();
    assert.ok(await page.locator('#start-pair').isDisabled());
  }
  await page.click('#clear-report');
  assert.ok(await page.locator('#start-pair').isEnabled());
  await page.click('#cancel-pair');
  await page.click('#demo');
  await page.locator('#report-status').waitFor({ state: 'hidden' });
  await page.locator('#notice').waitFor({ state: 'hidden' });
}

// Optional disk-backed end-to-end run with the actual native diff-dir output.
async function checkDiskReport(page, dir) {
  const before = path.resolve(dir, 'before/terrain.pcd');
  const after = path.resolve(dir, 'after/terrain.pcd');
  const report = path.resolve(dir, 'diff.jsonl');
  const size = fs.statSync(before).size;
  const count = Math.floor(size / 1024 ** 2) * 65536;
  await page.click('#compare');
  await page.locator('#before-file').setInputFiles(before);
  await page.locator('#after-file').setInputFiles(after);
  await page.locator('#report-file').setInputFiles(report);
  await page.locator('#report-detail').selectOption('0');
  for (const [i, point] of [1, count / 2 + 1, count].entries()) {
    await page.evaluate(first => {
      if (first) window.trackPair();
      window.reads = { before: 0, after: 0 };
      window.start = performance.now();
    }, i === 0);
    if (!i) await page.click('#start-pair');
    else await page.selectOption('#report-jump', String(i));
    await page.waitForFunction(p => (!document.querySelector('#report-review').hidden
      && document.querySelector('#point-number:enabled')?.value === String(p))
      || !document.querySelector('#notice').hidden, point);
    assert.ok(await page.locator('#notice').isHidden(), await page.textContent('#notice'));
    const result = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { bytes: window.reads, ms: Math.round(performance.now() - window.start),
        mainJsHeapAfter: performance.memory.usedJSHeapSize };
    });
    const base = (i + 1) * 10;
    assert.deepEqual(await page.locator('#changes tbody td').allTextContents(),
      ['intensity', String(base + 0.25), String(base + 1.5)]);
    assert.deepEqual(result.bytes, { before: budget, after: budget });
    console.log(JSON.stringify({ size, point, ...result }));
    if (i === 1) {
      if (process.env.REPORT_SCREENSHOT) await page.screenshot({ path: process.env.REPORT_SCREENSHOT });
      await page.check('#report-near');
      const local = await page.evaluate(() => {
        const original = scene.window.points;
        const xyz = j => [0, 4, 8].map(offset => scene.data.getFloat32(j * 16 + offset, true));
        const center = xyz(scene.window.anchor.i);
        const distance = j => xyz(j).reduce((sum, v, axis) => sum + (v - center[axis]) ** 2, 0);
        const ids = scene.points.map(p => p.i);
        const keep = new Set(ids);
        const excluded = original.filter(p => !keep.has(p.i));
        return { n: ids.length, ordered: ids.every((n, j) => !j || ids[j - 1] < n),
          inside: Math.max(...ids.map(distance)), outside: Math.min(...excluded.map(p => distance(p.i))),
          present: keep.has(scene.window.anchor.i), bytes: window.reads };
      });
      assert.ok(local.n === 8192 && local.ordered && local.present && local.inside <= local.outside, JSON.stringify(local));
      assert.deepEqual(local.bytes, result.bytes);
      assert.equal(await page.inputValue('#point-number'), String(point));
      if (process.env.REPORT_NEAR_SCREENSHOT) await page.screenshot({ path: process.env.REPORT_NEAR_SCREENSHOT });
      await page.uncheck('#report-near');
    }
  }
  await page.evaluate(() => {
    window.reads = { before: 0, after: 0 };
    window.readLimit = 65536 + 240000 * 16;
  });
  await page.selectOption('#report-jump', '1');
  await page.locator('#point-number:enabled').waitFor();
  await page.check('#report-near');
  await page.evaluate(() => { window.reads = { before: 0, after: 0 }; });
  await page.check('#range-dense');
  await page.locator('#point-number:enabled').waitFor();
  const expectedRead = 65536 + Math.min(count, 240000) * 16;
  assert.deepEqual(await page.evaluate(() => window.reads), { before: expectedRead, after: expectedRead });
  assert.equal(await page.inputValue('#point-number'), String(count / 2 + 1));
  assert.ok(await page.isChecked('#report-near'));
  assert.deepEqual(await page.locator('#changes tbody td').allTextContents(), ['intensity', '20.25', '21.5']);
  if (process.env.REPORT_HD_SCREENSHOT) await page.screenshot({ path: process.env.REPORT_HD_SCREENSHOT });
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-precise-memory-info'] });
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:/.test(request.url())) errors.push(request.url()); });
    await page.addInitScript(setup, { stride, budget, total, details });
    await page.goto(pathToFileURL(artifact).href);
    await page.locator('#summary').filter({ hasText: '显示 4,972' }).waitFor();
    await check(page);
    if (process.env.VIEWER_REPORT_DIR) await checkDiskReport(page, process.env.VIEWER_REPORT_DIR);
    assert.deepEqual(errors, []);
    console.log(`Offline diff-dir: first/middle/last of two 1 GiB clouds, <= ${budget} bytes per side, reordered fields, mismatch rejection and recovery`);
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
