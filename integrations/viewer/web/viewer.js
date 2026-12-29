'use strict';

const byId = id => document.getElementById(id);
const canvas = byId('canvas');
const context = canvas.getContext('2d');
const fields = byId('field');
const pointSize = byId('size');
const renderMode = byId('render-mode');
const edl = byId('edl');
const sparkEdl = byId('spark-edl');
const sparkEdlEnabled = byId('spark-edl-enabled');
const surfaceLight = byId('surface-light');
const surfels = byId('surfels');
const lodCoverage = byId('lod-coverage');
const lodReconstruct = byId('lod-reconstruct');
const meshControl = byId('lod-mesh');
const meshStatus = byId('lod-mesh-status');
let meshJob = null;
const inferControl = byId('lod-infer');
const inferMark = byId('lod-infer-mark');
const inferSupport = byId('lod-support');
const supportLegend = byId('lod-support-legend');
const inferStatus = byId('lod-infer-status');
const inferHold = byId('lod-infer-hold');
const rimRetry = byId('lod-rim-retry');
const lodEnabled = byId('lod-enable');
const surfaceToggle = byId('surface-preview');
const surfaceAdjust = byId('surface-adjust');
const surfaceOptions = byId('surface-options');
const surfaceNote = byId('surface-note');
const pointsHold = byId('surface-points');
const layerChoices = byId('bookmark-layers');
let pinnedLayer = null;
let surfaceSession = null;
let heldControl = null;
let heldBy = null;
let inferJob = null;
// One idle worker per routine, scoped to the current LOD session.
const idleLodGeometry = new Map();
const colorSide = byId('color-side');
const markChanges = byId('mark-changes');
const opensWithDiff = document.body.dataset.entry === 'road-diff';
const opensWithSample = document.body.dataset.entry === 'sample';
const sparkEdition = typeof MoonPCDSpark !== 'undefined';
const rangeControls = byId('range-controls');
const highDetail = byId('range-dense');
const nearPoint = byId('report-near');
const nearCount = 8192;
let regularSize = pointSize.value;
let detailSize = '3.8';
const pointNumber = byId('point-number');
const MiB = 1024 * 1024;
const headerBytes = 64 * 1024;
byId('display-controls').open = !opensWithDiff;
const number = new Intl.NumberFormat('zh-CN');
const getters = {
  I8: 'getInt8', U8: 'getUint8', I16: 'getInt16', U16: 'getUint16',
  I32: 'getInt32', U32: 'getUint32', F32: 'getFloat32', F64: 'getFloat64',
};
const velocity = /^(velocity|vel|doppler|radial_velocity|speed|v_r|vr)(\b|\[)/i;
const sequential = ['#344b65', '#579baf', '#a9cba6', '#fae6a3'];
const diverging = ['#49acd8', '#8caaaf', '#f1ae62'];
const changeColor = '#ff7da79e';
const initialView = { yaw: .48, pitch: .73, zoom: 1 };
let view = { ...initialView };
let scene = null;
let selected = new Set();
let gesture = null;
let frame = 0;
let lodGeometry = null;
const lodPreviews = new WeakMap();
let activeWorker = null;
let idleDecoder = null;
let decoderTimer;
let request = 0;
let depthRenderer;
let sparkRenderer;
let sparkUnavailable = false;
const sparkStatus = byId('spark-status');
const sparkOption = new Option('原色高斯 · Spark', 'spark');
if (sparkEdition) {
  sparkOption.disabled = true;
  renderMode.add(sparkOption);
  byId('preview-limit').textContent = '整文件单独预览最多 60 万点，整文件比较最多 3 万点。分块预览和局部比较支持快速 3 万点、高清 24 万点。';
}

function updateRendererControls() {
  byId('nav-hint').hidden = renderMode.value === 'spark';
  byId('edl-control').hidden = renderMode.value !== 'depth';
  const hideLod = !scene?.lod || renderMode.value !== 'depth';
  byId('lod-coverage-label').hidden = hideLod;
  byId('lod-reconstruct-label').hidden = hideLod;
  byId('lod-mesh-label').hidden = hideLod;
  meshControl.disabled = !lodCoverage.checked;
  if (hideLod || !meshControl.checked || meshControl.disabled) clearLodMesh();
  inferControl.disabled = !meshControl.checked || meshControl.disabled;
  byId('lod-infer-label').hidden = hideLod;
  byId('lod-infer-mark-label').hidden = hideLod || inferControl.disabled || !inferControl.checked;
  byId('lod-support-label').hidden = byId('lod-infer-mark-label').hidden;
  inferMark.disabled = inferSupport.checked && !byId('lod-support-label').hidden;
  if (!inferMark.disabled) supportLegend.hidden = true;
  if (!inferControl.checked) clearInference();
  lodReconstruct.disabled = !lodCoverage.checked;
  byId('spark-edl-control').hidden = renderMode.value !== 'spark';
  if (!sparkUnavailable) sparkStatus.hidden = renderMode.value !== 'spark';
  schedule();
}

function sparkFallback(error) {
  sparkUnavailable = true;
  sparkOption.disabled = true;
  sparkRenderer?.dispose();
  sparkRenderer = null;
  if (renderMode.value === 'spark') renderMode.value = depthRenderer ? 'depth' : 'raw';
  sparkStatus.textContent = `Spark 不可用，已切换渲染模式。${error?.message ?? ''}`;
  sparkStatus.hidden = false;
  updateRendererControls();
}

function canvasFallback() {
  endTouch(true);
  depthRenderer = null;
  if (surfaceSession) leaveSurfacePreview(false, true);
  sparkOption.disabled = true;
  renderMode.value = 'raw';
  renderMode.querySelector('option[value=depth]').disabled = true;
  const status = byId('render-status');
  status.textContent = 'WebGL2 不可用，已使用 Canvas 原始方点。';
  status.hidden = false;
  updateRendererControls();
}

// Unlike Blob.arrayBuffer(), a FileReader can cancel slow reads when a new
// file is opened. This also releases the old request's packed buffer.
const pendingReads = new Set();
function readBlock(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      pendingReads.delete(reader);
      if (reader.result) resolve(reader.result);
      else reject(reader.error ?? new Error('读取已取消。'));
    };
    reader.readAsArrayBuffer(blob);
    pendingReads.add(reader);
  });
}

// The worker plans record-aligned reads and validates the returned records.
async function readRanges(file, plan, worker) {
  const { dataOffset, stride, count, ranges } = plan;
  const packed = new Uint8Array(count * stride);
  let next = 0, offset = 0;
  // Reserve output space in range order. A slow read now occupies just
  // one slot instead of delaying all the other ranges in its batch.
  async function consume() {
    while (activeWorker === worker && next < ranges.length) {
      const [first, length] = ranges[next++];
      const start = dataOffset + first * stride, size = length * stride;
      const target = offset;
      offset += size;
      const buffer = await readBlock(file.slice(start, start + size));
      if (buffer.byteLength !== size) throw new Error('读取的记录不完整，请重新打开文件。');
      packed.set(new Uint8Array(buffer), target);
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, ranges.length) }, consume));
  return activeWorker === worker ? packed : null;
}

function createDecoder() {
  const workerSource = `const exports = {};
    ${byId('decoder').textContent}
    let header;
    self.onmessage = ({ data }) => {
      if (data.prefixes) {
        const [a, b] = data.prefixes.map((bytes, i) => [new Uint8Array(bytes), data.sizes[i]]);
        header = { pair: [...a, ...b, data.focus, data.dense] };
        const plans = [a, b].map(args => exports.range_plan(...args, data.focus, data.dense).info);
        self.postMessage({ plans });
        return;
      }
      if (data.prefix) {
        const args = [new Uint8Array(data.prefix), data.size, data.focus];
        const { info } = exports.range_plan(...args, data.dense);
        if (!info.full) header = { args, dense: data.dense };
        self.postMessage({ plan: info });
        return;
      }
      const inputs = data.map(buffer => new Uint8Array(buffer));
      const result = header?.pair ? exports.range_diff_preview(...header.pair, ...inputs)
        : header ? exports.range_preview(...header.args, inputs[0], header.dense)
        : inputs.length === 2 ? exports.diff_preview(...inputs) : exports.${sparkEdition ? 'preview_dense' : 'preview'}(inputs[0]);
      header = undefined;
      const transfers = new Set([result.bytes, result.before, result.flags].filter(view => view?.byteLength).map(view => view.buffer));
      if (result.info.indexes instanceof Int32Array) transfers.add(result.info.indexes.buffer);
      self.postMessage(result, [...transfers]);
    };`;
  const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  try {
    return new Worker(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Reuse the compiled decoder for the next file or point jump. Release
// handlers outside decode() so an idle worker cannot pin files or edits.
function parkDecoder(worker) {
  worker.onmessage = worker.onerror = null;
  idleDecoder = worker;
  decoderTimer = setTimeout(() => {
    worker.terminate();
    idleDecoder = null;
  }, 30_000);
}

function decode(inputs, range, sources, transaction, companion) {
  // A decoder-only, same-length TYPE view. The File, its header fingerprint,
  // and every payload byte remain untouched. Never use this for diff or edit.
  const packed = !transaction && !range?.review && sources.length === 1 &&
    sources[0] instanceof File && lodPackedType(inputs[0]);
  if (packed) inputs[0][packed.byte] = 85; // F -> U in private decoder input
  const worker = idleDecoder ?? createDecoder();
  clearTimeout(decoderTimer);
  idleDecoder = null;
  activeWorker = worker;
  const smallFile = !range && inputs.length === 1 && inputs[0].byteLength <= MiB;
  try {
    worker.onmessage = async ({ data }) => {
      if (activeWorker !== worker) return;
      try {
        if (data.plans) {
          for (const [i, plan] of data.plans.entries()) {
            if (plan.error) throw new Error((i ? '变更后 · ' : '变更前 · ') + plan.error);
            if (plan.full) throw new Error('报告定位仅支持两份小端 DATA binary 文件。');
          }
          const files = [range.review.before, range.file];
          const chunks = await Promise.all(files.map((file, i) => readRanges(file, data.plans[i], worker)));
          if (activeWorker !== worker) return;
          const buffers = chunks.map(bytes => bytes.buffer);
          worker.postMessage(buffers, buffers);
          return;
        }
        if (data.plan) {
          if (data.plan.error) throw new Error(data.plan.error);
          const { file } = range;
          const records = data.plan.full ? await readFile(file) : await readRanges(file, data.plan, worker);
          if (activeWorker !== worker) return;
          if (data.plan.full) {
            if (packed) records[packed.byte] = 85;
            range = null;
          }
          worker.postMessage([records.buffer], [records.buffer]);
          return;
        }
        if (data.info.error) throw new Error(data.info.error);
        if (packed) {
          const field = data.info.fields[packed.index];
          if (field?.type !== 'U32' || field.count !== 1 || !/^rgba?$/.test(field.name))
            throw new Error('无法验证打包的 F32 颜色字段。');
          field.sourceType = 'F32';
          data.info.packedFloat = true;
        }
        if (range?.review) verifyDetail(range.review, range.focus, data);
        loadScene(data, range, Boolean(transaction));
        if (packed) scene.packedSource = sources[0];
        editor.opened(pendingName, packed ? [] : sources, transaction);
        lod.opened();
        refreshSurfacePreview();
        if (companion) bookmarks.prepare(companion);
        if (request === 1 && opensWithDiff) inspectChange();
        // A tiny compressed input can still expand into a large full file.
        const quickRange = range && !range.review && !range.dense && data.bytes.byteLength <= MiB;
        if (quickRange || (smallFile && data.info.points * data.info.stride <= MiB && data.info.count <= 30_000)) {
          activeWorker = null;
          parkDecoder(worker);
          return;
        }
      } catch (error) {
        if (activeWorker !== worker) return;
        report(error.message);
      }
      worker.terminate();
      activeWorker = null;
    };
    worker.onerror = () => {
      worker.terminate();
      if (activeWorker !== worker) return;
      activeWorker = null;
      report('浏览器解码失败，文件可能超过可用内存。');
    };
    const transfers = inputs.map(bytes => bytes.buffer);
    const message = range?.review ? {
      prefixes: transfers, sizes: [range.review.before.size, range.file.size], focus: range.focus, dense: range.dense,
    } : range ? { prefix: transfers[0], size: range.file.size, focus: range.focus, dense: range.dense } : transfers;
    worker.postMessage(message, transfers);
  } catch (error) {
    activeWorker = null;
    worker.terminate();
    throw error;
  }
}

let pendingName = '';
function setRangeBusy(busy) {
  if (busy) endTouch(true);
  for (const control of rangeControls.elements) control.disabled = busy;
  editor.setBusy(busy);
  refreshSurfacePreview();
  // A full-file scan can finish without changing the camera or redrawing.
  // Retry a detail view skipped while editing, respecting any selection.
  if (!busy) lod.consider();
}

async function openCloud(name, sources, focus = -1, dense = false, review = null, transaction = null, companion = null) {
  if (!transaction && !editor.allowOpen(sources)) return;
  lod.stop();
  editor.clearFull();
  const id = ++request;
  activeWorker?.terminate();
  activeWorker = null;
  spatialReview.resetControls();
  for (const reader of pendingReads) reader.abort();
  pendingName = name;
  setRangeBusy(true);
  byId('notice').hidden = true;
  const file = sources.at(-1);
  const range = review || (sources.length === 1 && file instanceof File && file.size > 64 * MiB)
    ? { file, focus, dense, review } : null;
  byId('summary').textContent = review ? '正在核对两份点云的局部记录…'
    : sources.length === 2 ? '正在读取并比较两份点云…'
    : range ? '正在读取文件头和预览记录…' : '正在读取并校验点云…';
  try {
    if (review && sources.some(source => source.name !== review.path.split(/[\\/]/).at(-1))) {
      throw new Error('文件名与报告路径不符，请选择对应的两份同名文件。');
    }
    const inputs = range ? await Promise.all(sources.map(async source =>
      new Uint8Array(await source.slice(0, headerBytes).arrayBuffer())))
      : await Promise.all(sources.map(source => source instanceof File ? readFile(source) : embedded(source)));
    if (id === request) decode(inputs, range, sources, transaction, companion);
  } catch (error) {
    if (id === request) report(error.message);
  }
}

function report(reason) {
  highDetail.checked = Boolean(scene?.range?.dense);
  if (scene?.range?.review) byId('report-jump').value = String(scene.range.review.index);
  if (scene?.range) {
    const [index] = selected;
    const original = selected.size === 1 ? scene.info.indexes[index] : scene.range.focus;
    pointNumber.value = original >= 0 ? String(original + 1) : '';
  }
  setRangeBusy(false);
  const notice = byId('notice');
  notice.textContent = `${pendingName} · ${reason}`;
  notice.hidden = false;
  // A failed open leaves the previous source available for further queries.
  if (scene) pendingName = byId('source').textContent;
  byId('summary').textContent = scene?.summary ?? '未载入点云';
}

function readValue(data, stride, i, field, component = 0) {
  return data[getters[field.type]](i * stride + field.offset + component * field.size, true);
}

// The CLI prints floats as round-trippable doubles, including widened F32.
// Match the decoded numbers without rounding the report down to F32.
function matchesLabel(label, value, type) {
  if (!type.startsWith('F')) return label === String(value);
  if (label === 'nan') return Number.isNaN(value);
  if (value === 0) return /^-?0(?:\.0+)?$/.test(label) && Object.is(Number(label), value);
  return /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(label) &&
    Number.isFinite(value) && Object.is(Number(label), value);
}

function verifyDetail({ details, index }, focus, { info, bytes, before, flags }) {
  if (index === -1) return; // manual jump outside the report
  const { point, field, component, expected, actual } = details[index];
  const i = info.indexes.indexOf(focus);
  const left = info.beforeFields.find(f => f.name === field);
  const right = info.fields.find(f => f.name === field);
  if (i < 0 || point !== focus + 1 || !left || !right || component >= left.count) {
    throw new Error('报告中的点号、字段或分量与所选文件不符。');
  }
  const value = (block, f) => readValue(new DataView(block.buffer, block.byteOffset, block.byteLength),
    info.stride, i, f, component);
  if (!flags[i * info.stride + left.offset + component * left.size] ||
      !matchesLabel(expected, value(before, left), left.type) || !matchesLabel(actual, value(bytes, right), right.type)) {
    throw new Error(`第 ${point} 点的 ${field}[${component}] 与报告不符，请检查文件版本、前后顺序和点序。`);
  }
}

function originalColor(fields) {
  const channels = ['r', 'g', 'b'].map((letter, i) => fields.find(field => field.count === 1 &&
    ['U8', 'U16'].includes(field.type) && [letter, ['red', 'green', 'blue'][i]].includes(field.name.toLowerCase())));
  if (channels.every(field => field?.type === 'U8')) {
    const [r, g, b] = channels.map(field => field.offset);
    return (data, stride, i) => {
      const offset = i * stride;
      return [data.getUint8(offset + r) / 255, data.getUint8(offset + g) / 255, data.getUint8(offset + b) / 255];
    };
  }
  if (channels.every(Boolean)) {
    return (data, stride, i) => channels.map(field => readValue(data, stride, i, field) / (field.type === 'U8' ? 255 : 65535));
  }
  const packed = fields.find(field => field.count === 1 && field.type === 'U32' && /^rgba?$/i.test(field.name));
  if (packed) return (data, stride, i) => {
    const color = data.getUint32(i * stride + packed.offset, true);
    return [16, 8, 0].map(shift => (color >>> shift & 255) / 255);
  };
  return null;
}

function byteAmount(n) {
  return n >= 1024 * MiB ? `${(n / (1024 * MiB)).toFixed(2)} GiB` : `${(n / MiB).toFixed(2)} MiB`;
}

function showRange(range, bytes) {
  spatialReview.resetControls();
  byId('dense-label').hidden = Boolean(range?.spatial);
  highDetail.checked = Boolean(range?.dense);
  pointSize.value = range?.dense ? detailSize : regularSize;
  byId('size-label').value = pointSize.value;
  rangeControls.hidden = !range;
  byId('report-review').hidden = !range?.review;
  if (!range?.review) {
    byId('report-jump').replaceChildren();
    byId('report-status').textContent = '';
  }
  if (!range) {
    pointNumber.value = '';
    return;
  }
  const { info } = scene;
  const { focus, file, review } = range;
  const local = focus >= 0;
  byId('range-mode').textContent = range.spatial ? '全文件近邻' : review ? '局部比较' : local ? '按点序查看' : '分块概览';
  byId('show-overview').hidden = !local;
  byId('show-overview').textContent = review ? '仅看变更后' : '返回概览';
  pointNumber.placeholder = `1 – ${number.format(info.points)}`;
  pointNumber.value = local ? String(focus + 1) : '';
  const span = local ? `第 ${number.format(info.indexes[0] + 1)}–${number.format(info.indexes.at(-1) + 1)} 点`
    : `跨 ${info.ranges.length} 段抽样`;
  const read = Math.min(headerBytes, file.size) + bytes;
  if (review) {
    const { details, index, before } = review;
    const jump = byId('report-jump');
    const options = details.map((item, n) => new Option(detailLabel(item), String(n)));
    if (index < 0) options.unshift(new Option('手动定位', '-1'));
    jump.replaceChildren(...options);
    jump.value = String(index);
    const entry = details[index];
    byId('report-status').textContent = entry
      ? `已核对第 ${number.format(entry.point)} 点 · ${entry.field}${info.fields.find(f => f.name === entry.field).count > 1 ? '[' + entry.component + ']' : ''}　${entry.expected} → ${entry.actual}`
      : '手动定位，未核对报告明细。';
    if (range.spatial) {
      const { cached, visited, blocks, headerBytes, scanBytes, gatherBytes, ms } = range.spatial;
      byId('range-status').textContent = `最近 ${number.format(info.count)} 点（含定位点） · ${(ms / 1000).toFixed(2)} 秒\n` +
        `${cached ? '复用索引' : '建立索引'} · 读取 ${visited} / ${blocks} 块\n` +
        `本次合计读取 ${byteAmount(headerBytes + scanBytes + gatherBytes)}\n仅比较邻域内记录，未全量比对两份文件。`;
      return;
    }
    const totalRead = read + Math.min(headerBytes, before.size) + bytes;
    byId('range-status').textContent = `${span}\n两份合计读取 ${byteAmount(totalRead)} / ${byteAmount(file.size + before.size)}\n` +
      '仅比较点序相邻的记录。未核验整文件身份和其余点。';
    return;
  }
  byId('range-status').textContent = `${span}\n读取 ${byteAmount(read)} / ${byteAmount(file.size)}\n` +
    '仅校验文件头、文件长度与本次预览记录。' + (scene.points.length ? '' : '本次没有可绘制的坐标，可按点号查看原始记录。');
}

function loadScene({ info, bytes, before, flags }, range, edited = false) {
  const previousField = range && scene?.range?.file === range.file ? fields.value : null;
  const previousView = previousField !== null && scene.range.focus === range.focus ? view : null;
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const beforeData = info.compared ? new DataView(before.buffer, before.byteOffset, before.byteLength) : null;
  const beforeXYZ = info.beforeFields && ['x', 'y', 'z'].map(name => info.beforeFields.find(field => field.name === name));
  const points = [];
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let i = 0;
  const read = lodRecordReader(info, getters)(bytes, (x, y, z) => {
    const changed = info.changed?.[i];
    const fallback = changed && !(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z));
    if (fallback) {
      [x, y, z] = beforeXYZ.map(field => readValue(beforeData, info.stride, i, field));
    }
    if (!(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))) return;
    min[0] = Math.min(min[0], x);
    min[1] = Math.min(min[1], y);
    min[2] = Math.min(min[2], z);
    max[0] = Math.max(max[0], x);
    max[1] = Math.max(max[1], y);
    max[2] = Math.max(max[2], z);
    points.push({ i, coord: [x, y, z], changed, fallback, shade: '', sx: 0, sy: 0, depth: 0 });
  });
  for (; i < info.count; i++) read(i * info.stride);
  if (!points.length && !range && !edited && info.compared === undefined) throw new Error('采样记录中没有可绘制的有限 XYZ 坐标。');
  let box = [], normal = null;
  if (points.length) {
    const magnitude = Math.max(...max, ...min.map(Math.abs)) || 1;
    const center = min.map((value, axis) => (value / magnitude + max[axis] / magnitude) / 2);
    const span = Math.max(...min.map((value, axis) => max[axis] / magnitude - value / magnitude)) || 1;
    normal = { magnitude, center, span };
    const normalize = (value, axis) => (value / magnitude - center[axis]) / span * 2;
    for (const { coord } of points) {
      for (let axis = 0; axis < 3; axis++) coord[axis] = normalize(coord[axis], axis);
    }
    box = min.map((value, axis) => [normalize(value, axis), normalize(max[axis], axis)]);
  }
  const mode = !range ? `${info.width} × ${info.height}` : range.spatial ? '全文件近邻' : range.review ? 'binary 局部比较'
    : range.focus < 0 ? 'binary 分块概览' : 'binary 局部预览';
  const summary = `${number.format(info.points)} 点 · ${mode} · ` +
    `${!range?.spatial && info.count < info.points ? `${range?.focus >= 0 ? '连续读取' : '采样'} ${number.format(info.count)} · ` : ''}` +
    `显示 ${number.format(points.length)}${points.length < info.count ? ` · 跳过 ${number.format(info.count - points.length)}` : ''}`;
  const rgb = originalColor(info.fields);
  const beforeRGB = info.compared ? originalColor(info.beforeFields) : null;
  sparkRenderer?.clear();
  gesture = null;
  scene = { info, data, beforeData, flags, points, box, normal, summary, rgb, beforeRGB, range, components: [] };
  if (range?.review) {
    const anchor = points.find(p => info.indexes[p.i] === range.focus);
    byId('near-label').hidden = !anchor || points.length <= nearCount;
    if (!previousField || byId('near-label').hidden) nearPoint.checked = false;
    scene.window = { anchor, points, box, summary };
    if (nearPoint.checked) frameWindow();
  }
  byId('source').textContent = pendingName;
  byId('source').title = pendingName;
  byId('summary').textContent = scene.summary;
  byId('notice').hidden = true;
  setRangeBusy(false);
  showRange(range, bytes.byteLength);
  showDiff(info, scene.points);
  const options = [];
  for (const field of info.fields) {
    for (let component = 0; component < field.count; component++) {
      const label = field.count === 1 ? field.name : `${field.name}[${component}]`;
      options.push(new Option(label, String(options.length)));
      scene.components.push({ label, field, component });
    }
  }
  if (rgb) options.unshift(new Option(info.packedFloat ? '原始 RGB（F32 位模式 · 只读）' : '原始 RGB', 'rgb'));
  fields.replaceChildren(...options);
  fields.disabled = false;
  const preferred = scene.components.findIndex(({ label }) => velocity.test(label));
  const intensity = scene.components.findIndex(({ label }) => label.toLowerCase() === 'intensity');
  fields.value = String(pendingName === '设备近景' && intensity >= 0 ? intensity : preferred >= 0 ? preferred : intensity >= 0 ? intensity : 0);
  if (rgb) fields.value = 'rgb';
  if (previousField !== null) fields.value = previousField;
  if (range?.review && range.review.index >= 0) {
    const item = range.review.details[range.review.index];
    fields.value = String(scene.components.findIndex(c => c.field.name === item.field && c.component === item.component));
  }
  colorSide.value = 'after';
  reset();
  if (previousView && !range?.review) view = previousView;
  if (range?.focus >= 0) {
    selected.add(info.indexes.indexOf(range.focus));
    showSelection();
  }
  recolor();
}

// Restrict the drawing to the nearest loaded points. Keep the compared
// records, original indexes and change counts for the whole window intact.
function frameWindow() {
  const { anchor, points, box, summary } = scene.window;
  if (!nearPoint.checked) {
    Object.assign(scene, { points, box, summary });
    return;
  }
  // Display coordinates have one isotropic scale. Resolve ties in source
  // order, always keeping the exact anchor even for coincident returns.
  const distances = new Float64Array(points.length);
  for (const [j, p] of points.entries()) {
    const [x, y, z] = p.coord;
    distances[j] = Math.hypot(x - anchor.coord[0], y - anchor.coord[1], z - anchor.coord[2]);
  }
  const radius = distances.slice().sort()[nearCount - 1];
  let ties = nearCount;
  for (const d of distances) if (d < radius) ties--;
  if (radius === 0) ties--; // reserve the anchor
  const extent = [[0, 0], [0, 0], [0, 0]];
  const nearby = [];
  for (const [j, p] of points.entries()) {
    const d = distances[j];
    if (d > radius) continue;
    if (d === radius && p !== anchor) {
      if (!ties) continue;
      ties--;
    }
    const coord = p.coord.map((v, axis) => (v - anchor.coord[axis]) / (radius || 1));
    for (const [axis, v] of coord.entries()) {
      extent[axis][0] = Math.min(extent[axis][0], v);
      extent[axis][1] = Math.max(extent[axis][1], v);
    }
    nearby.push({ ...p, coord });
  }
  scene.points = nearby;
  scene.box = extent;
  scene.summary = `当前区间 ${number.format(scene.info.count)} 点 · 聚焦第 ${number.format(scene.range.focus + 1)} 点 · 显示最近 ${number.format(nearby.length)} 点`;
}

nearPoint.addEventListener('change', () => {
  frameWindow();
  byId('summary').textContent = scene.summary;
  showDiff(scene.info, scene.points);
  reset();
  selected.add(scene.window.anchor.i);
  showSelection();
  recolor();
});

function showDiff(info, points) {
  byId('diff-panel').hidden = info.compared === undefined;
  byId('diff-controls').hidden = !info.compared;
  const inspect = byId('inspect-change');
  inspect.hidden = true;
  if (info.compared === undefined) return;
  const total = byId('diff-total');
  const visible = byId('diff-visible');
  if (!info.compared) {
    total.textContent = `无法逐点比较 · ${info.diffReason}`;
    visible.textContent = '当前显示变更后文件。';
    return;
  }
  total.textContent = (scene.range?.spatial ? '当前邻域 · ' : scene.range?.review ? '当前区间 · ' : '') +
    `${number.format(info.changedPoints)} 个变化点 · ${number.format(info.changedComponents)} 个变化分量`;
  const highlighted = points.filter(point => point.changed).length;
  inspect.hidden = highlighted === 0;
  const marking = markChanges.checked && highlighted > 0;
  visible.classList.toggle('highlight', marking);
  const metadata = info.metadataChanges ? ` · ${info.metadataChanges} 项元数据差异` : '';
  visible.textContent = `预览包含 ${number.format(highlighted)} 个变化点${metadata}`;
}

function ramp(stops) {
  const rgb = stops.map(stop => [1, 3, 5].map(i => Number.parseInt(stop.slice(i, i + 2), 16)));
  return Array.from({ length: 64 }, (_, index) => {
    const pos = index * (rgb.length - 1) / 63;
    const left = Math.min(rgb.length - 2, Math.floor(pos));
    const f = pos - left;
    const channels = rgb[left].map((v, i) => Math.round(v + f * (rgb[left + 1][i] - v)));
    return { css: `rgb(${channels.join(',')})`, rgb: channels.map(x => x / 255) };
  });
}

function assignRGB(points, color, data, stride) {
  for (const point of points) {
    point.rgb = color(data, stride, point.i);
    // Cache CSS only if the Canvas renderer needs it after a context loss.
    point.shade = null;
  }
}

function recolor() {
  if (!scene) return;
  if (lodGeometry) lodGeometry.pointLayer = null;
  // Unlike point indices, inferred vertices bake the current field colors.
  clearInference(true);
  const { points, data, info, beforeData, rgb, beforeRGB } = scene;
  const showRgb = fields.value === 'rgb';
  sparkOption.disabled = !showRgb || info.compared !== undefined || !depthRenderer || sparkUnavailable;
  if (sparkOption.disabled && renderMode.value === 'spark') renderMode.value = depthRenderer ? 'depth' : 'raw';
  updateRendererControls();
  if (showRgb) {
    const useBefore = colorSide.value === 'before' && beforeRGB;
    assignRGB(points, useBefore ? beforeRGB : rgb, useBefore ? beforeData : data, info.stride);
    byId('scale').style.background = 'linear-gradient(90deg, #f56862, #7acb62, #68a2ff)';
    byId('min').textContent = 'RGB';
    byId('max').textContent = '';
    return;
  }
  const { field, label, component } = scene.components[Number(fields.value)];
  const beforeField = info.beforeFields?.find(candidate => candidate.name === field.name);
  let min = Infinity;
  let max = -Infinity;
  for (const point of points) {
    const after = readValue(data, info.stride, point.i, field, component);
    const before = beforeField ? readValue(beforeData, info.stride, point.i, beforeField, component) : after;
    point.value = beforeField && colorSide.value === 'before' ? before : after;
    if (Number.isFinite(before)) {
      min = Math.min(min, before);
      max = Math.max(max, before);
    }
    if (Number.isFinite(after)) {
      min = Math.min(min, after);
      max = Math.max(max, after);
    }
  }
  const signed = velocity.test(label) && min < 0 && max > 0;
  if (signed) [min, max] = [-Math.max(-min, max), Math.max(-min, max)];
  const colors = signed ? diverging : sequential;
  const palette = ramp(colors);
  const magnitude = Math.max(Math.abs(min), Math.abs(max)) || 1;
  const range = max / magnitude - min / magnitude;
  const missing = { css: '#717b80', rgb: [113 / 255, 123 / 255, 128 / 255] };
  for (const point of points) {
    const f = range ? (point.value / magnitude - min / magnitude) / range : .52;
    const tint = Number.isFinite(point.value) ? palette[Math.max(0, Math.min(63, Math.round(63 * f)))] : missing;
    point.shade = tint.css;
    point.rgb = tint.rgb;
  }
  byId('scale').style.background = Number.isFinite(min) ? `linear-gradient(90deg, ${colors.join(', ')})` : '#717b80';
  byId('min').textContent = Number.isFinite(min) ? Number(min.toPrecision(5)).toString() : '—';
  byId('max').textContent = Number.isFinite(max) ? Number(max.toPrecision(5)).toString() : '—';
  schedule();
}

function schedule() {
  if (!frame) frame = requestAnimationFrame(draw);
}

function projection(width, height) {
  const project = cameraProjection(width, height, view);
  return ([x, y, z], out = {}) => project(x, y, z, out);
}

function drawGrid(project, box) {
  const [[x0, x1], [y0, y1], [z0]] = box;
  const line = (start, end) => {
    const a = project(start), b = project(end);
    context.moveTo(a.sx, a.sy);
    context.lineTo(b.sx, b.sy);
  };
  context.beginPath();
  const xPad = Math.max(.055, (x1 - x0) * .075);
  const yPad = Math.max(.055, (y1 - y0) * .16);
  for (let i = 0; i <= 8; i++) {
    const x = x0 - xPad + (x1 - x0 + 2 * xPad) * i / 8;
    line([x, y0 - yPad, z0], [x, y1 + yPad, z0]);
  }
  for (let i = 0; i <= 4; i++) {
    const y = y0 - yPad + (y1 - y0 + 2 * yPad) * i / 4;
    line([x0 - xPad, y, z0], [x1 + xPad, y, z0]);
  }
  context.strokeStyle = '#bac5b02a';
  context.stroke();
}

function drawAxes() {
  const [x, y] = [41, canvas.clientHeight - 45];
  const size = 21;
  const axes = [
    ['X', '#f4997f', Math.cos(view.yaw), Math.sin(view.yaw) * Math.sin(view.pitch)],
    ['Y', '#d4e99b', -Math.sin(view.yaw), Math.cos(view.yaw) * Math.sin(view.pitch)],
    ['Z', '#9ad9dc', 0, -Math.cos(view.pitch)],
  ];
  context.font = '10px monospace';
  for (const [name, color, dx, dy] of axes) {
    const nx = x + size * dx, ny = y + size * dy;
    context.beginPath();
    context.moveTo(x, y);
    context.lineTo(nx, ny);
    context.strokeStyle = color;
    context.stroke();
    context.fillStyle = color;
    context.fillText(name, nx + 3, ny + 2);
  }
}

function drawCanvasPoints(size, points = scene.points) {
  const ordered = [...points].sort((a, b) => a.depth - b.depth || a.i - b.i);
  scene.canvasOrder = ordered;
  if (markChanges.checked && scene.info.changedPoints > 0) {
    context.strokeStyle = changeColor;
    for (const point of ordered) {
      if (!point.changed) continue;
      const diameter = size * (1 + point.depth * .17);
      context.strokeRect(point.sx - diameter / 2 - .7, point.sy - diameter / 2 - .7, diameter + 1.4, diameter + 1.4);
    }
  }
  for (const point of ordered) {
    const diameter = size * (1 + point.depth * .17) * (point.sizeFactor ?? 1);
    if (point.shade === null) {
      const [r, g, b] = point.rgb;
      point.shade = `rgb(${r * 255},${g * 255},${b * 255})`;
    }
    context.fillStyle = point.shade;
    context.fillRect(point.sx - diameter / 2, point.sy - diameter / 2, diameter, diameter);
  }
}

// A provisional LOD has opaque, unlit disks only. Rasterize their spans
// back to front without a full-size WebGL canvas transfer. syncFrame(true)
// always renders the full depth and ID targets before selection.
let motionPass;
function drawMotionDisks(points, width, height, size) {
  const pass = motionPass;
  pass.image ??= context.createImageData(width, height);
  const rgba = pass.image.data;
  rgba.fill(0);
  // Wheel zoom preserves the order along the camera's depth axis.
  if (pass.points !== points) {
    pass.ordered = [...points].sort((a, b) => a.depth - b.depth || a.i - b.i);
    pass.points = points;
  }
  for (const p of pass.ordered) {
    const { depth } = p;
    if (p.sx < 0 || p.sx > width || p.sy < 0 || p.sy > height || Math.abs(depth) > 2) continue;
    // Match the four subpixel bits used by the software WebGL rasterizer.
    const sx = Math.round(p.sx * 16) / 16, sy = Math.round(p.sy * 16) / 16;
    const r = Math.max(1, size * (1 + depth * .17) * p.sizeFactor) / 2;
    for (let y = Math.max(0, Math.ceil(sy - r - .5)); y < height && y <= sy + r - .5; y++) {
      const dx = Math.sqrt(r * r - (y + .5 - sy) ** 2);
      for (let x = Math.max(0, Math.ceil(sx - dx - .5)); x < width && x <= sx + dx - .5; x++) {
        const at = 4 * (x + y * width);
        rgba[at] = p.rgb[0] * 255;
        rgba[at + 1] = p.rgb[1] * 255;
        rgba[at + 2] = p.rgb[2] * 255;
        rgba[at + 3] = 255;
      }
    }
  }
  context.putImageData(pass.image, 0, 0);
}

function discardIdleGeometry(kind) {
  const worker = idleLodGeometry.get(kind);
  idleLodGeometry.delete(kind);
  worker?.terminate();
}

// Only a validated reply may recycle its worker. Detach the handlers
// before giving up ownership, including on cancellation or failed sends.
function releaseGeometryWorker(job, reuseAs) {
  const worker = job.worker;
  if (!worker) return;
  if (job.rimPreview) clearTimeout(job.rimPreview);
  job.worker = null;
  worker.onmessage = worker.onerror = worker.onmessageerror = null;
  if (reuseAs && !idleLodGeometry.has(reuseAs)) idleLodGeometry.set(reuseAs, worker);
  else worker.terminate();
}

function clearInference(keepWorker = false) {
  rimRetry.hidden = true;
  clearTimeout(inferJob?.shield);
  supportLegend.hidden = true;
  inferHold.hidden = true;
  pinnedLayer = null;
  layerChoices.hidden = true;
  releaseInference();
  if (!keepWorker) discardIdleGeometry('infer');
  if (inferJob) {
    releaseGeometryWorker(inferJob);
    inferJob.lod.inferReady = false;
    inferJob.lod.inferTriangles = 0;
    inferJob.lod.inferPatches = 0;
    inferJob.lod.inferMs = 0;
    inferJob = null;
  }
  inferStatus.hidden = true;
}

function clearLodMesh(keepWorkers = false) {
  clearInference(keepWorkers);
  if (!keepWorkers) discardIdleGeometry('mesh');
  if (meshJob) {
    releaseGeometryWorker(meshJob);
    meshJob.lod.meshReady = false;
    meshJob.lod.meshTriangles = 0;
    meshJob.lod.meshMs = 0;
    meshJob = null;
  }
  meshStatus.hidden = true;
}

function sameCamera(a, b) {
  return a.zoom === b.zoom && a.yaw === b.yaw && a.pitch === b.pitch &&
    (a.panX ?? 0) === (b.panX ?? 0) && (a.panY ?? 0) === (b.panY ?? 0);
}

function settledLodPose(lod) {
  const pose = lod?.camera;
  return pose && !lod.preview && !gesture?.moved && view.zoom >= 2 &&
    sameCamera(pose, view);
}

// A worker may reply after input but before the next animation frame.
function currentLodMesh(job) {
  const { lod } = job;
  return job === meshJob && scene?.lod === lod && settledLodPose(lod) &&
    lod.width === canvas.clientWidth && lod.height === canvas.clientHeight &&
    renderMode.value === 'depth' && lodCoverage.checked && meshControl.checked;
}

function geometryInput(xyz, width, height, camera) {
  const origin = cameraProjection(width, height, camera)(0, 0, 0, {});
  return { xyz, width, height, zoom: camera.zoom, originX: origin.sx, originY: origin.sy };
}

function takeLodGeometryWorker(kind) {
  const idle = idleLodGeometry.get(kind);
  if (idle) {
    idleLodGeometry.delete(kind);
    return idle;
  }
  const source = kind === 'infer' ? byId('infer-source').textContent + `
    self.onmessage = ({ data: { xyz, rgb, width, height, zoom, originX, originY, allowRim, allowTone, retry } }) => {
      const rim = allowRim ? { allowTone } : null;
      const base = inferLodSurfaces(xyz, rgb, width, height, zoom, undefined, undefined, undefined, originX, originY, { rim });
      const send = result => self.postMessage(result, [result.vertices.buffer, result.indices.buffer]);
      if (!rim?.box && !rim?.toneBox) return send(base);
      const { port1, port2 } = new MessageChannel();
      let done = false;
      function finish(support) {
        if (done) return;
        done = true;
        clearTimeout(watchdog);
        port1.close();
        let result = base;
        try { result = extendLodBoundary(base, rim, support, xyz, rgb, width, height, zoom, originX, originY); }
        catch { /* Keep ordinary inference when the optional extension fails. */ }
        send(result);
      }
      // This worker cannot run timers during the synchronous boundary fit.
      // Send a bounded snapshot with the existing request, never transfer
      // the buffers still needed for the final fit. Retries keep their preview.
      const showAt = performance.timeOrigin + performance.now() + 500;
      const preview = !retry && base.indices.length &&
        base.vertices.byteLength + base.indices.byteLength <= 512 * 1024 ? base : null;
      const watchdog = setTimeout(() => { base.rimTimeout = true; finish(null); }, 3000);
      port1.onmessage = event => finish(event.data);
      port1.onmessageerror = () => finish(null);
      self.postMessage({ rimPort: port2, box: rim.box ?? rim.toneBox, toneOnly: !rim.box, showAt, preview }, [port2]);
    };` : byId('mesh-source').textContent + `
    self.onmessage = ({ data: { xyz, width, height, zoom, originX, originY } }) => {
      const indices = buildLodMesh(xyz, width, height, zoom, false, originX, originY);
      self.postMessage(indices, [indices.buffer]);
    };`;
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  try { return new Worker(url); } finally { URL.revokeObjectURL(url); }
}

// Both workers receive copies, never a source File or the buffers owned
// by the LOD, editor and picking code. Pack the pose only once per pair.
function launchLodGeometryJob(job, infer, finish) {
  try {
    const { points } = scene;
    const { width, height, camera } = job.lod;
    let xyz = infer ? meshJob.positions : null;
    if (xyz) {
      meshJob.positions = null;
    } else {
      xyz = new Float64Array(points.length * 3);
      let i = 0;
      for (const p of points) {
        xyz[i++] = p.sx; xyz[i++] = p.sy; xyz[i++] = p.depth;
      }
    }
    const worker = job.worker = takeLodGeometryWorker(infer ? 'infer' : 'mesh');
    // A rim preview is not a final reply. Ignore queued callbacks from a
    // former owner, even if the same worker is now busy again.
    const reply = data => { if (job.worker === worker) finish(data); };
    worker.onmessage = event => {
      if (infer && event.data?.rimPort) {
        const { rimPort: port, box, toneOnly, showAt, preview } = event.data;
        if (job.worker !== worker) { port.close(); return; }
        // Count time already spent forwarding the request. The normal reply
        // path still checks the live job, matching mesh and settled pose.
        if (!job.retry) {
          const delay = Math.max(0, showAt - performance.timeOrigin - performance.now());
          job.rimPreview = setTimeout(() => {
            job.rimPreview = 0;
            reply({ ...preview, rimPending: true });
          }, delay);
        }
        try { lod.requestRim(job.lod, box, port, toneOnly); }
        catch { port.postMessage(null); port.close(); }
      } else reply(event.data);
    };
    worker.onerror = event => { event.preventDefault(); reply(null); };
    worker.onmessageerror = () => reply(null);
    const message = geometryInput(xyz, width, height, camera);
    if (infer) {
      const rgb = new Float32Array(xyz.length);
      for (let i = 0; i < points.length; i++) rgb.set(points[i].rgb, 3 * i);
      const allowRim = !!job.lod.dispersedBytes && job.lod.added > 0;
      job.worker.postMessage({ ...message, rgb, allowRim, allowTone: fields.value === 'rgb', retry: job.retry }, [xyz.buffer, rgb.buffer]);
    } else if (inferControl.checked && !inferControl.disabled) {
      // Clone for the mesh, then transfer the original to the inference
      // worker in this same draw. No shared memory or retained point copy.
      job.worker.postMessage(message);
      if (job.worker === worker) job.positions = xyz;
    } else {
      job.worker.postMessage(message, [xyz.buffer]);
    }
  } catch { finish(null); }
}

// The estimate can finish first. Hold its geometry and status until the
// matching mesh is known to be drawable. Recoloring clears inferJob
// without discarding a valid topology or an in-flight mesh.
function inferredSurface(previous = null) {
  if (!inferControl.checked || inferControl.disabled || !(meshJob?.worker || meshJob?.indices?.length)) return null;
  if (inferJob && !previous) return (scene.lod.inferReady || inferJob.rimPending) && meshJob.indices?.length ? inferJob.surface : null;
  const lod = scene.lod;
  const mesh = meshJob;
  const job = inferJob = { lod, worker: null, surface: previous, retry: !!previous, rimPending: !!previous, ms: 0 };
  const start = performance.now();
  lod.inferReady = false;
  inferStatus.hidden = !previous;
  if (previous) {
    lod.inferTriangles = lod.inferPatches = 0;
    inferStatus.textContent = '正在重试边缘支撑，暂时保留局部推断。';
    // Keep a fast second tap from landing on a point underneath the button.
    job.shield = setTimeout(() => {
      job.shield = 0;
      if (inferJob === job) refreshRimRetry();
    }, 500);
  }
  launchLodGeometryJob(job, true, result => {
    if (job !== inferJob) return;
    if (!currentLodMesh(mesh) || !inferControl.checked || inferControl.disabled) {
      clearInference();
      return;
    }
    if (previous && result?.rimPending) return;
    const { vertices, indices, patches } = result ?? {};
    if (!(vertices instanceof Float32Array) || vertices.length % 6 || vertices.length > 6 * 524288 ||
        !(indices instanceof Uint32Array) || indices.length % 3 || indices.length > 6 * 524288 ||
        !Number.isSafeInteger(patches) || patches < 0 || (indices.length && !patches) ||
        vertices.some(x => !Number.isFinite(x)) ||
        indices.some(i => i >= vertices.length / 6)) {
      job.surface = null;
    } else {
      job.surface = result;
      job.ms = Math.round(performance.now() - start);
    }
    job.rimPending = result?.rimPending === true;
    if (!job.rimPending) {
      releaseGeometryWorker(job, job.surface ? 'infer' : null);
      job.surface ??= previous;
    }
    publishLodInference();
  });
  return null;
}

function canRetryRim() {
  return inferJob?.surface?.rimTimeout && !inferJob.worker && !inferJob.lod.rimRetried &&
    meshJob?.indices?.length && currentLodMesh(meshJob) && inferJob.lod === scene.lod &&
    inferControl.checked && !inferControl.disabled && lod.currentView() && !scene.lod.warning &&
    !gesture && !selected.size && !editor.inputBusy() && !editor.fullBox() && heldBy === null &&
    !pendingFocus && !locating && boxButton.getAttribute('aria-pressed') !== 'true';
}

function refreshRimRetry() {
  const busy = inferJob?.retry && (inferJob.worker || inferJob.shield);
  const hidden = !busy && !canRetryRim();
  if (rimRetry.hidden !== hidden) rimRetry.hidden = hidden;
  if (hidden) return;
  if (rimRetry.disabled !== !!busy) rimRetry.disabled = !!busy;
  const text = busy ? (inferJob.worker ? '正在重试…' : '已重试') : '边缘超时 · 重试';
  if (rimRetry.textContent !== text) rimRetry.textContent = text;
}

rimRetry.addEventListener('click', () => {
  if (rimRetry.hidden || rimRetry.disabled || !canRetryRim() || document.querySelector('dialog[open]')) return;
  inferJob.lod.rimRetried = true;
  inferredSurface(inferJob.surface);
  refreshRimRetry();
  schedule();
});

function publishLodInference() {
  if (!meshJob?.indices?.length || !inferJob || (inferJob.worker && !inferJob.rimPending)) return;
  inferStatus.hidden = false;
  const { lod, surface, ms } = inferJob;
  inferHold.hidden = !surface?.indices.length;
  if (inferHold.hidden && heldControl === inferHold) releaseInference();
  if (inferJob.rimPending) {
    inferStatus.textContent = '正在核对边缘支撑，当前推断仅供预览。';
    schedule();
    return;
  }
  if (!surface) {
    inferStatus.textContent = '曲面推断不可用，已保留原画面。';
    schedule();
    return;
  }
  lod.inferMs = ms;
  lod.inferTriangles = surface.indices.length / 3;
  lod.inferPatches = surface.patches;
  lod.inferReady = true;
  inferStatus.textContent = surface.rimTimeout ? (lod.rimRetried
    ? '重试后仍缺少边缘支撑，已保留局部推断。' : '边缘支撑未及时返回，可在画面右下角重试一次。') : surface.indices.length
    ? `几何推断 · ${number.format(surface.patches)} 片候选曲面 · 可能遮住真实开口，仅供查看，不可量测或导出。`
    : '缺少足够的边界支撑，未生成推断曲面。';
  schedule();
}

// One job per settled LOD snapshot. A new pose, resize or file invalidates
// the topology. Shading and selection can reuse it without reading the PCD.
function meshForView(eligible, width, height) {
  const lod = scene.lod;
  if (!eligible || !meshControl.checked || width !== lod.width || height !== lod.height) {
    if (meshJob) clearLodMesh(true);
    return null;
  }
  if (meshJob?.lod === lod) return meshJob.indices;
  clearLodMesh(true);
  const job = meshJob = { lod, worker: null, indices: null, positions: null };
  const start = performance.now();
  const { points } = scene;
  lod.meshReady = false;
  meshStatus.hidden = true;
  function finish(indices) {
    if (job !== meshJob) return;
    if (!currentLodMesh(job)) { clearLodMesh(); return; }
    meshStatus.hidden = false;
    if (!(indices instanceof Uint16Array) || indices.length > 12 * points.length ||
        indices.length % 3 || indices.some(i => i >= points.length)) {
      releaseGeometryWorker(job);
      clearInference();
      meshStatus.textContent = '网格不可用，保留点云显示。';
      schedule();
      return;
    }
    releaseGeometryWorker(job, indices.length ? 'mesh' : null);
    job.indices = indices;
    lod.meshMs = Math.round(performance.now() - start);
    lod.meshTriangles = indices.length / 3;
    lod.meshReady = true;
    if (!indices.length) clearInference();
    else publishLodInference();
    meshStatus.textContent = indices.length
      ? `估计表面 · ${number.format(lod.meshTriangles)} 个三角形 · 拾取和导出仅用原始点`
      : '相邻点不足，保留点云显示。';
    schedule();
  }
  launchLodGeometryJob(job, false, finish);
  return null;
}

// Progress belongs to the visible view. The separate notices retain the
// geometry counts, limitations and error details once a result is known.
function lodLayerStatus() {
  if ((heldControl || pinnedLayer) === pointsHold) return '已暂停增强覆盖、网格和推断';
  if (!meshJob || meshJob.lod !== scene.lod) return '';
  if (meshJob.worker) return '正在构建网格…';
  if (!meshJob.indices) return '网格不可用';
  if (!meshJob.indices.length) return '未生成网格';
  if (!inferJob) return '网格已显示';
  if (inferJob.worker) return inferJob.rimPending ? '网格已显示 · 正在核对边缘支撑…' : '网格已显示 · 正在推断…';
  if (inferJob.surface?.rimTimeout) return '边缘支撑超时 · 已保留局部推断';
  if (!inferJob.surface) return '网格已显示 · 推断不可用';
  if (!inferJob.surface.indices.length) return '网格已显示 · 未生成推断面';
  return !(heldControl || pinnedLayer) ? '网格和推断面已显示' : '网格已显示 · 推断面暂时隐藏';
}

const sampleControl = byId('lod-samples'), sampleNote = byId('lod-sample-note');
let sampleOwner, sampleReadout = '';
sampleControl.onchange = () => {
  sampleReadout = '';
  schedule();
};
function activeSamples(includeHidden = false) {
  const state = scene?.lod, samples = state?.realSamples;
  if (!samples || !sampleControl.checked || !byId('lod-refine').checked ||
      !lodCoverage.checked || renderMode.value !== 'depth' || fields.value !== 'rgb' ||
      (!includeHidden && heldControl === pointsHold) || !settledLodPose(state) || !lod.currentView() ||
      state.width !== canvas.clientWidth || state.height !== canvas.clientHeight ||
      samples.w !== canvas.width || samples.h !== canvas.height) return null;
  return samples;
}
function sampleHint() {
  const state = scene.lod;
  if (heldControl === pointsHold) return '附加层暂停 · 正在查看原始主点';
  if (renderMode.value !== 'depth') return depthRenderer ? '请在显示设置中切换到「深度点」' : '请启用 WebGL2 后重新打开查看器';
  if (fields.value !== 'rgb') return '请将着色字段切换到「原始 RGB」';
  const adjust = surfaceOptions.hidden ? '点「调整」后' : '';
  if (!lodCoverage.checked) return adjust + '勾选「增强表面覆盖」';
  // Use the actual rounded backing store, including a fixed bookmark and
  // any expanded-window cap. Zooming the cloud cannot add canvas pixels.
  const { width: w, height: h } = canvas;
  if (Math.max(w,h) > 16384) return '画布单边超过 16384 像素 · 请缩小窗口';
  if (w*h < 3000000) {
    const action = canvas.parentElement.classList.contains('bookmark-frame') ? '先撤回书签' :
      document.documentElement.classList.contains('canvas-expanded') || innerWidth < 1200 || innerHeight < 720
        ? '请增大窗口' :
      innerWidth * innerHeight * Math.min(devicePixelRatio,2)**2 >= 3000000
        ? '点「放大画布」' : '增大窗口再放大画布';
    return w + '×' + h + ' 物理像素，不足 300 万 · ' + action;
  }
  if (!byId('lod-refine').checked) return adjust + '勾选「近景补载原始点」' + (view.zoom < 2 ? '，放大到 2 倍' : '');
  if (view.zoom < 2) return '请将点云放大到 2 倍或以上';
  if (selected.size) return '选点期间暂停 · 请清空选区';
  if (editor.inputBusy()) return '正在处理点云 · 完成后重试';
  if (gesture || !settledLodPose(state) || !lod.currentView()) return '画面停稳后将更新附加点';
  if ((!state.added && !state.canSampleCache) || state.realSamples === null) return '此处没有可用附加点 · 请平移或调整倍率';
  return '正在整理已读的实测点…';
}
function sampleLayoutHint() {
  const { stride, fields } = scene.info;
  if (!scene.rgb) return '无可用 RGB · 附加实测点不可用';
  if (stride > 64) return '每点 ' + stride + ' 字节 · 附加层最多支持 64 字节';
  if (!['x','y','z'].every(name => fields.some(f => f.name === name && f.type === 'F32')))
    return '附加层需要 F32 格式的 XYZ 坐标';
  return '附加层记录布局需三路 U8 或 U16 颜色（可混用），或单个打包 RGB';
}
function sampleStatus() {
  const supported = scene?.lod?.canSample && (renderMode.value === 'depth' || sampleControl.checked);
  byId('lod-samples-label').hidden = !supported;
  const unavailable = !supported && scene?.lod?.diskRefine && renderMode.value === 'depth' &&
    (!scene.rgb || fields.value === 'rgb') && byId('lod-refine').checked;
  sampleNote.hidden = !unavailable && (!supported || !sampleControl.checked);
  const s = activeSamples(), owner = s && (s.token ??= {});
  if (sampleOwner !== owner) { sampleOwner = owner; sampleReadout = ''; }
  if (sampleNote.hidden) return;
  const message = unavailable ? sampleLayoutHint() :
    s ? sampleReadout || (scene.lod.canSampleCache ? '主点已满 · 仅分散缓存 · ' : s.resident ? '仅分散缓存 · 下次补载更新 · ' : '') + '附加候选 ' + number.format(s.pixels.length) +
    ' · 仅透明像素 · 点按查阅 · 不计入主点选择与导出' :
    scene.lod.warning ? '原文件补载失败，附加实测点已清除。请重新打开点云。' :
    scene.lod.sampleError || sampleHint();
  if (sampleNote.textContent !== message) sampleNote.title = sampleNote.textContent = message;
}
function inspectExtra(x, y) {
  const s = activeSamples();
  if (!s) return false;
  const px = Math.floor(x * s.w / canvas.clientWidth), py = Math.floor(y * s.h / canvas.clientHeight);
  if (px < 0 || px >= s.w || py < 0 || py >= s.h) return false;
  const i = lodSampleSlot(s, py * s.w + px);
  sampleReadout = '';
  if (i < 0) return false;
  const probe = { x: px, y: py, visible: false };
  s.probe = probe;
  try { draw(0, true); } finally { delete s.probe; }
  if (!probe.visible || activeSamples() !== s) return false;
  const data = new DataView(s.bytes.buffer, s.bytes.byteOffset, s.bytes.byteLength);
  const values = scene.info.fields.map(f => f.name + '=' + Array.from({length:f.count}, (_, j) =>
    displayField(data, s.stride, i, f, j)).join(',')).join('  ');
  sampleReadout = '原文件第 ' + number.format(s.indexes[i]+1) + ' 点（只读）  ' + values;
  sampleStatus();
  return true;
}

function draw(_timestamp, precise = false) {
  constrainPan();
  lod.consider();
  if (heldControl === pointsHold && !canComparePoints()) releaseInference();
  if (pinnedLayer && !canPinLayer()) pinnedLayer = null;
  frame = 0;
  const { clientWidth: width, clientHeight: height } = canvas;
  const dpr = canvasPixelRatio(width, height);
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  if (scene?.lod?.sampleRatio || sampleControl.checked) lod.requestSamples(width, height, dpr);
  sampleStatus();
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);
  if (!scene?.points.length || !width || !height) {
    motionPass = null;
    clearLodMesh();
    lodGeometry = null;
    if (scene?.lod && width && height) lod.drawn('');
    drawPointReference(width, height);
    refreshSurfacePreview();
    return;
  }
  const project = projection(width, height);
  const size = Number(pointSize.value);
  let drawPoints = scene.points;
  let quick = false, motionCamera = null;
  if (scene.lod && !precise && !selected.size && !gesture?.box && boxButton.getAttribute('aria-pressed') !== 'true') {
    const camera = scene.lod.camera;
    const moving = !sameCamera(camera, view);
    const interim = scene.lod.preview === true;
    // During resize the rows still belong to the old frustum. Reproject
    // them at full resolution, deferring coverage until the matching LOD.
    // A size change alone never subsamples the displayed records.
    const resizing = scene.lod.width !== width || scene.lod.height !== height;
    quick = (moving || interim || resizing) && renderMode.value === 'depth';
    // The worker already bounded an interim view. Keep every returned ID.
    if (moving && drawPoints.length > 18000 && !(interim && drawPoints.length <= 32768)) {
      let preview = lodPreviews.get(drawPoints);
      if (!preview) {
        const step = Math.ceil(drawPoints.length / 18000);
        preview = [];
        for (let i = 0; i < drawPoints.length; i += step) preview.push(drawPoints[i]);
        lodPreviews.set(drawPoints, preview);
      }
      drawPoints = preview;
    }
  }
  // A resident preview can arrive between wheel ticks. It still uses
  // the current projection, with no surface, samples or pick attachment.
  if (motionPass && (!quick || gesture || !depthRenderer || !sameCamera(motionPass.view, view) ||
      dpr !== 1 || width * height < 3000000 || width * height > 8388608 ||
      scene.lod.width !== width || scene.lod.height !== height ||
      drawPoints.length > 18000 || (markChanges.checked && scene.info.changedPoints > 0) ||
      !document.documentElement.classList.contains('canvas-expanded'))) motionPass = null;
  if (!motionPass?.slow) drawGrid(project, scene.box);
  let sparkLayer, overlay;
  if (renderMode.value === 'spark') {
    try {
      sparkRenderer ??= MoonPCDSpark.create(schedule, sparkFallback);
      const strength = sparkEdlEnabled.checked ? Number(sparkEdl.value) : 0;
      sparkLayer = sparkRenderer.draw(scene.points, width, height, dpr, size, view, strength);
      const { packed, planar, drawn } = sparkRenderer.stats();
      const status = sparkLayer ? `${number.format(drawn)} 个高斯 · ${number.format(planar)} 个沿表面取向 · ${number.format(packed - planar)} 个紧凑回波` : '正在估计局部表面并排序高斯…';
      if (sparkStatus.textContent !== status) sparkStatus.textContent = status;
      if (sparkLayer) context.drawImage(sparkLayer, 0, 0, width, height);
    } catch (error) {
      sparkFallback(error);
    }
  }
  if (scene.lod) {
    const enhance = lodCoverage.checked && renderMode.value === 'depth' && !quick;
    const { zoom } = view;
    // Changes to shading and selection overlays reuse the projected
    // positions and footprints from the same point set and camera.
    if (lodGeometry?.points !== drawPoints || lodGeometry.width !== width || lodGeometry.height !== height ||
        !sameCamera(lodGeometry, view) ||
        lodGeometry.size !== size || lodGeometry.enhance !== enhance || lodGeometry.quick !== quick) {
      if (quick && depthRenderer && !motionPass?.slow && drawPoints.length <= 18000) {
        // Project these provisional disks while packing their WebGL vertices.
        motionCamera = cameraProjection(width, height, view);
      } else if (motionPass) {
        const camera = cameraProjection(width, height, view);
        for (let i = 0; i < drawPoints.length; i++) {
          const point = drawPoints[i], xyz = point.coord;
          camera(xyz[0], xyz[1], xyz[2], point);
        }
      } else for (const point of drawPoints) project(point.coord, point);
      if (!quick) {
        sizeLodPoints(drawPoints, width, height, size, zoom, enhance);
      } else if (!lodGeometry?.quick || lodGeometry.points !== drawPoints) {
        // Carry a bounded footprint through the gesture. Occlusion, hole
        // filling and pixel alignment only apply to the original camera.
        for (const point of drawPoints) {
          point.sizeFactor = Math.max(.75, Math.min(1.25, point.sizeFactor));
          point.coreFactor = 0;
          point.surfaceSupport = false;
          point.pixelCenter = false;
        }
      }
      lodGeometry = { points: drawPoints, width, height, ...view, size, enhance, quick };
    }
  } else {
    lodGeometry = null;
    if (renderMode.value !== 'spark' || !sparkLayer || selected.size || gesture?.box) {
      for (const point of drawPoints) project(point.coord, point);
    }
  }
  if ((renderMode.value === 'depth' || (renderMode.value === 'spark' && !sparkLayer)) && depthRenderer) {
    try {
      // Picking can force a full ID pass during motion. Only estimate
      // surfaces when the final LOD records match the displayed pose.
      const settled = !quick && lodCoverage.checked && renderMode.value === 'depth' &&
        settledLodPose(scene.lod);
      const mesh = meshForView(settled, width, height);
      const inferred = inferredSurface();
      const comparison = heldControl || pinnedLayer;
      const pointsOnly = comparison === pointsHold;
      // Same LOD rows, projection, footprints and colors. Share only an
      // opaque token with the renderer, never a reference to the scene.
      const pointLayer = settled && meshControl.checked && !pointsOnly
        ? (lodGeometry.pointLayer ??= {}) : null;
      const samples = settled && !pointsOnly && sampleControl.checked ? activeSamples() : null;
      // Fractional compositing needs the finished canvas alpha, including
      // any separately drawn marker for the requested source record.
      if (samples && (width * dpr !== canvas.width || height * dpr !== canvas.height)) overlay = samples;
      if (motionPass?.slow) {
        try {
          drawMotionDisks(drawPoints, width, height, size);
          context.globalCompositeOperation = 'destination-over';
        } catch {
          motionPass = { view: motionPass.view, failed: true };
        }
        drawGrid(project, scene.box);
        context.globalCompositeOperation = 'source-over';
      }
      if (!motionPass?.slow) {
        const layer = depthRenderer.draw(drawPoints, width, height, dpr, size, Number(edl.value),
          markChanges.checked && scene.info.changedPoints > 0, view,
          !scene.lod && surfaceLight.checked, !scene.lod && surfels.checked, quick, !pointsOnly && settled && lodReconstruct.checked,
          pointsOnly ? null : mesh, comparison ? null : inferred, inferMark.checked, pointsOnly, pointLayer,
          inferSupport.checked, samples, !!overlay, motionCamera);
        if (samples?.failed) overlay = samples;
        context.drawImage(layer, 0, 0, width, height);
        if (motionPass) motionPass.drawn = true;
      }
      supportLegend.hidden = !inferSupport.checked || !!comparison || !inferred?.indices.length;
    } catch {
      // A failed context or resize may have prevented the projection.
      if (motionCamera) for (const point of drawPoints) project(point.coord, point);
      if ((scene.lod?.inferReady || inferJob?.rimPending) && inferJob?.surface?.indices.length && inferControl.checked) {
        inferControl.checked = false;
        updateRendererControls();
        inferStatus.textContent = '推断曲面绘制失败，已关闭推断。';
        inferStatus.hidden = false;
        return;
      }
      // A device may have enough memory for the point targets only.
      // Retry without the optional mesh before falling back to Canvas.
      if (meshJob?.indices?.length && meshControl.checked) {
        meshControl.checked = false;
        clearLodMesh();
        meshStatus.textContent = '网格绘制失败，已关闭三角网格。';
        meshStatus.hidden = false;
        schedule();
        return;
      }
      canvasFallback();
    }
  }
  if (renderMode.value === 'raw') drawCanvasPoints(size, drawPoints);
  if (selected.size) {
    context.save();
    context.strokeStyle = '#edf9a8';
    for (const point of scene.points) {
      if (!selected.has(point.i)) continue;
      const radius = selected.size === 1 ? size + 6 : size;
      context.beginPath();
      context.arc(point.sx, point.sy, radius, 0, 2 * Math.PI);
      if (scene.range && selected.size === 1) {
        const label = `#${number.format(scene.info.indexes[point.i] + 1)}`;
        context.font = 'bold 12px monospace';
        const w = context.measureText(label).width + 16;
        const x = point.sx + radius + 8 + w < width ? point.sx + radius + 8 : point.sx - radius - 8 - w;
        const y = Math.max(4, Math.min(height - 26, point.sy - 11));
        context.fillStyle = '#101519ec';
        context.fillRect(x, y, w, 22);
        context.fillStyle = '#edf9a8';
        context.fillText(label, x + 8, y + 15);
        context.strokeStyle = '#101519';
        context.lineWidth = 4;
        context.stroke();
        context.strokeStyle = '#edf9a8';
        context.lineWidth = 2;
      }
      context.stroke();
    }
    context.restore();
  }
  if (gesture?.box && gesture.moved) {
    const { startX, startY, x, y } = gesture;
    context.fillStyle = '#deec9123';
    context.strokeStyle = '#deec91';
    context.fillRect(startX, startY, x - startX, y - startY);
    context.strokeRect(startX, startY, x - startX, y - startY);
  }
  drawAxes();
  drawPointReference(width, height);
  if (overlay && depthRenderer && (overlay.failed || !depthRenderer.overlay(overlay, context))) {
    depthRenderer.releaseSamples();
    scene.lod.realSamples = null;
    scene.lod.sampleError = overlay.failed ? '附加点绘制失败，已保留主点和曲面。' :
      '无法核对可见像素，已跳过附加实测点。';
    sampleStatus();
  }
  if (scene.lod) lod.drawn(lodLayerStatus());
  refreshSurfacePreview();
}

function formatValue(value) {
  return Object.is(value, -0) ? '-0' : String(value);
}

function showChanges(i, scene) {
  const { info, data, beforeData, flags } = scene;
  const changes = byId('changes');
  if (!info.changed?.[i]) return;
  const body = changes.tBodies[0];
  for (const field of info.beforeFields) {
    const afterField = info.fields.find(candidate => candidate.name === field.name);
    for (let k = 0; k < field.count; k++) {
      if (!flags[i * info.stride + field.offset + k * field.size]) continue;
      const row = body.insertRow();
      row.insertCell().textContent = field.count === 1 ? field.name : `${field.name}[${k}]`;
      row.insertCell().textContent = formatValue(readValue(beforeData, info.stride, i, field, k));
      row.insertCell().textContent = formatValue(readValue(data, info.stride, i, afterField, k));
    }
  }
  byId('changes-scroll').hidden = false;
}

function showSelection() {
  editor.refresh();
  refreshDetail();
  const status = byId('selection');
  const values = byId('values');
  values.replaceChildren();
  byId('changes-scroll').hidden = true;
  byId('changes').tBodies[0].replaceChildren();
  byId('clear').hidden = selected.size === 0;
  if (!selected.size && detailBack?.record) {
    status.textContent = '第 ' + number.format(detailBack.index + 1) + ' 点 · 定位参照，未选中';
    pointNumber.value = String(detailBack.index + 1);
    showFields(values, scene.info, detailBack.record, 0);
    return;
  }
  if (selected.size !== 1) {
    status.textContent = selected.size ? `框选 ${number.format(selected.size)} 个预览点` : '点击点云查看原始字段。';
    return;
  }
  const [i] = selected;
  const { info, data } = scene;
  const original = info.indexes?.[i] ?? Math.floor((2 * i + 1) * info.points / (2 * info.count));
  if (scene.range) pointNumber.value = String(original + 1);
  const note = !info.compared ? '当前文件顺序' : info.changed[i] ? '变化点' : '无字段变化';
  const fallback = info.changed?.[i] && scene.points.find(point => point.i === i)?.fallback;
  const missing = scene.range && !scene.points.some(point => point.i === i);
  status.textContent = `第 ${number.format(original + 1)} 点 · ${note}` +
    (missing ? ' · XYZ 含 NaN，无法绘制' : fallback ? ' · 使用变更前坐标' : '');
  showChanges(i, scene);
  showFields(values, info, data, i);
}

function displayField(data, stride, i, field, component) {
  const value = readValue(data, stride, i, field, component);
  return field.sourceType === 'F32' ? '0x' + value.toString(16).padStart(8, '0') : formatValue(value);
}

function showFields(values, info, data, i) {
  for (const field of info.fields) {
    const row = document.createElement('div');
    const key = document.createElement('dt');
    const type = document.createElement('small');
    const value = document.createElement('dd');
    key.textContent = field.name;
    type.textContent = field.sourceType ? 'F32 位模式 · U32' :
      field.count === 1 ? field.type : `${field.type} × ${field.count}`;
    key.append(type);
    value.textContent = Array.from({ length: field.count }, (_, component) => {
      return displayField(data, info.stride, i, field, component);
    }).join(', ');
    row.append(key, value);
    values.append(row);
  }
}

function syncFrame(precise = false) {
  // A completed motion frame can still have partial IDs or provisional
  // footprints. Resolve the current records before a click or box test.
  if (frame || (precise && scene?.lod && (lodGeometry?.quick || lodGeometry?.points !== scene.points))) {
    if (frame) cancelAnimationFrame(frame);
    draw(0, precise);
  }
}

function pickPoint(x, y) {
  if (!scene.points.length) return null;
  if (renderMode.value === 'spark' && depthRenderer) {
    const { clientWidth: width, clientHeight: height } = canvas;
    // Spark renders with its own camera. Refresh the CPU projections before
    // drawing the point-ID buffer for the current pose.
    const project = projection(width, height);
    for (const point of scene.points) project(point.coord, point);
    depthRenderer.draw(scene.points, width, height, canvasPixelRatio(width, height), Number(pointSize.value), 0, false, view, false, false);
  }
  if (renderMode.value !== 'raw' && depthRenderer) {
    const samples = sampleControl.checked && activeSamples(true);
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const exact = samples && lodSampleSlot(samples, Math.floor(y*samples.h/h)*samples.w + Math.floor(x*samples.w/w)) >= 0;
    return depthRenderer.pick(x, y, w, h, exact ? .01 : 8);
  }
  const size = Number(pointSize.value);
  let closest = null;
  let best = 8 ** 2;
  for (const p of scene.canvasOrder) {
    const dx = Math.abs(p.sx - x), dy = Math.abs(p.sy - y);
    const half = size * (1 + p.depth * .17) * (p.sizeFactor ?? 1) / 2;
    if (dx <= half && dy <= half) {
      closest = p;
      best = 0;
    } else if (dx ** 2 + dy ** 2 <= best) {
      closest = p;
      best = dx ** 2 + dy ** 2;
    }
  }
  return closest?.i ?? null;
}

function inspectChange() {
  syncFrame();
  const candidates = scene.points.filter(p => p.changed && p.sx >= 0 && p.sx < canvas.clientWidth &&
    p.sy >= 0 && p.sy < canvas.clientHeight);
  // Sample candidates spatially across the original order, with bounded readbacks.
  const steps = Math.min(32, candidates.length);
  for (let i = 0; i < steps; i++) {
    const p = candidates[Math.floor((i + .5) * candidates.length / steps)];
    const hit = pickPoint(p.sx, p.sy);
    if (!scene.info.changed[hit]) continue;
    selected = new Set([hit]);
    showSelection();
    schedule();
    return;
  }
  byId('selection').textContent = '请旋转或缩小视图，露出变化点后再选取。';
}

function select(x, y, box, mode) {
  if (!scene) return;
  if (!box && sampleControl.checked) {
    syncFrame(true);
    if (inspectExtra(x, y)) return;
  }
  editor.clearFull();
  syncFrame(true);
  if (mode === 'replace') selected.clear();
  const mark = i => mode === 'remove' ? selected.delete(i) : selected.add(i);
  if (box) {
    const [left, right] = [Math.min(x, box.startX), Math.max(x, box.startX)];
    const [top, bottom] = [Math.min(y, box.startY), Math.max(y, box.startY)];
    const project = projection(canvas.clientWidth, canvas.clientHeight);
    for (const p of scene.points) {
      if (renderMode.value === 'spark') project(p.coord, p);
      if (p.sx >= left && p.sx <= right && p.sy >= top && p.sy <= bottom) mark(p.i);
    }
  } else {
    const hit = pickPoint(x, y);
    if (hit !== null) mark(hit);
  }
  showSelection();
  schedule();
}

function selectFullBox(x, y, gesture) {
  const box = gesture.full;
  if (canvas.clientWidth !== box.width || canvas.clientHeight !== box.height ||
      renderMode.value === 'spark') {
    report('框选时视口或渲染方式有变化，请重新拖框。');
    return;
  }
  Object.assign(box, { kind: 'box',
    left: Math.min(x, gesture.startX), right: Math.max(x, gesture.startX),
    top: Math.min(y, gesture.startY), bottom: Math.max(y, gesture.startY) });
  const project = cameraProjection(box.width, box.height, box.view);
  const pixel = {};
  selected.clear();
  for (const point of scene.points) {
    if (inEditBox(project(...point.coord, pixel), box)) selected.add(point.i);
  }
  showSelection();
  editor.scanBox(box);
}

function reset() {
  bookmarks.reset();
  clearDetail();
  cancelPan();
  panKey = false;
  editor.clearFull();
  view = { ...initialView };
  if (scene?.range && canvas.clientWidth && canvas.clientHeight) {
    // Leave room for the selected point even on tilted, nearly planar clouds.
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const project = projection(w, h);
    let edge = 1;
    const pixel = {};
    for (const point of scene.points) {
      project(point.coord, pixel);
      edge = Math.max(edge, Math.abs(pixel.sx - w * .5) / (w * .46),
        Math.abs(pixel.sy - h * .48) / (h * .43));
    }
    view.zoom /= edge;
  }
  selected.clear();
  showSelection();
  schedule();
}

// Keep a strip of the projected scene bounds reachable even at high zoom.
// Use the scene box, never the changing subset of points in a LOD frame.
function constrainPan(camera = view, viewport) {
  if ((!camera.panX && !camera.panY) || !scene?.box.length) return;
  const w = viewport?.width ?? canvas.clientWidth, h = viewport?.height ?? canvas.clientHeight;
  const scale = Math.min(w * .36, h * .60) * camera.zoom;
  if (!scale) return;
  const project = cameraProjection(w, h, { ...camera, panX: 0, panY: 0 });
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  const [xs, ys, zs] = scene.box, p = {};
  for (const x of xs) for (const y of ys) for (const z of zs) {
    project(x, y, z, p);
    left = Math.min(left, p.sx);
    right = Math.max(right, p.sx);
    top = Math.min(top, p.sy);
    bottom = Math.max(bottom, p.sy);
  }
  // At overview zoom the extreme box corners may contain no points. Keep
  // the scene center on screen there, and allow more travel as we zoom in.
  const travel = Math.max(0, camera.zoom - 1) * Math.min(w, h);
  const limit = (v, low, high, extent) => Math.max(Math.max(low, -extent - travel) / scale,
    Math.min(Math.min(high, extent + travel) / scale, v ?? 0));
  camera.panX = limit(camera.panX, .1 * w - right, .9 * w - left, .4 * w);
  camera.panY = limit(camera.panY, .1 * h - bottom, .9 * h - top, .38 * h);
}

function zoom(factor, anchor) {
  const next = Math.max(.18, Math.min(12, view.zoom * factor));
  if (next === view.zoom) return;
  if (anchor && scene?.normal && renderMode.value !== 'spark') {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const shift = (1 / next - 1 / view.zoom) / Math.min(w * .36, h * .60);
    view.panX = (view.panX ?? 0) + (anchor.offsetX - w / 2) * shift;
    view.panY = (view.panY ?? 0) + (anchor.offsetY - h * .48) * shift;
  }
  view.zoom = next;
  constrainPan();
  schedule();
}

const boxButton = byId('box');
const detailButton = byId('detail-focus');
const detailHint = byId('detail-hint');
let locating = false, detailBack = null, pendingFocus = null;

// A location is not an editable selection. A typed point number may keep
// one standalone source row, never the old LOD buffers.
function clearDetail(restore = false) {
  pendingFocus = null;
  const reference = detailBack?.record;
  if (restore && detailBack) view = detailBack.before;
  detailBack = null;
  locating = false;
  canvas.classList.remove('locating');
  detailHint.textContent = '';
  setPointResult('');
  if (reference && !selected.size) showSelection();
}

function refreshDetail() {
  refreshRimRetry();
  bookmarks.refresh();
  const hidden = !scene?.lod || renderMode.value === 'spark' || !lodEnabled.checked;
  if (detailButton.hidden !== hidden) detailButton.hidden = hidden;
  refreshPointFocus(hidden);
  if (hidden) return;
  const blocked = pendingFocus || selected.size || editor.inputBusy() || editor.fullBox() ||
    boxButton.getAttribute('aria-pressed') === 'true' || heldBy !== null;
  if (blocked && locating) clearDetail();
  const disabled = Boolean(blocked || (!detailBack && !locating && (!scene.points.length || !lod.currentView())));
  if (detailButton.disabled !== disabled) detailButton.disabled = disabled;
  const label = detailBack ? '返回视角' : locating ? '取消定位' : '定位细节';
  if (detailButton.textContent !== label) {
    detailButton.textContent = label;
    detailButton.setAttribute('aria-pressed', String(locating));
    canvas.classList.toggle('locating', locating);
  }
  if (!locating) {
    const hint = selected.size ? '清除选点后可' + label :
      (editor.fullBox() || boxButton.getAttribute('aria-pressed') === 'true') ? '退出框选并切回预览范围后可' + label :
      detailBack && sameCamera(view, detailBack.after)
        ? '定位参照 · 原文件第 ' + number.format(detailBack.index + 1) + ' 点 · 可返回此前视角' : '';
    if (detailHint.textContent !== hint) detailHint.textContent = hint;
  }
}

detailButton.addEventListener('click', () => {
  refreshDetail();
  if (detailButton.hidden || detailButton.disabled || gesture) return;
  if (locating || detailBack) {
    clearDetail(true);
    lod.consider(true);
    schedule();
  } else {
    locating = true;
    detailHint.textContent = '点击画面中的实测点，居中放大 · Esc 取消';
  }
  refreshDetail();
});

function setPointResult(text) {
  const result = byId('point-result');
  if (result.textContent !== text) result.textContent = text;
  if (result.hidden !== !text) result.hidden = !text;
}

function refreshPointFocus(hidden) {
  const button = byId('point-focus');
  const show = !hidden && scene.range?.file instanceof File && !scene.range.review;
  if (button.hidden === show) {
    button.hidden = !show;
    const order = byId('locate-point');
    order.textContent = show ? '按点序' : '定位';
    order.classList.toggle('primary', !show);
    order.title = show ? '退出空间细节，按点序重新打开附近的连续记录。' : '';
    if (!show) setPointResult('');
  }
  if (!show) {
    if (button.disabled && !editor.inputBusy()) button.disabled = false;
    return;
  }
  const busy = Boolean(pendingFocus || editor.inputBusy());
  if (button.disabled !== busy) button.disabled = busy;
  const ref = detailBack;
  if (!ref?.record || scene.lod.preview || ref.lastId === scene.lod.viewId || !lod.currentView()) return;
  ref.lastId = scene.lod.viewId;
  const current = scene.info.indexes.includes(ref.index) ? '已在当前采样内' : '不在当前采样内';
  setPointResult('第 ' + number.format(ref.index + 1) + ' 点' + current + '。蓝圈标出原始坐标的投影，可能被遮挡。');
}

function centerOnPoint(coord) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return null;
  const target = { ...view, zoom: Math.min(12, Math.max(4, view.zoom * 2)) };
  const project = () => cameraProjection(w, h, target)(...coord, {});
  const pixel = project();
  const scale = Math.min(w * .36, h * .60) * target.zoom;
  target.panX = (target.panX ?? 0) + (w / 2 - pixel.sx) / scale;
  target.panY = (target.panY ?? 0) + (h / 2 - pixel.sy) / scale;
  constrainPan(target);
  const p = project();
  return Math.hypot(p.sx - w / 2, p.sy - h / 2) < .01 && p.depth < 1 / .22 ? target : null;
}

function focusBlocked() {
  if (!scene?.lod || !lodEnabled.checked || scene.range?.review || renderMode.value === 'spark' ||
      !scene.range?.file || viewerSource() !== scene.range.file) return '请先打开单个大文件并启用空间细节。';
  if (gesture || heldBy !== null || locating || detailBack) return '请先结束操作或返回定位前的视角。';
  if (selected.size || editor.inputBusy() || editor.fullBox() || editor.bookmarkBlocked() ||
      boxButton.getAttribute('aria-pressed') === 'true') return '请先退出框选、选点或编辑状态。';
  if (!byId('bookmark-undo').hidden || byId('bookmark-dialog').open)
    return '请先关闭或撤回视角书签。';
  if (scene.lod.warning || !lod.currentView() || meshJob?.worker || inferJob?.worker)
    return '请等当前视图停稳后重试。';
  return '';
}

async function focusOriginal(index) {
  if (pendingFocus) return;
  const reason = focusBlocked();
  if (reason) return setPointResult(reason);
  const { info, data, normal, range } = scene;
  const { stride, dataOffset, points } = info;
  const offset = dataOffset + stride * index;
  if (!Number.isSafeInteger(index) || index < 0 || index >= points ||
      !Number.isSafeInteger(offset) || offset < dataOffset || offset + stride > range.file.size)
    return setPointResult('点号或记录位置无效。');
  const token = pendingFocus = {};
  const before = { ...view };
  setPointResult('正在定位原始点…');
  refreshDetail();
  try {
    const i = info.indexes.indexOf(index);
    const start = data.byteOffset + i * stride;
    const row = i >= 0 ? data.buffer.slice(start, start + stride)
      : await readBlock(range.file.slice(offset, offset + stride));
    if (pendingFocus !== token) return;
    if (scene.info !== info || Number(pointNumber.value) !== index + 1 ||
        !sameCamera(before, view) || focusBlocked()) return setPointResult('视图或点号已变化，请重新定位。');
    if (row.byteLength !== stride) return setPointResult('未能读到完整的原始记录。');
    const record = new DataView(row);
    const coord = ['x', 'y', 'z'].map((name, axis) => {
      const value = readValue(record, stride, 0, info.fields.find(f => f.name === name));
      return (value / normal.magnitude - normal.center[axis]) / normal.span * 2;
    });
    if (!coord.every(Number.isFinite)) return setPointResult('该点的 XYZ 不是有限值，无法定位。');
    const target = centerOnPoint(coord);
    if (!target) return setPointResult('该点超出当前视图的可定位范围，可用“按点序”查看原始记录。');
    detailBack = { before, after: { ...target }, index, coord, record };
    view = target;
    showSelection();
    lod.consider(true);
    schedule();
  } catch {
    if (pendingFocus === token) setPointResult('未能读取原始点，请重新打开文件。');
  } finally {
    if (pendingFocus === token) {
      pendingFocus = null;
      refreshDetail();
    }
  }
}

// Project the record independently of the visible sample. Never insert it
// into the draw list, the depth/ID buffer, a mesh or the editable selection.
function drawPointReference(width, height) {
  if (!detailBack?.record || !width || !height) return;
  const { sx, sy, depth } = projection(width, height)(detailBack.coord);
  if (!(depth < 1 / .22 && sx >= 0 && sx < width && sy >= 0 && sy < height)) return;
  context.save();
  context.beginPath();
  context.arc(sx, sy, 9, 0, Math.PI * 2);
  context.strokeStyle = '#09171f';
  context.lineWidth = 5;
  context.stroke();
  context.strokeStyle = '#9ce7f7';
  context.lineWidth = 2;
  context.stroke();
  context.font = 'bold 12px monospace';
  const label = '#' + number.format(detailBack.index + 1);
  const w = context.measureText(label).width + 14;
  const x = sx + w + 14 < width ? sx + 14 : sx - w - 14;
  const y = Math.max(2, Math.min(height - 24, sy - 11));
  context.fillStyle = '#09171fee';
  context.fillRect(x, y, w, 22);
  context.fillStyle = '#9ce7f7';
  context.fillText(label, x + 7, y + 15);
  context.restore();
}

function locateDetail(event) {
  syncFrame(true);
  refreshDetail();
  if (!locating || !lod.currentView()) return;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const { offsetX: x, offsetY: y } = event;
  // On estimated surfaces require an actual point ID at this pixel.
  // The ordinary nearest-point tolerance could jump across a filled hole.
  const strict = renderMode.value === 'depth' && view.zoom >= 2 && lodCoverage.checked &&
    (meshControl.checked || lodReconstruct.checked || activeSamples());
  const hit = strict ? depthRenderer.pick(x, y, w, h, .01) : pickPoint(x, y);
  const point = scene.points[hit], index = scene.info.indexes[hit];
  if (!point || point.i !== hit || !Number.isInteger(index) || index < 0 || index >= scene.info.points) {
    detailHint.textContent = '未找到实测点，请换个位置或取消定位';
    return;
  }
  const before = view, target = centerOnPoint(point.coord);
  if (!target) {
    detailHint.textContent = '该点超出可定位范围，请换个位置';
    return;
  }
  view = target;
  locating = false;
  detailBack = { before, after: { ...view }, index, at: event.timeStamp, x, y };
  refreshDetail();
  schedule();
}

byId('edit-scope').addEventListener('change', refreshDetail);
document.addEventListener('keydown', event => {
  if (!locating || event.key !== 'Escape' || document.querySelector('dialog[open]') ||
      event.target.closest('select, input, textarea, [contenteditable]')) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  clearDetail();
  refreshDetail();
}, true);
let panKey = false;
if (matchMedia('(pointer: coarse)').matches) {
  byId('gestures').firstChild.textContent = '单指旋转 · 点按取点';
  byId('nav-hint').textContent = ' · 双指缩放和平移';
}

// A second contact consumes the first tap, even where pinching is disabled.
// Stop on the first lift. A remaining non-primary finger cannot select a row.
function endTouch(cancel) {
  if (!gesture?.touch) return;
  const last = gesture;
  gesture = null;
  if (cancel && last.pan) view = last.pinch ? last.pan : { ...view, ...last.pan };
  for (const id of [last.id, last.pinch?.id]) {
    if (id !== undefined && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
  }
  if (!cancel) lod.consider(true);
  schedule();
}

function beginPinch(event) {
  const first = gesture;
  if (!first?.touch || first.id === event.pointerId) return;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const { offsetX: x, offsetY: y } = event;
  const span = Math.hypot(first.x - x, first.y - y);
  if (first.pinch || first.box || first.locate || first.pan || heldBy !== null ||
      editor.inputBusy() || editor.fullBox() || renderMode.value === 'spark' ||
      !scene?.normal || !w || !h || span < 20) return endTouch(false);
  const unit = Math.min(w * .36, h * .60);
  const pinch = { id: event.pointerId, x, y, w, h, unit, span,
    anchorX: ((first.x + x) / 2 - w / 2) / (unit * view.zoom),
    anchorY: ((first.y + y) / 2 - h * .48) / (unit * view.zoom) };
  canvas.setPointerCapture(event.pointerId);
  gesture = { ...first, pinch, pan: { ...view } };
}

function movePinch(event) {
  const { pinch, pan, id } = gesture;
  if (event.pointerId !== id && event.pointerId !== pinch.id) return;
  const { w, h, unit, span, anchorX, anchorY } = pinch;
  if (w !== canvas.clientWidth || h !== canvas.clientHeight) return endTouch(true);
  const contact = event.pointerId === id ? gesture : pinch;
  contact.x = event.offsetX;
  contact.y = event.offsetY;
  const distance = Math.max(20, Math.hypot(gesture.x - pinch.x, gesture.y - pinch.y));
  // Map the original midpoint to the live midpoint using the actual clamped
  // focal length. The same projection works at every depth, including pans.
  view.zoom = Math.max(.18, Math.min(12, pan.zoom * distance / span));
  const scale = unit * view.zoom;
  view.panX = (pan.panX ?? 0) + ((gesture.x + pinch.x) / 2 - w / 2) / scale - anchorX;
  view.panY = (pan.panY ?? 0) + ((gesture.y + pinch.y) / 2 - h * .48) / scale - anchorY;
  constrainPan();
  gesture.moved = true;
  schedule();
}

function cancelPan() {
  if (gesture?.touch) return endTouch(true);
  if (!gesture?.pan) return;
  const { id, pan } = gesture;
  gesture = null;
  Object.assign(view, pan);
  if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
  schedule();
}

// Respect Space on buttons, inputs and the hold-to-hide control.
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && gesture?.pan) {
    event.preventDefault();
    event.stopImmediatePropagation();
    cancelPan();
    return;
  }
  if (event.key !== ' ' || event.altKey || event.ctrlKey || event.metaKey ||
      renderMode.value === 'spark' || boxButton.getAttribute('aria-pressed') === 'true' ||
      (event.target !== canvas && !(event.target === document.body && canvas.matches(':hover')))) return;
  event.preventDefault();
  if (!event.repeat) panKey = true;
});
window.addEventListener('keyup', event => { if (event.key === ' ') panKey = false; });
window.addEventListener('blur', () => { panKey = false; cancelPan(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) endTouch(true); });
canvas.addEventListener('blur', () => { panKey = false; });
canvas.addEventListener('auxclick', event => { if (event.button === 1) event.preventDefault(); });
boxButton.addEventListener('click', () => {
  endTouch(true);
  if (locating) clearDetail();
  const active = boxButton.getAttribute('aria-pressed') !== 'true';
  boxButton.setAttribute('aria-pressed', String(active));
  canvas.classList.toggle('box', active);
  refreshDetail();
  if (scene?.lod) schedule();
});
canvas.addEventListener('pointerdown', event => {
  const touch = event.pointerType === 'touch';
  if (touch && gesture) return beginPinch(event);
  if (touch && (!event.isPrimary || heldBy !== null)) return;
  if (gesture || editor.inputBusy()) return;
  // Preserve the layer under the pointer during a keyboard comparison.
  const compare = sampleControl.checked && scene?.lod?.realSamples ? heldControl : null;
  if (compare) event.preventDefault();
  else if (heldControl === pointsHold) releaseInference();
  const box = boxButton.getAttribute('aria-pressed') === 'true';
  const pan = scene?.normal && renderMode.value !== 'spark' &&
    (event.button === 1 || (event.button === 0 && panKey && !box));
  if (!pan && event.button !== 0) return;
  if (pan) {
    event.preventDefault();
    canvas.focus({ preventScroll: true });
  }
  const { offsetX: x, offsetY: y } = event;
  const plain = !pan && !box && !event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey;
  if (locating && !plain) clearDetail();
  // A second tap at the same place belongs to the positioning gesture.
  const repeat = plain && detailBack && event.timeStamp - detailBack.at < 500 &&
    Math.hypot(x - detailBack.x, y - detailBack.y) <= 8;
  gesture = { id: event.pointerId, touch, x, y, startX: x, startY: y, moved: false,
    locate: locating || repeat,
    mode: event.altKey ? 'remove' : event.shiftKey ? 'add' : byId('edit-mode').value,
    box: box && !pan, pan: pan ? { panX: view.panX ?? 0, panY: view.panY ?? 0 } : null };
  if (compare) gesture.compare = compare;
  if (gesture.box && editor.fullBox() && scene?.normal) {
    gesture.full = { view: { ...view }, width: canvas.clientWidth, height: canvas.clientHeight,
      normal: scene.normal };
  }
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove', event => {
  if (gesture?.pinch) return movePinch(event);
  if (gesture?.id !== event.pointerId) return;
  const { offsetX: x, offsetY: y } = event;
  gesture.moved ||= Math.hypot(x - gesture.startX, y - gesture.startY) > 4;
  if (gesture.moved && gesture.pan) {
    const scale = Math.min(canvas.clientWidth * .36, canvas.clientHeight * .60) * view.zoom;
    if (scale) {
      view.panX = gesture.pan.panX + (x - gesture.startX) / scale;
      view.panY = gesture.pan.panY + (y - gesture.startY) / scale;
      constrainPan();
    }
  } else if (gesture.moved && !gesture.box) {
    view.yaw += (x - gesture.x) * .008;
    view.pitch = Math.max(-1.53, Math.min(1.53, view.pitch + (y - gesture.y) * .008));
  }
  Object.assign(gesture, { x, y });
  // Until the click threshold is crossed, nothing has moved. Replaying
  // the full static surface here stalls the first actual rotation frame.
  if (gesture.moved) schedule();
});
canvas.addEventListener('pointerup', event => {
  if (gesture?.pinch && (gesture.id === event.pointerId || gesture.pinch.id === event.pointerId)) {
    return endTouch(false);
  }
  if (gesture?.id !== event.pointerId) return;
  const last = gesture;
  gesture = null;
  if (!last.moved && last.compare && heldControl !== last.compare) return;
  if (last.locate && !last.moved) {
    if (locating) locateDetail(event);
    lod.consider(true);
    return;
  }
  if (last.pan || (last.moved && !last.box)) {
    // Even a stationary middle press may have blocked an incoming view.
    lod.consider(true);
    return;
  } else if (last.moved && last.box && editor.fullBox()) {
    if (last.full) selectFullBox(event.offsetX, event.offsetY, last);
  } else {
    select(event.offsetX, event.offsetY, last.moved ? last : null, last.mode);
  }
  schedule();
});
canvas.addEventListener('pointercancel', event => {
  if (gesture?.id === event.pointerId || gesture?.pinch?.id === event.pointerId) cancelPan();
});
canvas.addEventListener('lostpointercapture', event => {
  if (gesture?.pinch?.id === event.pointerId) return endTouch(true);
  if (gesture?.id !== event.pointerId) return;
  if (gesture.pan) return cancelPan();
  gesture = null;
  schedule();
});
canvas.addEventListener('wheel', event => {
  event.preventDefault();
  if (gesture?.full || gesture?.pan) return;
  const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
  const previousZoom = view.zoom;
  zoom(Math.exp(-event.deltaY * multiplier * .0015), event.altKey ? event : null);
  // Keep the first frame on WebGL. Only switch for a later wheel event
  // that has already waited over 64 ms, never for a drag or precise pick.
  if (scene?.lod && !gesture && view.zoom !== previousZoom) {
    if (motionPass?.view.yaw !== view.yaw || motionPass.view.pitch !== view.pitch) motionPass = {};
    motionPass.view = { ...view };
    if (motionPass.drawn && !motionPass.failed && performance.now() - event.timeStamp > 64) motionPass.slow = true;
  }
  // Start coalescing at the input event, even if the previous frame is
  // still rendering. Each tick restarts the quiet period for this pose.
  lod.consider(false, true);
}, { passive: false });
canvas.addEventListener('keydown', event => {
  if (bookmarks.keydown(event)) return;
  if (gesture?.full || gesture?.pan) return;
  switch (event.key) {
    case 'ArrowLeft': view.yaw -= .12; break;
    case 'ArrowRight': view.yaw += .12; break;
    case 'ArrowUp': view.pitch = Math.max(-1.53, view.pitch - .12); break;
    case 'ArrowDown': view.pitch = Math.min(1.53, view.pitch + .12); break;
    case '+': case '=': zoom(1.15); break;
    case '-': zoom(1 / 1.15); break;
    default: return;
  }
  event.preventDefault();
  schedule();
});

byId('reset').addEventListener('click', reset);
byId('clear').addEventListener('click', () => { editor.clearFull(); selected.clear(); showSelection(); schedule(); });
fields.addEventListener('change', recolor);
colorSide.addEventListener('change', recolor);
markChanges.addEventListener('change', () => {
  if (scene) showDiff(scene.info, scene.points);
  schedule();
});
renderMode.addEventListener('change', () => {
  cancelPan();
  panKey = false;
  if (locating) clearDetail();
  if (surfaceSession && renderMode.value !== 'depth') leaveSurfacePreview(false, true);
  if (renderMode.value === 'spark') {
    delete view.panX;
    delete view.panY;
    lod.stop();
  }
  updateRendererControls();
});
edl.addEventListener('input', () => {
  byId('edl-value').value = Number(edl.value).toFixed(1);
  schedule();
});
sparkEdlEnabled.addEventListener('change', () => {
  sparkEdl.disabled = !sparkEdlEnabled.checked;
  schedule();
});
sparkEdl.addEventListener('input', () => {
  byId('spark-edl-value').value = Number(sparkEdl.value).toFixed(1);
  schedule();
});
surfaceLight.addEventListener('change', schedule);
surfels.addEventListener('change', schedule);
lodCoverage.addEventListener('change', updateRendererControls);
lodReconstruct.addEventListener('change', schedule);
meshControl.addEventListener('change', updateRendererControls);
inferControl.addEventListener('change', updateRendererControls);
inferMark.addEventListener('change', schedule);
inferSupport.addEventListener('change', updateRendererControls);
// A preset owns only the switches it changes. Do not move the camera or
// enable disk refinement. Switching the LOD point set would clear a selection.
function canComparePoints() {
  return surfaceSession && lodCoverage.checked && (!gesture || (gesture.compare && !gesture.moved)) && !editor.inputBusy() &&
    !meshJob?.worker && !inferJob?.worker && scene?.points.length && lod.currentView();
}

// Reuse only settled geometry. In expanded mode a new control row would
// resize the stage, invalidating the very surface it was meant to compare.
function canPinLayer(ignorePanel = false) {
  return surfaceSession && (ignorePanel || !surfaceOptions.hidden) && !inferHold.hidden &&
    (canvas.parentElement.classList.contains('bookmark-frame') ||
      (!selected.size && !editor.fullBox() && !editor.bookmarkBlocked() &&
       boxButton.getAttribute('aria-pressed') !== 'true')) &&
    !document.documentElement.classList.contains('canvas-expanded') &&
    !sampleControl.checked && !lodReconstruct.checked && !editor.inputBusy() &&
    !meshJob?.worker && !inferJob?.worker && !inferJob?.surface?.rimTimeout &&
    lod.currentView() && settledLodPose(scene.lod);
}
function refreshLayerChoices() {
  const hidden = !canPinLayer();
  if (layerChoices.hidden !== hidden) layerChoices.hidden = hidden;
  if (hidden && pinnedLayer) { pinnedLayer = null; schedule(); }
  if (hidden) return;
  const layer = heldControl || pinnedLayer;
  const key = layer === pointsHold ? 'points' : layer === inferHold ? 'mesh' : 'all';
  for (const button of layerChoices.children) {
    const pressed = String(button.dataset.layer === key);
    if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
  }
}
layerChoices.addEventListener('click', event => {
  if (heldControl || gesture || !canPinLayer()) return;
  const mode = event.target.dataset.layer;
  if (!mode) return;
  pinnedLayer = mode === 'points' ? pointsHold : mode === 'mesh' ? inferHold : null;
  // The bookmark controls can sit below a phone's initial viewport.
  // Only bring the canvas back if the tapped controls will stay visible.
  const top = canvas.getBoundingClientRect().top;
  if (top < 0 && layerChoices.getBoundingClientRect().bottom - top + 16 <= innerHeight)
    window.scrollBy(0, top - 8);
  schedule();
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !pinnedLayer || heldControl || gesture || event.defaultPrevented ||
      (event.target !== canvas && !layerChoices.contains(event.target))) return;
  pinnedLayer = null;
  schedule();
});

function refreshSurfacePreview() {
  refreshDetail();
  const active = Boolean(surfaceSession);
  const hidden = byId('lod-label').hidden;
  if (surfaceToggle.hidden !== hidden) surfaceToggle.hidden = surfaceNote.hidden = hidden;
  refreshLayerChoices();
  if (hidden) return;
  const blocked = selected.size && (active ? !surfaceSession.lod : !lodEnabled.checked);
  const reason = !depthRenderer ? '曲面预览需要 WebGL2' :
    renderMode.value === 'spark' ? '请先切换到深度点' :
    editor.inputBusy() ? '处理完成后可切换预览' :
    blocked ? '请先清除选点，再切换预览' : '';
  if (surfaceToggle.disabled !== Boolean(reason)) surfaceToggle.disabled = Boolean(reason);
  const note = reason || (heldControl === pointsHold ? '当前视图的同一批原始点 · 松开恢复' :
    !heldControl && pinnedLayer ? (pinnedLayer === pointsHold
      ? '仅显示实测主点 · 点「含推断」恢复' : '已隐藏推断 · 网格为估计面') :
    !active ? (scene?.range?.focus < 0 && !lodEnabled.checked
      ? '点序抽样可能呈条带，点「曲面预览」看全景 · 含推断，仅供预览' : '含推断，仅供预览') :
    !lodCoverage.checked || !meshControl.checked || !inferControl.checked ? '已手动调整 · 退出时恢复原设置' :
    view.zoom < 2 ? (scene?.lod ? '「定位细节」可居中放大 · 2 倍起显示推断，仅供预览' :
      '放大到 2 倍并停稳后显示推断 · 仅供查看') :
    surfaceOptions.hidden && canPinLayer(true) && !canvas.parentElement.classList.contains('bookmark-frame') ?
      '点「调整」对照图层 · 推断可能遮住真实开口' :
    '推断仅供预览，可能遮住真实开口');
  if (surfaceNote.textContent !== note) surfaceNote.textContent = note;
  if (active) {
    const disabled = !canComparePoints();
    if (pointsHold.disabled !== disabled) pointsHold.disabled = disabled;
  }
}

function showSurfaceOptions(expanded) {
  surfaceOptions.hidden = !expanded;
  if (!expanded && pinnedLayer) { pinnedLayer = null; schedule(); }
  refreshLayerChoices();
  surfaceAdjust.setAttribute('aria-expanded', String(expanded));
  surfaceAdjust.textContent = expanded ? '收起调整' : '调整';
}

function showSurfaceSession(active) {
  surfaceToggle.parentElement.classList.toggle('previewing', active);
  surfaceToggle.setAttribute('aria-pressed', String(active));
  surfaceToggle.querySelector('span').textContent = active ? '退出预览' : '曲面预览';
  surfaceAdjust.hidden = pointsHold.hidden = !active;
  showSurfaceOptions(!active);
  updateRendererControls();
  refreshSurfacePreview();
}

function leaveSurfacePreview(stopped = false, keepMode = false) {
  if (!surfaceSession) return;
  const previous = surfaceSession;
  surfaceSession = null;
  releaseInference();
  for (const [control, checked] of previous.switches) control.checked = checked;
  if (!keepMode && depthRenderer) renderMode.value = previous.mode;
  if (!stopped && !previous.lod && !selected.size) lod.pause();
  previous.restoreRefinement();
  showSurfaceSession(false);
}

surfaceAdjust.addEventListener('click', () => showSurfaceOptions(surfaceOptions.hidden));
surfaceToggle.addEventListener('click', () => {
  refreshSurfacePreview();
  if (surfaceToggle.hidden || surfaceToggle.disabled || gesture) return;
  if (locating) clearDetail();
  if (surfaceSession) return leaveSurfacePreview();
  const controls = [lodCoverage, lodReconstruct, meshControl, inferControl, inferMark, inferSupport];
  surfaceSession = { lod: lodEnabled.checked, mode: renderMode.value,
    switches: controls.map(c => [c, c.checked]), restoreRefinement: lod.saveRefinement() };
  renderMode.value = 'depth';
  lodCoverage.checked = meshControl.checked = inferControl.checked = inferMark.checked = true;
  showSurfaceSession(true);
  if (!lodEnabled.checked) lodEnabled.click();
  if (!lodEnabled.checked) leaveSurfacePreview(true);
});

// The two momentary views share capture and cancellation, but only the
// original-point comparison omits the mesh and reverts the point footprints.
function releaseInference() {
  if (heldBy === null) return;
  const pointer = heldBy, button = heldControl;
  heldControl = heldBy = null;
  if (typeof pointer === 'number' && button.hasPointerCapture(pointer)) button.releasePointerCapture(pointer);
  button.setAttribute('aria-pressed', 'false');
  if (!button.hidden) schedule();
}
for (const button of [inferHold, pointsHold]) {
  function hold(input) {
    if (heldBy !== null || button.hidden || button.disabled ||
        (button === pointsHold && !canComparePoints())) return;
    if (typeof input === 'number') button.setPointerCapture(input);
    heldControl = button;
    heldBy = input;
    button.setAttribute('aria-pressed', 'true');
    schedule();
  }
  const release = () => { if (heldControl === button) releaseInference(); };
  button.addEventListener('pointerdown', event => {
    if (event.button === 0 && event.isPrimary) hold(event.pointerId);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    button.addEventListener(type, event => { if (event.pointerId === heldBy) release(); });
  }
  button.addEventListener('contextmenu', event => event.preventDefault());
  button.addEventListener('keydown', event => {
    if (event.key === 'Escape' && heldControl === button) {
      event.stopPropagation();
      release();
    } else if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) hold(event.key);
    }
  });
  button.addEventListener('keyup', event => { if (event.key === heldBy) release(); });
  button.addEventListener('blur', release);
}
window.addEventListener('blur', releaseInference);
window.addEventListener('pagehide', releaseInference);
document.addEventListener('visibilitychange', releaseInference);
pointSize.addEventListener('input', () => {
  if (scene?.range?.dense) detailSize = pointSize.value;
  else regularSize = pointSize.value;
  byId('size-label').value = pointSize.value;
  schedule();
});
byId('open').addEventListener('click', () => byId('file').click());
async function readFile(file) {
  if (file.size > 128 * MiB) throw new Error(`${file.name} 超过 128 MiB 整文件上限。大文件请单独打开小端 binary 或使用命令行 diff。`);
  return new Uint8Array(await readBlock(file));
}

byId('file').addEventListener('change', event => {
  const [file] = event.target.files;
  if (file) openCloud(file.name, [file]);
  event.target.value = '';
});

function jumpTo(focus, index, dense) {
  const { file, review } = scene.range;
  if (review) {
    openCloud(review.path, [review.before, file], focus, dense, { ...review, index });
  } else {
    openCloud(file.name, [file], focus, dense);
  }
}

highDetail.addEventListener('change', () => {
  jumpTo(scene.range.focus, scene.range.review?.index, highDetail.checked);
});

byId('report-jump').addEventListener('change', event => {
  const index = Number(event.target.value);
  const { review, dense } = scene.range;
  if (index >= 0) jumpTo(review.details[index].point - 1, index, dense);
});

rangeControls.addEventListener('submit', event => {
  event.preventDefault();
  if (!scene?.range || pointNumber.disabled) return;
  const value = pointNumber.value.trim();
  const point = Number(value);
  if (!/^\d+$/.test(value) || point < 1 || point > scene.info.points) {
    const notice = byId('notice');
    notice.textContent = `请输入 1 到 ${number.format(scene.info.points)} 之间的整数点号。`;
    notice.hidden = false;
    pointNumber.focus();
    return;
  }
  if (!byId('point-focus').hidden && event.submitter !== byId('locate-point')) {
    byId('notice').hidden = true;
    focusOriginal(point - 1);
    return;
  }
  const { review, dense } = scene.range;
  const index = review?.details.findIndex(item => item.point === point);
  jumpTo(point - 1, index, dense);
});

byId('show-overview').addEventListener('click', () => {
  const file = scene?.range?.file;
  if (file) openCloud(file.name, [file], -1, scene.range.dense);
});

function embedded(id) {
  return Uint8Array.from(atob(byId(id).textContent.trim()), c => c.charCodeAt(0));
}

function demo() {
  openCloud('合成道路', ['demo-data']);
}

const pairDialog = byId('pair-dialog');
const reportFile = byId('report-file');
const reportDetail = byId('report-detail');
const reportHint = byId('report-hint');
const defaultHint = reportHint.textContent;
const startPair = byId('start-pair');
let entries = [];

function detailLabel(item) {
  return `第 ${number.format(item.point)} 点 · ${item.field}[${item.component}] · ${item.expected} → ${item.actual}`;
}

function reportEntries(text) {
  const result = [];
  let lineNumber = 0;
  for (const line of text.split('\n')) {
    lineNumber++;
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw new Error(`报告第 ${lineNumber} 行不是有效的 JSON。`);
    }
    if (row?.type !== 'file' || row.status !== 'different' || row.points_compared !== true) continue;
    if (typeof row.path !== 'string' || !row.path || !Array.isArray(row.details)) {
      throw new Error(`报告第 ${lineNumber} 行缺少路径或差异明细。`);
    }
    if (row.path.length > 4096) throw new Error(`报告第 ${lineNumber} 行的路径过长。`);
    for (const d of row.details) {
      if (d?.kind !== 'component') continue;
      if (!Number.isInteger(d.point) || d.point < 1 || d.point > 2147483647 ||
          !Number.isSafeInteger(d.component) || d.component < 0 || typeof d.field !== 'string' ||
          !d.field || d.field.length > 128 || typeof d.expected !== 'string' || d.expected.length > 64 ||
          typeof d.actual !== 'string' || d.actual.length > 64) {
        throw new Error(`报告第 ${lineNumber} 行的点号、字段或数值格式有误。`);
      }
      if (result.length >= 4096) throw new Error('明细超过 4,096 条，请只保留需要复查的文件行。');
      result.push({ path: row.path, detail: d });
    }
  }
  if (!result.length) throw new Error('没有可定位的字段差异，请检查 diff-dir --jsonl 的输出及 --limit。');
  return result;
}

function clearReport() {
  reportFile.value = '';
  entries = [];
  reportDetail.replaceChildren();
  reportDetail.hidden = reportDetail.labels[0].hidden = byId('clear-report').hidden = true;
  reportHint.textContent = defaultHint;
  reportHint.classList.remove('invalid');
  startPair.textContent = '开始比较';
  startPair.disabled = false;
}

byId('clear-report').addEventListener('click', clearReport);
function showReportPath() {
  const { path } = entries[reportDetail.selectedIndex];
  reportHint.textContent = `共 ${entries.length} 条明细。当前文件为 ${path}。只复查原点号附近的连续记录。`;
}
reportDetail.addEventListener('change', showReportPath);
reportFile.addEventListener('change', async () => {
  const [file] = reportFile.files;
  if (!file) return clearReport();
  entries = [];
  reportDetail.hidden = reportDetail.labels[0].hidden = true;
  startPair.disabled = true;
  startPair.textContent = '核对并定位';
  byId('clear-report').hidden = false;
  reportHint.classList.remove('invalid');
  reportHint.textContent = '正在读取报告…';
  try {
    if (file.size > 4 * MiB) throw new Error('报告超过 4 MiB，请只保留要复查的文件行。');
    const text = await file.text();
    if (file !== reportFile.files[0]) return;
    entries = reportEntries(text);
    const options = document.createDocumentFragment();
    let group;
    for (const [i, { path, detail }] of entries.entries()) {
      if (!group || group.label !== path) {
        group = document.createElement('optgroup');
        group.label = path;
        options.append(group);
      }
      group.append(new Option(detailLabel(detail), String(i)));
    }
    reportDetail.replaceChildren(options);
    reportDetail.hidden = reportDetail.labels[0].hidden = false;
    showReportPath();
    startPair.disabled = false;
  } catch (error) {
    if (file !== reportFile.files[0]) return;
    reportHint.textContent = error.message;
    reportHint.classList.add('invalid');
  }
});

byId('compare').addEventListener('click', () => pairDialog.showModal());
byId('cancel-pair').addEventListener('click', () => pairDialog.close());
byId('pair-form').addEventListener('submit', event => {
  event.preventDefault();
  const [before] = byId('before-file').files;
  const [after] = byId('after-file').files;
  if (startPair.disabled) return;
  const entry = entries[reportDetail.selectedIndex];
  const details = entry && entries.filter(e => e.path === entry.path).map(e => e.detail);
  pairDialog.close();
  event.currentTarget.reset();
  clearReport();
  if (entry) {
    const review = { before, path: entry.path, details, index: details.indexOf(entry.detail) };
    openCloud(entry.path, [before, after], entry.detail.point - 1, false, review);
    return;
  }
  openCloud(`${before.name} → ${after.name}`, [before, after]);
});
function demoDiff() {
  openCloud('合成道路 · 变更前 → 变更后', ['demo-data', 'demo-after-data']);
}

byId('demo-diff').addEventListener('click', () => {
  pairDialog.close();
  demoDiff();
});
byId('inspect-change').addEventListener('click', inspectChange);
byId('demo').addEventListener('click', demo);
byId('dense-demo').addEventListener('click', () => openCloud('设备近景', ['dense-demo-data']));
function sample() {
  openCloud(byId('sample-data').dataset.label, ['sample-data']);
}
if (opensWithSample) {
  byId('color-demo').hidden = false;
  byId('color-demo').addEventListener('click', sample);
}
try {
  depthRenderer = createDepthRenderer(canvasFallback);
} catch {
  depthRenderer = null;
}
if (!depthRenderer) canvasFallback();
const editor = createPointEditor();
// Read-only packed files are never registered as editable sources.
function viewerSource() { return scene?.packedSource ?? editor.source(); }
const lod = createLodViewer(() => {
  endTouch(true);
  clearDetail(renderMode.value !== 'spark');
  bookmarks.reset(renderMode.value !== 'spark');
  leaveSurfacePreview(true);
});
const bookmarks = createViewBookmarks();
const spatialReview = createSpatialReview();
createGeometryReview();
new ResizeObserver(() => {
  // Expanding schedules a frame before the observer fires. Don't queue
  // another identical provisional pass at the same CSS and device size.
  const { clientWidth: w, clientHeight: h } = canvas;
  const ratio = canvasPixelRatio(w, h);
  if (scene?.lod && lodGeometry?.quick && lodGeometry.width === w && lodGeometry.height === h &&
      canvas.width === Math.round(w * ratio) && canvas.height === Math.round(h * ratio)) return;
  schedule();
}).observe(canvas);
if (opensWithDiff) demoDiff();
else if (opensWithSample) sample();
else demo();

// A normal import only changes the camera. Applying different sampling
// settings needs a separate confirmation and a verified file.
function createViewBookmarks() {
  const button = byId('view-bookmark'), undo = byId('bookmark-undo');
  const dialog = byId('bookmark-dialog'), input = byId('bookmark-file');
  const unit = byId('bookmark-unit');
  const save = byId('bookmark-save'), load = byId('bookmark-load');
  const saveGroup = byId('bookmark-save-group');
  const mixedHint = '换点云可把一份 PCD 和一份 JSON 一起拖到「打开 PCD」。当前点云的书签请单独选择。';
  const companionDialog = byId('companion-dialog');
  let pair = null, preparing = false;
  const adopt = byId('bookmark-adopt');
  const message = byId('bookmark-message'), refine = byId('lod-refine');
  const nav = byId('bookmark-nav'), position = byId('bookmark-position');
  const choice = byId('bookmark-jump');
  const prev = byId('bookmark-prev'), next = byId('bookmark-next');
  const stage = canvas.parentElement;
  let active = null, batch = null, revision = 0, offer = null;
  let jump = null;
  const camera = v => ({
    yaw: v.yaw, pitch: v.pitch, zoom: v.zoom, panX: v.panX ?? 0, panY: v.panY ?? 0,
  });
  function settings() {
    const state = { width: canvas.clientWidth, height: canvas.clientHeight,
      size: Number(pointSize.value), refine: !byId('lod-refine-label').hidden && refine.checked };
    if (!fitsBookmark(state)) Object.assign(state, {
      pixelWidth: canvas.width, pixelHeight: canvas.height, samples: sampleControl.checked,
    });
    return state;
  }
  function clearBatch() {
    if (!batch) return;
    dropJump();
    batch = null;
    saveGroup.hidden = true;
    load.hidden = false;
    nav.hidden = true;
    choice.replaceChildren();
    position.textContent = '';
  }
  function updateChoice(pages, at, text, reason) {
    if (!choice.length) {
      for (const [i, page] of pages.entries()) {
        const direction = page.pitch === Math.PI / 2 ? '俯视' : page.pitch === -Math.PI / 2 ? '仰视' :
          page.pitch === 0 ? '平视' : '斜视';
        const label = (i + 1) + '/' + pages.length + ' · ' + Number(page.zoom.toFixed(2)) + '× ' + direction;
        choice.add(new Option(label, String(i + 1)));
      }
    }
    // Let the user choose the current bookmark again after panning away.
    const moved = !jump && !sameCamera(pages[at], view);
    if (moved && choice.length === pages.length) {
      const hint = new Option('已移动 · ' + (at + 1) + '/' + pages.length, '');
      hint.disabled = hint.hidden = true;
      choice.add(hint);
    } else if (!moved && choice.length > pages.length) choice.remove(pages.length);
    const index = moved ? pages.length : at;
    if (choice.selectedIndex !== index) choice.selectedIndex = index;
    if (jump && choice.options[at].label !== text) choice.options[at].label = text;
    const disabled = !!reason && !canJump();
    if (choice.disabled !== disabled) choice.disabled = disabled;
  }
  function refresh() {
    const hidden = !lodEnabled.checked || !scene?.lod || !(viewerSource() instanceof File);
    if (preparing && dialog.open && (!blocked() || scene?.lod?.warning)) {
      filesChanged();
      if (scene.lod.warning) {
        controls(true);
        message.textContent = '空间细节加载不完整，请关闭后重试。';
      }
    }
    if (button.hidden !== hidden) button.hidden = hidden;
    if (undo.hidden !== !active) undo.hidden = !active;
    if (active?.wide) {
      const reason = frameIssue(active.wide);
      const label = reason ? '条件已变 · 可撤回' : '大画布 · 撤回书签';
      if (undo.textContent !== label) undo.textContent = label;
      if (undo.title !== reason) undo.title = reason;
    }
    if (!batch) return;
    if (hidden || batch.owner !== scene || batch.source !== viewerSource() ||
        editor.inputBusy() || editor.bookmarkBlocked()) return clearBatch();
    const state = settings();
    const reason = blocked() || (batch.size !== state.size || batch.refine !== state.refine
      ? '请恢复导入时的点大小和近景补载设置。' : '');
    if (jump && (!acceptKeys() || !sameCamera(jump.pose, view))) dropJump();
    if (jump && !jump.timer && !reason) deferJump(jump, 0);
    const { pages, index } = batch;
    const at = jump?.index ?? index;
    const text = (jump ? '待切 ' : '书签 ') + (at + 1) + '/' + pages.length + ' · ' + Number(pages[at].zoom.toFixed(2)) + '×';
    if (position.textContent !== text) position.textContent = text;
    updateChoice(pages, at, text, reason);
    const tip = reason || '画布按 Shift + ← / →，书签栏按 ← / →';
    if (nav.title !== tip) nav.title = tip;
    const first = Boolean(reason) || index === 0, last = Boolean(reason) || index === pages.length - 1;
    if (prev.disabled !== first) prev.disabled = first;
    if (next.disabled !== last) next.disabled = last;
    if (nav.hidden) nav.hidden = false;
  }
  function blocked(back = false) {
    if (gesture || heldBy !== null || locating || detailBack) return '请先结束操作或返回定位前的视角。';
    if (selected.size || editor.inputBusy() || editor.fullBox() || editor.bookmarkBlocked() ||
        boxButton.getAttribute('aria-pressed') === 'true') return '请先退出框选、选点或编辑状态。';
    if (!(viewerSource() instanceof File)) return '请先通过「打开 PCD」选择本地点云。';
    if (!scene?.lod || !lodEnabled.checked || renderMode.value === 'spark')
      return '请先开启「曲面预览」或空间细节，画面停稳后再试。';
    if (pendingFocus) return '请等待按点号定位完成。';
    if (!back && active?.wide) {
      const reason = frameIssue(active.wide);
      if (reason) return reason;
    }
    if (!back && (!scene.points.length || scene.lod.warning || !lod.currentView() ||
        meshJob?.worker || inferJob?.worker)) return '请等待点云加载完成并停稳后重试。';
    return '';
  }

  // A URL or a path is never a source. Bind the exact bytes and the
  // coordinate normalization to the bookmark, with bounded working memory.
  async function fingerprint(source, current) {
    const chunk = 4 * MiB;
    const digest = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const key = JSON.stringify([source.size, scene.info.points, scene.info.stride,
      scene.normal.magnitude, ...scene.normal.center, scene.normal.span]);
    const parts = new Uint8Array((1 + Math.ceil(source.size / chunk)) * 32);
    parts.set(await digest(new TextEncoder().encode(key)));
    for (let offset = 0; offset < source.size; offset += chunk) {
      if (!current()) return null;
      const bytes = await source.slice(offset, offset + chunk).arrayBuffer();
      if (bytes.byteLength !== Math.min(chunk, source.size - offset)) throw new Error();
      parts.set(await digest(bytes), (1 + offset / chunk) * 32);
    }
    return Array.from(await digest(parts), n => n.toString(16).padStart(2, '0')).join('');
  }

  function fitsBookmark({ width, height }) {
    return Number.isInteger(width) && Number.isInteger(height) &&
      width >= 160 && width <= 2048 && height >= 120 && height <= 1536 && width * height <= 2500000;
  }
  // Version 2 is a constraint on an already rendered, native expanded
  // canvas. Never pass these dimensions to CSS or a GPU allocation.
  function fitsWide(v) {
    const { width: w, height: h, pixelWidth: pw, pixelHeight: ph } = v;
    return !fitsBookmark(v) && [w,h,pw,ph].every(Number.isInteger) && typeof v.samples === 'boolean' &&
      w >= 1200 && h >= 120 && h <= 2160 && w <= pw && h <= ph &&
      pw <= Math.min(4096, w*2) && ph <= Math.min(4096, h*2) && pw*ph <= 3840*2160;
  }
  function frameIssue(v, checkGPU = false) {
    if (stage.classList.contains('bookmark-frame')) return '请先撤回普通书签。';
    if (!document.documentElement.classList.contains('canvas-expanded')) return '请先点「放大画布」再应用大画布书签。';
    if (sampleControl.checked !== v.samples)
      return byId('lod-samples-label').hidden ? '当前没有可用的附加实测点开关，请检查文件和渲染模式。' :
        '请手动' + (v.samples ? '勾选' : '取消') + '「大画布附加实测点」后再试。';
    const { width: w, height: h, pixelWidth: pw, pixelHeight: ph } = v;
    if (canvas.clientWidth !== w || canvas.clientHeight !== h)
      return '需画布 ' + w + '×' + h + '，当前 ' + canvas.clientWidth + '×' + canvas.clientHeight + '。请调整窗口和工具栏。';
    const ratio = canvasPixelRatio(w,h);
    if (canvas.width !== pw || canvas.height !== ph || Math.round(w*ratio) !== pw || Math.round(h*ratio) !== ph)
      return '需 ' + pw + '×' + ph + ' 物理像素。请检查屏幕和浏览器缩放。';
    if (renderMode.value !== 'depth' || !depthRenderer || (checkGPU && !depthRenderer.hasRaster(pw,ph)))
      return '需使用 WebGL2 深度点并等待同尺寸画布绘制完成。';
    return '';
  }
  // In a tall but narrow window the new controls may wrap. Reject before
  // changing the camera or sampling if the native view would lose a row.
  function roomForControls(wide, count) {
    const previous = [undo.hidden, undo.textContent, nav.hidden];
    undo.hidden = false;
    undo.textContent = '大画布 · 撤回书签';
    nav.hidden = count < 2;
    const fits = canvas.clientWidth === wide.width && canvas.clientHeight === wide.height;
    [undo.hidden, undo.textContent, nav.hidden] = previous;
    return fits;
  }
  async function readEntries(files) {
    if (files.length !== 1) return Promise.all(Array.from(files, f => f.size <= 1024 && f.text()));
    const file = files[0];
    if (file.size > 17 * 1024) return [];
    const text = await file.text(), array = text.trim();
    if (!array.startsWith('[')) return [file.size <= 1024 && text];
    // The existing format allows only flat ASCII objects with scalar
    // fields. Keep the raw entries for byte limits and duplicate-key checks.
    if (!array.endsWith(']') || /[^\t\n\r -~]/.test(text)) return [];
    const entries = array.slice(1, -1).split(/,(?=\s*\{)/);
    return entries.length >= 2 ? entries : [];
  }
  function parse(text) {
    const keys = ['moonpcd', 'file', 'width', 'height', 'size', 'refine', 'yaw', 'pitch', 'zoom', 'panX', 'panY'];
    // Every value is a scalar and only the hex digest is a string.
    // Check the colon count as JSON.parse alone accepts duplicate keys.
    if (text.length > 1024 || text.includes('\\')) return null;
    let v;
    try { v = JSON.parse(text); } catch { return null; }
    if (v?.moonpcd === 2) keys.push('pixelWidth', 'pixelHeight', 'samples');
    if (!v || text.split(':').length !== keys.length + 1 ||
        Object.keys(v).length !== keys.length || !keys.every(k => Object.hasOwn(v, k)) ||
        !(v.moonpcd === 1 && fitsBookmark(v) || v.moonpcd === 2 && fitsWide(v)) ||
        typeof v.file !== 'string' || !/^[a-f0-9]{64}$/.test(v.file) ||
        typeof v.refine !== 'boolean' || !Number.isFinite(v.size) || !Number.isInteger(v.size * 5) ||
        v.size < 1 || v.size > 6 || !Object.values(camera(v)).every(Number.isFinite) ||
        !Number.isFinite(v.panX) || !Number.isFinite(v.panY) ||
        Math.abs(v.yaw) > 1024 * Math.PI || Math.abs(v.pitch) > Math.PI / 2 ||
        v.zoom < .18 || v.zoom > 12 || Math.abs(v.panX) > 32 || Math.abs(v.panY) > 32) return null;
    return v;
  }

  // Preserve the CSS-pixel grid used by point selection. On narrow
  // screens transform the canvas itself, so pointer offsets stay local.
  function fit() {
    if (!active || active.wide) return;
    const heightLimit = document.documentElement.classList.contains('canvas-expanded')
      ? stage.clientHeight / active.height : 1;
    const scale = Math.min(heightLimit, stage.clientWidth / active.width);
    stage.style.setProperty('--bookmark-scale', String(scale));
    stage.style.setProperty('--bookmark-display', active.height * scale + 'px');
  }
  new ResizeObserver(fit).observe(stage);
  // Temporary settings must not become the defaults for the next file.
  // Apply both before scheduling the new camera, without input events.
  function setSampling({ size, refine: checked }) {
    pointSize.value = size;
    byId('size-label').value = pointSize.value;
    refine.checked = checked;
  }
  function clearOffer() {
    offer = null;
    adopt.hidden = true;
  }
  function reset(restore = false) {
    preparing = false;
    if (companionDialog.open && pair?.id !== request) companionDialog.close();
    revision++;
    clearOffer();
    clearBatch();
    input.value = '';
    if (dialog.open) dialog.close();
    if (!active) return;
    if (restore) view = active.before;
    if (active.previous) {
      setSampling(active.previous);
      // A preset entered during a bookmark must not re-enable its
      // temporary refinement later, when leaving the preset.
      if (surfaceSession && surfaceSession !== active.previous.surface)
        surfaceSession.restoreRefinement = lod.saveRefinement();
    }
    pinnedLayer = null;
    active = null;
    canvas.removeAttribute('data-bookmark-unit');
    stage.classList.remove('bookmark-frame');
    for (const key of ['width', 'height', 'scale', 'display']) stage.style.removeProperty('--bookmark-' + key);
    undo.hidden = true;
    undo.textContent = '撤回书签';
    undo.title = '';
  }
  function apply(data, sampling) {
    active ??= { before: { ...view } };
    pinnedLayer = null;
    if (sampling) {
      active.previous ??= { size: pointSize.value, refine: refine.checked, surface: surfaceSession };
      setSampling(sampling);
    }
    active.wide = data.wide;
    if (!active.wide) {
      active.width = data.width;
      active.height = data.height;
      stage.style.setProperty('--bookmark-width', data.width + 'px');
      stage.style.setProperty('--bookmark-height', data.height + 'px');
      stage.classList.add('bookmark-frame');
      canvas.toggleAttribute('data-bookmark-unit', data.unit);
      undo.textContent = data.unit ? '撤回书签 · ' + data.width + '×' + data.height + ' px' : '撤回书签';
      fit();
    }
    view = camera(data);
    if (dialog.open) dialog.close();
    refresh();
    // A fixed bookmark can shrink a phone canvas to half its previous
    // height, leaving the point cloud above the visible controls.
    if (scene.range && !scene.range.review && matchMedia('(max-width: 460px)').matches) {
      const rect = canvas.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > innerHeight) stage.parentElement.scrollIntoView({ block: 'start' });
    }
    lod.consider(true);
    schedule();
  }
  function step(delta) {
    dropJump();
    refresh();
    if (!batch || (delta < 0 ? prev : next).disabled) return;
    if (active?.wide && frameIssue(active.wide, true)) return;
    batch.index += delta;
    apply(batch.pages[batch.index]);
  }
  prev.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));
  function dropJump() {
    if (jump) {
      clearTimeout(jump.timer);
      choice.options[jump.index]?.removeAttribute('label');
    }
    jump = null;
  }
  function cancelJump() {
    if (!jump) return;
    dropJump();
    refresh();
  }
  function canJump() {
    if (!batch || document.hidden || document.querySelector('dialog[open]') || blocked(true) ||
        batch.owner !== scene || batch.source !== viewerSource() || scene.lod.warning || !scene.points.length ||
        (active?.wide && frameIssue(active.wide))) return false;
    const state = settings();
    return batch.size === state.size && batch.refine === state.refine;
  }
  function acceptKeys() {
    return canJump() && (document.activeElement === canvas || nav.contains(document.activeElement));
  }
  // Keep one destination, not a queue of intermediate camera requests.
  // A busy view wakes it from refresh() once its final layers are ready.
  function deferJump(target, delay) {
    target.timer = setTimeout(() => {
      if (jump !== target) return;
      target.timer = null;
      if (!acceptKeys() || !sameCamera(target.pose, view) || (active?.wide && frameIssue(active.wide, true)))
        return cancelJump();
      if (blocked()) return refresh();
      dropJump();
      batch.index = target.index;
      apply(batch.pages[batch.index]);
    }, delay);
  }
  function keydown(event) {
    const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (!batch || !delta || event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey ||
        event.metaKey || event.target !== document.activeElement ||
        (event.target === canvas ? !event.shiftKey : ![prev,next,nav].includes(event.target))) return false;
    event.preventDefault();
    if (!acceptKeys()) return true;
    // Individual buttons can become disabled while a view is loading.
    if (event.target !== canvas) nav.focus({ preventScroll:true });
    queueJump((jump?.index ?? batch.index) + delta);
    return true;
  }
  function queueJump(index, direct = false) {
    if (!batch || index < 0 || index >= batch.pages.length) return;
    dropJump();
    if (index !== batch.index || (direct && !sameCamera(batch.pages[index], view))) {
      jump = { index, pose: camera(view) };
      deferJump(jump, direct ? 120 : 80);
    }
    refresh();
  }
  choice.addEventListener('change', () => {
    if (choice.disabled || !canJump()) return refresh();
    const index = choice.selectedIndex;
    choice.focus({ preventScroll:true });
    queueJump(index, true);
  });
  nav.addEventListener('keydown', keydown);
  nav.addEventListener('focusout', e => { if (!nav.contains(e.relatedTarget)) cancelJump(); });
  canvas.addEventListener('blur', cancelJump);
  canvas.addEventListener('pointerdown', cancelJump);
  canvas.addEventListener('wheel', cancelJump, { passive:true });
  window.addEventListener('blur', cancelJump);
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancelJump(); });
  function controls(busy) {
    unit.parentElement.hidden = !input.files.length;
    unit.disabled = busy;
    input.disabled = save.disabled = saveGroup.disabled = busy;
    saveGroup.hidden = !batch || !!input.files.length;
    load.hidden = !saveGroup.hidden;
    load.disabled = busy || !input.files.length;
  }
  async function run(importing, consent, group) {
    clearOffer();
    const reason = blocked();
    if (reason) { message.textContent = reason; return; }
    const owner = scene, source = viewerSource(), id = ++revision, files = input.files;
    const state = settings(), pose = camera(view), lodAtStart = scene.lod;
    const fixed = importing && unit.checked;
    const current = () => dialog.open && id === revision && scene === owner && source === viewerSource() &&
      files === input.files && (!group || group === batch) &&
      lodAtStart === scene.lod && sameCamera(pose, view) && !blocked() &&
      JSON.stringify(state) === JSON.stringify(settings());
    const fail = text => { if (dialog.open && id === revision) message.textContent = text; };
    controls(true);
    try {
      const pages = [];
      let first, sampling;
      let wide = !importing && !fitsBookmark(state) ? state : null;
      if (wide && !fitsWide(wide)) return fail('当前画布超出书签尺寸限制，请缩小窗口或检查浏览器缩放。');
      if (importing) {
        if (!files.length || files.length > 16) return fail('一次请选择 1 至 16 个书签。');
        if (Array.from(files).some(f => /\.pcd$/i.test(f.name))) return fail(mixedHint);
        const entries = await readEntries(files);
        if (!current()) return fail('视图已变化，请重新操作。');
        if (!entries.length || entries.length > 16) return fail('书签组格式无效。请单独选择一份含 2 至 16 个书签的 JSON 数组（最大 17 KiB）。');
        for (const entry of entries) {
          const mark = entry && parse(entry);
          const label = '第 ' + (pages.length + 1) + ' 个书签';
          if (!mark) return fail(label + '格式、版本或参数无效。书签组需单独导入。');
          first ??= mark;
          if (first.moonpcd !== mark.moonpcd) return fail('请分批导入普通书签与大画布书签。');
          if (mark.moonpcd === 2) {
            const issue = frameIssue(mark);
            if (issue) return fail(label + ' · ' + issue);
            if (fixed) return fail('大画布书签需使用当前屏幕像素比。请取消原尺寸渲染后再试。');
            wide ??= { width:mark.width, height:mark.height, pixelWidth:mark.pixelWidth,
              pixelHeight:mark.pixelHeight, samples:mark.samples };
          } else if (active?.wide) return fail('请先撤回大画布书签。');
          if (mark.file !== first.file) return fail(label + '与首个书签的点云内容或坐标基准不一致。');
          if (mark.size !== first.size || mark.refine !== first.refine) {
            return fail(label + '与首个书签的点大小或近景补载设置不同，请分批导入。');
          }
          const target = camera(mark);
          constrainPan(target, mark);
          if (!sameCamera(target, mark)) return fail(label + '视角超出当前点云的可显示范围。');
          pages.push({ ...target, width: mark.width, height: mark.height, wide, unit: fixed });
        }
        if (first.size !== state.size || first.refine !== state.refine) {
          if (pointSize.disabled || (first.refine !== state.refine && (byId('lod-refine-label').hidden || refine.disabled)))
            return fail('当前点大小或近景补载不可调整，请手动选择设置相符的书签。');
          if (consent?.files !== files || consent.size !== first.size || consent.refine !== first.refine ||
              consent.state.size !== state.size || consent.state.refine !== state.refine) {
            offer = { files, size: first.size, refine: first.refine, state };
            adopt.hidden = false;
            const changes = [];
            if (first.size !== state.size) changes.push('点大小 ' + state.size + ' → ' + first.size);
            if (first.refine !== state.refine) changes.push(first.refine
              ? '开启近景补载（放大后可能补读原文件）' : '关闭近景补载');
            return fail(changes.join('，') + '。可手动调整，也可核对后采用。撤回书签时恢复原设置。');
          }
          sampling = consent;
        }
      }
      if (wide) {
        const issue = frameIssue(wide, true);
        if (issue) return fail(issue);
      }
      message.textContent = '正在本机核对完整文件，关闭可取消…';
      const file = await fingerprint(source, current);
      if (!file || !current()) return fail('视图已变化，请重新操作。');
      if (wide) {
        const issue = frameIssue(wide, true);
        if (issue) return fail(issue);
      }
      if (importing) {
        if (first.file !== file) return fail('内容或坐标基准不符，请打开同一文件并选用相同的概览范围。');
        if (wide && !roomForControls(wide, pages.length)) return fail('书签工具会改变画布尺寸，请单独导入或调整窗口。');
        // Only the verified cameras survive this operation. A new import
        // or save always fingerprints its own File snapshot from scratch.
        clearBatch();
        if (pages.length > 1) batch = { owner, source, pages, index: 0, size: first.size, refine: first.refine };
        apply(pages[0], sampling);
      } else {
        const items = group ? group.pages.map(p => ({
          moonpcd: p.wide ? 2 : 1, file, width: p.width, height: p.height, ...p.wide,
          size: group.size, refine: group.refine, ...camera(p),
        })) : [{ moonpcd: wide ? 2 : 1, file, ...state, ...pose }];
        if (!items.every(item => parse(JSON.stringify(item)))) return fail('当前画布尺寸或视角超出书签范围。');
        const text = JSON.stringify(group ? items : items[0]);
        const link = document.createElement('a');
        link.download = group ? 'MoonPCD-views.json' : 'MoonPCD-view.json';
        link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
        message.textContent = group ? '已请求按导入顺序下载 ' + items.length + ' 个书签。' : '已请求下载当前书签。';
      }
    } catch {
      fail('无法核对文件，请使用支持本地校验的浏览器并确认文件未改变。');
    } finally {
      if (id === revision) controls(false);
    }
  }
  function openDialog() {
    preparing = false;
    unit.checked = false;
    revision++;
    clearOffer();
    input.value = '';
    controls(false);
    const state = settings();
    message.textContent = blocked() || '当前点大小 ' + state.size + ' · 近景补载' + (state.refine ? '开启' : '关闭');
    dialog.showModal();
  }
  function filesChanged() {
    preparing = false;
    unit.checked = false;
    revision++;
    clearOffer();
    controls(false);
    message.textContent = input.files.length ? '已选 ' + input.files.length + ' 份 JSON。点「应用书签」核对当前点云。' +
      (surfaceOptions.hidden ? '切换和撤回请点「调整」。' : '') : '';
  }
  button.addEventListener('click', openDialog);
  input.addEventListener('change', filesChanged);
  function fileDrag(event) {
    if (event.defaultPrevented || !event.dataTransfer?.types.includes('Files')) return false;
    if (event.target !== input && event.target.matches?.('input[type=file]')) {
      // Preserve native inputs, but never let the browser silently keep
      // just the first cloud of a mixed cloud/bookmark drop.
      if (event.type === 'drop' && event.dataTransfer.files.length > 1) {
        const files = Array.from(event.dataTransfer.files);
        if (files.some(f => /\.json$/i.test(f.name)) && files.some(f => /\.pcd$/i.test(f.name))) event.preventDefault();
      }
      return false;
    }
    event.preventDefault(); // Do not navigate away from the offline viewer.
    return dialog.open || !document.querySelector('dialog[open]');
  }
  let warning = '', warningTimer;
  function dropMessage(text) {
    if (dialog.open) { message.textContent = text; return; }
    const notice = byId('notice');
    if (!notice.hidden && notice.textContent !== warning) return;
    clearTimeout(warningTimer);
    notice.hidden = !text;
    if (!text) return;
    notice.textContent = warning = text;
    warningTimer = setTimeout(() => { if (notice.textContent === warning) notice.hidden = true; }, 4500);
  }
  // On a local cloud, only the Open button can replace the source. Never
  // reinterpret an ordinary canvas drop, a native input, or a dialog drop.
  function pairIssue() {
    if (gesture || heldBy !== null || locating || detailBack || pendingFocus || selected.size ||
        editor.fullBox() || editor.bookmarkBlocked() || boxButton.getAttribute('aria-pressed') === 'true')
      return '请先结束选点、定位或编辑。保留编辑记录时可在新窗口打开。';
    if (scene && editor.inputBusy()) return '请等当前文件处理完成。';
    if (!depthRenderer) return '一起打开需要 WebGL2，请单独打开点云。';
    if (renderMode.value === 'spark') return '请先切回深度点。';
    return '';
  }
  function propose(cloud, json) {
    const reason = pairIssue();
    if (reason) return dropMessage(reason);
    if (!cloud.size || !json.size || json.size > 17 * 1024)
      return dropMessage('请选择非空 PCD 和书签 JSON，书签组最大 17 KiB。');
    pair = { cloud, json, id: request };
    byId('companion-files').textContent = '点云 · ' + cloud.name + '\n书签 · ' + json.name;
    companionDialog.showModal();
  }
  byId('companion-cancel').addEventListener('click', () => companionDialog.close());
  companionDialog.addEventListener('close', () => {
    if (companionDialog.open) return;
    pair = null;
    byId('companion-files').textContent = '';
  });
  byId('companion-open').addEventListener('click', event => {
    if (!event.isTrusted || !companionDialog.open || !pair) return;
    const { cloud, json, id } = pair;
    companionDialog.close();
    const reason = pairIssue();
    if (id !== request || reason) return dropMessage(reason || '点云已变化，请重新拖入。');
    openCloud(cloud.name, [cloud], -1, false, null, null, json);
  });
  // The decoder owns this file reference until a successful load. A new
  // open displaces that decoder. Closing the dialog never queues a reopen.
  function prepare(json) {
    if (document.querySelector('dialog[open]')) return dropMessage('已打开点云。请关闭当前窗口后单独导入书签。');
    surfaceToggle.click();
    if (!surfaceSession || !lodEnabled.checked) return dropMessage('当前文件无法开启曲面预览，未应用书签。');
    openDialog();
    if (!selectFiles([json])) return;
    preparing = true;
    controls(true);
    message.textContent = '正在建立空间索引，完成后可核对书签。关闭可取消配对。';
  }
  document.addEventListener('dragover', fileDrag);
  document.addEventListener('drop', event => {
    if (!fileDrag(event)) return;
    if (dialog.open) {
      input.value = '';
      filesChanged(); // Cancel any pending check or settings offer, even on a bad replacement.
    }
    const files = event.dataTransfer.files;
    if (!files.length || files.length > 16) return dropMessage('请拖入 1 至 16 份书签 JSON。');
    const list = Array.from(files);
    if (!dialog.open && list.length === 2 && (byId('open').contains(event.target) ||
        (stage.contains(event.target) && (!scene || typeof viewerSource() === 'string')))) {
      const cloud = list.find(f => /\.pcd$/i.test(f.name));
      const json = list.find(f => /\.json$/i.test(f.name));
      if (cloud && json) return propose(cloud, json);
    }
    if (list.some(f => !/\.json$/i.test(f.name))) return dropMessage(mixedHint);
    if (list.some(f => !f.size || f.size > (list.length === 1 ? 17 : 1) * 1024))
      return dropMessage('请检查文件大小。每个书签限 1 KiB，书签组限 17 KiB 且需单独拖入。');
    const reason = blocked();
    if (reason) return dropMessage(reason);
    dropMessage('');
    if (!dialog.open) openDialog();
    selectFiles(list);
  });
  function selectFiles(list) {
    // The original drag data store is only available during the drop.
    try {
      const transfer = new DataTransfer();
      for (const file of list) transfer.items.add(file);
      input.files = transfer.files;
    } catch { input.value = ''; }
    if (input.files.length !== list.length) {
      input.value = '';
      return dropMessage('浏览器不支持拖入，请点「选择文件」。');
    }
    filesChanged();
    return true;
  }
  save.addEventListener('click', () => run(false));
  saveGroup.addEventListener('click', () => {
    if (batch && !input.files.length) run(false, null, batch);
  });
  load.addEventListener('click', () => run(true));
  adopt.addEventListener('click', event => {
    if (event.isTrusted && offer) run(true, offer);
  });
  byId('bookmark-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    // A file can be dropped again before the previous queued close event.
    if (dialog.open) return;
    preparing = false;
    revision++;
    clearOffer();
    input.value = '';
  });
  undo.addEventListener('click', () => {
    if (!active) return;
    if (blocked(true)) { button.click(); return; }
    reset(true);
    lod.consider(true);
    schedule();
  });
  return { refresh, reset, keydown, prepare };
}

// Keep logical canvas coordinates for gestures, picking and whole-file
// selections. Only cap physical pixels in an expanded window on HiDPI.
function canvasPixelRatio(width, height) {
  // Only a verified v1 bookmark can opt into its bounded logical pixel grid.
  if (canvas.hasAttribute('data-bookmark-unit')) return 1;
  const dpr = Math.min(devicePixelRatio || 1, 2);
  if (!document.documentElement.classList.contains('canvas-expanded') || !width || !height) return dpr;
  const pixels = 3840 * 2160;
  const ratio = Math.min(dpr, 4096 / width, 4096 / height, Math.sqrt(pixels / (width * height)));
  if (Math.round(width * ratio) * Math.round(height * ratio) <= pixels) return ratio;
  return Math.min(Math.floor(width * ratio) / width, Math.floor(height * ratio) / height);
}

function setupExpandedCanvas() {
  const root = document.documentElement;
  const button = byId('canvas-expand'), panel = byId('canvas-panel');
  const available = matchMedia('(min-width: 1200px) and (min-height: 720px)');
  let saved = null, resolutionCheck;
  function togglePanel(open) {
    panel.setAttribute('aria-expanded', String(open));
    if (!open && byId('viewer-inspector').contains(document.activeElement)) panel.focus({ preventScroll: true });
  }
  function expand(on) {
    if (on === Boolean(saved) || (on && (!available.matches || gesture || heldBy !== null))) return;
    if (gesture) {
      // A resize to a narrow window may interrupt an in-progress box.
      // Never apply a drag sampled across two different projections.
      const id = gesture.id;
      cancelPan();
      gesture = null;
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    }
    releaseInference();
    togglePanel(false);
    if (on) saved = { request, pose: { ...view }, x: scrollX, y: scrollY };
    root.classList.toggle('canvas-expanded', on);
    button.setAttribute('aria-pressed', String(on));
    button.textContent = on ? '退出放大' : '放大画布';
    button.title = on ? '退出放大画布（Esc）' : '使用当前窗口查看点云';
    if (on) {
      // The viewport may clamp pan at an extreme pose. If the camera
      // was not moved inside the expanded window, undo that clamp.
      saved.fitted = { ...view };
      constrainPan(saved.fitted);
      // Chromium can change DPR without reporting a resize or a media
      // query change. Don't redraw unless the scale actually changed.
      let ratio = devicePixelRatio;
      resolutionCheck = setInterval(() => {
        if (document.hidden || ratio === devicePixelRatio) return;
        ratio = devicePixelRatio;
        schedule();
      }, 750);
    } else {
      clearInterval(resolutionCheck);
      if (request === saved.request && sameCamera(view, saved.fitted)) view = saved.pose;
      window.scrollTo(saved.x, saved.y);
      saved = null;
    }
    schedule();
  }
  button.addEventListener('click', () => expand(!saved));
  panel.addEventListener('click', () => togglePanel(panel.getAttribute('aria-expanded') !== 'true'));
  available.addEventListener('change', () => { if (!available.matches) expand(false); });
  document.addEventListener('keydown', event => {
    if (!saved || event.key !== 'Escape' || event.defaultPrevented || gesture || locating ||
        document.querySelector('dialog[open]') || event.target.closest('select, input, textarea, [contenteditable]')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;
    if (heldBy !== null) releaseInference();
    else if (panel.getAttribute('aria-expanded') === 'true') togglePanel(false);
    else expand(false);
  }, true);
}
setupExpandedCanvas();
