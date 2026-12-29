'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '../..');
const work = path.join(root, '_build/persistent-index-20261225/geometry');
const html = path.resolve(process.env.GEOMETRY_VIEWER || path.join(work, 'MoonPCD.html'));
const output = path.resolve(process.argv[2] || path.join(work, 'browser'));

function fixture(file, rows) {
  const head = Buffer.from('VERSION .7\nFIELDS z label x y\nSIZE 4 2 8 4\nTYPE F U F F\n' +
    'COUNT 1 1 1 1\nWIDTH ' + rows.length + '\nHEIGHT 1\nPOINTS ' + rows.length + '\nDATA binary\n');
  const bytes = Buffer.alloc(head.length + rows.length * 18);
  head.copy(bytes);
  rows.forEach(([x, y, z], i) => {
    const p = head.length + i * 18;
    bytes.writeFloatLE(z, p);
    bytes.writeUInt16LE(i, p + 4);
    bytes.writeDoubleLE(x, p + 6);
    bytes.writeFloatLE(y, p + 14);
  });
  fs.writeFileSync(file, bytes);
}

async function launchPage(browser) {
  const page = await browser.newPage({ offline: true, acceptDownloads: true, viewport: { width: 1400, height: 1060 } });
  const faults = [];
  page.on('pageerror', error => faults.push(error.message));
  page.on('request', request => {
    if (/^https?:/.test(request.url())) faults.push(request.url());
  });
  await page.addInitScript(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (data, ...rest) {
      if (data?.before && data?.after && typeof data.threshold === 'number') {
        window.geometryProbe = { progress: [] };
        this.addEventListener('message', ({ data }) => {
          if (data.progress) window.geometryProbe.progress.push(data.progress.phase);
          if (data.result) {
            const { result } = data;
            window.geometryProbe.result = {
              ...result, before: { info: result.before.info, reused: result.before.reused },
              after: { info: result.after.info, reused: result.after.reused },
            };
          }
        });
        if (window.holdGeometry) return;
      }
      return send.call(this, data, ...rest);
    };
  });
  await page.goto(pathToFileURL(html).href);
  await page.waitForFunction(() => Boolean(scene?.points?.length));
  return { page, faults };
}
async function startComparison(page, before, after, sidecars, unit, threshold) {
  if (!await page.isVisible('#geometry-dialog')) await page.click('#geometry-open');
  await page.locator('#geometry-before').setInputFiles(before);
  await page.locator('#geometry-after').setInputFiles(after);
  await page.locator('#geometry-before-index').setInputFiles(sidecars[0] || []);
  await page.locator('#geometry-after-index').setInputFiles(sidecars[1] || []);
  await page.fill('#geometry-threshold', String(threshold));
  await page.fill('#geometry-unit', unit);
  await page.click('#geometry-start');
}
async function run(page, before, after, sidecars = [], unit = 'test units', threshold = 0.5) {
  await startComparison(page, before, after, sidecars, unit, threshold);
  await page.waitForFunction(() => document.querySelector('#geometry-start').disabled === false,
    null, { timeout: 180000 });
  return await page.textContent('#geometry-status');
}
async function cache(page, file, points, name) {
  if (await page.isVisible('#geometry-dialog')) await page.click('#geometry-close');
  await page.locator('#file').setInputFiles(file);
  await page.waitForFunction(n => scene?.info.points === n && !editor.inputBusy(), points);
  await page.check('#lod-enable');
  await page.waitForFunction(() => Boolean(scene?.lod && !document.querySelector('#lod-save-index').hidden),
    null, { timeout: 120000 });
  const download = page.waitForEvent('download');
  await page.click('#lod-save-index');
  await (await download).saveAs(name);
}
async function snapshot(page) {
  return page.evaluate(() => {
    const { forward, backward, ...rest } = geometryProbe.result;
    return { ...rest, forward: { ...forward, sample: Array.from(forward.sample), candidates: Array.from(forward.candidates) },
      backward: { ...backward, sample: Array.from(backward.sample), candidates: Array.from(backward.candidates) },
      phases: [...new Set(geometryProbe.progress)] };
  });
}
function oracle(actual, left, right, threshold) {
  const finite = row => row.every(Number.isFinite);
  let i = 0, above = 0, absent = 0;
  for (const [id, xyz] of left.entries()) {
    if (!finite(xyz)) continue;
    let best = Infinity, neighbor = -1;
    for (const [j, q] of right.entries()) {
      if (!finite(q)) continue;
      const d = Math.hypot(...xyz.map((v, k) => v - q[k]));
      if (d < best) { best = d; neighbor = j; }
    }
    assert.deepEqual(actual.sample.slice(i, i + 5), [id, neighbor, ...xyz]);
    const status = neighbor < 0 ? 2 : best > threshold ? 1 : 0;
    assert.equal(actual.sample[i + 6], status);
    if (neighbor >= 0) assert.ok(Math.abs(actual.sample[i + 5] - best) <= 1e-13);
    above += Number(status === 1);
    absent += Number(status === 2);
    i += 7;
  }
  assert.equal(i, actual.sample.length);
  assert.equal(actual.valid, i / 7);
  assert.equal(actual.above, above);
  assert.equal(actual.absent, absent);
}
async function synthetic(browser) {
  const { page, faults } = await launchPage(browser);
  try {
    const dirs = path.join(output, 'fixtures');
    fs.mkdirSync(dirs, { recursive: true });
    const a = path.join(dirs, 'left.pcd'), b = path.join(dirs, 'right.pcd');
    const left = Array.from({ length: 68 }, (_, i) => [i * 0.5, i % 5, 0]);
    const right = left.filter((_, i) => i % 4 !== 0).map(([x, y, z]) => [x, y, x < 15 ? 0.5 : z]).reverse();
    right.push([0, 0, 0.5], [0, 0, 0.5], [1, NaN, 0]);
    left.push([NaN, 0, 0]);
    fixture(a, left);
    fixture(b, right);
    assert.match(await run(page, a, b), /完成/);
    const result = await snapshot(page);
    oracle(result.forward, left, right, 0.5);
    oracle(result.backward, right, left, 0.5);
    assert.ok(await page.locator('#geometry-candidate option').count() > 1);
    const option = await page.locator('#geometry-candidate option').nth(1).getAttribute('value');
    await page.selectOption('#geometry-candidate', option);
    await page.waitForFunction(() => document.querySelector('#geometry-source-fields').textContent.includes('label'));
    assert.match(await page.textContent('#geometry-peer-fields'), /label/);

    await page.evaluate(() => { window.holdGeometry = true; });
    await page.click('#geometry-start');
    await page.click('#geometry-cancel-run');
    assert.match(await page.textContent('#geometry-status'), /已取消/);
    await page.evaluate(() => { window.holdGeometry = false; });
    const bad = path.join(dirs, 'corrupt.mpcidx');
    fs.writeFileSync(bad, Buffer.alloc(64));
    assert.match(await run(page, a, b, [bad]), /校验和不符/);
    await page.click('#geometry-clear-indexes');
    assert.equal(await page.locator('#geometry-before-index').inputValue(), '');
    assert.match(await run(page, a, b), /完成/);

    const saved = path.join(dirs, 'left.pcd.mpcidx');
    await cache(page, a, left.length, saved);
    assert.match(await run(page, a, b, [saved]), /完成/);
    const indexed = await snapshot(page);
    assert.equal(indexed.before.reused, true);
    assert.ok(indexed.phases.includes('完整核验变更前'));
    assert.deepEqual(indexed.forward.sample, result.forward.sample);
    assert.deepEqual(indexed.backward.sample, result.backward.sample);
    assert.match(await run(page, a, b, [null, saved]), /不匹配/);
    const changed = path.join(dirs, 'same-header-changed.pcd');
    fixture(changed, left.map((p, i) => i === 3 ? [p[0], p[1], p[2] + 1] : p));
    assert.match(await run(page, changed, b, [saved]), /完整内容与索引不符/);
    assert.deepEqual(faults, []);
    return { exactRows: result.forward.valid + result.backward.valid, cachedRows: indexed.forward.valid + indexed.backward.valid,
      sourceReadBytes: result.sourceReadBytes, indexReadBytes: indexed.indexReadBytes,
      cancellation: true, corruptIndex: true, mismatchedIndex: true, sourceMutation: true, recovery: true };
  } finally { await page.close(); }
}
async function measured(browser, base) {
  const meta = JSON.parse(fs.readFileSync(path.join(base, 'fixture.json')));
  const a = path.join(base, meta.before.file), b = path.join(base, meta.after.file);
  const aIndex = path.join(output, 'Autzen-crop.pcd.mpcidx'), bIndex = path.join(output, 'Autzen-controlled.pcd.mpcidx');
  const generator = await launchPage(browser);
  try {
    await cache(generator.page, a, meta.before.points, aIndex);
    await cache(generator.page, b, meta.after.points, bIndex);
    assert.deepEqual(generator.faults, []);
  } finally { await generator.page.close(); }
  const cancelled = await launchPage(browser);
  try {
    await startComparison(cancelled.page, a, b, [], meta.unit, 1);
    await cancelled.page.waitForFunction(() => geometryProbe.progress.length > 0);
    await cancelled.page.click('#geometry-cancel-run');
    assert.match(await cancelled.page.textContent('#geometry-status'), /已取消/);
    assert.equal(await cancelled.page.isVisible('#geometry-result'), false);
    assert.deepEqual(cancelled.faults, []);
  } finally { await cancelled.page.close(); }
  const fresh = await launchPage(browser);
  let direct;
  try {
    assert.match(await run(fresh.page, a, b, [], meta.unit, 1), /完成/);
    direct = await snapshot(fresh.page);
    assert.deepEqual(fresh.faults, []);
  } finally { await fresh.page.close(); }
  const { page, faults } = await launchPage(browser);
  try {
    assert.match(await run(page, a, b, [aIndex, bIndex], meta.unit, 1), /完成/);
    const result = await snapshot(page);
    assert.deepEqual(result.forward, direct.forward);
    assert.deepEqual(result.backward, direct.backward);
    assert.equal(result.forward.total, meta.before.points);
    assert.equal(result.backward.total, meta.after.points);
    assert.equal(result.forward.valid, meta.before.points);
    assert.equal(result.backward.valid, meta.after.points);
    assert.ok(result.forward.above > 0 && result.backward.above > 0);
    assert.deepEqual(faults, []);
    const option = await page.locator('#geometry-candidate option').nth(1).getAttribute('value');
    await page.selectOption('#geometry-candidate', option);
    await page.waitForFunction(() => document.querySelector('#geometry-source-fields').textContent.includes('x'));
    await page.locator('#geometry-images').screenshot({ path: path.join(output, 'Autzen-geometry.png') });
    await page.locator('#geometry-result').screenshot({ path: path.join(output, 'Autzen-geometry-result.png') });
    const cdp = await page.context().newCDPSession(page);
    const heap = await cdp.send('Runtime.getHeapUsage');
    const compact = ({ sample, candidates, ...rest }) => ({ ...rest, shown: sample.length / 7,
      candidateExamples: candidates.length / 7 });
    const stats = view => ({ ...view, forward: compact(view.forward), backward: compact(view.backward) });
    return { direct: stats(direct), indexed: stats(result), browser: browser.version(), heap, inFlightCancellation: true,
      heapBasis: 'Settled main renderer V8 isolate after indexed run. No forced GC; excludes worker, RSS and transient peaks.' };
  } finally { await page.close(); }
}

(async () => {
  fs.mkdirSync(output, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const syntheticResult = await synthetic(browser);
    fs.writeFileSync(path.join(output, 'synthetic-geometry.json'), JSON.stringify(syntheticResult, null, 2) + '\n');
    console.log('Synthetic geometry passed', syntheticResult);
    if (process.argv[3]) {
      const real = await measured(browser, path.resolve(process.argv[3]));
      fs.writeFileSync(path.join(output, 'autzen-browser.json'), JSON.stringify(real, null, 2) + '\n');
      console.log('Autzen derived geometry passed', {
        directMs: real.direct.ms, indexedMs: real.indexed.ms, forward: real.direct.forward, backward: real.direct.backward
      });
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
