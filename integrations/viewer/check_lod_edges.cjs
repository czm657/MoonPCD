'use strict';

// Offline, equal-sample LOD regression. LOD_BASELINE optionally supplies
// the previous LOD viewer. LOD_REPORT saves actual WebGL layers and counts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const report = process.env.LOD_REPORT;
const viewer = process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html');
const baseline = process.env.LOD_BASELINE;
const camera = { width: 800, height: 520, zoom: 5 };
const grid = { cols: 112, rows: 64, step: 6, x0: 66.25, y0: 68.25 };
const single = { x: 766.25, y: 248.25 };
const front = 0xf59d58, back = 0x60c3ed, isolated = 0xaff274;

function fixture(layout = grid) {
  const { width, height, zoom } = camera;
  const { cols, rows, step, x0, y0 } = layout;
  const scale = Math.min(width * .36, height * .60) * zoom;
  // Two off-screen anchors fix the normalization at the origin with span 2.
  const records = [[-1, -1, -1, 0], [1, 1, 1, 0]];
  const probes = [];
  function add(x, y, z, rgb) {
    // Inverse of a front-on perspective view, independent of viewer JS.
    const unit = (1 - .22 * z) / scale;
    records.push([(x - width / 2) * unit, (y - height * .48) * unit, z, rgb]);
  }
  // A raised orange panel and the blue layer beneath it share pixel centers.
  // Write near points first so a draw-order-only renderer fails the test.
  for (let j = 18; j < 46; j++) for (let i = 75; i < 97; i++) {
    const x = x0 + i * step, y = y0 + j * step;
    if (j === 32 && [75, 86, 96].includes(i)) probes.push({ x, y, id: records.length });
    add(x, y, .45, front);
  }
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    if (i === 30 || i === 54 || i === 55) continue; // vertical slots 6 and 12 px wide
    // One off-grid return shares its depth with a later neighbor 4 px
    // to the right. Enlarging that neighbor must not steal its pick ID.
    const shifted = i === 12 && j === 13;
    const x = x0 + i * step + (shifted ? 2 : 0), y = y0 + j * step;
    if (shifted) probes.push({ x, y, id: records.length });
    add(x, y, 0, back);
  }
  probes.push({ ...single, id: records.length });
  add(single.x, single.y, 0, isolated);
  const bytes = Buffer.alloc(records.length * 20);
  for (const [i, [x, y, z, color]] of records.entries()) {
    const pos = i * 20;
    bytes.writeFloatLE(x, pos);
    bytes.writeFloatLE(y, pos + 4);
    bytes.writeFloatLE(z, pos + 8);
    bytes.writeUInt32LE(color, pos + 12);
    bytes.writeUInt32LE(i, pos + 16);
  }
  const header = Buffer.from(['VERSION 0.7', 'FIELDS x y z rgb id', 'SIZE 4 4 4 4 4',
    'TYPE F F F U U', 'WIDTH ' + records.length, 'HEIGHT 1', 'POINTS ' + records.length, 'DATA binary', ''].join('\n'));
  return { count: records.length, probes, layout, file: { name: 'slotted.pcd',
    mimeType: 'application/octet-stream', buffer: Buffer.concat([header, bytes]) } };
}

// Executed by Playwright in the viewer. Capture the depth layer during the
// regular render path so the screen-space size policy runs exactly once.
function measure({ camera, grid, single, probes, front, back, isolated, image }) {
  const { width, height } = camera;
  const { cols, rows, step, x0, y0 } = grid;
  if (canvas.clientWidth !== width || canvas.clientHeight !== height || !depthRenderer ||
      fields.value !== 'rgb' || renderMode.value !== 'depth') throw Error('Unexpected rendering configuration');
  const target = document.createElement('canvas');
  target.width = width;
  target.height = height;
  const ctx = target.getContext('2d', { willReadFrequently: true });
  const original = depthRenderer.draw;
  depthRenderer.draw = (...args) => {
    const layer = original(...args);
    ctx.drawImage(layer, 0, 0);
    return layer;
  };
  try { schedule(); syncFrame(); }
  finally { depthRenderer.draw = original; }
  for (const { x, y, id } of probes) {
    const pick = depthRenderer.pick(x, y, width, height, 1);
    if (pick == null || scene.info.indexes[pick] !== id) throw Error('Wrong original point at ' + x + ',' + y);
  }
  for (let i = 0; i < scene.info.count; i++) {
    if (scene.data.getUint32(i * 20 + 16, true) !== scene.info.indexes[i]) throw Error('Wrong id at row ' + i);
  }
  const data = ctx.getImageData(0, 0, width, height).data;
  let interior = 0, holes = 0, wrongLayer = 0, foregroundLeak = 0, rearThroughPanel = 0, occludedCenters = 0;
  let slot6 = 0, slot12 = 0, slotCenter = 0, outside = 0, singlePixels = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = (y * width + x) * 4;
    const hit = data[offset + 3] > 127;
    const rgb = data[offset] << 16 | data[offset + 1] << 8 | data[offset + 2];
    // Classify pixel centers against the known plate cells, not the rendered extent.
    const u = (x + .5 - x0) / step, v = (y + .5 - y0) / step;
    const i = Math.round(u), j = Math.round(v);
    if (Math.hypot(x + .5 - single.x, y + .5 - single.y) < 12) {
      if (hit) {
        if (rgb !== isolated) throw Error('Unexpected point near the solitary return');
        singlePixels++;
      }
    } else if (i < 0 || i >= cols || j < 0 || j >= rows) {
      if (hit) outside++;
    } else if (i === 30 || i === 54 || i === 55) {
      if (!hit) continue;
      if (i === 30) slot6++; else slot12++;
      if (Math.abs(u - (i === 30 ? 30 : 54.5)) * step < 1) slotCenter++;
    } else {
      const raised = i >= 75 && i < 97 && j >= 18 && j < 46;
      if (hit && rgb === front && !raised) foregroundLeak++;
      if (hit && rgb === back && raised) rearThroughPanel++;
      const center = Math.floor(x0 + i * step) + (i === 12 && j === 13 ? 2 : 0);
      if (x === center && y === Math.floor(y0 + j * step)) {
        if (!hit || rgb !== (raised ? front : back)) throw Error('Wrong center color at ' + x + ',' + y);
        if (raised) occludedCenters++;
      }
      // Two cells of guard on either side of the silhouette and gaps.
      if (i >= 2 && i < cols - 2 && j >= 2 && j < rows - 2 &&
          Math.abs(i - 30) > 2 && Math.abs(i - 54.5) > 2.5) {
        interior++;
        if (!hit) holes++;
        else if (rgb !== (raised ? front : back)) wrongLayer++;
      }
    }
  }
  ctx.globalCompositeOperation = 'destination-over';
  ctx.fillStyle = '#10171c';
  ctx.fillRect(0, 0, width, height);
  return { ids: Array.from(scene.info.indexes), camera: scene.lod.camera, nominal: Number(pointSize.value),
    interior, holes, holeFraction: holes / interior, wrongLayer, outside, slot6, slot12, slotCenter,
    foregroundLeak, rearThroughPanel, occludedCenters, singlePixels,
    image: image ? target.toDataURL().split(',')[1] : null };
}

// Exercise both sentinels, empty spans, equal-depth ties and the precision
// needed to distinguish nearby surfaces. No large GPU canvas is required.
function checkSupportGrid() {
  const points = [
    { sx: 3847, sy: 2167, depth: -.25 },
    { sx: -8, sy: -8, depth: .25 },
    { sx: 0, sy: 0, depth: 1 },
    { sx: 1, sy: 1, depth: 1 + Number.EPSILON },
    { sx: .5, sy: .5, depth: 1 + Number.EPSILON },
    { sx: 3848, sy: 2167, depth: 1 },
    { sx: NaN, sy: 0, depth: 1 },
  ];
  while (points.length < 65000) points.push(points[2]);
  const { offsets, sampleX, sampleY, sampleDepth, pad, cols, occluding } = lodSupportGrid(points, 3840, 2160, 3);
  const k = pad * cols + pad;
  const near = { sx: 1.2, sy: 1.1, depth: .4 };
  const far = { sx: 1.8, sy: 1.4, depth: -.2 };
  const adjacent = { sx: .7, sy: .3, depth: .3 };
  const flags = rows => Array.from(lodSupportGrid(rows, 16, 16, 3).occluding);
  return {
    ranges: [offsets[0], offsets[1], offsets[k], offsets[k + 1], offsets.at(-2), offsets.at(-1)],
    samples: [0, 1, 2].map(i => [sampleX[i], sampleY[i], sampleDepth[i]]),
    // All three returns share a grid cell. Only two share a screen pixel.
    flags: [flags([near, adjacent, far]), flags([far, adjacent, near]),
      flags([near, adjacent]), flags([near, { ...far, depth: .399 }])],
    bytes: offsets.byteLength + sampleX.byteLength + sampleY.byteLength + sampleDepth.byteLength + occluding.byteLength,
  };
}

// One foreground return in every coarse tile hides the rear layer from
// the coarse depth estimate. Only the fine cells can confirm that the
// rear layer surrounds the probe. Removing a strip must veto that retry.
function checkMixedLayers() {
  const widths = [];
  for (const pitch of [1, 1.5, 2, 3, 4]) {
    const points = [];
    for (let y = -9; y <= 9; y++) for (let x = -9; x <= 9; x++) {
      points.push({ sx: 64.5 + x * pitch, sy: 64.5 + y * pitch, depth: 0 });
    }
    const probe = points.find(p => p.sx === 64.5 && p.sy === 64.5);
    for (let y = 0; y < 128; y += 8) for (let x = 0; x < 128; x += 8) {
      points.push({ sx: x + 2.5, sy: y + 2.5, depth: .45 });
    }
    const size = (rows, zoom, enhance) => sizeLodPoints(rows, 128, 128, 2.4, zoom, enhance);
    size(points, 4, true);
    const diameter = 2.4 * probe.sizeFactor;
    if (!probe.coreFactor || diameter <= 1 || diameter > 6) throw Error('Missing or oversized rear support');
    widths.push(diameter);
    size(points, 1.3, true);
    if (probe.coreFactor || probe.surfaceSupport) throw Error('Overview used close-up support');
    size(points, 4, false);
    if (probe.coreFactor || probe.surfaceSupport) throw Error('Disabled coverage still changed the rear layer');
    const cut = points.filter(p => p.depth || p.sx <= probe.sx || p.sx >= probe.sx + 6 + pitch);
    size(cut, 4, true);
    if (cut.some(p => !p.depth && p.sx === probe.sx && (p.coreFactor || p.surfaceSupport))) {
      throw Error('Mixed-depth support crossed the missing strip at pitch ' + pitch);
    }
  }
  return widths;
}

// Exercise the full range of subpixel offsets. The odd viewport dimensions
// also check pick alignment when the physical layer is rounded at 125%.
function checkSinglePixels() {
  const width = 639, height = 637, zoom = 5, size = 2.4;
  const points = [];
  for (let u = 0; u < 32; u++) for (let v = 0; v < 32; v++) {
    points.push({ sx: 10 + 20 * u + (u + .5) / 32, sy: 10 + 20 * v + (v + .5) / 32,
      depth: 0, i: points.length, rgb: [1, 0, 0] });
  }
  const original = points.map(({ sx, sy }) => [sx, sy]);
  sizeLodPoints(points, width, height, size, zoom, true);
  const stats = [1, 1.25, 2].map(ratio => {
    const layer = depthRenderer.draw(points, width, height, ratio, size, 0, false,
      { zoom, yaw: 0, pitch: 0 }, false, false);
    const target = document.createElement('canvas');
    target.width = layer.width;
    target.height = layer.height;
    const ctx = target.getContext('2d');
    ctx.drawImage(layer, 0, 0);
    const data = ctx.getImageData(0, 0, layer.width, layer.height).data;
    let painted = 0, centers = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i]) painted++;
    for (const [sx, sy] of original) {
      const x = Math.floor(sx * (layer.width / width)), y = Math.floor(sy * (layer.height / height));
      if (data[(y * layer.width + x) * 4 + 3]) centers++;
    }
    for (const i of [0, 1, 5, 16, 31, 32, 33, 63, 100, 496, 528, 900, 1000, 1023]) {
      if (depthRenderer.pick(...original[i], width, height, .25) !== i) {
        throw Error('Wrong point at subpixel sample ' + i + ' at scale ' + ratio);
      }
    }
    return { ratio, painted, centers };
  });
  sizeLodPoints(points, width, height, size, zoom, false);
  if (points.some((p, i) => p.pixelCenter || p.sx !== original[i][0] || p.sy !== original[i][1])) {
    throw Error('Point projection or alignment flag survived the coverage toggle');
  }
  return stats;
}

// Drop one sample per 6 x 6 patch on a sloping, irregularly spaced plate.
// Compare the actual WebGL layers, including EDL and a color gradient.
function checkSurfaceGaps() {
  const width = 208, height = 192, zoom = 2, size = 1, step = 2.5;
  const cx = width / 2 + .25, cy = height / 2 + .25;
  const points = [];
  for (let j = -12; j <= 12; j++) for (let i = -12; i <= 12; i++) {
    if (i % 6 === 0 && j % 6 === 0) continue;
    const x = (i + .25 * Math.sin(17 * i + 5 * j)) * step;
    const y = (j + .25 * Math.cos(3 * i - 13 * j)) * step;
    points.push({ sx: cx + x, sy: cy + y, depth: (.35 * x + .15 * y) / (width * .36 * zoom),
      rgb: [.68 + x / 150, .52 + y / 150, .21], i: points.length });
  }
  sizeLodPoints(points, width, height, size, zoom, true);
  const target = document.createElement('canvas');
  const ctx = target.getContext('2d', { willReadFrequently: true });
  function render(rows, ratio, fit, magnification = zoom, moving = false, mark = false) {
    const layer = depthRenderer.draw(rows, width, height, ratio, size, .8, mark,
      { zoom: magnification, yaw: 0, pitch: 0 }, false, false, moving, fit);
    target.width = layer.width;
    target.height = layer.height;
    ctx.drawImage(layer, 0, 0);
    return new Uint32Array(ctx.getImageData(0, 0, target.width, target.height).data.buffer);
  }
  for (const args of [[1.99], [zoom, true], [zoom, false, true]]) {
    const off = render(points, 1, false, ...args), on = render(points, 1, true, ...args);
    if (off.some((pixel, i) => pixel !== on[i])) throw Error('Unexpected estimates outside a static close-up');
  }
  // At 133% the framebuffer width rounds up and its height rounds down.
  const results = [1, 1.25, 1.33, 2].map(ratio => {
    const off = render(points, ratio, false), on = render(points, ratio, true);
    let holes = 0, recovered = 0, missingCell = 0;
    for (let k = 0; k < off.length; k++) {
      if (off[k]) {
        if (on[k] !== off[k]) throw Error('Reconstruction changed a previously visible pixel');
        continue;
      }
      const x = (k % target.width + .5) * width / target.width;
      const y = (Math.floor(k / target.width) + .5) * height / target.height;
      if (on[k] && !points.some(p => (p.sx - x) ** 2 + (p.sy - y) ** 2 <= 9)) {
        throw Error('Estimate farther than 3 CSS pixels from the nearest projected return');
      }
      const u = (x - cx) / step, v = (y - cy) / step;
      if (Math.max(Math.abs(u), Math.abs(v)) > 9) continue;
      holes++;
      if (!on[k]) continue;
      if (!recovered && depthRenderer.pick(x, y, width, height, .1) !== null) throw Error('Estimate acquired an ID');
      recovered++;
      if (Math.max(Math.abs(u - 6 * Math.round(u / 6)), Math.abs(v - 6 * Math.round(v / 6))) <= .5) missingCell++;
    }
    if (!missingCell || recovered < .25 * holes) throw Error('Failed to recover supported gaps at scale ' + ratio);
    return { ratio, holes, recovered, missingCell };
  });
  // The same tiny gap must remain open across a depth jump, a color
  // boundary or a non-planar neighborhood. A few original cores without
  // enlarged footprints also exercise the old four-ray rejection path.
  const around = (a, b, sizeFactor) => [[a, 0], [-a, 0], [0, a], [0, -a], [b, b], [-b, -b], [-b, b], [b, -b]]
    .map(([x, y], i) => ({ sx: cx + .25 + x, sy: cy + .25 + y, i, depth: 0,
      sizeFactor, surfaceSupport: i === 0, rgb: [.7, .4, .2] }));
  const ring = around(2, 1, 1);
  const center = rows => render(rows, 1, true, 5)[width * Math.floor(cy) + Math.floor(cx)];
  if (!center(ring)) throw Error('Missing core-supported estimate');
  if (center(ring.map(p => ({ ...p, depth: p.sx > cx ? .45 : 0 })))) throw Error('Joined different depths');
  if (center(ring.map(p => ({ ...p, depth: p.i < 4 ? .014 : 0 })))) throw Error('Ignored plane residual');
  if (center(ring.map(p => p.sx > cx ? { ...p, rgb: [.1, .8, .5] } : p))) throw Error('Joined different colors');
  if (center(around(4, 3, 5))) throw Error('Large footprints stood in for nearby source centers');
  return results;
}

async function checkSelectedRecord(page, sample, toggle) {
  const { x, y, id } = sample.probes[1]; // foreground with a coincident rear return
  await page.locator('#canvas').click({ position: { x, y } });
  const selectedIds = () => page.evaluate(() => Array.from(selected, i => scene.info.indexes[i]));
  assert.deepEqual(await selectedIds(), [id]);
  await toggle.uncheck();
  assert.deepEqual(await selectedIds(), [id]);
  await toggle.check();
  assert.deepEqual(await selectedIds(), [id]);
  await page.click('#edit-keep');
  await page.waitForFunction(() => scene.info.points === 1 && !editor.inputBusy());
  assert.ok(await toggle.isHidden(), 'Reconstruction must be hidden outside LOD');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#edit-save')]);
  const saved = fs.readFileSync(await download.path());
  const marker = 'DATA binary\n';
  const start = sample.file.buffer.indexOf(marker) + marker.length + id * 20;
  assert.deepEqual(saved.subarray(saved.indexOf(marker) + marker.length), sample.file.buffer.subarray(start, start + 20));
}

async function capture(browser, src, sample, label) {
  const page = await browser.newPage({ offline: true, viewport: { width: 1280, height: 840 }, deviceScaleFactor: 1 });
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:/.test(request.url())) errors.push(request.url()); });
    await page.goto(pathToFileURL(path.resolve(src)).href);
    await page.waitForFunction(() => scene?.info.points && !editor.inputBusy());
    if (label === 'candidate') {
      const grid4k = await page.evaluate(checkSupportGrid);
      assert.deepEqual(grid4k.ranges, [0, 1, 1, 2, 2, 3]);
      assert.deepEqual(grid4k.samples, [[-8, -8, .25], [1, 1, 1 + Number.EPSILON], [3847, 2167, -.25]]);
      assert.deepEqual(grid4k.flags, [[1, 0, 0], [0, 0, 1], [0, 0], [0, 0]]);
      assert.ok(grid4k.bytes < 10 * 1024 ** 2, '4K support grid exceeded 10 MiB');
      console.log('4K support grid bytes:', grid4k.bytes);
      console.log('Mixed-depth probe diameters:', await page.evaluate(checkMixedLayers));
    }
    await page.addStyleTag({ content: '#canvas { width: 800px; height: 520px }' });
    await page.locator('#file').setInputFiles(sample.file);
    await page.waitForFunction(n => scene?.info.points === n && !editor.inputBusy(), sample.count);
    await page.selectOption('#render-mode', 'depth');
    await page.selectOption('#field', 'rgb');
    await page.evaluate(zoom => {
      edl.value = 0;
      pointSize.value = 2.4;
      view = { zoom, yaw: 0, pitch: Math.PI / 2 };
      schedule();
    }, camera.zoom);
    await page.check('#lod-enable');
    await page.waitForFunction(zoom => scene.lod?.camera.zoom === zoom, camera.zoom);
    const options = {
      camera, grid: sample.layout, single, front, back, isolated, probes: sample.probes, image: Boolean(report),
    };
    const { ids, image, ...metrics } = await page.evaluate(measure, options);
    if (label !== 'baseline') {
      const toggle = page.locator('#lod-reconstruct');
      assert.ok(await toggle.isVisible() && !await toggle.isChecked(), 'Reconstruction must be opt-in');
      await toggle.check();
      const fitted = await page.evaluate(measure, { ...options, image: false });
      assert.deepEqual(fitted.ids, ids);
      assert.deepEqual(fitted.camera, metrics.camera);
      for (const key of ['wrongLayer', 'outside', 'slot6', 'slot12', 'foregroundLeak', 'rearThroughPanel']) {
        assert.equal(fitted[key], 0, 'Local estimates crossed a boundary: ' + key);
      }
      assert.equal(fitted.singlePixels, metrics.singlePixels);
      assert.equal(fitted.occludedCenters, metrics.occludedCenters);
      assert.ok(fitted.holes < metrics.holes, 'Reconstruction should reduce gaps without changing IDs');
      metrics.reconstructedHoles = fitted.holes;
      await page.uncheck('#lod-coverage');
      assert.ok(await toggle.isDisabled());
      await page.check('#lod-coverage');
      assert.ok(await toggle.isEnabled());
      if (label === 'candidate') await checkSelectedRecord(page, sample, toggle);
    }
    if (label === 'candidate') {
      metrics.gaps = await page.evaluate(checkSurfaceGaps);
      metrics.subpixels = await page.evaluate(checkSinglePixels);
      for (const { ratio, centers, painted } of metrics.subpixels) {
        assert.equal(centers, 1024, 'Missing sparse points at scale ' + ratio);
        if (ratio === 1) assert.equal(painted, centers, 'Single-pixel returns must stay compact');
      }
    }
    if (image) fs.writeFileSync(path.join(report, 'edges-' + label + '.png'), Buffer.from(image, 'base64'));
    assert.deepEqual(errors, []);
    assert.deepEqual(ids, Array.from({ length: sample.count - 2 }, (_, i) => i + 2));
    assert.equal(metrics.occludedCenters, 22 * 28);
    assert.equal(metrics.nominal, 2.4);
    assert.deepEqual(metrics.camera, { zoom: camera.zoom, yaw: 0, pitch: Math.PI / 2 });
    return { samples: ids.length, ...metrics };
  } finally { await page.close(); }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    if (report) fs.mkdirSync(report, { recursive: true });
    const sample = fixture();
    const before = baseline ? await capture(browser, baseline, sample, 'baseline') : null;
    const after = await capture(browser, viewer, sample, 'candidate');
    // Unlike the aligned plate, the edge of this one crosses pixel corners.
    const shifted = { ...grid, step: 6.2, x0: 49.21, y0: 61.15 };
    const fractional = await capture(browser, viewer, fixture(shifted), 'fractional');
    assert.equal(fractional.slot6 + fractional.slot12 + fractional.foregroundLeak +
      fractional.rearThroughPanel + fractional.outside, 0, 'Fractional projection crossed a real boundary');
    const result = JSON.stringify({ width: camera.width, height: camera.height, pitchPx: grid.step, before, after,
      fractional: { layout: shifted, ...fractional } }, null, 2);
    console.log(result);
    if (report) fs.writeFileSync(path.join(report, 'edges.json'), result + '\n');
    assert.equal(after.slotCenter, 0, 'The center strips of the 6 px and 12 px slots must stay clear');
    assert.equal(after.slot6 + after.slot12, 0, 'Keep both slots clear up to the side walls');
    assert.ok(after.singlePixels >= 1 && after.singlePixels <= 6, 'Isolated return must stay compact');
    assert.equal(after.outside, 0, 'Expanded sprites leaked outside free edges');
    assert.equal(after.foregroundLeak, 0, 'Front panel leaked onto the rear surface');
    assert.equal(after.rearThroughPanel, 0, 'Background returns must not peek through the raised panel');
    // CI may have only the current build. A disabled enhancement leaves
    // about 89% of this regular 6 px test grid uncovered.
    assert.ok(after.holes + after.wrongLayer < after.interior * .025, 'Keep the two-layer plate at least 97.5% covered');
    if (before) {
      assert.equal(before.interior, after.interior);
      assert.ok(after.wrongLayer <= before.wrongLayer, 'Do not expose more of the rear layer');
      assert.ok(after.holes <= before.holes, 'Default surface coverage regressed');
      assert.ok(after.reconstructedHoles < before.holes, 'Expected fewer uncovered interior pixels at the same source IDs');
      assert.ok(after.reconstructedHoles + after.wrongLayer < before.holes + before.wrongLayer,
        'A rear point visible through the raised panel does not count as successful coverage');
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
