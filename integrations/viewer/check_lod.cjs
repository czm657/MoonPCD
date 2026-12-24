'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const build = path.resolve(process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html'));
const stage = process.env.LOD_REPORT;
const compareDetail = !process.env.LOD_BASELINE || process.env.LOD_COMPARE_DETAIL === '1';
const pageErrors = new WeakMap();
const stride = 128;
const template = (count, schema) => Buffer.from(
  `VERSION 0.7\n${schema}\nWIDTH ${count}\nHEIGHT 1\nVIEWPOINT 2.5 -3 7 1 0 0 0\nPOINTS ${count}\nDATA binary\n`);
const plateHead = n => template(n, 'FIELDS x y z id stamp payload\nSIZE 4 4 4 4 8 1\n' +
  'TYPE F F F U F U\nCOUNT 1 1 1 1 1 104');
const supported = (x, y) => x * x + y * y <= .94 ** 2 &&
  !(Math.abs(x - .055) < .028 && y > -.39 && y < .38);

function position(id) {
  const j = Math.imul(id, 567403) & (2 ** 20 - 1);
  const x = (j % 1024 - 511.5) / 520;
  const y = (Math.floor(j / 1024) - 511.5) / 520;
  return supported(x, y) ? [Math.fround(x), Math.fround(y)] : [Math.fround(.84), 0];
}

function makePlate(destination, points) {
  const fd = fs.openSync(destination, 'wx');
  const block = Buffer.alloc(8192 * stride, 165);
  try {
    fs.writeSync(fd, plateHead(points));
    for (let first = 0; first < points; first += 8192) {
      const n = Math.min(8192, points - first);
      for (let i = 0, offset = 0; i < n; i++, offset += stride) {
        const id = first + i;
        const [x, y] = position(id);
        block.writeFloatLE(x, offset);
        block.writeFloatLE(y, offset + 4);
        block.writeFloatLE(-0, offset + 8);
        block.writeUInt32LE(id, offset + 12);
        block.writeDoubleLE(1 + (id % 5) * Number.EPSILON, offset + 16);
      }
      fs.writeSync(fd, block, 0, n * stride);
    }
  } finally { fs.closeSync(fd); }
}

function crossedBlocks(points, region) {
  const capacity = 8192;
  let crossed = 0;
  for (let start = 0; start < points; start += capacity) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = start; i < Math.min(points, start + capacity); i++) {
      const [x, y] = position(i);
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    if (minX <= region.x1 && maxX >= region.x0 && minY <= region.y1 && maxY >= region.y0) crossed++;
  }
  return { crossed, blocks: Math.ceil(points / capacity), bytes: Math.min(points, crossed * capacity) * stride };
}

async function upload(page, file, n) {
  await page.locator('#file').setInputFiles(file);
  await page.waitForFunction(n => (scene?.info.points === n && !editor.inputBusy()) ||
    !document.querySelector('#notice').hidden, n, { timeout: 90000 });
  assert.ok(await page.isHidden('#notice'), await page.textContent('#notice'));
}

async function ready(page) {
  await page.locator('#lod-enable').check();
  await page.waitForFunction(() => scene.lod || document.querySelector('#lod-status').textContent.includes('未应用'),
    null, { timeout: 180000 });
  assert.ok(await page.evaluate(() => Boolean(scene.lod)), await page.textContent('#lod-status'));
}

async function pose(page, zoom, adapt, yaw = 0, pitch = Math.PI / 2) {
  return page.evaluate(async ({ zoom, adapt, yaw, pitch }) => {
    const before = scene.lod?.viewId;
    const changed = view.zoom !== zoom || view.yaw !== yaw || view.pitch !== pitch;
    const t = performance.now();
    view = { yaw, pitch, zoom };
    schedule();
    if (adapt && changed) {
      const deadline = t + 15000;
      while (scene.lod?.viewId === before && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 12));
      }
      if (!scene.lod || scene.lod.viewId === before) {
        throw Error('LOD view update did not arrive: ' + document.querySelector('#lod-status').textContent);
      }
    }
    await new Promise(resolve => requestAnimationFrame(resolve));
    return Math.round(performance.now() - t);
  }, { zoom, adapt, yaw, pitch });
}

async function pixels(page, synthetic, label, fixed = false) {
  const data = await page.evaluate(({ synthetic, image, fixed }) => {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!depthRenderer || renderMode.value !== 'depth') throw Error('Comparison requires the WebGL depth renderer.');
    const reference = projection(w, h);
    for (const point of scene.points) reference(point.coord, point);
    const points = fixed ? scene.points.map(point => ({ ...point, sizeFactor: 1, coreFactor: 0 })) : scene.points;
    const layer = depthRenderer.draw(points, w, h, 1, 2.4, 0, false, view, false, false);
    const output = document.createElement('canvas');
    output.width = w;
    output.height = h;
    const ctx = output.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(layer, 0, 0);
    const frame = ctx.getImageData(0, 0, w, h);
    let visible = 0, covered = 0, inside = 0, holes = 0, spill = 0, cutout = 0, cutoutCovered = 0;
    // The shuffle visits each 1024² grid cell once per 128 MiB. A shorter
    // prefix contains genuine diagonal gaps. Check those against the input
    // permutation, independently of the samples returned by the viewer.
    const sparse = synthetic && view.zoom === 5 && scene.info.points < 2 ** 20
      ? new Uint8Array(2 ** 20) : null;
    if (sparse) for (let i = 0; i < scene.info.points; i++) sparse[Math.imul(i, 567403) & 1048575] = 1;
    let emptyBand = 0, bandCovered = 0;
    const scale = Math.min(w * .36, h * .60) * view.zoom;
    const { center, magnitude, span } = scene.normal;
    for (const p of scene.points) {
      if (p.sx >= 0 && p.sx < w && p.sy >= 0 && p.sy < h) visible++;
    }
    for (let py = 0, index = 0; py < h; py++) for (let px = 0; px < w; px++, index += 4) {
      const hit = frame.data[index + 3] > 127;
      covered += hit ? 1 : 0;
      if (synthetic) {
        const x = ((px + .5 - w * .5) / scale * span / 2 + center[0]) * magnitude;
        const y = ((py + .5 - h * .48) / scale * span / 2 + center[1]) * magnitude;
        const inCut = Math.abs(x - .055) < .028 && y > -.39 && y < .38;
        const expected = x * x + y * y <= .94 ** 2 && !inCut;
        if (expected) { inside++; if (!hit) holes++; }
        else if (hit) spill++;
        if (inCut) { cutout++; if (hit) cutoutCovered++; }
        if (sparse && expected) {
          const j = Math.round(x * 520 + 511.5) + 1024 * Math.round(y * 520 + 511.5);
          let any = false;
          for (let k = j - 1024; k <= j + 1024; k += 1024) {
            if (sparse[k - 1] || sparse[k] || sparse[k + 1]) any = true;
          }
          if (!any) { emptyBand++; if (hit) bandCovered++; }
        }
      }
      if (image) {
        if (synthetic || !hit) {
          frame.data[index] = hit ? 231 : 26;
          frame.data[index + 1] = hit ? 232 : 24;
          frame.data[index + 2] = hit ? 212 : 22;
        }
        frame.data[index + 3] = 255;
      }
    }
    let ratio = null;
    if (image) {
      ctx.putImageData(frame, 0, 0);
      ratio = output.toDataURL().split(',')[1];
    }
    return { w, h, normal: scene.normal, source: scene.info.points, visible, covered, inside,
      holes, spill, cutout, cutoutCovered, emptyBand, bandCovered, preview: scene.info.count, bytes: scene.data.byteLength,
      lod: scene.lod ?? null, image: ratio };
  }, { synthetic, image: Boolean(stage && label), fixed });
  if (data.image) fs.writeFileSync(path.join(stage, label + '.png'), Buffer.from(data.image, 'base64'));
  delete data.image;
  return data;
}

async function checkExact(page) {
  await page.evaluate(() => {
    let previous = -1;
    for (let i = 0; i < scene.info.count; i++) {
      const offset = i * scene.info.stride, id = scene.info.indexes[i];
      const j = Math.imul(id, 567403) & (2 ** 20 - 1);
      let x = (j % 1024 - 511.5) / 520, y = (Math.floor(j / 1024) - 511.5) / 520;
      if (x * x + y * y > .94 ** 2 || Math.abs(x - .055) < .028 && y > -.39 && y < .38) {
        x = .84; y = 0;
      }
      if (id <= previous || scene.data.getUint32(offset + 12, true) !== id ||
          scene.data.getFloat32(offset, true) !== Math.fround(x) ||
          scene.data.getFloat32(offset + 4, true) !== Math.fround(y) ||
          !Object.is(scene.data.getFloat32(offset + 8, true), -0) ||
          scene.data.getFloat64(offset + 16, true) !== 1 + (id % 5) * Number.EPSILON) {
        throw Error('Unexpected output row ' + id);
      }
      for (let j = 24; j < 128; j++) if (scene.data.getUint8(offset + j) !== 165) {
        throw Error('Custom payload changed at record ' + id);
      }
      previous = id;
    }
  });
}

async function viewPage(browser, artifact) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 }, deviceScaleFactor: 1, offline: true });
  const errors = [];
  pageErrors.set(page, errors);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(pathToFileURL(path.resolve(artifact)).href);
  await page.waitForFunction(() => scene?.info.points && !editor.inputBusy());
  await page.addStyleTag({ content: '#canvas { width: 800px; height: 520px }' });
  await page.selectOption('#render-mode', 'depth');
  await page.uncheck('#surfels', { force: true });
  await page.uncheck('#surface-light', { force: true });
  return page;
}

async function workerHeap(browser) {
  const session = await browser.newBrowserCDPSession();
  let id;
  try {
    const { targetInfos } = await session.send('Target.getTargets');
    const workers = targetInfos.filter(target => target.type === 'worker' && target.url.startsWith('blob:'));
    if (workers.length !== 1) return { available: false, targets: workers.length };
    id = (await session.send('Target.attachToTarget', { targetId: workers[0].targetId, flatten: false })).sessionId;
    const reply = new Promise(resolve => {
      const timeout = setTimeout(() => resolve({ available: false, reason: 'CDP worker reply timed out' }), 2000);
      session.on('Target.receivedMessageFromTarget', message => {
        if (message.sessionId !== id) return;
        const parsed = JSON.parse(message.message);
        if (parsed.id === 1) {
          clearTimeout(timeout);
          resolve(parsed.result || { available: false, reason: parsed.error?.message });
        }
      });
    });
    await session.send('Target.sendMessageToTarget', { sessionId: id,
      message: JSON.stringify({ id: 1, method: 'Runtime.getHeapUsage' }) });
    return await reply;
  } catch (error) {
    return { available: false, reason: error.message.split('\n')[0] };
  } finally {
    if (id) await session.send('Target.detachFromTarget', { sessionId: id }).catch(() => {});
    await session.detach();
  }
}

async function compare(browser, reference, file, n, label, synthetic, angles = [.48, .73]) {
  const pages = [await viewPage(browser, reference), await viewPage(browser, build)];
  try {
    const out = [];
    for (const [i, page] of pages.entries()) {
      const cdp = await page.context().newCDPSession(page);
      const start = performance.now();
      await upload(page, file, n);
      const overviewMs = Math.round(performance.now() - start);
      const info = await page.evaluate(() => ({ range: Boolean(scene.range), bytes: scene.data.byteLength }));
      const previewReadBytes = info.range ? info.bytes + 65536 : fs.statSync(file).size;
      const poseArgs = synthetic ? [0, Math.PI / 2] : angles;
      if (!synthetic) assert.equal(await page.inputValue('#field'), 'rgb');
      await pose(page, 1, false, ...poseArgs);
      const fast = await cdp.send('Runtime.getHeapUsage');
      await page.evaluate(async () => { if (window.gc) { window.gc(); await Promise.resolve(); } });
      const startDetail = performance.now();
      const detail = Boolean(i) || compareDetail;
      // Isolate the footprint toggle from optional close-up source sampling.
      await page.evaluate(() => {
        const toggle = document.getElementById('lod-refine');
        if (toggle) toggle.checked = false;
      });
      if (detail) await ready(page);
      if (i && synthetic) {
        assert.equal(await page.evaluate(() => scene.lod.cacheBytes), 0, 'Large files must not be copied into the close-up cache');
        assert.ok(await page.isVisible('#lod-refine'));
        assert.ok(!(await page.isChecked('#lod-refine')), 'Disk reads require the close-up toggle');
        assert.equal(await page.evaluate(() => scene.lod.extraReadBytes), 0);
      }
      if (!i && !process.env.LOD_BASELINE) {
        await page.uncheck('#lod-coverage');
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      }
      const firstDetailMs = detail ? Math.round(performance.now() - startDetail) : null;
      const wide = await pixels(page, synthetic, label + (i ? '-LOD-概览' : '-基线-概览'));
      const fixedSizeLOD = i && synthetic ? await pixels(page, true, null, true) : null;
      const ms = [];
      for (const zoom of [5, 1, 5, 1, 5]) ms.push(await pose(page, zoom, detail, ...poseArgs));
      const near = await pixels(page, synthetic, label + (i ? '-LOD-放大' : '-基线-放大'));
      const after = await cdp.send('Runtime.getHeapUsage');
      const backgroundHeap = detail ? await workerHeap(browser) : null;
      if (synthetic) await checkExact(page);
      if (i && compareDetail) {
        const original = await page.evaluate(() => Array.from(scene.info.indexes));
        const toggle = page.locator('#lod-coverage');
        assert.ok(await toggle.isChecked());
        await toggle.uncheck();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
        const raw = await pixels(page, synthetic);
        assert.equal(raw.covered, out[0].near.covered, 'Switching off must restore the previous rasterization');
        assert.deepEqual(await page.evaluate(() => Array.from(scene.info.indexes)), original);
        await toggle.check();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
        assert.equal((await pixels(page, synthetic)).covered, near.covered);
      }
      assert.deepEqual(pageErrors.get(page), []);
      out.push({ overviewMs, firstDetailMs, updateMs: ms, mainOverviewHeap: fast.usedSize,
        mainDetailHeap: after.usedSize, backgroundHeap, previewReadBytes, wide, near, fixedSizeLOD });
      await cdp.detach();
    }
    assert.deepEqual(out[0].near.normal, out[1].near.normal);
    assert.equal(out[0].near.w, out[1].near.w);
    assert.equal(out[0].near.h, out[1].near.h);
    if (compareDetail) {
      for (const pose of ['wide', 'near']) {
        assert.equal(out[1][pose].visible, out[0][pose].visible);
        assert.equal(out[1][pose].lod.readBytes, out[0][pose].lod.readBytes);
      }
      const ids = await Promise.all(pages.map(p => p.evaluate(() => Array.from(scene.info.indexes))));
      assert.deepEqual(ids[1], ids[0], 'Coverage must not swap in different source points');
    }
    if (synthetic) {
      if (compareDetail) {
        if (n >= 2 ** 20) {
          assert.ok(out[1].near.holes < out[0].near.holes / 2, 'At least halve interior gaps on the zoomed plate');
        } else {
          if (n === 68 * 8192) assert.ok(out[1].near.emptyBand > 0, 'Expected unsampled bands');
          assert.equal(out[1].near.bandCovered, 0, 'Do not paint across empty 3 × 3 source neighborhoods');
        }
        assert.ok(out[1].near.cutoutCovered <= out[0].near.cutoutCovered, 'Keep the zoomed slit open');
        assert.ok(out[1].wide.cutoutCovered <= out[0].wide.cutoutCovered, 'Keep the overview slit open');
        assert.ok(out[1].wide.spill <= out[0].wide.spill,
          'Silhouette bleed increased from ' + out[0].wide.spill + ' to ' + out[1].wide.spill);
      } else {
        assert.ok(out[1].near.visible > out[0].near.visible, 'viewport should contain more actual samples at zoom 5');
      }
      assert.ok(out[1].near.holes < out[0].near.holes, 'projected gaps should decrease at zoom 5');
      assert.ok(out[1].wide.spill < out[1].fixedSizeLOD.spill, 'bounded point size should reduce spill at wide view');
      const { w, h, normal } = out[0].near;
      const scale = Math.min(w * .36, h * .60) * 5;
      const d = (pixels, axis) => (pixels / scale * normal.span / 2 + normal.center[axis]) * normal.magnitude;
      out.push({ pointOrderAabbs: crossedBlocks(n, {
        x0: d(-w / 2, 0), x1: d(w / 2, 0), y0: d(-h * .48, 1), y1: d(h * .52, 1),
      }) });
    }
    return out;
  } finally { await Promise.all(pages.map(page => page.close())); }
}

function tiny(name, left) {
  const n = 60000;
  const head = template(n, 'FIELDS x y z id\nSIZE 4 4 4 4\nTYPE F F F U');
  const bytes = Buffer.alloc(n * 16);
  for (let i = 0; i < n; i++) {
    bytes.writeFloatLE(i < 2 ? left : 4, i * 16);
    bytes.writeUInt32LE(i, i * 16 + 12);
  }
  return { name, mimeType: 'application/octet-stream', buffer: Buffer.concat([head, bytes]) };
}

async function checkRefinement(browser) {
  const page = await viewPage(browser, build);
  try {
    // A compact cloud with repeated voxels and misaligned mixed types.
    // Include a non-finite point, two anchors and a dense central patch.
    const n = 72000, stride = 19;
    const header = template(n, 'FIELDS label z x y id\nSIZE 1 2 8 4 4\nTYPE U I F F U');
    const records = Buffer.alloc(n * stride);
    for (let i = 0; i < n; i++) {
      const j = i * stride;
      records.writeUInt8(i % 251, j);
      records.writeInt16LE(0, j + 1);
      const anchor = i < 16 ? -1 : 1;
      records.writeDoubleLE(i === 32 ? NaN : i < 32 ? anchor : (i % 64 - 32) / 512, j + 3);
      records.writeFloatLE(i < 32 ? anchor : (Math.floor(i / 64) % 64 - 32) / 512, j + 11);
      records.writeUInt32LE(i, j + 15);
    }
    await upload(page, { name: 'patch.pcd', mimeType: 'application/octet-stream',
      buffer: Buffer.concat([header, records]) }, n);
    await pose(page, 1, false);
    await ready(page);
    assert.ok(await page.isVisible('#lod-refine'));
    assert.ok(await page.isChecked('#lod-refine'));
    assert.equal(await page.evaluate(() => scene.lod.added), 0);
    const snapshot = () => page.evaluate(() => {
      let binary = '';
      const bytes = new Uint8Array(scene.data.buffer, scene.data.byteOffset, scene.data.byteLength);
      for (let j = 0; j < bytes.length; j += 16384) {
        binary += String.fromCharCode(...bytes.subarray(j, j + 16384));
      }
      return { ids: Array.from(scene.info.indexes), read: scene.lod.readBytes, added: scene.lod.added,
        cached: scene.lod.cacheBytes, bytes: btoa(binary) };
    });
    await pose(page, 5, true);
    const full = await snapshot();
    assert.equal(full.cached, records.length);
    assert.equal(full.ids.length, 65000);
    assert.ok(full.added > 0);
    assert.ok(full.ids.every((id, i) => id >= 33 && id < n && (!i || full.ids[i - 1] < id)));
    const output = Buffer.from(full.bytes, 'base64');
    assert.equal(output.length, stride * full.ids.length);
    for (const [i, id] of full.ids.entries()) {
      assert.ok(output.subarray(i * stride, (i + 1) * stride)
        .equals(records.subarray(id * stride, (id + 1) * stride)), 'Changed row ' + id);
    }
    await page.uncheck('#lod-refine');
    await page.waitForFunction(() => scene.lod.added === 0);
    const basic = await snapshot();
    const kept = new Set(full.ids);
    assert.ok(basic.ids.every(id => kept.has(id)));
    assert.equal(full.added, full.ids.length - basic.ids.length);
    assert.equal(basic.read, full.read);
    await page.check('#lod-refine');
    await page.waitForFunction(() => scene.lod.added > 0);
    assert.deepEqual(await page.evaluate(() => Array.from(scene.info.indexes)), full.ids);
    await page.uncheck('#lod-enable');
    assert.ok(await page.isHidden('#lod-refine'));
    assert.deepEqual(pageErrors.get(page), []);
    console.log('Close-up: mixed-field records, original representatives, NaN exclusion, deterministic toggle and read budget passed');
  } finally { await page.close(); }
}

async function editAndCancel(browser) {
  const page = await viewPage(browser, build);
  try {
    const first = tiny('same-name.pcd', -4);
    await upload(page, first, 60000);
    await ready(page);
    const where = await page.evaluate(() => {
      const point = scene.points.find(p => scene.info.indexes[p.i] === 0);
      const hit = projection(canvas.clientWidth, canvas.clientHeight)(point.coord);
      return { x: hit.sx, y: hit.sy };
    });
    await page.locator('#canvas').click({ position: where });
    assert.match(await page.textContent('#selection'), /第 1 点/);
    assert.deepEqual(await page.locator('#values dd').allTextContents(), ['-4', '0', '0', '0']);
    await page.selectOption('#edit-scope', 'all');
    const canvas = page.locator('#canvas');
    const { x, y } = await canvas.boundingBox();
    await page.mouse.move(x + where.x - 8, y + where.y - 8);
    await page.mouse.down();
    await page.mouse.move(x + where.x + 8, y + where.y + 8);
    await page.mouse.up();
    await page.locator('#edit-count').filter({ hasText: '全量命中 2 / 60,000' }).waitFor();
    page.once('dialog', dialog => dialog.accept());
    await page.click('#edit-keep');
    await page.waitForFunction(() => scene.info.points === 2 && !editor.inputBusy());
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#edit-save')]);
    const output = fs.readFileSync(await download.path());
    const marker = 'DATA binary\n';
    assert.deepEqual(output.subarray(output.indexOf(marker) + marker.length),
      first.buffer.subarray(first.buffer.indexOf(marker) + marker.length,
        first.buffer.indexOf(marker) + marker.length + 32));
    await page.click('#edit-undo');
    await page.waitForFunction(() => scene.info.points === 60000 && !editor.inputBusy());

    await page.evaluate(() => {
      window.originalObjectURL = URL.createObjectURL;
      const delay = `const read = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = async function() {
          await new Promise(resolve => setTimeout(resolve, 250));
          return read.call(this);
        };\n`;
      URL.createObjectURL = blob => window.originalObjectURL.call(URL, blob.type === 'text/javascript'
        ? new Blob([delay, blob], { type: blob.type }) : blob);
    });
    await page.locator('#lod-enable').check();
    await page.locator('#lod-enable').uncheck();
    assert.equal(await page.evaluate(() => scene.lod), undefined);
    await page.locator('#lod-enable').check();
    await upload(page, tiny('same-name.pcd', -2), 60000);
    await page.evaluate(() => { URL.createObjectURL = window.originalObjectURL; });
    await ready(page);
    assert.equal(await page.evaluate(() => scene.data.getFloat32(0, true)), -2);
    await page.locator('#lod-enable').uncheck();
    await page.evaluate(() => {
      const original = URL.createObjectURL;
      const short = `const read = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = function() {
          return read.call(this.size > 65536 ? this.slice(0, -1) : this);
        };\n`;
      URL.createObjectURL = blob => original.call(URL, blob.type === 'text/javascript'
        ? new Blob([short, blob], { type: blob.type }) : blob);
    });
    await page.locator('#lod-enable').check();
    await page.locator('#lod-status').filter({ hasText: '短读' }).waitFor();
    assert.equal(await page.evaluate(() => scene.info.count), 30000);
    await page.evaluate(() => { URL.createObjectURL = window.originalObjectURL; });
    await ready(page);
    await pose(page, 2, true, -.6, .2);
    await pose(page, 4, true, .04, 1.2);
    await page.evaluate(async () => {
      view = { yaw: .8, pitch: .4, zoom: 3 }; schedule();
      await new Promise(resolve => setTimeout(resolve, 130));
      view = { yaw: -.3, pitch: 1, zoom: 2 }; schedule();
    });
    await page.waitForFunction(() => scene.lod?.camera.yaw === -.3 && scene.lod.camera.zoom === 2);
    const beforeResize = await page.evaluate(() => {
      canvas.style.width = '740px';
      return scene.lod.viewId;
    });
    await page.waitForFunction(id => scene.lod.viewId > id, beforeResize);
    await page.click('#edit-filter');
    await page.selectOption('#filter-field', { label: 'id' });
    await page.fill('#filter-lower', '0');
    await page.fill('#filter-upper', '1');
    await page.click('#filter-form button[type=submit]');
    await page.locator('#edit-count').filter({ hasText: '全量可保留 2 / 60,000' }).waitFor();
    page.once('dialog', dialog => dialog.accept());
    await page.click('#edit-keep');
    await page.waitForFunction(() => scene.info.points === 2 && !editor.inputBusy());
    assert.deepEqual(pageErrors.get(page), []);
    console.log('LOD: exact GPU picking, full keep/undo/download and range filter, cancellation, same-name switch, stale view rejection, viewport resize, short-read and retry');
  } finally { await page.close(); }
}

async function checkMixedAxes(browser) {
  const page = await viewPage(browser, build);
  const mixedStride = 31;
  const points = 5;
  const records = Buffer.alloc(points * mixedStride);
  const header = template(points, 'FIELDS z flag x y feature\nSIZE 4 1 8 2 8\n' +
    'TYPE U U F I F\nCOUNT 1 1 1 1 2');
  for (let i = 0; i < points; i++) {
    const offset = i * mixedStride;
    records.writeUInt32LE(0xffffffff - 128 * i, offset);
    records.writeUInt8(255 - i, offset + 4);
    records.writeDoubleLE([-0, NaN, 4.000000000000001, -7.125, 8.75][i], offset + 5);
    records.writeInt16LE(200 * i - 32768, offset + 13);
    records.writeDoubleLE(-0, offset + 15);
    records.writeBigUInt64LE(0x7ff0000000000042n + BigInt(i), offset + 23);
  }
  try {
    await upload(page, { name: 'mixed-axes.pcd', mimeType: 'application/octet-stream',
      buffer: Buffer.concat([header, records]) }, points);
    await pose(page, .5, false);
    await ready(page);
    const actual = await page.evaluate(() => ({
      indexes: Array.from(scene.info.indexes),
      bytes: Array.from(new Uint8Array(scene.data.buffer, scene.data.byteOffset, scene.data.byteLength)),
      samples: scene.lod.samples,
    }));
    const indexes = [0, 2, 3, 4];
    assert.equal(actual.samples, indexes.length);
    assert.deepEqual(actual.indexes, indexes);
    assert.deepEqual(Buffer.from(actual.bytes), Buffer.concat(indexes.map(i =>
      records.subarray(i * mixedStride, (i + 1) * mixedStride))));
    assert.deepEqual(pageErrors.get(page), []);
  } finally { await page.close(); }
}

(async () => {
  const reference = process.env.LOD_BASELINE || build;
  if (stage) fs.mkdirSync(stage, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moonpcd-lod-'));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args: ['--enable-unsafe-swiftshader', '--js-flags=--expose-gc'] });
  try {
    await checkMixedAxes(browser);
    await checkRefinement(browser);
    if (process.env.LOD_QUICK) {
      await editAndCancel(browser);
      return;
    }
    const mib = Number(process.env.LOD_MIB || 68);
    const n = mib * 1024 ** 2 / stride;
    const fixture = path.join(tmp, 'shuffled-plate.pcd');
    makePlate(fixture, n);
    const result = { synthetic: await compare(browser, reference, fixture, n, '合成板', true) };
    console.log('Synthetic: ' + JSON.stringify(result.synthetic));
    if (process.env.LOD_PUBLIC) {
      result.public = await compare(browser, reference, process.env.LOD_PUBLIC, 299090, '公开蕨叶', false);
      console.log('Public: ' + JSON.stringify(result.public));
    }
    if (process.env.LOD_WALL) {
      result.wall = await compare(browser, reference, process.env.LOD_WALL, 474444, '城堡石墙', false, [3.07, .27]);
      console.log('Wall: ' + JSON.stringify(result.wall));
    }
    await editAndCancel(browser);
    if (stage) fs.writeFileSync(path.join(stage, '同视角原始记录.json'), JSON.stringify(result, null, 2));
  } finally {
    await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
