'use strict';
// Node 20+, no dependencies. Pass the built viewer as argument 1.
const fs=require('node:fs'),assert=require('node:assert/strict'),path=require('node:path');
const html=fs.readFileSync(process.argv[2]||path.join(__dirname,'MoonPCD.html'),'utf8');
const src=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)+a.length));
let stamp=0;
const [samples,slot]=Function('performance',src('function lodPackedType(','function lodWindowLayout(')+
  src('async function lodRealSamples(','function runLodWorker(')+'; return [lodRealSamples,lodSampleSlot]')({now:()=>stamp+=20});
const pass=src('function createSamplePass(','let meshPass,');
const pack=Function('samples','const {pixels,bytes,offsets,stride}=samples;'+
  pass.split('if (previous !== (samples.token ??= {})) {')[1].split('gl.bindBuffer(')[0]+'return data;');
async function run(w,h,stride,n,expected,ratio=1){
  const camera={width:w/ratio,height:h/ratio,sampleRatio:ratio,refine:true,enhance:true,view:{zoom:8}};
  const fields=['x','y','z'].map((name,i)=>({name,type:'F32',count:1,offset:i*4}));
  if(stride===15)fields.push(...['b','g','r'].map((name,i)=>({name,type:'U8',count:1,offset:12+i})));
  else if(stride===18||stride===19)fields.push({name:'g',type:stride===19?'U16':'U8',offset:17,count:1},
    {name:'blue',type:'U16',offset:13,count:1},{name:'RED',type:'U16',offset:15,count:1});
  else fields.push({name:'rgba',offset:12,count:1,type:'U32'});
  const main=65000,ids=Int32Array.from({length:main},(_,i)=>i);
  const raw=Buffer.alloc(n*stride);
  const range=w*h,first=33715001;
  const limit=Math.floor((8388608-main*(stride+4))/(stride+8));
  const pixelFor=i=>i===0?0:i===1?range-1:i===2?256:i===3?255:300+i*4;
  for(let i=0;i<n;i++){
    const k=pixelFor(i),j=i*stride;
    raw.writeFloatLE((k%w+.5)/ratio,j);raw.writeFloatLE((Math.floor(k/w)+.5)/ratio,j+4);
    raw.writeFloatLE(.5,j+8);raw.writeUIntLE(i&0xffffff,j+12,3);
    if(stride>15)raw[j+15]=255;
    if(stride===18||stride===19){
      raw.writeUInt16LE((i*109+128)&65535,j+13);
      raw.writeUInt16LE((i*171+129)&65535,j+15);
      if(stride===18)raw[j+17]=(i*127)&255;
      else raw.writeUInt16LE((i*721+32768)&65535,j+17);
    }
  }
  const dispersed={count:2,ids:Int32Array.of(first+n,first+n+1),bytes:Buffer.from(raw.subarray(0,2*stride))};
  dispersed.bytes.writeFloatLE(.75,8); // first row wins, second ties and loses
  const reader={xyz:{x:0,y:4,z:8}},pixel={};
  const screen={place:(sx,sy,depth)=>{pixel.sx=sx;pixel.sy=sy;pixel.depth=depth},pixel,visible:()=>true};
  const go=cancel=>samples(camera,{stride,fields},[{first,count:n,bytes:raw}],dispersed,reader,screen,
    {cells:new Uint32Array(2*n),candidates:new Int32Array(2*n),offered:n+2},ids,cancel);
  const s=await go(()=>false);
  assert(s);assert.equal(s.unique,n);assert.equal(!!s.pages,expected);
  const pages=s.pages?.byteLength||0;
  const cap=expected?Math.floor((8388608-main*(stride+4)-pages)/(stride+5)):limit;
  assert.equal(s.indexes.length,Math.min(n,cap));
  const payload=main*(stride+4)+s.bytes.byteLength+s.pixels.byteLength+s.indexes.byteLength+pages;
  assert(payload<=8388608);assert(s.indexes.length*(s.pages?6:8)<=limit*8);
  assert.equal(slot(s,-1),-1);assert.equal(slot(s,range),-1);
  assert.equal(slot(s,1),-1);assert.equal(slot(s,range-2),-1);
  const seen=new Set(),gpu=pack(s);
  assert.equal(gpu.byteLength,s.indexes.length*(s.pages?6:8));
  for(let i=0;i<s.indexes.length;i++){
    const id=s.indexes[i],z=id-first;
    assert(!seen.has(id));seen.add(id);
    const j=z===n?0:z;
    assert(z>0&&z<=n);
    const key=pixelFor(j);
    if(s.pages)assert.equal(slot(s,key),i);else assert.equal(s.pixels[i],key);
    const src=z===n?dispersed.bytes:raw;
    assert.equal(src.compare(s.bytes,i*stride,(i+1)*stride,j*stride,(j+1)*stride),0);
    const px=s.pages?gpu[3*i]|((gpu[3*i+1]&255)<<16):gpu[2*i];
    const rgb=s.pages?(gpu[3*i+1]>>>8)|(gpu[3*i+2]<<8):gpu[2*i+1];
    assert.equal(px,key);
    const u16=at=>Math.floor((src.readUInt16LE(j*stride+at)+128)/257);
    const expected=stride===18||stride===19?
      u16(15)|((stride===18?src[j*stride+17]:u16(17))<<8)|(u16(13)<<16):
      src[j*stride+14]|src[j*stride+13]<<8|src[j*stride+12]<<16;
    assert.equal(rgb,expected);
  }
  if(n<=cap)for(const k of [0,255,256,range-1])assert(slot(s,k)>=0);
  if(s.pages)assert.equal(await go(()=>true),null);
  console.log(w,h,stride,ratio,n,s.indexes.length,!!pages,payload);
}
(async()=>{
  await run(4096,4096,15,313000,true);
  await run(3360,1944,15,404000,true);
  await run(3840,2160,16,326000,true,2);
  await run(2560,1264,64,83000,true,.8);
  await run(2560,1264,15,311026,false);
  await run(4096,4097,15,314000,false);
  for(const stride of [18,19]){
    await run(3840,1944,stride,304000,true);
    await run(3840,1944,stride,134000,false);
  }
})().catch(e=>{console.error(e);process.exitCode=1});
