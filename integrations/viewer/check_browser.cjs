'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '../..');
const artifact = path.join(root, '_build', 'moonpcd-viewer.html');
const fixture = name => path.join(root, 'testdata', name);

function makeCloud(count, firstNaN = false) {
  const head = Buffer.from('VERSION 0.7\nFIELDS x y z intensity descriptor\n' +
    'SIZE 4 4 4 4 8\nTYPE F F F U F\nCOUNT 1 1 1 1 2\n' +
    `WIDTH ${count}\nHEIGHT 1\nPOINTS ${count}\nDATA binary\n`);
  const points = Buffer.alloc(count * 32);
  for (let i = 0; i < count; i++) {
    const start = i * 32;
    points.writeFloatLE(firstNaN && i === 0 ? NaN : i, start);
    points.writeUInt32LE(4294967295, start + 12);
    points.writeDoubleLE(-0, start + 16);
    points.writeDoubleLE(1.125, start + 24);
  }
  return { name: 'synth.pcd', mimeType: 'application/octet-stream', buffer: Buffer.concat([head, points]) };
}

async function displayed(page, text) {
  await page.locator('#summary').filter({ hasText: text }).waitFor();
}

async function compare(page, before, after) {
  await page.click('#compare');
  await page.locator('#before-file').setInputFiles(before);
  await page.locator('#after-file').setInputFiles(after);
  await page.locator('#pair-form button[type=submit]').click();
}

async function diffStatus(page, text) {
  await page.locator('#diff-total').filter({ hasText: text }).waitFor();
}

function asciiCloud(name, header, row) {
  return { name, mimeType: 'text/plain', buffer: Buffer.from(`${header}\nWIDTH 1\nHEIGHT 1\nPOINTS 1\nDATA ascii\n${row}\n`) };
}

async function checkDiff(page) {
  const canvas = page.locator('#canvas');
  const center = async () => {
    const { x, y, width, height } = await canvas.boundingBox();
    await page.mouse.click(x + width / 2, y + height * .48);
  };
  const before = { ...makeCloud(1), name: 'before.pcd' };
  const after = asciiCloud('after-reordered.pcd', 'VERSION 0.7\nFIELDS descriptor z intensity x y\n' +
    'SIZE 8 4 4 4 4\nTYPE F F U F F\nCOUNT 2 1 1 1 1', '0 nan 0 7 0 0');
  await compare(page, before, after);
  await diffStatus(page, '1 个变化点 · 3 个变化分量');
  assert.equal(await page.locator('#source').textContent(), 'before.pcd → after-reordered.pcd');
  await page.waitForFunction(() => {
    const c = document.querySelector('canvas');
    const rgba = c.getContext('2d').getImageData(Math.floor(c.width / 2), Math.floor(c.height * .48), 1, 1).data;
    return rgba[0] === 255 && rgba[1] === 125 && rgba[2] === 167;
  });
  await center();
  assert.deepEqual(await page.locator('#changes tbody td').allTextContents(), [
    'intensity', '4294967295', '7', 'descriptor[0]', '-0', '0', 'descriptor[1]', '1.125', 'NaN',
  ]);

  const invalidX = { ...after, name: 'invalid-x.pcd', buffer: Buffer.from(after.buffer.toString().replace('0 nan 0 7 0 0', '0 nan 0 7 nan 0')) };
  await compare(page, after, invalidX);
  await diffStatus(page, '1 个变化点 · 1 个变化分量');
  await center();
  await page.locator('#selection').filter({ hasText: '使用变更前坐标' }).waitFor();
  assert.deepEqual(await page.locator('#changes tbody td').allTextContents(), ['x', '0', 'NaN']);

  const invisibleChange = { ...invalidX, name: 'invisible-change.pcd', buffer: Buffer.from(invalidX.buffer.toString().replace('0 nan 0 7 nan 0', '0 nan 0 13 nan 0')) };
  await compare(page, invalidX, invisibleChange);
  await diffStatus(page, '1 个变化点 · 1 个变化分量');
  await displayed(page, '显示 0 · 跳过 1');
  assert.equal(await page.locator('#diff-visible').textContent(), '视图高亮 0 点');

  if (process.env.VIEWER_COMPRESSED) {
    await compare(page, fixture('mixed_binary.pcd'), process.env.VIEWER_COMPRESSED);
    await diffStatus(page, '0 个变化点 · 0 个变化分量');
  }
  await compare(page, before, makeCloud(2));
  await diffStatus(page, '无法逐点比较 · 点数不同（1 → 2）');
  const otherSchema = asciiCloud('xyz-only.pcd', 'VERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F', '0 0 0');
  await compare(page, before, otherSchema);
  await diffStatus(page, '字段名称、类型或分量数不匹配');

  const largeBefore = { ...makeCloud(30001), name: 'base-30001.pcd' };
  const largeAfter = { ...largeBefore, name: 'edit-30001.pcd', buffer: Buffer.from(largeBefore.buffer) };
  const offset = largeAfter.buffer.indexOf('DATA binary\n') + 'DATA binary\n'.length;
  // Zero-based #15000 is omitted by the normal uniform preview of 30,001 points.
  largeAfter.buffer.writeUInt32LE(17, offset + 15000 * 32 + 12);
  await compare(page, largeBefore, largeAfter);
  await diffStatus(page, '1 个变化点 · 1 个变化分量');
  await displayed(page, '采样 30,000 · 显示 30,000');
  assert.equal(await page.locator('#diff-visible').textContent(), '视图高亮 1 点');
  await center();
  await page.locator('#selection').filter({ hasText: '第 15,001 点' }).waitFor();
  assert.deepEqual(await page.locator('#changes tbody td').allTextContents(), ['intensity', '4294967295', '17']);

  await compare(page, before, { name: 'broken-after.pcd', mimeType: 'text/plain', buffer: Buffer.from('bad') });
  await page.locator('#notice').filter({ hasText: '变更后 ·' }).waitFor();
  assert.equal(await page.locator('#source').textContent(), 'base-30001.pcd → edit-30001.pcd');

  await page.click('#compare');
  await page.click('#demo-diff');
  await diffStatus(page, '430 个变化点 · 860 个变化分量');
  assert.equal(await page.locator('#diff-visible').textContent(), '视图高亮 430 点');
  if (process.env.VIEWER_DIFF_SCREENSHOT) {
    // Wait for the new scene and pick inside a highlight, away from its edge.
    const pick = await canvas.evaluate(async c => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const { data } = c.getContext('2d').getImageData(0, 0, c.width, c.height);
      const pink = i => data[i] === 255 && data[i + 1] === 125 && data[i + 2] === 167 && data[i + 3] === 255;
      const line = c.width * 4;
      for (let i = line + 4; i < data.length - line - 4; i += 4) {
        if ([i, i - 4, i + 4, i - line, i + line].every(pink)) {
          return { x: ((i / 4) % c.width + .5) * c.clientWidth / c.width,
            y: (Math.floor(i / line) + .5) * c.clientHeight / c.height };
        }
      }
    });
    assert.ok(pick);
    await canvas.click({ position: pick });
    await page.locator('#changes tbody tr').first().waitFor();
    await page.screenshot({ path: process.env.VIEWER_DIFF_SCREENSHOT, fullPage: true });
  }
  console.log('Diff: 430 marked road points, named schema reorder, signed zero, NaN, compressed parity, schema/count errors, and a retained sparse change beyond uniform sampling');
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
    await page.goto(pathToFileURL(artifact).href);
    await displayed(page, '显示 4,972');
    assert.equal(await page.locator('#field option:checked').textContent(), 'velocity');
    await page.evaluate(() => document.fonts.ready);
    if (process.env.VIEWER_SCREENSHOT) await page.screenshot({ path: process.env.VIEWER_SCREENSHOT });
    const canvas = page.locator('#canvas');
    const image = async () => canvas.evaluate(node => node.toDataURL());
    const original = await image();
    await page.selectOption('#field', { label: 'intensity' });
    await page.waitForFunction(previous => document.querySelector('canvas').toDataURL() !== previous, original);
    const colored = await image();
    const bounds = await canvas.boundingBox();
    const { x, y, width, height } = bounds;
    await page.mouse.move(x + width * .45, y + height * .45);
    await page.mouse.down();
    await page.mouse.move(x + width * .60, y + height * .54, { steps: 10 });
    await page.mouse.up();
    await page.waitForFunction(previous => document.querySelector('canvas').toDataURL() !== previous, colored);
    const rotated = await image();
    await page.mouse.wheel(0, -300);
    await page.waitForFunction(previous => document.querySelector('canvas').toDataURL() !== previous, rotated);
    await page.click('#reset');
    await page.click('#box');
    await page.mouse.move(x + width * .21, y + height * .27);
    await page.mouse.down();
    await page.mouse.move(x + width * .78, y + height * .73, { steps: 8 });
    await page.mouse.up();
    await page.locator('#selection').filter({ hasText: /框选 [\d,]+ 个预览点/ }).waitFor();
    await page.click('#clear');
    await page.click('#box');

    const file = page.locator('#file');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#open')]);
    await chooser.setFiles(makeCloud(1));
    await displayed(page, '显示 1');
    await page.mouse.click(x + width / 2, y + height * .48);
    await page.locator('#selection').filter({ hasText: '第 1 点' }).waitFor();
    assert.deepEqual(await page.locator('#values dd').allTextContents(), ['0', '0', '0', '4294967295', '-0, 1.125']);

    await file.setInputFiles(makeCloud(30001, true));
    await displayed(page, '采样 30,000 · 显示 29,999 · 跳过 1');
    for (const [name, count] of [['mixed_ascii.pcd', 4], ['mixed_binary.pcd', 4]]) {
      await file.setInputFiles(fixture(name));
      await page.locator('#source').getByText(name, { exact: true }).waitFor();
      await displayed(page, `显示 ${count}`);
    }
    if (process.env.VIEWER_COMPRESSED) {
      await file.setInputFiles(process.env.VIEWER_COMPRESSED);
      await page.locator('#source').getByText(path.basename(process.env.VIEWER_COMPRESSED), { exact: true }).waitFor();
      await displayed(page, '显示 4');
    }
    await file.setInputFiles({ name: 'broken.pcd', mimeType: 'text/plain', buffer: Buffer.from('bad') });
    await page.locator('#notice').filter({ hasText: 'broken.pcd' }).waitFor();
    await displayed(page, '显示 4');
    await checkDiff(page);
    await page.click('#demo');
    await displayed(page, '显示 4,972');
    assert.ok(await page.locator('#diff-panel').isHidden());

    await page.setViewportSize({ width: 410, height: 820 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.click('#reset');
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, []);
    console.log('Chromium file://: 4,972 demo points, rotate/zoom, color, box, exact pick, 30,000-point sample, file picker, malformed input, mobile, zero HTTP requests');
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
