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

function fixture() {
  const { width, height, zoom } = camera;
  const { cols, rows, step, x0, y0 } = grid;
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
  return { count: records.length, probes, file: { name: 'slotted.pcd',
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

async function capture(browser, src, sample, label) {
  const page = await browser.newPage({ offline: true, viewport: { width: 1280, height: 840 }, deviceScaleFactor: 1 });
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:/.test(request.url())) errors.push(request.url()); });
    await page.goto(pathToFileURL(path.resolve(src)).href);
    await page.waitForFunction(() => scene?.info.points && !editor.inputBusy());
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
    const { ids, image, ...metrics } = await page.evaluate(measure, {
      camera, grid, single, front, back, isolated, probes: sample.probes, image: Boolean(report),
    });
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
    const result = JSON.stringify({ width: camera.width, height: camera.height, pitchPx: grid.step, before, after }, null, 2);
    console.log(result);
    if (report) fs.writeFileSync(path.join(report, 'edges.json'), result + '\n');
    assert.equal(after.slotCenter, 0, 'The center strips of the 6 px and 12 px slots must stay clear');
    assert.equal(after.slot6 + after.slot12, 0, 'Keep both slots clear up to the side walls');
    assert.ok(after.singlePixels >= 1 && after.singlePixels <= 6, 'Isolated return must stay compact');
    assert.equal(after.outside, 0, 'Expanded sprites leaked outside free edges');
    assert.equal(after.foregroundLeak, 0, 'Front panel leaked onto the rear surface');
    // CI may have only the current build. A disabled enhancement leaves
    // about 89% of this regular 6 px test grid uncovered.
    assert.ok(after.holes + after.wrongLayer < after.interior / 2, 'Most of the test plate must have the correct layer');
    if (before) {
      assert.equal(before.interior, after.interior);
      assert.ok(after.wrongLayer <= before.wrongLayer, 'Do not expose more of the rear layer');
      assert.ok(after.holes < before.holes, 'Expected fewer uncovered interior pixels at the same source IDs');
      assert.ok(after.holes + after.wrongLayer < before.holes + before.wrongLayer,
        'A rear point visible through the raised panel does not count as successful coverage');
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
