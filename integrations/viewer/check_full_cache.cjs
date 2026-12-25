'use strict';
// Node 20+, no browser, packages, point clouds or network needed.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const sha=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
const html=fs.readFileSync(process.argv[2]||process.env.LOD_VIEWER||path.join(__dirname,'../../_build/moonpcd-viewer.html'),'utf8');
const part=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)+a.length));
const decoder=Function('const exports={};'+html.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1]+';return exports;')();
const getters=Function('return '+html.match(/const getters = (\{[^}]*\})/)[1])();
const start=Function('self','navigator','decoder','getters',
  part('function cameraProjection(','function inEditBox(')+part('function lodSupportGrid(','</script>')+
  part('function lodScore(','function lodWheelDelay(')+'runLodWorker(decoder,getters);return cameraProjection;');

async function run(mixed){
  const side=1280,n=side*side+1,stride=mixed?18:15;
  const header=Buffer.from(['VERSION .7','FIELDS x y z r g b'+(mixed?' tag':''),
    'SIZE 4 4 4 '+(mixed?'2 1 2 1':'1 1 1'),'TYPE F F F U U U'+(mixed?' U':''),
    'WIDTH '+n,'HEIGHT 1','POINTS '+n,'DATA binary',''].join('\n'));
  const raw=Buffer.alloc(n*stride);
  for(let i=0;i<n;i++){
    const k=i*stride;
    raw.writeFloatLE(i%side*2/side-1,k);
    raw.writeFloatLE(Math.floor(i/side)*2/side-1,k+4);
    for(let j=12;j<stride;j++)raw[k+j]=(i*17+j*31)&255;
  }
  let read=0,id=0,fail=false;
  class Source extends File{
    slice(a,b){
      const p=super.slice(a,b);read+=p.size;
      return fail?new Blob([]):p;
    }
  }
  const queue=[];
  const worker={postMessage(m,t){
    if(m.kind==='error')throw Error(m.error);
    if(['ready','view','samples'].includes(m.kind))queue.push(structuredClone(m,{transfer:t||[]}));
  }};
  const project=start(worker,{hardwareConcurrency:1},decoder,getters);
  const send=data=>worker.onmessage({data});
  async function open(){
    fail=false;
    await send({file:new Source([header,raw],'full.pcd')});
    const ready=queue.shift();
    assert(ready.diskRefine&&ready.canSample);
  }
  const camera={width:2560,height:1224,size:1.3,pixel:2,mode:'depth',enhance:true,refine:true,
    normal:{magnitude:1,center:[0,0,0],span:2},view:{yaw:0,pitch:Math.PI/2,zoom:2.3,panX:0,panY:.32}};
  const enabled={...camera,sampleRatio:1};
  const projectAt=project(camera.width,camera.height,camera.view);
  async function request(pose){
    read=0;
    await send({camera:pose,id:id+1,previous:id++});
    const a=queue.shift();
    assert.equal(a.kind,'view');assert.equal(a.extraReadBytes,read);
    const summary=[sha(a.indexes),sha(a.bytes),sha(a.surface.factors),sha(a.surface.flags)];
    return {a,summary};
  }
  function check(a){
    assert(!a.warning&&a.canSampleCache&&!a.added&&!read&&a.indexes.length===65000);
    const r=queue.shift();
    assert(r?.kind==='samples'&&r.id===id&&!r.sampleError&&!queue.length);
    const s=r.samples;
    assert(s?.resident&&!s.pages&&s.indexes.length>0);
    assert.equal(s.indexes.length,new Set(s.pixels).size);
    const total=a.bytes.byteLength+a.indexes.byteLength+s.bytes.byteLength+s.pixels.byteLength+s.indexes.byteLength;
    assert(total<=8*1024**2);
    const seen=new Set(a.indexes);
    for(let j=0;j<s.indexes.length;j++){
      const i=s.indexes[j],k=i*stride;
      assert(!seen.has(i));seen.add(i);
      assert.equal(raw.compare(s.bytes,j*stride,(j+1)*stride,k,k+stride),0);
      const v=projectAt(raw.readFloatLE(k),raw.readFloatLE(k+4),0,{});
      assert.equal(s.pixels[j],Math.floor(v.sy)*s.w+Math.floor(v.sx));
    }
    return [s.indexes.length,sha(s.indexes),sha(s.pixels),sha(s.bytes)];
  }
  await open();
  const off=await request(camera);
  assert(!read&&!queue.length);
  await send({samplesOnly:enabled,id,indexes:off.a.indexes});
  const late=check(off.a);
  const on=await request(enabled);
  assert.deepEqual(on.summary,off.summary);assert.deepEqual(check(on.a),late);
  // Force a failed disk refinement in a different view. A subsequent
  // full view must not use unverified cached rows until file reopen.
  fail=true;
  const fault=await request({...enabled,view:{...enabled.view,zoom:3.4,panY:0}});
  assert(read>0&&fault.a.warning&&!fault.a.canSampleCache&&!queue.length);
  const blocked=await request(enabled);
  assert(!read&&!blocked.a.canSampleCache&&!queue.length);
  assert.deepEqual(blocked.summary,off.summary);
  await open();
  const fresh=await request(enabled);
  assert.deepEqual(fresh.summary,off.summary);assert.deepEqual(check(fresh.a),late);
  console.log({stride,main:fresh.a.indexes.length,extra:late[0],read});
}
(async()=>{await run(false);await run(true);})().catch(e=>{console.error(e);process.exitCode=1});
