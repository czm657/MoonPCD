'use strict';
// Node only. Compare against a direct projection of every input row. No culling,
// screenshots, private data or decoder symbols are needed.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const load = (arg, name) => fs.readFileSync(process.argv[arg] || path.join(__dirname,'web',name),'utf8');
const api = Function(load(3,'full-edit.js')+'\n'+load(2,'lod.js')+
  '\nreturn {cameraProjection,lodRecordReader,lodDispersedRows,lodWindowHints,lodRimSupport};')();
const getters = {F32:'getFloat32', F64:'getFloat64', I16:'getInt16'};
const scratch = new Float64Array(3*4096);
const bytes = a => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
const same = (a,b) => {
  assert.equal(a.constructor,Float64Array);
  assert.equal(bytes(a).compare(bytes(Float64Array.from(b))),0);
};
let checks=0, found=0, trees=0;
for (const types of [['F32','F32','F32'],['F64','F64','F64'],['F32','F64','F32'],['F64','I16','F32']]) {
  let stride=1;
  const fields = types.map((type,i) => {
    const offset=stride; stride+=Number(type.slice(1))/8;
    return {name:'zxy'[i],offset,type};
  });
  const points=9217, info={points,fields,stride,recordLimitBytes:stride*points};
  const reader=api.lodRecordReader(info,getters),rows=api.lodDispersedRows(info);
  const hint=api.lodWindowHints(info,{rows:512,total:Math.ceil(points/512)},reader);
  const data=Buffer.alloc(stride*points+39).subarray(17,-22);
  const view=new DataView(data.buffer,data.byteOffset,data.byteLength);
  for (let i=0;i<points;i++) {
    const j=i>>8;
    const raw={x:33*((j%7)-3)+i%13-5,y:35*((j%5)-2)+(i%41)/8,z:53*((j%6)-3)+(i%17)/4};
    if (j===1 || i%877===40) raw.z=NaN;
    if (j===2) { raw.y=i%2?-0:0; raw.z=0; }
    if (i===points-1) raw.z=types[0]==='F32'?3.4028234663852886e38:Number.MAX_VALUE;
    for (const f of fields) view[getters[f.type].replace('get','set')](i*stride+f.offset,raw[f.name],true);
  }
  for (let first=0;first<points;first+=613) {
    const part=data.subarray(first*stride,(first+613)*stride);
    rows.record(first,part); hint.record(first,part);
  }
  rows.finish(reader);
  assert.deepEqual(bytes(rows.bytes),data);
  rows.bytes=data;
  const xyz=[];
  const scan=reader(data,(x,y,z)=>xyz.push([x,y,z]));
  for(let i=0;i<points;i++) scan(i*stride);
  const normal={magnitude:113,center:[.018,-.011,.025],span:1.83};
  const width=801,height=519;
  const crops=[[436,316,930,648],[-128,-128,514,514],[182,-113,754,150],[-81,230,175,595],
    [710,21,922,416],[55,20,600,310],[100,380,560,645]];
  for(const yaw of [0,.48,-.77,Math.PI/2,2.7,-2.6])for(const pitch of [.73,-.41,2.2]){
    const view={yaw,pitch,zoom:1.75,panX:.02,panY:-.015};
    const cam={width,height,normal,view,refine:true};
    const project=api.cameraProjection(width,height,view);
    const {magnitude,center,span}=normal;
    const projected=xyz.map(([x,y,z])=>project((x/magnitude-center[0])/span*2,
      (y/magnitude-center[1])/span*2,(z/magnitude-center[2])/span*2,{}));
    for (const crop of crops){
      const [x0,y0,x1,y1]=crop,samples=[],detail=[];
      for(let i=0;i<points;i++){
        const {sx,sy,depth}=projected[i];
        if(sx>=x0&&sx<x1&&sy>=y0&&sy<y1&&Math.abs(depth)<=2&&
           (sx<0||sx>=width||sy<0||sy>=height)){
          samples.push(sx,sy,depth);
          if(i<2048)detail.push(sx,sy,depth);
        }
      }
      const index={view(cap){
        assert.equal(cap,2048);
        return {info:{indexes:new Uint32Array(cap)},bytes:data.subarray(0,cap*stride)};
      }};
      const val=api.lodRimSupport(cam,crop,rows,reader,stride,scratch,index,hint);
      checks++;
      if (!samples.length) {assert.equal(val,null);continue;}
      ++found;
      if (!detail.length) {same(val,samples);continue;}
      ++trees;
      same(val.samples,samples);
      const cap=3*Math.min(2048,16383-samples.length/3-4096);
      same(val.tree,detail.concat(samples).slice(0,cap));
    }
  }
}
assert(found>0&&trees>0);
console.log('Exact rim projection, cache, tree and hints', {checks,found,trees});
