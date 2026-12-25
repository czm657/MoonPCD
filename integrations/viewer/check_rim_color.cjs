'use strict';
// Run from integrations/viewer or pass an explicit infer.js path.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const source=fs.readFileSync(process.argv[2]||path.join(__dirname,'web','infer.js'),'utf8');
const start=source.indexOf('  function shadeRim(');
assert(start>=0);
const fn=Function('xyz','rgb','z','rim','edgeColor','tone','scale',
  source.slice(start,source.indexOf('\n  }',start)+4)+';return shadeRim;');
const plane={a:.25,b:-.5,c:36,tol:2},spacing=3,scale=2000;
const point=(x,y)=>plane.c+plane.a*(x-60)+plane.b*(y-40);
const extra=(x=60,y=40,d=0,c=0xa0a0a0)=>{
  const z=point(x,y)+d;
  return [x+10,y-2,z/(scale+.22*z),c];
};
const defaults=[[56,40,0],[64,40,0],[60,44,0]];
function draw({points=defaults,level=160,original=120,data=extra(),tone=true,edge=true,
               first=points.length,crop=true,selected=[60,40]}={}){
  const xyz=[],rgb=[],z=[];
  for(const [x,y,d] of points){
    xyz.push(x,y,0);z.push(point(x,y)+d);
    rgb.push(level/255,level/255,level/255);
  }
  const rim={x:10,y:-2,first,crop,tones:Float32Array.from(data)};
  const v=[0,2,4,.1,.2,.3,...selected,.6,original/255,original/255,original/255];
  const before=[...v],q=structuredClone({xyz,rgb,z,rim});
  fn(xyz,rgb,z,rim,edge,tone,scale)(v,6,points.map((_,i)=>i),plane,60,40,spacing);
  assert.deepEqual(q,{xyz,rgb,z,rim});
  assert.deepEqual(before.slice(0,9),v.slice(0,9));
  assert.equal(v[9],v[10]);assert.equal(v[9],v[11]);
  return +(v[9]*255-original).toFixed(6);
}
assert.equal(draw(),8);
assert.equal(draw({original:210}),-8);
assert.equal(draw({data:[...extra(),...extra(60,40,4,0xffffff)]}),8);
for(const sample of [
  {data:extra(60,40,1.35)},{data:extra(60,40,-1.35)},{data:extra(60,40,0,0x00ff00)},
  {data:extra(60,40,NaN)},{data:extra(60,40,0,0x1000000)},{data:extra(60,40,0,1.5)},
  {points:[[56,40,0],[56,40,0]]},{points:[[56,40,0],[64,40,2]]},
  {points:[[60,40,0],[64,40,0]]},{first:1},{data:[]},{data:[...extra(),0]},
  {data:new Array(65540).fill(0)},{tone:false},{edge:false},{crop:false},
  {selected:[75,40]},{original:158},{points:new Array(2049).fill([64,40,0])}
])assert.equal(draw(sample),0,JSON.stringify(sample).slice(0,60));
console.log('Rim colour: two directions, mixed depths and 19 unchanged controls passed.');
