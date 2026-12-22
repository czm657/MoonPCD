'use strict';

const byId = id => document.getElementById(id);
const canvas = byId('canvas');
const context = canvas.getContext('2d');
const fields = byId('field');
const pointSize = byId('size');
const number = new Intl.NumberFormat('zh-CN');
const getters = {
  I8: 'getInt8', U8: 'getUint8', I16: 'getInt16', U16: 'getUint16',
  I32: 'getInt32', U32: 'getUint32', F32: 'getFloat32', F64: 'getFloat64',
};
const velocity = /^(velocity|vel|doppler|radial_velocity|speed|v_r|vr)(\b|\[)/i;
const sequential = ['#344b65', '#579baf', '#a9cba6', '#fae6a3'];
const diverging = ['#49acd8', '#8caaaf', '#f1ae62'];
const initialView = { yaw: .48, pitch: .73, zoom: 1 };
let view = { ...initialView };
let scene = null;
let selected = new Set();
let gesture = null;
let frame = 0;
let activeWorker = null;
let request = 0;

function decode(bytes) {
  const workerSource = `const exports = {};
    ${byId('decoder').textContent}
    self.onmessage = ({ data }) => {
      const result = exports.preview(new Uint8Array(data));
      self.postMessage(result, [result.bytes.buffer]);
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
        loadScene(data.info, data.bytes);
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
    worker.postMessage(bytes.buffer, [bytes.buffer]);
  } finally {
    URL.revokeObjectURL(url);
  }
}

let pendingName = '';
async function openCloud(name, read) {
  const id = ++request;
  activeWorker?.terminate();
  activeWorker = null;
  pendingName = name;
  byId('notice').hidden = true;
  byId('summary').textContent = '正在读取并校验点云…';
  try {
    const bytes = await read();
    if (id === request) decode(bytes);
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

function loadScene(info, bytes) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const xyz = ['x', 'y', 'z'].map(axis => info.fields.find(field => field.name === axis));
  const points = [];
  let magnitude = 0;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < info.count; i++) {
    const coord = xyz.map(field => readValue(data, info.stride, i, field));
    if (!coord.every(Number.isFinite)) continue;
    for (const [axis, value] of coord.entries()) {
      min[axis] = Math.min(min[axis], value);
      max[axis] = Math.max(max[axis], value);
      magnitude = Math.max(magnitude, Math.abs(value));
    }
    points.push({ i, coord, shade: '', sx: 0, sy: 0, depth: 0 });
  }
  if (!points.length) throw new Error('采样记录中没有可绘制的有限 XYZ 坐标。');
  magnitude ||= 1;
  const center = min.map((value, axis) => (value / magnitude + max[axis] / magnitude) / 2);
  const span = Math.max(...min.map((value, axis) => max[axis] / magnitude - value / magnitude)) || 1;
  const normalize = (value, axis) => (value / magnitude - center[axis]) / span * 2;
  for (const point of points) {
    point.coord = point.coord.map(normalize);
  }
  const box = min.map((value, axis) => [normalize(value, axis), normalize(max[axis], axis)]);
  const summary = `${number.format(info.points)} 点 · ${info.width} × ${info.height} · ` +
    `${info.count < info.points ? `采样 ${number.format(info.count)} · ` : ''}` +
    `显示 ${number.format(points.length)}${points.length < info.count ? ` · 跳过 ${number.format(info.count - points.length)}` : ''}`;
  scene = { info, data, points, box, summary, components: [] };
  byId('source').textContent = pendingName;
  byId('source').title = pendingName;
  byId('summary').textContent = summary;
  const options = [];
  for (const field of info.fields) {
    for (let component = 0; component < field.count; component++) {
      const label = field.count === 1 ? field.name : `${field.name}[${component}]`;
      options.push(new Option(label, String(options.length)));
      scene.components.push({ label, field, component });
    }
  }
  fields.replaceChildren(...options);
  fields.disabled = false;
  const preferred = scene.components.findIndex(({ label }) => velocity.test(label));
  const intensity = scene.components.findIndex(({ label }) => label.toLowerCase() === 'intensity');
  fields.value = String(preferred >= 0 ? preferred : intensity >= 0 ? intensity : 0);
  reset();
  recolor();
}

function ramp(stops) {
  const rgb = stops.map(stop => [1, 3, 5].map(i => Number.parseInt(stop.slice(i, i + 2), 16)));
  return Array.from({ length: 64 }, (_, index) => {
    const pos = index * (rgb.length - 1) / 63;
    const left = Math.min(rgb.length - 2, Math.floor(pos));
    const f = pos - left;
    return `rgb(${rgb[left].map((v, i) => Math.round(v + f * (rgb[left + 1][i] - v))).join(',')})`;
  });
}

function recolor() {
  if (!scene) return;
  const { field, label, component } = scene.components[Number(fields.value)];
  const { points, data, info } = scene;
  let min = Infinity;
  let max = -Infinity;
  for (const point of points) {
    point.value = readValue(data, info.stride, point.i, field, component);
    if (!Number.isFinite(point.value)) continue;
    min = Math.min(min, point.value);
    max = Math.max(max, point.value);
  }
  const signed = velocity.test(label) && min < 0 && max > 0;
  if (signed) [min, max] = [-Math.max(-min, max), Math.max(-min, max)];
  const colors = signed ? diverging : sequential;
  const palette = ramp(colors);
  const magnitude = Math.max(Math.abs(min), Math.abs(max)) || 1;
  const range = max / magnitude - min / magnitude;
  for (const point of points) {
    const f = range ? (point.value / magnitude - min / magnitude) / range : .52;
    point.shade = Number.isFinite(point.value) ? palette[Math.max(0, Math.min(63, Math.round(63 * f)))] : '#717b80';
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
  if (!scene) return;
  const project = projection(width, height);
  drawGrid(project, scene.box);
  for (const point of scene.points) project(point.coord, point);
  scene.points.sort((a, b) => a.depth - b.depth);
  const size = Number(pointSize.value);
  for (const point of scene.points) {
    const diameter = size * (1 + point.depth * .17);
    context.fillStyle = point.shade;
    context.fillRect(point.sx - diameter / 2, point.sy - diameter / 2, diameter, diameter);
  }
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

function showSelection() {
  const status = byId('selection');
  const values = byId('values');
  values.replaceChildren();
  byId('clear').hidden = selected.size === 0;
  if (selected.size !== 1) {
    status.textContent = selected.size ? `框选 ${number.format(selected.size)} 个预览点` : '点击点云查看原始字段。';
    return;
  }
  const [i] = selected;
  const { info, data } = scene;
  const original = Math.floor((2 * i + 1) * info.points / (2 * info.count));
  status.textContent = `第 ${number.format(original + 1)} 点 · 原文件顺序`;
  for (const field of info.fields) {
    const row = document.createElement('div');
    const key = document.createElement('dt');
    const type = document.createElement('small');
    const value = document.createElement('dd');
    key.textContent = field.name;
    type.textContent = field.count === 1 ? field.type : `${field.type} × ${field.count}`;
    key.append(type);
    value.textContent = Array.from({ length: field.count }, (_, component) => {
      const value = readValue(data, info.stride, i, field, component);
      return Object.is(value, -0) ? '-0' : String(value);
    }).join(', ');
    row.append(key, value);
    values.append(row);
  }
}

function select(x, y, box) {
  if (!scene) return;
  // Reproject before hit-testing if a resize or camera change is pending.
  if (frame) {
    cancelAnimationFrame(frame);
    draw();
  }
  selected.clear();
  if (box) {
    const [left, right] = [Math.min(x, box.startX), Math.max(x, box.startX)];
    const [top, bottom] = [Math.min(y, box.startY), Math.max(y, box.startY)];
    for (const p of scene.points) {
      if (p.sx >= left && p.sx <= right && p.sy >= top && p.sy <= bottom) selected.add(p.i);
    }
  } else {
    let best = Math.max(8, Number(pointSize.value)) ** 2;
    for (const p of scene.points) {
      const distance = (p.sx - x) ** 2 + (p.sy - y) ** 2;
      if (distance <= best) {
        selected = new Set([p.i]);
        best = distance;
      }
    }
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
pointSize.addEventListener('input', () => { byId('size-label').value = pointSize.value; schedule(); });
byId('open').addEventListener('click', () => byId('file').click());
byId('file').addEventListener('change', event => {
  const [file] = event.target.files;
  if (file) openCloud(file.name, async () => {
    if (file.size > 128 * 1024 * 1024) throw new Error('文件超过 128 MiB 预览上限。');
    return new Uint8Array(await file.arrayBuffer());
  });
  event.target.value = '';
});

function demo() {
  openCloud('合成道路', () => Uint8Array.from(atob(byId('demo-data').textContent.trim()), c => c.charCodeAt(0)));
}

byId('demo').addEventListener('click', demo);
new ResizeObserver(schedule).observe(canvas);
demo();
