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
  byId('edl-control').hidden = renderMode.value !== 'depth';
  const hideLod = !scene?.lod || renderMode.value !== 'depth';
  byId('lod-coverage-label').hidden = hideLod;
  byId('lod-reconstruct-label').hidden = hideLod;
  byId('lod-mesh-label').hidden = hideLod;
  meshControl.disabled = !lodCoverage.checked;
  if (hideLod || !meshControl.checked || meshControl.disabled) clearLodMesh();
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
  depthRenderer = null;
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

function decode(inputs, range, sources, transaction) {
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
          if (data.plan.full) range = null;
          worker.postMessage([records.buffer], [records.buffer]);
          return;
        }
        if (data.info.error) throw new Error(data.info.error);
        if (range?.review) verifyDetail(range.review, range.focus, data);
        loadScene(data, range, Boolean(transaction));
        editor.opened(pendingName, sources, transaction);
        lod.opened();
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
  for (const control of rangeControls.elements) control.disabled = busy;
  editor.setBusy(busy);
  // A full-file scan can finish without changing the camera or redrawing.
  // Retry a detail view skipped while editing, respecting any selection.
  if (!busy) lod.consider();
}

async function openCloud(name, sources, focus = -1, dense = false, review = null, transaction = null) {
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
    if (id === request) decode(inputs, range, sources, transaction);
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
  if (rgb) options.unshift(new Option('原始 RGB', 'rgb'));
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

function clearLodMesh() {
  if (meshJob) {
    meshJob.worker?.terminate();
    meshJob.lod.meshReady = false;
    meshJob.lod.meshTriangles = 0;
    meshJob = null;
  }
  meshStatus.hidden = true;
}

// One job per settled LOD snapshot. A new pose, resize or file invalidates
// the topology. Shading and selection can reuse it without reading the PCD.
function meshForView(eligible, width, height) {
  const lod = scene.lod;
  if (!eligible || !meshControl.checked || width !== lod.width || height !== lod.height) {
    if (meshJob) clearLodMesh();
    return null;
  }
  if (meshJob?.lod === lod) return meshJob.indices;
  clearLodMesh();
  const job = meshJob = { lod, worker: null, indices: null };
  const start = performance.now();
  const { points } = scene;
  lod.meshReady = false;
  meshStatus.textContent = '正在构建局部三角网格…';
  meshStatus.hidden = false;
  function finish(indices) {
    if (job !== meshJob) return;
    job.worker?.terminate();
    job.worker = null;
    if (scene?.lod !== lod) { clearLodMesh(); return; }
    if (!(indices instanceof Uint16Array) || indices.length > 12 * points.length ||
        indices.length % 3 || indices.some(i => i >= points.length)) {
      meshStatus.textContent = '网格不可用，保留点云显示。';
      return;
    }
    job.indices = indices;
    lod.meshMs = Math.round(performance.now() - start);
    lod.meshTriangles = indices.length / 3;
    lod.meshReady = true;
    meshStatus.textContent = indices.length
      ? `估计表面 · ${number.format(lod.meshTriangles)} 个三角形 · 拾取和导出仅用原始点`
      : '相邻点不足，保留点云显示。';
    schedule();
  }
  try {
    const xyz = new Float64Array(points.length * 3);
    let i = 0;
    for (const p of points) { xyz[i++] = p.sx; xyz[i++] = p.sy; xyz[i++] = p.depth; }
    const source = byId('mesh-source').textContent + `
      self.onmessage = ({ data: { xyz, width, height, zoom } }) => {
        const indices = buildLodMesh(xyz, width, height, zoom);
        self.postMessage(indices, [indices.buffer]);
      };`;
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    try { job.worker = new Worker(url); } finally { URL.revokeObjectURL(url); }
    job.worker.onmessage = event => finish(event.data);
    job.worker.onerror = event => { event.preventDefault(); finish(null); };
    job.worker.onmessageerror = () => finish(null);
    job.worker.postMessage({ xyz, width, height, zoom: view.zoom }, [xyz.buffer]);
  } catch { finish(null); }
  return null;
}

function draw(_timestamp, precise = false) {
  lod.consider();
  frame = 0;
  const { clientWidth: width, clientHeight: height } = canvas;
  const dpr = Math.min(devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);
  if (!scene?.points.length || !width || !height) {
    clearLodMesh();
    lodGeometry = null;
    return;
  }
  const project = projection(width, height);
  drawGrid(project, scene.box);
  const size = Number(pointSize.value);
  let drawPoints = scene.points;
  let quick = false;
  if (scene.lod && !precise && !selected.size && !gesture?.box && boxButton.getAttribute('aria-pressed') !== 'true') {
    const camera = scene.lod.camera;
    const moving = view.yaw !== camera.yaw || view.pitch !== camera.pitch || view.zoom !== camera.zoom;
    const interim = scene.lod.preview === true;
    quick = (moving || interim) && renderMode.value === 'depth';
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
  let sparkLayer;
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
    const { yaw, pitch, zoom } = view;
    // Changes to shading and selection overlays reuse the projected
    // positions and footprints from the same point set and camera.
    if (lodGeometry?.points !== drawPoints || lodGeometry.width !== width || lodGeometry.height !== height ||
        lodGeometry.yaw !== yaw || lodGeometry.pitch !== pitch || lodGeometry.zoom !== zoom ||
        lodGeometry.size !== size || lodGeometry.enhance !== enhance || lodGeometry.quick !== quick) {
      for (const point of drawPoints) project(point.coord, point);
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
      lodGeometry = { points: drawPoints, width, height, yaw, pitch, zoom, size, enhance, quick };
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
      const pose = scene.lod?.camera;
      const settled = !quick && lodCoverage.checked && renderMode.value === 'depth' &&
        pose && !scene.lod.preview && !gesture?.moved && view.zoom >= 2 &&
        pose.zoom === view.zoom && pose.yaw === view.yaw && pose.pitch === view.pitch;
      const mesh = meshForView(settled, width, height);
      const layer = depthRenderer.draw(drawPoints, width, height, dpr, size, Number(edl.value),
        markChanges.checked && scene.info.changedPoints > 0, view,
        !scene.lod && surfaceLight.checked, !scene.lod && surfels.checked, quick, settled && lodReconstruct.checked, mesh);
      context.drawImage(layer, 0, 0, width, height);
    } catch {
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
  const status = byId('selection');
  const values = byId('values');
  values.replaceChildren();
  byId('changes-scroll').hidden = true;
  byId('changes').tBodies[0].replaceChildren();
  byId('clear').hidden = selected.size === 0;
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
  for (const field of info.fields) {
    const row = document.createElement('div');
    const key = document.createElement('dt');
    const type = document.createElement('small');
    const value = document.createElement('dd');
    key.textContent = field.name;
    type.textContent = field.count === 1 ? field.type : `${field.type} × ${field.count}`;
    key.append(type);
    value.textContent = Array.from({ length: field.count }, (_, component) => {
      return formatValue(readValue(data, info.stride, i, field, component));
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
    depthRenderer.draw(scene.points, width, height, Math.min(devicePixelRatio || 1, 2), Number(pointSize.value), 0, false, view, false, false);
  }
  if (renderMode.value !== 'raw' && depthRenderer) {
    return depthRenderer.pick(x, y, canvas.clientWidth, canvas.clientHeight, 8);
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

function zoom(factor) {
  const next = Math.max(.18, Math.min(12, view.zoom * factor));
  if (next === view.zoom) return;
  view.zoom = next;
  schedule();
}

const boxButton = byId('box');
boxButton.addEventListener('click', () => {
  const active = boxButton.getAttribute('aria-pressed') !== 'true';
  boxButton.setAttribute('aria-pressed', String(active));
  canvas.classList.toggle('box', active);
  if (scene?.lod) schedule();
});
canvas.addEventListener('pointerdown', event => {
  if (gesture || event.button !== 0 || editor.inputBusy()) return;
  const { offsetX: x, offsetY: y } = event;
  gesture = { id: event.pointerId, x, y, startX: x, startY: y, moved: false,
    mode: event.altKey ? 'remove' : event.shiftKey ? 'add' : byId('edit-mode').value,
    box: boxButton.getAttribute('aria-pressed') === 'true' };
  if (gesture.box && editor.fullBox() && scene?.normal) {
    gesture.full = { view: { ...view }, width: canvas.clientWidth, height: canvas.clientHeight,
      normal: scene.normal };
  }
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove', event => {
  if (gesture?.id !== event.pointerId) return;
  const { offsetX: x, offsetY: y } = event;
  gesture.moved ||= Math.hypot(x - gesture.startX, y - gesture.startY) > 4;
  if (gesture.moved && !gesture.box) {
    view.yaw += (x - gesture.x) * .008;
    view.pitch = Math.max(-1.53, Math.min(1.53, view.pitch + (y - gesture.y) * .008));
  }
  Object.assign(gesture, { x, y });
  // Until the click threshold is crossed, nothing has moved. Replaying
  // the full static surface here stalls the first actual rotation frame.
  if (gesture.moved) schedule();
});
canvas.addEventListener('pointerup', event => {
  if (gesture?.id !== event.pointerId) return;
  const last = gesture;
  gesture = null;
  if (last.moved && !last.box) {
    // The last move already requested its frame. Only wake the loader.
    lod.consider(true);
    return;
  } else if (last.moved && last.box && editor.fullBox()) {
    if (last.full) selectFullBox(event.offsetX, event.offsetY, last);
  } else {
    select(event.offsetX, event.offsetY, last.moved ? last : null, last.mode);
  }
  schedule();
});
canvas.addEventListener('lostpointercapture', event => {
  if (gesture?.id !== event.pointerId) return;
  gesture = null;
  schedule();
});
canvas.addEventListener('wheel', event => {
  event.preventDefault();
  if (gesture?.full) return;
  const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
  zoom(Math.exp(-event.deltaY * multiplier * .0015));
  // Start coalescing at the input event, even if the previous frame is
  // still rendering. Each tick restarts the quiet period for this pose.
  lod.consider(false, true);
}, { passive: false });
canvas.addEventListener('keydown', event => {
  if (gesture?.full) return;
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
  if (renderMode.value === 'spark') lod.stop();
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
const lod = createLodViewer();
const spatialReview = createSpatialReview();
new ResizeObserver(schedule).observe(canvas);
if (opensWithDiff) demoDiff();
else if (opensWithSample) sample();
else demo();
