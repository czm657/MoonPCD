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
  const markerPixels = async () => canvas.evaluate(c => {
    draw();
    return Array.from(c.getContext('2d').getImageData(
      Math.floor(c.width / 2) - 8, Math.floor(c.height * .48) - 8, 17, 17,
    ).data);
  });
  const marking = page.locator('#mark-changes');
  assert.ok(await marking.isChecked());
  const marked = await markerPixels();
  await marking.uncheck();
  const unmarked = await markerPixels();
  await marking.check();
  // Canvas antialiasing and WebGL may produce different outline colors.
  // Toggling the outline must change nearby pixels without recoloring the point.
  const pointPixel = (8 * 17 + 8) * 4;
  assert.deepEqual(marked.slice(pointPixel, pointPixel + 4), unmarked.slice(pointPixel, pointPixel + 4));
  assert.notDeepEqual(marked, unmarked);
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
  assert.equal(await page.locator('#diff-visible').textContent(), '预览包含 0 个变化点');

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
  // Give the test point a clear silhouette so it can be picked through depth testing.
  largeBefore.buffer.writeFloatLE(7000, offset + 15000 * 32 + 8);
  largeAfter.buffer.writeFloatLE(7000, offset + 15000 * 32 + 8);
  await compare(page, largeBefore, largeAfter);
  await diffStatus(page, '1 个变化点 · 1 个变化分量');
  await displayed(page, '采样 30,000 · 显示 30,000');
  assert.equal(await page.locator('#diff-visible').textContent(), '预览包含 1 个变化点');
  const target = await page.evaluate(() => {
    const p = projection(canvas.clientWidth, canvas.clientHeight)(scene.points.find(p => p.changed).coord);
    return { x: p.sx, y: p.sy };
  });
  await canvas.click({ position: target });
  await page.locator('#selection').filter({ hasText: '第 15,001 点' }).waitFor();
  assert.deepEqual(await page.locator('#changes tbody td').allTextContents(), ['intensity', '4294967295', '17']);

  await compare(page, before, { name: 'broken-after.pcd', mimeType: 'text/plain', buffer: Buffer.from('bad') });
  await page.locator('#notice').filter({ hasText: '变更后 ·' }).waitFor();
  assert.equal(await page.locator('#source').textContent(), 'base-30001.pcd → edit-30001.pcd');

  await page.click('#compare');
  await page.click('#demo-diff');
  await diffStatus(page, '430 个变化点 · 860 个变化分量');
  assert.equal(await page.locator('#diff-visible').textContent(), '预览包含 430 个变化点');
  const range = await page.locator('#min, #max').allTextContents();
  const afterImage = await canvas.evaluate(c => c.toDataURL());
  await page.selectOption('#color-side', 'before');
  await page.waitForFunction(previous => document.querySelector('canvas').toDataURL() !== previous, afterImage);
  assert.deepEqual(await page.locator('#min, #max').allTextContents(), range);
  await page.selectOption('#color-side', 'after');
  if (process.env.VIEWER_DIFF_SCREENSHOT) {
    const pick = await page.evaluate(() => {
      draw();
      return scene.points.filter(p => p.changed).find(p => depthRenderer.pick(p.sx, p.sy, canvas.clientWidth, canvas.clientHeight, 1) === p.i);
    });
    assert.ok(pick);
    await canvas.click({ position: { x: pick.sx, y: pick.sy } });
    await page.locator('#changes tbody tr').first().waitFor();
    await page.screenshot({ path: process.env.VIEWER_DIFF_SCREENSHOT, fullPage: true });
  }
  console.log('Diff: 430 marked road points, named schema reorder, signed zero, NaN, compressed parity, schema/count errors, and a retained sparse change beyond uniform sampling');
}

function overlappingCloud() {
  const cloud = makeCloud(2);
  const start = cloud.buffer.indexOf('DATA binary\n') + 'DATA binary\n'.length;
  const yaw = .48, pitch = .73;
  const near = [Math.sin(yaw) * Math.cos(pitch), Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch)];
  for (let i = 0; i < 3; i++) {
    cloud.buffer.writeFloatLE(near[i], start + i * 4);
    cloud.buffer.writeFloatLE(-near[i], start + 32 + i * 4);
  }
  cloud.buffer.writeUInt32LE(211, start + 12);
  cloud.buffer.writeUInt32LE(12, start + 32 + 12);
  return cloud;
}

async function checkOcclusion(page) {
  await page.locator('#file').setInputFiles(overlappingCloud());
  await displayed(page, '显示 2');
  assert.equal(await page.locator('#render-mode').inputValue(), 'depth');
  await page.selectOption('#field', { label: 'intensity' });
  await page.locator('#size').fill('6');
  await page.locator('#edl').fill('0');
  const canvas = page.locator('#canvas');
  const { x, y, width, height } = await canvas.boundingBox();
  // The depth picker resolves the front source row where the projections overlap.
  await page.mouse.click(x + width / 2, y + height * .48);
  await page.locator('#selection').filter({ hasText: '第 1 点' }).waitFor();
  assert.equal(await page.locator('#values dd').nth(3).textContent(), '211');
  await canvas.press('ArrowRight');
  const far = await page.evaluate(() => {
    const p = projection(canvas.clientWidth, canvas.clientHeight)(scene.points.find(p => p.i === 1).coord);
    return { x: p.sx, y: p.sy };
  });
  await canvas.click({ position: far });
  await page.locator('#selection').filter({ hasText: '第 2 点' }).waitFor();
  assert.equal(await page.locator('#values dd').nth(3).textContent(), '12');
  await page.locator('#size').fill('2.4');
  await page.locator('#edl').fill('0.8');
}

async function checkCanvasFallback(browser) {
  const page = await browser.newPage();
  try {
    await page.addInitScript(() => {
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (kind, ...args) {
        return kind === 'webgl2' ? null : get.call(this, kind, ...args);
      };
    });
    await page.goto(pathToFileURL(artifact).href);
    await displayed(page, '显示 4,972');
    assert.equal(await page.locator('#render-mode').inputValue(), 'raw');
    await page.locator('#render-status').filter({ hasText: '已使用 Canvas' }).waitFor();
    await page.locator('#file').setInputFiles(overlappingCloud());
    await displayed(page, '显示 2');
    const { x, y, width, height } = await page.locator('#canvas').boundingBox();
    await page.mouse.click(x + width / 2, y + height * .48);
    await page.locator('#selection').filter({ hasText: '第 1 点' }).waitFor();
    assert.equal(await page.locator('#values dd').nth(3).textContent(), '211');
  } finally {
    await page.close();
  }
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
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
    await checkOcclusion(page);
    await checkCanvasFallback(browser);
    await page.click('#dense-demo');
    await displayed(page, '显示 17,637');
    const effects = await page.evaluate(() => {
      draw();
      const { clientWidth: w, clientHeight: h } = canvas;
      const target = document.createElement('canvas');
      target.width = w;
      target.height = h;
      const ctx = target.getContext('2d', { willReadFrequently: true });
      const read = strength => {
        ctx.clearRect(0, 0, w, h);
        const layer = depthRenderer.draw(scene.points, w, h, 1, Number(pointSize.value), strength, false, view, true, true);
        ctx.drawImage(layer, 0, 0);
        return ctx.getImageData(0, 0, w, h).data;
      };
      const plain = read(0), edged = read(.8);
      let coverageChanges = 0, darker = 0;
      for (let i = 0; i < plain.length; i += 4) {
        if (plain[i + 3] !== edged[i + 3]) coverageChanges++;
        if (plain[i] > edged[i]) darker++;
      }
      draw();
      return { coverageChanges, darker };
    });
    assert.equal(effects.coverageChanges, 0);
    assert.ok(effects.darker > 1000);
    const edlImage = await image();
    await page.locator('#edl').fill('0');
    await page.waitForFunction(previous => document.querySelector('canvas').toDataURL() !== previous, edlImage);
    await page.selectOption('#render-mode', 'raw');
    await page.locator('#edl-control').waitFor({ state: 'hidden' });
    await page.selectOption('#render-mode', 'depth');
    await page.click('#demo');
    await displayed(page, '显示 4,972');
    assert.ok(await page.locator('#diff-panel').isHidden());

    await page.setViewportSize({ width: 410, height: 820 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.click('#reset');
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, []);
    console.log('Chromium file://: 4,972 demo points, rotate/zoom, color, box, exact pick, 30,000-point sample, file picker, malformed input, mobile, zero HTTP requests');
    console.log('WebGL2: 17,637-point equipment, depth-edge adjustment, front/back IDs and values, shared diff legend and Canvas fallback');
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
