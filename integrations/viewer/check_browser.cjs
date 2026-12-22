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
    await page.click('#demo');
    await displayed(page, '显示 4,972');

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
