'use strict';
// Synthetic range preview and transfer regression, Node 20+, no file fixtures.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const page = fs.readFileSync(process.argv[2] || process.env.LOD_VIEWER ||
  path.join(__dirname, '../../_build/moonpcd-viewer.html'), 'utf8');
const decoder = page.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1];
const body = page.slice(page.indexOf('function createDecoder()'), page.indexOf('function parkDecoder('));
// Capture the same JS the viewer puts in its decoder worker.
const source = Function('byId', 'sparkEdition', 'Blob', 'URL', 'Worker', body + '\nreturn createDecoder();')(
  () => ({textContent:decoder}), false, class { constructor(parts) { this.source = parts.join(''); } },
  {createObjectURL: b => b, revokeObjectURL() {}}, class { constructor(url) { return url; } }).source;
let message, transferred;
const self = {postMessage(data, transfer = []) {
  const ids = data.info?.indexes;
  transferred = ids instanceof Int32Array && transfer.includes(ids.buffer);
  message = structuredClone(data, {transfer});
  if (transferred) assert.equal(ids.byteLength, 0);
}};
Function('self', source)(self);
const send = data => { self.onmessage({data}); return message; };

function exercise(total, stride, focus, dense, tag) {
  const wide = stride > 4096;
  const head = new TextEncoder().encode('VERSION 0.7\nFIELDS tag z x y point meta pad\n' +
    'SIZE 1 4 8 4 4 8 ' + (wide ? '8' : '1') + '\nTYPE U F F F U F ' + (wide ? 'F' : 'U') +
    '\nCOUNT 1 1 1 1 1 2 ' + (stride - 37) / (wide ? 8 : 1) +
    '\nWIDTH ' + total + '\nHEIGHT 1\nPOINTS ' + total + '\nDATA binary\n');
  const size = head.byteLength + stride * total;
  function open() {
    const {plan} = send({prefix:head.buffer, size, focus, dense});
    assert(!plan.error && !plan.full, plan.error);
    assert(!plan.indexes);
    return plan;
  }
  const plan = open();
  assert.equal(plan.count, Math.min(dense ? 240000 : 30000, Math.floor(8388608 / stride), total));
  assert.equal(plan.ranges.length, focus < 0 ? Math.min(256, plan.count) : 1);
  const input = new ArrayBuffer(stride * plan.count);
  const v = new DataView(input);
  const expected = [];
  for (const [start, count] of plan.ranges) for (let j = 0; j < count; j++) {
    const id = start + j, p = expected.length * stride;
    assert(id >= 0 && id < total && (!expected.length || id > expected.at(-1)));
    v.setUint8(p, tag); v.setFloat32(p + 1, -0, true);
    v.setFloat64(p + 5, 1 + id * Number.EPSILON, true);
    v.setFloat32(p + 13, id % 128, true);
    v.setUint32(p + 17, id, true);
    v.setBigUint64(p + 21, 0x7ff8000000000777n, true);
    v.setFloat64(p + 29, id + .25, true);
    v.setUint8(p + stride - 1, id % 253);
    expected.push(id);
  }
  if (focus < 0) { assert.equal(expected[0], 0); assert.equal(expected.at(-1), total - 1); }
  else assert(expected.includes(focus));
  const result = send([input.slice(0)]);
  assert(!result.info.error && transferred, result.info.error);
  assert.deepEqual(Array.from(result.info.indexes), expected);
  assert.deepEqual(result.bytes, new Uint8Array(input));
  open();
  const short = send([input.slice(0,-1)]);
  assert(short.info.error && !short.info.indexes && !short.bytes.byteLength);
  open();
  v.setFloat64(input.byteLength - stride + 29, -Infinity, true);
  const invalid = send([input]);
  assert(!invalid.info.indexes && !invalid.bytes.byteLength);
  assert(invalid.info.error.includes('point ' + (expected.at(-1) + 1) + ' meta[1]: infinity'), invalid.info.error);
}
exercise(2147483647, 39, -1, false, 11);
exercise(4000000, 41, -1, true, 17);
exercise(3000, 32749, -1, false, 24);
exercise(3000, 32749, 2999, false, 26);
exercise(2147483647, 39, -1, false, 52);
console.log('Range IDs, mixed fields, wide rows, transfers, short read and invalid last row passed');
