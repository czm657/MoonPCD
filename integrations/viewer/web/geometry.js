'use strict';

async function compareGeometry(request, decoder) {
  const started = performance.now();
  let sourceReadBytes = 0, indexReadBytes = 0, lastProgress = -Infinity;
  const checked = result => {
    if (result.info.error) throw new Error(result.info.error);
    return result;
  };
  const check = reason => { if (reason) throw new Error(reason); };
  const same = (a, b) => a.length === b.length && a.every((v, i) => b[i] === v);
  const hash = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  async function read(file, offset, length, index = false, memory = false) {
    const bytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    if (bytes.length !== length) throw new Error('点云或索引读取不完整。');
    if (index) indexReadBytes += bytes.length;
    else if (!memory) sourceReadBytes += bytes.length;
    return bytes;
  }
  function progress(phase, done, total) {
    const now = performance.now();
    if (now - lastProgress < 120 && done !== total) return;
    lastProgress = now;
    self.postMessage({ progress: { phase, done, total, sourceReadBytes, indexReadBytes } });
  }
  function sourceSession(prefix, file) {
    const packed = lodPackedType(prefix);
    const meta = packed ? prefix.slice() : prefix;
    if (packed) meta[packed.byte] = 85;
    return decoder.geometry_source(meta, file.size);
  }
  async function prepare(file, sidecar, label) {
    let prefix = await read(file, 0, Math.min(file.size, 65536));
    let session = sourceSession(prefix, file), memory = false;
    if (session.info.error?.includes('require DATA binary')) {
      if (sidecar) throw new Error('配套索引仅用于原始 binary PCD。');
      if (file.size > 128 * 1024 ** 2) throw new Error('非 binary 输入超过 128 MiB。');
      checked(decoder.edit_size(prefix));
      const { bytes } = checked(decoder.edit_binary(await read(file, 0, file.size)));
      file = new File([bytes], file.name);
      memory = true;
      prefix = await read(file, 0, Math.min(file.size, 65536), false, true);
      session = sourceSession(prefix, file);
    }
    const info = checked(session).info;
    const { points, stride, dataOffset } = info;
    const capacity = Math.floor(4194304 / stride);
    const blocks = Math.ceil(points / capacity);
    if (blocks > 16384) throw new Error('原文件超过 16,384 个空间块。');
    const readSource = (offset, length) => read(file, offset, length, false, memory);
    if (sidecar) {
      if (!globalThis.crypto?.subtle) throw new Error('当前浏览器无法校验配套索引。');
      if (sidecar.size <= 32 || sidecar.size > 64 * 1024 ** 2 + 32) {
        throw new Error('配套索引长度无效。');
      }
      const raw = await read(sidecar, 0, sidecar.size, true);
      const body = raw.subarray(0, raw.length - 32);
      if (!same(await hash(body), raw.subarray(body.length))) throw new Error('配套索引校验和不符。');
      const header = prefix.subarray(0, dataOffset);
      const { bytes: full } = checked(session.load(header, body));
      // v1 identity is the digest of the exact header hash and the ordered
      // hashes of record-aligned payload blocks, as in the LOD sidecar.
      const hashes = new Uint8Array(32 * (blocks + 1));
      hashes.set(await hash(header));
      for (let i = 0; i < blocks; i++) {
        const first = i * capacity;
        const bytes = await readSource(dataOffset + first * stride, Math.min(capacity, points - first) * stride);
        hashes.set(await hash(bytes), 32 * (i + 1));
        progress('完整核验' + label, i + 1, blocks);
      }
      if (!same(await hash(hashes), full)) throw new Error('完整内容与索引不符。');
    } else {
      for (let i = 0; i < blocks; i++) {
        const first = i * capacity;
        const bytes = await readSource(dataOffset + first * stride, Math.min(capacity, points - first) * stride);
        check(session.scan(first, bytes));
        progress('读取' + label + '空间块', i + 1, blocks);
      }
    }
    return { info, file, session, readSource, reused: Boolean(sidecar), normalized: memory };
  }

  async function open(file, index, label) {
    try { return await prepare(file, index, label); }
    catch (error) { throw new Error(label + ' · ' + error.message); }
  }
  const left = await open(request.before, request.beforeIndex, '变更前');
  const right = await open(request.after, request.afterIndex, '变更后');
  const directoryReadBytes = sourceReadBytes;

  async function direction(source, target, label) {
    const startBytes = sourceReadBytes;
    const stats = checked(target.session.direction(request.threshold));
    const { points, stride, dataOffset, batchRows } = source.info;
    const capacity = Math.min(batchRows, Math.floor(4194304 / stride));
    const renderCount = Math.min(points, 24000);
    const midpoint = i => Math.floor((2 * i + 1) * points / (2 * renderCount));
    let shown = 0, cacheRows = 0, built = 0, hits = 0;
    // Packed display rows use six doubles plus a status: point, peer,
    // x/y/z, distance and classification. Point IDs are exact Int32 in F64.
    const sample = [], candidates = [];
    const cache = new Map();
    for (let first = 0; first < points; first += capacity) {
      const count = Math.min(capacity, points - first);
      const bytes = await source.readSource(dataOffset + first * stride, count * stride);
      const block = checked(source.session.block(first, bytes)).block;
      const query = checked(stats.query(block));
      for (let range = checked(query.next()); !range.end; range = checked(query.next())) {
        let cached = cache.get(range.first);
        if (cached) {
          hits++;
          cache.delete(range.first);
        } else {
          while (cacheRows + range.count > 524288 || cache.size >= 32) {
            const first = cache.keys().next().value;
            cacheRows -= cache.get(first).count;
            cache.delete(first);
          }
          const bytes = await target.readSource(range.offset, range.length);
          const { tree } = checked(target.session.tree(range.first, bytes));
          cached = { tree, count: range.count };
          cacheRows += range.count;
          built++;
        }
        cache.set(range.first, cached);
        check(query.add(cached.tree));
      }
      check(query.finish((id, peer, x, y, z, d, status) => {
        while (shown < renderCount && midpoint(shown) < id) shown++;
        if (shown < renderCount && midpoint(shown) === id) {
          sample.push(id, peer, x, y, z, d, status);
          shown++;
        }
        if (status && candidates.length < 96 * 7) candidates.push(id, peer, x, y, z, d, status);
      }));
      progress(label, first + count, points);
    }
    const info = checked(stats.stats()).info;
    return { ...info, sample: Float64Array.from(sample), candidates: Float64Array.from(candidates),
      built, hits, readBytes: sourceReadBytes - startBytes };
  }
  const forward = await direction(left, right, '变更前 → 变更后');
  const backward = await direction(right, left, '变更后 → 变更前');
  const meta = ({ file, info, reused, normalized }) => ({ file, info, reused, normalized });
  const result = { forward, backward, before: meta(left), after: meta(right), threshold: request.threshold,
    unit: request.unit, ms: Math.round(performance.now() - started), sourceReadBytes, indexReadBytes,
    directoryReadBytes };
  self.postMessage({ result }, [forward.sample.buffer, forward.candidates.buffer,
    backward.sample.buffer, backward.candidates.buffer]);
}

function createGeometryReview() {
  const dialog = byId('geometry-dialog');
  const form = byId('geometry-form');
  const status = byId('geometry-status');
  const start = byId('geometry-start');
  const cancel = byId('geometry-cancel-run');
  const resultPanel = byId('geometry-result');
  const panes = ['geometry-forward', 'geometry-backward'].map(byId);
  const pick = byId('geometry-candidate');
  const viewPicker = byId('geometry-view');
  let worker = null, current = null, selected = null, recordToken = 0, projected = [[], []];

  function stop(text = '') {
    worker?.terminate();
    worker = null;
    start.disabled = false;
    cancel.hidden = true;
    if (text) status.textContent = text;
  }
  const file = field => byId(field).files[0];
  const amount = bytes => (bytes / (1024 ** 2)).toFixed(2) + ' MiB';
  const values = row => Array.from(row, v => Object.is(v, -0) ? '-0' : String(v));
  function rows(table, items) {
    table.replaceChildren(...items.map(item => {
      const tr = document.createElement('tr');
      for (const [i, text] of item.entries()) {
        const cell = document.createElement(i === 0 ? 'th' : 'td');
        if (!i) cell.scope = 'row';
        cell.textContent = text;
        tr.append(cell);
      }
      return tr;
    }));
  }
  function render() {
    if (!current) return;
    const series = [current.forward.sample, current.backward.sample];
    const extents = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    let magnitude = 0;
    for (const set of series) {
      for (let i = 0; i < set.length; i += 7) {
        for (let j = 0; j < 3; j++) {
          const v = set[i + 2 + j];
          magnitude = Math.max(magnitude, Math.abs(v));
          extents[j] = Math.min(extents[j], v);
          extents[j + 3] = Math.max(extents[j + 3], v);
        }
      }
    }
    magnitude ||= 1;
    const low = extents.slice(0, 3).map(v => Number.isFinite(v) ? v / magnitude : 0);
    const high = extents.slice(3).map(v => Number.isFinite(v) ? v / magnitude : 0);
    const span = Math.max(...high.map((v, i) => v - low[i])) || 1;
    const middle = high.map((v, i) => (v + low[i]) / 2);
    const pose = viewPicker.value === 'top' ? { yaw: 0, pitch: Math.PI / 2, zoom: 1 } :
      { yaw: .42, pitch: .87, zoom: 1 };
    panes.forEach((canvas, side) => {
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#101818';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const project = cameraProjection(canvas.width, canvas.height, pose);
      const set = series[side], plot = [];
      for (let i = 0; i < set.length; i += 7) {
        const p = {};
        project(...middle.map((v, j) => (set[i + 2 + j] / magnitude - v) * 2 / span), p);
        if (Number.isFinite(p.sx) && Number.isFinite(p.sy)) plot.push({ ...p, row: set.subarray(i, i + 7) });
      }
      plot.sort((a, b) => Number(Boolean(a.row[6])) - Number(Boolean(b.row[6])) || b.depth - a.depth);
      for (const { row, sx, sy } of plot) {
        const [,,,,, distance, code] = row;
        if (code === 2) ctx.fillStyle = '#f4e5c6';
        else if (code !== 0) ctx.fillStyle = '#f07950';
        else {
          const t = current.threshold ? Math.min(1, distance / current.threshold) : 0;
          ctx.fillStyle = 'rgb(' + Math.round(92 + 143 * t) + ' ' + Math.round(169 + 43 * t) + ' ' +
            Math.round(145 - 49 * t) + ')';
        }
        const dot = code ? 2.6 : 1.6;
        ctx.fillRect(sx - dot / 2, sy - dot / 2, dot, dot);
      }
      if (selected?.side === side) {
        const row = selected.row, p = {};
        project(...middle.map((v, j) => (row[2 + j] / magnitude - v) * 2 / span), p);
        ctx.strokeStyle = '#fff7db';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, 6, 0, 2 * Math.PI);
        ctx.stroke();
      }
      projected[side] = plot;
    });
  }
  function classify(code) {
    return ['阈值以内', '高于阈值', '另一侧无有效 XYZ', '距离超出 Float64 可表示范围'][code];
  }
  async function record(source, id) {
    const { info, file } = source;
    if (id < 0) return [];
    const offset = info.dataOffset + id * info.stride;
    const bytes = await file.slice(offset, offset + info.stride).arrayBuffer();
    if (bytes.byteLength !== info.stride) throw new Error('原始记录读取不完整。');
    const data = new DataView(bytes);
    return info.fields.map(field => [field.name + ' · ' + field.type,
      values(Array.from({ length: field.count }, (_, i) => readValue(data, info.stride, 0, field, i))).join(', ')]);
  }
  async function inspect(side, row) {
    selected = { side, row };
    render();
    const token = ++recordToken;
    const [id, peer,,,, distance, code] = row;
    const a = side ? current.after : current.before, b = side ? current.before : current.after;
    byId('geometry-selected').textContent = (side ? '变更后 → 变更前' : '变更前 → 变更后') +
      ' · 点 ' + (id + 1) + (peer < 0 ? '' : ' → 点 ' + (peer + 1)) + ' · ' + classify(code) +
      (code < 2 ? ' · ' + String(distance) + ' ' + current.unit : '');
    const left = byId('geometry-source-fields'), right = byId('geometry-peer-fields');
    left.replaceChildren();
    right.replaceChildren();
    try {
      const [original, neighbor] = await Promise.all([record(a, id), record(b, peer)]);
      if (token === recordToken) { rows(left, original); rows(right, neighbor); }
    } catch (error) {
      if (token === recordToken) byId('geometry-selected').textContent += ' · ' + error.message;
    }
  }
  function show(result) {
    current = result;
    selected = null;
    recordToken++;
    resultPanel.hidden = false;
    rows(byId('geometry-stats'), [
      ['变更前 → 变更后', result.forward],
      ['变更后 → 变更前', result.backward]
    ].map(([label, stats]) => [label, stats.total, stats.valid, stats.excludedNan, stats.matched,
      stats.absent, stats.above + ' / ' + stats.denominator,
      stats.aboveRatio === null ? '—' : (stats.aboveRatio * 100).toFixed(3) + '%',
      stats.maxFinite ?? '—', stats.overflow]));
    byId('geometry-result-meta').textContent = '阈值 ' + result.threshold + ' ' + result.unit +
      ' · 全点双向计算 ' + result.ms + ' ms · 原件读取 ' + amount(result.sourceReadBytes) +
      (result.indexReadBytes ? ' · 索引读取 ' + amount(result.indexReadBytes) + '（完整核验）' : '') +
      ' · 图中最多各抽取 24,000 个已计算结果';
    byId('geometry-selected').textContent = '点击点或选择候选，查看两侧原始记录。';
    byId('geometry-source-fields').replaceChildren();
    byId('geometry-peer-fields').replaceChildren();
    pick.replaceChildren(new Option('选择候选记录', ''));
    [result.forward, result.backward].forEach((dir, side) => {
      const group = document.createElement('optgroup');
      group.label = side ? '变更后 → 变更前' : '变更前 → 变更后';
      for (let i = 0; i < dir.candidates.length; i += 7) {
        const p = dir.candidates[i], code = dir.candidates[i + 6];
        group.append(new Option('点 ' + (p + 1) + ' · ' + classify(code), side + ':' + i));
      }
      if (group.children.length) pick.append(group);
    });
    pick.disabled = pick.options.length < 2;
    render();
  }
  panes.forEach((canvas, side) => canvas.onclick = event => {
    const bounds = canvas.getBoundingClientRect();
    const x = (event.clientX - bounds.left) * canvas.width / bounds.width;
    const y = (event.clientY - bounds.top) * canvas.height / bounds.height;
    let hit = null, distance = 36;
    for (const p of projected[side]) {
      const d = (x - p.sx) ** 2 + (y - p.sy) ** 2;
      if (d <= distance) { hit = p.row; distance = d; }
    }
    if (hit) inspect(side, hit);
  });
  pick.onchange = () => {
    if (!pick.value) return;
    const [side, offset] = pick.value.split(':').map(Number);
    inspect(side, (side ? current.backward : current.forward).candidates.subarray(offset, offset + 7));
  };
  viewPicker.onchange = render;
  byId('geometry-open').onclick = () => dialog.showModal();
  byId('geometry-close').onclick = () => dialog.close();
  dialog.onclose = () => { if (worker) stop('几何比较已取消。'); };
  cancel.onclick = () => stop('几何比较已取消。');
  form.onsubmit = event => {
    event.preventDefault();
    if (worker) return;
    const threshold = byId('geometry-threshold').valueAsNumber;
    if (!(threshold >= 0 && Number.isFinite(threshold))) return;
    const input = { before: file('geometry-before'), after: file('geometry-after'),
      beforeIndex: file('geometry-before-index'), afterIndex: file('geometry-after-index'),
      threshold, unit: byId('geometry-unit').value.trim() || '坐标单位' };
    if (!input.before || !input.after) return;
    const script = 'const exports = {};\n' + byId('decoder').textContent + '\n' + lodPackedType +
      '\nself.onmessage = ({ data }) => (' + compareGeometry + ')(data, exports)' +
      '.catch(error => self.postMessage({error: error.message}));';
    const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
    resultPanel.hidden = true;
    current = null;
    recordToken++;
    try {
      const job = new Worker(url);
      worker = job;
      start.disabled = true;
      cancel.hidden = false;
      status.textContent = '正在读取点云…';
      job.onerror = () => { if (worker === job) stop('几何比较失败，请重试。'); };
      job.onmessage = ({ data }) => {
        if (worker !== job) return;
        if (data.progress) {
          const p = data.progress;
          status.textContent = p.phase + ' · ' + p.done + ' / ' + p.total + ' · 已读 ' + amount(p.sourceReadBytes);
        } else if (data.error) {
          stop('几何比较失败 · ' + data.error + ' 可更换文件或清除配套索引后重试。');
        } else {
          stop('双向比较完成。');
          show(data.result);
        }
      };
      job.postMessage(input);
    } catch (error) {
      stop('几何比较失败 · ' + error.message);
    } finally {
      URL.revokeObjectURL(url);
    }
  };
  byId('geometry-clear-indexes').onclick = () => {
    byId('geometry-before-index').value = '';
    byId('geometry-after-index').value = '';
  };
  window.addEventListener('pagehide', () => { if (worker) stop(); });
}
