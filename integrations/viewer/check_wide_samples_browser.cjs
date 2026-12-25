'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url'),{chromium}=require('playwright-core');
const file=(...p)=>path.join(__dirname,...p),hash=v=>require('node:crypto').createHash('sha256').update(v).digest('hex');
// Generated binary fixtures, no download or persistent point-cloud files.
const width=2560,height=1440,side=1536,n=side*side+1;
const html=path.resolve(process.argv[2]||process.env.LOD_VIEWER||file('../../_build/moonpcd-viewer.html'));
const errors=[],report={viewer:require.main===module?hash(fs.readFileSync(html)):null,errors};
const save=()=>{if(process.env.WIDE_SAMPLE_OUTPUT)fs.writeFileSync(process.env.WIDE_SAMPLE_OUTPUT,JSON.stringify(report,null,2));};
function generate(mixed) {
 const stride=mixed?18:19;
 const header=Buffer.from(['VERSION .7','FIELDS blue tag RED x g z y','SIZE 2 1 2 4 '+(mixed?1:2)+' 4 4','TYPE U U U F U F F','WIDTH '+n,'HEIGHT 1','POINTS '+n,'DATA binary',''].join('\n'));
 const buf=Buffer.alloc(header.length+stride*n);header.copy(buf);
 for(let i=0;i<n;i++) {
  const x=(i%side),y=Math.floor(i/side),k=header.length+i*stride;
  buf.writeUInt16LE((i*1237+128)&65535,k);
  buf[k+2]=i%251;
  buf.writeUInt16LE((i*743+129)&65535,k+3);
  buf.writeFloatLE(x*2/side-1,k+5);
  if(mixed)buf[k+9]=(i*71)&255;else buf.writeUInt16LE((i*3571+32767)&65535,k+9);
  buf.writeFloatLE(0,k+stride-8);
  buf.writeFloatLE(y*2/side-1,k+stride-4);
 }
 return {stride,start:header.length,buf,name:mixed?'mixed.pcd':'u16.pcd'};
}
async function settle(p,extra=false){
 await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
 await p.waitForFunction(extra=>scene.lod?.kind==='ready'&&lod.currentView()&&!frame&&!gesture&&
   !scene.lod.preview&&!meshJob?.worker&&!inferJob?.worker&&!editor.inputBusy()&&
   scene.lod.width===canvas.clientWidth&&scene.lod.height===canvas.clientHeight&&(!extra||!!activeSamples()),extra);
}
async function state(p) {
 return p.evaluate(()=>{
   const l=scene?.lod;
   return {title:document.title,size:[canvas.width,canvas.height],css:[canvas.clientWidth,canvas.clientHeight],view,
     count:scene?.points.length,points:scene?.info.points,field:fields.value,layout:scene?.info.fields.map(f=>[f.name,f.type]),
     kind:l?.kind,canSample:l?.canSample,canTone:l?.canTone,read:l?.extraReadBytes,added:l?.added,warning:l?.warning,
     button:!byId('lod-samples-label').hidden,titleText:sampleNote.textContent,status:byId('summary').textContent};
 });
}
async function run(browser,mixed){
 const q=generate(mixed),entry=report[q.name]={source:hash(q.buf)};
 const p=await browser.newPage({offline:true,viewport:{width,height},deviceScaleFactor:1});
 await p.addInitScript(()=>{
   const post=Worker.prototype.postMessage,buffer=WebGL2RenderingContext.prototype.bufferData;
   window.uploads=[];
   Worker.prototype.postMessage=function(m,...args){
     if(m?.camera&&m.id)window.indexThread=this;
     return post.call(this,m,...args);
   };
   WebGL2RenderingContext.prototype.bufferData=function(target,data,...args){
     if(target===this.ARRAY_BUFFER && (data instanceof Uint32Array||data instanceof Uint16Array))
       uploads.push([data.BYTES_PER_ELEMENT,data.byteLength]);
     return buffer.call(this,target,data,...args);
   };
 });
 p.on('pageerror',e=>errors.push(String(e)));
 p.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())});
 p.setDefaultTimeout(120000);
 try{
  await p.goto(pathToFileURL(html).href);
  await p.waitForFunction(()=>scene?.info?.points&&!editor.inputBusy());
  await p.locator('#file').setInputFiles({name:q.name,mimeType:'application/octet-stream',buffer:q.buf});
  await p.waitForFunction(n=>scene?.info?.points===n&&!editor.inputBusy(),n);
  await p.selectOption('#field','rgb');
  await p.evaluate(()=>{view={yaw:0,pitch:Math.PI/2,zoom:3.5,panX:0,panY:0};pointSize.value=1.3;edl.value=.8;schedule()});
  await p.click('#surface-preview');await settle(p);
  if(!await p.isVisible('#lod-refine'))await p.click('#surface-adjust');
  await p.uncheck('#lod-reconstruct');
  await p.uncheck('#lod-mesh');await p.check('#lod-coverage');
  await p.click('#canvas-expand');await settle(p);
  await p.check('#lod-samples');
  await p.check('#lod-refine');await settle(p,true);
  entry.state=await state(p);
  console.log(q.name,entry.state.size,entry.state.count);
  assert.equal(entry.state.canSample,true);assert.equal(entry.state.button,true);
  assert.equal(entry.state.field,'rgb');assert(entry.state.size[0]*entry.state.size[1]>=3000000);
  assert(entry.state.added>0&&entry.state.read>0);
  await verify(p,q,entry);
 }catch(e){entry.failure=String(e);console.log(await state(p).catch(()=>null));throw e;}
 finally{await p.close();save();}
}
async function verify(p,q,entry){
 const shot=async()=>p.evaluate(()=>{
  const s=activeSamples(),l=scene.lod,{width:w,height:h}=canvas,pos=canvas.getBoundingClientRect();
  const fn=depthRenderer.draw;let args;
  depthRenderer.draw=(...v)=>{args=v;return fn(...v)};
  try{schedule();syncFrame(true);}finally{depthRenderer.draw=fn;}
  if(!args||!s||args[18]!==s||w!==canvas.clientWidth||h!==canvas.clientHeight)throw Error('missing supplemental layer');
  const tmp=document.createElement('canvas');tmp.width=w;tmp.height=h;
  const ctx=tmp.getContext('2d',{willReadFrequently:true});
  function capture(src){
    ctx.clearRect(0,0,w,h);ctx.drawImage(src,0,0);
    return new Uint32Array(ctx.getImageData(0,0,w,h).data.buffer);
  }
  const actual=capture(canvas),gl=capture(fn(...args.slice(0,19)));
  const without=args.slice(0,19);without[18]=null;
  const base=capture(fn(...without));
  const physical=s.pages?new Uint32Array(s.pixels.length):s.pixels;
  if(s.pages){
    if(s.pages.length!==Math.ceil(w*h/256)+1||s.pages[0]||s.pages.at(-1)!==s.indexes.length)
      throw Error('Invalid pixel pages');
    for(let p=0;p+1<s.pages.length;p++){
      if(s.pages[p]>s.pages[p+1])throw Error('Unsorted pages');
      for(let j=s.pages[p];j<s.pages[p+1];j++)physical[j]=p*256+s.pixels[j];
    }
  }
  const pixels=new Set(physical),ids=new Set(scene.info.indexes);
  const data=new DataView(s.bytes.buffer,s.bytes.byteOffset,s.bytes.length);
  let gained=0,changed=0,unexpected=0,hidden=0,wrongColor=0,actualMiss=0,duplicate=0;
  const misses=[];
  const targets={};
  for(let i=0;i<base.length;i++)if(base[i]!==gl[i]){
    if(base[i]>>>24)changed++;
    else if(!pixels.has(i))unexpected++;
    else gained++;
  }
  for(let i=0;i<s.pixels.length;i++){
    const k=physical[i],x=k%w,y=Math.floor(k/w),id=s.indexes[i];
    if(k>=w*h||(s.pages&&lodSampleSlot(s,k)!==i))throw Error('Incorrect page address');
    if(ids.has(id))duplicate++;
    ids.add(id);
    const [r,g,b]=scene.rgb(data,s.stride,i).map(v=>Math.round(v*255));
    const expected=(0xff000000|(b<<16)|(g<<8)|r)>>>0;
    if(!(base[k]>>>24)){
      if(gl[k]!==expected)wrongColor++;
      if(actual[k]!==expected){actualMiss++;if(misses.length<16)misses.push([x,y]);}
    }else hidden++;
    if(x>w*.25&&x<w*.75&&y>h*.25&&y<h*.75){
      const role=base[k]>>>24?'hidden':'free';
      targets[role]??={x,y,screenX:x+pos.left,screenY:y+pos.top,id,rgb:[r,g,b],
        row:Array.from(s.bytes.subarray(i*s.stride,(i+1)*s.stride))};
    }
  }
  const mask=s.offsets[3],length=s.pixels.length;
  const payload=s.bytes.byteLength+s.indexes.byteLength+s.pixels.byteLength+(s.pages?.byteLength||0)+l.viewBytes;
  const oldW=s.w;s.w=w-1;const wrongSize=!!activeSamples();s.w=oldW;
  const oldView=view;view={...view,panX:.02};const wrongPose=!!activeSamples();view=oldView;
  const stale=(id,ratio)=>{
    indexThread.onmessage({data:{kind:'samples',id,ratio,samples:null}});
    return activeSamples()!==s;
  };
  const acceptedOld=stale(l.viewId-1,l.sampleRatio),acceptedRatio=stale(l.viewId,l.sampleRatio/2);
  return {length,mesh:l.meshTriangles,mask,width:w,height:h,gained,hidden,changed,unexpected,wrongColor,
    actualMiss,duplicate,payload,paged:!!s.pages,gpuBytes:length*(s.pages?6:8),unique:pixels.size,sampleMs:s.ms,resident:s.resident,targets,
    wrongPose,wrongSize,acceptedOld,acceptedRatio,mainId:l.viewId,read:l.extraReadBytes,misses,uploads:uploads.slice()};
 });
 const a=entry.main=await shot();save();console.log('supplement',a.length,a.gained,a.hidden);
 assert.equal(a.changed+a.unexpected+a.wrongColor+a.duplicate,0);assert.equal(a.unique,a.length);
 assert.equal(a.length,a.gained+a.hidden);assert(a.gained>0&&a.actualMiss<a.gained*.01);
 assert(!a.wrongPose&&!a.wrongSize&&!a.acceptedOld&&!a.acceptedRatio);assert(a.payload<=8*1024**2);
 assert(a.uploads.some(([size,n])=>size===(a.paged?2:4)&&n===a.gpuBytes));
 // The viewer draws the small orientation axes over the cloud.
 assert.equal(a.misses.length,a.actualMiss);
 assert(a.misses.every(([x,y])=>x<80&&y>a.height-80));
 assert.equal(a.mask,q.stride===19?7:5);
 const target=a.targets.free;
 assert(target);
 const k=q.start+target.id*q.stride;
 assert.deepEqual(target.row,Array.from(q.buf.subarray(k,k+q.stride)));
 const raw=[q.buf.readUInt16LE(k+3),q.stride===19?q.buf.readUInt16LE(k+9):q.buf[k+9],q.buf.readUInt16LE(k)];
 await p.mouse.click(target.screenX,target.screenY);
 entry.pick=await p.evaluate(id=>({text:sampleReadout,correct:sampleReadout.includes(number.format(id+1)),selected:selected.size}),target.id);
 assert(entry.pick.correct&&!entry.pick.selected,JSON.stringify(entry.pick));
 for(const [i,name]of ['RED','g','blue'].entries())assert(entry.pick.text.includes(name+'='+raw[i]),entry.pick.text);
 await p.check('#lod-mesh');await settle(p,true);
 const b=entry.mesh=await shot();save();console.log('mesh',b.mesh,b.hidden,b.gained);
 assert.equal(b.changed+b.unexpected+b.wrongColor,0);assert(b.mesh&&b.hidden>0);
 const occluded=b.targets.hidden;assert(occluded);
 entry.occlusionBlocked=await p.evaluate(t=>!inspectExtra(t.x,t.y),occluded);
 assert(entry.occlusionBlocked);
 entry.mode=await p.evaluate(()=>{
   const l=scene.lod;
   fields.value=String(scene.components.findIndex(x=>x.label==='tag'));
   fields.dispatchEvent(new Event('change'));syncFrame(true);
   const scalarHidden=!activeSamples();
   fields.value='rgb';fields.dispatchEvent(new Event('change'));syncFrame(true);
   return {scalarHidden,noneSelected:!selected.size,id:l.viewId,sourceCount:scene.info.count};
 });
 assert(entry.mode.scalarHidden&&entry.mode.noneSelected);
 await settle(p,true);
 // Back-to-back full, shifted, then exact main-cache hit. Wide channels
 // retain the original resident-only fallback on an exact return.
 await p.uncheck('#lod-mesh');await settle(p,true);
 const move=async panX=>{
   await p.evaluate(panX=>{view={yaw:0,pitch:Math.PI/2,zoom:2.6,panX,panY:0};schedule()},panX);
   await settle(p,true);
 };
 for(const [key,pan]of [['dense',0],['shift',.013],['return',0]]){
   await move(pan);
   const m=entry[key]=await shot();save();
   console.log(q.name,key,m.length,m.paged,m.gained,m.resident,m.read);
   assert.equal(m.changed+m.unexpected+m.wrongColor+m.duplicate,0);
   assert.equal(m.mask,a.mask);
   assert(m.gained&&m.unique===m.length&&m.length===m.gained+m.hidden);
   assert(m.payload<=8388608&&m.read>0&&m.read<=16777216);
   assert(m.uploads.some(([size,n])=>size===(m.paged?2:4)&&n===m.gpuBytes));
   assert.equal(m.resident,key==='return');
   if(m.resident)assert(!m.paged&&m.read<=64*q.stride);
   else assert(m.paged);
   const t=m.targets.free;assert(t);
   const at=q.start+t.id*q.stride;
   assert.deepEqual(t.row,Array.from(q.buf.subarray(at,at+q.stride)));
   const channels=[q.buf.readUInt16LE(at+3),q.stride===19?q.buf.readUInt16LE(at+9):q.buf[at+9],q.buf.readUInt16LE(at)];
   assert.deepEqual(t.rgb,channels.map((v,j)=>j===1&&q.stride===18?v:Math.round(v/257)));
   await p.mouse.click(t.screenX+.5,t.screenY+.5);
   m.click=await p.evaluate(id=>({text:sampleReadout,correct:sampleReadout.includes(number.format(id+1)),selected:selected.size}),t.id);
   assert(m.click.correct&&!m.click.selected,JSON.stringify(m.click));
   for(const [i,name]of ['RED','g','blue'].entries())assert(m.click.text.includes(name+'='+channels[i]));
   m.tolerance=await p.evaluate(({x,y})=>{
     const original=depthRenderer.pick,log=[];
     depthRenderer.pick=(...args)=>{log.push(args.at(-1));return null;};
     try{
       pickPoint(x+.5,y+.5);
       const s=activeSamples();
       if(s.pages){
         const low=(y*s.w+x)&255;
         for(let page=0;page+1<s.pages.length;page++){
           const k=page*256+low;
           if(k<s.w*s.h&&lodSampleSlot(s,k)<0){pickPoint(k%s.w+.5,Math.floor(k/s.w)+.5);break;}
         }
       }
     }finally{depthRenderer.pick=original}
     return log;
   },t);
   assert.deepEqual(m.tolerance,m.paged?[.01,8]:[.01]);
 }
 await p.uncheck('#lod-samples');await settle(p);
 assert(await p.evaluate(()=>!activeSamples()&&!selected.size));
}
async function main(){
 const b=await chromium.launch({executablePath:process.env.CHROME_BIN||'C:/Program Files/Google/Chrome/Application/chrome.exe',
   args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
 try{for(const mixed of [false,true])await run(b,mixed);assert.deepEqual(errors,[]);report.passed=true;}
 finally{await b.close();save();}
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});
