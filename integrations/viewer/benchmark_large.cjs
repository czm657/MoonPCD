'use strict';
// Optional real-file benchmark. Requires ~1 GiB of free temporary storage.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const count = 2 ** 26;
const header = Buffer.from('VERSION 0.7\nFIELDS x y z r g b ring\nSIZE 4 4 4 1 1 1 1\n' +
  'TYPE F F F U U U U\nCOUNT 1 1 1 1 1 1 1\n' +
  `WIDTH ${count}\nHEIGHT 1\nPOINTS ${count}\nDATA binary\n`);

function generate(file) {
  // 8 x 8 terrain tiles, each with a permutation of 1024 x 1024 samples.
  // Ordering is deterministic. The final point has a unique ring value.
  const fd = fs.openSync(file, 'wx');
  try {
    assert.equal(fs.writeSync(fd, header), header.length);
    const block = Buffer.alloc(1024 * 1024 * 16);
    for (let tile = 0; tile < 64; tile++) {
      for (let i = 0; i < 1024 * 1024; i++) {
        let p = Math.imul(i ^ (i >>> 9), 648943) & 0xfffff;
        p = Math.imul(p ^ (p >>> 11), 477491) & 0xfffff;
        p ^= p >>> 8;
        const x = ((tile % 8) * 1024 + (p & 1023)) / 4096 - 1;
        const y = ((tile >> 3) * 1024 + (p >> 10)) / 4096 - 1;
        const d = y - 0.22 * Math.sin(x * 5);
        const h = Math.abs(d) * (0.25 + 0.15 * Math.cos(5*x + 3*y) + 0.06 * Math.cos(17*y - x)) +
          0.06 * Math.sin(8*x - 7*y) + 0.025 * Math.sin(20*x + 24*y) - 0.045;
        const z = Math.max(0, h);
        const pos = 16 * i;
        block.writeFloatLE(x, pos);
        block.writeFloatLE(y, pos + 4);
        block.writeFloatLE(z, pos + 8);
        block[pos + 12] = h < 0 ? 24 : Math.min(248, 94 + 340*z);
        block[pos + 13] = h < 0 ? 134 : Math.min(245, 150 + 160*z);
        block[pos + 14] = h < 0 ? 191 : Math.min(245, 88 + 350*z);
        block[pos + 15] = i % 128;
      }
      if (tile === 63) block[block.length - 1] = 151;
      assert.equal(fs.writeSync(fd, block), block.length);
    }
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(fs.statSync(file).size, 2 ** 30 + header.length);
}

async function measure(file) {
  const html = path.resolve(__dirname, '../../_build/moonpcd-viewer.html');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args: ['--enable-precise-memory-info', '--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(15000);
    await page.goto(pathToFileURL(html).href);
    await page.locator('#summary').filter({ hasText: '显示 4,972' }).waitFor();
    await page.evaluate(() => {
      const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = function () {
        window.bench.bytes += this.size;
        return read.call(this);
      };
      const load = FileReader.prototype.readAsArrayBuffer;
      FileReader.prototype.readAsArrayBuffer = function (blob) {
        window.bench.bytes += blob.size;
        return load.call(this, blob);
      };
      function start() { window.bench = { start: performance.now(), bytes: 0 }; }
      document.querySelector('#file').addEventListener('change', start, true);
      document.querySelector('#range-controls').addEventListener('submit', start, true);
    });
    console.log(JSON.stringify({ browser: browser.version(), bytes: fs.statSync(file).size, count }));
    const report = async action => {
      const result = await page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return { ms: Math.round(performance.now() - window.bench.start), bytesRead: window.bench.bytes,
          mainJsHeapAfter: performance.memory.usedJSHeapSize, samples: scene.info.count };
      });
      console.log(JSON.stringify({ action, ...result }));
      assert.equal(result.bytesRead, 65536 + 16 * result.samples);
      assert.ok(result.samples > 0 && result.samples <= 30000);
    };
    for (let trial = 1; trial <= 3; trial++) {
      await page.locator('#file').setInputFiles(file);
      await page.locator('#summary').filter({ hasText: '分块概览' }).waitFor();
      await report('overview');
      if (trial === 1 && process.env.LARGE_OVERVIEW) await page.screenshot({ path: process.env.LARGE_OVERVIEW });
      await page.locator('#point-number').fill(String(count));
      await page.locator('#locate-point').click();
      await page.locator('#selection').filter({ hasText: '第 67,108,864 点' }).waitFor();
      await report('last');
      assert.equal(await page.locator('#values dd').last().textContent(), '151');
      if (trial === 1 && process.env.LARGE_DETAIL) await page.screenshot({ path: process.env.LARGE_DETAIL });
    }
  } finally {
    await browser.close();
  }
}

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moonpcd-preview-'));
  const file = path.join(dir, 'terrain-1GiB.pcd');
  try {
    generate(file);
    await measure(file);
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
