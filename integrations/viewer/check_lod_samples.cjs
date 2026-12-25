'use strict';
// Node 20+, no packages, network, browser or data files. Run against a built viewer.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const hash = data => require('node:crypto').createHash('sha256').update(data).digest('hex');
const html = fs.readFileSync(process.argv[2] || process.env.LOD_VIEWER ||
  path.join(__dirname, '../../_build/moonpcd-viewer.html'), 'utf8');
const section = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a) + a.length));
const decoder = Function('const exports={};' +
  html.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1] + ';return exports;')();
const getters = Function('return ' + html.match(/const getters = (\{[^}]*\})/)[1])();
const start = Function('self', 'navigator', 'decoder', 'getters',
  section('function cameraProjection(', 'function inEditBox(') +
  section('function lodSupportGrid(', '</script>') +
  section('function lodScore(', 'function lodWheelDelay(') + '\nrunLodWorker(decoder,getters);');
const camera = {width:2560, height:1440, normal:{center:[0,0,0], magnitude:1, span:2},
  size:2.4, pixel:2.4, mode:'depth', enhance:true, refine:true,
  view:{yaw:0, pitch:Math.PI / 2, zoom:4, panX:0, panY:0}};
const B = {...camera, view:{...camera.view, panX:.027}};
const n = 1048577, stride = 15;
const header = Buffer.from(['VERSION .7','FIELDS x y z r g b','SIZE 4 4 4 1 1 1','TYPE F F F U U U',
  'WIDTH '+n,'HEIGHT 1','POINTS '+n,'DATA binary',''].join('\n'));
const data = Buffer.alloc(n * stride);
// Two separate planes, an open vertical slit and repeated observations.
for (let i = 0; i < n; i++) {
  const j = i*stride, x = (i%512 - 256) || -1, y = ((i>>9)%256 - 128);
  data.writeFloatLE(i<2 ? 2*i-1 : x/864, j); data.writeFloatLE(i<2 ? 2*i-1 : y/864, j+4);
  data.writeFloatLE(x<0 ? -.05 : .05, j+8);
  data[j+12] = x<0 ? 255 : 0; data[j+13] = i%251; data[j+14] = i%239;
}
let read = 0, id = 0, previous, log = [], interrupt;
class Source extends File {
  slice(...args) {
    const b = super.slice(...args);
    read += b.size;
    return b;
  }
}
const self = {postMessage(m, transfer) {
  if (m.kind === 'error') throw Error(m.error);
  if (['ready','view','samples'].includes(m.kind)) log.push(structuredClone(m,{transfer:transfer || []}));
  if (interrupt && m.kind === 'view') queueMicrotask(() => send(interrupt));
}};
start(self, {hardwareConcurrency:1}, decoder, getters);
const send = data => self.onmessage({data});
async function request(pose, hit, active = false) {
  read = 0; log = [];
  await send({camera:pose, id:++id, previous});
  previous = id;
  assert.deepEqual(log.map(m => m.kind),active ? ['view','samples'] : ['view']);
  const primary = log[0];
  assert.equal(primary.extraReadBytes, read);
  assert(read > 0 && read <= 15*1024**2 && (hit ? read <= 64*stride : read > 1024**2),[id,read,primary.added]);
  assert(primary.added && primary.indexes.length <= 65000);
  if (active) check(primary, log[1], pose, false);
  return [hash(primary.indexes),hash(primary.bytes),hash(primary.surface.flags),hash(primary.surface.factors)];
}
function check(main, reply, pose, resident) {
  assert.equal(reply.id, main.id);
  const s = reply.samples, ratio = pose.sampleRatio;
  assert(s && s.resident === resident && s.indexes.length > 10000);
  assert.equal(s.w,2560); assert.equal(s.h,1440);
  const physical = s.pages ? new Uint32Array(s.pixels.length) : s.pixels;
  if (s.pages) {
    for (let p=0; p+1<s.pages.length; p++)
      for (let j=s.pages[p]; j<s.pages[p+1]; j++) physical[j]=p*256+s.pixels[j];
  }
  const occupied = new Set(main.indexes), pixels = new Set(physical);
  assert.equal(pixels.size,s.indexes.length);
  assert(s.bytes.length+s.indexes.byteLength+s.pixels.byteLength+(s.pages?.byteLength||0)+main.indexes.length*19 <= 8*1024**2);
  for (let i=0;i<s.indexes.length;i++) {
    const id = s.indexes[i], j = id*stride, p = physical[i];
    assert(!occupied.has(id)); occupied.add(id);
    assert.equal(data.compare(s.bytes,i*stride,(i+1)*stride,j,j+stride),0);
    const factor = 3456/(1-data.readFloatLE(j+8)*.22);
    const x = Math.floor(1280+pose.view.panX*3456+factor*data.readFloatLE(j));
    const y = Math.floor(1440*.48+factor*data.readFloatLE(j+4));
    assert.equal(p, y*2560+x);
    assert(Math.abs(p%2560+.5-1280-pose.view.panX*3456)>3);
    assert.equal(s.bytes[i*stride+12], x < 1280+pose.view.panX*3456 ? 255 : 0);
  }
  assert.equal(reply.ratio,ratio);
}
(async () => {
  await send({file:new Source([header,data],'gap.pcd')});
  assert(log.at(-1).diskRefine);
  const a = await request(camera,false), b = await request(B,false);
  assert.deepEqual(await request(camera,true),a);
  const main = log[0];
  read = 0; log = [];
  await send({samplesOnly:{...camera,sampleRatio:1}, id, indexes:main.indexes});
  assert.equal(read,0); check(main,log[0],{...camera,sampleRatio:1},true);
  assert.deepEqual(await request({...B,sampleRatio:1},false,true),b);
  assert.deepEqual(await request({...camera,sampleRatio:1},false,true),a);
  assert.deepEqual(await request(B,true),b);
  await request({...camera,width:1280,height:720,sampleRatio:2},false,true);
  await request({...camera,width:3200,height:1800,sampleRatio:.8},false,true);
  interrupt = {pause:true};
  await request({...camera,sampleRatio:1},false);
  read = 0; log = [];
  await send({samplesOnly:{...camera,sampleRatio:1},id,indexes:main.indexes});
  assert.equal(read,0); assert.equal(log.length,0);
  await send({resume:true});
  assert.equal(read,header.length+3*stride);assert(log[0].reused);
  interrupt = {dropSamples:true};
  await request({...camera,sampleRatio:1},false);
  interrupt = {cancel:id+1};
  await request({...camera,sampleRatio:1},false);
  console.log('Passed. Primary rows, footprints, A8, late opt-in, budget, slit, depth step, ratios .8/1/2, pause, resume, expiry guard and cancellation.');
})().catch(e => { console.error(e); process.exitCode=1; });
