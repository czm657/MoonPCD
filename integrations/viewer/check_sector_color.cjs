'use strict';
// Run with node check_sector_color.cjs [path/to/web/infer.js].
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const code=fs.readFileSync(process.argv[2]||path.join(__dirname,'web','infer.js'),'utf8');
const start=code.indexOf('  // Both sides are estimates.'),end=code.indexOf('  let dst = out.indices.length;',start);
assert(start>0&&end>start);
const join=Function('f','"use strict";const {n0,rim,slots,marks,corners,queue,vertices,scale,tol,out,map,base,x0,y0,cols}=f;\n'+code.slice(start,end));
function fixture(step,opts={}){
  const x0=-18,y0=-12,cols=32,n=cols*cols,s=8*cols+12;
  const marks=new Uint8Array(n).fill(1),queue=new Int32Array(n).fill(101),map=new Int32Array(n).fill(-1);
  const A=[0,1,cols+1,cols],I=[0,1,2,0,2,3],v=[],positions=[];
  const append=(k,c)=>{
    positions.push(k);
    v.push(k%cols*2+x0,Math.floor(k/cols)*2+y0,.12,c/255,.5,(200-c)/255);
  };
  // The prefix simulates a prior accepted patch and is never eligible.
  for(const k of A)append(k+s,50);
  for(const k of A)append(k+s,100);
  const base={indices:Uint32Array.from(I),vertices:Float32Array.from(v.slice(0,24))};
  const out={indices:Uint32Array.from([...I,...I.map(j=>j+4)]),vertices:Float32Array.from(v)};
  const slots=Array.from({length:opts.two?2:1},(_,j)=>s+step+j);
  const corners=[];
  for(const cell of slots)for(const d of A){
    const k=cell+d;
    if(map[k]>=0)continue;
    map[k]=v.length/6;corners.push(k);append(k,106);
  }
  const edges=corners.filter(k=>positions.slice(4,8).includes(k));
  const p=6*map[edges[0]];
  if(opts.far)v[p+2]+=.01;
  if(opts.bright)v[p+3]+=12/255;
  if(opts.offset)v[p]+=.5;
  const rim={tones:opts.rgb===false?undefined:new Float32Array(opts.bad?3:4)};
  const vertices=Float32Array.from(v),f={n0:1,rim,slots,marks,corners,queue,vertices,scale:1800,tol:4,out,map,base,x0,y0,cols};
  const prior=vertices.slice(),raw=structuredClone(out),b=structuredClone(base);
  join(f);
  assert.deepEqual(out,raw);assert.deepEqual(base,b);
  let changed=0;
  for(let j=0;j<v.length;j++){
    if(vertices[j]===prior[j])continue;
    assert(j>=24&&j%6>=3&&edges.includes(positions[Math.floor(j/6)]));
    const diff=(vertices[j]-prior[j])*255;
    assert(Math.abs(diff)<=2.001&&Math.sign(diff)===(j%6===3?1:-1)*(j<48?1:-1));
    changed++;
  }
  return {changed,f,prior};
}
for(const step of [1,-1,32,-32]){
  assert.equal(fixture(step).changed,8);
  for(const opts of [{rgb:false},{bad:true},{bright:true},{far:true},{offset:true}])assert.equal(fixture(step,opts).changed,0);
}
assert.equal(fixture(33).changed,0);
assert.equal(fixture(-33).changed,0);
assert.equal(fixture(-32,{two:true}).changed,8);
console.log('PASS sector RGB. Four directions, depth, contrast, phase, absent or malformed tones, diagonal and duplicate adjacency.');
