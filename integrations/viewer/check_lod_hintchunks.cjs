'use strict';
// Run against web/lod.js with no external dependencies. Negative zero and
// arbitrary NaN payloads are compared as bytes, including every partial chunk.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(process.argv[2] || path.join(__dirname, 'web/lod.js'), 'utf8');
const {lodRecordReader, lodWindowHints, lodWindowLayout} = Function(src +
  '\nreturn {lodRecordReader,lodWindowHints,lodWindowLayout}')();
const getters = {F32:'getFloat32', F64:'getFloat64', I16:'getInt16', U8:'getUint8'};
const phase = i => ((Math.imul(i + 1, 2654435761) >>> 0) + .5) / 4294967296;
const raw = x => Buffer.from(x.buffer, x.byteOffset, x.byteLength);
// V8 may quiet a signaling F32 NaN on promotion to Number, or fuse the
// load/store. Only its quiet bit may differ. Check the complete source bytes
// separately, and require exact bit patterns everywhere else.
function equalFields(expected, actual, message) {
  if (raw(expected).equals(raw(actual))) return;
  assert(expected instanceof Float32Array && actual instanceof Float32Array, message);
  const bits = a => new Uint32Array(a.buffer, a.byteOffset, a.length);
  const a = bits(expected), b = bits(actual);
  for (let i=0; i<a.length; i++) if (a[i]!==b[i]) {
    assert(Number.isNaN(expected[i]) && Number.isNaN(actual[i]), message);
    assert.equal(a[i]^b[i], 0x400000, message);
  }
}
let tests = 0, checks = 0;
function run(types, n, packed) {
  let stride = 1;
  const fields = types.map((type,i) => {
    const offset = stride; stride += Number(type.slice(1)) / 8;
    return {name:'yzx'[i],type,offset};
  });
  stride += 2;
  const info = {points:n, fields, stride};
  const layout = packed ? {rows:1,total:n} : lodWindowLayout(info);
  const hints = lodWindowHints(info, layout, lodRecordReader(info,getters));
  const {coords, witnesses, boxes, group, perWindow} = hints;
  assert.equal(group,128);
  const F = types.every(t=>t==='F32') ? Float32Array : Float64Array;
  assert.equal(witnesses.constructor,F);
  assert.equal(coords.constructor,F);
  const cap = 3 * 1024 ** 2;
  assert(coords.byteLength + witnesses.byteLength + (boxes?.byteLength || 0) <= cap);
  const count = Math.min(n, Math.floor((cap - coords.length * 8) / (F.BYTES_PER_ELEMENT * 3)));
  assert.equal(witnesses.length,3*count);
  const want = new F(3*count), votes = new F(coords.length);
  const data = Buffer.alloc(n * stride + 16,0xab).subarray(7,-9);
  const view = new DataView(data.buffer,data.byteOffset,data.byteLength);
  for (let i = 0; i < n; i++) {
    for (const {name,type,offset} of fields) {
      const p = i * stride + offset;
      let x = name==='x' ? (i%2 ? -0 : 0) : name==='y' ? i+2**-30 : -i-.5;
      if (i%37===3) x = type==='F64' ? Number.MIN_VALUE : 2**-149;
      if (i%109===7) x = type==='F64' ? Number.MAX_VALUE : 3.4028234663852886e38;
      if ((i<128 && name==='z') || (i>256 && i%211===0)) {
        if (type==='F32') {view.setUint32(p,0xff800071,true);continue;}
        if (type==='F64') {view.setBigUint64(p,0x7ff0000000001234n,true);continue;}
      }
      view[getters[type].replace('get','set')](p,x,true);
    }
  }
  const axes = ['x','y','z'].map(name=>fields.find(f=>f.name===name));
  const copy = (to,i,id) => axes.forEach(({offset,type},k)=>{
    to[3*i+k] = view[getters[type]](id*stride+offset,true);
  });
  const cuts = [1,2,127,128,129,255,257,511,n-2,n-1,n].filter(x=>x>0 && x<=n);
  let first = 0, a = 0, b = 0;
  for (const end of Array.from(new Set(cuts)).sort((x,y)=>x-y)) {
    const block = Buffer.alloc((end-first)*stride+30,0xcd).subarray(13,-17);
    data.copy(block,0,first*stride,end*stride);
    const original = Buffer.from(block);
    hints.record(first,block);
    assert.deepEqual(block,original);
    block.fill(0xee);
    while (a < count) {
      const id = Math.floor((a+phase(a))*n/count);
      if (id>=end) break;
      copy(want,a++,id);
    }
    while (b < votes.length/3) {
      const base = Math.floor(b/perWindow)*layout.rows;
      const id = base + Math.floor((b%perWindow+phase(b))*Math.min(n-base,layout.rows)/perWindow);
      if (id>=end) break;
      copy(votes,b++,id);
    }
    equalFields(want,witnesses,types+' witnesses at '+end);
    equalFields(votes,coords,types+' votes at '+end);
    if (boxes && a < count) assert(boxes.every(x=>Object.is(x,0)));
    first=end; checks++;
  }
  if (boxes) {
    for (let i=0; i<count; i+=group) {
      const lo=[Infinity,Infinity,Infinity], hi=[-Infinity,-Infinity,-Infinity];
      for (let j=i; j<Math.min(count,i+group); j++) {
        const row=want.subarray(3*j,3*j+3);
        if (!row.every(Number.isFinite)) continue;
        for (let k=0; k<3; k++) {lo[k]=Math.min(lo[k],row[k]);hi[k]=Math.max(hi[k],row[k]);}
      }
      const p=6*i/group;
      assert.deepEqual(boxes.subarray(p,p+6),Float32Array.from([...lo,...hi]));
    }
  }
  tests++;
}
for (let mask=0; mask<8; mask++) {
  const t=[1,2,4].map(k=>(k&mask)?'F64':'F32');
  run(t,1537,false);
  run(t,100013,true);
}
run(['I16','F64','U8'],1537,false);
run(['F32','F32','F32'],131072,true);
console.log('LOD chunk and prefix checks passed', {tests,checks});
