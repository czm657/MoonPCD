'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '../../..');
const url = pathToFileURL(process.env.SPARK_HTML || path.join(root, '_build/moonpcd-spark.html')).href;

function sample() {
  // The first two samples coincide on screen at yaw/pitch 0. The second is nearer.
  const rows = ['0 -1 0 255 90 0', '0 1 0 128 225 72'];
  for (let z = -16; z <= 16; z++) for (let x = -16; x <= 16; x++) {
    rows.push(`${x / 32} 0.8 ${z / 32} 40 80 140`);
  }
  const header = 'VERSION 0.7\nFIELDS x y z r g b\nSIZE 4 4 4 1 1 1\nTYPE F F F U U U\nCOUNT 1 1 1 1 1 1\n' +
    `WIDTH ${rows.length}\nHEIGHT 1\nPOINTS ${rows.length}\nDATA ascii\n`;
  return { name: 'rgb.pcd', mimeType: 'text/plain', buffer: Buffer.from(header + rows.join('\n') + '\n') };
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN,
    args: ['--enable-unsafe-swiftshader'],
  });
  try {
    const offline = await browser.newContext({ offline: true, viewport: { width: 1280, height: 800 } });
    const page = await offline.newPage();
    const errors = [];
    const network = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('request', req => { if (/^https?:/.test(req.url())) network.push(req.url()); });
    await page.goto(url);
    await page.locator('#file').setInputFiles(sample());
    await page.waitForFunction(() => fields.value === 'rgb' && byId('source').textContent === 'rgb.pcd');
    assert.equal(await page.locator('#render-mode option[value=spark]').isEnabled(), true);
    await page.evaluate(() => { view.yaw = 0; view.pitch = 0; schedule(); });
    await page.selectOption('#render-mode', 'spark');
    await page.waitForFunction(() => !sparkStatus.hidden && sparkStatus.textContent.includes('个高斯'));
    const stats = await page.evaluate(() => sparkRenderer.stats());
    assert.equal(stats.packed, 1091);
    assert.equal(stats.drawn, stats.packed);
    assert.ok(stats.planar > 100 && stats.planar < stats.packed);
    const canvas = page.locator('#canvas');
    const { x, y, width, height } = await canvas.boundingBox();
    const centerColors = await page.evaluate(() => {
      const x = Math.round(canvas.width / 2), y = Math.round(canvas.height * .48);
      const data = context.getImageData(x - 1, y - 1, 3, 3).data;
      return Array.from({ length: 9 }, (_, i) => [...data.subarray(i * 4, i * 4 + 4)]);
    });
    assert.ok(centerColors.some(([r, g, b]) => g > 145 && g > r + 25 && g > b + 40),
      `the nearer green Gaussian should be visible over the further red Gaussian (${JSON.stringify(centerColors)})`);
    // EDL should darken covered pixels near a depth jump without forming a
    // visible silhouette in the blank background. Allow low-alpha rounding
    // from offscreen WebGL compositing into the 2D canvas.
    const edl = await page.evaluate(() => {
      syncFrame();
      draw();
      const plain = context.getImageData(0, 0, canvas.width, canvas.height).data;
      byId('spark-edl-enabled').checked = true;
      byId('spark-edl').value = 2.5;
      syncFrame();
      draw();
      const shaded = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let blank = 0, dark = 0, newPixels = 0, maxNewAlpha = 0;
      const examples = [];
      for (let i = 0; i < plain.length; i += 4) {
        if (plain[i + 3] === 0) {
          blank++;
          if (shaded[i + 3] > 0) {
            newPixels++;
            maxNewAlpha = Math.max(maxNewAlpha, shaded[i + 3]);
            if (examples.length < 6) examples.push([i / 4 % canvas.width, Math.floor(i / 4 / canvas.width), shaded[i + 3]]);
          }
        } else if (plain[i + 3] === shaded[i + 3] && plain[i + 2] - shaded[i + 2] > 10) dark++;
      }
      return { blank, dark, newPixels, maxNewAlpha, examples };
    });
    assert.ok(edl.blank > 500 && edl.dark > 0, JSON.stringify(edl));
    assert.ok(edl.maxNewAlpha <= 6, JSON.stringify(edl));
    await page.locator('#spark-edl-enabled').uncheck();
    await page.mouse.click(x + width / 2, y + height * .48);
    assert.match(await page.locator('#selection').textContent(), /第 2 点/);
    assert.deepEqual(await page.locator('#values dd').allTextContents(), ['0', '1', '0', '128', '225', '72']);
    await page.click('#box');
    await page.mouse.move(x + width / 2 - 55, y + height * .48 - 50);
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + 55, y + height * .48 + 50, { steps: 4 });
    await page.mouse.up();
    assert.match(await page.locator('#selection').textContent(), /框选/);
    await page.click('#clear');
    const pose = await page.evaluate(() => ({ ...view }));
    await canvas.press('ArrowRight');
    await page.mouse.move(x + width / 2, y + height * .48);
    await page.mouse.wheel(0, -150);
    await page.waitForFunction(previous => view.yaw > previous.yaw && view.zoom > previous.zoom, pose);
    assert.equal(await page.locator('#render-mode').inputValue(), 'spark');
    const near = await page.evaluate(() => projection(canvas.clientWidth, canvas.clientHeight)(scene.points[1].coord));
    await page.mouse.click(x + near.sx, y + near.sy);
    assert.match(await page.locator('#selection').textContent(), /第 2 点/);
    assert.deepEqual((await page.locator('#values dd').allTextContents()).slice(-3), ['128', '225', '72']);
    await page.selectOption('#field', '0');
    assert.equal(await page.locator('#render-mode').inputValue(), 'depth');
    await page.click('#compare');
    await page.click('#demo-diff');
    await page.locator('#diff-total').filter({ hasText: '430 个变化点' }).waitFor();
    await page.click('#inspect-change');
    assert.deepEqual(await page.locator('#changes tbody td:first-child').allTextContents(), ['intensity', 'velocity']);
    assert.deepEqual(errors, []);
    assert.deepEqual(network, []);

    const fallback = await offline.newPage();
    await fallback.addInitScript(() => {
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        if (type === 'webgl2') return null;
        return getContext.call(this, type, ...args);
      };
    });
    await fallback.goto(url);
    await fallback.locator('#file').setInputFiles(sample());
    await fallback.waitForFunction(() => fields.value === 'rgb' && byId('source').textContent === 'rgb.pcd');
    assert.equal(await fallback.locator('#render-mode').inputValue(), 'raw');
    assert.equal(await fallback.locator('#render-mode option[value=spark]').isDisabled(), true);
    console.log('Spark offline draw and EDL, blank-background check, RGB picking, box selection, rotation, zoom, diff and Canvas fallback passed');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
