'use strict';
// Run against the built viewer to exercise both its decoder and the
// worker source embedded in that exact file. No fixture or browser needed.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const html = fs.readFileSync(process.argv[2] || process.env.LOD_VIEWER ||
  path.join(__dirname,'../../_build/moonpcd-viewer.html'), 'utf8').replaceAll('\r','');
function section(a,b) {
  const l = html.indexOf(a), r = html.indexOf(b,l+a.length);
  assert(l>=0 && r>l,a);
  return html.slice(l,r);
}
const decoder = Function('const exports={};'+html.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1]+';return exports;')();
const getters = Function('return '+html.match(/const getters = (\{[^}]*\})/)[1])();
const worker = section('function cameraProjection(','function inEditBox(') +
  section('function lodSupportGrid(','</script>') + section('function lodScore(','function lodWheelDelay(');
const {lodSampleOffsets,lodDispersedRows,lodRecordReader,dispatch} = Function(worker +
  '\nreturn {lodSampleOffsets,lodDispersedRows,lodRecordReader,dispatch(data,current,index,dispersed,reader) {let rimScratch,hints;\n'+
  section('    if (data.rimPort) {\n      let support = null;', '    try {\n      clearTimeout(planTimer);')+'\n}}')();
const originalColor = Function('getters',section('function readValue(','function matchesLabel(') +
  section('function originalColor(','function byteAmount(')+';return originalColor')(getters);
const camera = {width:800,height:520,view:{yaw:0,pitch:0,zoom:1},refine:true,
  normal:{center:[0,0,0],magnitude:1,span:2}};
function read(info,bytes,id=9,colors=true) {
  const rows=lodDispersedRows(info), reader=lodRecordReader(info,getters);
  rows.record(0,bytes); rows.finish(reader);
  let result,closed;
  const rimPort={postMessage(data,transfer){ result=structuredClone(data,{transfer}); },close(){closed=true;}};
  dispatch({rimPort,viewId:9,colors,toneOnly:true,pose:camera,box:[200,100,600,400]},id?{id}:null,{info},rows,reader);
  assert(closed);
  return result?.tones || null;
}
const rgb=[[0,129,65535],[255,128,32767],[65407,65535,32768],[64000,65535,250]];
for(let mask=0;mask<8;mask++) {
  const fields=['blue','tag','RED','x','g','z','y','intensity'];
  const sizes=[mask&4?2:1,1,mask&1?2:1,4,mask&2?2:1,4,4,4];
  const stride=sizes.reduce((a,b)=>a+b);
  const header=Buffer.from(['VERSION .7','FIELDS '+fields.join(' '),'SIZE '+sizes.join(' '),
    'TYPE U U U F U F F F','WIDTH 4','HEIGHT 1','POINTS 4','DATA binary',''].join('\n'));
  const bytes=Buffer.alloc(4*stride), data=new DataView(bytes.buffer,bytes.byteOffset,bytes.length);
  const {info}=decoder.lod_session(header,header.length+bytes.length);
  assert(!info.error,info.error);
  for(let i=0;i<4;i++){
    const [r,g,b]=rgb[i], values=[b,257,r,i===3?NaN:i*.03,g,0,0,i?1:NaN];
    for(const [j,f] of info.fields.entries()) data[getters[f.type].replace('get','set')](
      i*stride+f.offset,f.type==='U8'?Math.round(values[j]/257):values[j],true);
  }
  const src=Buffer.from(bytes), decoded=decoder.preview(Buffer.concat([header,bytes]));
  assert(!decoded.info.error,decoded.info.error);
  assert(Buffer.from(decoded.bytes).equals(src));
  const color=originalColor(info.fields), tones=read(info,bytes);
  assert(tones && tones.length===12,'three finite XYZ records');
  for(let i=0;i<3;i++){
    const got=[16,8,0].map(shift=>tones[i*4+3]>>>shift&255);
    assert.deepEqual(got,rgb[i].map(x=>Math.round(x/257)));
    assert.deepEqual(got,color(data,stride,i).map(x=>Math.round(255*x)));
  }
  assert.equal(Boolean(lodSampleOffsets(info)),!mask,'wide channels must not enable extra range probes');
  assert.equal(lodSampleOffsets(info,true)[3] || 0,mask,'supplemental RGB width mask');
  assert.equal(read(info,bytes,8),null);
  assert.equal(read(info,bytes,0),null);
  assert.equal(read(info,bytes,9,false),null);
  assert(bytes.equals(src));
  if(mask===7){
    const replace=changes=>({...info,fields:info.fields.map(f=>f.name==='RED'?{...f,...changes}:f)});
    for(const change of [{name:'return_id'},{type:'F32'},{type:'I16'},{count:2},{offset:stride-1}])
      assert.equal(read(replace(change),bytes),null);
    const invalid=Buffer.from(src);
    invalid.writeFloatLE(Infinity,info.fields.find(f=>f.name==='intensity').offset);
    assert.match(decoder.preview(Buffer.concat([header,invalid])).info.error,/infinity/);
  }
}
console.log('Reordered U8/U16/mixed colours, NaN, invalid layouts, scalar mode and stale views passed.');
