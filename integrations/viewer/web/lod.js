'use strict';

// Conservative AABB projection. Depending on the view, visit only nodes
// that intersect the canvas, with a margin for their rasterized sprites.
function lodScore(camera) {
  const { width, height, normal, view, pixel } = camera;
  const { magnitude, center, span } = normal;
  const project = cameraProjection(width, height, view);
  const p = {};
  const normalize = (v, axis) => (v / magnitude - center[axis]) / span * 2;
  return (x, y, z, u, v, w) => {
    const loX = normalize(x, 0), hiX = normalize(u, 0);
    const loY = normalize(y, 1), hiY = normalize(v, 1);
    const loZ = normalize(z, 2), hiZ = normalize(w, 2);
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity, front = 0;
    for (let i = 0; i < 8; i++) {
      project(i & 1 ? hiX : loX, i & 2 ? hiY : loY, i & 4 ? hiZ : loZ, p);
      if (p.depth >= 1 / .22 || !Number.isFinite(p.sx) || !Number.isFinite(p.sy)) continue;
      front++;
      left = Math.min(left, p.sx);
      right = Math.max(right, p.sx);
      top = Math.min(top, p.sy);
      bottom = Math.max(bottom, p.sy);
    }
    if (!front) return -1;
    if (front < 8) return Number.MAX_VALUE;
    if (right < -8 || bottom < -8 || left > width + 8 || top > height + 8) return -1;
    return Math.max(0, Math.hypot(right - left, bottom - top) - pixel);
  };
}

// When the validated source fits beside the tree, use spare view slots
// for original returns that were collapsed into the same voxel. Never
// replace an existing LOD representative or invent a synthetic record.
function refineLodView(camera, source, info, base, limit, getters) {
  const { width, height, view, normal: { center, magnitude, span } } = camera;
  const { points, stride, fields } = info;
  const data = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const [x, y, z] = ['x', 'y', 'z'].map(name => {
    const field = fields.find(f => f.name === name);
    const read = data[getters[field.type]].bind(data);
    return offset => read(offset + field.offset, true);
  });
  const project = cameraProjection(width, height, view);
  const pixel = {};
  const mask = new Uint8Array(points);
  for (const id of base) mask[id] = 1;
  let available = 0;
  for (let i = 0, offset = 0; i < points; i++, offset += stride) {
    if (mask[i]) continue;
    project((x(offset) / magnitude - center[0]) / span * 2,
      (y(offset) / magnitude - center[1]) / span * 2,
      (z(offset) / magnitude - center[2]) / span * 2, pixel);
    if (Math.abs(pixel.depth) <= 2 && pixel.sx >= 0 && pixel.sx < width && pixel.sy >= 0 && pixel.sy < height) {
      mask[i] = 2;
      available++;
    }
  }
  const added = Math.min(available, limit - base.length);
  if (!added) return null;
  const indexes = new Int32Array(base.length + added);
  const bytes = new Uint8Array(indexes.length * stride);
  // Evenly sample candidates in input order, merging with the original
  // IDs in a single pass. The output stays sorted and free of duplicate IDs.
  let extra = 0, rank = 0, pos = 0;
  for (let i = 0; i < points; i++) {
    if (!mask[i]) continue;
    if (mask[i] === 2) {
      if (rank++ !== Math.floor((extra + .5) * available / added)) continue;
      extra++;
    }
    indexes[pos] = i;
    bytes.set(source.subarray(i * stride, (i + 1) * stride), pos * stride);
    pos++;
  }
  return { indexes, bytes, added };
}

function runLodWorker(decoder, getters) {
  let index = null, limit = 0, source = null;
  const checked = value => {
    if (value.info.error) throw new Error(value.info.error);
    return value;
  };
  const checkStatus = value => { if (value) throw new Error(value); };
  const read = async (file, offset, length) => {
    const bytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    if (bytes.length !== length) throw new Error('细节索引遇到短读，请重新打开点云。');
    return bytes;
  };
  async function build(file) {
    const start = performance.now();
    const prefixOf = f => read(f, 0, Math.min(65536, f.size));
    let prefix = await prefixOf(file);
    let readBytes = prefix.length;
    let sourceBinary = true;
    let session = decoder.lod_session(prefix, file.size);
    if (session.info.error?.includes('require DATA binary')) {
      const cap = 128 * 1024 ** 2;
      if (file.size > cap) throw new Error('非 binary 输入超过 128 MiB。');
      checked(decoder.edit_size(prefix));
      const packed = checked(decoder.edit_binary(await read(file, 0, file.size)));
      sourceBinary = false;
      readBytes += file.size;
      file = new File([packed.bytes], 'internal.pcd');
      prefix = await prefixOf(file);
      session = decoder.lod_session(prefix, file.size);
    }
    const { points, dataOffset, stride } = checked(session).info;
    limit = Math.min(65000, Math.floor(8 * 1024 ** 2 / stride));
    // With at most 16 MiB of source records the tree payload and this
    // extra buffer together still fit the existing 32 MiB record budget.
    if (points > limit && points <= 1048576 && points * stride <= 16 * 1024 ** 2) {
      source = new Uint8Array(points * stride);
    }
    const capacity = Math.floor(4 * 1024 ** 2 / stride);
    if (Math.ceil(points / capacity) > 16384) throw new Error('源文件超过 LOD 数据块上限 16,384。');
    async function pass(step, kind) {
      let reportAt = 0;
      const block = first => read(file, dataOffset + first * stride,
        Math.min(capacity, points - first) * stride);
      let next = block(0);
      for (let first = 0; first < points; first += capacity) {
        const count = Math.min(capacity, points - first);
        const bytes = await next;
        if (first + count < points) {
          // Keep one I/O request in flight while checking the current block.
          next = block(first + count);
          next.catch(() => {}); // The next iteration observes its error.
        }
        checkStatus(step(first, bytes));
        if (source && kind === 'index') source.set(bytes, first * stride);
        if (sourceBinary) readBytes += bytes.length;
        if (first + count === points || performance.now() >= reportAt) {
          self.postMessage({ kind, done: first + count, points, readBytes });
          reportAt = performance.now() + 150;
        }
      }
    }
    await pass(session.scan, 'bounds');
    checkStatus(session.begin());
    await pass(session.add, 'index');
    const stats = checked(session.finish()).info;
    index = session;
    self.postMessage({ kind: 'ready', ...stats, readBytes, cacheBytes: source?.byteLength ?? 0,
      ms: Math.round(performance.now() - start) });
  }
  self.onmessage = async ({ data }) => {
    try {
      if (data.file) {
        await build(data.file);
      } else if (data.camera && index) {
        const start = performance.now();
        const result = checked(index.view(limit, lodScore(data.camera)));
        const base = result.info.indexes;
        const detail = source && data.camera.refine && base.length < limit
          ? refineLodView(data.camera, source, index.info, base, limit, getters) : null;
        const ids = detail?.indexes ?? Int32Array.from(base);
        const bytes = detail?.bytes ?? result.bytes;
        const transfer = [ids.buffer];
        if (bytes.byteLength) transfer.push(bytes.buffer);
        self.postMessage({ kind: 'view', id: data.id, camera: data.camera, indexes: ids,
          bytes, added: detail?.added ?? 0, ms: Math.round(performance.now() - start) }, transfer);
      }
    } catch (e) { self.postMessage({ kind: 'error', error: e.message }); }
  };
}

function createLodViewer() {
  const control = byId('lod-enable');
  const refine = byId('lod-refine');
  const label = byId('lod-label');
  const status = byId('lod-status');
  let state = null, timer = 0, revision = 0;

  function clearJob() {
    clearTimeout(timer);
    timer = 0;
    revision++;
    state?.worker.terminate();
  }

  function stop(restore = true) {
    clearJob();
    const old = state;
    state = null;
    control.checked = false;
    byId('lod-refine-label').hidden = true;
    byId('lod-coverage-label').hidden = true;
    surfaceLight.disabled = false;
    surfels.disabled = false;
    status.textContent = '';
    if (!restore || !old || old.scene !== scene || !scene.lod) return;
    Object.assign(scene, old.base);
    delete scene.canvasOrder;
    delete scene.lod;
    selected.clear();
    byId('summary').textContent = scene.summary;
    showSelection();
    recolor();
  }

  function opened() {
    label.hidden = scene.info.compared !== undefined || !scene.normal || !scene.points.length;
  }

  function fail(message) {
    stop();
    status.textContent = '细节索引未应用 · ' + message;
  }

  function camera() {
    return { width: canvas.clientWidth, height: canvas.clientHeight, normal: scene.normal,
      refine: Boolean(state?.ready?.cacheBytes && refine.checked && view.zoom >= 2),
      view: { ...view }, pixel: Math.min(4, Math.max(2, Number(pointSize.value))) };
  }
  const key = c => [c.width, c.height, c.view.yaw, c.view.pitch, c.view.zoom, c.pixel, c.refine].join('/');
  const locked = () => Boolean(gesture || selected.size || editor.inputBusy());

  function consider() {
    if (!state?.ready || state.waiting || state.scene !== scene || locked()) return;
    const snapshot = camera();
    const token = key(snapshot);
    if (token === state.key || !snapshot.width || !snapshot.height) return;
    state.key = token;
    clearTimeout(timer);
    const id = ++revision;
    const current = state;
    timer = setTimeout(() => {
      if (current !== state || locked()) {
        if (state === current) current.key = null;
        return;
      }
      state.waiting = true;
      state.worker.postMessage({ id, camera: snapshot });
    }, 110);
  }

  function present(message) {
    if (message.id !== revision || key(message.camera) !== key(camera()) || locked()) {
      state.key = null;
      return;
    }
    const { indexes, bytes } = message;
    const info = { ...state.base.info, count: indexes.length, indexes };
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const axes = ['x', 'y', 'z'].map(name => info.fields.find(field => field.name === name));
    const { magnitude, span, center } = scene.normal;
    const points = Array.from(indexes, (_, i) => ({
      i, sx: 0, sy: 0, depth: 0,
      coord: axes.map((field, axis) => (readValue(data, info.stride, i, field) / magnitude - center[axis]) / span * 2),
    }));
    const summary = number.format(info.points) + ' 点 · 空间细节 · 本视图 ' + number.format(points.length) + ' 个原始点';
    scene.lod = { ...state.ready, viewId: message.id, camera: message.camera.view, viewMs: message.ms,
      added: message.added, viewBytes: bytes.length + indexes.byteLength };
    surfaceLight.disabled = true;
    surfels.disabled = true;
    byId('lod-coverage-label').hidden = renderMode.value !== 'depth';
    byId('lod-refine-label').hidden = !state.ready.cacheBytes;
    Object.assign(scene, { info, data, points, summary, canvasOrder: null });
    byId('summary').textContent = summary;
    status.textContent = number.format(state.ready.samples) + ' 个索引样本 · ' +
      number.format(points.length) + ' 个视图点' +
      (message.added ? '（含补载 ' + number.format(message.added) + ' 个）' : '') + ' · ' + message.ms + ' ms';
    editor.refresh();
    recolor();
  }

  function start() {
    if (label.hidden || editor.inputBusy() || !scene) { control.checked = false; return; }
    const source = editor.source();
    if (!source) { control.checked = false; return; }
    if (renderMode.value === 'spark') {
      renderMode.value = depthRenderer ? 'depth' : 'raw';
      updateRendererControls();
    }
    selected.clear();
    showSelection();
    const script = `const exports = {};
      ${byId('decoder').textContent}
      ${cameraProjection}
      ${lodScore}
      ${refineLodView}
      (${runLodWorker})(exports, ${JSON.stringify(getters)});`;
    const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
    try {
      const worker = new Worker(url);
      const { info, data, points, summary } = scene;
      const current = { worker, scene, base: { info, data, points, summary }, ready: null, key: null };
      state = current;
      status.textContent = '扫描文件范围…';
      worker.onmessage = ({ data }) => {
        if (state !== current || scene !== current.scene) return;
        if (data.kind === 'error') { fail(data.error); return; }
        if (data.kind === 'ready') {
          current.ready = data;
          status.textContent = '已建立索引，正在选取视图细节…';
          consider();
        } else if (data.kind === 'view') {
          current.waiting = false;
          present(data);
          consider();
        }
        else status.textContent = (data.kind === 'bounds' ? '扫描文件范围' : '建立空间索引') +
          ' · ' + Math.floor(data.done / data.points * 100) + '% · 已读 ' + byteAmount(data.readBytes);
      };
      worker.onerror = () => { if (state === current) fail('后台任务失败。'); };
      const file = source instanceof File ? source : new File([embedded(source)], 'sample.pcd');
      worker.postMessage({ file });
    } catch (e) {
      fail(e.message);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  control.onchange = () => control.checked ? start() : stop();
  refine.onchange = consider;
  return { stop, opened, consider };
}

// A point may grow only where nearby samples surround it in projection.
// Keep the frontmost return in each 3 px cell. A bounded stencil prevents
// duplicate or densely overlaid records from making this a pairwise search.
function lodSupport(points, width, height, zoom) {
  const cell = 3, pad = 3;
  const cols = Math.ceil(width / cell) + 2 * pad, rows = Math.ceil(height / cell) + 2 * pad;
  const front = new Int32Array(cols * rows).fill(-1);
  const scale = Math.min(width * .36, height * .60) * zoom;
  for (let i = 0; i < points.length; i++) {
    const { sx, sy, depth } = points[i];
    if (!(sx >= -8 && sx < width + 8 && sy >= -8 && sy < height + 8 && Math.abs(depth) <= 2)) continue;
    const key = (Math.floor(sy / cell) + pad) * cols + Math.floor(sx / cell) + pad;
    if (front[key] === -1 || points[front[key]].depth < depth) front[key] = i;
  }
  return (p, spacing) => {
    if (!(p.sx >= 0 && p.sx < width && p.sy >= 0 && p.sy < height && Math.abs(p.depth) <= 2)) return 0;
    const x = Math.floor(p.sx / cell) + pad, y = Math.floor(p.sy / cell) + pad;
    const radius = Math.min(11, 1.8 * spacing + 1.5);
    const reach = Math.ceil(radius / cell);
    const slope = 1.5 * (1 - .22 * p.depth) / scale;
    const c = Math.cos(Math.PI / 8), s = Math.sin(Math.PI / 8);
    let left = 0, right = 0, top = 0, bottom = 0;
    let nw = 0, ne = 0, sw = 0, se = 0, samples = 0;
    for (let j = Math.max(0, y - reach); j <= Math.min(rows - 1, y + reach); j++) {
      const end = j * cols + Math.min(cols - 1, x + reach);
      for (let k = j * cols + Math.max(0, x - reach); k <= end; k++) {
        const id = front[k];
        if (id < 0) continue;
        const q = points[id];
        const dx = q.sx - p.sx, dy = q.sy - p.sy;
        const dist2 = dx * dx + dy * dy;
        const dz = q.depth - p.depth;
        if (dist2 < .25 || dist2 > radius * radius || dz * dz > slope * slope * dist2) continue;
        samples++;
        // Reject neighbors more than 45 degrees off each axis: tangents
        // on opposite sides of a concave corner cannot support its gap.
        // Use the smaller projection onto the sector's two boundary rays.
        const ax = Math.abs(dx) < Math.abs(dy) ? 0 : c * Math.abs(dx) - s * Math.abs(dy);
        const ay = Math.abs(dy) < Math.abs(dx) ? 0 : c * Math.abs(dy) - s * Math.abs(dx);
        if (dx < 0) left = Math.max(left, ax); else right = Math.max(right, ax);
        if (dy < 0) top = Math.max(top, ay); else bottom = Math.max(bottom, ay);
        const u = dx + dy, v = dx - dy;
        const au = Math.abs(u) < Math.abs(v) ? 0 : c * Math.abs(u) - s * Math.abs(v);
        const av = Math.abs(v) < Math.abs(u) ? 0 : c * Math.abs(v) - s * Math.abs(u);
        if (u < 0) nw = Math.max(nw, au); else se = Math.max(se, au);
        if (v < 0) sw = Math.max(sw, av); else ne = Math.max(ne, av);
      }
    }
    // Opposing supports along four axes reject thin filaments, silhouettes
    // and contacts across a depth jump. Keep a half-pixel diagonal of guard
    // so a rasterized pixel's corner also lies within the supported region.
    if (samples < 4) return 0;
    // Four-sided support is enough to participate in depth-constrained
    // color interpolation. Widening the original sprite still needs all
    // eight sectors and a half-pixel guard.
    const reachCardinal = Math.min(left, right, top, bottom);
    const reachDiagonal = Math.SQRT1_2 * Math.min(nw, ne, sw, se);
    p.surfaceSupport = Math.max(reachCardinal, reachDiagonal) > 1;
    const extent = Math.min(reachCardinal, reachDiagonal);
    return Math.max(0, 2 * extent - Math.SQRT2);
  };
}

// Use projected local density and nearest depth. In thin, isolated, or
// depth-discontinuous neighborhoods keep smaller sprites at the silhouette.
function sizeLodPoints(points, width, height, nominal, zoom, enhance) {
  const step = 8;
  const cols = Math.ceil(width / step), rows = Math.ceil(height / step);
  const counts = new Uint16Array(cols * rows);
  const nearest = new Float32Array(counts.length).fill(-Infinity);
  const minX = new Float32Array(counts.length).fill(Infinity);
  const maxX = new Float32Array(counts.length).fill(-Infinity);
  const minY = new Float32Array(counts.length).fill(Infinity);
  const maxY = new Float32Array(counts.length).fill(-Infinity);
  for (const point of points) {
    const { sx, sy, depth } = point;
    if (sx < 0 || sy < 0 || sx >= width || sy >= height || !Number.isFinite(sx) || !Number.isFinite(sy)) continue;
    const key = Math.floor(sy / step) * cols + Math.floor(sx / step);
    counts[key] = Math.min(65535, counts[key] + 1);
    nearest[key] = Math.max(nearest[key], depth);
    minX[key] = Math.min(minX[key], sx);
    maxX[key] = Math.max(maxX[key], sx);
    minY[key] = Math.min(minY[key], sy);
    maxY[key] = Math.max(maxY[key], sy);
  }
  const margin = .06 / Math.sqrt(Math.max(1, zoom));
  const supportedDiameter = enhance ? lodSupport(points, width, height, zoom) : null;
  for (const point of points) {
    const x = Math.floor(point.sx / step), y = Math.floor(point.sy / step);
    let support = 0, count = 0;
    let left = point.sx, right = point.sx, top = point.sy, bottom = point.sy;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (x + dx < 0 || x + dx >= cols || y + dy < 0 || y + dy >= rows) continue;
      const key = (y + dy) * cols + x + dx;
      if (Math.abs(nearest[key] - point.depth) > margin) continue;
      if (counts[key]) support++;
      count += counts[key];
      left = Math.min(left, minX[key]);
      right = Math.max(right, maxX[key]);
      top = Math.min(top, minY[key]);
      bottom = Math.max(bottom, maxY[key]);
    }
    const spacing = step * 3 / Math.sqrt(Math.max(count, 1));
    const depthSize = nominal * Math.max(.5, 1 + point.depth * .17);
    const edgeDistance = Math.min(point.sx - left, right - point.sx, point.sy - top, bottom - point.sy);
    const edgeDiameter = Math.max(1, 2 * edgeDistance + .5);
    const factor = support < 4 ? .75 : support < 9 ? .67 : Math.max(.78, Math.min(1.05, spacing / depthSize));
    point.sizeFactor = Math.min(factor, edgeDiameter / depthSize);
    point.coreFactor = 0;
    point.surfaceSupport = false;
    // At spacing below the 3 px support grid, an empty 8 px tile is
    // evidence of a boundary. Prevent widening next to such voids even
    // when a few samples on the opposite side can support a sector.
    if (supportedDiameter && support >= 3) {
      const canWiden = support >= 4 && (support === 9 || spacing > 3);
      const desired = Math.min(11, 4.5 * depthSize, 1.85 * spacing * nominal / 2.4);
      if (zoom < 2 && (!canWiden || desired <= depthSize * point.sizeFactor)) continue;
      const supported = supportedDiameter(point, spacing);
      if (!canWiden) continue;
      const diameter = Math.min(desired, supported);
      if (diameter > depthSize * point.sizeFactor) {
        point.coreFactor = point.sizeFactor;
        point.sizeFactor = diameter / depthSize;
      }
    }
  }
}
