'use strict';
// Offline Node 20+ regression. No external data, browser or npm packages.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const hash=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
const file=process.argv[2]||process.env.LOD_VIEWER||path.join(__dirname,'../../_build/moonpcd-viewer.html');
const html=fs.readFileSync(file,'utf8');
const section=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)+a.length));
const decoder=Function('const exports={};'+html.match(/id=.decoder. type=.text.plain.>([\s\S]*?)<.script>/)[1]+';return exports;')();
const getters=Function('return '+html.match(/const getters = (\{[^}]*\})/)[1])();
const code=section('function cameraProjection(','function inEditBox(')+
  section('function lodSupportGrid(','</script>')+section('function lodScore(','function lodWheelDelay(');
const start=Function('self','navigator','decoder','getters',code+'\nrunLodWorker(decoder,getters);return [cameraProjection,lodSampleSlot];');
async function run(mixed,dense=false) {
  const size=dense?1280:1024, n=size*size+1, stride=mixed?18:19;
  const header=Buffer.from(['VERSION .7','FIELDS blue tag RED x g z y','SIZE 2 1 2 4 '+(mixed?1:2)+' 4 4',
    'TYPE U U U F U F F','WIDTH '+n,'HEIGHT 1','POINTS '+n,'DATA binary',''].join('\n'));
  const points=Buffer.alloc(n*stride);
  for(let i=0;i<n;i++) {
    // Two depths in the same physical pixel, with distinct source colours.
    const near=!dense&&i%16===1, z=near ? .08 : 0, k=i*stride, f=(1-.22*z)*2/size;
    points.writeUInt16LE((i*1237+128)&65535,k);
    points[k+2]=i%251;
    points.writeUInt16LE((i*743+129)&65535,k+3);
    points.writeFloatLE((i%size-size/2-Number(near))*f,k+5);
    if(mixed)points[k+9]=(i*71)&255; else points.writeUInt16LE((i*3571+32767)&65535,k+9);
    points.writeFloatLE(z,k+stride-8);
    points.writeFloatLE((Math.floor(i/size)-size/2)*f,k+stride-4);
  }
  let fault=false,read=0,id=0;
  const ranges=[],events=[];
  class Source extends File {
    slice(a,b) {
      const part=super.slice(a,b);
      read+=part.size;
      ranges.push([a-header.length,b-header.length]);
      return fault?new Blob([new Uint8Array(part.size).fill(123)]):part;
    }
  }
  const worker={postMessage(m,t){
    if(m.kind==='error')throw Error(m.error);
    if(['ready','view','samples'].includes(m.kind))events.push(structuredClone(m,{transfer:t||[]}));
  }};
  const [project,slot]=start(worker,{hardwareConcurrency:1},decoder,getters);
  const send=data=>worker.onmessage({data});
  await send({file:new Source([header,points],'wide.pcd')});
  const ready=events.shift();assert(ready.diskRefine&&ready.canSample);
  async function request({panX=0,panY=dense ? .54 : 0,ratio=1,prepare=false,changed=false}={}) {
    const camera={width:2560,height:1224,size:1.3,pixel:1.3,mode:'depth',enhance:true,refine:true,
      normal:{magnitude:1,span:2,center:[0,0,0]},sampleRatio:ratio,view:{zoom:dense ? 2.42 : 3.2,yaw:0,pitch:Math.PI/2,panX,panY}};
    fault=changed;read=0;ranges.length=0;
    if(prepare) {
      await send({prepare:camera,id:id+1});
      await new Promise(r=>setTimeout(r,45));
    }
    await send({camera,id:id+1,previous:id++});
    const a=events.shift(),s=events.shift()?.samples;
    assert.equal(a.kind,'view');assert.equal(a.extraReadBytes,read);
    if(changed){assert(a.warning&&!a.added&&!s);return;}
    assert(!a.warning&&s&&a.added>0);
    if(prepare)assert(a.prepared);
    const selected=new Set(a.indexes),pages=s.pages;
    if (dense) assert(pages);
    const physical=pages ? new Uint32Array(s.pixels.length) : s.pixels;
    if (pages) {
      assert(pages instanceof Uint32Array && s.pixels instanceof Uint8Array);
      assert.equal(pages.length,Math.ceil(s.w*s.h/256)+1);
      assert.equal(pages[0],0);
      assert.equal(pages.at(-1),s.indexes.length);
      for(let p=0;p+1<pages.length;p++){
        assert(pages[p]<=pages[p+1]);
        for(let j=pages[p];j<pages[p+1];j++) physical[j]=p*256+s.pixels[j];
      }
    }
    assert.equal(new Set(physical).size,s.indexes.length);
    const payload=s.indexes.byteLength+s.pixels.byteLength+(pages?.byteLength||0)+s.bytes.byteLength;
    assert(a.indexes.length*(stride+4)+payload<=8*1024**2);
    const limit=Math.floor((8*1024**2-a.indexes.length*(stride+4))/(stride+8));
    assert(s.indexes.length*(pages?6:8)<=limit*8);
    const place=project(camera.width,camera.height,camera.view);
    function pixel(i){
      const k=i*stride;
      const p=place(points.readFloatLE(k+5),points.readFloatLE(k+stride-4),points.readFloatLE(k+stride-8),{});
      return Math.floor(p.sy*ratio)*s.w+Math.floor(p.sx*ratio);
    }
    let pairs=0;
    for(let j=0;j<s.indexes.length;j++) {
      const i=s.indexes[j],k=i*stride;
      assert(!selected.has(i));
      assert.equal(points.compare(s.bytes,j*stride,(j+1)*stride,k,k+stride),0);
      assert.equal(pixel(i),physical[j]);
      assert(physical[j]<s.w*s.h);
      if(pages) assert.equal(slot(s,physical[j]),j);
      if(!dense && id===1 && i%16<2){
        const behind=i-i%16,front=behind+1;
        if(!selected.has(front)&&!selected.has(behind)&&pixel(front)===pixel(behind)&&
           ranges.some(([a,b])=>behind*stride>=a&&(front+1)*stride<=b)){
          assert.equal(i,front);pairs++;
        }
      }
    }
    if(!dense && id===1)assert(pairs>20);
    return {main:[hash(a.indexes),hash(a.bytes)],extra:[hash(s.indexes),hash(s.pixels),hash(s.bytes),pages&&hash(pages),hash(physical)],
      count:s.indexes.length,resident:s.resident,read,pairs};
  }
  const B={panX:dense ? .002 : .07},first=await request(),second=await request(B);
  const same=(a,b)=>{
    assert.deepEqual(a.main,b.main);assert.deepEqual(a.extra,b.extra);
    assert(!b.resident && b.read<=64*stride);
  };
  const back=await request(); same(first,back);
  same(second,await request(B));same(first,await request({prepare:true}));
  if(dense){
    console.log({stride,paged:first.count,back:back.count,read:back.read});
    return;
  }
  await request({panY:-.42});
  const incomplete=await request();assert(incomplete.resident);assert.deepEqual(first.main,incomplete.main);
  await request(B);assert((await request({ratio:2})).resident);
  await request(B);await request({changed:true});
  const recovered=await request();
  assert.deepEqual(first.extra,recovered.extra);
  console.log({stride,first:first.count,back:back.count,partial:incomplete.count,read:back.read,pairs:first.pairs});
}
(async()=>{for(const dense of [false,true])for(const mixed of [false,true])await run(mixed,dense);})().catch(e=>{console.error(e);process.exitCode=1;});
