'use strict';

// Conservative AABB projection. Depending on the view, visit only nodes
// that intersect the canvas, with a margin for their rasterized sprites.
function lodScore(camera, keepUncertain = false) {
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
    if (!front && !keepUncertain) return -1;
    if (front < 8) return Number.MAX_VALUE;
    if (right < -8 || bottom < -8 || left > width + 8 || top > height + 8) return -1;
    return Math.max(0, Math.hypot(right - left, bottom - top) - pixel);
  };
}

function lodWindowLayout(info) {
  const { points, stride } = info;
  const budget = Math.min(1048576, Math.floor(16 * 1024 ** 2 / stride));
  const slots = Math.min(64, budget);
  const rows = Math.floor(budget / slots);
  return { slots, rows, total: Math.ceil(points / rows) };
}

function lodRecordReader(info, getters) {
  const axes = ['x', 'y', 'z'].map(name => info.fields.find(f => f.name === name));
  if (axes.every(field => field?.type === 'F32')) {
    const [x, y, z] = axes.map(field => field.offset);
    return (bytes, visit) => {
      const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return offset => visit(data.getFloat32(offset + x, true),
        data.getFloat32(offset + y, true), data.getFloat32(offset + z, true));
    };
  }
  return (bytes, visit) => {
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const [x, y, z] = axes.map(field => {
      const read = data[getters[field.type]].bind(data);
      return offset => read(offset + field.offset, true);
    });
    return offset => visit(x(offset), y(offset), z(offset));
  };
}

// Keep dispersed, complete source rows under the existing 32 MiB record
// budget. This reaches scan lines missed by the contiguous on-demand reads.
function lodDispersedRows(info) {
  const { points, stride, recordLimitBytes } = info;
  const room = Math.min(12 * 1024 ** 2, 32 * 1024 ** 2 - recordLimitBytes);
  const count = Math.min(points, Math.floor(room / stride));
  if (!(count > 0)) return null;
  const ids = new Int32Array(count), bytes = new Uint8Array(count * stride);
  for (let i = 0; i < count; i++) {
    const first = Math.floor(i * points / count), end = Math.floor((i + 1) * points / count);
    let phase = Math.imul(i + 1, 0x9e3779b1);
    phase = Math.imul(phase ^ (phase >>> 16), 0x85ebca6b);
    const fraction = ((phase ^ (phase >>> 13)) >>> 0) / 4294967296;
    ids[i] = first + Math.floor(fraction * (end - first));
  }
  let next = 0;
  const groupSize = 256;
  const bounds = new Float64Array(Math.ceil(count / groupSize) * 6);
  function finish(reader) {
    let x0, y0, z0, x1, y1, z1;
    const read = reader(bytes, (x, y, z) => {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      z0 = Math.min(z0, z); z1 = Math.max(z1, z);
    });
    for (let i = 0, box = 0; i < count; i += groupSize, box += 6) {
      x0 = y0 = z0 = Infinity;
      x1 = y1 = z1 = -Infinity;
      const end = Math.min(count, i + groupSize) * stride;
      for (let offset = i * stride; offset < end; offset += stride) read(offset);
      bounds[box] = x0; bounds[box + 3] = x1;
      bounds[box + 1] = y0; bounds[box + 4] = y1;
      bounds[box + 2] = z0; bounds[box + 5] = z1;
    }
  }
  return { ids, bytes, count, groupSize, bounds, finish, record(first, block) {
    const end = first + block.length / stride;
    while (next < count && ids[next] < end) {
      const offset = (ids[next] - first) * stride;
      bytes.set(block.subarray(offset, offset + stride), next * stride);
      next++;
    }
  } };
}

// Sample positions during the index pass, without additional file reads.
// Store only XYZ at staggered source offsets, at most 3 MiB for all windows.
function lodWindowHints(info, layout, reader) {
  const { points, stride } = info;
  const { rows, total } = layout;
  const perWindow = Math.min(rows, 32, Math.floor(131072 / total));
  if (!perWindow) return null;
  const coords = new Float64Array(total * perWindow * 3);
  let sample = 0;
  function record(first, bytes) {
    const end = first + bytes.length / stride;
    const read = reader(bytes, (x, y, z) => {
      coords[3 * sample] = x;
      coords[3 * sample + 1] = y;
      coords[3 * sample + 2] = z;
    });
    while (sample < total * perWindow) {
      const block = Math.floor(sample / perWindow);
      const start = block * rows;
      const length = Math.min(rows, points - start);
      const fraction = ((Math.imul(sample + 1, 2654435761) >>> 0) + .5) / 4294967296;
      const id = start + Math.floor((sample % perWindow + fraction) * length / perWindow);
      if (id >= end) break;
      read((id - first) * stride);
      sample++;
    }
  }
  return { coords, perWindow, record };
}

function lodRefineScreen(camera, info, result, reader) {
  const { width, height, view, normal: { center, magnitude, span } } = camera;
  const project = cameraProjection(width, height, view);
  const tileSize = 24, cellSize = 2;
  const tileCols = Math.ceil(width / tileSize), cellCols = Math.ceil(width / cellSize);
  const occupied = new Uint32Array(cellCols * Math.ceil(height / cellSize));
  const density = new Uint32Array(tileCols * Math.ceil(height / tileSize));
  const tile = p => Math.floor(p.sy / tileSize) * tileCols + Math.floor(p.sx / tileSize);
  const cell = p => Math.floor(p.sy / cellSize) * cellCols + Math.floor(p.sx / cellSize);
  const pixel = {};
  const place = (x, y, z) => project((x / magnitude - center[0]) / span * 2,
    (y / magnitude - center[1]) / span * 2, (z / magnitude - center[2]) / span * 2, pixel);
  const visible = p => Math.abs(p.depth) <= 2 && p.sx >= 0 && p.sx < width && p.sy >= 0 && p.sy < height;
  const read = reader(result.bytes, place);
  const tiles = new Int32Array(result.info.indexes.length).fill(-1);
  for (let i = 0; i < tiles.length; i++) {
    read(i * info.stride);
    if (!visible(pixel)) continue;
    const fine = cell(pixel), coarse = tile(pixel);
    if (!occupied[fine]++) density[coarse]++;
    tiles[i] = coarse;
  }
  return { place, visible, pixel, cell, cellCols, tile, occupied, density, tiles, scoreBounds: lodScore(camera, true) };
}

// Prefer windows covering different visible tiles, using both tree
// representatives and independent samples. Keep one quarter of the slots
// for exploration because neither index can describe every source window.
function lodWindows(info, base, layout, hints, screen) {
  const { points } = info;
  const { slots, rows, total } = layout;
  const { density, tiles, place, visible, pixel, tile } = screen;
  const votes = new Map();
  function vote(block, cell, weight) {
    if (!votes.has(block)) votes.set(block, new Map());
    const hits = votes.get(block);
    hits.set(cell, (hits.get(cell) ?? 0) + weight);
  }
  for (let i = 0; i < base.length; i++) {
    if (tiles[i] >= 0) vote(Math.floor(base[i] / rows), tiles[i], 1);
  }
  if (hints) {
    const { coords, perWindow } = hints;
    for (let i = 0; i < coords.length / 3; i++) {
      place(coords[i * 3], coords[i * 3 + 1], coords[i * 3 + 2]);
      if (visible(pixel)) vote(Math.floor(i / perWindow), tile(pixel), 2);
    }
  }
  const demand = Float32Array.from(density, n => n === 0 ? .8 : 1 / Math.sqrt(1 + n / 12));
  const ranked = [];
  for (const [block, hits] of votes) {
    const coverage = Array.from(hits, ([cell, count]) => ({ cell, weight: Math.min(3, Math.sqrt(count)) }));
    ranked.push({ block, coverage });
  }
  const chosen = new Set();
  const prioritySlots = Math.min(Math.ceil(slots * .75), ranked.length);
  for (let i = 0; i < prioritySlots; i++) {
    let best = -1, highest = -1;
    for (let j = 0; j < ranked.length; j++) {
      const { block, coverage } = ranked[j];
      let score = 0;
      for (const { cell, weight } of coverage) score += demand[cell] * weight;
      if (score > highest || (score === highest && block < ranked[best].block)) {
        best = j;
        highest = score;
      }
    }
    const [{ block, coverage }] = ranked.splice(best, 1);
    chosen.add(block);
    for (const { cell, weight } of coverage) demand[cell] /= 1 + .55 * weight;
  }
  const probes = Math.min(slots, total) - chosen.size;
  for (let i = 0; i < probes; i++) {
    // Stagger the offsets to avoid sampling a periodic sequence at one phase.
    let block = Math.floor((i + ((i * .61803398875 + .5) % 1)) * total / probes);
    while (chosen.has(block)) block = (block + 1) % total;
    chosen.add(block);
  }
  return Array.from(chosen).sort((a, b) => a - b).map(block => {
    const first = block * rows;
    return { first, count: Math.min(rows, points - first) };
  });
}

// Within the point budget, let an empty 2 px cell take its first record
// before cells receive repeated hits. The coarse window density does not
// rank points here: an entire tile must not lose to another at equal occupancy.
function lodBalancedSelection(candidates, cells, available, added, screen) {
  if (available === added) return candidates.subarray(0, available);
  const ranks = new Uint8Array(available), counts = new Uint32Array(256);
  for (let i = 0; i < available; i++) {
    // With fewer points than empty cells, take alternating cells on each
    // scanline first. Flip parity each row, including on odd-width grids.
    const cell = cells[i], occupancy = screen.occupied[cell]++;
    const rank = occupancy ? Math.min(255, occupancy + 1)
      : (cell + (screen.cellCols % 2 ? 0 : Math.floor(cell / screen.cellCols))) & 1;
    ranks[i] = rank;
    counts[rank]++;
  }
  let cutoff = 0, remaining = added;
  while (remaining > counts[cutoff]) remaining -= counts[cutoff++];
  let ordinal = 0, next = 0, pos = 0;
  const indexes = new Int32Array(added);
  for (let i = 0; i < available; i++) {
    if (ranks[i] < cutoff) {
      indexes[pos++] = candidates[i];
    } else if (ranks[i] === cutoff && ordinal++ === Math.floor((next + .5) * counts[cutoff] / remaining)) {
      indexes[pos++] = candidates[i];
      next++;
    }
  }
  return indexes;
}

// Windows are sorted, disjoint and record-aligned. Only the requested
// rows get temporary storage, even when the file has billions of points.
function lodCandidates(windows, info, result, reader, screen, dispersed) {
  const { stride } = info;
  const base = result.info.indexes;
  const { place, pixel, visible, cell } = screen;
  const capacity = windows.reduce((sum, w) => sum + w.count, dispersed?.count ?? 0);
  const candidates = new Int32Array(capacity);
  const cells = new Uint32Array(capacity);
  let available = 0;
  function gatherCached({ count, bytes, ids, bounds, groupSize }) {
    const read = reader(bytes, place);
    let nextGroup = bounds ? 0 : count, cursor = 0;
    for (let i = 0; i < count; i++) {
      if (i === nextGroup) {
        nextGroup = Math.min(count, i + groupSize);
        const b = i / groupSize * 6;
        if (bounds[b] === Infinity || screen.scoreBounds(bounds[b], bounds[b + 1], bounds[b + 2],
          bounds[b + 3], bounds[b + 4], bounds[b + 5]) < 0) {
          i = nextGroup - 1;
          continue;
        }
      }
      const id = ids[i];
      while (cursor < base.length && base[cursor] < id) cursor++;
      if (base[cursor] === id) continue;
      read(i * stride);
      if (visible(pixel)) {
        candidates[available] = id;
        cells[available++] = cell(pixel);
      }
    }
  }
  // Contiguous windows can be far apart. Seek both ordered lists once
  // per window, then only advance on a hit, including overlapping IDs.
  function lowerBound(ids, first) {
    let lo = 0, hi = ids.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ids[mid] < first) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  function gather({ first, count, bytes }) {
    const read = reader(bytes, place);
    let cursor = lowerBound(base, first), kept = dispersed ? lowerBound(dispersed.ids, first) : 0;
    let skip = base[cursor] ?? Infinity, seen = dispersed?.ids[kept] ?? Infinity;
    const end = first + count;
    for (let id = first; id < end; id++) {
      if (id === skip || id === seen) {
        if (id === skip) skip = base[++cursor] ?? Infinity;
        if (id === seen) seen = dispersed.ids[++kept] ?? Infinity;
        continue;
      }
      read((id - first) * stride);
      if (visible(pixel)) {
        candidates[available] = id;
        cells[available++] = cell(pixel);
      }
    }
  }
  if (dispersed) gatherCached(dispersed);
  return { candidates, cells, gather, get available() { return available; } };
}

function refineLodView(windows, info, result, limit, reader, screen, dispersed = null, prepared = null) {
  const { stride } = info;
  const base = result.info.indexes;
  const batch = prepared ?? lodCandidates(windows, info, result, reader, screen, dispersed);
  const { candidates, cells } = batch;
  if (!prepared) for (const window of windows) batch.gather(window);
  const { available } = batch;
  const added = Math.min(available, limit - base.length);
  if (!added) return null;
  const selected = lodBalancedSelection(candidates, cells, available, added, screen);
  if (dispersed) selected.sort();
  const indexes = new Int32Array(base.length + added);
  const bytes = new Uint8Array(indexes.length * stride);
  // Preserve every tree representative, including those outside the read
  // windows. Fill only spare slots and return rows in original source order.
  let original = 0, extra = 0, block = 0, cached = 0;
  for (let pos = 0; pos < indexes.length; pos++) {
    const id = extra < added ? selected[extra] : Infinity;
    if (original < base.length && base[original] < id) {
      indexes[pos] = base[original];
      bytes.set(result.bytes.subarray(original * stride, (original + 1) * stride), pos * stride);
      original++;
    } else {
      indexes[pos] = id;
      if (dispersed) {
        while (cached < dispersed.count && dispersed.ids[cached] < id) cached++;
      }
      if (dispersed?.ids[cached] === id) {
        bytes.set(dispersed.bytes.subarray(cached * stride, (cached + 1) * stride), pos * stride);
      } else {
        while (windows[block].first + windows[block].count <= id) block++;
        const window = windows[block], offset = (id - window.first) * stride;
        bytes.set(window.bytes.subarray(offset, offset + stride), pos * stride);
      }
      extra++;
    }
  }
  return { indexes, bytes, added };
}

// A temporary frame uses only already validated rows. Its indexes remain
// sorted so point picking and edits can always map back to the original file.
function lodDraft(batch, screen, rows, stride, limit) {
  const { candidates, cells, available } = batch;
  // Match the moving view's packed vertex capacity to avoid reallocating
  // the GPU upload buffer when a forecast arrives during a turn.
  const count = Math.min(Math.ceil(limit / Math.ceil(limit / 18000)), available);
  if (count < 12000) return null;
  const selected = lodBalancedSelection(candidates, cells, available, count,
    { cellCols: screen.cellCols, occupied: screen.occupied.slice() });
  // Copy indexes even when every candidate was taken. The final gather
  // still needs its buffer after this frame is transferred to the UI.
  const indexes = selected.slice();
  const bytes = new Uint8Array(count * stride);
  let row = 0;
  for (let i = 0; i < count; i++) {
    while (rows.ids[row] < indexes[i]) row++;
    bytes.set(rows.bytes.subarray(row * stride, (row + 1) * stride), i * stride);
  }
  return { indexes, bytes };
}

// The index worker owns these helpers. They see projected coordinates
// only, never the file, point IDs, or attributes used by the editor.
function lodFootprints(points, width, height, size, zoom) {
  sizeLodPoints(points, width, height, size, zoom, true);
  const factors = new Float64Array(points.length * 2), flags = new Uint8Array(points.length);
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    factors[2 * i] = p.sizeFactor;
    factors[2 * i + 1] = p.coreFactor;
    flags[i] = (p.surfaceSupport ? 1 : 0) | (p.pixelCenter ? 2 : 0);
  }
  return { factors, flags };
}

function runSurfaceWorker() {
  const points = [];
  self.onmessage = ({ data: { xyz, width, height, size, zoom } }) => {
    points.length = xyz.length / 3;
    for (let i = 0; i < points.length; i++) {
      const p = points[i] ??= { sx: 0, sy: 0, depth: 0, sizeFactor: 1, coreFactor: 0,
        surfaceSupport: false, pixelCenter: false };
      p.sx = xyz[3 * i];
      p.sy = xyz[3 * i + 1];
      p.depth = xyz[3 * i + 2];
    }
    const result = lodFootprints(points, width, height, size, zoom);
    self.postMessage(result, [result.factors.buffer, result.flags.buffer]);
  };
}

function lodSurfacePool(cores, spawn) {
  const workers = [];
  let disabled = false, interrupt = null;
  function stop() {
    for (const worker of workers) worker.terminate();
    workers.length = 0;
  }
  function start(n) {
    const script = [lodSupportGrid, lodSupport, sizeLodPoints, lodFootprints,
      '(' + runSurfaceWorker + ')();'].join('\n');
    const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
    try {
      while (workers.length < n) workers.push(spawn(url));
    } finally { URL.revokeObjectURL(url); }
  }

  async function run(points, width, height, size, zoom) {
    // Limit replicated grids on large screens and keep small views local.
    const n = Math.min(4, Math.floor(cores / 2),
      Math.floor(8400000 / (width * height)));
    const count = points.length;
    if (!disabled && n >= 2 && zoom >= 2 && count >= 30000 && height >= 256 &&
        points.every(p => Number.isFinite(p.sy))) {
      let timer;
      try {
        if (workers.length < n) start(n);
        // Keep each band in source order and include neighbors across
        // both seams. An 8px tile and either adjacent tile fit in 16px.
        // Global coordinates preserve rounding and equal-depth tie breaks.
        const slots = new Int32Array(count), lanes = new Uint8Array(count);
        const jobs = workers.slice(0, n).map((worker, lane) => {
          const lo = lane === 0 ? -Infinity : height * lane / n;
          const hi = lane === n - 1 ? Infinity : height * (lane + 1) / n;
          let rows = 0;
          for (const p of points) if (p.sy >= lo - 16 && p.sy < hi + 16) rows++;
          const xyz = new Float64Array(rows * 3);
          let j = 0;
          for (let i = 0; i < count; i++) {
            const p = points[i];
            if (!(p.sy >= lo - 16 && p.sy < hi + 16)) continue;
            if (p.sy >= lo && p.sy < hi) {
              lanes[i] = lane;
              slots[i] = j;
            }
            xyz[3 * j] = p.sx;
            xyz[3 * j + 1] = p.sy;
            xyz[3 * j + 2] = p.depth;
            j++;
          }
          return new Promise((resolve, reject) => {
            worker.onmessage = event => resolve(event.data);
            worker.onerror = event => { event.preventDefault(); reject(event); };
            worker.onmessageerror = reject;
            worker.postMessage({ xyz, width, height, size, zoom }, [xyz.buffer]);
          });
        });
        // A superseded pose must not wait on a stalled helper. Discard
        // all lanes together so a late reply cannot enter the next view.
        const abort = new Promise((resolve, reject) => {
          interrupt = () => resolve(null);
          timer = setTimeout(() => reject(Error('Surface timeout')), 3000);
        });
        const bands = await Promise.race([Promise.all(jobs), abort]);
        if (!bands) { stop(); return null; }
        const factors = new Float64Array(count * 2), flags = new Uint8Array(count);
        for (let i = 0; i < count; i++) {
          const band = bands[lanes[i]], j = slots[i];
          factors[2 * i] = band.factors[2 * j];
          factors[2 * i + 1] = band.factors[2 * j + 1];
          flags[i] = band.flags[j];
        }
        return { factors, flags };
      } catch {
        // Nested workers may be unavailable or blocked by a local policy.
        disabled = true;
        stop();
      } finally {
        clearTimeout(timer);
        interrupt = null;
      }
    }
    return lodFootprints(points, width, height, size, zoom);
  }
  run.cancel = () => interrupt?.();
  return run;
}

function runLodWorker(decoder, getters) {
  let index = null, limit = 0, source = null;
  let disk = null, cancelled = -1, layout, hints, reader, dispersed;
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
    const capacity = Math.floor(4 * 1024 ** 2 / stride);
    if (Math.ceil(points / capacity) > 16384) throw new Error('源文件超过 LOD 数据块上限 16,384。');
    reader = lodRecordReader(session.info, getters);
    limit = Math.min(65000, Math.floor(8 * 1024 ** 2 / stride));
    // With at most 16 MiB of source records the tree payload and this
    // extra buffer together still fit the existing 32 MiB record budget.
    if (points > limit && points <= 1048576 && points * stride <= 16 * 1024 ** 2) {
      source = new Uint8Array(points * stride);
    } else if (sourceBinary && points > limit) {
      // Retain the original immutable File handle, never a complete buffer.
      disk = file;
      layout = lodWindowLayout(session.info);
      hints = lodWindowHints(session.info, layout, reader);
      dispersed = lodDispersedRows(session.info);
    }
    async function pass(step, kind) {
      let reportAt = 0;
      // Revalidate the cached rows during indexing without rereading the file.
      const fromCache = source && kind === 'index';
      const block = first => read(file, dataOffset + first * stride,
        Math.min(capacity, points - first) * stride);
      let next = fromCache ? null : block(0);
      for (let first = 0; first < points; first += capacity) {
        const count = Math.min(capacity, points - first);
        const bytes = fromCache ? source.subarray(first * stride, (first + count) * stride) : await next;
        if (!fromCache && first + count < points) {
          // Keep one I/O request in flight while checking the current block.
          next = block(first + count);
          next.catch(() => {}); // The next iteration observes its error.
        }
        checkStatus(step(first, bytes));
        if (source && kind === 'bounds') source.set(bytes, first * stride);
        if (hints && kind === 'index') hints.record(first, bytes);
        if (dispersed && kind === 'index') dispersed.record(first, bytes);
        if (sourceBinary && !fromCache) readBytes += bytes.length;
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
    dispersed?.finish(reader);
    index = session;
    self.postMessage({ kind: 'ready', ...stats, readBytes, cacheBytes: source?.byteLength ?? 0,
      dispersedBytes: dispersed?.bytes.byteLength ?? 0, diskRefine: Boolean(disk),
      ms: Math.round(performance.now() - start) });
  }
  // During the wheel quiet period the tree and resident rows can already
  // be queried. Only a committed camera message is allowed to read the File.
  let prepared = null, planTimer;
  function plan(camera, id, early = false) {
    const result = checked(index.view(limit, lodScore(camera)));
    const base = result.info.indexes;
    const task = { id, result };
    if (camera.refine && base.length < limit) {
      const info = index.info;
      const screen = task.screen = lodRefineScreen(camera, info, result, reader);
      if (disk) {
        const windows = task.windows = lodWindows(info, base, layout, hints, screen);
        if (early && dispersed) task.batch = lodCandidates(windows, info, result, reader, screen, dispersed);
      }
    }
    return task;
  }

  function preview(id, camera, task, forecast = false) {
    if (!task.batch) return;
    const draft = lodDraft(task.batch, task.screen, dispersed, index.info.stride, limit);
    if (draft) self.postMessage({ kind: 'preview', id, camera, forecast, ...draft },
      [draft.indexes.buffer, draft.bytes.buffer]);
  }

  // Search for same-layer neighbors off the UI thread. Reuse projection
  // objects and transfer just the resulting footprints (17 bytes/point).
  const projected = [];
  const surfaceFor = lodSurfacePool(navigator.hardwareConcurrency || 1, url => new Worker(url));
  function footprints(camera, bytes, count) {
    const { width, height, view, size, normal: { center, span, magnitude } } = camera;
    const project = cameraProjection(width, height, view);
    let i = 0;
    const readRow = reader(bytes, (x, y, z) => {
      const p = projected[i] ??= { sx: 0, sy: 0, depth: 0, sizeFactor: 1, coreFactor: 0,
        surfaceSupport: false, pixelCenter: false };
      project((x / magnitude - center[0]) / span * 2, (y / magnitude - center[1]) / span * 2,
        (z / magnitude - center[2]) / span * 2, p);
    });
    for (; i < count; i++) readRow(i * index.info.stride);
    projected.length = count;
    return surfaceFor(projected, width, height, size, view.zoom);
  }

  self.onmessage = async ({ data }) => {
    try {
      clearTimeout(planTimer);
      if (data.cancel !== undefined) {
        cancelled = Math.max(cancelled, data.cancel);
        surfaceFor.cancel();
        prepared = null;
      } else if (data.file) {
        await build(data.file);
      } else if (data.forecast && dispersed) {
        // Forecast the next orientation using only the dispersed cache.
        // Never substitute a prediction for the exact released camera.
        const camera = data.forecast;
        prepared = null;
        const empty = { info: { indexes: [] }, bytes: new Uint8Array() };
        const screen = lodRefineScreen(camera, index.info, empty, reader);
        const batch = lodCandidates([], index.info, empty, reader, screen, dispersed);
        preview(data.id, camera, { batch, screen }, true);
        self.postMessage({ kind: 'forecastDone' });
      } else if (data.prepare && dispersed) {
        prepared = null;
        planTimer = setTimeout(() => {
          try {
            const start = performance.now();
            prepared = plan(data.prepare, data.id, true);
            preview(data.id, data.prepare, prepared);
            prepared.ms = performance.now() - start;
          } catch {
            // Preparation is optional. Retry via the normal error path.
            prepared = null;
          }
        }, 28);
      } else if (data.camera && index) {
        const start = performance.now();
        const task = prepared?.id === data.id ? prepared : plan(data.camera, data.id);
        prepared = null;
        const { result, screen, windows } = task;
        const base = result.info.indexes;
        let detail = null, extraReadBytes = 0, warning = '';
        if (screen) {
          const info = index.info;
          if (source) {
            detail = refineLodView([{ first: 0, count: info.points, bytes: source }],
              info, result, limit, reader, screen);
          } else if (disk) {
            // Project the previous group while the next one is in flight.
            // Always gather in source order, regardless of disk completion order.
            function startGroup(i) {
              const runs = [];
              for (const part of windows.slice(i, i + 4)) {
                const last = runs[runs.length - 1];
                if (last && last.end === part.first) {
                  last.end += part.count;
                  last.parts.push(part);
                } else {
                  runs.push({ first: part.first, end: part.first + part.count, parts: [part] });
                }
              }
              return Promise.allSettled(runs.map(async run => {
                const size = (run.end - run.first) * info.stride;
                extraReadBytes += size;
                const bytes = await read(disk, info.dataOffset + run.first * info.stride, size);
                for (const part of run.parts) {
                  const offset = (part.first - run.first) * info.stride;
                  part.bytes = bytes.subarray(offset, offset + part.count * info.stride);
                }
              }));
            }
            let pending = startGroup(0);
            const batch = task.batch ?? lodCandidates(windows, info, result, reader, screen, dispersed);
            for (let i = 0; i < windows.length; i += 4) {
              const group = await pending;
              if (cancelled >= data.id) {
                self.postMessage({ kind: 'cancelled', id: data.id });
                return;
              }
              const failure = group.find(r => r.status === 'rejected');
              if (failure) {
                warning = '补载失败，已保留索引视图。' + failure.reason.message;
                break;
              }
              if (i + 4 < windows.length) pending = startGroup(i + 4);
              for (const part of windows.slice(i, i + 4)) batch.gather(part);
            }
            if (!warning) detail = refineLodView(windows, info, result, limit, reader, screen, dispersed, batch);
          }
        }
        const ids = detail?.indexes ?? Int32Array.from(base);
        const bytes = detail?.bytes ?? result.bytes;
        const transfer = [ids.buffer];
        if (bytes.byteLength) transfer.push(bytes.buffer);
        const surface = data.camera.enhance ? await footprints(data.camera, bytes, ids.length) : null;
        if (cancelled >= data.id) {
          self.postMessage({ kind: 'cancelled', id: data.id });
          return;
        }
        if (surface) transfer.push(surface.factors.buffer, surface.flags.buffer);
        self.postMessage({ kind: 'view', id: data.id, camera: data.camera, indexes: ids,
          bytes, surface, added: detail?.added ?? 0, extraReadBytes, warning,
          prepared: task.ms !== undefined, ms: Math.round(performance.now() - start + (task.ms ?? 0)) }, transfer);
      }
    } catch (e) { self.postMessage({ kind: 'error', error: e.message }); }
  };
}

// A lone wheel tick and slow scrolling retain the full quiet period.
// Shorten it only after three consecutive short intervals, leaving room
// for one delayed tick. File I/O never starts in the preparation pass.
function lodWheelDelay(history, now) {
  const gap = now - history.at;
  history.at = now;
  if (!(gap > 0 && gap < 110)) history.gaps.length = 0;
  else {
    history.gaps.push(gap);
    if (history.gaps.length > 3) history.gaps.shift();
  }
  return history.gaps.length < 3 ? 110 : Math.min(110, Math.max(68, 2 * Math.max(...history.gaps) + 6));
}

function createLodViewer() {
  const control = byId('lod-enable');
  const refine = byId('lod-refine');
  const label = byId('lod-label');
  const status = byId('lod-status');
  let state = null, timer = 0, revision = 0, cachePreferred = true;

  function clearJob() {
    clearTimeout(timer);
    timer = 0;
    revision++;
    state?.worker.terminate();
  }

  function stop(restore = true) {
    clearJob();
    clearLodMesh();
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
    refine.checked = cachePreferred;
  }

  function fail(message) {
    stop();
    status.textContent = '细节索引未应用 · ' + message;
  }

  function camera() {
    const size = Number(pointSize.value);
    return { width: canvas.clientWidth, height: canvas.clientHeight, normal: scene.normal,
      refine: Boolean((state?.ready?.cacheBytes || state?.ready?.diskRefine) && refine.checked && view.zoom >= 2),
      view: { ...view }, pixel: Math.min(4, Math.max(2, size)), size,
      enhance: lodCoverage.checked && renderMode.value === 'depth' };
  }
  const key = c => [c.width, c.height, c.view.yaw, c.view.pitch, c.view.zoom, c.pixel, c.refine].join('/');
  const locked = () => Boolean(gesture || selected.size || editor.inputBusy());

  function forecast(snapshot) {
    if (!gesture?.moved || gesture.box || selected.size || editor.inputBusy() ||
        state.waiting || !scene.lod || !snapshot.refine || !state.ready.dispersedBytes) return;
    const now = performance.now(), previous = state.motion;
    const { yaw, pitch } = snapshot.view;
    state.motion = { yaw, pitch, now, gesture };
    const shown = scene.lod.camera;
    if (previous?.gesture !== gesture || state.predicting || now < state.nextPrediction ||
        Math.hypot(yaw - shown.yaw, pitch - shown.pitch) * snapshot.view.zoom < 1 ||
        now - previous.now > 130 || (yaw === previous.yaw && pitch === previous.pitch)) return;
    // Look one short frame ahead. Limit the angle at high magnification,
    // where a small turn can replace most of the visible source points.
    const bound = .22 / snapshot.view.zoom;
    const lead = d => Math.max(-bound, Math.min(bound, d * 32 / Math.max(12, now - previous.now)));
    const predicted = { ...snapshot, view: { yaw: yaw + lead(yaw - previous.yaw),
      pitch: Math.max(-1.53, Math.min(1.53, pitch + lead(pitch - previous.pitch))), zoom: snapshot.view.zoom } };
    state.predicting = gesture;
    state.nextPrediction = now + 240;
    state.worker.postMessage({ forecast: predicted });
  }

  function consider(requestNow = false, wheel = false) {
    if (!state?.ready || state.scene !== scene) return;
    const snapshot = camera(), token = key(snapshot), busy = locked();
    // Consume a forecast on the next input frame. Rendering on every
    // worker reply would insert an additional frame between pointer moves.
    const pending = state.pending;
    state.pending = null;
    if (pending && gesture && pending.gesture === gesture) present(pending.message);
    if (gesture) forecast(snapshot);
    else state.motion = null;
    // Index completion, explicit toggles and pointer release can request a
    // view immediately. Keep this intent only for the same camera if a
    // cancelled read is still draining. Wheel/resize changes stay deferred.
    if (busy || state.releasedKey !== token) state.releasedKey = null;
    if (requestNow && !busy) state.releasedKey = token;
    if (state.waiting) {
      if (state.reading && (token !== state.key || busy)) {
        state.reading = false;
        state.worker.postMessage({ cancel: revision });
        revision++;
      }
      return;
    }
    const immediate = state.releasedKey === token;
    state.releasedKey = null;
    if (busy || !snapshot.width || !snapshot.height) return;
    if (token === state.key && !(immediate && timer)) return;
    state.key = token;
    clearTimeout(timer);
    timer = 0;
    const id = ++revision;
    const current = state;
    function dispatch() {
      current.waiting = true;
      current.reading = current.ready.diskRefine && snapshot.refine;
      if (current.reading) status.textContent = '正在从原文件补载当前视野的点…';
      current.worker.postMessage({ id, camera: snapshot });
    }
    if (immediate) return dispatch();
    let quiet = 110;
    if (scene.lod && snapshot.refine && current.ready.dispersedBytes) {
      if (wheel) quiet = lodWheelDelay(current.wheel ??= { gaps: [] }, performance.now());
      current.worker.postMessage({ id, prepare: snapshot });
    }
    timer = setTimeout(() => {
      if (current !== state) return;
      timer = 0;
      // A wheel event can precede the next animation frame.
      if (locked() || token !== key(camera())) {
        current.key = null;
        consider();
        return;
      }
      dispatch();
    }, quiet);
  }

  function present(message) {
    const interim = message.kind === 'preview';
    if (message.forecast) {
      const at = message.camera.view;
      if (!gesture || gesture.box || selected.size || editor.inputBusy() ||
          !camera().refine || at.zoom !== view.zoom ||
          Math.hypot(at.yaw - view.yaw, at.pitch - view.pitch) * view.zoom > .5) return;
      // Raw records will be projected with the live camera, never the guess.
      state.key = null;
    } else if (message.id !== revision || key(message.camera) !== key(camera()) || locked()) {
      if (!interim) state.key = null;
      return;
    }
    const { indexes, bytes } = message;
    if (message.warning) {
      refine.checked = false;
      state.key = key(camera());
    }
    const info = { ...state.base.info, count: indexes.length, indexes };
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const { magnitude, span, center } = scene.normal;
    const { stride } = info;
    const points = new Array(indexes.length);
    let i = 0;
    const project = lodRecordReader(info, getters)(bytes, (x, y, z) => {
      points[i] = {
        i, sx: 0, sy: 0, depth: 0, sizeFactor: 1, coreFactor: 0, surfaceSupport: false, pixelCenter: false,
        coord: [(x / magnitude - center[0]) / span * 2, (y / magnitude - center[1]) / span * 2,
          (z / magnitude - center[2]) / span * 2],
      };
    });
    for (; i < indexes.length; i++) project(i * stride);
    // draw() verifies the exact settings, including size/coverage toggles
    // during a read. Shading-only changes need no additional disk request.
    if (message.surface) {
      const { width, height, size, view: pose } = message.camera;
      const { factors, flags } = message.surface;
      const place = cameraProjection(width, height, pose);
      for (let j = 0; j < points.length; j++) {
        const point = points[j], v = point.coord;
        place(v[0], v[1], v[2], point);
        point.sizeFactor = factors[j * 2];
        point.coreFactor = factors[j * 2 + 1];
        point.surfaceSupport = Boolean(flags[j] & 1);
        point.pixelCenter = Boolean(flags[j] & 2);
      }
      lodGeometry = { points, width, height, ...pose, size, enhance: true, quick: false };
    }
    const summary = number.format(info.points) + ' 点 · 空间细节 · 本视图 ' + number.format(points.length) + ' 个原始点';
    scene.lod = { ...state.ready, viewId: interim ? scene.lod.viewId : message.id,
      preview: interim, prepared: Boolean(message.prepared), camera: message.camera.view, viewMs: message.ms ?? 0,
      width: message.camera.width, height: message.camera.height,
      added: message.added ?? 0, extraReadBytes: message.extraReadBytes ?? 0, viewBytes: bytes.length + indexes.byteLength };
    Object.assign(scene, { info, data, points, summary, canvasOrder: null });
    // A forecast is consumed inside a rotating frame. Keep the controls
    // and legend stable until release instead of laying out the entire UI.
    if (message.forecast && fields.value === 'rgb') {
      assignRGB(points, scene.rgb, data, stride);
      return;
    }
    surfaceLight.disabled = true;
    surfels.disabled = true;
    byId('lod-coverage-label').hidden = renderMode.value !== 'depth';
    byId('lod-refine-label').hidden = !state.ready.cacheBytes && !state.ready.diskRefine;
    byId('summary').textContent = summary;
    status.textContent = interim ? '正在显示缓存中的原始点，等待视图细节…' : message.warning || (number.format(state.ready.samples) + ' 个索引样本 · ' +
      number.format(points.length) + ' 个视图点' +
      (message.added ? '（含补载 ' + number.format(message.added) + ' 个）' : '') +
      (message.extraReadBytes ? ' · 补读 ' + byteAmount(message.extraReadBytes) : '') +
      (message.added && state.ready.dispersedBytes ? ' · 分散记录 ' + byteAmount(state.ready.dispersedBytes) : '') +
      (refine.checked && message.camera.view.zoom < 2 ? ' · 放大到 2 倍后补载' : '') +
      ' · ' + message.ms + ' ms');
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
      ${lodWindowLayout}
      ${lodRecordReader}
      ${lodDispersedRows}
      ${lodWindowHints}
      ${lodRefineScreen}
      ${lodWindows}
      ${lodBalancedSelection}
      ${lodCandidates}
      ${refineLodView}
      ${lodDraft}
      ${lodSupportGrid}
      ${lodSupport}
      ${sizeLodPoints}
      ${lodFootprints}
      ${runSurfaceWorker}
      ${lodSurfacePool}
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
          if (!data.cacheBytes) refine.checked = false;
          status.textContent = '已建立索引，正在选取视图细节…';
          consider(true);
        } else if (data.kind === 'forecastDone') {
          current.predicting = null;
        } else if (data.kind === 'preview') {
          if (data.forecast) {
            if (gesture && current.predicting === gesture) current.pending = { gesture, message: data };
          } else present(data);
        } else if (data.kind === 'cancelled') {
          current.waiting = false;
          current.key = null;
          status.textContent = '近景补载已取消';
          consider();
        } else if (data.kind === 'view') {
          current.waiting = false;
          current.reading = false;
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
  refine.onchange = () => {
    if (state?.ready?.cacheBytes) cachePreferred = refine.checked;
    if (refine.checked && view.zoom < 2) status.textContent = '放大到 2 倍后补载当前视野的原始点';
    if (!refine.checked && view.zoom < 2 && scene?.lod) status.textContent = scene.summary;
    consider(true);
  };
  return { stop, opened, consider };
}

// A point may grow only where nearby samples surround it in projection.
// Keep the frontmost return in each support cell. A bounded stencil prevents
// duplicate or densely overlaid records from making this a pairwise search.
function lodSupportGrid(points, width, height, zoom) {
  // Separate nearby samples at close range, where a 3 px cell can
  // hide returns needed to establish support around a hole.
  const cell = zoom >= 2 ? 2 : 3, pad = Math.ceil(8 / cell);
  const cols = Math.ceil(width / cell) + 2 * pad, rows = Math.ceil(height / cell) + 2 * pad;
  // First store one-based point IDs (zero means empty). Then reuse the
  // same grid for offsets into packed, row-ordered support samples.
  const cells = cols * rows;
  const offsets = new Int32Array(cells + 1);
  for (let i = 0; i < points.length; i++) {
    const { sx, sy, depth } = points[i];
    if (!(sx >= -8 && sx < width + 8 && sy >= -8 && sy < height + 8 && Math.abs(depth) <= 2)) continue;
    const key = (Math.floor(sy / cell) + pad) * cols + Math.floor(sx / cell) + pad;
    const previous = offsets[key];
    if (!previous || points[previous - 1].depth < depth) offsets[key] = i + 1;
  }
  // Find coincident returns only after choosing each front point. A
  // third return in the cell must not make this depend on input order.
  const occluding = new Uint8Array(points.length);
  if (zoom >= 2) {
    const gap = .06 / Math.sqrt(zoom);
    for (const { sx, sy, depth } of points) {
      if (!(sx >= 0 && sx < width && sy >= 0 && sy < height && Math.abs(depth) <= 2)) continue;
      const key = (Math.floor(sy / cell) + pad) * cols + Math.floor(sx / cell) + pad;
      const i = offsets[key] - 1;
      const front = points[i];
      if (front.depth - depth > gap && Math.floor(front.sx) === Math.floor(sx) &&
          Math.floor(front.sy) === Math.floor(sy)) occluding[i] = 1;
    }
  }
  // Keep double precision even on large displays. Sample storage scales
  // with the point budget, independent of the number of empty cells.
  const capacity = Math.min(points.length, cells);
  const sampleX = new Float64Array(capacity), sampleY = new Float64Array(capacity);
  const sampleDepth = new Float64Array(capacity);
  let count = 0;
  for (let key = 0; key < cells; key++) {
    const id = offsets[key];
    offsets[key] = count;
    if (id) {
      const p = points[id - 1];
      sampleX[count] = p.sx;
      sampleY[count] = p.sy;
      sampleDepth[count++] = p.depth;
    }
  }
  offsets[cells] = count;
  return { cell, pad, cols, rows, offsets, sampleX, sampleY, sampleDepth, occluding };
}

function lodSupport(points, width, height, zoom, nominal) {
  const { cell, pad, cols, rows, offsets, sampleX, sampleY, sampleDepth, occluding } =
    lodSupportGrid(points, width, height, zoom);
  const scale = Math.min(width * .36, height * .60) * zoom;
  const c = Math.cos(Math.PI / 8), s = Math.sin(Math.PI / 8);
  const minimumRadius = zoom >= 2 ? 7 : 0;
  const searchScale = zoom >= 2 ? 2.2 : 1.8;
  const sizeScale = 1.85 * nominal / 2.4;
  return (index, spacing, edgeLimit, singlePixel, desired, localOnly) => {
    const p = points[index];
    const { sx, sy, depth } = p;
    if (!(sx >= 0 && sx < width && sy >= 0 && sy < height && Math.abs(depth) <= 2)) return 0;
    const x = Math.floor(sx / cell) + pad, y = Math.floor(sy / cell) + pad;
    // Close views can contain dense scan lines beside missing returns.
    // Still require opposite, same-depth support within the search radius.
    // Leave half a pixel of guard inside a coarse tile and shorten the
    // search further on dense surfaces to avoid reaching across slots.
    const radius = localOnly ? Math.min(7.5, 5 + spacing)
      : Math.min(11, Math.max(minimumRadius, searchScale * spacing + 1.5));
    const reach = Math.ceil(radius / cell);
    const slope = 1.5 * (1 - .22 * depth) / scale;
    const radius2 = radius * radius, slope2 = slope * slope;
    let nearest2 = Infinity;
    let left = 0, right = 0, top = 0, bottom = 0;
    let nw = 0, ne = 0, sw = 0, se = 0, samples = 0;
    const x0 = Math.max(0, x - reach), x1 = Math.min(cols - 1, x + reach);
    const start = Math.max(0, y - reach) * cols, end = Math.min(rows - 1, y + reach) * cols;
    for (let row = start; row <= end; row += cols) {
      const limit = offsets[row + x1 + 1];
      for (let k = offsets[row + x0]; k < limit; k++) {
        const dx = sampleX[k] - sx, dy = sampleY[k] - sy;
        const dist2 = dx * dx + dy * dy;
        if (dist2 < .25 || dist2 > radius2) continue;
        const dz = sampleDepth[k] - depth;
        if (dz * dz > slope2 * dist2) continue;
        nearest2 = Math.min(nearest2, dist2);
        samples++;
        // Reject neighbors more than 45 degrees off each axis: tangents
        // on opposite sides of a concave corner cannot support its gap.
        // Use the smaller projection onto the sector's two boundary rays.
        const absX = Math.abs(dx), absY = Math.abs(dy);
        if (absX >= absY) {
          const extent = c * absX - s * absY;
          if (dx < 0) left = Math.max(left, extent); else right = Math.max(right, extent);
        }
        if (absY >= absX) {
          const extent = c * absY - s * absX;
          if (dy < 0) top = Math.max(top, extent); else bottom = Math.max(bottom, extent);
        }
        const u = dx + dy, v = dx - dy;
        const absU = Math.abs(u), absV = Math.abs(v);
        if (absU >= absV) {
          const extent = c * absU - s * absV;
          if (u < 0) nw = Math.max(nw, extent); else se = Math.max(se, extent);
        }
        if (absV >= absU) {
          const extent = c * absV - s * absU;
          if (v < 0) sw = Math.max(sw, extent); else ne = Math.max(ne, extent);
        }
      }
    }
    // A foreground corner can shrink to one pixel while its background
    // return still covers several. Keep a bounded core only on a surface
    // with two-dimensional support. A lone point or a line cannot qualify.
    let core = 0;
    if (edgeLimit && occluding[index] && samples >= 3) {
      const span = Math.min(Math.max(left, right), Math.max(top, bottom),
        Math.SQRT1_2 * Math.max(nw, se), Math.SQRT1_2 * Math.max(ne, sw));
      // The core radius stays below half the nearest same-layer distance.
      if (span > 1) core = Math.min(1.4 * edgeLimit, .68 * Math.sqrt(nearest2));
    }
    // A sparse edge can have one-sided support. Keep its one-pixel
    // returns visible without moving the disks of a densely sampled face.
    // Five CSS pixels is the axial search radius for hole reconstruction.
    if (singlePixel && samples >= 3 && nearest2 > 5 * 5) p.pixelCenter = true;
    if (samples < 4) return core;
    // Four-sided support is enough to participate in depth-constrained
    // color interpolation. Widening the original sprite still needs all
    // eight sectors and a half-pixel guard.
    const reachCardinal = Math.min(left, right, top, bottom);
    const reachDiagonal = Math.SQRT1_2 * Math.min(nw, ne, sw, se);
    p.surfaceSupport = Math.max(reachCardinal, reachDiagonal) > 1;
    const extent = Math.min(reachCardinal, reachDiagonal);
    // Repeated returns and other depth layers inflate the coarse tile
    // count. Estimate spacing again from distinct, same-layer front cells
    // in the search disk. Keep the correction local to small gaps with
    // support on all sides, bounded by the same half-pixel diagonal guard.
    if (zoom >= 2 && extent > 1 && spacing < 5) {
      const visibleSpacing = Math.sqrt(Math.PI * radius2 / (samples + 1));
      desired = Math.max(desired, sizeScale * Math.min(1.4 * spacing, visibleSpacing));
    }
    return Math.min(desired, Math.max(core, 2 * extent - Math.SQRT2));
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
  const supportedDiameter = enhance ? lodSupport(points, width, height, zoom, nominal) : null;
  for (let index = 0; index < points.length; index++) {
    const point = points[index];
    const x = Math.floor(point.sx / step), y = Math.floor(point.sy / step);
    let support = 0, count = 0, nearby = 0;
    let left = point.sx, right = point.sx, top = point.sy, bottom = point.sy;
    const x0 = Math.max(0, x - 1), x1 = Math.min(cols - 1, x + 1);
    const y0 = Math.max(0, y - 1), y1 = Math.min(rows - 1, y + 1);
    for (let row = y0; row <= y1; row++) for (let key = row * cols + x0; key <= row * cols + x1; key++) {
      nearby += counts[key];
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
    // Count other depths as neighbors too. An occluded return is not
    // isolated just because no other sample is on its own depth layer.
    point.pixelCenter = enhance && nearby === 1 && count === 1 &&
      point.sx >= 0 && point.sx < width && point.sy >= 0 && point.sy < height;
    // A single foreground return or an uneven scan line can invalidate
    // the coarse estimate even when the surface is continuous. Retry
    // on the fine grid only for neighborhoods with nominal spacing
    // below 5 px (at least 24 returns in 24 x 24 px). The retry requires
    // all eight same-layer sectors and never uses the one-sided edge core.
    const coarse = support >= 4 && (support >= (zoom >= 2 ? 7 : 9) || spacing > 3);
    const localOnly = !coarse && zoom >= 2 && nearby >= 24;
    if (supportedDiameter && (support >= 3 || localOnly)) {
      const localSpacing = localOnly ? step * 3 / Math.sqrt(nearby) : spacing;
      const desired = 1.85 * localSpacing * nominal / 2.4;
      if (zoom < 2 && (!coarse || desired <= depthSize * point.sizeFactor)) continue;
      const edgeLimit = coarse && spacing > 3 && edgeDiameter < depthSize ? depthSize : 0;
      const supported = supportedDiameter(index, localSpacing, edgeLimit,
        support >= 3 && edgeDiameter === 1, desired, localOnly);
      if (!coarse && !localOnly) continue;
      // Limit the new footprint to 3 px from a measured point. A rejected
      // retry cannot act as a bracket for interpolating a neighboring hole.
      const diameter = Math.min(localOnly ? 6 : 11, 4.5 * depthSize, supported);
      if (support < 3 && diameter <= depthSize * point.sizeFactor) point.surfaceSupport = false;
      if (diameter > depthSize * point.sizeFactor) {
        point.coreFactor = point.sizeFactor;
        point.sizeFactor = diameter / depthSize;
      }
    }
  }
}
