'use strict';

// Offline WebGL regression. Compare estimates against the same mesh-only
// image and the actual point ID attachment, including the missing region.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const viewer = process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html');

function fixture() {
  // Two off-screen anchors fix the scale at 1,440 px/unit. At 5x the
  // missing 20 x 9 samples form an 80 x 36 px rectangle centered on (400,250).
  const rows = [[-1, -1, -1, 0], [1, 1, 1, 0]];
  for (let j = 0; j < 90; j++) for (let i = 0; i < 160; i++) {
    if (i >= 70 && i < 90 && j >= 40 && j < 49) continue;
    const color = 0x4080af + (i >> 2) * 65536 + (j >> 2) * 256;
    rows.push([(82.5 + 4 * i - 400) / 1440, (74.5 + 4 * j - 249.6) / 1440, 0, color]);
  }
  // A foreground return lies inside the projected gap. The estimated
  // surface behind it must leave this original color and pick ID alone.
  const unit = (1 - .22 * .45) / 1440;
  rows.push([(376.5 - 400) * unit, (250.5 - 249.6) * unit, .45, 0xff9d36]);
  const count = rows.length;
  const header = Buffer.from(['VERSION 0.7', 'FIELDS x y z rgb id', 'SIZE 4 4 4 4 4',
    'TYPE F F F U U', 'WIDTH ' + count, 'HEIGHT 1', 'POINTS ' + count, 'DATA binary', ''].join('\n'));
  const bytes = Buffer.alloc(count * 20);
  rows.forEach(([x, y, z, color], i) => {
    bytes.writeFloatLE(x, i * 20);
    bytes.writeFloatLE(y, i * 20 + 4);
    bytes.writeFloatLE(z, i * 20 + 8);
    bytes.writeUInt32LE(color, i * 20 + 12);
    bytes.writeUInt32LE(i, i * 20 + 16);
  });
  return { count, file: { name: 'missing-rectangle.pcd', mimeType: 'application/octet-stream',
    buffer: Buffer.concat([header, bytes]) } };
}

// Read the real render pass before the canvas grid and overlays are added.
function capture(zoom) {
  const target = document.createElement('canvas');
  target.width = 800;
  target.height = 520;
  const ctx = target.getContext('2d');
  const drawDepth = depthRenderer.draw;
  let pass, gl;
  depthRenderer.draw = (...args) => {
    const layer = drawDepth(...args);
    const geometry = args[13];
    if (geometry && !args[12]?.length) throw Error('An estimate reached an unmeshed frame');
    window.capturedMesh = args[12];
    window.capturedSurface = geometry;
    if (geometry && (!(geometry.vertices instanceof Float32Array) || geometry.vertices.length % 6 ||
        !geometry.vertices.every(Number.isFinite) || !(geometry.indices instanceof Uint32Array) ||
        geometry.indices.length % 3 || geometry.indices.some(i => i >= geometry.vertices.length / 6) ||
        (geometry.indices.length && !(geometry.patches > 0)))) {
      throw Error('Invalid estimate geometry');
    }
    gl = layer.getContext('webgl2');
    if (layer.width !== 800 || layer.height !== 520 || gl.getError()) throw Error('Unexpected WebGL frame');
    pass = { moving: args[10], mesh: !!args[12]?.length, marked: args[14],
      triangles: geometry ? geometry.indices.length / 3 : 0 };
    ctx.drawImage(layer, 0, 0);
    return layer;
  };
  try {
    if (zoom) view.zoom = zoom;
    schedule();
    syncFrame();
  } finally { depthRenderer.draw = drawDepth; }
  if (!pass || !depthRenderer) throw Error('WebGL renderer unavailable');
  if (view.zoom !== 5 || pass.moving || !pass.mesh) return pass;

  // Capture every ID while the pick routine has its own attachment bound.
  // The center is well outside the normal 8 px click tolerance.
  const ids = new Uint8Array(800 * 520 * 4);
  const read = gl.readPixels;
  gl.readPixels = function(...args) {
    read.call(this, 0, 0, 800, 520, gl.RGBA, gl.UNSIGNED_BYTE, ids);
    return read.apply(this, args);
  };
  try {
    if (pickPoint(400.5, 250.5) !== null) throw Error('The inferred center became pickable');
  } finally { delete gl.readPixels; }
  if (gl.getError() || !ids.some(Boolean) || pickPoint(122.5, 114.5) == null) throw Error('Missing real point IDs');
  const original = scene.info.indexes;
  const foreground = depthRenderer.pick(376.5, 250.5, 800, 520, .25);
  if (original[foreground] !== scene.info.points - 1) throw Error('Foreground return lost its ID');
  if (original.some((id, i) => scene.data.getUint32(20 * i + 16, true) !== id)) throw Error('Source row mismatch');
  const pixels = new Uint32Array(ctx.getImageData(0, 0, 800, 520).data.buffer);
  const records = new Uint8Array(scene.data.buffer, scene.data.byteOffset, scene.data.byteLength);
  const base = window.inferBase ??= { pixels, ids, original: original.slice(), records: records.slice() };
  if (records.length !== base.records.length || records.some((v, i) => v !== base.records[i])) {
    throw Error('Inference changed source bytes');
  }
  if (original.length !== base.original.length || original.some((id, i) => id !== base.original[i]) ||
      ids.some((value, i) => value !== base.ids[i])) throw Error('Inference changed source indexes or picking');
  let added = 0, collar = 0, recolored = 0, aroundProbe = 0;
  for (let i = 0; i < pixels.length; i++) {
    if (base.pixels[i] && base.pixels[i] !== pixels[i]) throw Error('Overwrote visible pixel ' + i);
    if (pass.triangles && !pass.marked && window.markedPixels && !!pixels[i] !== !!window.markedPixels[i]) {
      throw Error('Marker changed coverage at pixel ' + i);
    }
    if (base.pixels[i] || !pixels[i]) continue;
    const x = i % 800, y = Math.floor(i / 800);
    const offset = 4 * ((519 - y) * 800 + x);
    if (ids[offset] || ids[offset + 1] || ids[offset + 2]) throw Error('An estimate acquired a point ID');
    // The deleted cells are 80 x 36. Their nearest surviving sample rows
    // are half a pitch farther out on each side (x=358.5..442.5 and
    // y=230.5..270.5). Allow the seam to reach those rows, never cross them.
    if (x < 358 || x > 442 || y < 230 || y > 270) throw Error('Estimate crossed the surrounding samples');
    if (x < 360 || x >= 440 || y < 232 || y >= 268) collar++;
    added++;
    if (Math.abs(x - 376) <= 2 && Math.abs(y - 250) <= 2) aroundProbe++;
    if (window.markedPixels?.[i] && window.markedPixels[i] !== pixels[i]) recolored++;
  }
  if (pass.triangles && pass.marked) window.markedPixels = pixels;
  return { ...pass, added, collar, recolored, aroundProbe, center: !!pixels[250 * 800 + 400],
    restored: pixels.every((value, i) => value === base.pixels[i]) };
}

// Track actual worker objects, independently of the viewer's idle slots.
// Keep the hooks under the temporary reply interceptors used below.
function watchGeometryWorkers() {
  const send = Worker.prototype.postMessage, stop = Worker.prototype.terminate;
  const live = new Map(), stopped = new WeakSet();
  let next = 0;
  const probe = window.geometryProbe = {
    posts: 0, failures: [], fault: null,
    snapshot() {
      return [...live].map(([worker, entry]) => ({ ...entry,
        busy: !!(worker.onmessage || worker.onerror || worker.onmessageerror) }));
    },
  };
  Worker.prototype.terminate = function() {
    if (live.delete(this)) stopped.add(this);
    return stop.call(this);
  };
  Worker.prototype.postMessage = function(message, ...rest) {
    if (message.xyz && message.size === undefined) {
      const kind = message.rgb ? 'infer' : 'mesh';
      if (stopped.has(this)) probe.failures.push('Reused terminated worker');
      if (!live.has(this)) live.set(this, { kind, id: ++next });
      if (live.get(this).kind !== kind) probe.failures.push('Worker changed roles');
      probe.posts++;
      if (probe.fault?.kind === kind) {
        const { type } = probe.fault;
        probe.fault = null;
        if (type === 'throw') throw Error('Simulated transfer failure');
        if (type === 'invalid') {
          const receive = this.onmessage;
          queueMicrotask(() => receive.call(this, { data: {
            vertices: new Float32Array(18), indices: Uint32Array.of(0, 1, 2), patches: 0,
          } }));
          return;
        }
        const callback = this['on' + type];
        queueMicrotask(() => callback.call(this, new Event(type, { cancelable: true })));
        return;
      }
    }
    return send.call(this, message, ...rest);
  };
}

async function expectIdle(page, ...kinds) {
  const { live, failures } = await page.evaluate(() => ({
    live: window.geometryProbe.snapshot(), failures: window.geometryProbe.failures,
  }));
  assert.deepEqual(failures, []);
  assert.deepEqual(live.map(w => w.kind).sort(), kinds.sort());
  assert.ok(live.every(w => !w.busy), 'Idle worker retained a callback');
  return Object.fromEntries(live.map(w => [w.kind, w.id]));
}

// Replay a genuine delayed reply after the camera and mesh have changed.
function holdEstimate() {
  window.releaseEstimate = null;
  const send = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function(message, ...rest) {
    if (message.xyz && message.rgb) {
      Worker.prototype.postMessage = send;
      const receive = this.onmessage;
      this.onmessage = event => {
        if (!event.data.indices?.length) throw Error('Expected a nonempty estimate');
        window.releaseEstimate = () => { receive.call(this, event); return event.data; };
      };
    }
    return send.call(this, message, ...rest);
  };
}

// Intercept only the two jobs launched in one draw. Wait for both real
// replies without delivering either so the ordering is independent of CPU speed.
function holdPair() {
  const send = Worker.prototype.postMessage;
  const pair = window.heldPair = {};
  const jobs = new Set();
  let projected;
  Worker.prototype.postMessage = function(message, ...rest) {
    if (message.xyz && message.size === undefined) {
      const name = message.rgb ? 'infer' : 'mesh';
      if (jobs.has(name)) throw Error('Duplicate ' + name + ' worker');
      jobs.add(name);
      projected ??= message.xyz.slice();
      if (message.xyz.length !== projected.length || message.xyz.some((v, i) => v !== projected[i])) {
        throw Error('Workers received different projections');
      }
      const receive = this.onmessage;
      this.onmessage = event => {
        if (!(event.data.indices ?? event.data).length) throw Error('Missing ' + name + ' fixture geometry');
        pair[name] = (data = event.data) => receive.call(this, { data });
      };
    }
    return send.call(this, message, ...rest);
  };
  try {
    document.getElementById('lod-mesh').click();
    syncFrame();
  } finally { Worker.prototype.postMessage = send; }
  if (jobs.size !== 2 || projected.length !== 3 * scene.points.length) throw Error('Expected both jobs in one draw');
}

async function checkParallelReplies(page, ready, marked) {
  for (const outcome of ['empty', 'invalid', 'noEstimate', 'meshFirst', 'inferFirst']) {
    await page.uncheck('#lod-mesh');
    await page.evaluate(holdPair);
    await page.waitForFunction(() => window.heldPair.mesh && window.heldPair.infer);
    assert.match(await page.textContent('#lod-status'), /原始点已显示 · 正在构建网格/);
    if (outcome === 'noEstimate') {
      await page.evaluate(() => {
        window.heldPair.infer({ vertices: new Float32Array(), indices: new Uint32Array(), patches: 0 });
        window.heldPair.mesh();
      });
      assert.ok((await page.evaluate(capture)).restored);
      assert.match(await page.textContent('#lod-status'), /网格已显示 · 未生成推断面$/);
      assert.ok(await page.isHidden('#lod-infer-hold'));
      continue;
    }
    if (outcome === 'meshFirst') {
      await page.evaluate(() => window.heldPair.mesh());
      const pending = await page.evaluate(capture);
      assert.ok(pending.mesh && !pending.triangles && pending.restored);
      assert.match(await page.textContent('#lod-status'), /网格已显示 · 正在推断/);
      await page.evaluate(() => window.heldPair.infer());
      await ready();
      assert.equal((await page.evaluate(capture)).added, marked.added);
      continue;
    }
    await page.evaluate(outcome => {
      if (outcome === 'invalid') window.heldPair.mesh(new Uint16Array([65535, 1, 2]));
      window.heldPair.infer();
    }, outcome);
    const waiting = await page.evaluate(capture);
    assert.ok(!waiting.mesh && !waiting.triangles && await page.isHidden('#lod-infer-status'));
    assert.ok(await page.isHidden('#lod-infer-hold'));
    if (outcome === 'invalid') {
      await expectIdle(page);
      assert.match(await page.textContent('#lod-status'), /网格不可用$/);
    } else assert.match(await page.textContent('#lod-status'), /正在构建网格/);
    assert.ok(await page.evaluate(() => !scene.lod.inferReady && !scene.lod.inferTriangles));
    if (outcome === 'empty') {
      await page.evaluate(() => window.heldPair.mesh(new Uint16Array()));
      const empty = await page.evaluate(capture);
      assert.ok(!empty.mesh && !empty.triangles && await page.isHidden('#lod-infer-status'));
      assert.match(await page.textContent('#lod-status'), /未生成网格$/);
      assert.ok(await page.evaluate(() => scene.lod.meshReady && !scene.lod.meshTriangles &&
        !scene.lod.inferReady && !scene.lod.inferTriangles));
      await expectIdle(page);
    } else if (outcome === 'inferFirst') {
      await page.evaluate(() => window.heldPair.mesh());
      await ready();
      const complete = await page.evaluate(capture);
      assert.equal(complete.added, marked.added);
      assert.equal(complete.recolored, 0);
      assert.match(await page.textContent('#lod-status'), /网格和推断面已显示$/);
    }
  }

  // Change fields twice on the same LOD. A delayed height-colored reply
  // must not replace the current RGB vertices, even with identical topology.
  const original = await expectIdle(page, 'mesh', 'infer');
  await page.evaluate(() => { window.rgbMesh = window.capturedMesh; });
  await page.evaluate(holdEstimate);
  await page.selectOption('#field', '2');
  await page.waitForFunction(() => window.releaseEstimate);
  // The completed RGB callback belongs to the very same worker, now busy
  // with a different field. Replaying it must not release that new job.
  assert.ok(await page.evaluate(id => {
    window.heldPair.infer();
    return !scene.lod.inferReady && window.geometryProbe.snapshot().some(w => w.id === id && w.busy);
  }, original.infer));
  await page.selectOption('#field', 'rgb');
  await ready();
  const replaced = await expectIdle(page, 'mesh', 'infer');
  assert.equal(replaced.mesh, original.mesh);
  assert.notEqual(replaced.infer, original.infer, 'Cancelled worker returned to idle pool');
  await page.evaluate(capture);
  await page.evaluate(() => {
    const rgb = window.capturedSurface;
    const stale = window.releaseEstimate();
    if (!stale.vertices.some((v, i) => i % 6 >= 3 && v !== rgb.vertices[i])) {
      throw Error('Fixture fields produced identical vertex colors');
    }
    window.currentRGB = rgb;
  });
  assert.equal((await page.evaluate(capture)).recolored, 0, 'Stale field changed RGB pixels');
  assert.match(await page.textContent('#lod-status'), /网格和推断面已显示$/);
  assert.ok(await page.evaluate(() => window.capturedMesh === window.rgbMesh &&
    window.capturedSurface === window.currentRGB), 'Rebuilt topology or accepted stale colors');
}

async function checkGeometryFailures(page, ready) {
  for (const [kind, type] of [['mesh', 'throw'], ['mesh', 'error'], ['infer', 'messageerror'], ['infer', 'invalid']]) {
    await page.uncheck('#lod-mesh');
    await expectIdle(page);
    await page.evaluate(fault => { window.geometryProbe.fault = fault; }, { kind, type });
    await page.check('#lod-mesh');
    await page.waitForFunction(kind => !window.geometryProbe.fault &&
      (kind === 'mesh' ? !window.geometryProbe.snapshot().length : scene.lod.meshReady), kind);
    const frame = await page.evaluate(capture);
    assert.ok(!frame.triangles && await page.isHidden('#lod-infer-hold'));
    if (kind === 'mesh') {
      assert.ok(!frame.mesh && await page.isHidden('#lod-infer-status'));
      assert.match(await page.textContent('#lod-status'), /网格不可用$/);
      await expectIdle(page);
    } else {
      assert.ok(frame.mesh && frame.restored);
      assert.match(await page.textContent('#lod-status'), /网格已显示 · 推断不可用$/);
      await expectIdle(page, 'mesh');
    }
  }
  await page.uncheck('#lod-infer');
  await page.check('#lod-infer');
  await ready();
  await expectIdle(page, 'mesh', 'infer');
}

async function compareEstimatedLayer(page, marked) {
  const button = page.locator('#lod-infer-hold');
  await button.scrollIntoViewIfNeeded();
  const bounds = await button.boundingBox();
  assert.ok(bounds);
  const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
  await page.evaluate(() => {
    window.holdMesh = window.capturedMesh;
    window.holdSurface = window.capturedSurface;
    window.beforeHold = window.geometryProbe.posts;
  });
  async function verify(hidden) {
    assert.equal(await button.getAttribute('aria-pressed'), String(hidden));
    const frame = await page.evaluate(capture);
    assert.equal(frame.restored, hidden);
    assert.match(await page.textContent('#lod-status'), hidden ? /推断面暂时隐藏$/ : /网格和推断面已显示$/);
    assert.equal(frame.triangles, hidden ? 0 : marked.triangles);
    if (!hidden) assert.equal(frame.recolored, 0);
    assert.ok(await page.evaluate(hidden => scene.lod.inferReady && window.capturedMesh === window.holdMesh &&
      window.capturedSurface === (hidden ? null : window.holdSurface) &&
      window.geometryProbe.posts === window.beforeHold, hidden));
    assert.ok(await page.isChecked('#lod-infer') && await page.isChecked('#lod-infer-mark'));
  }
  const workers = await expectIdle(page, 'mesh', 'infer');
  for (let repeat = 0; repeat < 3; repeat++) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await verify(true);
    await page.mouse.move(4, 4);
    await page.mouse.up();
    await verify(false);
  }
  await button.focus();
  for (const key of ['Space', 'Enter']) {
    await page.keyboard.down(key);
    await page.keyboard.down(key);
    await verify(true);
    await page.keyboard.up(key);
    await verify(false);
  }
  await page.keyboard.down('Space');
  await page.focus('#lod-infer-mark');
  await verify(false);
  await page.keyboard.up('Space');
  await button.focus();
  await page.keyboard.down('Enter');
  await page.keyboard.press('Escape');
  await verify(false);
  await page.keyboard.up('Enter');
  const cdp = await page.context().newCDPSession(page);
  try {
    for (const type of ['touchEnd', 'touchCancel']) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await verify(true);
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [] });
      await verify(false);
    }
  } finally { await cdp.detach(); }
  assert.deepEqual(await expectIdle(page, 'mesh', 'infer'), workers);
}

async function exercise(page) {
  const { count, file } = fixture();
  const infer = page.locator('#lod-infer'), mark = page.locator('#lod-infer-mark');
  const meshReady = () => page.waitForFunction(() => scene.lod?.meshReady && scene.lod.meshTriangles > 0);
  const ready = () => page.waitForFunction(() => scene.lod?.camera.zoom === 5 && scene.lod.meshReady &&
    scene.lod.meshTriangles > 0 && scene.lod.inferReady && scene.lod.inferTriangles > 0);
  await page.goto(pathToFileURL(path.resolve(viewer)).href);
  await page.waitForFunction(() => scene?.info.points && !editor.inputBusy());
  await page.evaluate(watchGeometryWorkers);
  await page.addStyleTag({ content: '#canvas { width: 800px; height: 520px }' });
  await page.locator('#file').setInputFiles(file);
  await page.waitForFunction(n => scene?.info.points === n && !editor.inputBusy(), count);
  assert.equal(await page.textContent('#lod-status'), '');
  await page.selectOption('#field', 'rgb');
  await page.evaluate(() => {
    view = { yaw: 0, pitch: Math.PI / 2, zoom: 5 };
    pointSize.value = 2.4;
    edl.value = .8;
    schedule();
  });
  await page.check('#lod-enable');
  await page.waitForFunction(() => scene.lod?.camera.zoom === 5);
  assert.ok(!await infer.isChecked() && (await infer.isDisabled() || await infer.isHidden()));
  await page.check('#lod-mesh');
  await meshReady();
  const base = await page.evaluate(capture);
  assert.match(await page.textContent('#lod-status'), /原始点已显示 · 网格已显示$/);
  assert.match(await page.getAttribute('#lod-status', 'title'), /个索引样本/);
  const hold = page.locator('#lod-infer-hold');
  assert.ok(base.mesh && !base.center && !base.triangles && await mark.isHidden() && await hold.isHidden());
  await page.evaluate(holdEstimate);
  await infer.check();
  assert.ok(await mark.isVisible() && await mark.isChecked());
  await page.waitForFunction(() => window.releaseEstimate);
  assert.ok(await hold.isHidden());
  await page.evaluate(capture, 1.5);
  assert.match(await page.textContent('#lod-status'), /正在更新视图点/);
  await page.waitForFunction(() => scene.lod.camera.zoom === 1.5);
  assert.equal((await page.evaluate(capture)).triangles, 0);
  assert.doesNotMatch(await page.textContent('#lod-status'), /高清|正在|推断|网格/);
  await page.evaluate(capture, 5);
  await ready();
  await page.evaluate(capture);
  const triangles = await page.evaluate(() => {
    window.newPoseSurface = window.capturedSurface;
    window.releaseEstimate();
    return scene.lod.inferReady && scene.lod.inferTriangles;
  });
  assert.ok(triangles > 0 && await page.isVisible('#lod-infer-status'));
  const marked = await page.evaluate(capture);
  assert.match(await page.textContent('#lod-status'), /网格和推断面已显示$/);
  assert.ok(await page.evaluate(() => window.newPoseSurface === window.capturedSurface), 'Stale pose accepted');
  assert.ok(marked.marked && marked.triangles === triangles && marked.center && marked.added > 0);
  assert.ok(marked.aroundProbe > 0, 'Exercise overlap with a real foreground return');
  assert.ok(marked.added - marked.collar > 80 * 36 * .9, 'Most of the known planar gap should be recovered');
  await checkParallelReplies(page, ready, marked);
  await checkGeometryFailures(page, ready);
  await page.evaluate(capture);
  await compareEstimatedLayer(page, marked);
  await mark.uncheck();
  const plain = await page.evaluate(capture);
  assert.ok(!plain.marked && plain.triangles === triangles && plain.recolored > 0);
  assert.equal(plain.added, marked.added, 'Changing the marker should preserve coverage');

  await hold.focus();
  await page.keyboard.down('Space');
  assert.ok((await page.evaluate(capture)).restored && !await mark.isChecked());
  const moving = await page.evaluate(capture, 3);
  assert.ok(await hold.isHidden() && await hold.getAttribute('aria-pressed') === 'false');
  await page.keyboard.up('Space');
  assert.ok(moving.moving && !moving.mesh && !moving.triangles);
  await page.waitForFunction(() => scene.lod.camera.zoom === 3);
  await page.evaluate(capture, 5);
  await ready();
  for (const control of ['#lod-coverage', '#lod-mesh']) {
    await page.uncheck(control);
    await expectIdle(page);
    assert.ok(await infer.isDisabled() || await infer.isHidden());
    assert.equal((await page.evaluate(capture)).triangles, 0);
    assert.match(await page.textContent('#lod-status'), /原始点已显示$/);
    await page.check(control);
    await meshReady();
    if (!await infer.isChecked()) await infer.check();
    await ready();
    assert.equal((await page.evaluate(capture)).triangles, triangles);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await hold.scrollIntoViewIfNeeded();
  const bounds = await hold.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390);
  await hold.focus();
  await page.keyboard.down('Enter');
  await infer.evaluate(control => control.click());
  await expectIdle(page, 'mesh');
  assert.ok(await hold.isHidden() && await hold.getAttribute('aria-pressed') === 'false');
  await page.keyboard.up('Enter');
  assert.ok((await page.evaluate(capture)).restored, 'Disabling inference must restore the mesh-only pixels');
  assert.match(await page.textContent('#lod-status'), /网格已显示$/);
  assert.ok(await page.isHidden('#lod-infer-status'));
  await infer.check();
  await ready();
  await hold.focus();
  await page.keyboard.down('Space');
  await page.selectOption('#render-mode', 'raw');
  await expectIdle(page);
  await page.evaluate(() => syncFrame());
  assert.match(await page.textContent('#lod-status'), /原始点已显示$/);
  assert.ok(await hold.isHidden() && await hold.getAttribute('aria-pressed') === 'false');
  await page.keyboard.up('Space');
  await page.selectOption('#render-mode', 'depth');
  await ready();
  await expectIdle(page, 'mesh', 'infer');
  await page.uncheck('#lod-enable');
  await expectIdle(page);
  assert.equal(await page.textContent('#lod-status'), '');
  assert.equal(await page.getAttribute('#lod-status', 'title'), null);
  assert.ok(await hold.isHidden());
  await page.check('#lod-enable');
  await ready();
  await expectIdle(page, 'mesh', 'infer');
  assert.equal((await page.evaluate(capture)).triangles, triangles);
  await hold.focus();
  await page.keyboard.down('Enter');
  await page.locator('#file').setInputFiles({ ...file, name: 'replacement.pcd' });
  await page.waitForFunction(() => !scene?.lod && !editor.inputBusy());
  assert.equal(await page.textContent('#lod-status'), '');
  await expectIdle(page);
  assert.ok(await hold.isHidden() && await hold.getAttribute('aria-pressed') === 'false');
  await page.keyboard.up('Enter');
  await page.evaluate(() => {
    view = { yaw: 0, pitch: Math.PI / 2, zoom: 5 };
    schedule();
  });
  await page.check('#lod-enable');
  await ready();
  await expectIdle(page, 'mesh', 'infer');
  assert.equal((await page.evaluate(capture)).triangles, triangles);
  await page.uncheck('#lod-enable');
  await expectIdle(page);
  console.log('Offline inference, worker reuse, failure recovery, stale replies, picking and hold passed',
    { count, triangles, inside: marked.added - marked.collar, collar: marked.collar, recolored: plain.recolored });
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage({ offline: true, hasTouch: true, viewport: { width: 1280, height: 840 }, deviceScaleFactor: 1 });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
    await exercise(page);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
