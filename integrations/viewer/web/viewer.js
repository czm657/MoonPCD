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
const colorSide = byId('color-side');
const markChanges = byId('mark-changes');
const opensWithDiff = document.body.dataset.entry === 'road-diff';
const opensWithSample = document.body.dataset.entry === 'sample';
const sparkEdition = typeof MoonPCDSpark !== 'undefined';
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
let activeWorker = null;
let request = 0;
let depthRenderer;
let sparkRenderer;
let sparkUnavailable = false;
const sparkStatus = byId('spark-status');
const sparkOption = new Option('原色高斯 · Spark', 'spark');
if (sparkEdition) {
  sparkOption.disabled = true;
  renderMode.add(sparkOption);
  byId('preview-limit').textContent = '单文件预览至多 600,000 点／32 MiB 点记录，比较沿用 30,000 点上限。每份输入至多 128 MiB。';
}

function updateRendererControls() {
  byId('edl-control').hidden = renderMode.value !== 'depth';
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

function decode(inputs) {
  const workerSource = `const exports = {};
    ${byId('decoder').textContent}
    self.onmessage = ({ data }) => {
      const inputs = data.map(buffer => new Uint8Array(buffer));
      const result = inputs.length === 2 ? exports.diff_preview(...inputs) : exports.${sparkEdition ? 'preview_dense' : 'preview'}(inputs[0]);
      const transfers = new Set([result.bytes, result.before, result.flags].filter(view => view?.byteLength).map(view => view.buffer));
      self.postMessage(result, [...transfers]);
    };`;
  const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  try {
    const worker = new Worker(url);
    activeWorker = worker;
    worker.onmessage = ({ data }) => {
      worker.terminate();
      if (activeWorker !== worker) return;
      activeWorker = null;
      try {
        if (data.info.error) throw new Error(data.info.error);
        loadScene(data);
        if (request === 1 && opensWithDiff) inspectChange();
      } catch (error) {
        report(error.message);
      }
    };
    worker.onerror = () => {
      worker.terminate();
      if (activeWorker !== worker) return;
      activeWorker = null;
      report('浏览器解码失败，文件可能超过可用内存。');
    };
    const transfers = inputs.map(bytes => bytes.buffer);
    worker.postMessage(transfers, transfers);
  } finally {
    URL.revokeObjectURL(url);
  }
}

let pendingName = '';
async function openCloud(name, ...reads) {
  const id = ++request;
  activeWorker?.terminate();
  activeWorker = null;
  pendingName = name;
  byId('notice').hidden = true;
  byId('summary').textContent = reads.length === 2 ? '正在读取并比较两份点云…' : '正在读取并校验点云…';
  try {
    const inputs = await Promise.all(reads.map(read => read()));
    if (id === request) decode(inputs);
  } catch (error) {
    if (id === request) report(error.message);
  }
}

function report(reason) {
  const notice = byId('notice');
  notice.textContent = `${pendingName} · ${reason}`;
  notice.hidden = false;
  byId('summary').textContent = scene?.summary ?? '未载入点云';
}

function readValue(data, stride, i, field, component = 0) {
  return data[getters[field.type]](i * stride + field.offset + component * field.size, true);
}

function originalColor(fields) {
  const channels = ['r', 'g', 'b'].map((letter, i) => fields.find(field => field.count === 1 &&
    ['U8', 'U16'].includes(field.type) && [letter, ['red', 'green', 'blue'][i]].includes(field.name.toLowerCase())));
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

function loadScene({ info, bytes, before, flags }) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const xyz = ['x', 'y', 'z'].map(axis => info.fields.find(field => field.name === axis));
  const beforeData = info.compared ? new DataView(before.buffer, before.byteOffset, before.byteLength) : null;
  const beforeXYZ = info.beforeFields && xyz.map(axis => info.beforeFields.find(field => field.name === axis.name));
  const points = [];
  let magnitude = 0;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < info.count; i++) {
    let coord = xyz.map(field => readValue(data, info.stride, i, field));
    const changed = info.changed?.[i];
    const fallback = changed && !coord.every(Number.isFinite);
    if (fallback) coord = beforeXYZ.map(field => readValue(beforeData, info.stride, i, field));
    if (!coord.every(Number.isFinite)) continue;
    for (const [axis, value] of coord.entries()) {
      min[axis] = Math.min(min[axis], value);
      max[axis] = Math.max(max[axis], value);
      magnitude = Math.max(magnitude, Math.abs(value));
    }
    points.push({ i, coord, changed, fallback, shade: '', sx: 0, sy: 0, depth: 0 });
  }
  if (!points.length && info.compared === undefined) throw new Error('采样记录中没有可绘制的有限 XYZ 坐标。');
  let box = [];
  if (points.length) {
    magnitude ||= 1;
    const center = min.map((value, axis) => (value / magnitude + max[axis] / magnitude) / 2);
    const span = Math.max(...min.map((value, axis) => max[axis] / magnitude - value / magnitude)) || 1;
    const normalize = (value, axis) => (value / magnitude - center[axis]) / span * 2;
    for (const point of points) {
      point.coord = point.coord.map(normalize);
    }
    box = min.map((value, axis) => [normalize(value, axis), normalize(max[axis], axis)]);
  }
  const summary = `${number.format(info.points)} 点 · ${info.width} × ${info.height} · ` +
    `${info.count < info.points ? `采样 ${number.format(info.count)} · ` : ''}` +
    `显示 ${number.format(points.length)}${points.length < info.count ? ` · 跳过 ${number.format(info.count - points.length)}` : ''}`;
  const rgb = originalColor(info.fields);
  const beforeRGB = info.compared ? originalColor(info.beforeFields) : null;
  sparkRenderer?.clear();
  scene = { info, data, beforeData, flags, points, box, summary, rgb, beforeRGB, components: [] };
  byId('source').textContent = pendingName;
  byId('source').title = pendingName;
  byId('summary').textContent = summary;
  showDiff(info, points);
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
  colorSide.value = 'after';
  reset();
  recolor();
}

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
  total.textContent = `${number.format(info.changedPoints)} 个变化点 · ${number.format(info.changedComponents)} 个变化分量`;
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

function recolor() {
  if (!scene) return;
  const { points, data, info, beforeData, rgb, beforeRGB } = scene;
  const showRgb = fields.value === 'rgb';
  sparkOption.disabled = !showRgb || info.compared !== undefined || !depthRenderer || sparkUnavailable;
  if (sparkOption.disabled && renderMode.value === 'spark') renderMode.value = depthRenderer ? 'depth' : 'raw';
  updateRendererControls();
  if (showRgb) {
    const useBefore = colorSide.value === 'before' && beforeRGB;
    for (const point of points) {
      point.rgb = useBefore ? beforeRGB(beforeData, info.stride, point.i) : rgb(data, info.stride, point.i);
      point.shade = `rgb(${point.rgb.map(value => value * 255).join(',')})`;
    }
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
  const cy = Math.cos(view.yaw), sy = Math.sin(view.yaw);
  const cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
  const scale = Math.min(width * .36, height * .60) * view.zoom;
  return ([x, y, z], out = {}) => {
    const cross = x * sy + y * cy;
    out.depth = cross * cp + z * sp;
    const factor = scale / (1 - out.depth * .22);
    out.sx = width / 2 + (x * cy - y * sy) * factor;
    out.sy = height * .48 + (cross * sp - z * cp) * factor;
    return out;
  };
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

function drawCanvasPoints(size) {
  const ordered = [...scene.points].sort((a, b) => a.depth - b.depth || a.i - b.i);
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
    const diameter = size * (1 + point.depth * .17);
    context.fillStyle = point.shade;
    context.fillRect(point.sx - diameter / 2, point.sy - diameter / 2, diameter, diameter);
  }
}

function draw() {
  frame = 0;
  const { clientWidth: width, clientHeight: height } = canvas;
  const dpr = Math.min(devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);
  if (!scene?.points.length || !width || !height) return;
  const project = projection(width, height);
  drawGrid(project, scene.box);
  const size = Number(pointSize.value);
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
  if (renderMode.value !== 'spark' || !sparkLayer || selected.size || gesture?.box) {
    for (const point of scene.points) project(point.coord, point);
  }
  if ((renderMode.value === 'depth' || (renderMode.value === 'spark' && !sparkLayer)) && depthRenderer) {
    try {
      const layer = depthRenderer.draw(scene.points, width, height, dpr, size, Number(edl.value),
        markChanges.checked && scene.info.changedPoints > 0, view, surfaceLight.checked, surfels.checked);
      context.drawImage(layer, 0, 0, width, height);
    } catch {
      canvasFallback();
    }
  }
  if (renderMode.value === 'raw') drawCanvasPoints(size);
  if (selected.size) {
    context.strokeStyle = '#edf9a8';
    for (const point of scene.points) {
      if (!selected.has(point.i)) continue;
      const radius = selected.size === 1 ? size + 6 : size;
      context.beginPath();
      context.arc(point.sx, point.sy, radius, 0, 2 * Math.PI);
      context.stroke();
    }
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
  const note = !info.compared ? '原文件顺序' : info.changed[i] ? '变化点' : '无字段变化';
  const fallback = info.changed?.[i] && scene.points.find(point => point.i === i)?.fallback;
  status.textContent = `第 ${number.format(original + 1)} 点 · ${note}${fallback ? ' · 使用变更前坐标' : ''}`;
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

function syncFrame() {
  // Reproject before hit-testing if a resize or camera change is pending.
  if (frame) {
    cancelAnimationFrame(frame);
    draw();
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
    const half = size * (1 + p.depth * .17) / 2;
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

function select(x, y, box) {
  if (!scene) return;
  syncFrame();
  selected.clear();
  if (box) {
    const [left, right] = [Math.min(x, box.startX), Math.max(x, box.startX)];
    const [top, bottom] = [Math.min(y, box.startY), Math.max(y, box.startY)];
    const project = projection(canvas.clientWidth, canvas.clientHeight);
    for (const p of scene.points) {
      if (renderMode.value === 'spark') project(p.coord, p);
      if (p.sx >= left && p.sx <= right && p.sy >= top && p.sy <= bottom) selected.add(p.i);
    }
  } else {
    const hit = pickPoint(x, y);
    if (hit !== null) selected.add(hit);
  }
  showSelection();
  schedule();
}

function reset() {
  view = { ...initialView };
  selected.clear();
  showSelection();
  schedule();
}

function zoom(factor) {
  view.zoom = Math.max(.18, Math.min(12, view.zoom * factor));
  schedule();
}

const boxButton = byId('box');
boxButton.addEventListener('click', () => {
  const active = boxButton.getAttribute('aria-pressed') !== 'true';
  boxButton.setAttribute('aria-pressed', String(active));
  canvas.classList.toggle('box', active);
});
canvas.addEventListener('pointerdown', event => {
  if (gesture || event.button !== 0) return;
  const { offsetX: x, offsetY: y } = event;
  gesture = { id: event.pointerId, x, y, startX: x, startY: y, moved: false,
    box: boxButton.getAttribute('aria-pressed') === 'true' };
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
  schedule();
});
canvas.addEventListener('pointerup', event => {
  if (gesture?.id !== event.pointerId) return;
  const last = gesture;
  gesture = null;
  if (!last.moved || last.box) select(event.offsetX, event.offsetY, last.moved ? last : null);
  schedule();
});
canvas.addEventListener('lostpointercapture', () => { gesture = null; schedule(); });
canvas.addEventListener('wheel', event => {
  event.preventDefault();
  const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
  zoom(Math.exp(-event.deltaY * multiplier * .0015));
}, { passive: false });
canvas.addEventListener('keydown', event => {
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
byId('clear').addEventListener('click', () => { selected.clear(); showSelection(); schedule(); });
fields.addEventListener('change', recolor);
colorSide.addEventListener('change', recolor);
markChanges.addEventListener('change', () => {
  if (scene) showDiff(scene.info, scene.points);
  schedule();
});
renderMode.addEventListener('change', updateRendererControls);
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
pointSize.addEventListener('input', () => { byId('size-label').value = pointSize.value; schedule(); });
byId('open').addEventListener('click', () => byId('file').click());
async function readFile(file) {
  if (file.size > 128 * 1024 * 1024) throw new Error(`${file.name} 超过 128 MiB 预览上限。`);
  return new Uint8Array(await file.arrayBuffer());
}

byId('file').addEventListener('change', event => {
  const [file] = event.target.files;
  if (file) openCloud(file.name, () => readFile(file));
  event.target.value = '';
});

function embedded(id) {
  return Uint8Array.from(atob(byId(id).textContent.trim()), c => c.charCodeAt(0));
}

function demo() {
  openCloud('合成道路', () => embedded('demo-data'));
}

const pairDialog = byId('pair-dialog');
byId('compare').addEventListener('click', () => pairDialog.showModal());
byId('cancel-pair').addEventListener('click', () => pairDialog.close());
byId('pair-form').addEventListener('submit', event => {
  event.preventDefault();
  const [before] = byId('before-file').files;
  const [after] = byId('after-file').files;
  pairDialog.close();
  event.currentTarget.reset();
  openCloud(`${before.name} → ${after.name}`, () => readFile(before), () => readFile(after));
});
function demoDiff() {
  openCloud('合成道路 · 变更前 → 变更后', () => embedded('demo-data'), () => embedded('demo-after-data'));
}

byId('demo-diff').addEventListener('click', () => {
  pairDialog.close();
  demoDiff();
});
byId('inspect-change').addEventListener('click', inspectChange);
byId('demo').addEventListener('click', demo);
byId('dense-demo').addEventListener('click', () => openCloud('设备近景', () => embedded('dense-demo-data')));
function sample() {
  openCloud(byId('sample-data').dataset.label, () => embedded('sample-data'));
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
new ResizeObserver(schedule).observe(canvas);
if (opensWithDiff) demoDiff();
else if (opensWithSample) sample();
else demo();
