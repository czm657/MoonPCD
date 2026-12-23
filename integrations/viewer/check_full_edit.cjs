'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { performance } = require('node:perf_hooks');
const { chromium } = require('playwright-core');

const artifact = path.resolve(process.env.FULL_EDIT_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html'));
const schema = 'FIELDS id x feature y z tag\nSIZE 4 8 8 4 4 1\nTYPE U F F F F U\nCOUNT 1 1 2 1 1 1';
const stride = 37, marker = 'DATA binary\n', pose = '2.5 -3.25 7 1 0 0 0';
const header = n => Buffer.from(`VERSION 0.7\n${schema}\nWIDTH ${n}\nHEIGHT 1\nVIEWPOINT ${pose}\nPOINTS ${n}\n${marker}`);

function row(bytes, offset, i, x, y = 0, z = 0) {
  bytes.writeUInt32LE(i, offset);
  bytes.writeDoubleLE(x, offset + 4);
  bytes.writeBigUInt64LE(0x7ff8123456789abcn, offset + 12);
  bytes.writeDoubleLE(1 + Number.EPSILON * (i % 7), offset + 20);
  bytes.writeFloatLE(y, offset + 28);
  bytes.writeFloatLE(z, offset + 32);
  bytes.writeUInt8(i % 251, offset + 36);
}

function writeFixture(file, points, xAt) {
  const fd = fs.openSync(file, 'wx');
  const blockRows = 8192;
  const bytes = Buffer.allocUnsafe(stride * blockRows);
  try {
    fs.writeSync(fd, header(points));
    for (let first = 0; first < points; first += blockRows) {
      const n = Math.min(blockRows, points - first);
      for (let i = 0; i < n; i++) row(bytes, i * stride, first + i, xAt(first + i));
      fs.writeSync(fd, bytes, 0, n * stride);
    }
  } finally { fs.closeSync(fd); }
}

async function open(page, file, points) {
  await page.locator('#file').setInputFiles(file);
  await page.waitForFunction(n => (scene?.info.points === n && !editor.inputBusy()) ||
    !document.querySelector('#notice').hidden, points);
  assert.ok(await page.isHidden('#notice'), await page.textContent('#notice'));
}

async function drag(page, sourceIndex) {
  await page.selectOption('#edit-scope', 'all');
  const canvas = page.locator('#canvas');
  await canvas.scrollIntoViewIfNeeded();
  const { x, y } = await canvas.boundingBox();
  const p = await page.evaluate(i => {
    const points = scene.points;
    const point = points.find(p => scene.info.indexes
      ? scene.info.indexes[p.i] === i : Math.floor((2 * p.i + 1) * scene.info.points / (2 * scene.info.count)) === i)
      ?? points.find(p => p.coord[0] < 0);
    const { sx, sy } = projection(window.canvas.clientWidth, window.canvas.clientHeight)(point.coord);
    return { x: sx, y: sy };
  }, sourceIndex);
  await page.mouse.move(x + p.x - 9, y + p.y - 9);
  await page.mouse.down();
  await page.mouse.move(x + p.x + 9, y + p.y + 9, { steps: 3 });
  await page.mouse.up();
}

const waitCount = (page, pattern) => page.locator('#edit-count').filter({ hasText: pattern })
  .waitFor({ timeout: 180000 });

async function apply(page, action, points) {
  page.once('dialog', dialog => dialog.accept());
  await page.click('#edit-' + action);
  await page.waitForFunction(n => scene?.info.points === n && !editor.inputBusy(), points, { timeout: 180000 });
}

async function save(page) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#edit-save')]);
  return download.path();
}

function verifyDisk(file, count, indexAt, xAt) {
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(8192 * stride);
  const expected = Buffer.allocUnsafe(buffer.length);
  try {
    const n = fs.readSync(fd, buffer, 0, 65536, 0);
    const offset = buffer.subarray(0, n).indexOf(marker) + marker.length;
    assert.ok(offset > marker.length);
    const text = buffer.toString('ascii', 0, offset);
    assert.ok(text.includes(schema));
    assert.ok(text.includes('WIDTH ' + count + '\nHEIGHT 1\nVIEWPOINT ' + pose + '\nPOINTS ' + count + '\n'));
    assert.equal(fs.fstatSync(fd).size, offset + count * stride);
    for (let first = 0; first < count; first += 8192) {
      const rows = Math.min(8192, count - first);
      const length = rows * stride;
      assert.equal(fs.readSync(fd, buffer, 0, length, offset + first * stride), length);
      for (let i = 0; i < rows; i++) {
        const id = indexAt(first + i);
        row(expected, i * stride, id, xAt(id));
      }
      assert.ok(buffer.subarray(0, length).equals(expected.subarray(0, length)), 'output row ' + first);
    }
  } finally { fs.closeSync(fd); }
}

async function checkMissed(page, tmp) {
  const xAt = i => i < 2 ? 0 : 4;
  const file = path.join(tmp, 'missed.pcd');
  writeFixture(file, 60000, xAt);
  await open(page, file, 60000);
  await drag(page, 1);
  await waitCount(page, /预览选中 1 点 · 全量命中 2 /);
  page.once('dialog', dialog => dialog.dismiss());
  await page.click('#edit-delete');
  assert.equal(await page.evaluate(() => scene.info.points), 60000);
  // A new camera direction and viewport must not change the frozen selection.
  await page.setViewportSize({ width: 1120, height: 720 });
  await page.locator('#canvas').press('ArrowUp');
  await apply(page, 'delete', 59998);
  const output = await save(page);
  verifyDisk(output, 59998, i => i + 2, xAt);
  await page.click('#edit-undo');
  await page.waitForFunction(() => scene.info.points === 60000);
  await page.click('#edit-redo');
  await page.waitForFunction(() => scene.info.points === 59998);
  await page.once('dialog', dialog => dialog.accept());
  await open(page, output, 59998);
  console.log('60,000 rows: preview hit 1, full hit 2. Cancel confirmation, camera/viewport change, delete, undo, redo, byte-exact download and reopen passed.');
}

async function checkLarge(page, tmp, mib) {
  const file = path.join(tmp, 'fragmented.pcd');
  const points = Math.ceil(mib * 1024 ** 2 / (2 * stride)) * 2;
  const xAt = i => i % 2 ? 4 : -4;
  writeFixture(file, points, xAt);
  await open(page, file, points);
  const start = performance.now();
  await drag(page);
  const matched = (points / 2).toLocaleString('en-US');
  await waitCount(page, '全量命中 ' + matched + ' / ');
  const scanMs = Math.round(performance.now() - start);
  await apply(page, 'keep', points / 2);
  const doneMs = Math.round(performance.now() - start);
  const screenshot = process.env.FULL_EDIT_SCREENSHOT;
  if (screenshot) await page.screenshot({ path: screenshot });
  verifyDisk(await save(page), points / 2, i => i * 2, xAt);
  console.log(JSON.stringify({ mib, inputRows: points, retainedRows: points / 2,
    scanMs, scanAndApplyMs: doneMs, matched: 'all records byte-exact, original order' }));
  await page.click('#edit-undo');
  await page.waitForFunction(n => scene.info.points === n, points);
  await startRange(page, 'id', points - 2, points - 1);
  await waitCount(page, '全量可保留 2 / ');
  await apply(page, 'keep', 2);
  verifyDisk(await save(page), 2, i => points - 2 + i, xAt);
  await page.click('#edit-undo');
  await page.waitForFunction(n => scene.info.points === n, points);
  console.log('Full-file field range: both final source records match the independent expected bytes.');

  // Slow the real worker, assert block I/O and make cancel and file switches
  // deterministic without exposing worker state to application code.
  await page.evaluate(() => {
    const create = URL.createObjectURL;
    const guard = `const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = async function() {
        if (this.size > 4 * 1024 ** 2) throw Error("unbounded block read");
        if (this.size > 65536) await new Promise(resolve => setTimeout(resolve, 300));
        return read.call(this);
      };\n`;
    URL.createObjectURL = blob => create.call(URL, blob.type === 'text/javascript'
      ? new Blob([guard, blob], { type: blob.type }) : blob);
  });
  await drag(page);
  await page.locator('#edit-cancel').click();
  await page.locator('#notice').filter({ hasText: '已取消' }).waitFor();
  assert.equal(await page.evaluate(() => scene.info.points), points);
  assert.ok(await page.isDisabled('#edit-keep'));
  const next = path.join(tmp, 'switch.pcd');
  writeFixture(next, 24, xAt);
  await drag(page);
  await open(page, next, 24);
  assert.ok(await page.isDisabled('#edit-keep'));
  await page.reload();
  console.log('Full processing cancellation and opening a second file during scanning passed.');

  // Replace an unsampled custom attribute with infinity; length stays valid.
  const probe = await page.evaluate(async ({ points, stride, fileBytes }) => {
    const bytes = new TextEncoder().encode(fileBytes);
    const info = (new Function('const exports = {};\n' + document.querySelector('#decoder').textContent +
      '\nreturn exports;'))().range_plan(bytes, bytes.length + points * stride, -1, false).info;
    for (let i = points - 1; i >= 0; i--) {
      if (!info.ranges.some(([first, n]) => i >= first && i < first + n)) return i;
    }
    return -1;
  }, { points, stride, fileBytes: header(points).toString() });
  assert.ok(probe >= 0);
  const fd = fs.openSync(file, 'r+');
  const infinity = Buffer.alloc(8);
  infinity.writeDoubleLE(Infinity);
  fs.writeSync(fd, infinity, 0, 8, header(points).length + probe * stride + 20);
  fs.closeSync(fd);
  await open(page, file, points);
  await drag(page);
  await page.locator('#notice').filter({ hasText: `point ${probe + 1} feature[1]: infinity` })
    .waitFor({ timeout: 180000 });
  assert.ok(await page.isDisabled('#edit-keep'));
  console.log('Unsampled infinity is reported with its original point number and field.');
}

async function startRange(page, field, lower, upper) {
  await page.click('#edit-filter');
  await page.selectOption('#filter-method', 'range');
  await page.selectOption('#filter-field', { label: field });
  await page.fill('#filter-lower', String(lower));
  await page.fill('#filter-upper', String(upper));
  await page.click('#filter-form button[type=submit]');
}

function brute(points, method, size, k) {
  if (method === 'voxel') {
    const bins = new Set();
    return points.flatMap((p, i) => {
      const key = p.map(x => Math.floor(x / size)).join(',');
      if (bins.has(key)) return [];
      bins.add(key);
      return [i];
    });
  }
  const neighbors = points.map((p, i) => points.flatMap((q, j) => i === j ? [] :
    [Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])]).sort((a, b) => a - b));
  if (method === 'radius') return neighbors.flatMap((ds, i) => ds[k - 1] <= size ? [i] : []);
  const means = neighbors.map(ds => ds.slice(0, k).reduce((sum, d) => sum + d, 0) / k);
  const mean = means.reduce((sum, d) => sum + d, 0) / means.length;
  const threshold = mean + size * Math.sqrt(means.reduce((sum, d) => sum + (d - mean) ** 2, 0) / (means.length - 1));
  return means.flatMap((d, i) => d <= threshold ? [i] : []);
}

async function checkFilters(page) {
  const points = Array.from({ length: 181 }, (_, i) => [
    i < 170 ? ((i * 13) % 41 - 20) / 16 : i * 4, ((i * 17) % 43) / 16, (i % 13) / 16,
  ]);
  const bytes = Buffer.alloc(points.length * stride);
  points.forEach((p, i) => row(bytes, i * stride, i, ...p));
  const source = { name: 'reference.pcd', mimeType: 'application/octet-stream',
    buffer: Buffer.concat([header(points.length), bytes]) };
  const pcl = process.env.FULL_EDIT_PCL && fs.readFileSync(process.env.FULL_EDIT_PCL, 'utf8').trim().split(/\r?\n/);
  for (const [method, size, k] of [['range', 0, 0], ['voxel', 1.3, 0], ['radius', .72, 4], ['statistical', .75, 7]]) {
    await open(page, source, points.length);
    await page.click('#edit-filter');
    if (method === 'range') {
      await page.selectOption('#filter-method', 'radius');
      await page.fill('#filter-neighbors', '-1');
      await page.click('#filter-form button[type=submit]');
      await page.locator('#filter-error').filter({ hasText: '整数邻居数' }).waitFor();
    }
    await page.selectOption('#filter-method', method);
    let ids;
    if (method === 'range') {
      await page.selectOption('#filter-field', { label: 'feature[1]' });
      const anchor = String(1 + Number.EPSILON);
      await page.fill('#filter-lower', anchor);
      await page.fill('#filter-upper', anchor);
      ids = points.flatMap((_, i) => i % 7 === 1 ? [i] : []);
    } else {
      await page.fill('#filter-size', String(size));
      if (method !== 'voxel') await page.fill('#filter-neighbors', String(k));
      ids = brute(points, method, size, k);
      if (pcl && method === 'voxel') {
        const cells = ids.map(i => points[i].map(x => Math.floor(x / size)).join(',')).sort();
        assert.deepEqual(cells, pcl[1].trim().split(/\s+/).sort());
      }
    }
    await page.click('#filter-form button[type=submit]');
    await waitCount(page, '全量可保留 ' + ids.length + ' / ');
    await apply(page, 'keep', ids.length);
    const output = fs.readFileSync(await save(page));
    const offset = output.indexOf(marker) + marker.length;
    assert.ok(output.toString('ascii', 0, offset).includes('VIEWPOINT ' + pose));
    assert.deepEqual(output.subarray(offset), Buffer.concat(ids.map(i => bytes.subarray(i * stride, (i + 1) * stride))));
    await page.click('#edit-undo');
    await page.waitForFunction(n => scene.info.points === n, points.length);
    console.log(method + ': ' + ids.length + '/' + points.length + ' rows match independent reference, including all record bytes');
  }
  if (pcl) {
    await open(page, source, points.length);
    await startRange(page, 'x', -.5, .5);
    const ids = pcl[0].trim().split(/\s+/).map(Number);
    await waitCount(page, '全量可保留 ' + ids.length + ' / ');
    await apply(page, 'keep', ids.length);
    const output = fs.readFileSync(await save(page));
    assert.deepEqual(output.subarray(output.indexOf(marker) + marker.length),
      Buffer.concat(ids.map(i => bytes.subarray(i * stride, (i + 1) * stride))));
    console.log('PCL PassThrough: ' + ids.length + ' source rows match exactly. PCL VoxelGrid: all 17 occupied cells match.');
  }
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moonpcd-full-'));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(pathToFileURL(artifact).href);
    await checkMissed(page, tmp);
    await page.reload();
    await checkFilters(page);
    await page.reload();
    await checkLarge(page, tmp, Number(process.env.FULL_EDIT_MIB || 68));
  } finally {
    await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
