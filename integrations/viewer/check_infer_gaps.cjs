'use strict';

// Synthetic, single-view gaps. Keep the channel labels out of the estimator.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, 'web', 'infer.js'), 'utf8');
const infer = Function('"use strict";\n' + source + '\nreturn inferLodSurfaces;')();
const width = 320, height = 240, zoom = 5, scale = .36 * width * zoom;
const cross = (x, y) => (Math.abs(x) < 108 && Math.abs(y) < 16) || (Math.abs(x) < 18 && Math.abs(y) < 52);
const arc = (x, y) => Math.abs(x) < 108 && Math.abs(y - .0035 * x * x) < 16;
const bridges = [];

function check(name, { gap = cross, slit = 0, topOnly = false, jump = 0, bend = 0 } = {}) {
  const channel = (x, y) => Math.abs(x) < slit / 2 && (!topOnly || y < 0);
  const plane = (x, y) => 40 + .16 * x - .07 * y + (x < 0 ? 0 : jump + bend * x);
  const xyz = [], rgb = [];
  let seed = 31, missing = 0;
  function jitter() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 2 ** 31 - 1) * .8;
  }
  // One sample per retained 2x2 cell. Removing a narrow exit must not
  // move any of the neighbouring returns.
  for (let y = 1 - height / 2; y < height / 2; y += 2) for (let x = 1 - width / 2; x < width / 2; x += 2) {
    const u = x + jitter(), v = y + jitter(), z = plane(u, v);
    if (channel(x, y)) continue;
    if (gap(x, y)) { missing += 4; continue; }
    xyz.push(u + width / 2, v + height / 2, z / (scale + .22 * z));
    rgb.push(.3, .4, .5);
  }
  const args = [Float64Array.from(xyz), Float32Array.from(rgb), width, height, zoom];
  const { vertices, indices } = infer(...args);
  const mask = new Uint8Array(width * height);
  const sheet = new Map();
  const point = i => {
    const j = 6 * indices[i], z = vertices[j + 2];
    assert.ok(vertices[j] >= 0 && vertices[j] <= width && vertices[j + 1] >= 0 && vertices[j + 1] <= height);
    return [vertices[j] - width / 2, vertices[j + 1] - height / 2, scale * z / (1 - .22 * z)];
  };
  const side = (a, b, x, y) => (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
  for (let i = 0; i < indices.length; i += 3) {
    const a = point(i), b = point(i + 1), c = point(i + 2);
    const area = side(a, b, c[0], c[1]);
    assert.ok(area > 0, name + ': invalid face');
    const left = Math.floor(Math.min(a[0], b[0], c[0])), right = Math.ceil(Math.max(a[0], b[0], c[0]));
    const top = Math.floor(Math.min(a[1], b[1], c[1])), bottom = Math.ceil(Math.max(a[1], b[1], c[1]));
    if (jump || bend) {
      assert.ok(left >= 0 || right <= 0, name + ': triangle crossed the break');
      for (let j = i; j < i + 3; j++) {
        const id = indices[j];
        if (sheet.has(id)) assert.equal(sheet.get(id), left >= 0, name + ': sheets share a vertex');
        sheet.set(id, left >= 0);
      }
    }
    // Check depth at covered pixel centres, allowing harmless changes in tessellation.
    for (let y = top + .5; y < bottom; y++) for (let x = left + .5; x < right; x++) {
      const u = side(b, c, x, y), v = side(c, a, x, y), w = side(a, b, x, y);
      if (Math.min(u, v, w) < -1e-8) continue;
      const z = (u * a[2] + v * b[2] + w * c[2]) / area;
      assert.ok(Math.abs(z - plane(x, y)) < .01, name + ': inconsistent depth');
      mask[(y + (height - 1) / 2) * width + x + (width - 1) / 2] = 1;
    }
  }
  let covered = 0, crossed = 0;
  for (let j = 0; j < height; j++) {
    let span = 0;
    for (let i = 0; i < width; i++) {
      if (!mask[j * width + i]) continue;
      const x = i - width / 2, y = j - height / 2;
      if (channel(x + .5, y + .5)) span++;
      else if (gap(x - (i % 2) + 1, y - (j % 2) + 1)) covered++;
    }
    if (slit && span === slit) crossed++;
  }
  if (crossed) bridges.push({ name, crossed });
  if (!slit && !jump && !bend) {
    const ordinary = infer(...args, true, false);
    assert.ok(indices.length > ordinary.indices.length, name + ': no additional geometry');
    assert.ok(covered > missing / 4, name + ': insufficient planar recovery');
  }
}

check('closed cross');
check('closed arc', { gap: arc });
check('single exit', { slit: 4, topOnly: true });
check('through 4px', { slit: 4 });
check('through 8px', { slit: 8 });
check('arc through 4px', { gap: arc, slit: 4 });
check('depth step', { jump: 12 });
check('slope break', { bend: .32 });
assert.deepEqual(bridges, [], 'Estimated faces sealed an open channel');
console.log('Large-gap planes, open channels and depth breaks passed.');
