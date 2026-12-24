'use strict';

// Offline integration test. Use LOD_VIEWER to target a separate HTML build.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const build = path.resolve(process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html'));
const report = path.resolve(process.env.LOD_REPORT || path.join(__dirname, '../../_build/phase11-test'));
const MiB = 1024 ** 2;
const points = 850013, stride = 84;
const cloudHeader = count => Buffer.from([
  'VERSION 0.7', 'FIELDS label z y x id stamp payload', 'SIZE 1 4 4 8 4 8 1',
  'TYPE U F F F U F U', 'COUNT 1 1 1 1 1 1 55', 'WIDTH ' + count, 'HEIGHT 1',
  'VIEWPOINT 2 -3 7 1 0 0 0', 'POINTS ' + count, 'DATA binary', '',
].join('\n'));
const header = cloudHeader(points);

function makeCloud() {
  const file = Buffer.alloc(header.length + points * stride);
  header.copy(file);
  for (let id = 0, pos = header.length; id < points; id++, pos += stride) {
    // Permute a 1024² grid into a small central patch, with dense stripes
    // that move in/out of the viewport on a quarter turn. The first two
    // records pin the range preview and the tree to the same [-1,1] box.
    const j = Math.imul(id, 567403) & 1048575;
    let x = (j % 1024 - 511.5) / 4096, y = ((j >> 10) - 511.5) / 4096;
    if (id % 32 < 2) x = y = id % 2 ? 1 : -1;
    else if (id % 8 === 2) x = .22 + x / 4;
    else if (id % 8 === 3) y = .22 + y / 4;
    if (id % 997 === 73) x = NaN;
    file[pos] = id % 251;
    file.writeFloatLE(-0, pos + 1);
    file.writeFloatLE(y, pos + 5);
    file.writeDoubleLE(x, pos + 9);
    file.writeUInt32LE(id, pos + 17);
    file.writeDoubleLE(1 + id * Number.EPSILON, pos + 21);
    for (let k = 29; k < stride; k++) file[pos + k] = (j + k * 37) & 255;
  }
  return file;
}

async function open(page, file, count) {
  await page.locator('#file').setInputFiles(file);
  await page.waitForFunction(n => (scene?.info.points === n && !editor.inputBusy()) ||
    !document.querySelector('#notice').hidden, count, { timeout: 90000 });
  assert.ok(await page.isHidden('#notice'), await page.textContent('#notice'));
}

async function enable(page) {
  const [worker] = await Promise.all([page.waitForEvent('worker'), page.check('#lod-enable')]);
  await page.waitForFunction(() => scene.lod || document.querySelector('#lod-status').textContent.includes('未应用'),
    null, { timeout: 180000 });
  assert.ok(await page.evaluate(() => Boolean(scene.lod)), await page.textContent('#lod-status'));
  assert.ok(await page.isVisible('#lod-refine'), 'Large binary files should offer on-demand refinement');
  assert.equal(await page.isChecked('#lod-refine'), false, 'Disk reads must be opt-in');
  // Instrument only the post-build reads. Leave the original File and its
  // bytes intact, including during the two full passes used for indexing.
  await probeReads(worker);
  return worker;
}

async function probeReads(worker) {
  await worker.evaluate(() => {
    self.probe = { ranges: [], short: false };
    const slice = File.prototype.slice;
    File.prototype.slice = function(start, ...rest) {
      const blob = slice.call(this, start, ...rest);
      const read = blob.arrayBuffer.bind(blob);
      blob.arrayBuffer = async () => {
        const bytes = await read();
        self.probe.ranges.push([start, bytes.byteLength]);
        if (self.probe.pause) await self.probe.pause();
        if (self.probe.short) {
          self.probe.short = false;
          return bytes.slice(0, -1);
        }
        return bytes;
      };
      return blob;
    };
  });
}

async function checkCachedBuild(page, file) {
  // Two blocks, with a partial last block and unaligned mixed-type fields.
  const count = 72007, head = cloudHeader(count), size = count * stride;
  const buffer = Buffer.concat([head, file.subarray(header.length, header.length + size)]);
  await open(page, { name: 'cached.pcd', mimeType: 'application/octet-stream', buffer }, count);
  // Hold the first message until the worker can observe every actual read.
  await page.evaluate(() => {
    view = { yaw: 0, pitch: Math.PI / 2, zoom: 5 };
    schedule();
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(...args) {
      if (!args[0]?.file) return send.apply(this, args);
      Worker.prototype.postMessage = send;
      // Inspect the actual dispatch boundary, independent of the machine's speed.
      let sent = 0;
      this.postMessage = function(message, ...rest) {
        if (message.camera) sent++;
        return send.call(this, message, ...rest);
      };
      this.addEventListener('message', ({ data }) => {
        if (data.kind === 'ready') {
          window.viewsAtReady = sent;
          delete this.postMessage;
        }
      });
      window.startCachedBuild = () => {
        delete window.startCachedBuild;
        send.apply(this, args);
      };
    };
  });
  const [worker] = await Promise.all([page.waitForEvent('worker'), page.check('#lod-enable')]);
  await probeReads(worker);
  await page.evaluate(() => window.startCachedBuild());
  await page.waitForFunction(() => scene.lod || document.querySelector('#lod-status').textContent.includes('未应用'));
  assert.ok(await page.evaluate(() => Boolean(scene.lod)), await page.textContent('#lod-status'));
  assert.equal(await page.evaluate(() => window.viewsAtReady), 1, 'Dispatch initial view on index completion');
  const ranges = await worker.evaluate(() => self.probe.ranges);
  const block = Math.floor(4 * MiB / stride) * stride;
  assert.deepEqual(ranges, [[0, 65536], [head.length, block], [head.length + block, size - block]]);
  const { lod, intact, last } = await page.evaluate(() => {
    const { lod, info, data } = scene;
    return { lod, last: info.indexes.at(-1),
      intact: info.indexes.every((id, i) => data.getUint32(i * info.stride + 17, true) === id) };
  });
  assert.equal(lod.cacheBytes, size);
  assert.equal(lod.readBytes, ranges.reduce((sum, [, bytes]) => sum + bytes, 0));
  assert.equal(lod.extraReadBytes, 0);
  assert.ok(lod.added > 0 && intact && last * stride >= block && last < count);
  await page.uncheck('#lod-enable');
  return { points: count, readBytes: lod.readBytes, cacheBytes: lod.cacheBytes, added: lod.added };
}

async function waitView(page, before, added) {
  await page.waitForFunction(({ before, added }) => scene.lod?.viewId > before &&
    (scene.lod.added > 0) === added, { before, added });
}

async function snapshot(page, file, base = null, ranges = []) {
  const { ids, bytes, lod, count, width, height } = await page.evaluate(() => {
    const records = new Uint8Array(scene.data.buffer, scene.data.byteOffset, scene.data.byteLength);
    let binary = '';
    for (let i = 0; i < records.length; i += 16384) {
      binary += String.fromCharCode(...records.subarray(i, i + 16384));
    }
    return { ids: Array.from(scene.info.indexes), bytes: btoa(binary), lod: scene.lod, count: scene.info.count,
      width: canvas.clientWidth, height: canvas.clientHeight };
  });
  const records = Buffer.from(bytes, 'base64');
  assert.deepEqual([width, height, lod.camera.zoom, lod.camera.pitch], [800, 520, 5, Math.PI / 2]);
  assert.equal(lod.cacheBytes, 0);
  const maxTreeBytes = Math.min(262144, Math.floor(32 * MiB / stride)) * stride;
  assert.ok(lod.dispersedBytes <= 12 * MiB && lod.dispersedBytes + maxTreeBytes <= 32 * MiB);
  assert.equal(ids.length, count);
  assert.ok(count > 0 && count <= 65000 && records.length <= 8 * MiB);
  assert.ok(lod.viewBytes <= 8 * MiB);
  assert.equal(records.length, count * stride);
  assert.equal(lod.added, base ? ids.length - base.length : 0);
  const original = new Set(base);
  const cachedCount = lod.dispersedBytes / stride;
  const cached = new Set();
  if (base) {
    for (let i = 0; i < cachedCount; i++) {
      const start = Math.floor(i * points / cachedCount), end = Math.floor((i + 1) * points / cachedCount);
      const mixed = Math.imul(i + 1, 0x9e3779b1);
      const phase = Math.imul(mixed ^ (mixed >>> 16), 0x85ebca6b);
      const fraction = ((phase ^ (phase >>> 13)) >>> 0) / 4294967296;
      cached.add(start + Math.floor(fraction * (end - start)));
    }
  }
  let retained = 0, cachedOnly = 0;
  const c = Math.cos(lod.camera.yaw), s = Math.sin(lod.camera.yaw);
  for (const [i, id] of ids.entries()) {
    assert.ok(Number.isInteger(id) && id >= 0 && id < points && (!i || id > ids[i - 1]), 'Invalid ID ' + id);
    const pos = header.length + id * stride;
    assert.ok(records.subarray(i * stride, (i + 1) * stride).equals(file.subarray(pos, pos + stride)),
      'Changed source bytes at point ' + id);
    const x = file.readDoubleLE(pos + 9), y = file.readFloatLE(pos + 5);
    assert.ok(Number.isFinite(x), 'NaN point ' + id);
    if (!base) continue;
    if (original.has(id)) { retained++; continue; }
    // Independent projection for z=0, pitch=pi/2 and known normalization.
    const sx = 400 + (c * x - s * y) * 1440, sy = 249.6 + (s * x + c * y) * 1440;
    assert.ok(sx >= 0 && sx < 800 && sy >= 0 && sy < 520, 'Off-screen addition ' + id);
    if (!ranges.some(([start, size]) => start <= pos && pos + stride <= start + size)) {
      assert.ok(cached.has(id), 'Added point outside the dispersed sample and actual file reads ' + id);
      cachedOnly++;
    }
  }
  assert.equal(retained, original.size, 'Dropped original representatives');
  if (base) {
    const read = ranges.reduce((n, [, size]) => n + size, 0);
    assert.ok(read > 0 && read <= 16 * MiB);
    assert.equal(lod.extraReadBytes, read, 'Reported bytes must match the actual disk reads');
  }
  return { ids, lod, cachedOnly };
}

// Pause one in-flight slice. A cancellation should stop scheduling new
// reads even if the first batch has not completely returned yet.
async function cancelRead(page, worker, before, completeReads) {
  await worker.evaluate(() => {
    self.probe.started = new Promise(start => {
      self.probe.pause = () => new Promise(resume => {
        delete self.probe.pause;
        const timer = setTimeout(resume, 5000);
        self.addEventListener('message', ({ data }) => {
          if (data.cancel !== undefined) { clearTimeout(timer); resume(); }
        }, { once: true });
        start();
      });
    });
  });
  await page.check('#lod-refine');
  await worker.evaluate(() => Promise.race([self.probe.started,
    new Promise((_, reject) => setTimeout(() => reject(Error('No file read started')), 10000))]));
  await page.uncheck('#lod-refine');
  await waitView(page, before, false);
  const reads = await worker.evaluate(() => self.probe.ranges.splice(0).length);
  assert.ok(reads > 0 && reads < completeReads, 'Cancellation must stop the remaining reads');
  return reads;
}

// Hold a genuine completed result at the UI boundary. Replaying it after a
// user action tests stale replies without depending on browser or disk speed.
async function holdRefinement(page) {
  await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(...args) {
      if (args[0]?.camera) {
        Worker.prototype.postMessage = send;
        const receive = this.onmessage;
        this.onmessage = event => {
          if (event.data.kind !== 'view' || !event.data.added) return receive.call(this, event);
          this.onmessage = receive;
          window.releaseView = () => {
            delete window.releaseView;
            receive.call(this, event);
          };
        };
      }
      return send.apply(this, args);
    };
  });
  await page.check('#lod-refine');
  await page.waitForFunction(() => typeof window.releaseView === 'function');
}

async function checkSurfaceBands(page) {
  await page.evaluate(async () => {
    // Fractional seams cut straight through the fine and coarse grids.
    // Include coincident foreground returns and both viewport margins.
    const points = Array.from({ length: 33000 }, (_, i) => ({
      sx: (i % 220) * 3.1 - 4, sy: Math.floor(i / 220) * 3.5 - 3, depth: .002 * (i % 5),
    }));
    for (let i = 0; i < 33000; i += 17) points.push({ ...points[i], depth: .34 });
    const workers = [], replies = [];
    const parallel = lodSurfacePool(8, url => {
      const w = new Worker(url);
      const lane = workers.length;
      replies.push(0);
      w.addEventListener('message', () => replies[lane]++);
      workers.push(w);
      return w;
    });
    let attempts = 0, serialSpawns = 0;
    const blocked = lodSurfacePool(8, () => { attempts++; throw Error('Unavailable'); });
    const serial = lodSurfacePool(2, () => { serialSpawns++; throw Error('Unexpected helper'); });
    try {
      for (const height of [517, 509]) {
        const args = [points, 663, height, 2.4, 4];
        const reference = lodFootprints(...args);
        for (const run of [parallel, blocked, serial]) {
          const actual = await run(...args);
          for (const key of ['flags', 'factors']) {
            if (actual[key].length !== reference[key].length ||
                !actual[key].every((v, i) => v === reference[key][i])) throw Error('Band mismatch in ' + key);
          }
        }
      }
      if (workers.length !== 4 || replies.some(n => n !== 2)) throw Error('Expected two replies per band');
      if (attempts !== 1 || serialSpawns) throw Error('Unexpected retry or low-core worker');
      let stopped = 0;
      const stalled = lodSurfacePool(8, () => ({ postMessage() {}, terminate() { stopped++; } }));
      const pending = stalled(points, 663, 517, 2.4, 4);
      stalled.cancel();
      if (await pending !== null || stopped !== 4) throw Error('A cancelled surface stayed active');
      // Advance the watchdog without relying on the speed of the test host.
      const timer = window.setTimeout;
      let fire, fallback;
      try {
        window.setTimeout = fn => { fire = fn; return 0; };
        fallback = stalled(points, 663, 517, 2.4, 4);
      } finally { window.setTimeout = timer; }
      fire();
      if ((await fallback).flags.length !== points.length || stopped !== 8) throw Error('No serial recovery');
    } finally { workers.forEach(w => w.terminate()); }
  });
}

async function checkWorkerSurface(page) {
  await holdRefinement(page);
  const result = await page.evaluate(() => {
    syncFrame();
    const compute = sizeLodPoints;
    let calls = 0;
    sizeLodPoints = (...args) => { calls++; return compute(...args); };
    try {
      window.releaseView();
      syncFrame();
      const { points, width, height, size, zoom, enhance } = lodGeometry;
      const reference = points.map(({ sx, sy, depth }) => ({ sx, sy, depth }));
      compute(reference, width, height, size, zoom, true);
      const equal = reference.every((p, i) => p.sizeFactor === points[i].sizeFactor &&
        p.coreFactor === points[i].coreFactor && p.pixelCenter === points[i].pixelCenter &&
        p.surfaceSupport === points[i].surfaceSupport);
      const reused = calls === 0 && enhance && points === scene.points;
      // Toggle coverage on the same records. An old worker footprint
      // must not survive the change or cause another file read.
      lodCoverage.click();
      syncFrame();
      const disabled = !lodGeometry.enhance && points.every(p => !p.coreFactor && !p.surfaceSupport);
      lodCoverage.click();
      syncFrame();
      return { equal, reused, disabled, calls };
    } finally { sizeLodPoints = compute; }
  });
  assert.deepEqual(result, { equal: true, reused: true, disabled: true, calls: 2 });
}

// Observe dispatch at the actual pointerup / reply boundary instead of
// assuming a particular disk speed or frame rate on the CI machine.
async function checkRotation(page, worker) {
  await holdRefinement(page);
  await worker.evaluate(() => { self.probe.ranges.length = 0; });
  const initial = await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    const log = window.rotationLog = { views: [], cancels: [], releases: [] };
    Worker.prototype.postMessage = function(message, ...rest) {
      if (message.camera) log.views.push({ id: message.id, view: message.camera.view });
      if (message.cancel !== undefined) log.cancels.push(message.cancel);
      return send.call(this, message, ...rest);
    };
    const released = () => log.releases.push(log.views.length);
    canvas.addEventListener('pointerup', released);
    log.restore = () => {
      canvas.removeEventListener('pointerup', released);
      Worker.prototype.postMessage = send;
      delete window.rotationLog;
    };
    return scene.lod.viewId;
  });
  const canvasBox = await page.locator('#canvas').boundingBox();
  const x = canvasBox.x + 400, y = canvasBox.y + 260;
  async function drag(dx) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.evaluate(() => {
      syncFrame();
      const render = depthRenderer.draw;
      window.idleDraws = 0;
      depthRenderer.draw = (...args) => { window.idleDraws++; return render(...args); };
      window.restoreDraw = () => { depthRenderer.draw = render; };
    });
    await page.mouse.move(x + 2, y + 1);
    assert.equal(await page.evaluate(() => {
      syncFrame();
      window.restoreDraw();
      return window.idleDraws;
    }), 0, 'A small pointer tremor must not redraw the full surface');
    await page.mouse.move(x + dx, y - 9, { steps: 3 });
    await page.evaluate(() => syncFrame());
    await page.mouse.up();
  }
  async function verify(n) {
    await page.waitForFunction(n => window.rotationLog.views.length >= n &&
      scene.lod.viewId === window.rotationLog.views[n - 1].id, n);
    const result = await page.evaluate(() => {
      const { lod, info, data } = scene;
      return { sent: window.rotationLog.views.length, requested: window.rotationLog.views.at(-1).view,
        shown: lod.camera, view, count: info.count, bytes: lod.extraReadBytes,
        intact: info.indexes.every((id, i) => data.getUint32(i * info.stride + 17, true) === id) };
    });
    assert.equal(result.sent, n);
    assert.deepEqual(result.requested, result.view);
    assert.deepEqual(result.shown, result.view);
    assert.ok(result.count > 0 && result.count <= 65000 && result.intact);
    assert.ok(result.bytes > 0 && result.bytes <= 16 * MiB);
    assert.equal(await worker.evaluate(() => self.probe.ranges.splice(0).reduce((n, r) => n + r[1], 0)), result.bytes);
  }

  // Two turns while an old response is held must queue only the last pose.
  await drag(38);
  await drag(-22);
  const drained = await page.evaluate(() => {
    const log = window.rotationLog;
    window.releaseView();
    return [scene.lod.viewId, log.cancels.length, log.releases, log.views.length];
  });
  assert.deepEqual(drained, [initial, 1, [0, 0], 1]);
  await verify(1);
  await drag(51);
  assert.deepEqual(await page.evaluate(() => window.rotationLog.releases), [0, 0, 2]);
  await verify(2);

  // Advance the first wheel timer after another zoom but before the next
  // animation frame. It must not issue a read for the obsolete zoom level.
  const duringWheel = await page.evaluate(() => {
    const wheel = () => canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -13, cancelable: true }));
    let fire;
    const delay = window.setTimeout;
    try {
      window.setTimeout = fn => { fire = fn; return 0; };
      wheel();
    } finally { window.setTimeout = delay; }
    if (!fire) throw Error('The wheel should start coalescing before the next frame');
    zoom(1.01);
    fire();
    wheel();
    wheel();
    return window.rotationLog.views.length;
  });
  assert.equal(duringWheel, 2, 'Wheel events should coalesce without loading an intermediate pose');
  await verify(3);
  await page.evaluate(() => window.rotationLog.restore());
}

async function checkBalancing(page) {
  const delays = await page.evaluate(() => {
    const history = { gaps: [] };
    return [0, 16, 32, 48, 89, 164, 400, 416].map(t => lodWheelDelay(history, t));
  });
  assert.deepEqual(delays, [110, 110, 110, 68, 88, 110, 110, 110]);
  // IDs 3 and 100 belong to both exclusion lists. A full jump to the
  // second window must not drop the following non-overlapping exclusions.
  const candidates = await page.evaluate(() => {
    const windows = [{ first: 1, count: 6 }, { first: 99, count: 6 }];
    const batch = lodCandidates(windows, { stride: 1 }, { info: { indexes: [3, 5, 100, 104] } },
      () => () => {}, { visible: () => true, cell: () => 0 },
      { ids: Int32Array.of(3, 4, 47, 100, 102), count: 5 });
    for (const window of windows) batch.gather(window);
    return Array.from(batch.candidates.subarray(0, batch.available));
  });
  assert.deepEqual(candidates, [4, 47, 102, 1, 2, 6, 99, 101, 103]);
  const result = await page.evaluate(() => {
    const layout = { slots: 8, rows: 1, total: 80 };
    const base = Array.from({ length: 16 }, (_, i) => i);
    const coords = new Float64Array(layout.total * 3).fill(NaN);
    [24, 26, 28].forEach((block, i) => { coords[3 * block] = i + 1; });
    const pixel = {};
    const screen = {
      density: Uint32Array.of(120, 4, 4, 4),
      tiles: new Int32Array(base.length),
      place: x => { pixel.x = x; },
      visible: p => Number.isFinite(p.x),
      pixel,
      tile: p => p.x,
    };
    // The source windows with sparse coverage have no current tree
    // representatives. Their index-pass hints must still prioritize them.
    const windows = lodWindows({ points: 80 }, base, layout, { coords, perWindow: 1 }, screen);
    // A cluster of early rows occupies the first screen cell. Every empty
    // cell can receive a point even though an ID-based sample would miss some.
    const candidates = Int32Array.from({ length: 8 }, (_, i) => i + 100);
    const cells = Uint32Array.of(0, 0, 0, 0, 0, 1, 2, 3);
    const selected = lodBalancedSelection(candidates, cells, 8, 3, {
      occupied: Uint32Array.of(8, 0, 0, 0), cellCols: 4,
    });
    const staggered = [3, 4].map(cellCols => {
      const ids = Int32Array.from({ length: 2 * cellCols }, (_, i) => i);
      const grid = { cellCols, occupied: new Uint32Array(ids.length) };
      return Array.from(lodBalancedSelection(ids, ids, ids.length, cellCols, grid));
    });
    return { windows: windows.map(w => w.first), selected: Array.from(selected), staggered };
  });
  assert.equal(new Set(result.windows).size, 8);
  assert.ok([24, 26, 28].every(id => result.windows.includes(id)), 'Window budget missed sparse hinted areas');
  assert.deepEqual(result.selected, [105, 106, 107], 'Concentrated rows crowded out empty screen cells');
  assert.deepEqual(result.staggered, [[0, 2, 4], [0, 2, 5, 7]], 'Parity must alternate even on odd grids');
}

// Separate the two stages without relying on a fast disk or a frame deadline.
async function checkProgressive(page, worker) {
  const initial = await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(message, ...args) {
      if (!message.camera) return send.call(this, message, ...args);
      Worker.prototype.postMessage = send;
      window.startRead = () => {
        delete window.startRead;
        send.call(this, message, ...args);
      };
    };
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 20, cancelable: true }));
    return scene.lod.viewId;
  });
  await page.waitForFunction(() => window.startRead && scene.lod.preview);
  const preview = await page.evaluate(() => {
    syncFrame();
    const { info, data, lod } = scene;
    return { view: lod.viewId, count: info.count, quick: lodGeometry.quick,
      raw: info.indexes.every((id, i, ids) => (!i || ids[i - 1] < id) &&
        data.getUint32(i * info.stride + 17, true) === id),
      visible: canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
        .filter((value, i) => i % 4 === 3 && value > 200).length };
  });
  assert.equal(preview.view, initial);
  assert.ok(preview.quick && preview.raw && preview.count > 0 && preview.count <= 18000);
  assert.ok(preview.visible > 5000, 'Depth-tested motion preview must not be blank');
  assert.ok(await page.evaluate(() => {
    // A motion frame has no fresh ID attachment. Force a click-quality
    // pass on the provisional rows before any disk response can arrive.
    syncFrame(true);
    const p = scene.points.find(p => p.sx > 8 && p.sy > 8 && p.sx < 792 && p.sy < 512);
    const i = p && pickPoint(p.sx, p.sy);
    return !lodGeometry.quick && lodGeometry.points === scene.points && i != null &&
      scene.data.getUint32(i * scene.info.stride + 17, true) === scene.info.indexes[i] &&
      Math.hypot(scene.points[i].sx - p.sx, scene.points[i].sy - p.sy) < 10;
  }), 'Picking after a quick frame must use the current projection');
  assert.deepEqual(await worker.evaluate(() => self.probe.ranges), [], 'Planning must not read the file');
  await page.evaluate(() => window.startRead());
  await waitView(page, initial, true);
  const exact = await page.evaluate(() => ({
    reused: scene.lod.prepared, pending: scene.lod.preview, ids: Array.from(scene.info.indexes),
    viewId: scene.lod.viewId, bytes: scene.lod.extraReadBytes,
  }));
  assert.ok(exact.reused && !exact.pending && exact.ids.length > preview.count);
  const diskBytes = await worker.evaluate(() => self.probe.ranges.splice(0).reduce((t, r) => t + r[1], 0));
  assert.ok(diskBytes === exact.bytes && diskBytes <= 16 * MiB);
  await page.uncheck('#lod-refine');
  await waitView(page, exact.viewId, false);
  const id = await page.evaluate(() => scene.lod.viewId);
  await page.check('#lod-refine');
  await waitView(page, id, true);
  assert.deepEqual(await page.evaluate(() => Array.from(scene.info.indexes)), exact.ids,
    'Planning and immediate reads must produce exactly the same original points');
  await worker.evaluate(() => { self.probe.ranges.length = 0; });

  // Drive a large turn, then hold the pointer down. Forecasts can prepare
  // rows, but must wait for the next input frame and never read the File.
  const box = await page.locator('#canvas').boundingBox();
  const x = box.x + 400, y = box.y + 260;
  const previous = await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(message, ...args) {
      if (message.forecast) {
        Worker.prototype.postMessage = send;
        window.prediction = message.forecast.view;
        this.addEventListener('message', function done(event) {
          if (event.data.kind === 'forecastDone') {
            window.predictionDone = true;
            this.removeEventListener('message', done);
          }
        });
      }
      return send.call(this, message, ...args);
    };
    return scene.lod.viewId;
  });
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 8, y);
  await page.evaluate(() => syncFrame());
  await page.mouse.move(x + 40, y);
  await page.evaluate(() => syncFrame());
  await page.waitForFunction(() => window.predictionDone);
  assert.ok(await page.evaluate(() => window.prediction.yaw > view.yaw));
  await page.mouse.move(x + 43, y);
  await page.waitForFunction(() => scene.lod.preview && lodGeometry?.quick);
  assert.deepEqual(await worker.evaluate(() => self.probe.ranges), []);
  await page.mouse.up();
  await waitView(page, previous, true);
  assert.ok(await page.evaluate(() => !scene.lod.preview && scene.lod.camera.yaw === view.yaw &&
    scene.lod.camera.pitch === view.pitch && scene.lod.camera.zoom === view.zoom));
}

async function exercise(page, filename, file) {
  await page.goto(pathToFileURL(build).href);
  await page.waitForFunction(() => scene?.info.points && !editor.inputBusy());
  await checkBalancing(page);
  await checkSurfaceBands(page);
  await page.addStyleTag({ content: '#canvas { width: 800px; height: 520px }' });
  const cachedBuild = await checkCachedBuild(page, file);
  await open(page, filename, points);
  const overview = await page.evaluate(() => {
    if (!scene.range) throw Error('Expected the large file range preview');
    view = { yaw: 0, pitch: Math.PI / 2, zoom: 5 };
    schedule();
    return Array.from(scene.info.indexes);
  });
  const worker = await enable(page);
  const base = await snapshot(page, file);
  assert.equal(base.lod.readBytes, 65536 + 2 * points * stride);
  assert.ok(base.ids.length < 65000);
  assert.equal(base.lod.extraReadBytes, 0);
  await checkWorkerSurface(page);
  await waitView(page, base.lod.viewId, true);
  const ranges = await worker.evaluate(() => self.probe.ranges.splice(0));
  const full = await snapshot(page, file, base.ids, ranges);
  assert.ok(full.cachedOnly > 0, 'Expected points from outside the contiguous read windows');
  await page.uncheck('#lod-refine');
  await waitView(page, full.lod.viewId, false);
  const restored = await snapshot(page, file);
  assert.deepEqual(restored.ids, base.ids);
  assert.equal(restored.lod.extraReadBytes, 0);
  assert.deepEqual(await worker.evaluate(() => self.probe.ranges), []);

  const cancelledReads = await cancelRead(page, worker, restored.lod.viewId, ranges.length);
  const afterCancel = await snapshot(page, file);
  assert.deepEqual(afterCancel.ids, base.ids);

  // A full-file scan can hold the editor lock when a worker reply arrives.
  // The reply must be discarded, then retried without another camera event.
  await holdRefinement(page);
  const locked = await page.evaluate(() => {
    setRangeBusy(true);
    window.releaseView();
    return scene.lod.viewId;
  });
  assert.equal(locked, afterCancel.lod.viewId);
  assert.ok(await worker.evaluate(() => self.probe.ranges.splice(0).length > 0));
  await page.evaluate(() => setRangeBusy(false));
  await waitView(page, locked, true);
  const resumed = await snapshot(page, file, base.ids, await worker.evaluate(() => self.probe.ranges.splice(0)));
  assert.deepEqual(resumed.ids, full.ids);
  await page.uncheck('#lod-refine');
  await waitView(page, resumed.lod.viewId, false);
  const restoredViewId = await page.evaluate(() => scene.lod.viewId);

  // Rotation swaps the two stripes' visibility. Compare each view
  // against its own set of original representatives.
  await page.evaluate(() => { view.yaw = Math.PI / 2; schedule(); });
  await waitView(page, restoredViewId, false);
  const turned = await snapshot(page, file);
  assert.equal(turned.lod.camera.yaw, Math.PI / 2);
  assert.deepEqual(await worker.evaluate(() => self.probe.ranges), []);
  await page.check('#lod-refine');
  await waitView(page, turned.lod.viewId, true);
  const turns = await worker.evaluate(() => self.probe.ranges.splice(0));
  const rotated = await snapshot(page, file, turned.ids, turns);
  await page.uncheck('#lod-refine');
  await waitView(page, rotated.lod.viewId, false);
  assert.deepEqual((await snapshot(page, file)).ids, turned.ids);

  await worker.evaluate(() => { self.probe.short = true; });
  await page.check('#lod-refine');
  await page.locator('#lod-status').filter({ hasText: '短读' }).waitFor();
  assert.equal(await worker.evaluate(() => self.probe.short), false);
  assert.ok(await page.isChecked('#lod-enable'));
  assert.deepEqual((await snapshot(page, file)).ids, turned.ids);
  await checkRotation(page, worker);
  await checkProgressive(page, worker);
  await page.uncheck('#lod-enable');

  await enable(page);
  await holdRefinement(page);
  await page.uncheck('#lod-enable');
  await page.evaluate(() => window.releaseView());
  assert.ok(await page.isHidden('#lod-refine'));
  assert.equal(await page.evaluate(() => scene.lod), undefined);
  assert.deepEqual(await page.evaluate(() => Array.from(scene.info.indexes)), overview);

  await enable(page);
  await holdRefinement(page);
  const replacement = Buffer.from('VERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\n' +
    'WIDTH 2\nHEIGHT 1\nPOINTS 2\nDATA ascii\n-7 0 0\n7 0 0\n');
  await open(page, { name: path.basename(filename), mimeType: 'application/octet-stream', buffer: replacement }, 2);
  await page.evaluate(() => window.releaseView());
  assert.deepEqual(await page.evaluate(() => [scene.info.count, scene.data.getFloat32(0, true), !!scene.lod]),
    [2, -7, false]);
  return { cachedBuild, points, fileBytes: file.length, overview: overview.length, original: base.ids.length,
    refined: full.ids.length, added: full.lod.added, cacheBytes: full.lod.cacheBytes, reads: ranges.length,
    extraReadBytes: full.lod.extraReadBytes, dispersedBytes: full.lod.dispersedBytes, cachedOnly: full.cachedOnly,
    recordBytes: full.ids.length * stride,
    cancelledReads, resumedPoints: resumed.ids.length, rotatedOriginal: turned.ids.length, rotatedAdded: rotated.lod.added,
    rotatedReadBytes: rotated.lod.extraReadBytes };
}

(async () => {
  fs.mkdirSync(report, { recursive: true });
  const filename = path.join(report, 'shuffled-' + process.pid + '.pcd');
  const file = makeCloud();
  assert.ok(file.length > 64 * MiB);
  fs.writeFileSync(filename, file, { flag: 'wx' });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, args: ['--enable-unsafe-swiftshader'] });
    const page = await browser.newPage({ offline: true, viewport: { width: 1280, height: 840 }, deviceScaleFactor: 1 });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:/.test(request.url())) errors.push(request.url()); });
    const result = await exercise(page, filename, file);
    assert.deepEqual(errors, []);
    fs.writeFileSync(path.join(report, 'lod-disk.json'), JSON.stringify(result, null, 2) + '\n');
    console.log('Disk LOD, short read, rotation release, wheel, toggle, cancellation and same-name replacement passed', result);
  } finally {
    await browser?.close();
    fs.unlinkSync(filename);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
