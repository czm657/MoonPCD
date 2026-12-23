'use strict';

// Compare the normal draw path on local public scans with a fixed camera.
// Requires LOD_BASELINE, LOD_VIEWER, LOD_WALL, LOD_PUBLIC and CHROME_BIN.
// Set LOD_REPORT to save the individual raw 800 × 520 depth layers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const width = 800, height = 520;
const report = process.env.LOD_REPORT;
const scans = [
  { name: '城堡石墙', file: process.env.LOD_WALL, count: 474444, yaw: 3.07, pitch: .27, continuous: true },
  { name: '圣诞蕨', file: process.env.LOD_PUBLIC, count: 299090, yaw: .48, pitch: .73 },
];

async function capture(browser, viewer, scan, label) {
  const page = await browser.newPage({ offline: true, viewport: { width: 1280, height: 840 }, deviceScaleFactor: 1 });
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', msg => {
      if (msg.type() === 'error' || /GL_INVALID|GL ERROR/.test(msg.text())) errors.push(msg.text());
    });
    page.on('request', req => { if (/^https?:/.test(req.url())) errors.push(req.url()); });
    await page.goto(pathToFileURL(path.resolve(viewer)).href);
    await page.waitForFunction(() => scene?.info.points && !editor.inputBusy());
    await page.addStyleTag({ content: '#canvas { width: 800px; height: 520px }' });
    await page.locator('#file').setInputFiles(scan.file);
    await page.waitForFunction(n => scene?.info.points === n && !editor.inputBusy(), scan.count);
    await page.selectOption('#render-mode', 'depth');
    await page.selectOption('#field', 'rgb');
    const camera = { zoom: 5, yaw: scan.yaw, pitch: scan.pitch };
    await page.evaluate(camera => {
      edl.value = .8;
      pointSize.value = 2.4;
      // Isolate the renderer with the original index sample on both builds.
      const refinement = document.querySelector('#lod-refine');
      if (refinement) refinement.checked = false;
      view = camera;
      schedule();
    }, camera);
    await page.check('#lod-enable');
    await page.waitForFunction(camera => scene.lod?.camera.zoom === camera.zoom &&
      scene.lod.camera.yaw === camera.yaw && scene.lod.camera.pitch === camera.pitch, camera);
    const frame = await page.evaluate(({ width, height, save }) => {
      if (canvas.clientWidth !== width || canvas.clientHeight !== height || !depthRenderer) {
        throw Error('Unexpected rendering configuration');
      }
      const target = document.createElement('canvas');
      target.width = width;
      target.height = height;
      const ctx = target.getContext('2d', { willReadFrequently: true });
      const drawDepth = depthRenderer.draw;
      let config;
      depthRenderer.draw = (...args) => {
        const layer = drawDepth(...args);
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(layer, 0, 0);
        const gl = layer.getContext('webgl2');
        config = gl.getParameter(gl.VERSION);
        return layer;
      };
      const drawAt = (enable) => {
        document.querySelector('#lod-coverage').checked = enable;
        schedule();
        syncFrame();
        const probes = [];
        for (let y = 8; y < height; y += 12) for (let x = 8; x < width; x += 12) {
          const pick = depthRenderer.pick(x, y, width, height, 1);
          probes.push(pick == null ? null : scene.info.indexes[pick]);
        }
        const raw = ctx.getImageData(0, 0, width, height).data;
        // Pack bytes rather than returning over a million individual numbers.
        let binary = '';
        for (let offset = 0; offset < raw.length; offset += 16384) {
          binary += String.fromCharCode(...raw.subarray(offset, offset + 16384));
        }
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = '#1a1816';
        ctx.fillRect(0, 0, width, height);
        ctx.globalCompositeOperation = 'source-over';
        return { pixels: btoa(binary), probes, png: save ? target.toDataURL().split(',')[1] : null };
      };
      try {
        return { on: drawAt(true), off: drawAt(false), config, camera: scene.lod.camera,
          ids: Array.from(scene.info.indexes) };
      } finally {
        depthRenderer.draw = drawDepth;
      }
    }, { width, height, save: Boolean(report) });
    assert.deepEqual(errors, []);
    assert.deepEqual(frame.camera, camera);
    assert.match(frame.config, /WebGL 2/);
    if (report) {
      fs.writeFileSync(path.join(report, `${scan.name}-${label}-近景.png`), Buffer.from(frame.on.png, 'base64'));
    }
    return frame;
  } finally {
    await page.close();
  }
}

function compare(before, after, continuous) {
  assert.deepEqual(after.ids, before.ids, 'Render comparison requires identical sampled point IDs');
  assert.deepEqual(after.on.probes, before.on.probes, 'Visual surface reconstruction changed picking');
  assert.deepEqual(after.off.probes, before.off.probes);
  assert.equal(after.off.pixels, before.off.pixels, 'Coverage off must preserve the reference pixels');
  const a = Buffer.from(before.on.pixels, 'base64'), b = Buffer.from(after.on.pixels, 'base64');
  let coveredBefore = 0, coveredAfter = 0, removed = 0, added = 0, difference = 0, changed = 0;
  for (let i = 0; i < a.length; i += 4) {
    coveredBefore += Number(a[i + 3] > 0);
    coveredAfter += Number(b[i + 3] > 0);
    if (!a[i + 3] && b[i + 3]) added++;
    if (a[i + 3] && !b[i + 3]) removed++;
    if (!a[i + 3] || !b[i + 3]) continue;
    const delta = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    difference += delta;
    if (delta > 2) changed++;
  }
  assert.equal(removed, 0);
  assert.ok(coveredBefore > 0);
  if (continuous) {
    assert.ok(added >= coveredBefore * .04, 'Expected increased local coverage on the supported stone wall');
    assert.ok(changed >= coveredBefore * .05, 'Expected local color blending');
  } else {
    assert.ok(added < coveredBefore * .02, 'The thin, sparse scan must keep open gaps');
  }
  return { camera: after.camera, samples: after.ids.length, coveredBefore, coveredAfter, added, removed,
    colorChangedOver2: changed, meanMaxChannelDelta255: difference / coveredBefore,
    identicalPickProbes: after.on.probes.length,
    matchedPointProbes: after.on.probes.filter(id => id !== null).length };
}

(async () => {
  const baseline = process.env.LOD_BASELINE, viewer = process.env.LOD_VIEWER;
  assert.ok(baseline && viewer && scans.every(scan => scan.file), 'Supply both viewers and both local real scans');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    if (report) fs.mkdirSync(report, { recursive: true });
    const results = [];
    for (const scan of scans) {
      const before = await capture(browser, baseline, scan, '第九阶段');
      const after = await capture(browser, viewer, scan, '第十阶段');
      results.push({ scan: scan.name, sourcePoints: scan.count, ...compare(before, after, scan.continuous) });
    }
    const result = JSON.stringify({ width, height, edl: .8, nominal: 2.4, results }, null, 2);
    console.log(result);
    if (report) fs.writeFileSync(path.join(report, 'real-scans.json'), result + '\n');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
