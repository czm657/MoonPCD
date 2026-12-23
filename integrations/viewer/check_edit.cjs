'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const artifact = path.resolve(__dirname, '../../_build/moonpcd-viewer.html');
const schema = 'FIELDS x y z id feature\nSIZE 4 4 4 4 8\nTYPE F F F U F\nCOUNT 1 1 1 1 2';
const pose = [2.5, -3.25, 7, 1, 0, 0, 0];

function record(id) {
  const bytes = Buffer.alloc(32);
  bytes.writeFloatLE(id, 0);
  bytes.writeUInt32LE(4294967295 - id, 12);
  bytes.writeDoubleLE(-0, 16);
  bytes.writeDoubleLE(1 + (id + 1) * Number.EPSILON, 24);
  return bytes;
}

function file(name, ids, reorder = false) {
  const fields = reorder ? 'FIELDS feature x y z id\nSIZE 8 4 4 4 4\nTYPE F F F F U\nCOUNT 2 1 1 1 1' : schema;
  const height = ids.length === 6 ? 2 : 1;
  const header = Buffer.from(`VERSION 0.7\n${fields}\nWIDTH ${ids.length / height}\nHEIGHT ${height}\n` +
    `VIEWPOINT ${pose.join(' ')}\nPOINTS ${ids.length}\nDATA binary\n`);
  const rows = ids.map(record).map(b => reorder ? Buffer.concat([b.subarray(16), b.subarray(0, 16)]) : b);
  return { name, mimeType: 'application/octet-stream', buffer: Buffer.concat([header, ...rows]) };
}

async function save(page, ids) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#edit-save')]);
  assert.match(download.suggestedFilename(), /-edited\.pcd$/i);
  const bytes = await fs.readFile(await download.path());
  const start = bytes.indexOf('DATA binary\n');
  assert.ok(start > 0);
  const header = bytes.toString('ascii', 0, start);
  assert.ok(header.includes(schema));
  for (const line of [`WIDTH ${ids.length}`, 'HEIGHT 1', `POINTS ${ids.length}`]) {
    assert.ok(header.split('\n').includes(line), header);
  }
  assert.deepEqual(header.match(/^VIEWPOINT (.+)$/m)[1].split(' ').map(Number), pose);
  assert.deepEqual(bytes.subarray(start + 'DATA binary\n'.length), Buffer.concat(ids.map(record)));
}

async function check(page) {
  const source = file('original.pcd', [0, 1, 2, 3, 4, 5]);
  const canvas = page.locator('#canvas');
  const count = async n => {
    await page.waitForFunction(n => scene?.info.points === n, n);
    assert.ok((await page.innerText('#summary')).includes(`${n} 点`));
  };
  const point = i => page.evaluate(i => {
    const p = projection(canvas.clientWidth, canvas.clientHeight)(scene.points[i].coord);
    return { x: p.sx, y: p.sy };
  }, i);
  async function box(first, last) {
    if (await page.getAttribute('#box', 'aria-pressed') !== 'true') await page.click('#box');
    await canvas.scrollIntoViewIfNeeded();
    const { x, y } = await canvas.boundingBox();
    const a = await point(first), b = await point(last);
    await page.mouse.move(x + Math.min(a.x, b.x) - 8, y + Math.min(a.y, b.y) - 8);
    await page.mouse.down();
    await page.mouse.move(x + Math.max(a.x, b.x) + 8, y + Math.max(a.y, b.y) + 8, { steps: 4 });
    await page.mouse.up();
  }

  const original = await page.evaluateHandle(() => {
    const capture = {};
    document.querySelector('#file').addEventListener('change', e => { capture.file = e.target.files[0]; },
      { capture: true, once: true });
    return capture;
  });
  await page.locator('#file').setInputFiles(source);
  await count(6);
  assert.ok(await page.isDisabled('#edit-delete'));
  assert.ok(await page.isDisabled('#edit-keep'));
  await box(1, 2);
  await canvas.click({ position: await point(4), modifiers: ['Shift'] });
  await canvas.click({ position: await point(2), modifiers: ['Alt'] });
  assert.deepEqual(await page.evaluate(() => [...selected].sort()), [1, 4]);
  await page.click('#edit-invert');
  assert.deepEqual(await page.evaluate(() => [...selected].sort()), [0, 2, 3, 5]);
  await page.click('#edit-invert');
  await page.click('#edit-delete');
  await count(4);
  await page.click('#edit-undo');
  await count(6);
  await page.click('#edit-redo');
  await count(4);
  await box(1, 2);
  await page.click('#edit-keep');
  await count(2);
  await save(page, [2, 3]);
  await page.click('#edit-undo');
  await count(4);

  const append = page.locator('#edit-append');
  const extra = file('extra.pcd', [6, 7], true);
  await append.setInputFiles([extra, file('tail.pcd', [8])]);
  await count(7);
  assert.ok(await page.isDisabled('#edit-redo'));
  const bad = file('wrong.pcd', [9]);
  bad.buffer.write('ring_id', bad.buffer.indexOf('feature'));
  await append.setInputFiles([extra, bad]);
  await page.locator('#notice').waitFor();
  await count(7);
  await save(page, [0, 2, 3, 5, 6, 7, 8]);
  await page.click('#edit-paste');
  await page.fill('#rows-input', '9,0,0,1,,0');
  await page.click('#rows-form button[type=submit]');
  await page.locator('#rows-error').filter({ hasText: '第 1 行' }).waitFor();
  const rows = [9, 10].map(id => [id, 0, 0, 4294967295 - id, '-0.0', 1 + (id + 1) * Number.EPSILON]);
  await page.fill('#rows-input', rows[0].join(',') + '\n' + rows[1].join('\t'));
  await page.click('#rows-form button[type=submit]');
  await count(9);
  await page.keyboard.press('Control+z');
  await count(7);
  await page.keyboard.press('Control+Shift+z');
  await count(9);
  await save(page, [0, 2, 3, 5, 6, 7, 8, 9, 10]);
  const unchanged = await original.evaluate(async ({ file }) => Array.from(new Uint8Array(await file.arrayBuffer())));
  assert.deepEqual(Buffer.from(unchanged), source.buffer);
  await original.dispose();
}

// Optional 65+ MiB on-disk terrain fixture from make_report_demo.py. Export
// all remaining records and compare even those absent from both previews.
async function checkDisk(page, source) {
  const bytes = await fs.readFile(source);
  const payload = b => b.subarray(b.indexOf('DATA binary\n') + 'DATA binary\n'.length);
  const records = payload(bytes);
  const n = records.length / 16;
  assert.ok(n > 4194304);
  await page.locator('#file').setInputFiles(source);
  await page.waitForFunction(n => scene.info.points === n, n);
  await page.fill('#point-number', String(n / 2 + 1));
  await page.click('#locate-point');
  await page.locator('#edit-delete:enabled').waitFor();
  await page.click('#edit-delete');
  await page.waitForFunction(n => scene.info.points === n - 1, n);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#edit-save')]);
  const output = payload(await fs.readFile(await download.path()));
  const offset = n / 2 * 16;
  assert.equal(output.length, records.length - 16);
  assert.ok(output.subarray(0, offset).equals(records.subarray(0, offset)));
  assert.ok(output.subarray(offset).equals(records.subarray(offset + 16)));
  console.log('Disk export: all ' + (n - 1) + ' untouched records are byte-identical');
}

async function checkLarge(page) {
  const total = 2 ** 26;
  const header = n => 'VERSION 0.7\nFIELDS x y z intensity\nSIZE 4 4 4 4\nTYPE F F F U\nCOUNT 1 1 1 1\n' +
    `WIDTH ${n}\nHEIGHT 1\nPOINTS ${n}\nDATA binary\n`;
  const marker = id => record(id).subarray(0, 16);
  await page.evaluate(({ head, markers }) => {
    // Reject accidental whole-file reads and downloads before allocating a GiB.
    const guard = blob => { if (blob.size > 9 * 1024 ** 2) throw Error('Excessive edit I/O'); };
    const read = Blob.prototype.arrayBuffer, load = FileReader.prototype.readAsArrayBuffer;
    Blob.prototype.arrayBuffer = function () { guard(this); return read.call(this); };
    FileReader.prototype.readAsArrayBuffer = function (blob) { guard(blob); return load.call(this, blob); };
    const url = URL.createObjectURL;
    URL.createObjectURL = blob => {
      guard(blob);
      // The edit worker has its own Blob prototypes and reads the source
      // prefix itself. A large payload must never be materialized there.
      const guardWorker = `const readBlob = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = function() {
          if (this.size > 65536) throw Error('Worker attempted a whole-file read');
          return readBlob.call(this);
        };\n`;
      return url.call(URL, blob.type === 'text/javascript'
        ? new Blob([guardWorker, blob], { type: blob.type }) : blob);
    };
    const grid = new DataView(new ArrayBuffer(1024 ** 2));
    for (let i = 0; i < 65536; i++) {
      grid.setFloat32(i * 16, i % 256, true);
      grid.setFloat32(i * 16 + 4, i >> 8, true);
    }
    const data = new Blob(Array(1024).fill(new Blob([grid])));
    const [second, previous, last] = markers.map(bytes => new Uint8Array(bytes));
    const file = new File([head, data.slice(0, 16), second, data.slice(32, -32), previous, last], 'large.pcd');
    if (file.size !== head.length + 1024 ** 3) throw Error('Wrong fixture size');
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const input = document.querySelector('#file');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, { head: header(total), markers: [2, 91, 92].map(id => Array.from(marker(id))) });
  const count = async n => {
    await page.waitForFunction(n => scene?.info.points === n || !document.querySelector('#notice').hidden, n);
    assert.ok(await page.isHidden('#notice'), await page.textContent('#notice'));
    assert.ok((await page.innerText('#summary')).includes(`${n.toLocaleString('en-US')} 点`));
  };
  const locate = async (point, id) => {
    await page.fill('#point-number', String(point));
    await page.click('#locate-point');
    await page.locator('#selection').filter({ hasText: `第 ${point.toLocaleString('en-US')} 点` }).waitFor();
    await page.locator('#point-number:enabled').waitFor();
    assert.deepEqual(await page.locator('#values dd').allTextContents(), [String(id), '0', '0', String(4294967295 - id)]);
  };
  await count(total);
  await locate(total, 92);
  await page.click('#edit-delete');
  await count(total - 1);
  await locate(total - 1, 91);
  await page.click('#edit-undo');
  await count(total);
  await locate(total, 92);
  // The worker guard rejects reads over 64 KiB. Three tiny on-disk files
  // would expand to 128 MiB plus one record. Reject the batch before any
  // payload read, even if the last file is the one that exceeds the limit.
  // LZF: one zero, then distance-one matches of 264 bytes and a 63-byte tail.
  const repeat = Math.floor((2 ** 26 - 1) / 264);
  const compressed = Buffer.concat([Buffer.from([0, 0]),
    Buffer.alloc(repeat * 3, Buffer.from([224, 255, 0])), Buffer.from([224, 54, 0])]);
  const sizes = Buffer.alloc(8);
  sizes.writeUInt32LE(compressed.length);
  sizes.writeUInt32LE(2 ** 26, 4);
  const pair = ['first.pcd', 'second.pcd'].map(name => ({ name, mimeType: 'application/octet-stream',
    buffer: Buffer.concat([Buffer.from(header(2 ** 22).replace('DATA binary', 'DATA binary_compressed')),
      sizes, compressed]) }));
  const over = { name: 'over.pcd', mimeType: 'application/octet-stream',
    buffer: Buffer.concat([Buffer.from(header(1)), marker(93)]) };
  await page.locator('#edit-append').setInputFiles([...pair, over]);
  await page.locator('#notice').waitFor();
  assert.match(await page.textContent('#notice'), /解码后.*128 MiB/);
  assert.equal(await page.evaluate(() => scene.info.points), total);
  assert.ok(await page.isDisabled('#edit-undo'));
  assert.ok(await page.isEnabled('#edit-redo'));
  // Exactly 128 MiB is allowed to proceed to the guarded payload read.
  await page.locator('#edit-append').setInputFiles(pair);
  await page.locator('#notice').filter({ hasText: 'Worker attempted a whole-file read' }).waitFor();
  await page.locator('#edit-append').setInputFiles({ name: 'one.pcd', mimeType: 'application/octet-stream',
    buffer: Buffer.concat([Buffer.from(header(1)), marker(93)]) });
  await count(total + 1);
  await locate(total + 1, 93);
  await locate(2, 2);
  await page.click('#edit-keep');
  await count(1);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#edit-save')]);
  const path = await download.path();
  assert.ok((await fs.stat(path)).size < 65536);
  const bytes = await fs.readFile(path);
  const start = bytes.indexOf('DATA binary\n');
  assert.ok(start > 0);
  assert.match(bytes.toString('ascii', 0, start), /^POINTS 1$/m);
  assert.deepEqual(bytes.subarray(start + 'DATA binary\n'.length), marker(2));
  console.log('1 GiB binary edits: remove and restore last point, append, locate, export just the second record');
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', async dialog => {
      if (!dialog.message().includes('请确认下载成功')) errors.push(dialog.message());
      await dialog.accept();
    });
    page.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
    await page.goto(pathToFileURL(artifact).href);
    await page.locator('#summary').filter({ hasText: '显示 4,972' }).waitFor();
    await check(page);
    if (process.env.VIEWER_EDIT_FILE) await checkDisk(page, process.env.VIEWER_EDIT_FILE);
    await checkLarge(page);
    assert.deepEqual(errors, []);
    console.log('Offline edits: multi-select, delete, keep, undo/redo, atomic append, exact records and source preservation');
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
