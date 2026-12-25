'use strict';

function cameraProjection(width, height, view) {
  const cy = Math.cos(view.yaw), sy = Math.sin(view.yaw);
  const cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
  const scale = Math.min(width * .36, height * .60) * view.zoom;
  // Pan is a shift of the optical center in focal-length units. Keep the
  // same mapping in this self-contained function for LOD and full-file edits.
  const ox = width / 2 + (view.panX ?? 0) * scale;
  const oy = height * .48 + (view.panY ?? 0) * scale;
  return (x, y, z, out) => {
    const cross = x * sy + y * cy;
    out.depth = cross * cp + z * sp;
    const factor = scale / (1 - out.depth * .22);
    out.sx = ox + (x * cy - y * sy) * factor;
    out.sy = oy + (cross * sp - z * cp) * factor;
    return out;
  };
}

function inEditBox(pixel, box) {
  return pixel.depth < 1 / .22 && pixel.sx >= box.left && pixel.sx <= box.right &&
    pixel.sy >= box.top && pixel.sy <= box.bottom;
}

// Track a few original runs per block. Dense alternation instead produces
// one packed Blob for that block. No array of per-point slices is retained.
function selectedBlock(file, offset, stride, bytes, matches, retained, keep) {
  if (!retained) return [];
  if (retained === matches.length) return [file.slice(offset, offset + bytes.length)];
  const runs = [];
  let start = -1;
  for (let i = 0; i <= matches.length; i++) {
    if (i < matches.length && (matches[i] === 1) === keep) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      runs.push([start * stride, i * stride]);
      start = -1;
      if (runs.length > 8) break;
    }
  }
  if (runs.length <= 8) return runs.map(([a, b]) => file.slice(offset + a, offset + b));
  const packed = new Uint8Array(retained * stride);
  let write = 0;
  for (let i = 0; i < matches.length; i++) {
    if ((matches[i] === 1) === keep) {
      const start = i * stride;
      if (stride <= 64) {
        for (let j = 0; j < stride; j++) packed[write++] = bytes[start + j];
      } else {
        packed.set(bytes.subarray(start, start + stride), write);
        write += stride;
      }
    }
  }
  return [packed];
}

// For large fragmented output, convert each packed block to a disk-backed
// IndexedDB Blob before proceeding. The returned Blob snapshots survive removal
// of the temporary database as long as a result or download references them.
function editChunkStore(name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('chunks');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function storeEditChunk(db, key, bytes) {
  return new Promise((resolve, reject) => {
    const write = db.transaction('chunks', 'readwrite');
    write.objectStore('chunks').put(new Blob([bytes]), key);
    write.onabort = () => reject(write.error);
    write.oncomplete = () => {
      const read = db.transaction('chunks', 'readonly').objectStore('chunks').get(key);
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
    };
  });
}

async function fullFileEdit({ file, query, output, name, storage }, decoder, progress) {
  const MiB = 1024 ** 2;
  const read = async blob => new Uint8Array(await blob.arrayBuffer());
  const checked = result => {
    if (result.info.error) throw new Error(result.info.error);
    return result;
  };
  let prefix = await read(file.slice(0, 65536));
  if (query.kind !== 'box' && query.kind !== 'range') {
    // Reject before decoding or reading an over-budget payload.
    const plan = checked(decoder.edit_size(prefix)).info;
    const limit = query.kind === 'voxel' ? 1000000 : 200000;
    if (plan.points > limit) throw new Error('本方法最多处理 ' + limit + ' 个输入点。');
    if (file.size > 128 * MiB) throw new Error('输入文件超过整文件处理上限 128 MiB。');
    const result = checked(decoder.edit_spatial_filter(
      await read(file), query.kind, query.size, query.neighbors));
    return { matched: result.info.points, file: new File([result.bytes], name) };
  }
  let plan = decoder.edit_header(prefix, file.size, -1);
  if (plan.info.error && plan.info.error.includes('require DATA binary')) {
    checked(decoder.edit_size(prefix));
    if (file.size > 128 * MiB) throw new Error('输入文件超过整文件处理上限 128 MiB。');
    file = new File([checked(decoder.edit_binary(await read(file))).bytes], name);
    prefix = await read(file.slice(0, 65536));
    plan = decoder.edit_header(prefix, file.size, -1);
  }
  const { fields, points, dataOffset, stride } = checked(plan).info;
  const perBlock = Math.floor(4 * MiB / stride);
  const blocks = Math.ceil(points / perBlock);
  if (blocks > 16384) throw new Error('此文件超过全量编辑上限 16,384 个数据块。');
  const types = { F32: 'getFloat32', F64: 'getFloat64', I8: 'getInt8', I16: 'getInt16',
    I32: 'getInt32', U8: 'getUint8', U16: 'getUint16', U32: 'getUint32' };
  const axes = ['x', 'y', 'z'].map(name => fields.find(field => field.name === name));
  const box = query.kind === 'box' ? query : null;
  const project = box && cameraProjection(box.width, box.height, box.view);
  const pixel = {};
  const keep = output?.keep;
  const parts = output ? [checked(decoder.edit_header(prefix, file.size, output.points)).bytes] : [];
  let matched = 0, skipped = 0, lastUpdate = 0;
  let db;
  try {
    for (let first = 0; first < points; first += perBlock) {
      const n = Math.min(perBlock, points - first);
      const offset = dataOffset + first * stride;
      const bytes = await read(file.slice(offset, offset + n * stride));
      if (bytes.length !== n * stride) throw new Error('第 ' + (first + 1) + ' 点所在数据块短读。');
      const validation = checked(decoder.edit_scan_block(prefix, file.size, first, bytes,
        box ? '' : query.field, query.component ?? 0, query.lower ?? 0, query.upper ?? 0));
      const matches = box ? new Uint8Array(n) : validation.bytes;
      let hits = 0;
      if (box) {
        const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const [fx, fy, fz] = axes;
        const [cx, cy, cz] = box.normal.center;
        const { magnitude, span } = box.normal;
        for (let i = 0, base = 0; i < n; i++, base += stride) {
          const x = data[types[fx.type]](base + fx.offset, true);
          const y = data[types[fy.type]](base + fy.offset, true);
          const z = data[types[fz.type]](base + fz.offset, true);
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
            skipped++;
            continue;
          }
          project((x / magnitude - cx) / span * 2, (y / magnitude - cy) / span * 2,
            (z / magnitude - cz) / span * 2, pixel);
          if (inEditBox(pixel, box)) { matches[i] = 1; hits++; }
        }
      } else {
        for (const match of matches) hits += match;
      }
      matched += hits;
      if (output) {
        for (const part of selectedBlock(file, offset, stride, bytes, matches, keep ? hits : n - hits, keep)) {
          if (part instanceof Uint8Array && output.points * stride > 64 * MiB) {
            db ??= await editChunkStore(storage);
            parts.push(await storeEditChunk(db, first, part));
          } else {
            parts.push(part instanceof Uint8Array ? new Blob([part]) : part);
          }
        }
      }
      const now = performance.now();
      if (first + n === points || now - lastUpdate >= 125) {
        progress(first + n, points);
        lastUpdate = now;
      }
    }
    if (output && matched !== output.matched) throw new Error('复查命中数已变化，请重新扫描。');
    return { matched, skipped,
      file: output ? new File(parts, name, { type: 'application/octet-stream' }) : null };
  } finally {
    db?.close();
  }
}
