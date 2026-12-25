'use strict';
// Node 20+, no network or browser. No fixture is written. The optional
// Autzen file is opened for one header and one 131072-row slice only.
const path=require('node:path'),fs=require('node:fs'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const readSource=()=>{
  if(!process.env.MOONPCD_AUTZEN)return null;
  const fd=fs.openSync(process.env.MOONPCD_AUTZEN,'r');
  try{
    assert.equal(fs.fstatSync(fd).size,135+10653336*15);
    const h=Buffer.alloc(135),a=Buffer.alloc(131072*15);
    fs.readSync(fd,h,0,h.length,0);
    assert(h.toString().includes('FIELDS x y z r g b')&&h.toString().endsWith('DATA binary\n'));
    assert.equal(fs.readSync(fd,a,0,a.length,135+4100000*15),a.length);
    return a;
  }finally{fs.closeSync(fd)}
};
// The same factory runs in a local browser. Repeating a tile crosses the
// disk-LOD cutoff in memory without manufacturing another file on disk.
function make({type='F',name='rgb',extra=false,reps=9,raw=null,noCount=false}={}){
  const size=131072,n=size*reps,stride=extra?21:16,offset=extra?1:12;
  const header=new TextEncoder().encode(['# packed control','VERSION .7',
    extra?'FIELDS ring '+name+' z tag x y':'FIELDS x y z '+name,
    extra?'SIZE 1 4 4 2 4 4':'SIZE 4 4 4 4',
    extra?'TYPE U '+type+' F U F F':'TYPE F  F\tF '+type,
    ...noCount?[]:[extra?'COUNT 1 1 1 2 1 1':'COUNT 1 1 1 1'],
    'WIDTH '+n,'HEIGHT 1','POINTS '+n,'DATA binary',''].join('\r\n'));
  const block=new Uint8Array(size*stride),v=new DataView(block.buffer);
  const palette=[0x7f800000,0xff800000,0xff88aacc,0x7fa11234,0x7fc01234,0x80000000,0x00112233,0xff3377ee];
  const source=typeof raw==='string'?Uint8Array.from(atob(raw),s=>s.charCodeAt(0)):raw;
  for(let i=0;i<size;i++){
    const j=i*stride,k=i*15;
    if(extra){v.setUint8(j,i%251);v.setUint16(j+9,i%65536,true);v.setUint16(j+11,65535-i%65536,true)}
    if(source){
      for(let c=0;c<3;c++){
        const at=extra?[13,17,5][c]:c*4;
        block.set(source.subarray(k+c*4,k+c*4+4),j+at);
        block[j+offset+2-c]=source[k+12+c];
      }
      block[j+offset+3]=255;
    }else{
      const rim=i%4096;
      // Both extremes must survive the 30000-row midpoint preview.
      const anchor=rim<32?-1:1;
      v.setFloat32(j+(extra?13:0),rim<64?anchor:(i%512-256)/830,true);
      v.setFloat32(j+(extra?17:4),rim<64?anchor:((i>>9)-128)/830,true);
      v.setFloat32(j+(extra?5:8),0,true);
      v.setUint32(j+offset,palette[i%8],true);
    }
  }
  const tile=new Blob([block]);
  return {file:new File([header,...Array(reps).fill(tile)],name+type+stride+'.pcd'),header,block,size,stride,offset,n};
}
module.exports={readSource,make,sha};
function splitControl(){
  const q=make(),stride=15,block=Buffer.alloc(q.size*stride);
  const header=Buffer.from(['VERSION .7','FIELDS x y z r g b','SIZE 4 4 4 1 1 1','TYPE F F F U U U',
    'WIDTH '+q.n,'HEIGHT 1','POINTS '+q.n,'DATA binary',''].join('\n'));
  for(let i=0;i<q.size;i++){
    block.set(q.block.subarray(i*16,i*16+12),i*15);
    for(let j=0;j<3;j++)block[i*15+12+j]=q.block[i*16+14-j];
  }
  const file=new File([header,...Array(q.n/q.size).fill(new Blob([block]))],'split.pcd');
  return {...q,stride,block,header,file};
}
function extended(stride,type){
  const src=make({extra:true,type,name:'rgba',reps:3});
  const header=Buffer.from(src.header).toString().split('\r\n').map(line=>{
    const tail={FIELDS:'quality',TYPE:'U',SIZE:1,COUNT:stride-21}[line.split(' ')[0]];
    return tail?line+' '+tail:line;
  }).join('\r\n');
  const block=Buffer.alloc(stride*src.size);
  for(let i=0;i<src.size;i++){
    block.set(src.block.subarray(i*21,i*21+21),i*stride);
    for(let j=21;j<stride;j++)block[i*stride+j]=(i+j)%251;
  }
  const file=new File([header,...Array(3).fill(new Blob([block]))],'wide.pcd');
  return {...src,block,stride,file,header:Buffer.from(header)};
}
function load(file){
  const html=fs.readFileSync(file,'utf8');
  const sec=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)+a.length));
  const d=Function('const exports={};'+html.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1]+';return exports;')();
  const getters=Function('return '+html.match(/const getters = (\{[^}]*\})/)[1])();
  const js=sec('function cameraProjection(','function inEditBox(')+sec('function lodSupportGrid(','</script>')+
    sec('function lodScore(','function lodWheelDelay(');
  const start=Function('self','navigator','decoder','getters',js+'\nrunLodWorker(decoder,getters);');
  const helpers=html.includes('function lodPackedType(')?Function(js+';return {lodPackedType,lodSampleOffsets}')():null;
  const originalColor=Function(sec('function originalColor(','function byteAmount(')+';return originalColor;')();
  return {d,start,getters,helpers,originalColor,hash:sha(Buffer.from(html))};
}
function cases({d,helpers,originalColor}){
  const {lodPackedType:locate,lodSampleOffsets:offsets}=helpers;
  const p=make(),text=Buffer.from(p.header).toString();
  const header=s=>Buffer.from(s,'utf8');
  const at=locate(p.header);
  assert.equal(at.index,3);assert.equal(p.header[at.byte],70);
  for(const s of [text.replace('binary','ascii'),text.replace('binary','binary_compressed'),
    text.replace('F F\r\nCOUNT','F I\r\nCOUNT'),text.replace('1 1 1 1','1 1 1 2'),text.replace('4 4 4 4','4 4 4 8'),
    text.replace('rgb','other'),text.replace('rgb','rgb rgba'),text.replace('TYPE','TYPE U\nTYPE'),
    text.slice(0,text.indexOf('DATA')),text.replace('rgb','rgb32')])assert.equal(locate(header(s)),null);
  const wrong=header(text.replace('DATA binary','ENDIAN big\nDATA binary'));
  wrong[locate(wrong).byte]=85;
  assert(d.lod_session(wrong,wrong.length+p.n*16).info.error);
  const accented=header(text.replace('control','颜色'));
  assert.equal(accented[locate(accented).byte],70);
  const x=['x','y','z'].map((name,i)=>({name,count:1,type:'F32',offset:4*i}));
  const layout=(more,stride=16)=>offsets({stride,fields:[...x,...more]});
  const rgb={name:'rgb',count:1,type:'U32',offset:12};
  assert.deepEqual(layout([rgb]),[14,13,12]);
  const split=['b','red','G'].map((name,i)=>({name,type:'U8',count:1,offset:12+i}));
  assert.deepEqual(layout(split,15),[13,14,12]);
  assert.deepEqual(layout([...split,{...rgb,offset:15}],19),[13,14,12]);
  assert.equal(layout([{...split[0],type:'U16'},...split.slice(1),rgb],24),null);
  for(const changes of [{name:'bgr'},{type:'I32'},{type:'F64'},{count:2},{offset:13}])assert.equal(layout([{...rgb,...changes}]),null);
  assert.equal(layout([rgb,{...rgb,name:'rgba',offset:16}],20),null);
  assert.equal(layout([rgb],65),null);assert.deepEqual(layout([rgb],64),[14,13,12]);
  assert.equal(offsets({stride:24,fields:[{...x[0],type:'F64'},...x.slice(1),rgb]}),null);
  for(const type of ['F','U'])for(const name of ['rgb','rgba'])for(const extra of [false,true]){
    const q=make({type,name,extra,noCount:!extra,reps:1});
    const h=Buffer.from(q.header);const loc=locate(h);
    assert.equal(!!loc,type==='F');
    if(loc){assert(d.lod_session(h,q.file.size).info.error.includes('packed float'));h[loc.byte]=85}
    const {info}=d.lod_session(h,q.file.size);assert(!info.error,info.error);
    const color=originalColor(info.fields),view=new DataView(q.block.buffer);
    const pos=offsets(info);
    assert.deepEqual(pos,[q.offset+2,q.offset+1,q.offset]);
    const tiny=header(h.toString().replaceAll(String(q.n),'8'));
    const eight=Buffer.from(q.block.subarray(0,8*q.stride));
    const preview=d.preview(Buffer.concat([tiny,eight]));
    assert.equal(preview.info.count,8);assert.deepEqual(Buffer.from(preview.bytes),eight);
    for(let i=0;i<8;i++){
      const packed=view.getUint32(i*q.stride+q.offset,true);
      const expect=[packed>>>16&255,packed>>>8&255,packed&255];
      assert.deepEqual(color(view,q.stride,i).map(v=>Math.round(255*v)),expect);
      assert.deepEqual(pos.map(k=>q.block[i*q.stride+k]),expect);
    }
  }
}
async function exercise(lib,q,enabled){
  let read=0,events=[],last=0;
  class Source extends File{slice(...args){const b=super.slice(...args);read+=b.size;return b}}
  const file=new Source([q.file],q.file.name);
  const self={postMessage(m,transfer){
    if(m.kind==='error')throw Error(m.error);
    if(['view','ready','samples'].includes(m.kind))events.push(structuredClone(m,{transfer:transfer||[]}));
  }};
  lib.start(self,{hardwareConcurrency:1},lib.d,lib.getters);
  const send=data=>self.onmessage({data});
  await send({file});
  assert(events[0].diskRefine);
  const reusable=events[0].reusable;
  if(enabled&&lib.helpers)assert(events[0].canSample);
  const init=read,rows=[];
  const buf=Buffer.from(q.block.buffer);
  function verify(m,ids){
    for(let i=0;i<m.indexes.length;i++){
      const id=m.indexes[i],at=(id%q.size)*q.stride;
      assert(id>=0&&id<q.n&&!ids.has(id));ids.add(id);
      assert.equal(buf.compare(m.bytes,q.stride*i,q.stride*(i+1),at,at+q.stride),0);
    }
  }
  for(const panX of [0,.01]){
    read=0;events=[];
    const camera={width:2560,height:1224,normal:{center:[0,0,0],magnitude:1,span:2},
      size:2.4,pixel:2.4,mode:'depth',enhance:true,refine:true,view:{yaw:0,pitch:Math.PI/2,zoom:4,panX,panY:0}};
    if(enabled)camera.sampleRatio=1;
    await send({camera,id:last+1,previous:last++});
    const [main,extra]=events;
    assert.equal(main.extraReadBytes,read);assert(read>0&&read<=16*1024**2);
    assert.equal(main.indexes.length,65000);assert(!main.warning);
    const ids=new Set();verify(main,ids);
    const row={read,main:[sha(main.indexes),sha(main.bytes),sha(main.surface.flags),sha(main.surface.factors)]};
    if(!enabled)assert(!extra);
    else {
      const s=extra.samples;
      assert(s&&!s.resident&&s.indexes.length>1000);
      verify(s,ids);
      assert.deepEqual(s.offsets,q.stride===15?[12,13,14]:[q.offset+2,q.offset+1,q.offset]);
      const physical = s.pages ? new Uint32Array(s.pixels.length) : s.pixels;
      if (s.pages) {
        for (let p=0; p+1<s.pages.length; p++)
          for (let j=s.pages[p]; j<s.pages[p+1]; j++) physical[j]=p*256+s.pixels[j];
      }
      assert.equal(s.indexes.length,new Set(physical).size);
      row.payload=main.indexes.byteLength+main.bytes.length+s.indexes.byteLength+s.pixels.byteLength+(s.pages?.byteLength||0)+s.bytes.length;
      assert(row.payload<=8*1024**2);
      row.samples=s.indexes.length;row.extra=[sha(s.indexes),sha(s.bytes),sha(physical)];
    }
    rows.push(row);
  }
  // Respect the existing 24 MiB parking guard. UI closes the worker
  // immediately if the index is not reusable.
  if(!reusable){assert.equal(q.stride,64);return {init,rows,resume:null}}
  read=0;events=[];await send({pause:true});await send({resume:true});
  assert(events.at(-1).reused);assert.equal(read,q.header.length+3*q.stride);
  return {init,rows,resume:read};
}
async function run(){
  const lib=load(process.argv[2]||process.env.LOD_VIEWER||path.join(__dirname,'../../_build/moonpcd-viewer.html'));
  const base=process.argv[3]&&load(process.argv[3]);
  cases(lib);
  const report={viewer:lib.hash,base:base?.hash,matrix:'passed',tests:[]};
  const control=splitControl();
  report.control=await exercise(lib,control,true);
  if(base)assert.deepEqual(report.control,await exercise(base,control,true));
  assert(report.control.rows.every(r=>r.read<=15*1024**2));
  for(const extra of [false,true]){
    const specs={extra,name:extra?'rgba':'rgb',noCount:!extra};
    const u=make({...specs,type:'U'}),f=make({...specs,type:'F'});
    const on=await exercise(lib,f,true),same=await exercise(lib,u,true);
    assert.deepEqual(on,same);
    const off=await exercise(base||lib,u,false);
    assert.deepEqual(off,{...on,rows:on.rows.map(({read,main})=>({read,main}))});
    report.tests.push({stride:u.stride,off,on});
  }
  const on=await exercise(lib,extended(64,'F'),true);
  const off=await exercise(base||lib,extended(64,'U'),false);
  assert.deepEqual(off,{...on,rows:on.rows.map(({read,main})=>({read,main}))});
  report.wide={on,off};
  console.log(JSON.stringify(report,null,2));
}
if(require.main===module)run().catch(e=>{console.error(e);process.exitCode=1});
