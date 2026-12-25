'use strict';
// Deterministic exercise of the actual worker body, with its message
// channel and timers controlled by the test. No browser or file required.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const read = (i, name) => fs.readFileSync(process.argv[i] || path.join(__dirname, 'web', name), 'utf8').replaceAll('\r', '');
const viewer = read(2, 'viewer.js'), source = read(3, 'infer.js');
const lod = read(4, 'lod.js'), projection = read(5, 'full-edit.js');
const first = viewer.indexOf("const source = kind === 'infer' ?"), last = viewer.indexOf('const url = URL.createObjectURL', first);
assert.ok(first > 0 && last > first);
const body = Function('byId', 'kind', viewer.slice(first, last) + ';return source')(() => ({ textContent: source }), 'infer');
let channel;
class PortPair {
  constructor() {
    this.port1 = channel = { close() { this.closed = true; } };
    this.port2 = {};
  }
}
const timers = new Map(), replies = [];
const self = { postMessage(data, transfer) {
  if (data.rimPort) { channel.request = data; return; }
  replies.push(structuredClone(data, transfer ? { transfer } : undefined));
} };
Function('self','MessageChannel','setTimeout','clearTimeout',body)(self, PortPair,
  (callback, ms) => { timers.set(ms, callback); return ms; }, id => timers.delete(id));
const fire = ms => { const f = timers.get(ms); assert.ok(f, 'timer '+ms); timers.delete(ms); f(); };
const depth = z => z / (2304 + .22 * z);
function plate(cx) {
  const xyz = [], rgb = [];
  let seed = 31;
  const rand = () => ((seed = (Math.imul(seed,1664525) + 1013904223) >>> 0) / 2**31 - 1);
  for (let i = -300; i < 300; i += 2) for (let j = -160; j < 160; j += 2) {
    const u = i + .8 * rand(), v = j + .8 * rand(), noise = .23 * rand();
    if (Math.abs(i) < 140 && Math.abs(j) < 40) continue;
    xyz.push(cx + u, 262 + v, depth(80 + .18*u + .28*v + noise + (j <= -40 ? 78 : 0)));
    rgb.push(...(j <= -40 ? [.7,.3,.1] : [.2,.7,.8]));
  }
  return { xyz:Float64Array.from(xyz),rgb:Float32Array.from(rgb),width:800,height:520,
    zoom:8,originX:400,originY:249.6,allowRim:true,allowTone:true };
}
const start = data => {
  assert.equal(timers.size, 0); assert.equal(replies.length, 0);
  channel = null; self.onmessage({data});
  return channel;
};
const finish = (port, data) => port.onmessage({data});
const rgb = x => ({ tones:Float32Array.of(x,298,depth(80+.28*36),0x3bb3cc) });
const bytes = a => Buffer.from(a.buffer,a.byteOffset,a.byteLength);
const same = (a,b) => bytes(a).equals(bytes(b));
const primary = plate(390), second = plate(430);
assert.equal(start({...primary,allowTone:false}),null);
const raw = replies.shift();
assert.ok(raw.indices.length);
const delayed = start(primary);
assert.ok(delayed?.request.toneOnly);
fire(500);
const preview = replies.shift();
assert.equal(preview.rimPending,true);
assert.ok(same(preview.vertices,raw.vertices));
assert.ok(same(preview.indices,raw.indices));
finish(delayed,rgb(390));
const ready = replies.shift();
assert.ok(delayed.closed && !ready.rimPending && !ready.rimTimeout);
assert.ok(same(ready.indices,raw.indices) && !same(ready.vertices,raw.vertices));
assert.ok(same(preview.vertices,raw.vertices),'preview mutated by final paint');
const immediate = start(primary);
finish(immediate,rgb(390));
assert.ok(same(replies.shift().vertices,ready.vertices));
const timeout = start(primary);
fire(500); replies.shift(); fire(3000);
const fallback = replies.shift();
assert.ok(timeout.closed && fallback.rimTimeout && same(fallback.vertices,raw.vertices));
const moved = start(second);
finish(timeout,rgb(390)); // force even a closed channel to deliver its old callback
assert.equal(replies.length,0);
assert.ok(!moved.closed);
finish(moved,rgb(430));
const updated = replies.shift();
const control = start(second); finish(control,rgb(430));
assert.ok(same(updated.vertices,replies.shift().vertices));
const broken = start(primary); broken.onmessageerror();
assert.ok(same(replies.shift().vertices,raw.vertices));
assert.equal(timers.size,0);

// Drive the real index-worker request branch. A packed 0xffc0c080 NaN
// payload is read as bytes, including the high colour bit, never as F32.
const begin = lod.indexOf('    if (data.rimPort) {\n      let support = null;');
const end = lod.indexOf('    try {\n      clearTimeout(planTimer);',begin);
assert.ok(begin > 0 && end > begin);
const lib = Function(projection+'\n'+lod+'\nreturn {lodDispersedRows,lodRecordReader,lodPackedType,dispatch(data,current,index,dispersed,reader) { let rimScratch, hints;\n'+
  lod.slice(begin,end)+'\n}};')();
const text = new TextEncoder().encode('VERSION .7\nFIELDS x y z rgba\nSIZE 4 4 4 4\nTYPE F F F F\nWIDTH 1\nHEIGHT 1\nPOINTS 1\nDATA binary\n');
assert.equal(lib.lodPackedType(text).index,3);
const info = {points:1,stride:16,recordLimitBytes:4096,fields:['x','y','z','rgba'].map((name,i)=>
  ({name,count:1,type:i===3?'U32':'F32',offset:4*i}))};
const block = Buffer.alloc(16);
block.writeUInt32LE(0xffc0c080,12);
const rows=lib.lodDispersedRows(info),reader=lib.lodRecordReader(info);
rows.record(0,block);rows.finish(reader);
const camera={width:800,height:520,refine:true,view:{yaw:0,pitch:0,zoom:1},normal:{center:[0,0,0],span:2,magnitude:1}};
function fetch(id,colors=true) {
  let output,closed;
  const rimPort = {postMessage(data,transfer){output=structuredClone(data,{transfer})},close(){closed=true}};
  lib.dispatch({rimPort,viewId:14,colors,toneOnly:true,pose:camera,box:[200,100,600,400]},
    id==null?null:{id},{info},rows,reader);
  assert.ok(closed);return output;
}
assert.equal(fetch(14).tones[3],0xc0c080);
assert.equal(fetch(13),null);
assert.equal(fetch(null),null);
assert.equal(fetch(14,false),null);
assert.equal(block.readUInt32LE(12),0xffc0c080);
console.log('Colour-only preview, late reply, timeout, invalidated view, channel error and packed RGB passed.');
