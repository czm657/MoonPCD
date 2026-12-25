'use strict';
// Node 20+. No browser, file fixture or external packages.
// Pass web/lod.js explicitly or put this next to the viewer's web directory.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const local=path.join(__dirname,'safe/web/lod.js');
const src=fs.readFileSync(process.argv[2]||(fs.existsSync(local)?local:path.join(__dirname,'web/lod.js')),'utf8');
const part=(a,b)=>{const i=src.indexOf(a),j=src.indexOf(b,i+1);assert(i>=0&&j>i);return src.slice(i,j)};
const lib=Function(part('function lodSampleOffsets(','function lodRefineScreen(')+
  part('async function lodRealSamples(','function runLodWorker(')+
  'return {lodWindowLayout,lodWindowHints,lodRecordReader,lodRealSamples,lodSampleOffsets}')();
const boot=Function('reader','layout','hints','index','dispersed','limit','lodSampleOffsets',
  part('function boxes(bytes','function retainWindows(')+'return {probeBounds,sampleWindows}');
const stride=15,info={points:4194304,stride,fields:['x','y','z','r','g','b'].map((name,i)=>
  ({name,count:1,type:i<3?'F32':'U8',offset:i<3?4*i:9+i}))};
const reader=lib.lodRecordReader(info,{}),layout=lib.lodWindowLayout(info),hints=lib.lodWindowHints(info,layout,reader);
const limit=65000,dispersed={count:600000};
const tools=boot(reader,layout,hints,{info},dispersed,limit,lib.lodSampleOffsets);
const bound=tools.probeBounds(info),{rows}=layout,keys=Array.from(hints.probes.keys());
assert.equal(keys.length,4);
const pixel={},screen={pixel,place:(sx,sy,depth)=>Object.assign(pixel,{sx,sy,depth}),
  scoreBounds:x=>x>2568?-1:0,visible:p=>p.sx>=0&&p.sy>=0&&p.sx<2560&&p.sy<1440&&Math.abs(p.depth)<=2};
const list=Array.from({length:60},(_,i)=>({first:i*rows,count:rows})).concat(keys.map(first=>({first,count:rows})));
const pick=()=>tools.sampleWindows(list,screen);
function bytes(n,x=3000) {
  const a=Buffer.alloc(n*stride);
  for(let i=0;i<n;i++)a.writeFloatLE(x+i%13,i*stride);
  return a;
}
const off=bytes(rows);
const last=keys.at(-1);
for(const first of keys.slice(0,-1))bound(first,off);
bound(last,off.subarray(0,off.length-stride));
assert.equal(pick(),list,'a partial block must not qualify');
bound(last,off);
const footprint=hints.coords.byteLength+hints.witnesses.byteLength+hints.boxes.byteLength+
  [...hints.probes.values()].reduce((s,b)=>s+b.byteLength,0);
assert(footprint<=3*1024**2);
const n=hints.witnesses.length/3;
for(let i=0;i<n;i++){
  const f=((Math.imul(i+1,2654435761)>>>0)+.5)/4294967296;
  const b=Math.floor((i+f)*info.points/n/rows);
  if(![94,121,156,178].includes(b))hints.witnesses[i*3]=3000;
}
const chosen=pick();
assert.equal(chosen.length,64);
assert.equal(chosen.filter(p=>p.aux).length,3);
assert.deepEqual(chosen.slice(0,61),list.slice(0,61));
assert.equal(new Set(chosen.map(p=>p.first)).size,64);
assert(list.every(p=>!p.aux));
assert.deepEqual(pick(),chosen);
screen.anchor={};assert.equal(pick(),list);screen.anchor=null;
const edge=Buffer.from(off);
for(const x of [1000,2567]){
  edge.writeFloatLE(x,(rows-1)*stride);
  bound(last,edge);assert.equal(pick(),list,'single real point or near-edge bound must protect window');
}
bound(last,off);
list[62].first=last-rows;assert.equal(pick(),list,'do not split a contiguous run');
list[62].first=keys[2];
hints.witnesses.fill(0);assert.equal(pick(),list,'full view keeps original plan');
const cap=Math.floor((8*1024**2-limit*19)/23);
async function layer(room){
  const camera={width:2560,height:1440,sampleRatio:1,view:{zoom:8},refine:true,enhance:true};
  const ids=Int32Array.from({length:limit},(_,i)=>i);
  const cache={ids:new Int32Array(),bytes:Buffer.alloc(0),count:0};
  const records=[{first:100000,count:2,bytes:bytes(2,20)},
    {first:64999,count:3,bytes:bytes(3,40),aux:true}];
  const batch={offered:cap-room+1,cells:new Uint32Array(500000),candidates:new Int32Array(500000)};
  const s=await lib.lodRealSamples(camera,info,records,cache,reader,screen,batch,ids,()=>false,1);
  return Array.from(s.indexes).sort((a,b)=>a-b);
}
(async()=>{
  assert.deepEqual(await layer(2),[100000,100001]); // reject entire overshoot
  assert.deepEqual(await layer(3),[65000,65001,100000,100001]); // restored cursor order, exclude 64999
  console.log('Passed. Bounded probes, edge and singleton, order, cap, stale plan isolation, main ID exclusion.');
})().catch(e=>{console.error(e);process.exitCode=1});
