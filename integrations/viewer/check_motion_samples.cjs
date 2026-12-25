'use strict';
// Node 20+. No browser, npm packages or network.
// node check_motion_samples.cjs MoonPCD.html Autzen.pcd [--base old.html] [--out result.json]
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const sha=a=>require('node:crypto').createHash('sha256').update(a).digest('hex');
const argv=process.argv.slice(2);
const flag=key=>argv.includes(key)?argv[argv.indexOf(key)+1]:undefined;
const file=argv[0]||process.env.LOD_VIEWER||path.join(__dirname,'MoonPCD.html');
const pcd=argv[1]||process.env.MOONPCD_AUTZEN;
if(!pcd)throw Error('Pass the built viewer and the path to the public Autzen.pcd file');
const raw=fs.readFileSync(pcd),sourceSHA=sha(raw);
assert.equal(sourceSHA,'d311a57d5cddb87b7dd2fef433dfab1b687fb1c7ea5b82082628495deab00e5e','Unexpected Autzen.pcd');
const offset=raw.indexOf('DATA binary\n')+12,stride=15;
const normal={magnitude:2321.419921875,center:[.0028258556311928085,-.00007104143056302359,-.005903715093469701],span:1.999857917138874};
const report={sourceSHA,checks:[]};
let ranges=[];
class LocalFile extends File {
  slice(a,b){const part=super.slice(a,b);ranges.push([a,part.size]);return part;}
}
const source=new LocalFile([raw],'Autzen.pcd');
function verify(layer,seen){
  const {indexes,bytes}=layer;
  assert.equal(indexes.length*stride,bytes.length);
  for(let i=0;i<indexes.length;i++){
    const id=indexes[i],at=offset+stride*id;
    assert(!seen.has(id));seen.add(id);
    assert.equal(raw.compare(bytes,stride*i,stride*(i+1),at,at+stride),0);
  }
}
async function create(page){
  const html=fs.readFileSync(page,'utf8');
  function part(a,b){
    const i=html.indexOf(a),j=html.indexOf(b,i+a.length);
    assert(i>=0&&j>i,'Missing '+a);return html.slice(i,j);
  }
  const decoder=Function('const exports={};'+html.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1]+';return exports;')();
  const getters=Function('return '+html.match(/const getters = (\{[^}]*\})/)[1])();
  let messages=[],id=0;
  const self={postMessage(m,t){
    if(m.kind==='error')throw Error(m.error);
    if(['ready','view','samples'].includes(m.kind))messages.push(structuredClone(m,{transfer:t||[]}));
  }};
  Function('self','navigator','decoder','getters',
    part('function cameraProjection(','function inEditBox(')+part('function lodSupportGrid(','</script>')+
    part('function lodScore(','function lodWheelDelay(')+'\nrunLodWorker(decoder,getters);')(self,{hardwareConcurrency:1},decoder,getters);
  const send=data=>self.onmessage({data});
  ranges=[];await send({file:source});
  assert(messages.at(-1).diskRefine);
  const scan=ranges.reduce((sum,x)=>sum+x[1],0);
  async function get(camera,cold){
    if(cold)await send({discard:true});
    ranges=[];messages=[];
    await send({camera,previous:id||undefined,id:++id});
    const [a,b]=messages;
    assert.equal(a?.kind,'view');assert.equal(b?.kind,'samples');
    assert.equal(a.id,id);assert.equal(b.id,id);assert.equal(a.warning,'');
    const s=b.samples;
    assert(s&&!s.resident&&!b.sampleError);
    const read=ranges.reduce((sum,x)=>sum+x[1],0);
    assert.equal(a.extraReadBytes,read);assert(read>0&&read<=15728640);
    assert.equal(a.indexes.length,65000);
    const physical = s.pages ? new Uint32Array(s.pixels.length) : s.pixels;
    if (s.pages) {
      for (let p=0; p+1<s.pages.length; p++)
        for (let j=s.pages[p]; j<s.pages[p+1]; j++) physical[j]=p*256+s.pixels[j];
    }
    assert.equal(s.indexes.length,Math.min(s.pages?Math.floor((8388608-65000*19-s.pages.byteLength)/20):311026,s.unique));
    assert.equal(s.indexes.length,new Set(physical).size);
    const seen=new Set();verify(a,seen);verify(s,seen);
    const main={ids:sha(a.indexes),bytes:sha(a.bytes),flags:sha(a.surface.flags),factors:sha(a.surface.factors)};
    const extra={ids:sha(s.indexes),bytes:sha(s.bytes),pixels:sha(physical)};
    return {samples:{...s,pixels:physical},seen,primary:a.indexes,record:{main,extra,read,ranges:sha(JSON.stringify(ranges)),unique:s.unique,
      count:s.indexes.length,ms:s.ms,probes:ranges.filter(x=>x[1]===stride).length}};
  }
  return {get,scan,page:sha(html)};
}
function movement(from,to,dx){
  const dest=new Map();
  const a=from.samples,b=to.samples;
  for(let i=0;i<b.indexes.length;i++)dest.set(b.indexes[i],b.pixels[i]);
  let same=0,either=0,changedLayer=0;
  for(let i=0;i<a.indexes.length;i++){
    const id=a.indexes[i];
    if(!dest.has(id)){if(to.seen.has(id))changedLayer++;continue;}
    if(dx!==undefined)assert.equal(dest.get(id),a.pixels[i]+dx,'Incorrect physical shift');
    same++;
  }
  for(const id of from.seen)if(to.seen.has(id))either++;
  return {same,total:a.indexes.length,percent:+(100*same/a.indexes.length).toFixed(3),changedLayer,either,both:from.seen.size};
}
async function check(page,baseline){
  const {get,scan,page:hash}=await create(page);
  const run={page:hash,scan,views:[],motion:[]};
  if(baseline)assert.equal(scan,baseline.scan);
  for(const [width,height] of [[2560,1264],[3840,1984]]){
    const units=1/(4*Math.min(width*.36,height*.60));
    const reference=new Map();
    let prev;
    for(const [name,x,zoom,cold] of [
      ['center',0,4,true],['right',1,4],['reverse',0,4],['left',-1,4],['return',0,4],
      ['zoom1',0,5],['zoom2',0,6.25],['back1',0,5],['back2',0,4],['rightCold',1,4,true]
    ]){
      const camera={width,height,normal,size:2.4,pixel:2.4,mode:'depth',enhance:true,refine:true,sampleRatio:1,
        view:{yaw:.48,pitch:.73,zoom,panX:x*units,panY:0}};
      const cur=await get(camera,cold),r=cur.record;
      if(cold)assert.equal(r.read,15728640);
      if(['right','reverse','left','return'].includes(name))assert(r.probes>0&&r.read<15728640);
      const pose=[x,zoom].join('/'),sig={main:r.main,extra:r.extra,unique:r.unique,count:r.count};
      if(reference.has(pose))assert.deepEqual(sig,reference.get(pose),'Return changed '+name);
      else reference.set(pose,sig);
      if(baseline){
        const b=baseline.views[run.views.length];
        for(const k of ['main','read','ranges','unique'])assert.deepEqual(r[k],b[k],name+' '+k);
        assert(r.count>=b.count);
        if(b.count===r.unique)assert.deepEqual(r.extra,b.extra);
      }
      run.views.push({width,height,name,x,zoom,...r});
      if(prev&&name!=='rightCold'){
        const dx=zoom===4&&prev.zoom===4?x-prev.x:undefined;
        const m={width,name,dx,...movement(prev,cur,dx)};
        if(dx!==undefined){
          if(run.page===report.target){
            assert(m.percent>=85,'Autzen supplemental retention below 85% at '+name);
            assert(m.either>=.85*m.both,'Combined retention below 85%');
          }
          if(baseline){
            const old=baseline.motion[run.motion.length];
            assert(m.same>old.same&&m.either>old.either);
          }
          console.log(hash.slice(0,8),width,name,m.same+'/'+m.total,m.percent+'%',m.either+'/'+m.both);
        }
        run.motion.push(m);
      }
      prev={...cur,x,zoom};
    }
  }
  report.checks.push(run);return run;
}
(async()=>{
  report.target=sha(fs.readFileSync(file));
  const old=flag('--base')&&await check(flag('--base'));
  await check(file,old);report.complete=true;
  if(flag('--out'))fs.writeFileSync(flag('--out'),JSON.stringify(report,null,2)+'\n');
  console.log('Passed. Both sizes, one-pixel shifts, zoom, warm/cold returns, primary and supplemental records.');
})().catch(e=>{console.error(e);process.exitCode=1});
