'use strict';

// Real disk files and the packaged offline viewer. The two permutations have
// the same geometry, including the query center on a block boundary.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const { profileQuery } = require('./check_spatial.cjs');

const MiB = 1048576;
const limit = 8192;
const mib = Number(process.env.SPATIAL_MIB || 128);
const stride = Number(process.env.SPATIAL_STRIDE || 16);
const trials = Number(process.env.SPATIAL_TRIALS || 1);
const build = path.resolve(__dirname, '../../_build');
const layouts = process.env.SPATIAL_LAYOUT ? [process.env.SPATIAL_LAYOUT] : ['ordered', 'shuffled'];
assert.ok(layouts.every(s => ['ordered', 'shuffled'].includes(s)));
const artifacts = process.argv.slice(2).map(p => path.resolve(p));
if (!artifacts.length) artifacts.push(path.join(build, 'moonpcd-viewer.html'));
assert.ok([32, 64, 128, 256, 512, 1024].includes(mib));
assert.ok([16, 128, 512].includes(stride));
assert.ok(Number.isInteger(trials) && trials >= 1 && trials <= 10);
const count = mib * MiB / stride;
const width = 2 ** Math.floor(Math.log2(count) / 2);
const height = count / width;
const middle = count / 2 + width / 2;
const mask = count - 1;

// An odd multiplier permutes the power-of-two grid. Use its inverse to
// enumerate the answer from grid coordinates without inspecting the viewer.
function fixture(dir, scattered) {
  const mul = scattered ? 0x9e3779b1 : 1;
  let inv = 1;
  for (let i = 0; i < 5; ++i) inv = Math.imul(inv, 2 - Math.imul(mul, inv));
  const source = grid => Math.imul(grid, inv) & mask;
  const anchor = source(middle);
  assert.equal(Math.imul(anchor, mul) & mask, middle);
  const near = [];
  for (let y = -60; y <= 60; ++y) {
    for (let x = -60; x <= 60; ++x) {
      near.push({ id: source(middle + x + y * width), d: x * x + y * y });
    }
  }
  near.sort((a, b) => a.d - b.d || a.id - b.id);
  assert.ok(near[limit - 1].d < 60 ** 2);
  const ids = near.slice(0, limit).map(p => p.id).sort((a, b) => a - b);
  const wide = stride !== 16;
  const header = Buffer.from(['VERSION 0.7', 'FIELDS x y z intensity' + (wide ? ' features' : ''),
    'SIZE 4 4 4 4' + (wide ? ' 4' : ''), 'TYPE F F F F' + (wide ? ' U' : ''),
    'COUNT 1 1 1 1' + (wide ? ' ' + (stride - 16) / 4 : ''),
    'WIDTH ' + count, 'HEIGHT 1', 'POINTS ' + count, 'DATA binary', ''].join('\n'));
  const files = ['before', 'after'].map(side => path.join(dir, side, 'grid.pcd'));
  const block = Buffer.alloc(MiB);
  const views = new Float32Array(block.buffer, block.byteOffset, MiB / 4);
  const output = files.map(p => fs.openSync(p, 'wx'));
  try {
    for (const fd of output) fs.writeFileSync(fd, header);
    for (let first = 0; first < count; first += MiB / stride) {
      for (let i = 0; i < MiB / stride; i++) {
        const g = Math.imul(first + i, mul) & mask;
        const offset = i * stride / 4;
        views[offset] = g % width;
        views[offset + 1] = Math.floor(g / width);
        views[offset + 3] = (g % 256) + 0.25;
        if (wide) block.writeUInt32LE(first + i, (i + 1) * stride - 4);
      }
      for (const fd of output) fs.writeFileSync(fd, block);
    }
    for (let i = 0; i < 2; i++) {
      block.writeFloatLE(i ? 21.5 : 20.25);
      assert.equal(fs.writeSync(output[i], block, 0, 4, header.length + anchor * stride + 12), 4);
    }
  } finally {
    output.forEach(fd => fs.closeSync(fd));
  }
  const row = { type: 'file', path: 'grid.pcd', status: 'different', points_compared: true,
    details: [{ kind: 'component', point: anchor + 1, field: 'intensity', component: 0,
      expected: '20.25', actual: '21.5' }] };
  return { files, row, ids, mul, anchor };
}

async function test(browser, artifact, data, layout, trial) {
  const page = await browser.newPage({ offline: true });
  const { files, row, ids, mul, anchor } = data;
  page.setDefaultTimeout(180000);
  try {
    await page.goto(pathToFileURL(artifact).href);
    await page.locator('#summary').filter({ hasText: '显示 4,972' }).waitFor();
    await page.click('#compare');
    await page.locator('#before-file').setInputFiles(files[0]);
    await page.locator('#after-file').setInputFiles(files[1]);
    await page.locator('#report-file').setInputFiles({ name: 'grid.jsonl', mimeType: 'application/x-ndjson',
      buffer: Buffer.from(JSON.stringify(row)) });
    await page.locator('#report-detail option').first().waitFor({ state: 'attached' });
    await page.click('#start-pair');
    for (const cached of [false, true]) {
      await waitForView(page, anchor, false);
      const query = async () => {
        await page.click('#report-global');
        await waitForView(page, anchor, true);
        return { stats: await page.evaluate(() => scene.range.spatial) };
      };
      const { stats: result } = process.env.SPATIAL_HEAP && !cached
        ? await profileQuery(page, query) : await query();
      await page.evaluate(({ ids, anchor, mul, mask, width, stride }) => {
        if (scene.info.indexes.length !== ids.length) throw Error('Wrong result length');
        for (const [i, id] of ids.entries()) {
          if (scene.info.indexes[i] !== id) throw Error('Wrong source point at ' + i);
          const g = Math.imul(id, mul) & mask;
          const p = i * stride;
          for (const block of [scene.beforeData, scene.data]) {
            const intensity = id === anchor ? (block === scene.data ? 21.5 : 20.25) : g % 256 + 0.25;
            if (block.getFloat32(p, true) !== g % width || block.getFloat32(p + 4, true) !== Math.floor(g / width) ||
                block.getFloat32(p + 8, true) !== 0 || block.getFloat32(p + 12, true) !== intensity ||
                (stride > 16 && block.getUint32(p + stride - 4, true) !== id)) throw Error('Wrong values at ' + id);
          }
        }
      }, { ids, anchor, mul, mask, width, stride });
      assert.equal(result.cached, cached);
      console.log(JSON.stringify({ artifact: path.basename(artifact), trial, layout, mib, stride,
        matches: ids.length, postScanMs: result.ms - result.scanMs, ...result }));
      if (!cached) await page.click('#report-global');
    }
  } finally {
    await page.close();
  }
}

async function waitForView(page, anchor, spatial) {
  await page.waitForFunction(({ anchor, spatial }) => !document.querySelector('#notice').hidden ||
    (scene?.range?.focus === anchor && Boolean(scene.range.spatial) === spatial &&
      document.querySelector('#point-number:enabled')), { anchor, spatial });
  assert.ok(await page.isHidden('#notice'), await page.textContent('#notice'));
}

async function main() {
  // Optionally keep one pair for manual inspection with a real diff-dir report.
  // Create a new directory so no existing cloud is replaced.
  if (process.env.SPATIAL_DEMO_DIR) {
    const dir = path.resolve(process.env.SPATIAL_DEMO_DIR);
    fs.mkdirSync(dir);
    for (const side of ['before', 'after']) fs.mkdirSync(path.join(dir, side));
    const { anchor } = fixture(dir, true);
    console.log('Shuffled grid in ' + dir + ', changed intensity at point ' + (anchor + 1));
    return;
  }
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    for (const layout of layouts) {
      const dir = fs.mkdtempSync(path.join(build, 'scatter-'));
      try {
        for (const side of ['before', 'after']) fs.mkdirSync(path.join(dir, side));
        const data = fixture(dir, layout === 'shuffled');
        for (let trial = 1; trial <= trials; ++trial) {
          for (const file of trial % 2 ? artifacts : artifacts.slice().reverse()) {
            await test(browser, file, data, layout, trial);
          }
        }
      } finally {
        for (const side of ['before', 'after']) {
          const folder = path.join(dir, side), file = path.join(folder, 'grid.pcd');
          if (fs.existsSync(file)) fs.unlinkSync(file);
          if (fs.existsSync(folder)) fs.rmdirSync(folder);
        }
        fs.rmdirSync(dir);
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
