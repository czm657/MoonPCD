'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '../..');
const pages = path.join(root, '_build', 'pages-preview', 'MoonPCD');
const prefix = '/MoonPCD/';
const files = ['.nojekyll', 'LICENSE', 'MOONBIT-CORE-LICENSE', 'MOONBIT-CORE-NOTICE', 'index.html'];

async function inspectDemo(page) {
  await page.locator('#diff-total').filter({ hasText: '430 个变化点 · 860 个变化分量' }).waitFor();
  await page.locator('#changes tbody tr').first().waitFor();
  assert.deepEqual(await page.locator('#changes tbody td:first-child').allTextContents(), ['intensity', 'velocity']);
  assert.equal(await page.locator('#changes tbody tr').nth(1).locator('td:last-child').textContent(), '-3.5');
  assert.equal(await page.locator('#values dt').first().textContent(), 'xF32');
  assert.match(await page.locator('#selection').textContent(), /第 [\d,]+ 点 · 变化点/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

async function main() {
  assert.deepEqual((await fs.readdir(pages)).sort(), files);
  const html = await fs.readFile(path.join(pages, 'index.html'));
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push([req.method, req.url]);
    if (req.method !== 'GET' || req.url !== prefix) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}${prefix}`;
  try {
    const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true,
      args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
    try {
      for (const [size, width, height] of [['desktop', 1440, 960], ['narrow', 390, 844]]) {
        const page = await browser.newPage({ viewport: { width, height }, hasTouch: size === 'narrow' });
        const errors = [], network = [];
        page.on('pageerror', e => errors.push(e.message));
        page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
        page.on('request', r => { if (/^https?:/.test(r.url())) network.push([r.method(), r.url()]); });
        await page.goto(url, { waitUntil: 'networkidle' });
        await inspectDemo(page);
        assert.ok(await page.locator('#changes thead').evaluate(element => element.getBoundingClientRect().top < innerHeight));
        if (process.env.VIEWER_PAGES_SCREENSHOTS) {
          await page.screenshot({ path: path.join(process.env.VIEWER_PAGES_SCREENSHOTS, `moonpcd-pages-${size}.png`), fullPage: true });
        }
        await page.click('#dense-demo');
        await page.locator('#summary').filter({ hasText: '显示 17,637' }).waitFor();
        await page.click('#compare');
        await page.locator('#before-file').setInputFiles(path.join(root, 'testdata', 'mixed_binary.pcd'));
        await page.locator('#after-file').setInputFiles(path.join(root, 'testdata', 'changed.pcd'));
        await page.locator('#pair-form button[type=submit]').click();
        await page.locator('#diff-total').filter({ hasText: '1 个变化点 · 1 个变化分量' }).waitFor();
        await page.click('#inspect-change');
        await page.locator('#changes tbody tr').first().waitFor();
        assert.deepEqual(await page.locator('#changes tbody td').allTextContents(), ['ring', '7', '6']);
        assert.match(await page.locator('#selection').textContent(), /第 2 点/);
        assert.deepEqual(network, [['GET', url]]);
        assert.deepEqual(errors, []);
        await page.close();
      }
      const offline = await browser.newPage();
      await offline.goto(pathToFileURL(path.join(pages, 'index.html')).href);
      await inspectDemo(offline);
      await offline.close();
      // Chromium may request the browser favicon outside the document's events.
      assert.equal(requests.filter(([, url]) => url === prefix).length, 2);
      assert.ok(requests.every(([method, url]) => method === 'GET' && [prefix, '/favicon.ico'].includes(url)));
      console.log('Pages candidate: /MoonPCD/ at 1440×960 and 390×844, clickable local HTML, demo inspector, local PCD diff 7 → 6, no file uploads or remote requests');
    } finally {
      await browser.close();
    }
  } finally {
    server.close();
    await once(server, 'close');
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
