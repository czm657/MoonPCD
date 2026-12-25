'use strict';
// Node 20+, no browser or external files. Run against the standalone viewer.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(process.argv[2] || process.env.LOD_VIEWER ||
  path.join(__dirname, '../../_build/moonpcd-viewer.html'), 'utf8');
const section = (a,b) => html.slice(html.indexOf(a), html.indexOf(b,html.indexOf(a)+a.length));
const decoder = Function('const exports={};' +
  html.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1] + ';return exports;')();
const getters = Function('return ' + html.match(/const getters = (\{[^}]*\})/)[1])();
const start = Function('self','navigator','decoder','getters','Blob','FileReader',
  section('function cameraProjection(', 'function inEditBox(') +
  section('function lodScore(', 'function lodWheelDelay(').replace(
    'function runLodWorker(decoder, getters) {',
    '$& self.state=()=>[inFlight.size,current?.id,previous?.id,resident?.size];') +
    '\nrunLodWorker(decoder,getters);');

const n = 1050001, stride = 18;
const header = Buffer.from(['VERSION .7','FIELDS tag z y x tail','SIZE 1 4 4 8 1',
  'TYPE U F F F U','WIDTH ' + n,'HEIGHT 1','POINTS ' + n,'DATA binary',''].join('\n'));
const buf = Buffer.alloc(header.length+n*stride);
header.copy(buf);
for (let i=0, at=header.length; i<n; i++, at+=stride) {
  buf[at] = 12;
  buf.writeFloatLE(i%257===66 ? NaN : (i%7-3)/200, at+1);
  buf.writeFloatLE((Math.floor(i/64)%77-38)/200, at+5);
  buf.writeDoubleLE((i%64-32)/200, at+9);
  buf[at+stride-1] = i%239;
}
const pose = zoom => ({width:2560,height:1440,normal:{center:[0,0,0],magnitude:1,span:2},
  view:{yaw:0,pitch:1.1,zoom},size:2.4,pixel:2.4,mode:'depth',enhance:false,refine:true});
const A=pose(4), B=pose(4.01);
let id=0, previous, last, bytes, probes, calls, fault, entered, late, aborted=0;
class Part {
  constructor(src) { this.src=src; }
  arrayBuffer() { return this.src.arrayBuffer(); }
}
class Input extends File {
  slice(a,b) { return new Part(super.slice(a,b)); }
}
class Reader {
  readAsArrayBuffer(p) {
    const size=p.src.size;
    bytes+=size;
    calls++;
    if (size===stride) probes++;
    const action = fault;
    fault='';
    if (action==='throw') throw Error('injected');
    if (action==='hold') {
      late=()=>{this.result=new ArrayBuffer(size);this.onloadend?.();};
      entered(size);
      return;
    }
    p.arrayBuffer().then(r=>{
      if (this.stopped) return;
      if (action==='change') new Uint8Array(r)[0]^=1;
      if (action==='error') this.error=Error('injected');
      else this.result=action==='short'?r.slice(0,-1):r;
      this.onloadend();
    });
  }
  abort() { aborted++; this.stopped=true; this.result=null; this.onloadend(); }
}
const events=[];
const self={postMessage(m,transfer) {
  last=structuredClone(m,{transfer:transfer||[]});
  if (['view','cancelled','error'].includes(m.kind)) events.push([m.kind,m.id]);
}};
start(self,{hardwareConcurrency:1},decoder,getters,Part,Reader);
const send=data=>self.onmessage({data});
const empty=()=>assert.deepEqual(self.state(),[0,undefined,undefined,undefined]);
async function open() {
  await send({file:new Input([buf],'same.pcd',{lastModified:5})});
  assert.equal(last.kind,'ready',last.error);
  assert(last.reusable && last.diskRefine);
  empty();
}
function request(camera,action='') {
  fault=action;
  bytes=calls=probes=0;
  return send({camera,id:++id,previous});
}
async function view(camera,kind,action) {
  await request(camera,action);
  assert.equal(last.kind,'view',last.error);
  assert.equal(last.id,id);
  assert.equal(last.extraReadBytes,bytes);
  assert(calls>0 && calls<=64 && bytes<=16*1024**2);
  assert.equal(self.state()[0],0);
  previous=id;
  if (action) {
    assert(last.warning && !last.added && !fault);
    return empty();
  }
  assert(last.added>0 && !last.warning);
  if (kind==='cold') assert(!probes && self.state()[3]>0);
  if (kind==='warm') assert(probes && probes<calls);
  if (kind==='hit') assert.equal(probes,calls);
  return [last.indexes,last.bytes];
}
async function cancel(camera,mode='cancel',probe=false) {
  const seen=events.length, before=aborted;
  const active=new Promise(resolve=>{entered=resolve;});
  const pending=request(camera,'hold');
  const size=await active;
  assert.equal(size===stride,probe);
  assert(self.state()[0]>0 && self.state()[0]<=4);
  const old=id;
  if (mode==='cancel') await send({cancel:old});
  if (mode==='pause') await send({pause:true});
  if (mode==='replace') await open();
  if (mode==='next') await view(B,'cold');
  assert(aborted>before);
  await pending;
  assert.deepEqual(events.slice(seen),mode==='cancel'?[['cancelled',old]]:
    mode==='next'?[['view',id]]:[]);
  if (mode!=='next') empty();
  if (mode==='pause') {
    await send({resume:true});
    assert(last.reused && last.kind==='ready');
  }
  const result=mode==='next'?[last.indexes,last.bytes]:await view(B,'cold');
  const state=self.state(), end=events.length;
  late();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(self.state(),state);
  assert.equal(events.length,end);
  return result;
}
(async()=>{
  const timer=setTimeout(()=>{throw Error('worker did not settle');},30000);
  try {
    // Force serial processing and cancel after the first block. A partially
    // measured frame must not change a retry, including the short last block.
    const makePool=Function(section('function lodSupportGrid(','</script>')+
      section('function lodFootprints(', 'function lodRimSupport(')+';return lodSurfacePool;')();
    const pool=makePool(1,()=>assert.fail('unexpected helper'));
    const points=Array.from({length:30001},(_,i)=>({
      sx:3*(i%200),sy:3*Math.floor(i/200),depth:(i%19)*.00001
    }));
    const full=await pool(structuredClone(points),3840,2160,2.4,4);
    let turns=0;
    assert.equal(await pool(points,3840,2160,2.4,4,async()=>++turns===2),null);
    assert.equal(turns,2);
    assert.deepEqual(await pool(points,3840,2160,2.4,4,async()=>false),full);
    await open();
    const a=await view(A,'cold'), b=await view(B,'warm');
    assert.deepEqual(await view(A,'hit'),a);
    assert.deepEqual(await cancel(B,'cancel',true),b);
    assert.deepEqual(await cancel(A,'cancel',true),b);
    for (const mode of ['cancel','pause','next','replace']) {
      await send({discard:true});
      assert.deepEqual(await cancel(A,mode),b);
    }
    await send({discard:true});
    await send({cancel:id+1});
    await request(A);
    assert.equal(last.kind,'cancelled');
    assert.equal(bytes,0);
    for (const action of ['short','error','throw','change']) {
      await view(A,'cold');
      await view(B,'warm',action);
      assert.deepEqual(await view(B,'cold'),b);
      await send({discard:true});
    }
    console.log('queue OK. Aborted reads',aborted,'terminal events',events.length);
  } finally {clearTimeout(timer);}
})().catch(e=>{console.error(e);process.exitCode=1;});
