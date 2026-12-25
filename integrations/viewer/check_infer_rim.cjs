'use strict';

// This tilted plane crosses the right viewport edge. Off-screen observations
// may close the rim, but never contribute colour or appear in the output.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const source = fs.readFileSync(path.join(__dirname, 'web', 'infer.js'), 'utf8');
const app = Function('"use strict";\n' + source + '\nreturn {inferLodSurfaces,extendLodBoundary};')();
const original = app.inferLodSurfaces;
function frame(opt={}) {
  const xyz=[],extra=[],rgb=[],w=800,h=520,z=8,scale=288*z;
  let seed=31;
  const rnd=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**31-1);
  const plane=(x,y)=>80+.18*x+.28*y;
  for(let i=-620;i<202;i+=2)for(let j=-160;j<160;j+=2){
    const x=i+.8*rnd(),y=j+.8*rnd(),noise=.23*rnd();
    if(Math.abs(i)<140&&Math.abs(j)<40)continue;
    if(opt.slot&&Math.abs(j)<opt.slot/2&&i>0)continue;
    if(opt.drop&&i>opt.drop)continue;
    const foreground=j<=-40||(opt.double&&j>=40);
    const depth=plane(x,y)+(foreground?78:0)+noise+
      (opt.cliff&&i>100?50:0)+(opt.split&&i>0?50:0)+(opt.fault&&i>=140?60:0);
    const p=[690+x,262+y,depth/(scale+.22*depth)];
    if(p[0]>=w)extra.push(...p);
    else {xyz.push(...p);rgb.push(...(foreground?[.7,.3,.1]:[.2,.7,.8]))}
  }
  if(opt.spike){xyz.push(680,258,.4);rgb.push(.7,.3,.1)}
  if(opt.front){extra.push(807,263,.4)}
  const a=Float64Array.from(xyz),b=Float32Array.from(rgb),rim={};
  const args=[a,b,w,h,z,true,true,true,400,249.6];
  const old=original(...args),base=app.inferLodSurfaces(...args,{rim});
  assert.deepEqual(old,base);
  for(const invalid of [null, new Float64Array(0), Float64Array.of(77,240,0), new Float64Array(3*16385)]) assert.equal(app.extendLodBoundary(base,rim,invalid,a,b,w,h,z,400,249.6),base);
  const next=app.extendLodBoundary(base,rim,Float64Array.from(extra),a,b,w,h,z,400,249.6);
  assert.deepEqual(next.vertices.slice(0,base.vertices.length),base.vertices);
  assert.deepEqual(next.indices.slice(0,base.indices.length),base.indices);
  let maxError=0;
  for(let i=base.vertices.length;i<next.vertices.length;i+=6){
    const x=next.vertices[i],y=next.vertices[i+1],d=next.vertices[i+2];
    assert.ok(0<=x&&x<=w&&0<=y&&y<=h);
    for(const [k,expected] of [.2,.7,.8].entries()) assert.ok(Math.abs(next.vertices[i+3+k]-expected)<1e-5);
    maxError=Math.max(maxError,Math.abs(d*scale/(1-.22*d)-plane(x-690,y-262)));
  }
  return {box:rim.box,support:extra.length/3,added:(next.indices.length-base.indices.length)/3,maxError};
}
const cases={bounded:{},blank:{drop:108},open:{drop:139},narrow:{slot:4},slit:{slot:8},exit:{slot:16},
  cliff:{cliff:true},split:{split:true},fault:{fault:true},double:{double:true},spike:{spike:true},outsideSpike:{front:true}};
const reports={};
for(const [name,opt] of Object.entries(cases)){
  reports[name]=frame(opt);

}

assert.ok(reports.bounded.added>0&&reports.bounded.maxError<1);
for(const [name,result] of Object.entries(reports))if(name!=='bounded')assert.equal(result.added,0,name);

console.log('Off-screen support, crop, channel, colour and depth guards passed.');
