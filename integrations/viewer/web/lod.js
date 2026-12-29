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

// The core decoder deliberately rejects packed floating colour fields.
// For a single read-only binary view, identify a same-width U32 bit view.
// Latin-1 keeps byte indices exact even with non-ASCII header comments.
function lodPackedType(bytes) {
  const text = new TextDecoder('latin1').decode(bytes.subarray(0, 65536));
  const header = {};
  for (const line of text.matchAll(/^([^\n]*)\n/gm)) {
    const tokens = [...line[1].matchAll(/[^ \t\r]+/g)];
    const key = tokens[0]?.[0];
    if (!key || key.startsWith('#')) continue;
    if (key === 'DATA') {
      if (tokens.length !== 2 || tokens[1][0] !== 'binary') return null;
      const names = header.FIELDS;
      const i = names?.findIndex(t => /^rgba?$/.test(t[0])) ?? -1;
      if (i < 0 || names.filter(t => /^rgba?$/i.test(t[0])).length !== 1 ||
          header.SIZE?.[i]?.[0] !== '4' || header.TYPE?.[i]?.[0] !== 'F' ||
          (header.COUNT && header.COUNT[i]?.[0] !== '1')) return null;
      return { index:i, byte:header.TYPE[i].byte };
    }
    if (['FIELDS','SIZE','TYPE','COUNT'].includes(key)) {
      if (header[key]) return null;
      header[key] = tokens.slice(1);
      if (key === 'TYPE') for (const t of header.TYPE) t.byte = line.index + t.index;
    }
  }
  return null;
}

// Same precedence as originalColor. For PCL 0xAARRGGBB the little-endian
// bytes are B,G,R,A. Do not load a float, even for a NaN colour payload.
// Default to byte channels for window planning. Opt into mixed widths
// only when consuming records that are already in memory.
function lodSampleOffsets({fields, stride}, allowWide = false) {
  if (stride < 15 || stride > 64 || !['x','y','z'].every(name =>
      fields.some(f => f.name === name && f.type === 'F32' && f.count === 1))) return null;
  const channels = ['r','g','b'].map((name,j) => fields.find(f => f.count === 1 &&
    (f.type === 'U8' || f.type === 'U16') && [name,['red','green','blue'][j]].includes(f.name.toLowerCase())));
  if (channels.every(Boolean)) {
    const offsets = channels.map(f => f.offset);
    if (channels.every(f => f.type === 'U8')) return offsets;
    if (!allowWide || channels.some(f => !Number.isInteger(f.offset) || f.offset < 0 ||
        f.offset + (f.type === 'U16' ? 2 : 1) > stride)) return null;
    // Optional fourth entry: bits 0, 1 and 2 denote a wide R, G and B.
    offsets.push(channels.reduce((mask,f,i) => f.type === 'U16' ? mask | (1 << i) : mask, 0));
    return offsets;
  }
  const packed = fields.filter(f => /^rgba?$/i.test(f.name) && f.count === 1 && f.type === 'U32');
  if (packed.length !== 1) return null;
  const p = packed[0].offset;
  return Number.isInteger(p) && p >= 0 && p + 4 <= stride ? [p+2,p+1,p] : null;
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
    const bind = (bytes, visit) => {
      const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return offset => visit(data.getFloat32(offset + x, true),
        data.getFloat32(offset + y, true), data.getFloat32(offset + z, true));
    };
    bind.xyz = { x, y, z };
    return bind;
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
    // Reuse one XYZ slot and keep the six extrema local to the reduction.
    const p = { x: 0, y: 0, z: 0 };
    const read = reader(bytes, (x, y, z) => { p.x = x; p.y = y; p.z = z; });
    for (let i = 0, box = 0; i < count; i += groupSize, box += 6) {
      let x0 = Infinity, y0 = Infinity, z0 = Infinity;
      let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      const end = Math.min(count, i + groupSize) * stride;
      for (let offset = i * stride; offset < end; offset += stride) {
        read(offset);
        const { x, y, z } = p;
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        y0 = Math.min(y0, y); y1 = Math.max(y1, y);
        z0 = Math.min(z0, z); z1 = Math.max(z1, z);
      }
      bounds[box] = x0; bounds[box + 3] = x1;
      bounds[box + 1] = y0; bounds[box + 4] = y1;
      bounds[box + 2] = z0; bounds[box + 5] = z1;
    }
  }
  return { ids, bytes, count, groupSize, bounds, finish, record(first, block) {
    const end = first + block.length / stride;
    while (next < count && ids[next] < end) {
      const offset = (ids[next] - first) * stride;
      // Avoid allocating a temporary typed array view for each short row.
      const dest = next * stride;
      if (stride <= 64) {
        for (let j = 0; j < stride; j++) bytes[dest + j] = block[offset + j];
      } else bytes.set(block.subarray(offset, offset + stride), dest);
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
  // Reserve the original 24 bytes per hint. With F32 axes the rest
  // can hold conservative group boxes without rounding the source.
  const ArrayType = reader.xyz ? Float32Array : Float64Array;
  const coords = new ArrayType(total * perWindow * 3);
  // Keep staggered, full-precision XYZ witnesses in the unused part
  // of the same 3 MiB allowance. They never vote for windows or points.
  const count = Math.min(points, Math.floor((3 * 1024 ** 2 - coords.length * 8) /
    (3 * ArrayType.BYTES_PER_ELEMENT)));
  const witnesses = new ArrayType(3 * count);
  const group = 128, size = Math.ceil(count / group) * 6;
  const boxes = size * 4 <= coords.length * 8 - coords.byteLength ? new Float32Array(size) : null;
  const axes = ['x', 'y', 'z'].map(name => info.fields.find(f => f.name === name));
  const floats = axes.every(f => f.type === 'F32' || f.type === 'F64');
  const [x, y, z] = axes.map(f => f.offset);
  const [x64, y64, z64] = axes.map(f => f.type === 'F64');
  // Keep the staggered sampling phase and the original multiply/divide order.
  // Read floating axes directly from the validated chunk, including unaligned fields.
  function copyWitnesses(bytes, first, end, i) {
    const view = floats && new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let out = 3 * i;
    const save = !view && reader(bytes, (x, y, z) => {
      witnesses[out++] = x; witnesses[out++] = y; witnesses[out++] = z;
    });
    for (; i < count; i++) {
      const fraction = ((Math.imul(i + 1, 2654435761) >>> 0) + .5) / 4294967296;
      const id = Math.floor((i + fraction) * points / count);
      if (id >= end) break;
      const p = (id - first) * stride;
      if (view) {
        witnesses[3 * i] = x64 ? view.getFloat64(p + x, true) : view.getFloat32(p + x, true);
        witnesses[3 * i + 1] = y64 ? view.getFloat64(p + y, true) : view.getFloat32(p + y, true);
        witnesses[3 * i + 2] = z64 ? view.getFloat64(p + z, true) : view.getFloat32(p + z, true);
      } else save(p);
    }
    return i;
  }
  function finish() {
    for (let i = 0, b = 0; i < count; i += group, b += 6) {
      let x0 = Infinity, y0 = Infinity, z0 = Infinity;
      let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      const end = 3 * Math.min(count, i + group);
      for (let j = 3 * i; j < end; j += 3) {
        const x = witnesses[j], y = witnesses[j + 1], z = witnesses[j + 2];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        y0 = Math.min(y0, y); y1 = Math.max(y1, y);
        z0 = Math.min(z0, z); z1 = Math.max(z1, z);
      }
      boxes[b] = x0; boxes[b+1] = y0; boxes[b+2] = z0;
      boxes[b+3] = x1; boxes[b+4] = y1; boxes[b+5] = z1;
    }
  }
  let sample = 0, next = 0;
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
    next = copyWitnesses(bytes, first, end, next);
    if (next === count && boxes) finish();
  }
  return { coords, perWindow, record, witnesses, boxes, group, finish: boxes && finish };
}

function lodRefineScreen(camera, info, result, reader) {
  const { width, height, view, normal: { center, magnitude, span } } = camera;
  const project = cameraProjection(width, height, view);
  const tileSize = 24, cellSize = 2;
  const tileCols = Math.ceil(width / tileSize), cellCols = Math.ceil(width / cellSize);
  const occupied = new Uint32Array(cellCols * Math.ceil(height / cellSize));
  const density = new Uint32Array(tileCols * Math.ceil(height / tileSize));
  // Temporary projection metadata, one packed word per 2 px cell.
  // Six bits per axis at 1/32 px; high bits store quantized depth plus
  // a nonzero sentinel. Raw bytes and point positions stay unchanged.
  const scale = Math.min(width * .36, height * .60) * view.zoom;
  const anchor = occupied.length <= 524288 && result.info.indexes.length ? new Uint32Array(occupied.length) : null;
  const pack = p => ((1 + Math.round((p.depth + 2) * 65536)) << 12) |
    ((Math.floor(p.sy * 32) & 63) << 6) | (Math.floor(p.sx * 32) & 63);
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
    if (anchor) anchor[fine] = Math.max(anchor[fine], pack(pixel));
  }
  return { width, height, pack, anchor, scale, place, visible, pixel, cell, cellCols, tile, occupied, density, tiles, scoreBounds: lodScore(camera, true) };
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
  // If first hits alone can fill the view, all repeated hits rank
  // strictly below the cutoff. Visit only first hits in gather order.
  const first = screen.first;
  const distinct = first && first.count >= added;
  const counts = new Uint32Array(256);
  const ranks = distinct ? null : new Uint8Array(available);
  // Alternate cells across each scanline and flip on every row.
  const parity = key => (key + (screen.cellCols % 2 ? 0 : Math.floor(key / screen.cellCols))) & 1;
  if (distinct) {
    available = first.count;
    cells = first.order;
    counts[0] = first.even;
    counts[1] = available - first.even;
  } else {
    for (let i = 0; i < available; i++) {
      const cell = cells[i], occupancy = screen.occupied[cell]++;
      const rank = occupancy ? Math.min(255, occupancy + 1) : parity(cell);
      ranks[i] = rank;
      counts[rank]++;
    }
  }
  let cutoff = 0, remaining = added;
  while (remaining > counts[cutoff]) remaining -= counts[cutoff++];
  let ordinal = 0, next = 0, pos = 0;
  const indexes = new Int32Array(added);
  // Only rebalance the final disk selection while empty cells still
  // compete for slots. Each chosen cell then has exactly one extra ID.
  const balance = screen.options && cutoff <= 1;
  if (balance) screen.occupied.fill(0);
  for (let i = 0; i < available; i++) {
    const key = cells[i], rank = distinct ? parity(key) : ranks[i];
    if (rank > cutoff) continue;
    if (rank === cutoff) {
      if (ordinal++ !== Math.floor((next + .5) * counts[cutoff] / remaining)) continue;
      next++;
    }
    if (balance) {
      screen.occupied[key] = pos + 1;
      screen.anchor[key] = screen.options[key];
    }
    indexes[pos++] = distinct ? screen.records[key] : candidates[i];
  }
  // Resolve candidates only after ranking, leaving the cache-only draft
  // and its sorted order unchanged. Never exchange a tree representative.
  function redistribute() {
    const { anchor, scale, options, cellCols: cols } = screen;
    const size = anchor.length;
    const owners = screen.occupied;
    // Preserve the sampled rim of large openings. Mark a coarse tile
    // as empty only if no initial selection reached it.
    const block = 4, pad = 3;
    const stride = Math.ceil(cols / block), height = Math.ceil(size / cols / block);
    const seen = new Uint8Array(stride * height), rim = new Uint8Array(seen.length);
    const tile = key => Math.floor(key / cols / block) * stride + Math.floor(key % cols / block);
    for (let k = 0; k < size; k++) if (anchor[k]) seen[tile(k)] = 1;
    for (let k = 0; k < seen.length; k++) if (!seen[k]) {
      const x = k % stride, y = Math.floor(k / stride);
      for (let v = Math.max(0, y - pad); v <= Math.min(height - 1, y + pad); v++) {
        rim.fill(1, v * stride + Math.max(0, x - pad), v * stride + Math.min(stride, x + pad + 1));
      }
    }
    // All planar distances below are in 1/32 px units. Eliminate
    // non-redundant donors with just the adjacent cells before doing
    // the full two-cell depth and support check.
    const rows = Math.floor(size / cols), zScale = scale / 2048;
    const scores = new Int16Array(size);
    const offers = new Uint32Array(4097), wants = new Uint32Array(26625);
    let donors = 0, targets = 0;
    for (let y = 0; y < rows; y++) {
      const lo = Math.max(0, y - 2), hi = Math.min(rows - 1, y + 2);
      const tileRow = Math.floor(y / block) * stride;
      scan: for (let x = 0; x < cols; x++) {
        const key = y * cols + x, packed = options[key];
        if (!packed || rim[tileRow + Math.floor(x / block)]) continue;
        const sx = 64 * x + (packed & 63), sy = 64 * y + ((packed >> 6) & 63);
        const depth = packed >>> 12;
        const left = Math.max(0, x - 2), right = Math.min(cols - 1, x + 2);
        if (!owners[key]) {
          // Targets need only the nearest distance and competing depths.
          let nearest = 8192, different = 0;
          for (let v = lo; v <= hi; v++) {
            for (let u = left; u <= right; u++) {
              const q = anchor[v * cols + u];
              if (!q) continue;
              const dx = 64 * u + (q & 63) - sx, dy = 64 * v + ((q >> 6) & 63) - sy;
              const d2 = dx * dx + dy * dy;
              if (d2 < 1.44 * 1024) continue scan;
              nearest = Math.min(nearest, d2);
              const dz = ((q >>> 12) - depth) * zScale;
              if (dz * dz > 2 * d2 + 1024) different++;
            }
          }
          if (different >= 2 || nearest > 7 * 1024) {
            const rank = nearest + 768 * different;
            scores[key] = rank;
            wants[rank]++;
            targets++;
          }
          continue;
        }
        // Only a tree point or a neighbour already guaranteed to stay
        // can replace a donor. Both must be on the same layer within 1.8 px.
        let similar = 4096;
        const x0 = Math.max(0, x - 1), x1 = Math.min(cols - 1, x + 1);
        for (let v = Math.max(0, y - 1); v <= Math.min(rows - 1, y + 1); v++) {
          for (let u = x0; u <= x1; u++) {
            const j = v * cols + u, q = anchor[j];
            if (!q || (owners[j] && (j >= key || scores[j]))) continue;
            const dx = 64 * u + (q & 63) - sx, dy = 64 * v + ((q >> 6) & 63) - sy;
            const d2 = dx * dx + dy * dy;
            if (d2 >= similar) continue;
            const dz = ((q >>> 12) - depth) * zScale;
            if (dz * dz <= 2 * d2 + 1024) similar = d2;
          }
        }
        if (similar > 3.24 * 1024) continue;
        let together = 0, different = 0, sides = 0;
        for (let v = lo; v <= hi; v++) {
          for (let u = left; u <= right; u++) {
            const j = v * cols + u, q = anchor[j];
            if (!q || j === key) continue;
            const dx = 64 * u + (q & 63) - sx, dy = 64 * v + ((q >> 6) & 63) - sy;
            const d2 = dx * dx + dy * dy, dz = ((q >>> 12) - depth) * zScale;
            if (dz * dz > 2 * d2 + 1024) {
              if (++different > 1) continue scan;
              continue;
            }
            together++;
            if (dx > 32) sides |= 1;
            if (dx < -32) sides |= 2;
            if (dy > 32) sides |= 4;
            if (dy < -32) sides |= 8;
          }
        }
        if (sides !== 15 || together < 7) continue;
        const rank = 4096 - similar;
        scores[key] = -rank;
        offers[rank]++;
        donors++;
      }
    }

    // Linear selection with stable tie breaking. The final merge will
    // restore source order, so individual swaps need no ordering.
    const count = Math.min(donors, targets, Math.floor(added * .08));
    if (!count) return;
    function threshold(hist) {
      let rank = hist.length - 1, left = count;
      while (left > hist[rank]) left -= hist[rank--];
      return { rank, left };
    }
    const a = threshold(offers), b = threshold(wants);
    let j = 0;
    for (let i = 0; i < size; i++) {
      if (-scores[i] < a.rank || (-scores[i] === a.rank && a.left-- <= 0)) continue;
      while (scores[j] < b.rank || (scores[j] === b.rank && b.left-- <= 0)) j++;
      indexes[owners[i] - 1] = screen.records[j++];
    }
  }
  if (balance) redistribute();
  return indexes;
}

// Windows are sorted, disjoint and record-aligned. Only the requested
// rows get temporary storage, even when the file has billions of points.
function lodCandidates(windows, info, result, reader, screen, dispersed) {
  const { stride } = info;
  const base = result.info.indexes;
  const { place, pixel, visible, cell } = screen;
  // The exact same source windows are already projected for refinement.
  // Keep one measured return per 4px cell just outside the viewport.
  // The 8px margin is covered by the conservative group test below.
  const { width, height } = screen;
  const fringe = windows.length && dispersed && screen.anchor && width && height ? new Map() : null;
  const stride4 = Math.ceil((width + 16) / 4);
  if (fringe) screen.fringe = fringe;
  const capacity = windows.reduce((sum, w) => sum + w.count, dispersed?.count ?? 0);
  // Keep the complete resident stream for lodDraft. Once the first
  // hits exceed the maximum spare slots (see the worker limit), the
  // ordered first-hit table suffices. Sparse views keep the full stream.
  const initial = screen.anchor && dispersed ? dispersed.count : capacity;
  let candidates = new Int32Array(initial), cells = new Uint32Array(initial);
  let available = 0, omitted = 0;
  // Retain only the first eligible record for each unoccupied cell.
  // The ordered candidate stream remains intact for the preview path.
  const options = windows.length && dispersed && screen.anchor ?
    new Uint32Array(screen.anchor.length) : null;
  const first = options && { order: new Uint32Array(Math.min(capacity, options.length)), count: 0, even: 0 };
  if (options) {
    screen.first = first;
    screen.options = options;
    screen.records = new Int32Array(options.length);
  }
  let compact = false;
  function keep(id) {
    const key = cell(pixel);
    if (options && !options[key] && !screen.anchor[key]) {
      first.order[first.count++] = key;
      if (!((key + (screen.cellCols % 2 ? 0 : Math.floor(key / screen.cellCols))) & 1)) first.even++;
      options[key] = screen.pack(pixel);
      screen.records[key] = id;
    }
    if (compact) { omitted++; return; }
    candidates[available] = id;
    cells[available++] = key;
  }
  // Contiguous windows are the largest projection batches. Bind the
  // DataView once per window and read unaligned float triples directly.
  const { x, y, z } = reader.xyz ?? {};
  function gatherCached({ count, bytes, ids, bounds, groupSize }) {
    const view = reader.xyz && new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const read = view ? null : reader(bytes, place);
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
      const offset = i * stride;
      if (view) place(view.getFloat32(offset + x, true), view.getFloat32(offset + y, true),
        view.getFloat32(offset + z, true));
      else read(offset);
      if (visible(pixel)) keep(id);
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
  function gather({ first, count, bytes, boxes, aux }) {
    if (aux) return; // Replaces a proven offscreen block. Preserve the main stream.
    // Use strict > so even the full-view case bypasses the early
    // all-records return in lodBalancedSelection after compaction.
    compact = options && screen.first.count > 65000 - base.length;
    if (!compact && available + count > candidates.length) {
      const ids = new Int32Array(capacity), keys = new Uint32Array(capacity);
      ids.set(candidates); keys.set(cells);
      candidates = ids; cells = keys;
    }
    const view = reader.xyz && new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const read = view ? null : reader(bytes, place);
    let cursor = lowerBound(base, first), kept = dispersed ? lowerBound(dispersed.ids, first) : 0;
    let skip = base[cursor] ?? Infinity, seen = dispersed?.ids[kept] ?? Infinity;
    const end = first + count;
    // Use this camera's conservative box test. Both sorted exclusion
    // cursors must advance past a rejected group before the next row.
    let nextGroup = boxes ? first : end, b = 0;
    for (let id = first; id < end; id++) {
      if (id === nextGroup) {
        nextGroup = Math.min(end, id + boxes.groupSize);
        const lo = b, v = boxes.bounds;
        b += 6;
        if (v[lo] === Infinity || screen.scoreBounds(v[lo], v[lo + 1], v[lo + 2],
          v[lo + 3], v[lo + 4], v[lo + 5]) < 0) {
          while (skip < nextGroup) skip = base[++cursor] ?? Infinity;
          while (seen < nextGroup) seen = dispersed.ids[++kept] ?? Infinity;
          id = nextGroup - 1;
          continue;
        }
      }
      if (id === skip || id === seen) {
        if (id === skip) skip = base[++cursor] ?? Infinity;
        if (id === seen) seen = dispersed.ids[++kept] ?? Infinity;
        continue;
      }
      const offset = (id - first) * stride;
      if (view) place(view.getFloat32(offset + x, true), view.getFloat32(offset + y, true),
        view.getFloat32(offset + z, true));
      else read(offset);
      if (visible(pixel)) keep(id);
      else if (fringe && pixel.sx >= -8 && pixel.sx < width + 8 &&
          pixel.sy >= -8 && pixel.sy < height + 8 && Math.abs(pixel.depth) <= 2 && fringe.size <= 4096) {
        const k = Math.floor((pixel.sy + 8) / 4) * stride4 + Math.floor((pixel.sx + 8) / 4);
        if (!fringe.has(k)) fringe.set(k, [pixel.sx, pixel.sy, pixel.depth]);
      }
    }
  }
  if (dispersed) gatherCached(dispersed);
  return { cached:available, get candidates() { return candidates; }, get cells() { return cells; },
    gather, get available() { return available; }, get offered() { return available + omitted; } };
}

function refineLodView(windows, info, result, limit, reader, screen, dispersed = null, prepared = null) {
  const { stride } = info;
  const base = result.info.indexes;
  const batch = prepared ?? lodCandidates(windows, info, result, reader, screen, dispersed);
  if (!prepared) for (const window of windows) batch.gather(window);
  const { candidates, cells, available } = batch;
  const added = Math.min(available, limit - base.length);
  if (!added) return null;
  const selected = lodBalancedSelection(candidates, cells, available, added, screen);
  if (dispersed) selected.sort();

  // At high resolution the fine per-cell plane metadata is disabled.
  // Start with the original picks, then index at most the view budget
  // in 8 px tiles, matching the local spacing estimate in sizeLodPoints.
  // Never change tree rows or allocate another full-resolution grid.
  function spread() {
    const { occupied, cellCols: cols, scale, place, pixel, visible } = screen;
    const rows = occupied.length / cols, step = 4;
    const pitch = step * 2, width = Math.ceil(cols / step), height = Math.ceil(rows / step);
    const size = width * height;
    // A gap needs four distinct occupied neighbours. Reserve enough
    // samples for six hits in its eight surrounding tiles before collisions,
    // and a spare pick in at least one tile out of four.
    if (width < 3 || height < 3 || 3 * size > 4 * limit || 4 * added < size ||
        8 * (available - added) < size) return;

    // The candidate buffer is private to this frame. Reuse its unused
    // suffix when it fits, otherwise reserve a single bounded block.
    const words = 2 * size + 4 * limit, byteCount = 2 * size + added;
    const bytesNeeded = words * 4 + byteCount;
    const store = 4 * (cells.length - available) >= bytesNeeded ?
      new Uint8Array(cells.buffer, cells.byteOffset + 4 * available, bytesNeeded) :
      new Uint8Array(bytesNeeded);
    const { buffer, byteOffset } = store;
    const head = new Int32Array(buffer, byteOffset, size).fill(0);
    const want = new Int32Array(buffer, byteOffset + size * 4, size).fill(0);
    const start = byteOffset + 8 * size;
    const next = new Uint32Array(buffer, start, limit);
    const xy = new Float32Array(buffer, start + limit * 4, 2 * limit);
    const depth = new Float32Array(buffer, start + limit * 12, limit);
    const ranks = store.subarray(words * 4).fill(0);
    const fill = ranks.subarray(0, size), take = ranks.subarray(size, 2 * size);
    const offer = ranks.subarray(2 * size);
    function index(i) {
      if (!visible(pixel)) return;
      const { sx, sy } = pixel, k = Math.floor(sy / pitch) * width + Math.floor(sx / pitch);
      if (head[k] < 0) return;
      // Saturated tiles are protected. Bound both sides of every query.
      if (++fill[k] > 16) { head[k] = -1; return; }
      next[i] = head[k];
      head[k] = i + 1;
      xy[i * 2] = sx;
      xy[i * 2 + 1] = sy;
      depth[i] = pixel.depth;
    }
    const tree = reader(result.bytes, place);
    for (let i = 0; i < base.length; i++) {
      tree(i * stride);
      index(i + added);
    }
    // The sorted picks are a subset of the resident and window rows.
    const cachedRead = reader(dispersed.bytes, place);
    let block = 0, cached = 0, read = reader(windows[0].bytes, place);
    for (let i = 0; i < added; i++) {
      const id = selected[i];
      while (cached < dispersed.count && dispersed.ids[cached] < id) cached++;
      if (dispersed.ids[cached] === id) cachedRead(cached * stride);
      else {
        while (windows[block].first + windows[block].count <= id) read = reader(windows[++block].bytes, place);
        read((id - windows[block].first) * stride);
      }
      index(i);
    }

    // A tile is either occupied or a target, never both. Store the
    // centre priority of empty tiles in the unused count entries.
    const centre = fill;
    // A target must be a measured return in a tile with no initial
    // selection. Prefer local record support, then the tile centre.
    // Sample one actual candidate per stratum on long streams. Missing
    // any occupied tile can only strengthen the opening protection.
    const skip = Math.ceil(available / 262144);
    for (let start = 0; start < available; start += skip) {
      const offset = skip === 1 ? 0 : (Math.imul(start, 0x9e3779b1) >>> 16) % Math.min(skip, available - start);
      const i = start + offset;
      const cell = cells[i], x = cell % cols, y = Math.floor(cell / cols);
      const k = (y >> 2) * width + (x >> 2);
      if (head[k]) continue;
      const dx = 2 * (x & 3) - 3, dy = 2 * (y & 3) - 3;
      const d = 16 * Math.min(occupied[cell], 12) + 16 - (dx * dx + dy * dy) / 2;
      if (d > centre[k]) {
        want[k] = i + 1;
        centre[k] = d;
      }
    }

    // Occupancy counts are no longer read after choosing contenders.
    const offers = occupied.subarray(0, 256).fill(0);
    const wants = occupied.subarray(256, 512).fill(0);
    const r2 = pitch * pitch;
    let donors = 0, targets = 0;
    tiles: for (let k = width; k < size - width; k++) {
      const col = k % width;
      if (!col || col === width - 1 || head[k] < 0) continue;
      if (!head[k]) {
        if (!want[k]) continue;
        const cell = cells[want[k] - 1];
        const x = cell % cols * 2 + 1, y = Math.floor(cell / cols) * 2 + 1;
        let nearest = r2, around = 0, near = 0;
        for (let v = k - width; v <= k + width; v += width) {
          for (let u = v - 1; u <= v + 1; u++) {
            if (head[u] < 0) continue tiles;
            if (head[u]) around++;
            for (let j = head[u] - 1; j >= 0; j = next[j] - 1) {
              const dx = xy[2 * j] - x, dy = xy[2 * j + 1] - y;
              const gap = dx * dx + dy * dy;
              if (gap < 16) continue tiles;
              if (gap <= 100) near++;
              nearest = Math.min(nearest, gap);
            }
          }
        }
        // Favour gaps inside locally sampled areas. Moving to an
        // isolated tile can reduce support at both endpoints.
        if (around < 4) continue;
        // At most 8 occupied neighbours, with bounded terms totalling 254.
        const rank = 14 * around + 7 * Math.min(near, 10) +
          Math.min(48, centre[k] - 16) + Math.floor(24 * nearest / r2);
        take[k] = rank;
        wants[rank]++;
        targets++;
        continue;
      }
      // Select at most one donor per tile. A closer retained hit in
      // this same tile must already represent it on the same layer.
      if (fill[k] < 2) continue;
      let best = -1, distance = 9;
      for (let i = head[k] - 1; i >= 0; i = next[i] - 1) {
        if (i >= added) continue;
        // Tree nodes were inserted first, so appear last in this list.
        // Walk only the tail to test each pair once in the original order.
        for (let j = next[i] - 1; j >= 0; j = next[j] - 1) {
          const dx = xy[i * 2] - xy[j * 2], dy = xy[i * 2 + 1] - xy[j * 2 + 1];
          const d = dx * dx + dy * dy;
          if (d < distance) { best = i; distance = d; }
        }
      }
      if (best < 0) continue;
      // Opening boundaries, thin strips and depth edges keep their samples.
      let sides = 0, support = 0, xx = 0, yy = 0, cross = 0;
      const x = xy[2 * best], y = xy[2 * best + 1];
      for (let v = k - width; v <= k + width; v += width) {
        for (let u = v - 1; u <= v + 1; u++) {
          if (head[u] < 0 || (!head[u] && !want[u])) continue tiles;
          for (let j = head[u] - 1; j >= 0; j = next[j] - 1) {
            if (j === best) continue;
            const dx = xy[2 * j] - x, dy = xy[2 * j + 1] - y;
            const d = dx * dx + dy * dy;
            if (d > 2.25 * r2) continue;
            const dz = (depth[j] - depth[best]) * scale;
            if (dz * dz > 2 * d + 1) continue tiles;
            if (dx > step / 2) sides |= 1;
            if (dx < -step / 2) sides |= 2;
            if (dy > step / 2) sides |= 4;
            if (dy < -step / 2) sides |= 8;
            xx += dx * dx; yy += dy * dy; cross += dx * dy;
            support++;
          }
        }
      }
      // A diagonal line may have samples on all four sides.
      if (support < 4 || sides !== 15 || xx * yy - cross * cross < .05 * (xx + yy) ** 2) continue;
      const rank = 255 - Math.floor(255 * distance / 9);
      offer[best] = rank;
      offers[rank]++;
      donors++;
    }
    const count = Math.min(donors, targets, Math.floor(.08 * added));
    if (!count) return;
    function threshold(hist) {
      let rank = 255, left = count;
      while (left > hist[rank]) left -= hist[rank--];
      return { rank, left };
    }
    const a = threshold(offers), b = threshold(wants);
    // The retained IDs are already sorted. The links can now hold
    // the small replacement list; merge back from the end in place.
    const incoming = next.subarray(0, count);
    let kept = 0, n = 0;
    for (let i = 0; i < added; i++) {
      if (offer[i] < a.rank || (offer[i] === a.rank && a.left-- <= 0)) selected[kept++] = selected[i];
    }
    for (let k = 0; n < count; k++) {
      if (take[k] < b.rank || (take[k] === b.rank && b.left-- <= 0)) continue;
      incoming[n++] = candidates[want[k] - 1];
    }
    incoming.sort();
    for (let i = added - 1; n; i--) {
      selected[i] = kept && selected[kept - 1] > incoming[n - 1] ? selected[--kept] : incoming[--n];
    }
  }
  if (dispersed && windows.length && base.length && !screen.anchor &&
      screen.occupied.length > 524288 &&
      limit >= 8192 && limit <= 65000 && available > added) spread();

  const indexes = new Int32Array(base.length + added);
  const bytes = new Uint8Array(indexes.length * stride);
  // Most point records are short. Avoid allocating a subarray view per row.
  function copy(dst, from, offset) {
    if (stride > 64) bytes.set(from.subarray(offset, offset + stride), dst);
    else for (let j = 0; j < stride; j++) bytes[dst + j] = from[offset + j];
  }
  // Preserve every tree representative, including those outside the read
  // windows. Fill only spare slots and return rows in original source order.
  let original = 0, extra = 0, block = 0, cached = 0;
  for (let pos = 0; pos < indexes.length; pos++) {
    const id = extra < added ? selected[extra] : Infinity;
    if (original < base.length && base[original] < id) {
      indexes[pos] = base[original];
      copy(pos * stride, result.bytes, original * stride);
      original++;
    } else {
      indexes[pos] = id;
      if (dispersed) {
        while (cached < dispersed.count && dispersed.ids[cached] < id) cached++;
      }
      if (dispersed?.ids[cached] === id) {
        copy(pos * stride, dispersed.bytes, cached * stride);
      } else {
        while (windows[block].first + windows[block].count <= id) block++;
        const window = windows[block], offset = (id - window.first) * stride;
        copy(pos * stride, window.bytes, offset);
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
function lodFootprints(points, width, height, size, zoom, sized = false) {
  if (!sized) sizeLodPoints(points, width, height, size, zoom, true);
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

  async function run(points, width, height, size, zoom, checkpoint) {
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
    // The grid budget can force a 4K view onto this worker. Keep one
    // grid and visit the same rows, giving queued cancellation a turn.
    if (checkpoint && count >= 30000) {
      const measure = sizeLodPoints(points, width, height, size, zoom, true, true);
      for (let i = 0; i < count; i += 8192) {
        if (await checkpoint()) return null;
        measure(i, Math.min(count, i + 8192));
      }
      return lodFootprints(points, width, height, size, zoom, true);
    }
    return lodFootprints(points, width, height, size, zoom);
  }
  run.cancel = () => interrupt?.();
  run.release = stop;
  return run;
}

// Geometry only from the existing dispersed cache. Do not change window
// planning, the visible selection, or the number of file reads.
function lodRimSupport(camera, box, rows, reader, stride, scratch, index, hints, tint) {
  if (!rows || rows.count > 1048576 || !reader || !camera.refine) return null;
  const { width, height, normal: { center, magnitude, span }, view } = camera;
  const [x0, y0, x1, y1] = box;
  // Geometry and RGB have separate budgets. Drop colour as a unit on
  // overflow. Packed U8 RGB fits exactly in the fourth float.
  let colors = tint ? new Float32Array(4 * 16384) : null, used = 0;
  if (x0 < -128 || y0 < -128 || x1 > width + 129 || y1 > height + 129 ||
      x1 - x0 > 642 || y1 - y0 > 642) return null;
  const project = cameraProjection(width, height, view), p = {};
  // Only the trimmed slice is transferred. Keep a small staging
  // buffer per worker and grow locally for unusually dense margins.
  let buffer = scratch ?? new Float64Array(3 * 4096);
  // Test the same group bounds as the ordinary LOD pass, now in a
  // translated subviewport with the original focal length.
  const w = x1 - x0, h = y1 - y0, scale = Math.min(.36 * width, .60 * height) * view.zoom;
  const score = lodScore({ width: w, height: h, normal: camera.normal, pixel: 0, view: { ...view,
    zoom: scale / Math.min(.36 * w, .60 * h),
    panX: (view.panX ?? 0) + (.5 * (width - w) - x0) / scale,
    panY: (view.panY ?? 0) + (.48 * (height - h) - y0) / scale } }, true);
  let n = 0;
  const { bytes, bounds, groupSize } = rows;
  // Reuse the F32 offsets already validated for lodCandidates. Keep
  // the bound getter for other layouts and the exact camera projection.
  const fields = reader.xyz;
  const data = fields ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
  // Round the original 0..65535 interval to the existing 24-bit tint.
  // Stride and offsets may be odd. Keep U8 and packed colour byte-exact.
  const channel = (at, bit) => tint.wide & bit ? Math.round(data.getUint16(at, true) / 257) : bytes[at];
  const [cx, cy, cz] = center;
  const cosY = Math.cos(view.yaw), sinY = Math.sin(view.yaw);
  const cosP = Math.cos(view.pitch), sinP = Math.sin(view.pitch);
  const ox = width / 2 + (view.panX ?? 0) * scale;
  const oy = height * .48 + (view.panY ?? 0) * scale;
  // For |depth| <= 2 the perspective factor lies in this positive interval.
  // Bound each rotated component using its monotone endpoints. If even this
  // larger rectangle misses the half-open crop, skip eight corner projections.
  // This only filters cached groups. Tree priorities still use the original score.
  const minScale = scale / (1 + 2 * .22), maxScale = scale / (1 - 2 * .22);
  const canCull = scale > 0 && magnitude > 0 && span > 0;
  function outside(bounds, b) {
    if (bounds[b] === Infinity) return true;
    if (canCull) {
      const loX = (bounds[b] / magnitude - cx) / span * 2;
      const loY = (bounds[b+1] / magnitude - cy) / span * 2;
      const hiX = (bounds[b+3] / magnitude - cx) / span * 2;
      const hiY = (bounds[b+4] / magnitude - cy) / span * 2;
      const left = (cosY < 0 ? hiX : loX) * cosY - (sinY < 0 ? loY : hiY) * sinY;
      const right = (cosY < 0 ? loX : hiX) * cosY - (sinY < 0 ? hiY : loY) * sinY;
      if (ox + left * (left < 0 ? maxScale : minScale) >= x1 ||
          ox + right * (right < 0 ? minScale : maxScale) < x0) return true;
      const loZ = (bounds[b+2] / magnitude - cz) / span * 2;
      const hiZ = (bounds[b+5] / magnitude - cz) / span * 2;
      const low = (sinY < 0 ? hiX : loX) * sinY + (cosY < 0 ? hiY : loY) * cosY;
      const high = (sinY < 0 ? loX : hiX) * sinY + (cosY < 0 ? loY : hiY) * cosY;
      const top = (sinP < 0 ? high : low) * sinP - (cosP < 0 ? loZ : hiZ) * cosP;
      const bottom = (sinP < 0 ? low : high) * sinP - (cosP < 0 ? hiZ : loZ) * cosP;
      if (oy + top * (top < 0 ? maxScale : minScale) >= y1 ||
          oy + bottom * (bottom < 0 ? minScale : maxScale) < y0) return true;
    }
    return score(bounds[b], bounds[b+1], bounds[b+2], bounds[b+3], bounds[b+4], bounds[b+5]) < 0;
  }
  const visit = fields ? null : reader(bytes, (x, y, z) => {
    project((x / magnitude - cx) / span * 2, (y / magnitude - cy) / span * 2,
      (z / magnitude - cz) / span * 2, p);
  });
  for (let first = 0, b = 0; first < rows.count; first += groupSize, b += 6) {
    if (outside(bounds, b)) continue;
    const end = Math.min(rows.count, first + groupSize);
    for (let i = first; i < end; i++) {
      const offset = i * stride;
      let sx, sy, depth;
      if (data) {
        const x = (data.getFloat32(offset + fields.x, true) / magnitude - cx) / span * 2;
        const y = (data.getFloat32(offset + fields.y, true) / magnitude - cy) / span * 2;
        const z = (data.getFloat32(offset + fields.z, true) / magnitude - cz) / span * 2;
        // Match cameraProjection exactly, deferring Y until depth and X pass.
        const cross = x * sinY + y * cosY;
        depth = cross * cosP + z * sinP;
        if (!(Math.abs(depth) <= 2)) continue;
        const factor = scale / (1 - depth * .22);
        sx = ox + (x * cosY - y * sinY) * factor;
        if (!(sx >= x0 && sx < x1)) continue;
        sy = oy + (cross * sinP - z * cosP) * factor;
        if (!(sy >= y0 && sy < y1)) continue;
      } else {
        visit(offset);
        sx = p.sx; sy = p.sy; depth = p.depth;
        if (!(sx >= x0 && sx < x1 && sy >= y0 && sy < y1 && Math.abs(depth) <= 2)) continue;
      }
      if (colors && used === colors.length) colors = null;
      if (colors) {
        colors[used++] = sx; colors[used++] = sy; colors[used++] = depth;
        colors[used++] = tint.wide
          ? (channel(offset + tint.r, 1) << 16) | (channel(offset + tint.g, 2) << 8) | channel(offset + tint.b, 4)
          : (bytes[offset + tint.r] << 16) | (bytes[offset + tint.g] << 8) | bytes[offset + tint.b];
      }
      if (tint?.only || (sx >= 0 && sx < width && sy >= 0 && sy < height)) continue;
      buffer[n++] = sx; buffer[n++] = sy; buffer[n++] = depth;
      if (n >= 3 * 16384) return null;
      if (n === buffer.length) {
        const larger = new Float64Array(3 * 16384);
        larger.set(buffer);
        buffer = larger;
      }
    }
  }
  const tones = colors && used ? colors.subarray(0, used) : null;
  if (tint?.only) return tones ? { tones } : null;
  if (!n) return null;
  const samples = buffer.slice(0, n);
  // The resident tree represents different source rows. Keep these
  // observations separate from the fitted rim and the selected view.
  const cap = Math.min(2048, 16383 - n / 3, Math.floor(1048576 / stride));
  if (index && cap > 0) {
    try {
      const detail = index.view(cap, score);
      const count = detail.info.indexes.length;
      if (count > cap || detail.bytes.length !== count * stride) return samples;
      const tree = [];
      const collect = (x, y, z) => {
        project((x / magnitude - cx) / span * 2, (y / magnitude - cy) / span * 2,
          (z / magnitude - cz) / span * 2, p);
        if (p.sx >= x0 && p.sx < x1 && p.sy >= y0 && p.sy < y1 && Math.abs(p.depth) <= 2 &&
            (p.sx < 0 || p.sx >= width || p.sy < 0 || p.sy >= height)) tree.push(p.sx, p.sy, p.depth);
      };
      const read = reader(detail.bytes, collect);
      for (let i = 0; i < count; i++) read(i * stride);
      // Additional XYZ may corroborate an apparent slit only through
      // the existing same-sheet test. Never displace tree or fringe rows.
      if (tree.length && hints?.witnesses) {
        const { witnesses, group, boxes } = hints;
        const limit = 3 * Math.min(cap, 16383 - n / 3 - 4096);
        for (let i = 0, b = 0; i < witnesses.length && tree.length < limit; i += 3 * group, b += 6) {
          if (boxes && outside(boxes, b)) continue;
          const end = Math.min(i + 3 * group, witnesses.length);
          for (let j = i; j < end && tree.length < limit; j += 3) {
            collect(witnesses[j], witnesses[j+1], witnesses[j+2]);
          }
        }
      }
      if (tree.length) {
        const result = { samples, tree: Float64Array.from(tree) };
        if (tones) result.tones = tones;
        return result;
      }
    } catch { /* Keep the ordinary observations if the optional query failed. */ }
  }
  return samples;
}

// Optional stationary layer of complete source rows. Run AFTER refineLodView:
// batch.cells and batch.candidates are disposable at this point. Never use a
// preview batch or a borrowed source-record buffer as scratch. Read the live
// cache and windows directly: a compacted candidate list omits repeated cells.
async function lodRealSamples(camera, info, windows, dispersed, reader, screen, batch, ids, stale, added = 0) {
  const ratio = camera.sampleRatio;
  if (!camera.refine || !camera.enhance || camera.view.zoom < 2 || !(ratio > 0 && ratio <= 2) ||
      !dispersed || !ids?.length) return null;
  const start = performance.now();
  const w = Math.round(camera.width * ratio), h = Math.round(camera.height * ratio);
  const { stride } = info;
  const offsets = lodSampleOffsets(info, true);
  if (!offsets || w*h < 3000000 || Math.max(w,h) > 16384) return null;
  // The primary and extra record/ID/pixel payloads together fit in 8 MiB.
  const cap = Math.floor((8 * 1024 ** 2 - ids.length * (stride + 4)) / (stride + 8));
  // Late opt-in can use the resident rows immediately, without a File read.
  if (!batch || batch.replay) {
    const { center, magnitude, span } = camera.normal;
    const p = {}, project = cameraProjection(camera.width,camera.height,camera.view);
    screen = { pixel:p, scoreBounds:lodScore(camera,true),
      visible: v => Math.abs(v.depth)<=2 && v.sx>=0 && v.sy>=0 && v.sx<camera.width && v.sy<camera.height,
      place: (x,y,z) => project((x/magnitude-center[0])/span*2,(y/magnitude-center[1])/span*2,
        (z/magnitude-center[2])/span*2,p) };
    const count = Math.min(1048576, Math.ceil(dispersed.count * 4 / 3));
    if (batch?.replay && batch.replay.slots <= 2*count) {
      // Reproduce the original table order within the resident-only
      // scratch budget. Store just ref+1, reprojecting only on demand.
      const slots = new Uint32Array(batch.replay.slots);
      batch = { cells:slots, candidates:slots, offered:batch.replay.offered };
    } else {
      if (batch?.replay) windows = [];
      batch = { cells:new Uint32Array(count), candidates:new Int32Array(count), offered:dispersed.count };
    }
  }
  const keys = batch.cells, refs = batch.candidates, compact = keys === refs;
  if (cap < 1 || keys.length !== refs.length || !keys.length || !reader.xyz) return null;
  // Validate headroom with actual records. Count duplicate hits too, then
  // restore source order for the single forward exclusion cursor.
  if (windows.at(-1)?.aux) {
    let room = cap - (batch.offered - added);
    windows = windows.filter(part => {
      if (!part.aux) return true;
      if (room <= 0) return false;
      let hits = 0;
      const read = reader(part.bytes, screen.place);
      for (let i=0; i<part.count; i++) {
        read(i*stride);
        if (screen.visible(screen.pixel) && ++hits > room) return false;
      }
      room -= hits;
      return true;
    }).sort((a,b) => a.first-b.first);
  }
  // The full main-point stream retained every visible, non-tree
  // window row in source order, excluding rows already in dispersed.
  // Keep only that suffix in the now disposable cell occupancy buffer.
  // A compacted, sorted or auxiliary stream is not sufficient.
  let ordered, next = 0;
  if (windows.length && !compact && !windows.some(w => w.aux) &&
      batch.available === batch.offered && batch.available > added &&
      batch.available - batch.cached <= screen.occupied?.length) {
    ordered = screen.occupied.subarray(0, batch.available - batch.cached);
    ordered.set(refs.subarray(batch.cached, batch.available));
  }
  const blocks = [dispersed, ...windows];
  const step = Math.max(...blocks.map(b => b.count));
  if (step * blocks.length > 0x7fffffff) return null;
  const views = blocks.map(b => new DataView(b.bytes.buffer,b.bytes.byteOffset,b.bytes.byteLength));
  const {x,y,z} = reader.xyz, {place,visible,pixel} = screen;
  const sx = w / camera.width, sy = h / camera.height;
  const project = (data, k) => place(data.getFloat32(k+x,true),data.getFloat32(k+y,true),data.getFloat32(k+z,true));
  const sourceId = (b, j) => b ? blocks[b].first + j : dispersed.ids[j];
  const pixelKey = () => Math.min(h-1,Math.floor(pixel.sy*sy)) * w + Math.min(w-1,Math.floor(pixel.sx*sx)) + 1;
  function replayKey(ref) {
    const b = Math.floor(ref/step);
    project(views[b],(ref - b*step)*stride);
    return pixelKey();
  }
  keys.fill(0);
  // Compacted high-DPI views may have fewer hash slots than visible rows.
  // Thin by physical pixel, so all echoes in every eligible pixel compete.
  const cutoff = batch.offered > keys.length * .75 ? 4294967296 * .75 * keys.length / batch.offered : 4294967296;
  // Count high words of a source-ID permutation as the nearest record
  // per pixel changes. Only the final cutoff bin needs a complete ordering.
  const priority = id => Math.imul(id ^ (id >>> 16), 0x9e3779b1) >>> 0;
  const counts = new Uint32Array(65536);
  let unique = 0, cursor = 0;
  // Keep the projection loop synchronous inside a bounded chunk. The worker
  // can service camera changes and rim queries between chunks.
  function scan(b, begin, end) {
    const data = views[b], block = blocks[b];
    for (let j = begin; j < end; j++) {
      if (b && ordered) {
        if (next === ordered.length || ordered[next] >= block.first + end) break;
        j = ordered[next++] - block.first;
      }
      if (!b && block.bounds && j % block.groupSize === 0) {
        const p = j / block.groupSize * 6, v = block.bounds;
        if (v[p] === Infinity || screen.scoreBounds(v[p],v[p+1],v[p+2],v[p+3],v[p+4],v[p+5]) < 0) {
          j += block.groupSize - 1;
          continue;
        }
      }
      const id = sourceId(b,j);
      while (cursor < ids.length && ids[cursor] < id) cursor++;
      if (ids[cursor] === id) continue;
      project(data,j*stride);
      if (!visible(pixel)) continue;
      const key = pixelKey(), d = pixel.depth;
      if ((Math.imul(key,0x85ebca6b) >>> 0) >= cutoff) continue;
      // Same unsigned remainder and probe order, without floating-point
      // modulo in the projection loop. Both operands fit in 32 bits.
      const hash = Math.imul(key ^ (key >>> 16),0x9e3779b1) >>> 0;
      let slot = hash - Math.floor(hash / keys.length) * keys.length;
      while (keys[slot] && (compact ? replayKey(keys[slot]-1) : keys[slot]) !== key)
        if (++slot === keys.length) slot = 0;
      if (keys[slot]) {
        const ref = refs[slot] - (compact ? 1 : 0), old = Math.floor(ref/step), row = ref - old*step;
        const other = sourceId(old,row);
        if (id === other) continue;
        if (!compact) project(views[old],row*stride);
        if (d < pixel.depth || (d === pixel.depth && id > other)) continue;
        counts[priority(other) >>> 16]--;
      } else {
        if (++unique > keys.length * .85) return false;
        if (!compact) keys[slot] = key;
      }
      counts[priority(id) >>> 16]++;
      refs[slot] = b*step + j + (compact ? 1 : 0);
    }
    return true;
  }
  let since = start;
  // Yield to the worker's task queue without paying the nested timer
  // delay after every chunk. A microtask would starve cancellation.
  const yieldWorker = () => new Promise(resolve => {
    if (typeof MessageChannel !== 'function') return setTimeout(resolve, 0);
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); port2.close(); resolve(); };
    port2.postMessage(null);
  });
  for (let b = 0; b < blocks.length; b++) {
    if (b === 1) cursor = 0;
    for (let j = 0; j < blocks[b].count; j += 16384) {
      if (!scan(b, j, Math.min(j + 16384, blocks[b].count))) return null;
      if (performance.now() - since < 16) continue;
      await yieldWorker();
      if (stale()) return null;
      since = performance.now();
    }
  }
  if (!unique) return null;
  // Select only from per-pixel depth winners. Rank by source ID, not the
  // occupied hash-slot order: one camera change can relocate every slot.
  // Only when the old payload would discard winners, group pixels into
  // pages of 256. Store one low byte per pixel plus full page boundaries.
  // File planning still uses cap. IDs and source rows stay full precision.
  const length = Math.ceil(w*h/256) + 1;
  const room = Math.floor((8*1024**2 - ids.length*(stride+4) - 4*length)/(stride+5));
  const pages = windows.length && unique>cap && room>cap && w*h<=0x1000000
    ? new Uint32Array(length) : null;
  const count = Math.min(pages ? room : cap,unique), indexes = new Int32Array(count);
  const pixels = pages ? new Uint8Array(count) : new Uint32Array(count);
  const bytes = new Uint8Array(count*stride);
  let limit = 65536, needed = 0;
  if (count < unique) {
    limit = 0;
    needed = count;
    while (needed > counts[limit]) needed -= counts[limit++];
  }
  const boundary = [];
  const output = new DataView(bytes.buffer);
  let n = 0;
  // With single-array replay the pixel must be recomputed from the
  // stored row. Keep ref+1 through both passes, including rank ties.
  function group(key, ref) {
    pages[1 + ((key-1) >>> 8)]++;
    if (!compact) keys[n] = key;
    refs[n++] = ref + (compact ? 1 : 0);
  }
  function put(dest,b,j) {
    const src = views[b], from = j * stride, to = dest * stride;
    // XYZ plus RGB guarantees at least 15 bytes. Copy the final four
    // as a word overlapping the preceding one, never the following row.
    for (let k = 0; k < stride - 4; k += 4) output.setUint32(to + k, src.getUint32(from + k));
    output.setUint32(to + stride - 4, src.getUint32(from + stride - 4));
  }
  function copyRows(begin,end) {
    for (let i=begin; i<end; i++) {
      if (!keys[i]) continue;
      const ref = refs[i] - (compact ? 1 : 0), b = Math.floor(ref/step), j = ref - b*step;
      const id = sourceId(b,j), rank = priority(id);
      if ((rank >>> 16) >= limit) {
        if ((rank >>> 16) === limit) boundary.push({i,rank,key:compact ? replayKey(ref) : keys[i],ref});
        continue;
      }
      const key = compact ? replayKey(ref) : keys[i];
      if (pages) {
        // Compact in the disposable hash table. n never exceeds i.
        group(key,ref);
        continue;
      }
      const k = key-1, dest = n;
      pixels[dest] = k;
      indexes[dest] = id;
      put(dest,b,j);
      n++;
    }
  }
  for (let i=0; i<keys.length; i+=65536) {
    copyRows(i, Math.min(i+65536,keys.length));
    if (performance.now() - since < 16) continue;
    await yieldWorker();
    if (stale()) return null;
    since = performance.now();
  }
  boundary.sort((a,b) => a.rank-b.rank);
  limit = 65536;
  for (let k=0; k<needed; k++) {
    const {i,key,ref} = boundary[k];
    if (pages) group(key,ref);
    else copyRows(i,i+1);
  }
  if (pages) {
    // Each insertion advances a start to an exclusive end. This gives
    // [pages[p], pages[p+1]) directly, including empty and final pages.
    let start = 0;
    for (let p=1; p<pages.length; p++) {
      const size = pages[p];
      pages[p] = start;
      start += size;
    }
    // Scatter just the source references and the in-page offsets. Then
    // fill both output arrays sequentially without a second rank test.
    for (let i=0; i<count; i+=65536) {
      const end = Math.min(i+65536,count);
      for (let j=i; j<end; j++) {
        const ref = refs[j] - (compact ? 1 : 0);
        const k = (compact ? replayKey(ref) : keys[j]) - 1;
        const dest = pages[1+(k>>>8)]++;
        pixels[dest] = k;
        indexes[dest] = ref;
      }
      if (performance.now() - since < 16) continue;
      await yieldWorker();
      if (stale()) return null;
      since = performance.now();
    }
    for (let i=0; i<count; i+=65536) {
      const end = Math.min(i+65536,count);
      for (let k=i; k<end; k++) {
        const ref = indexes[k], b = Math.floor(ref/step), j = ref - b*step;
        indexes[k] = sourceId(b,j);
        put(k,b,j);
      }
      if (performance.now() - since < 16) continue;
      await yieldWorker();
      if (stale()) return null;
      since = performance.now();
    }
  }
  return {w,h,unique,offsets,stride,indexes,pixels,pages,bytes,resident:!windows.length,ms:performance.now()-start};
}

// Raw source IDs always remain Int32. Restrict hit testing to one page.
function lodSampleSlot(s, pixel) {
  if (!s.pages) return s.pixels.indexOf(pixel);
  if (pixel < 0 || pixel >= s.w*s.h) return -1;
  const page = pixel >>> 8;
  const offset = s.pages[page];
  const local = s.pixels.subarray(offset,s.pages[page+1]).indexOf(pixel & 255);
  return local < 0 ? -1 : offset+local;
}

function runLodWorker(decoder, getters) {
  let index = null, limit = 0, source = null, rimScratch;
  let disk = null, cancelled = -1, layout, hints, reader, dispersed;
  const checked = value => {
    if (value.info.error) throw new Error(value.info.error);
    return value;
  };
  const checkStatus = value => { if (value) throw new Error(value); };
  // Only a live large-view group uses interruptible Blob reads. End the
  // pending reads before acknowledging cancellation, never detach a batch.
  const inFlight = new Map();
  function abortRanges(through = Infinity) {
    for (const [op, id] of inFlight) if (id <= through) op.abort();
  }
  function readPart(part, id) {
    if (id === undefined || typeof FileReader !== 'function' || !(part instanceof Blob) ||
        part.arrayBuffer !== Blob.prototype.arrayBuffer) return part.arrayBuffer();
    return new Promise((resolve, reject) => {
      const op = new FileReader();
      op.onloadend = () => {
        op.onloadend = null;
        inFlight.delete(op);
        if (op.result) resolve(op.result);
        else reject(op.error ?? new Error('补载读取已取消。'));
      };
      inFlight.set(op, id);
      try { op.readAsArrayBuffer(part); }
      catch (e) { inFlight.delete(op); reject(e); }
    });
  }
  const read = async (file, offset, length, viewId) => {
    const bytes = new Uint8Array(await readPart(file.slice(offset, offset + length), viewId));
    if (bytes.length !== length) throw new Error('细节索引遇到短读，请重新打开点云。');
    return bytes;
  };
  // Only two completed selections: the displayed view and its predecessor.
  // Keep a single set of raw windows. Exact supplemental returns can
  // reuse that set but never supply it to a new range request. Charge each
  // entire backing allocation once, even when only a subrange is visible.
  let current = null, previous = null, resident = null, returnRows = null;
  let saved = null, paused = false, generation = 0, discardThrough = 0;
  let durable = null;
  let protectedRead = null;
  function forget() { current = previous = resident = returnRows = protectedRead = null; }
  function availableBytes() {
    return 32 * 1024 ** 2 - index.info.recordLimitBytes -
      (dispersed?.bytes.byteLength ?? 0) - (saved?.header.byteLength ?? 0);
  }
  // Tight conservative XYZ bounds for original Float32 rows. Never store
  // projected positions or approximate one camera by a neighbouring view.
  function boxes(bytes, stride = index.info.stride) {
    if (!reader.xyz) return;
    const { x, y, z } = reader.xyz;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const groupSize = 64;
    const bounds = new Float32Array(6 * Math.ceil(bytes.length / stride / groupSize));
    for (let offset = 0, b = 0; offset < bytes.length; b += 6) {
      const end = Math.min(bytes.length, offset + groupSize * stride);
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      for (; offset < end; offset += stride) {
        const px = view.getFloat32(offset + x, true);
        const py = view.getFloat32(offset + y, true);
        const pz = view.getFloat32(offset + z, true);
        if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) continue;
        x0 = Math.min(x0, px); x1 = Math.max(x1, px);
        y0 = Math.min(y0, py); y1 = Math.max(y1, py);
        z0 = Math.min(z0, pz); z1 = Math.max(z1, pz);
      }
      bounds[b] = x0; bounds[b + 1] = y0; bounds[b + 2] = z0;
      bounds[b + 3] = x1; bounds[b + 4] = y1; bounds[b + 5] = z1;
    }
    return { bounds, groupSize };
  }
  // Bound only the last four exploration probes, using spare hint space.
  // Straddling or partial windows remain ineligible.
  function probeBounds(info) {
    if (!hints?.boxes || !dispersed || !reader.xyz || !lodSampleOffsets(info)) return;
    const { slots, total, rows } = layout;
    const n = slots - Math.ceil(.75 * slots);
    const used = hints.coords.byteLength + hints.witnesses.byteLength + hints.boxes.byteLength;
    if (total <= slots || hints.witnesses.length < 3*64*total ||
        used + 24*4*Math.ceil(rows/64) > 3*1024**2) return;
    const probes = hints.probes = new Map();
    for (let i=Math.max(0,n-4); i<n; i++) {
      const first = Math.floor((i + ((i * .61803398875 + .5) % 1)) * total / n) * rows;
      if (first + rows <= info.points) probes.set(first,null);
    }
    return (first,bytes) => {
      for (const f of probes.keys()) {
        const p = (f-first)*info.stride, end = p + rows*info.stride;
        if (p >= 0 && end <= bytes.length) probes.set(f,boxes(bytes.subarray(p,end),info.stride).bounds);
      }
    };
  }
  // The settled supplemental pass only. Never change a potentially visible
  // original range, even if all its sparse hints were outside the viewport.
  function sampleWindows(original, screen) {
    const { points, stride } = index.info;
    const { rows, total } = layout;
    const { probes, witnesses, boxes, group } = hints;
    const n = witnesses.length/3;
    if (screen.anchor || n < 64*total) return original;
    // Keep the original order of the main reads, including the first
    // member of the last group. Only isolated trailing probes can move.
    let replace = 0;
    probesOnly: for (let i=original.length-1; i>0 && replace<3; i--) {
      const part = original[i];
      const a = probes.get(part.first);
      if (!a || original[i-1].first + rows === part.first) break;
      for (let j=0; j<a.length; j+=6) {
        if (a[j] !== Infinity && screen.scoreBounds(a[j],a[j+1],a[j+2],a[j+3],a[j+4],a[j+5]) >= 0)
          break probesOnly;
      }
      replace++;
    }
    if (!replace) return original;
    const hits = new Uint32Array(total);
    let seen = 0;
    // Recover the source stratum used by lodWindowHints. The XYZ stream
    // is read only and never enters the displayed records or tree.
    for (let b=0, j=0; b<n; b+=group, j+=6) {
      if (boxes[j] === Infinity || screen.scoreBounds(boxes[j],boxes[j+1],boxes[j+2],
          boxes[j+3],boxes[j+4],boxes[j+5]) < 0) continue;
      const end = Math.min(n,b+group);
      for (let i=b; i<end; i++) {
        screen.place(witnesses[3*i],witnesses[3*i+1],witnesses[3*i+2]);
        if (!screen.visible(screen.pixel)) continue;
        const fraction = ((Math.imul(i+1,2654435761) >>> 0) + .5)/4294967296;
        hits[Math.floor((i+fraction)*points/n/rows)]++;
        seen++;
      }
    }
    const cap = Math.floor((8*1024**2 - limit*(stride+4))/(stride+8));
    const weight = (points-dispersed.count)/n;
    let room = cap + limit - seen*dispersed.count/n - Math.max(rows/4,.015*cap);
    for (const part of original) {
      const b = part.first/rows;
      room -= hits[b]*weight;
      hits[b] = 0;
    }
    if (room <= 0) return original;
    const ranked = [];
    for (let i=0; i<total; i++) if (hits[i] && (i+1)*rows <= points) ranked.push(i);
    ranked.sort((a,b)=>hits[b]-hits[a] || a-b);
    const tail = [];
    for (const b of ranked) {
      room -= hits[b]*weight;
      if (room < 0 || tail.length === replace) break;
      tail.push({ first:b*rows, count:rows, aux:true });
    }
    return tail.length ? original.slice(0,-tail.length).concat(tail) : original;
  }
  function retainWindows(parts) {
    // Reserve the full 3 MiB return budget even if the last view was small.
    // The remaining allowance includes both the raw windows and their boxes.
    let room = Math.min(12 * 1024 ** 2, availableBytes() - 3 * 1024 ** 2);
    const blocks = new Map(), used = new Set();
    for (const part of parts) {
      const { first, bytes } = part;
      const cost = used.has(bytes.buffer) ? 0 : bytes.buffer.byteLength;
      if (cost > room) continue;
      const group = part.boxes ?? boxes(bytes);
      const size = cost + (group?.bounds.byteLength ?? 0);
      if (size > room) continue;
      room -= size;
      used.add(bytes.buffer);
      blocks.set(first, { bytes, boxes: group });
    }
    return blocks;
  }
  function same(a, b) {
    return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  }
  function returnKey(camera, accepted) {
    if (!disk || !camera.refine || typeof File === 'undefined' || !(disk instanceof File)) {
      forget();
      return null;
    }
    const { width, height, size, pixel, enhance, mode, normal, view } = camera;
    const settings = [width, height, size, pixel, normal.magnitude, normal.span, ...normal.center, limit];
    const pose = [view.yaw, view.pitch, view.zoom, view.panX ?? 0, view.panY ?? 0];
    // Keep all retained records inside the original 32 MiB envelope. Limit
    // each entry (including point numbers and validation rows) to 1.5 MiB.
    const room = Math.min(3 * 1024 ** 2, availableBytes());
    if (2 * (limit * (index.info.stride + 4) + layout.slots * index.info.stride) > room ||
        !settings.every(Number.isFinite) || !pose.every(Number.isFinite)) {
      forget();
      return null;
    }
    settings.push(enhance, mode, disk.size, disk.lastModified);
    // An unacknowledged result may have been rejected by the editor or
    // superseded before presentation. It cannot enter the return history.
    if (current && (current.id !== accepted || !same(current.settings, settings))) forget();
    return { settings, pose };
  }

  const indexSizeLimit = 64 * 1024 ** 2 + 32;
  const auxTag = [77, 65, 85, 1]; // MAU, viewer auxiliary format 1
  const canPersist = () => globalThis.crypto?.subtle &&
    new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
  const digest = async bytes => new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));

  // A deterministic 3-window proof accompanies the ordered block digest.
  // Build both from the first pass without extra source reads.
  function indexProof(info, capacity, header) {
    const size = info.points * info.stride;
    const width = Math.min(65536, size);
    const positions = [...new Set([0, Math.floor((size - width) / 2), size - width])];
    const windows = new Uint8Array(width * positions.length);
    const blocks = new Uint8Array(32 * (1 + Math.ceil(info.points / capacity)));
    return {
      async addHeader() { blocks.set(await digest(header)); },
      async add(first, bytes) {
        blocks.set(await digest(bytes), 32 * (1 + first / capacity));
        const offset = first * info.stride;
        for (const [i, pos] of positions.entries()) {
          const lo = Math.max(pos, offset), hi = Math.min(pos + width, offset + bytes.length);
          if (lo < hi) windows.set(bytes.subarray(lo - offset, hi - offset), i * width + lo - pos);
        }
      },
      async sample(readSource) {
        for (const [i, pos] of positions.entries()) {
          windows.set(await readSource(info.dataOffset + pos, width), i * width);
        }
        return digest(windows);
      },
      quick: () => digest(windows),
      full: () => digest(blocks)
    };
  }

  // Only the optional viewer refinement inputs are stored here. Their sizes
  // come from the verified PCD layout and the current refinement policy.
  function indexAuxiliary() {
    const arrays = [source, dispersed?.bytes, hints?.coords, hints?.witnesses].filter(Boolean);
    const size = auxTag.length + arrays.reduce((total, array) => total + array.byteLength, 0);
    const raw = array => new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    return {
      size,
      save() {
        const extra = new Uint8Array(size);
        extra.set(auxTag);
        let pos = auxTag.length;
        for (const array of arrays) { extra.set(raw(array), pos); pos += array.byteLength; }
        return extra;
      },
      load(extra) {
        if (extra.byteLength !== size || !same(extra.subarray(0, auxTag.length), auxTag)) {
          throw new Error('索引的查看器数据长度或版本不受支持。');
        }
        let pos = auxTag.length;
        for (const array of arrays) {
          raw(array).set(extra.subarray(pos, pos + array.byteLength));
          pos += array.byteLength;
        }
        for (const array of [hints?.coords, hints?.witnesses].filter(Boolean)) {
          if (array.some(value => value === Infinity || value === -Infinity)) {
            throw new Error('索引包含非法的视图提示坐标。');
          }
        }
        hints?.finish?.();
      }
    };
  }

  async function saveIndex() {
    if (!index || !durable) throw new Error('请先为 binary PCD 建立索引。');
    const { header, quick, full, modified } = durable;
    const body = checked(index.save(header, quick, full, modified, indexAuxiliary().save())).bytes;
    const footer = await digest(body);
    self.postMessage({ kind: 'indexSaved', blob: new Blob([body, footer]) });
  }

  async function build(file, persisted, fullVerify, userFile) {
    const start = performance.now();
    const prefixOf = f => read(f, 0, Math.min(65536, f.size));
    let prefix = await prefixOf(file);
    let readBytes = prefix.length;
    let sourceBinary = true;
    const packedType = lodPackedType(prefix);
    // Never change the File or the raw header used by the resume checks.
    const meta = packedType ? prefix.slice() : prefix;
    if (packedType) meta[packedType.byte] = 85; // TYPE U
    let session = decoder.lod_session(meta, file.size);
    if (session.info.error?.includes('require DATA binary')) {
      if (persisted) throw new Error('持久索引需要原始 DATA binary PCD。');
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
    const header = prefix.slice(0, dataOffset);
    const supportsIndex = userFile && sourceBinary && canPersist() && typeof file.lastModified === 'number' &&
      typeof session.save === 'function';
    let proof = supportsIndex ? indexProof(session.info, capacity, header) : null;
    let stats, indexReadBytes = 0;
    if (persisted) {
      if (!supportsIndex) throw new Error('当前浏览器或源文件无法核验持久索引。');
      if (persisted.size <= 32 || persisted.size > indexSizeLimit) {
        throw new Error('索引文件长度超出有效范围。');
      }
      const bytes = await read(persisted, 0, persisted.size);
      indexReadBytes = bytes.length;
      const body = bytes.subarray(0, bytes.length - 32);
      if (!same(await digest(body), bytes.subarray(body.length))) {
        throw new Error('索引校验和不符，文件可能损坏或截断。');
      }
      const { info, quick, full, modified, extra } = checked(session.load(header, body));
      const readSource = async (offset, length) => {
        const bytes = await read(file, offset, length);
        readBytes += bytes.length;
        return bytes;
      };
      if (fullVerify) {
        await proof.addHeader();
        let reportAt = 0;
        for (let first = 0; first < points; first += capacity) {
          const count = Math.min(capacity, points - first);
          const bytes = await readSource(dataOffset + first * stride, count * stride);
          await proof.add(first, bytes);
          if (performance.now() >= reportAt) {
            self.postMessage({ kind: 'indexVerify', done: first + count, points, readBytes });
            reportAt = performance.now() + 150;
          }
        }
        if (!same(await proof.full(), full)) throw new Error('源文件完整内容与索引不符。');
      } else {
        if (file.lastModified !== modified) throw new Error('源文件修改时间不符，可改用完整核验。');
        if (!same(await proof.sample(readSource), quick)) throw new Error('源文件抽样内容与索引不符。');
      }
      indexAuxiliary().load(extra);
      durable = { header, quick, full, modified: file.lastModified };
      stats = info;
    } else {
      if (proof) {
        try { await proof.addHeader(); }
        catch { proof = null; }
      }
      // Blob reads can require several event-loop turns on the receiving
      // thread. Keep just the existing one-block lookahead, on a dedicated
      // reader while this worker validates and indexes the preceding block.
      function startReader() {
        if (!disk || points <= 4 * capacity || navigator.hardwareConcurrency < 2 ||
            typeof Worker === 'undefined' || typeof File === 'undefined' || !(disk instanceof File)) return;
        function receive() {
          self.onmessage = async ({ data }) => {
            try {
              const buffer = await data.arrayBuffer();
              self.postMessage(buffer, [buffer]);
            } catch (e) { self.postMessage({ error: String(e?.message || e) }); }
          };
          self.onmessageerror = () => self.postMessage({ error: '索引读取请求失败。' });
          self.postMessage(null);
        }
        let url, worker, pending, ready = false;
        try {
          url = URL.createObjectURL(new Blob(['(' + receive + ')()'], { type: 'text/javascript' }));
          worker = new Worker(url);
        } catch { return; }
        finally { if (url) URL.revokeObjectURL(url); }
        function stop(event) {
          event?.preventDefault();
          ready = false;
          pending?.reject(new Error('索引读取线程出错，请重新打开点云。'));
          pending = null;
          worker.onmessage = null;
          worker.terminate();
        }
        worker.onerror = worker.onmessageerror = stop;
        worker.onmessage = ({ data }) => {
          if (data === null) { ready = true; return; }
          const task = pending;
          pending = null;
          if (data instanceof ArrayBuffer) task.resolve(new Uint8Array(data));
          else task.reject(new Error(data?.error || '索引读取失败。'));
        };
        return {
          read(offset, length) {
            if (!ready) return read(file, offset, length);
            return new Promise((resolve, reject) => {
              pending = { resolve, reject };
              worker.postMessage(file.slice(offset, offset + length));
            });
          },
          stop
        };
      }
      const pipeline = startReader();
      const probes = disk && probeBounds(session.info);
      async function pass(step, kind) {
        let reportAt = 0;
        // Revalidate the cached rows during indexing without rereading the file.
        const fromCache = source && kind === 'index';
        const block = first => {
          const offset = dataOffset + first * stride;
          const length = Math.min(capacity, points - first) * stride;
          return pipeline ? pipeline.read(offset, length) : read(file, offset, length);
        };
        let next = fromCache ? null : block(0);
        for (let first = 0; first < points; first += capacity) {
          const count = Math.min(capacity, points - first);
          const bytes = fromCache ? source.subarray(first * stride, (first + count) * stride) : await next;
          if (bytes.length !== count * stride) throw new Error('细节索引遇到短读，请重新打开点云。');
          if (!fromCache && first + count < points) {
            // Keep one I/O request in flight while checking the current block.
            next = block(first + count);
            next.catch(() => {}); // The next iteration observes its error.
          }
          const hashing = proof && kind === 'bounds' ? proof.add(first, bytes).catch(() => { proof = null; }) : null;
          checkStatus(step(first, bytes));
          if (source && kind === 'bounds') source.set(bytes, first * stride);
          if (hints && kind === 'index') hints.record(first, bytes);
          if (probes && kind === 'index') probes(first, bytes);
          if (dispersed && kind === 'index') dispersed.record(first, bytes);
          if (sourceBinary && !fromCache) readBytes += bytes.length;
          if (first + count === points || performance.now() >= reportAt) {
            self.postMessage({ kind, done: first + count, points, readBytes });
            reportAt = performance.now() + 150;
          }
          if (hashing) await hashing;
        }
      }
      try {
        await pass(session.scan, 'bounds');
        checkStatus(session.begin());
        await pass(session.add, 'index');
      } finally { pipeline?.stop(); }
      stats = checked(session.finish()).info;
      if (proof) {
        try {
          durable = { header, quick: await proof.quick(), full: await proof.full(), modified: file.lastModified };
        } catch { /* The live index is still usable. */ }
      }
    }
    dispersed?.finish(reader);
    index = session;
    // One finished disk-backed tree only. Count storage by the configured
    // record limit, not by assuming that every leaf allocation is compact.
    const reusable = Boolean(dispersed && typeof File !== 'undefined' && disk instanceof File &&
      dataOffset <= prefix.length && stats.samples <= 131072 && dispersed.count <= 1048576 &&
      session.info.recordLimitBytes + dispersed.bytes.byteLength <= 24 * 1024 ** 2);
    const tone = disk && dispersed && reader.xyz && lodSampleOffsets(session.info, true);
    const ready = { kind: 'ready', ...stats, reusable, cacheBytes: source?.byteLength ?? 0,
      canSample: Boolean(tone), canTone: Boolean(tone),
      dispersedBytes: dispersed?.bytes.byteLength ?? 0, diskRefine: Boolean(disk),
      persistable: Boolean(durable), persisted: Boolean(persisted), fullVerify: Boolean(fullVerify),
      indexReadBytes, auxBytes: durable ? indexAuxiliary().size : 0 };
    if (reusable) saved = { ready, header };
    self.postMessage({ ...ready, reused: Boolean(persisted), readBytes, ms: Math.round(performance.now() - start) });
  }

  async function resume(ticket) {
    if (!paused || !saved) throw new Error('索引已失效，请重新打开点云。');
    const start = performance.now();
    const { header, ready } = saved;
    const { stride, dataOffset } = index.info;
    // Reopen the same File snapshot. Check its header and three existing
    // dispersed rows without ever retaining a refinement or a read window.
    async function verify(offset, bytes) {
      if (ticket !== generation) return;
      if (!same(await read(disk, offset, bytes.length), bytes)) {
        throw new Error('原文件记录已变化，请重新打开点云。');
      }
    }
    await verify(0, header);
    for (const i of [0, Math.floor(dispersed.count / 2), dispersed.count - 1]) {
      await verify(dataOffset + dispersed.ids[i] * stride,
        dispersed.bytes.subarray(i * stride, (i + 1) * stride));
    }
    if (ticket !== generation) return;
    paused = false;
    self.postMessage({ ...ready, reused: true, indexReadBytes: 0, readBytes: header.length + 3 * stride,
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
  function footprints(camera, bytes, count, checkpoint) {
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
    return surfaceFor(projected, width, height, size, view.zoom, checkpoint);
  }

  // Promise continuations alone cannot service a queued cancel message.
  function pollCamera() {
    return new Promise(resolve => {
      if (typeof MessageChannel !== 'function') return setTimeout(resolve, 0);
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => { port1.close(); port2.close(); resolve(); };
      port2.postMessage(null);
    });
  }

  // The supplemental pass reads the complete current ranges, including
  // A12 hits. It must never retain scratch or projections in either cache.
  let sampleRevision = 0, cacheFault = false;
  async function sendSamples(id, camera, ids, windows = [], screen, batch, added) {
    const version = ++sampleRevision, epoch = generation;
    const stale = () => paused || epoch !== generation || version !== sampleRevision || id <= cancelled;
    let samples = null, sampleError = false;
    try {
      samples = await lodRealSamples(camera, index.info, windows, dispersed, reader, screen, batch, ids, stale, added);
    } catch { sampleError = true; }
    if (!stale()) self.postMessage({ kind:'samples', id, ratio:camera.sampleRatio, samples, sampleError },
      samples ? [samples.indexes.buffer, samples.pixels.buffer, samples.bytes.buffer,
        ...(samples.pages ? [samples.pages.buffer] : [])] : []);
  }
  self.onmessage = async ({ data }) => {
    if (data.dropSamples) { sampleRevision++; returnRows = null; return; }
    if (data.discard) {
      sampleRevision++;
      // A locked view may not dispatch a replacement camera immediately.
      // Even a read completing in this gap cannot repopulate either cache.
      discardThrough = generation;
      forget();
      return;
    }
    // The UI parks only a settled worker. Reject any delayed query until
    // the same File has passed all four checks on an explicit resume.
    if (paused && !data.file && !data.resume && !data.pause) {
      if (data.rimPort) { data.rimPort.postMessage(null); data.rimPort.close(); }
      return;
    }
    if (data.samplesOnly) {
      if (disk && data.id > cancelled) await sendSamples(data.id, data.samplesOnly, data.indexes);
      return;
    }
    if (data.rimPort) {
      let support = null;
      try {
        if (dispersed) {
          rimScratch ??= new Float64Array(3 * 4096);
          // Texture must come from this exact settled view.
          const channels = data.colors && current && current.id === data.viewId && lodSampleOffsets(index.info, true);
          if (!data.toneOnly || channels) {
            const tint = channels && { r: channels[0], g: channels[1], b: channels[2],
              wide: channels[3], only: data.toneOnly };
            support = lodRimSupport(data.pose, data.box, dispersed, reader, index.info.stride, rimScratch, index, hints, tint);
          }
          if (support?.tree && current?.fringe && current.id === data.viewId &&
              support.samples.length + support.tree.length + current.fringe.length < 3 * 16384) {
            support.fringe = current.fringe;
          }
        }
      }
      catch { /* Optional support is unavailable. */ }
      const transfer = support?.tree ? [support.samples.buffer, support.tree.buffer] :
        support instanceof Float64Array ? [support.buffer] : [];
      if (support?.tones) transfer.push(support.tones.buffer);
      data.rimPort.postMessage(support, transfer);
      data.rimPort.close();
      return;
    }
    try {
      clearTimeout(planTimer);
      if (data.prepare || data.cancel !== undefined) sampleRevision++;
      if (data.cancel !== undefined) {
        // Only a wheel superseding this exact read can keep the already
        // displayed source rows. A late cancel cannot promote its result.
        if (protectedRead !== data.cancel || !current || current.id !== data.displayed) forget();
        protectedRead = null;
        cancelled = Math.max(cancelled, data.cancel);
        abortRanges(cancelled);
        surfaceFor.cancel();
        prepared = null;
      } else if (data.pause) {
        // Invalidate outstanding work before releasing all window, return
        // and prediction data. Only the bounded index may survive a pause.
        generation++;
        abortRanges();
        forget();
        surfaceFor.cancel();
        prepared = rimScratch = null;
        projected.length = 0;
        surfaceFor.release();
        paused = true;
      } else if (data.resume) {
        const ticket = ++generation;
        forget();
        try { await resume(ticket); }
        catch (e) {
          if (ticket !== generation) return;
          saved = null;
          throw new Error('索引复用失败，请重新打开点云。' + e.message);
        }
      } else if (data.file) {
        generation++;
        abortRanges();
        saved = null;
        paused = false;
        forget();
        prepared = null;
        index = disk = source = layout = hints = dispersed = null;
        durable = null;
        cancelled = -1;
        cacheFault = false;
        await build(data.file, data.persisted, data.fullVerify, data.userFile);
      } else if (data.saveIndex) {
        try { await saveIndex(); }
        catch (error) { self.postMessage({ kind: 'indexSaveError', error: error.message }); }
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
            forget();
            // Preparation is optional. Retry via the normal error path.
            prepared = null;
          }
        }, 28);
      } else if (data.camera && index) {
        const start = performance.now();
        const session = index, ticket = ++generation;
        function stale() {
          if (ticket !== generation) return true;
          if (index === session && cancelled < data.id) return false;
          self.postMessage({ kind: 'cancelled', id: data.id });
          return true;
        }
        if (stale()) return;
        const large = disk && data.camera.refine && data.camera.width * data.camera.height >= 3000000;
        abortRanges();
        const readId = large ? data.id : undefined;
        const key = returnKey(data.camera, data.previous);
        // A wide-channel return must not trigger new interval reads.
        const hit = key && previous && same(previous.pose, key.pose) &&
          (!data.camera.sampleRatio || !lodSampleOffsets(index.info)) ? previous : null;
        const prior = key && !hit && current ? resident : null;
        const retained = hit && (resident ?? returnRows);
        previous = resident = returnRows = null;
        protectedRead = null;
        // Byte-channel overlays re-gather the current ranges on a return.
        // Keep the one existing map (no copy) until a replacement commits.
        if (large && prior?.size && data.camera.sampleRatio && lodSampleOffsets(index.info)) {
          resident = prior;
          protectedRead = data.id;
        }
        let task = prepared?.id === data.id ? prepared : null;
        prepared = null;
        let detail = null, extraReadBytes = 0, warning = '', sampleBatch;
        const checks = [];
        if (hit) {
          // A browser File snapshot can become unreadable. Re-open the
          // last record of each original contiguous read, in bounded groups.
          // Any failure falls back to tree rows, without a second read pass.
          for (let i = 0; i < hit.checks.length; i += 4) {
            const group = await Promise.allSettled(hit.checks.slice(i, i + 4).map(async check => {
              extraReadBytes += check.row.length;
              const row = await read(disk, check.offset, check.row.length, readId);
              if (!same(row, check.row)) throw new Error('原文件记录已变化，请重新打开点云。');
            }));
            if (stale()) return;
            const failure = group.find(r => r.status === 'rejected');
            if (failure) {
              warning = '补载失败，已保留索引视图。' + failure.reason.message;
              break;
            }
          }
          if (!warning) detail = hit.detail;
        }
        if (!detail && !task) task = plan(data.camera, data.id);
        const { result, screen } = task ?? {};
        const windows = task?.windows && data.camera.sampleRatio && hints?.probes
          ? sampleWindows(task.windows,screen) : task?.windows;
        if (!detail && !warning && screen) {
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
                const offset = info.dataOffset + run.first * info.stride;
                if (prior && run.parts.every(part =>
                  prior.get(part.first)?.bytes.length === part.count * info.stride)) {
                  // Keep the same File validation per contiguous run as an
                  // exact camera return, with the same strict read length.
                  const last = offset + size - info.stride;
                  extraReadBytes += info.stride;
                  const row = await read(disk, last, info.stride, readId);
                  if (!same(row, prior.get(run.parts.at(-1).first).bytes.subarray(-info.stride))) {
                    throw new Error('原文件记录已变化，请重新打开点云。');
                  }
                  checks.push({ offset: last, row });
                  for (const part of run.parts) Object.assign(part, prior.get(part.first));
                  return;
                }
                extraReadBytes += size;
                const bytes = await read(disk, offset, size, readId);
                if (key) checks.push({ offset: offset + size - info.stride, row: bytes.slice(-info.stride) });
                for (const part of run.parts) {
                  const offset = (part.first - run.first) * info.stride;
                  part.bytes = bytes.subarray(offset, offset + part.count * info.stride);
                }
              }));
            }
            if (large) {
              await pollCamera();
              if (stale()) return;
            }
            let pending = startGroup(0);
            const batch = task.batch ?? lodCandidates(windows, info, result, reader, screen, dispersed);
            for (let i = 0; i < windows.length; i += 4) {
              const group = await pending;
              // Cancellation can race a failed range or validation read.
              // Only deliberate FileReader aborts are safe to ignore.
              if (ticket === generation && group.some(r =>
                r.status === 'rejected' && r.reason?.name !== 'AbortError')) forget();
              if (stale()) return;
              const failure = group.find(r => r.status === 'rejected');
              if (failure) {
                warning = '补载失败，已保留索引视图。' + failure.reason.message;
                break;
              }
              if (i + 4 < windows.length) pending = startGroup(i + 4);
              for (const part of windows.slice(i, i + 4)) {
                const before = batch.offered;
                batch.gather(part);
                part.contributes = batch.offered > before;
              }
            }
            if (!warning) {
              const main = windows.at(-1)?.aux ? windows.filter(part => !part.aux) : windows;
              detail = refineLodView(main, info, result, limit, reader, screen, dispersed, batch);
            }
            if (detail && data.camera.sampleRatio) sampleBatch = batch;
          }
        }
        const ids = detail?.indexes ?? Int32Array.from(result.info.indexes);
        const bytes = detail?.bytes ?? result.bytes;
        const transfer = [];
        if (large && data.camera.enhance) {
          await pollCamera();
          if (stale()) return;
        }
        const checkpoint = large ? async () => {
          await pollCamera();
          return ticket !== generation || data.id <= cancelled;
        } : null;
        const surface = data.camera.enhance ? await footprints(data.camera, bytes, ids.length, checkpoint) : null;
        if (stale()) return;
        protectedRead = null;
        if (warning) {
          saved = null;
          cacheFault = true;
        }
        // A full tree selection skips the disk planner. It still has
        // complete dispersed records from this file. Never reuse a prior
        // camera's ranges or enable cache-only recovery after a read fault.
        const canSampleCache = Boolean(!detail && !screen && !cacheFault &&
          disk && dispersed && data.camera.refine && ids.length === limit &&
          !extraReadBytes && ticket > discardThrough);
        if (ticket > discardThrough && key && detail && !warning && (hit || checks.length)) {
          // Structured cloning gives the UI its own copy of the final rows.
          // Store raw intervals separately from the exact return history.
          if (!hit) resident = retainWindows(windows);
          previous = current;
          current = hit ?? { ...key, detail, checks };
          if (!hit && sampleBatch && !lodSampleOffsets(index.info)) {
            // Track every range with a visible non-tree, non-dispersed
            // candidate, not just the winners. Never pin its backing rows.
            const needed = windows.filter(w => w.contributes);
            current.replay = { ratio:data.camera.sampleRatio, slots:sampleBatch.cells.length,
              offered:sampleBatch.offered, count:needed.length, keys:new WeakSet(needed.map(w => w.bytes)) };
          }
          if (!hit && screen?.fringe?.size && screen.fringe.size <= 4096) {
            const bytes = limit * (index.info.stride + 4) + layout.slots * index.info.stride + 24 * screen.fringe.size;
            if (2 * bytes <= Math.min(3 * 1024 ** 2, availableBytes())) {
              current.fringe = Float64Array.from(Array.from(screen.fringe.values()).flat());
            }
          }
          current.id = data.id;
        } else {
          forget();
          transfer.push(ids.buffer);
          if (bytes.byteLength) transfer.push(bytes.buffer);
        }
        if (surface) transfer.push(surface.factors.buffer, surface.flags.buffer);
        const sampleIds = ticket > discardThrough &&
          (sampleBatch || ((canSampleCache || (hit && detail)) && data.camera.sampleRatio)) &&
          (transfer.includes(ids.buffer) ? ids.slice() : ids);
        self.postMessage({ kind: 'view', id: data.id, camera: data.camera, indexes: ids,
          bytes, surface, added: detail?.added ?? 0, extraReadBytes, warning, canSampleCache,
          prepared: task?.ms !== undefined, ms: Math.round(performance.now() - start + (task?.ms ?? 0)) }, transfer);
        if (!sampleIds) return;
        let parts = hit || canSampleCache ? [] : windows;
        const replay = hit?.replay;
        if (retained && replay?.count && replay.ratio === data.camera.sampleRatio &&
            (!task?.batch || task.batch.cells.length === replay.slots)) {
          // The validation above must pass first. Require the exact byte
          // objects retained across both views. A missing range could hide
          // a nearer point, so never mix an incomplete set with the cache.
          for (const [first,{bytes}] of retained) if (replay.keys.has(bytes))
            parts.push({ first, count:bytes.length/index.info.stride, bytes });
          if (parts.length !== replay.count) parts = [];
          else {
            returnRows = retained;
            sampleBatch = task?.batch ? { cells:task.batch.cells,
              candidates:task.batch.candidates, offered:replay.offered } : { replay };
          }
        }
        await sendSamples(data.id, data.camera, sampleIds, parts, screen, sampleBatch, detail?.added);
      }
    } catch (e) { forget(); self.postMessage({ kind: 'error', error: e.message }); }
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

function createLodViewer(onStop) {
  const control = byId('lod-enable');
  const refine = byId('lod-refine');
  const label = byId('lod-label');
  const status = byId('lod-status');
  const loadIndex = byId('lod-load-index');
  const saveIndex = byId('lod-save-index');
  const indexStatus = byId('lod-index-status');
  const indexDialog = byId('lod-index-dialog');
  const indexFile = byId('lod-index-file');
  let state = null, timer = 0, revision = 0, cachePreferred = true;

  function describeIndex(text) {
    indexStatus.textContent = text;
    indexStatus.hidden = !text;
  }

  function describe(text) {
    if (status.textContent !== text) status.textContent = text;
  }

  // Only a draw of this session can announce restored detail. A pending
  // read, including one for the same pose with changed options, takes priority.
  function drawn(layers) {
    if (!state?.ready || state.scene !== scene || !scene.lod) return;
    if (gesture?.moved && !gesture.box) {
      state.moving = true;
      return describe('移动预览 · 停稳后更新');
    }
    if (selected.size || gesture?.box) return describe('已保留当前视图 · 暂停更新细节');
    if (timer || state.waiting || scene.lod.preview || !state.key) {
      if (editor.inputBusy()) return describe('正在编辑 · 暂停更新细节');
      return describe(state.reading ? '正在从原文件补载当前视野的点…' : '预览中 · 正在更新视图点…');
    }
    if (scene.lod.warning) return describe(scene.lod.warning);
    if (!scene.points.length) return describe('当前视图没有可显示的点');
    if (state.accepted === scene.lod.viewId) state.displayed = state.accepted;
    const points = scene.lod.added ? '高清原始点已显示' : '原始点已显示';
    const zoomHint = refine.checked && view.zoom < 2 ? '放大到 2 倍后补载' : '';
    const detail = layers || zoomHint;
    describe(detail ? points + ' · ' + detail : points);
  }

  const release = byId('lod-release');
  let idle = null;
  function detach() {
    clearTimeout(idle.timeout);
    const worker = idle.worker;
    idle = null;
    release.hidden = true;
    describe('');
    return worker;
  }
  function discard() {
    if (idle) detach().terminate();
  }
  release.onclick = discard;
  window.addEventListener('pagehide', () => { if (state) stop(); else discard(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) discard(); });

  const holdMs = 15000;
  function retain() {
    const { worker, source, base } = state;
    const entry = { worker, source, scene, data: base.data, until: Date.now() + holdMs };
    idle = entry;
    const expire = () => { if (idle === entry) discard(); };
    entry.timeout = setTimeout(expire, holdMs);
    worker.onerror = worker.onmessageerror = expire;
    // A completed overlay can cross the pause message in transit.
    worker.onmessage = ({data}) => { if (data.kind !== 'samples') expire(); };
    worker.postMessage({ pause: true });
    release.hidden = false;
  }
  function take(source) {
    if (idle && idle.source === source && idle.scene === scene && idle.data === scene.data &&
        Date.now() < idle.until && !document.hidden) return detach();
    discard();
    return null;
  }

  // File changes, editor history, errors and explicit stop always terminate.
  // Only a user toggle of a settled view may retain the completed index.
  function stop(restore = true, pause = false) {
    discard();
    const keep = pause && state?.ready?.reusable && !state.saving && state.source === viewerSource() &&
      !document.hidden && !state.predicting && !state.pending && !locked() && currentView();
    clearTimeout(timer);
    timer = 0;
    revision++;
    dropSamples();
    if (keep) retain();
    else state?.worker.terminate();
    clearLodMesh();
    const old = state;
    state = null;
    if (indexDialog.open) indexDialog.close();
    saveIndex.hidden = true;
    loadIndex.disabled = false;
    if (old?.importing && !old.ready) describeIndex('索引导入已取消。');
    else if (old?.saving) describeIndex('索引保存已取消。');
    control.checked = false;
    sampleControl.checked = false;
    byId('lod-refine-label').hidden = true;
    byId('lod-coverage-label').hidden = true;
    surfaceLight.disabled = false;
    surfels.disabled = false;
    describe(keep ? '已回到预览 · 索引最多保留 15 秒' : '');
    status.removeAttribute('title');
    onStop?.();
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
    discard();
    // The pre-existing record/byte caps give 15 MiB for XYZ + 3xU8,
    // up to 16 MiB for larger records. The sample pass adds no reads.
    if (scene.info.stride >= 15) byId('lod-samples-label').title =
      '每条已读实测记录最多一个物理像素。只可查阅。回访时恢复正常补载，每次最多 ' +
      (scene.info.stride === 15 ? 15 : 16) + ' MiB。';
    label.hidden = scene.info.compared !== undefined || !scene.normal || !scene.points.length;
    loadIndex.hidden = label.hidden || !(viewerSource() instanceof File);
    describeIndex('');
    refine.checked = cachePreferred;
  }

  function fail(message) {
    const importing = state?.importing;
    stop();
    status.textContent = '细节索引未应用 · ' + message;
    if (importing) describeIndex('索引导入失败 · ' + message + ' 可勾选「随视图加载空间细节」重建。');
  }

  function camera() {
    const size = Number(pointSize.value);
    return { width: canvas.clientWidth, height: canvas.clientHeight, normal: scene.normal,
      refine: Boolean((state?.ready?.cacheBytes || state?.ready?.diskRefine) && refine.checked && view.zoom >= 2),
      view: { ...view }, pixel: Math.min(4, Math.max(2, size)), size,
      mode: renderMode.value, enhance: lodCoverage.checked && renderMode.value === 'depth' };
  }
  const key = c => [c.width, c.height, c.view.yaw, c.view.pitch, c.view.zoom,
    c.view.panX ?? 0, c.view.panY ?? 0, c.pixel, c.refine].join('/');
  const locked = () => Boolean(gesture || selected.size || editor.inputBusy());
  function sampleRatio(c) {
    if (!sampleControl.checked || !c.refine || !c.enhance || !state.ready.canSample || fields.value !== 'rgb') return 0;
    const ratio = canvasPixelRatio(c.width, c.height);
    const w = Math.round(c.width * ratio), h = Math.round(c.height * ratio);
    return w*h >= 3000000 && Math.max(w,h) <= 16384 ? ratio : 0;
  }

  function forecast(snapshot) {
    if (!gesture?.moved || gesture.box || gesture.pan || selected.size || editor.inputBusy() ||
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
    const predicted = { ...snapshot, view: { ...snapshot.view, yaw: yaw + lead(yaw - previous.yaw),
      pitch: Math.max(-1.53, Math.min(1.53, pitch + lead(pitch - previous.pitch))), zoom: snapshot.view.zoom } };
    state.predicting = gesture;
    state.nextPrediction = now + 240;
    state.worker.postMessage({ forecast: predicted });
  }

  function consider(requestNow = false, wheel = false) {
    if (!state?.ready || state.scene !== scene) return;
    const snapshot = camera(), token = key(snapshot), busy = locked();
    if (!gesture && state.moving) {
      state.moving = false;
      // A drag back to the original pose has no new worker reply to redraw it.
      if (requestNow && token === state.key && !state.waiting) schedule();
    }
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
        state.worker.postMessage({ cancel: revision, displayed: wheel && !busy ? state.displayed : undefined });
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
    if (scene.lod) {
      // Only the current pose owns an overlay. Release it before the next read.
      dropSamples();
      status.removeAttribute('title');
      describe('预览中 · 正在更新视图点…');
    }
    function dispatch() {
      current.waiting = true;
      current.reading = current.ready.diskRefine && snapshot.refine;
      if (current.reading) status.textContent = '正在从原文件补载当前视野的点…';
      if (sampleControl.checked) snapshot.sampleRatio = sampleRatio(snapshot);
      current.worker.postMessage({ id, camera: snapshot, previous: current.accepted });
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
          !camera().refine || at.zoom !== view.zoom || (at.panX ?? 0) !== (view.panX ?? 0) ||
          (at.panY ?? 0) !== (view.panY ?? 0) ||
          Math.hypot(at.yaw - view.yaw, at.pitch - view.pitch) * view.zoom > .5) return;
      // Raw records will be projected with the live camera, never the guess.
      state.key = null;
    } else if (message.id !== revision || key(message.camera) !== key(camera()) || locked()) {
      if (!interim) state.key = null;
      return;
    }
    const { indexes, bytes } = message;
    const resized = scene.lod && (scene.lod.width !== message.camera.width ||
      scene.lod.height !== message.camera.height);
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
      warning: message.warning, added: message.added ?? 0, extraReadBytes: message.extraReadBytes ?? 0,
      canSampleCache: !interim && message.canSampleCache,
      viewBytes: bytes.length + indexes.byteLength };
    if (!interim && message.camera.sampleRatio && (message.added || message.canSampleCache))
      scene.lod.sampleRatio = message.camera.sampleRatio;
    Object.assign(scene, { info, data, points, summary, canvasOrder: null });
    if (!interim) state.accepted = message.id;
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
    // Keep the full read statistics available without pushing the phase off screen.
    status.title = interim ? '' : message.warning || (number.format(state.ready.samples) + ' 个索引样本 · ' +
      number.format(points.length) + ' 个视图点' +
      (message.added ? '（含补载 ' + number.format(message.added) + ' 个）' : '') +
      (message.extraReadBytes ? ' · 补读 ' + byteAmount(message.extraReadBytes) : '') +
      (message.added && state.ready.dispersedBytes ? ' · 分散记录 ' + byteAmount(state.ready.dispersedBytes) : '') +
      (refine.checked && message.camera.view.zoom < 2 ? ' · 放大到 2 倍后补载' : '') +
      ' · ' + message.ms + ' ms');
    editor.refresh();
    recolor();
    // A large resize can keep the previous frame in the compositor for
    // several ticks. Once the worker's projection and RGB are both ready,
    // start the same jobs draw() will reuse. Never wait for either result.
    if (resized && !interim && message.surface && points.length && currentView() &&
        document.documentElement.classList.contains('canvas-expanded') &&
        depthRenderer && renderMode.value === 'depth' && lodCoverage.checked &&
        meshControl.checked && settledLodPose(scene.lod)) {
      meshForView(true, scene.lod.width, scene.lod.height);
      inferredSurface();
    }
  }

  function start(persisted = null, fullVerify = false) {
    if (state) return;
    if (label.hidden || editor.inputBusy() || !scene) { control.checked = false; return; }
    const source = viewerSource();
    if (!source) { control.checked = false; return; }
    if (renderMode.value === 'spark') {
      renderMode.value = depthRenderer ? 'depth' : 'raw';
      updateRendererControls();
    }
    selected.clear();
    showSelection();
    if (persisted) discard();
    const reuse = persisted ? null : take(source);
    const script = reuse ? null : `const exports = {};
      ${byId('decoder').textContent}
      ${cameraProjection}
      ${lodScore}
      ${lodWindowLayout}
      ${lodPackedType}
      ${lodSampleOffsets}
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
      ${lodRimSupport}
      ${lodRealSamples}
      (${runLodWorker})(exports, ${JSON.stringify(getters)});`;
    const url = reuse ? null : URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
    try {
      const worker = reuse || new Worker(url);
      const { info, data, points, summary } = scene;
      const current = { worker, source, scene, base: { info, data, points, summary },
        ready: null, key: null, importing: Boolean(persisted) };
      state = current;
      loadIndex.disabled = true;
      saveIndex.hidden = true;
      describeIndex(persisted ? '正在导入索引并核对源文件…' : '');
      status.textContent = persisted || reuse ? '正在核对原文件…' : '扫描文件范围…';
      worker.onmessage = ({ data }) => {
        if (state !== current || scene !== current.scene) return;
        if (data.kind === 'samples') {
          const owner = scene.lod;
          if (owner && !owner.preview && owner.viewId === data.id && current.accepted === data.id &&
              owner.sampleRatio === data.ratio) {
            if (currentView()) {
              owner.realSamples = data.samples;
              if (data.sampleError) owner.sampleError = '附加点整理失败，已保留主点。';
            }
            else delete owner.sampleRatio;
            schedule();
          }
          return;
        }
        if (data.kind === 'error') { fail(data.error); return; }
        if (data.kind === 'indexSaved' || data.kind === 'indexSaveError') {
          current.saving = saveIndex.disabled = false;
          if (data.kind === 'indexSaveError') { describeIndex('保存索引失败 · ' + data.error); return; }
          const link = document.createElement('a');
          link.href = URL.createObjectURL(data.blob);
          link.download = source.name + '.mpcidx';
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 10000);
          describeIndex('已生成索引下载 · ' + byteAmount(data.blob.size));
          return;
        }
        if (data.kind === 'ready') {
          current.ready = data;
          loadIndex.disabled = false;
          saveIndex.hidden = !data.persistable || !(source instanceof File);
          saveIndex.disabled = false;
          if (current.importing) describeIndex('已导入索引 · ' + (data.fullVerify ? '完整核验' : '快速核验'));
          if (!data.cacheBytes) refine.checked = false;
          status.textContent = data.reused ? '已复用索引，正在选取视图细节…' : '已建立索引，正在选取视图细节…';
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
          if (data.warning) current.ready.reusable = false;
          present(data);
          consider();
        }
        else {
          const phase = data.kind === 'indexVerify' ? '核验源文件' :
            data.kind === 'bounds' ? '扫描文件范围' : '建立空间索引';
          status.textContent = phase + ' · ' + Math.floor(data.done / data.points * 100) +
            '% · 已读 ' + byteAmount(data.readBytes);
        }
      };
      worker.onerror = worker.onmessageerror = () => { if (state === current) fail('后台任务失败。'); };
      if (reuse) return worker.postMessage({ resume: true });
      const file = source instanceof File ? source : new File([embedded(source)], 'sample.pcd');
      worker.postMessage({ file, persisted, fullVerify, userFile: source instanceof File });
    } catch (e) {
      fail(e.message);
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  }
  const pause = () => stop(true, true);
  control.onchange = () => control.checked ? start() : pause();
  loadIndex.onclick = () => {
    if (editor.inputBusy()) return;
    indexFile.value = '';
    byId('lod-index-full').checked = false;
    indexDialog.showModal();
  };
  byId('lod-index-cancel').onclick = () => indexDialog.close();
  byId('lod-index-form').onsubmit = event => {
    event.preventDefault();
    const persisted = indexFile.files[0];
    if (!persisted || editor.inputBusy()) return;
    const fullVerify = byId('lod-index-full').checked;
    indexDialog.close();
    stop();
    control.checked = true;
    start(persisted, fullVerify);
  };
  saveIndex.onclick = () => {
    if (!state?.ready?.persistable || state.saving) return;
    state.saving = saveIndex.disabled = true;
    describeIndex('正在生成索引文件…');
    state.worker.postMessage({ saveIndex: true });
  };
  refine.onchange = () => {
    // A selection can keep the current view locked past this toggle.
    if (!refine.checked && state?.ready?.diskRefine) {
      dropSamples();
      state.worker.postMessage({ discard: true });
    }
    if (state?.ready?.cacheBytes) cachePreferred = refine.checked;
    if (view.zoom < 2 && scene?.lod) schedule();
    consider(true);
  };
  function currentView() {
    return state?.scene === scene && scene?.lod && !scene.lod.preview && !timer &&
      !state.waiting && state.key === key(camera());
  }

  // The preset never opts in to a disk read. Remember a live opt-in only
  // after the index has determined what this particular file supports.
  function saveRefinement() {
    const preferred = cachePreferred;
    const original = refine.checked, ready = Boolean(state?.ready);
    return () => {
      cachePreferred = preferred;
      if (!state?.ready) { refine.checked = original; return; }
      const restore = ready ? original : Boolean(state.ready.cacheBytes && preferred);
      if (refine.checked !== restore) {
        refine.checked = restore;
        consider(true);
      }
    };
  }
  function requestRim(owner, box, rimPort, toneOnly) {
    if (currentView() && scene.lod === owner && state.ready.dispersedBytes && !locked()) {
      const colors = fields.value === 'rgb' && state.ready.canTone;
      if (toneOnly && !colors) { rimPort.postMessage(null); rimPort.close(); return; }
      state.worker.postMessage({ rimPort, box, pose: camera(), viewId: owner.viewId, colors, toneOnly }, [rimPort]);
      return;
    }
    rimPort.postMessage(null);
    rimPort.close();
  }
  function dropSamples() {
    const owner = state?.scene?.lod;
    if (!owner?.sampleRatio) return;
    if (!Object.hasOwn(owner, 'realSamples')) state.worker.postMessage({ dropSamples:true });
    delete owner.realSamples;
    delete owner.sampleRatio;
    delete owner.sampleError;
    depthRenderer?.releaseSamples();
  }
  // A new physical raster with the same CSS projection does not change
  // the main view key. Only inspect already resident rows on that path.
  function requestSamples(width, height, ratio) {
    const owner = scene?.lod;
    if (owner?.sampleRatio && (owner.width !== width || owner.height !== height ||
        owner.sampleRatio !== ratio)) dropSamples();
    if (!sampleControl.checked || !currentView() || locked() || owner.sampleRatio ||
        (!owner.added && !owner.canSampleCache)) return;
    const pose = camera(), scale = sampleRatio(pose);
    if (!scale) return;
    owner.sampleRatio = pose.sampleRatio = scale;
    state.worker.postMessage({ id: owner.viewId, samplesOnly: pose, indexes: scene.info.indexes });
  }
  return { stop, pause, opened, consider, drawn, currentView, saveRefinement, requestRim, requestSamples };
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
function sizeLodPoints(points, width, height, nominal, zoom, enhance, sliced = false) {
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
  if (sliced) return measure;
  measure(0, points.length);
  function measure(first, end) {
    for (let index = first; index < end; index++) {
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
}
