'use strict';

// Runs in a dedicated worker. Nothing becomes the current file until the
// entire operation and the normal preview decoder have both succeeded.
async function editFile({ file, large, op, indexes, additions, name }, decoder) {
  const read = async blob => new Uint8Array(await blob.arrayBuffer());
  const checked = result => {
    if (result.info.error) throw new Error(result.info.error);
    return result;
  };
  const makeFile = parts => new File(parts, name, { type: 'application/octet-stream' });
  const keep = op === 'keep';
  if (op === 'append') {
    // File.size bounds input only. Compressed or short ASCII records can
    // expand substantially while the worker holds the previous additions.
    let remaining = 128 * 1024 ** 2;
    for (const extra of additions) {
      const prefix = await read(extra.slice(0, 65536));
      remaining -= checked(decoder.edit_size(prefix)).info.recordBytes;
      if (remaining < 0) throw new Error('本批追加的点记录解码后超过 128 MiB，请分批追加。');
    }
  }
  if (!large) {
    if (file.size > 128 * 1024 ** 2) throw new Error('超出整文件编辑上限。');
    let bytes = await read(file);
    if (op === 'append') {
      for (const extra of additions) {
        bytes = checked(decoder.edit_append(bytes, await read(extra))).bytes;
      }
    } else {
      bytes = checked(decoder.edit_filter(bytes, indexes, keep)).bytes;
    }
    return makeFile([bytes]);
  }

  // Keep the unselected parts of a large binary file as references to the
  // original Blob. Coalesce consecutive record numbers before slicing.
  const prefix = await read(file.slice(0, 65536));
  const header = n => checked(decoder.edit_header(prefix, file.size, n));
  const { dataOffset, stride, points } = header(-1).info;
  let count = 0;
  const parts = [];
  const retain = (first, end) => {
    if (end <= first) return;
    if (parts.length >= 16384) throw new Error('选区过于分散，请分批编辑，每次最多 16,384 段。');
    parts.push(file.slice(dataOffset + first * stride, dataOffset + end * stride));
    count += end - first;
  };
  if (op === 'append') {
    retain(0, points);
    for (const extra of additions) {
      const { bytes, info } = checked(decoder.edit_records(prefix, await read(extra)));
      count += info.points;
      parts.push(bytes);
    }
  } else {
    let cursor = 0;
    for (let i = 0; i < indexes.length;) {
      const start = indexes[i++];
      let end = start + 1;
      while (i < indexes.length && indexes[i] === end) { end++; i++; }
      if (start < cursor || end > points) throw new Error('选中的点号超出范围。');
      if (keep) retain(start, end);
      else retain(cursor, start);
      cursor = end;
    }
    if (!keep) retain(cursor, points);
  }
  if (count < 1 || count > 2147483647) throw new Error('编辑后点数超出允许范围。');
  return makeFile([header(count).bytes, ...parts]);
}

// Route pasted rows through the same MoonBit ASCII reader as a PCD file.
// Keep tokens as strings so that integers and F64 are never cast to F32.
function rowsFile(text, layout) {
  const rows = [];
  const width = layout.reduce((n, f) => n + f.count, 0);
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const cells = line.includes(',') ? line.split(',').map(v => v.trim()) : line.trim().split(/\s+/);
    if (cells.length !== width || cells.some(v => !v || /[\s#]/.test(v))) {
      throw new Error('第 ' + (i + 1) + ' 行需要 ' + width + ' 个完整数值。');
    }
    rows.push(cells.join(' '));
  }
  if (!rows.length) throw new Error('请填写至少一行点记录。');
  const header = ['VERSION 0.7', 'FIELDS ' + layout.map(f => f.name).join(' '),
    'SIZE ' + layout.map(f => f.size).join(' '), 'TYPE ' + layout.map(f => f.type[0]).join(' '),
    'COUNT ' + layout.map(f => f.count).join(' '), 'WIDTH ' + rows.length, 'HEIGHT 1',
    'POINTS ' + rows.length, 'DATA ascii'];
  return new File([header.join('\n'), '\n', rows.join('\n'), '\n'], 'pasted.pcd');
}

function createPointEditor() {
  const bar = byId('edit-bar');
  const append = byId('edit-append');
  const dialog = byId('rows-dialog');
  const paste = byId('rows-input');
  let current = null, busy = false;
  let past = [], future = [];
  const dirty = () => current?.edited && !current.downloadRequested;
  const outputName = () => current.name.replace(/\.pcd$/i, '') + '-edited.pcd';

  function refresh() {
    bar.hidden = !current;
    if (!current) return;
    const total = scene.info.points;
    const n = selected.size;
    byId('edit-count').textContent = '已选 ' + number.format(n) + ' / ' + number.format(total) + ' 点';
    byId('edit-delete').disabled = byId('edit-keep').disabled = busy || !n || n === total;
    byId('edit-invert').disabled = busy || !scene.points.length;
    byId('edit-undo').disabled = busy || !past.length;
    byId('edit-redo').disabled = busy || !future.length;
    byId('edit-save').disabled = busy || !current.edited;
    byId('edit-paste').disabled = byId('edit-import').disabled = append.disabled = busy;
    const tips = [];
    if (current.message) tips.push(current.message);
    if (dirty()) tips.push('尚未另存。');
    if (current.downloadRequested) tips.push('已请求下载，请确认文件已保存。');
    if (scene.info.count < total) tips.push('只选取预览中的点。删除会保留未选记录，“只留选中”会舍弃其余所有点。');
    if (scene.range) tips.push('分段编辑只校验读取的记录。');
    if (scene.info.height > 1) tips.push('编辑后点云将展开为一行。');
    tips.push('框选包含遮挡点。Shift 补选，Alt 减选。追加前请核对坐标系和单位。');
    byId('edit-note').textContent = tips.join(' ');
  }

  function opened(name, sources, transaction) {
    const source = sources[0];
    if (transaction) {
      if (transaction.action === 'undo') {
        past.pop();
        future.push(current);
      } else {
        if (transaction.action === 'redo') future.pop();
        else future = [];
        past.push(current);
        if (past.length > 10) past.shift();
      }
      if (transaction.action === 'append') {
        const added = scene.info.points - transaction.previousCount;
        transaction.next.message = '已追加 ' + number.format(added) + ' 点，从第 ' +
          number.format(transaction.previousCount + 1) + ' 点开始。';
      }
      current = transaction.next;
    } else if (sources.length !== 1 || current?.source !== source) {
      past = [];
      future = [];
      current = sources.length === 1 ? { name, source, edited: false } : null;
      byId('edit-mode').value = 'replace';
      paste.value = '';
    }
    refresh();
  }

  function restore(action) {
    if (busy || !current) return;
    const next = (action === 'undo' ? past : future).at(-1);
    if (next) openCloud(next.name, [next.source], -1, false, null, { action, next });
  }

  function apply(op, additions = []) {
    if (!current || busy) return;
    const { info, range } = scene;
    if (op !== 'append' && (!selected.size || selected.size >= info.points)) return;
    if (additions.length > 16 || additions.reduce((n, f) => n + f.size, 0) > 128 * MiB) {
      report('单次追加最多 16 份文件，输入合计不超过 128 MiB。');
      return;
    }
    const indexes = op === 'append' ? new Int32Array(0) : Int32Array.from(selected,
      i => info.indexes?.[i] ?? Math.floor((2 * i + 1) * info.points / (2 * info.count))).sort();
    const source = current.source;
    const file = source instanceof File ? source : new File([embedded(source)], current.name + '.pcd');
    const workerSource = 'const exports = {};\n' + byId('decoder').textContent +
      '\nself.onmessage = async ({ data }) => { try { const file = await (' + editFile.toString() +
      ')(data, exports); self.postMessage({ file }); } catch (e) { self.postMessage({ error: e.message }); } };';
    const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
    pendingName = current.name;
    byId('notice').hidden = true;
    byId('summary').textContent = '正在编辑点记录…';
    setRangeBusy(true);
    try {
      const worker = new Worker(url);
      activeWorker = worker;
      const finish = ({ file, error }) => {
        if (activeWorker !== worker) return;
        worker.terminate();
        activeWorker = null;
        if (error || !file) {
          report('未更改点云 · ' + (error || '无法完成编辑。'));
          return;
        }
        const count = indexes.length;
        const message = op === 'append' ? '' : (op === 'keep' ? '已保留 ' : '已删除 ') +
          number.format(count) + ' 点，现按保留顺序重新编号。';
        const next = { source: file, name: current.name, edited: true, message };
        const focus = range && op === 'append' ? info.points : -1;
        openCloud(current.name, [file], focus, Boolean(range?.dense), null,
          { action: op, next, previousCount: info.points });
      };
      worker.onmessage = ({ data }) => finish(data);
      worker.onerror = () => finish({ error: '编辑失败，请尝试缩小批次。' });
      worker.postMessage({ file, indexes, op, additions, large: Boolean(range), name: outputName() });
    } catch (error) {
      activeWorker?.terminate();
      activeWorker = null;
      report(error.message);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  byId('edit-invert').onclick = () => {
    selected = new Set(scene.points.filter(p => !selected.has(p.i)).map(p => p.i));
    showSelection();
    schedule();
  };
  byId('edit-delete').onclick = () => apply('delete');
  byId('edit-keep').onclick = () => apply('keep');
  byId('edit-undo').onclick = () => restore('undo');
  byId('edit-redo').onclick = () => restore('redo');
  byId('edit-import').onclick = () => append.click();
  append.onchange = () => {
    const additions = Array.from(append.files);
    append.value = '';
    if (additions.length) apply('append', additions);
  };
  byId('edit-save').onclick = () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(current.source);
    link.download = outputName();
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    current.downloadRequested = true;
    refresh();
  };
  byId('edit-paste').onclick = () => {
    byId('rows-schema').textContent = scene.info.fields.flatMap(f =>
      Array.from({ length: f.count }, (_, k) => f.count === 1 ? f.name : f.name + '[' + k + ']')).join('  ');
    byId('rows-error').textContent = '';
    dialog.showModal();
    paste.focus();
  };
  byId('rows-cancel').onclick = () => dialog.close();
  byId('rows-form').onsubmit = event => {
    event.preventDefault();
    try {
      const extra = rowsFile(paste.value, scene.info.fields);
      dialog.close();
      apply('append', [extra]);
    } catch (error) { byId('rows-error').textContent = error.message; }
  };
  document.addEventListener('keydown', event => {
    if (!current || busy || event.repeat || document.querySelector('dialog[open]') ||
        event.target.closest('input, select, textarea, [contenteditable]')) return;
    const key = event.key.toLowerCase();
    if (event.ctrlKey || event.metaKey) {
      if (key === 'z') restore(event.shiftKey ? 'redo' : 'undo');
      else if (key === 'y') restore('redo');
      else return;
    } else if (key === 'delete') apply('delete');
    else if (key === 'escape') { selected.clear(); showSelection(); schedule(); }
    else return;
    event.preventDefault();
  });
  window.addEventListener('beforeunload', event => {
    if (!dirty()) return;
    event.preventDefault();
    event.returnValue = true;
  });
  return {
    opened, refresh,
    setBusy(value) { busy = value; refresh(); },
    allowOpen(sources) {
      return !current?.edited || (sources.length === 1 && current.source === sources[0]) ||
        confirm(dirty() ? '还有编辑结果未另存。放弃这些修改并打开另一份点云？'
          : '请确认下载成功。打开另一份点云将清除当前的编辑记录，是否继续？');
    },
  };
}
