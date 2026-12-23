'use strict';

// Runs in a dedicated, cancellable worker. The first pass queries every
// after-file block and builds its bounds. Later queries can skip entire
// blocks, using the very same distance comparator as the MoonBit heap.
async function spatialQuery({ before, after, focus, center, index }, decoder) {
  const start = performance.now();
  const read = async (file, offset, length) => {
    const data = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    if (data.length !== length) throw new Error('文件读取不完整，请重新选择点云。');
    return data;
  };
  const checked = result => {
    if (result.info.error) throw new Error(result.info.error);
    return result;
  };
  const left = await read(before, 0, Math.min(65536, before.size));
  const right = await read(after, 0, Math.min(65536, after.size));
  const a = checked(decoder.edit_header(left, before.size, -1)).info;
  const query = checked(decoder.spatial_search(right, after.size, focus, ...center));
  const { dataOffset, stride, points } = query.info;
  if (a.stride !== stride || a.points !== points) throw new Error('源文件的记录数或步长发生变化。');
  const capacity = Math.floor(1048576 / stride);
  const blocks = Math.ceil(points / capacity);
  if (blocks > 131072) throw new Error('文件超过空间索引的 131,072 块上限，请分区处理。');
  const cached = Boolean(index);
  const boxes = index || new Float64Array(blocks * 6);
  if (boxes.length !== blocks * 6) throw new Error('索引与源文件不匹配。');
  const stats = { cached, blocks, visited: 0, indexBytes: boxes.byteLength,
    headerBytes: left.length + right.length, scanBytes: 0, gatherBytes: 0, gatherReads: 0 };
  const bounds = i => boxes.subarray(i * 6, i * 6 + 6);
  // Sorting changes the visit order only. Invalidating a candidate block
  // always goes through query.needed, including equal-distance ties.
  const origin = Math.floor(focus / capacity);
  const order = Array.from({ length: blocks }, (_, i) => i);
  if (cached) {
    const distance = bounds => Math.hypot(...center.map((v, j) =>
      Math.max(bounds[j] - v, 0, v - bounds[j + 3])));
    const rank = Float64Array.from(order, i => i === origin ? -1 :
      Number.isNaN(boxes[i * 6]) ? Infinity : distance(bounds(i)));
    order.sort((i, j) => rank[i] - rank[j] || i - j);
  }
  let update = 0;
  for (const [n, i] of order.entries()) {
    const box = bounds(i);
    if (cached && i !== origin && (Number.isNaN(box[0]) || !query.needed(box))) continue;
    const first = i * capacity;
    const length = Math.min(capacity, points - first) * stride;
    const bytes = await read(after, dataOffset + first * stride, length);
    const status = query.scan(first, bytes, box);
    if (status === 'empty') box[0] = NaN;
    else if (status) throw new Error(status);
    stats.visited++;
    stats.scanBytes += length;
    if (performance.now() >= update) {
      self.postMessage({ progress: { done: n + 1, blocks, read: stats.scanBytes } });
      update = performance.now() + 100;
    }
  }
  stats.scanMs = Math.round(performance.now() - start);
  const selection = checked(query.finish());
  const ids = Int32Array.from(selection.info.indexes);
  const afterRows = selection.bytes;
  if (!ids.length || !ids.includes(focus)) throw new Error('有效空间邻域缺少目标点。');
  if (afterRows.length !== ids.length * stride) throw new Error('变更后近邻记录长度不符。');
  // The scan retained the complete after-rows. Only read the before-file.
  // Include gaps up to 8 KiB, with at most 1 MiB per slice.
  const spans = [];
  for (let first = 0; first < ids.length;) {
    let end = first + 1;
    while (end < ids.length && (ids[end] - ids[end - 1] - 1) * stride <= 8192 &&
        (ids[end] - ids[first] + 1) * stride <= 1048576) end++;
    spans.push({ first, end, length: (ids[end - 1] - ids[first] + 1) * stride });
    first = end;
  }
  const beforeRows = new Uint8Array(ids.length * stride);
  const total = spans.length;
  const gatherStart = performance.now();
  let next = 0;
  self.postMessage({ progress: { gathering: true, done: 0, total } });
  update = performance.now() + 100;
  // One shared queue caps outstanding reads. Claim each job before
  // awaiting it and write to disjoint offsets, regardless of completion order.
  async function gather() {
    while (next < total) {
      const { first, end, length } = spans[next++];
      const bytes = await read(before, a.dataOffset + ids[first] * stride, length);
      if (length === (end - first) * stride) {
        beforeRows.set(bytes, first * stride);
      } else {
        for (let j = first; j < end; j++) {
          const from = (ids[j] - ids[first]) * stride;
          beforeRows.set(bytes.subarray(from, from + stride), j * stride);
        }
      }
      stats.gatherBytes += length;
      stats.gatherReads++;
      if (performance.now() >= update) {
        self.postMessage({ progress: { gathering: true, done: stats.gatherReads, total } });
        update = performance.now() + 100;
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(8, total) }, gather));
  } finally {
    // On a short read, don't let other lanes start additional requests.
    next = total;
  }
  stats.gatherMs = Math.round(performance.now() - gatherStart);
  const result = checked(decoder.spatial_preview(left, before.size, right, after.size,
    focus, ids, beforeRows, afterRows));
  stats.ms = Math.round(performance.now() - start);
  self.postMessage({ result, stats, boxes },
    [boxes.buffer, result.before.buffer, result.bytes.buffer, result.flags.buffer]);
}

function createSpatialReview() {
  const button = byId('report-global');
  const hint = byId('global-hint');
  // File identity, not a filename or size, scopes this in-memory index.
  const indexes = new WeakMap();
  let running = null;
  function resetControls() {
    running = null;
    const range = scene?.range;
    if (!range?.review) return;
    const cached = indexes.has(range.file);
    button.textContent = range.spatial ? '返回点序区间' : '查找全文件近邻';
    hint.textContent = '以第 ' + number.format(range.focus + 1) + ' 点为中心。' +
      (range.spatial ? '按变更后坐标搜索，两侧按原点号配对。'
        : cached ? '复用空间索引，最坏情况下仍需读取全部记录。'
          : '首次将分块扫描变更后文件，索引只保留在本页。');
  }
  function stop() {
    running.terminate();
    activeWorker = null;
    setRangeBusy(false);
    resetControls();
    byId('summary').textContent = scene.summary;
  }
  function start() {
    const range = scene.range;
    const { file, focus, review, dense, spatial } = range;
    if (spatial) {
      nearPoint.checked = spatial.wasNear;
      jumpTo(focus, review.index, dense);
      return;
    }
    const i = scene.info.indexes.indexOf(focus);
    const center = ['x', 'y', 'z'].map(axis => readValue(scene.data, scene.info.stride,
      i, scene.info.fields.find(f => f.name === axis)));
    if (!center.every(Number.isFinite)) {
      report('变更后的定位点没有有效的 XYZ 坐标，无法搜索空间邻域。');
      return;
    }
    const script = 'const exports = {};\n' + byId('decoder').textContent +
      '\nself.onmessage = ({data}) => (' + spatialQuery.toString() +
      ')(data, exports).catch(e => self.postMessage({error: e.message}));';
    const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
    const started = performance.now();
    try {
      const worker = new Worker(url);
      activeWorker = running = worker;
      setRangeBusy(true);
      byId('notice').hidden = true;
      button.disabled = false;
      button.textContent = '取消查询';
      hint.textContent = '正在检查两份文件的头部…';
      worker.onerror = () => {
        if (activeWorker !== worker) return;
        stop();
        report('空间查询失败，已保留上一次视图。');
      };
      worker.onmessage = ({ data }) => {
        if (activeWorker !== worker) return;
        const { progress, result, stats, boxes, error } = data;
        if (progress) {
          hint.textContent = progress.gathering ? '正在读取近邻记录，已完成 ' +
            number.format(progress.done) + ' / ' + number.format(progress.total) + ' 段。'
            : '已检查 ' + progress.done + ' / ' + progress.blocks + ' 块，读取 ' +
              (progress.read / MiB).toFixed(1) + ' MiB';
          return;
        }
        stop();
        try {
          if (error) throw new Error(error);
          verifyDetail(review, focus, result);
          stats.wasNear = nearPoint.checked;
          loadScene(result, { ...range, spatial: stats });
          indexes.set(file, boxes);
          stats.viewMs = Math.round(performance.now() - started);
          resetControls();
        } catch (reason) {
          report(reason.message);
        }
      };
      worker.postMessage({ before: review.before, after: file, focus, center, index: indexes.get(file) });
    } catch (error) {
      if (running) stop();
      report(error.message);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  button.onclick = () => running ? stop() : start();
  return { resetControls };
}
