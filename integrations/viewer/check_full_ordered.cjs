'use strict';
// Node 20+, no npm dependencies. Both offline builds and the local Autzen
// fixture are inputs. Nothing is written unless a report path is provided.
// node check_full_ordered.cjs before.html after.html Autzen.pcd [report.json]
const fs=require('node:fs'),assert=require('node:assert/strict');
const sha=data=>require('node:crypto').createHash('sha256').update(data).digest('hex');
const [before,after,pcd,report]=process.argv.slice(2);
assert(before&&after&&pcd,'Expected two local viewers and Autzen.pcd');
const raw=fs.readFileSync(pcd),source=sha(raw),offset=raw.indexOf('DATA binary\n')+12;
assert.equal(source,'d311a57d5cddb87b7dd2fef433dfab1b687fb1c7ea5b82082628495deab00e5e');
const normal={magnitude:2321.419921875,center:[.0028258556311928085,-.00007104143056302359,-.005903715093469701],span:1.999857917138874};
let reads=[];
class Local extends File{
  slice(start,end){
    const b=super.slice(start,end);
    reads.push([start,b.size]);
    return b;
  }
}
const file=new Local([raw],'Autzen.pcd');
function rows(layer,used){
  const {indexes,bytes}=layer;
  assert.equal(bytes.length,indexes.length*15);
  for(let j=0;j<indexes.length;j++){
    const id=indexes[j],k=offset+id*15;
    assert(!used.has(id)&&id>=0&&k+15<=raw.length);
    used.add(id);
    assert.equal(raw.compare(bytes,j*15,j*15+15,k,k+15),0);
  }
}
async function measure(path,probe){
  const html=fs.readFileSync(path,'utf8');
  const part=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)+a.length));
  const d=Function('const exports={};'+html.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1]+';return exports;')();
  const getters=Function('return '+html.match(/const getters = (\{[^}]*\})/)[1])();
  let code=part('function cameraProjection(','function inEditBox(')+part('function lodSupportGrid(','</script>')+
    part('function lodScore(','function lodWheelDelay(');
  // Test-only instrumentation counts the actual ordered suffix, after it
  // has been produced. Do not alter the branch or either scratch array.
  if(probe){
    const marker='ordered.set(refs.subarray(batch.cached, batch.available));';
    assert.equal(code.split(marker).length,2,'Update observation point for this build');
    code=code.replace(marker,marker+'self.ordered=ordered.length;');
  }
  const events=[];
  const worker={postMessage(m,transfer){
    if(m.kind==='error')throw Error(m.error);
    if(['ready','view','samples'].includes(m.kind))events.push(structuredClone(m,{transfer:transfer||[]}));
  }};
  const project=Function('self','navigator','decoder','getters',code+'runLodWorker(decoder,getters);return cameraProjection;')(worker,{hardwareConcurrency:1},d,getters);
  const send=data=>worker.onmessage({data});
  let id=0;
  reads=[];await send({file});
  const ready=events.shift();assert(ready.canSample&&ready.diskRefine);
  const out={viewer:sha(html),scan:sha(JSON.stringify(reads)),steps:[],ordered:[]};
  for(const [zoom,late] of [[2,false],[4,false],[2,false],[2,true]]){
    const camera={width:2560,height:1224,normal,size:1.3,pixel:2,mode:'depth',enhance:true,refine:true,
      view:{yaw:.48,pitch:.73,zoom,panX:0,panY:0}};
    if(!late)camera.sampleRatio=1;
    worker.ordered=0;reads=[];
    await send({camera,id:id+1,previous:id++});
    const a=events.shift();
    assert.equal(a.kind,'view');assert.equal(a.id,id);assert(!a.warning);
    if(late){
      assert.equal(events.length,0);assert.equal(reads.length,0);
      await send({id,samplesOnly:{...camera,sampleRatio:1},indexes:a.indexes.slice()});
    }
    const reply=events.shift(),s=reply?.samples;
    assert(s&&reply.id===id&&!reply.sampleError&&!events.length);
    const bytes=reads.reduce((sum,v)=>sum+v[1],0);
    assert.equal(bytes,a.extraReadBytes);assert.equal(a.indexes.length,65000);
    if(zoom===2){
      assert(a.canSampleCache&&!a.added&&!reads.length&&s.resident&&!s.pages);
      assert.equal(worker.ordered,0);
    }else{
      assert(!a.canSampleCache&&a.added>0&&bytes>0&&bytes<=15*1024**2&&!s.resident&&s.pages);
      if(probe)assert(worker.ordered>0,'The ordinary middle view must exercise ordered window rows');
    }
    const payload=a.bytes.byteLength+a.indexes.byteLength+s.bytes.byteLength+s.indexes.byteLength+
      s.pixels.byteLength+(s.pages?.byteLength||0);
    assert(payload<=8388608);
    assert(s.indexes.length*(s.pages?6:8)<=311026*8);
    const used=new Set();rows(a,used);rows(s,used);
    const physical=new Uint32Array(s.indexes.length);
    const place=project(camera.width,camera.height,camera.view),pt={};
    let page=0;
    if(s.pages){
      assert.equal(s.pages[0],0);assert.equal(s.pages.at(-1),s.indexes.length);
      assert.equal(s.pages.length,Math.ceil(s.w*s.h/256)+1);
    }
    for(let i=0;i<s.indexes.length;i++){
      while(s.pages&&s.pages[page+1]<=i)page++;
      const k=offset+15*s.indexes[i];
      const axis=j=>(raw.readFloatLE(k+j*4)/normal.magnitude-normal.center[j])*2/normal.span;
      place(axis(0),axis(1),axis(2),pt);
      const value=page*256+s.pixels[i];
      assert.equal(value,Math.floor(pt.sy)*s.w+Math.floor(pt.sx));
      physical[i]=value;
    }
    assert.equal(new Set(physical).size,s.indexes.length);
    const step={zoom,primary:sha(a.indexes),bytes:sha(a.bytes),flags:sha(a.surface.flags),factors:sha(a.surface.factors),
      added:a.added,read:bytes,ranges:sha(JSON.stringify(reads)),n:s.indexes.length,unique:s.unique,payload,
      ids:sha(s.indexes),rows:sha(s.bytes),pixels:sha(physical),low:sha(s.pixels),pages:s.pages?sha(s.pages):null};
    if(zoom===2&&out.steps.length)assert.deepEqual(step,out.steps[0]);
    out.steps.push(step);out.ordered.push(worker.ordered);
    console.log(out.viewer.slice(0,8),late?'late':'view',zoom,bytes,s.indexes.length,worker.ordered,payload);
  }
  return out;
}
(async()=>{
  const old=await measure(before,false),candidate=await measure(after,true);
  assert.equal(old.scan,candidate.scan);
  assert.deepEqual(old.steps,candidate.steps);
  if(report)fs.writeFileSync(report,JSON.stringify({source,old,candidate,passed:true},null,2));
  console.log('Passed: full tree, ordered paged windows, full return and late opt-in.');
})().catch(e=>{console.error(e);process.exitCode=1});
