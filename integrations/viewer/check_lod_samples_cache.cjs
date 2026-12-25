'use strict';
// Node 20+. Explicit local fixture only. Compare a warm worker against the
// very same worker after discard (tree retained, both disk caches empty).
const fs=require('node:fs'), assert=require('node:assert/strict');
const hash=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
if(!process.env.MOONPCD_AUTZEN){console.log('Skipped: set MOONPCD_AUTZEN');process.exit(0)}
const raw=fs.readFileSync(process.env.MOONPCD_AUTZEN);
assert.equal(hash(raw),'d311a57d5cddb87b7dd2fef433dfab1b687fb1c7ea5b82082628495deab00e5e');
const offset=raw.indexOf('DATA binary\n')+12, stride=15, max=15*1024**2;
const normal={magnitude:2321.419921875,center:[.0028258556311928085,-.00007104143056302359,-.005903715093469701],span:1.999857917138874};
function pose(panX=0,width=2560,height=1224,sampleRatio=1,zoom=4){
  return {width,height,normal,size:2.4,pixel:2.4,mode:'depth',enhance:true,refine:true,sampleRatio,
    view:{yaw:.48,pitch:.73,zoom,panX,panY:0}};
}
const sequence=[pose(),pose(.01),pose(),pose(0,3840,1944,1,8),pose(.01,3840,1944,1,8),
  pose(0,4320,1294,4096/4320),pose(.01,4320,1294,4096/4320)];
let read=0,probes=0,fault=false;
let onRead;
class Source extends File {
  slice(...args){
    const blob=super.slice(...args);
    read+=blob.size;
    if(onRead){
      const pause=onRead;
      onRead=undefined;
      return {arrayBuffer:async()=>{await pause();return blob.arrayBuffer()}};
    }
    if(blob.size===stride){
      probes++;
      if(fault)return new Blob([new Uint8Array(stride)]);
    }
    return blob;
  }
}
const source=new Source([raw],'Autzen.pcd');
function validate(layer,used=new Set()){
  const {bytes,indexes}=layer;
  assert.equal(bytes.length,stride*indexes.length);
  for(let i=0;i<indexes.length;i++){
    const id=indexes[i], j=offset+stride*id;
    assert(!used.has(id));used.add(id);
    assert.equal(raw.compare(bytes,i*stride,(i+1)*stride,j,j+stride),0);
  }
  return used;
}
async function worker(file){
  const html=fs.readFileSync(file,'utf8');
  const section=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)+a.length));
  const decoder=Function('const exports={};'+html.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1]+';return exports;')();
  const getters=Function('return '+html.match(/const getters = (\{[^}]*\})/)[1])();
  let messages=[],previous,id=0;
  const self={postMessage(m,t){
    if(m.kind==='error')throw Error(m.error);
    if(['ready','view','samples','cancelled'].includes(m.kind))messages.push(structuredClone(m,{transfer:t||[]}));
  }};
  Function('self','navigator','decoder','getters',
    section('function cameraProjection(','function inEditBox(')+section('function lodSupportGrid(','</script>')+
    section('function lodScore(','function lodWheelDelay(')+'\nrunLodWorker(decoder,getters);')(self,{hardwareConcurrency:1},decoder,getters);
  const send=data=>self.onmessage({data});
  read=0;
  await send({file:source});
  assert(messages.at(-1).diskRefine);
  const init=read;
  async function request(camera,reset=false,fail=false){
    if(reset)await send({discard:true});
    messages=[];read=probes=0;fault=fail;
    await send({camera,id:++id,previous});
    fault=false;previous=id;
    const [a,b]=messages;
    assert.equal(a.extraReadBytes,read);assert(read>0&&read<=max);
    if(fail){
      assert(probes&&a.warning.includes('原文件记录已变化')&&!a.added&&messages.length===1);
      return {warning:a.warning,read,probes,rows:a.indexes.length};
    }
    assert.equal(a.warning,'');assert.equal(a.indexes.length,65000);
    const sig={ids:hash(a.indexes),data:hash(a.bytes),flags:hash(a.surface.flags),factors:hash(a.surface.factors),added:a.added};
    const used=validate(a);
    const res={read,probes,ms:a.ms,sig};
    if(camera.sampleRatio){
      assert.equal(messages.length,2);assert.equal(b.id,id);
      const s=b.samples;
      assert(s&&!s.resident&&s.indexes.length>0);
      const physical = s.pages ? new Uint32Array(s.pixels.length) : s.pixels;
      if (s.pages) {
        for (let p=0; p+1<s.pages.length; p++)
          for (let j=s.pages[p]; j<s.pages[p+1]; j++) physical[j]=p*256+s.pixels[j];
      }
      assert.equal(new Set(physical).size,s.indexes.length);
      validate(s,used);
      Object.assign(sig,{extraIds:hash(s.indexes),extraData:hash(s.bytes),pixels:hash(physical),count:s.indexes.length});
      res.extraMs=s.ms;
    }else assert.equal(messages.length,1);
    return res;
  }
  async function off(){
    const rows=[];
    for(const p of sequence.slice(0,3)){
      const {sampleRatio,...camera}=p;
      const {ms,...out}=await request(camera,!rows.length);
      rows.push(out);
    }
    assert(rows[2].read<=64*stride);
    return {viewer:hash(Buffer.from(html)),init,rows};
  }
  // Interrupt a real read before its first batch resolves. A late reply
  // must never become the cache owner, even after successive wheel events.
  async function interrupt(displayed){
    messages=[];read=0;
    const ticket=++id;
    let release,enter;
    const gate=new Promise(resolve=>release=resolve);
    const started=new Promise(resolve=>enter=resolve);
    onRead=()=>{enter();return gate};
    const active=send({camera:pose(0,2560,1224,1,5),id:ticket,previous});
    try{
      await Promise.race([started,active.then(()=>{throw Error('Expected a disk read')})]);
      await send({cancel:ticket,displayed:displayed?previous:previous-1});
    }finally{release();onRead=undefined}
    await active;
    assert.deepEqual(messages.map(m=>[m.kind,m.id]),[['cancelled',ticket]]);
  }
  return {off,request,interrupt};
}
(async()=>{
  const candidate=await worker(process.argv[2]||process.env.LOD_VIEWER||'MoonPCD.html');
  const disabled=await candidate.off(),warm=[],cold=[];
  for(const p of sequence)warm.push(await candidate.request(p,!warm.length));
  for(const p of sequence)cold.push(await candidate.request(p,true));
  for(let i=0;i<warm.length;i++){
    assert.deepEqual(warm[i].sig,cold[i].sig);
    assert.equal(cold[i].read,max);
    if([1,2,4,6].includes(i))assert(warm[i].probes>0&&warm[i].read<max);
    if(i<3)for(const k of Object.keys(disabled.rows[i].sig))assert.equal(warm[i].sig[k],disabled.rows[i].sig[k]);
  }
  const failure=await candidate.request(sequence[5],false,true);
  const recovered=await candidate.request(sequence[5]);
  assert.equal(recovered.read,max);assert.deepEqual(recovered.sig,cold[5].sig);
  await candidate.request(sequence[0],true);
  await candidate.interrupt(true);
  await candidate.interrupt(true);
  const resumed=await candidate.request(sequence[1]);
  assert.deepEqual(resumed.sig,warm[1].sig);
  assert.equal(resumed.read,warm[1].read);
  assert.equal(resumed.probes,warm[1].probes);
  await candidate.interrupt(false);
  const rejected=await candidate.request(sequence[0]);
  assert.equal(rejected.read,max);
  assert.deepEqual(rejected.sig,cold[0].sig);
  const baseline=process.argv[3]&&await (await worker(process.argv[3])).off();
  if(baseline){assert.equal(baseline.init,disabled.init);assert.deepEqual(baseline.rows,disabled.rows)}
  console.log(JSON.stringify({disabled,baseline,sequence,warm,cold,failure,recovered,resumed,rejected},null,2));
})().catch(e=>{console.error(e);process.exitCode=1});
