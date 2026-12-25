'use strict';
// Local Chrome, one page at a time. No extra data or changes to viewer files.
// node check_motion_browser.cjs MoonPCD.html Autzen.pcd [--out file.json] [--base] [--quick] [--burst]
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url'),{chromium}=require('playwright-core');
const args=process.argv.slice(2),env=process.env;
const html=path.resolve(args[0]||env.LOD_VIEWER||path.join(__dirname,'MoonPCD.html'));
const pcd=path.resolve(args[1]||env.MOONPCD_AUTZEN||'Autzen.pcd');
const out=args.includes('--out')&&args[args.indexOf('--out')+1];
const sha=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
const raw=fs.readFileSync(pcd),offset=raw.indexOf('DATA binary\n')+12;
assert.equal(sha(raw),'d311a57d5cddb87b7dd2fef433dfab1b687fb1c7ea5b82082628495deab00e5e');
const results={page:sha(fs.readFileSync(html)),source:sha(raw),cases:[],picks:[],errors:[]};
const save=()=>{if(out)fs.writeFileSync(out,JSON.stringify(results,null,2)+'\n');};
// Timestamps inside the worker distinguish compute time from the main-thread
// wait for dispatch. The main and worker contexts share the same wall origin.
function trace(){
  const now=()=>performance.timeOrigin+performance.now();
  window.captureMotion=()=>{window.events17=[{event:'start',ts:now()}];return scene.lod.viewId;};
  const log=(event,data={})=>window.events17?.push({event,ts:now(),...data});
  const src=runLodWorker.toString()
    .replace("self.postMessage({ kind: 'view',","self.postMessage({sent:performance.timeOrigin+performance.now(),kind:'view',")
    .replace("self.postMessage({ kind:'samples',","self.postMessage({sent:performance.timeOrigin+performance.now(),kind:'samples',");
  runLodWorker.toString=()=>src;
  window.requests17=0;
  const post=Worker.prototype.postMessage,known=new WeakSet();
  Worker.prototype.postMessage=function(msg,...rest){
    if(msg.file&&!known.has(this)){
      known.add(this);
      this.addEventListener('message',e=>{
        const {kind,id,sent,samples,extraReadBytes}=e.data;
        if(['view','samples','preview','cancelled'].includes(kind))log(kind,{id,sent,worker:samples?.ms,read:extraReadBytes});
      },true);
    }
    if(msg.camera){
      requests17++;log('request',{id:msg.id,pose:msg.camera.view});
    }
    if(msg.prepare)log('prepare',{id:msg.id});
    if(msg.cancel)log('cancel',{id:msg.cancel});
    if(msg.samplesOnly)requests17++;
    return post.call(this,msg,...rest);
  };
  const job=launchLodGeometryJob;
  launchLodGeometryJob=(task,isInfer,callback)=>{
    const id=task.lod.viewId,key=isInfer?'infer':'mesh';
    log(key+'Start',{id});
    return job(task,isInfer,data=>{log(key+'End',{id});callback(data);});
  };
  for(const event of ['wheel','pointerup','pointermove'])canvas.addEventListener(event,e=>{
    if(event!=='pointermove'||e.buttons)log(event,{stamp:performance.timeOrigin+e.timeStamp,delta:e.deltaY,x:e.offsetX,y:e.offsetY});
  },true);
  const old=draw,render=depthRenderer.draw,copy=context.drawImage;
  let active;
  context.drawImage=function(...a){
    const t=now(),v=copy.apply(this,a);
    if(active)active.blit=(active.blit||0)+now()-t;
    return v;
  };
  depthRenderer.draw=(...a)=>{
    if(!active)return render(...a);
    const t=now(),layer=render(...a);
    Object.assign(active,{depth:now()-t,quick:a[10],mesh:a[12]?.length/3||0,infer:a[13]?.indices?.length/3||0,
      extras:a[18]?.indexes.length||0,points:a[0].length});
    return layer;
  };
  draw=(...args)=>{
    const v=active={begin:now()};
    try{old(...args);}finally{active=null;}
    const l=scene?.lod;
    if(!l)return;
    log('draw',{...v,id:l.viewId,slow:!!motionPass?.slow,complete:!!(v.points&&!v.quick&&!l.preview&&
      sameCamera(view,l.camera)&&lod.currentView()&&canvas.clientWidth===l.width&&canvas.clientHeight===l.height)});
  };
}
async function settled(p,id=-1,want=false){
  await p.waitForFunction(({id,want})=>scene.lod?.viewId>id&&!frame&&!gesture&&!selected.size&&
    !editor.inputBusy()&&lod.currentView()&&!scene.lod.preview&&sameCamera(view,scene.lod.camera)&&
    scene.lod.width===canvas.clientWidth&&scene.lod.height===canvas.clientHeight&&!meshJob?.worker&&!inferJob?.worker&&
    (!want||(activeSamples()&&scene.lod.meshTriangles&&scene.lod.inferTriangles&&!supportLegend.hidden)),{id,want},{timeout:90000});
  return p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(performance.timeOrigin+performance.now())))));
}
async function inspect(name){
  const events=window.events17;window.events17=null;
  const hash=async a=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',a)),b=>b.toString(16).padStart(2,'0')).join('');
  const l=scene.lod,s=activeSamples();
  if(!s||s.failed||s.resident||l.warning||l.extraReadBytes>15728640)throw Error('Missing or invalid supplemental view');
  const w=canvas.width,h=canvas.height;
  const temp=new OffscreenCanvas(w,h).getContext('2d',{willReadFrequently:true});
  temp.drawImage(canvas,0,0);
  const physical = s.pages ? new Uint32Array(s.pixels.length) : s.pixels;
  if (s.pages) {
    for (let p=0; p+1<s.pages.length; p++)
      for (let j=s.pages[p]; j<s.pages[p+1]; j++) physical[j]=p*256+s.pixels[j];
  }
  const sig={w,h,pose:{...view},n:scene.points.length,main:await hash(scene.info.indexes),data:await hash(scene.data),
    mesh:l.meshTriangles,infer:l.inferTriangles,pages:s.pages?.byteLength||0,unique:s.unique,count:s.indexes.length,extra:await hash(s.indexes),
    pixels:await hash(physical),rows:await hash(s.bytes),img:await hash(temp.getImageData(0,0,w,h).data)};
  const r={name,events,id:l.viewId,sig,read:l.extraReadBytes};
  if(name==='center'){
    window.start17={indexes:s.indexes.slice(),pixels:physical.slice()};
  }
  if(name==='right'){
    const pos=new Map();for(let i=0;i<s.indexes.length;i++)pos.set(s.indexes[i],physical[i]);
    let kept=0;
    for(let i=0;i<start17.indexes.length;i++)if(pos.has(start17.indexes[i])){
      if(pos.get(start17.indexes[i])!==start17.pixels[i]+1)throw Error('One-pixel motion changed coordinate');
      kept++;
    }
    r.kept=kept;r.percent=100*kept/start17.indexes.length;window.start17=null;
  }
  return r;
}
function summarize(r){
  const e=r.events,term=e.filter(t=>['wheel','pointerup'].includes(t.event)),stamp=term.at(-1)?.stamp||e[0].ts;
  const stage=name=>e.find(t=>t.id===r.id&&t.event===name);
  const final=e.filter(t=>t.id===r.id&&t.event==='draw'&&t.complete);
  const view=stage('view'),samples=stage('samples'),req=stage('request');
  const full=final.find(t=>t.mesh&&t.infer&&t.extras),overlay=final.find(t=>t.extras);
  assert(view?.sent&&samples?.sent&&full&&overlay&&req);
  assert.equal(full.extras,r.sig.count);assert.equal(full.points,65000);
  assert.deepEqual(req.pose,r.sig.pose);
  const round=t=>Math.round(t*10)/10,rel=t=>round(t-stamp);
  const draws=e.filter(t=>t.event==='draw');
  return {requests:e.filter(t=>t.event==='request').length,cancels:e.filter(t=>t.event==='cancel').length,
    inputs:term.length,lag:term.map(t=>round(t.ts-t.stamp)),dispatch:rel(req.ts),main:rel(view.ts),first:rel(final[0].ts),
    compute:round(samples.worker),delivery:round(samples.ts-samples.sent),arrival:rel(samples.ts),
    mesh:rel(stage('meshEnd').ts),infer:rel(stage('inferEnd').ts),overlay:rel(overlay.ts),complete:rel(full.ts),
    afterTwoFrames:rel(r.done),draws:draws.length,correct:final.length,slow:draws.filter(t=>t.slow).length,
    render:round(full.ts-full.begin),depth:round(full.depth),blit:round(full.blit||0),
    maxDraw:round(Math.max(...draws.map(t=>t.ts-t.begin)))};
}
// Resolve a visible return and one hidden only by the inference pass. No
// readback is performed before the timing for the motion above has ended.
function targets(){
  const w=canvas.width,h=canvas.height,box=canvas.getBoundingClientRect(),s=activeSamples();
  let args;const old=depthRenderer.draw;
  depthRenderer.draw=(...a)=>{args=a;return old(...a);};
  try{schedule();syncFrame(true);}finally{depthRenderer.draw=old;}
  if(args[18]!==s||args[10]||!args[13]?.indices.length)throw Error('Unexpected layer');
  const tmp=new OffscreenCanvas(w,h).getContext('2d',{willReadFrequently:true});
  function copy(){
    const layer=old(...args);tmp.clearRect(0,0,w,h);tmp.drawImage(layer,0,0);
    return new Uint32Array(tmp.getImageData(0,0,w,h).data.buffer);
  }
  const all=copy();args[18]=null;const surface=copy();args[13]=null;const measured=copy();
  let changed=0,added=0,badColor=0;
  for(let k=0;k<all.length;k++)if((surface[k]>>>24)&&all[k]!==surface[k])changed++;
  const physical = s.pages ? new Uint32Array(s.pixels.length) : s.pixels;
  if (s.pages) {
    for (let p=0; p+1<s.pages.length; p++)
      for (let j=s.pages[p]; j<s.pages[p+1]; j++) physical[j]=p*256+s.pixels[j];
  }
  const out={};
  for(let i=0;i<s.indexes.length;i++){
    const k=physical[i],x=k%w,y=Math.floor(k/w);
    if(!(surface[k]>>>24)){
      const [r,g,b]=s.offsets,j=i*s.stride;
      if(all[k]!==((0xff000000|s.bytes[j+r]|s.bytes[j+g]<<8|s.bytes[j+b]<<16)>>>0))badColor++;
      added++;
    }
    if(x<w*.24||x>w*.76||y<h*.22||y>h*.78||measured[k]>>>24)continue;
    const key=surface[k]>>>24?'hidden':'free';
    out[key]??={x:x+box.x,y:y+box.y,id:s.indexes[i],bytes:Array.from(s.bytes.subarray(i*15,i*15+15))};
  }
  schedule();syncFrame(true);window.held17=s;
  return {...out,changed,added,badColor,requests:requests17,id:scene.lod.viewId};
}
async function verifyPick(p,width){
  const t=await p.evaluate(targets);
  assert(t.free&&t.hidden&&t.added>0&&!t.badColor&&!t.changed);
  for(const point of [t.free,t.hidden]){
    const start=offset+point.id*15;assert.deepEqual(point.bytes,Array.from(raw.subarray(start,start+15)));
  }
  async function check(point,shown){
    await p.mouse.click(point.x,point.y);
    const r=await p.evaluate(id=>({read:sampleReadout.includes(number.format(id+1)),selected:selected.size}),point.id);
    assert.deepEqual(r,{read:shown,selected:0});
  }
  await check(t.free,true);await check(t.hidden,false);
  for(const [id,point,shown] of [['surface-points',t.free,false],['lod-infer-hold',t.hidden,true]]){
    await p.focus('#'+id);await p.keyboard.down('Space');
    await p.waitForFunction(id=>heldControl===byId(id)&&!frame&&supportLegend.hidden,id);
    await check(point,shown);await p.keyboard.up('Space');await settled(p,-1,true);
    assert(await p.evaluate(t=>requests17===t.requests&&scene.lod.viewId===t.id&&held17===activeSamples(),t));
  }
  await p.evaluate(()=>{window.held17=null;});
  results.picks.push({width,...t,check:'visible, occluded, raw hold, inference hold, no new samples'});save();
  console.log('Pick',width,t.free.id,t.hidden.id,t.added);
}
async function test(browser){
  const p=await browser.newPage({offline:true,viewport:{width:2560,height:1440},deviceScaleFactor:1});
  p.setDefaultTimeout(90000);
  p.on('pageerror',e=>results.errors.push(String(e)));p.on('request',r=>{if(/^https?:/.test(r.url()))results.errors.push(r.url());});
  try{
    await p.goto(pathToFileURL(html).href);await p.waitForFunction(()=>scene?.info.points&&!editor.inputBusy());
    await p.evaluate(trace);
    await p.locator('#file').setInputFiles(pcd);
    await p.waitForFunction(()=>scene.info.points===10653336&&!editor.inputBusy());
    await p.selectOption('#field','rgb');
    await p.evaluate(()=>{view={yaw:.48,pitch:.73,zoom:4,panX:0,panY:0};pointSize.value=2.4;edl.value=.8;schedule();});
    await p.click('#surface-preview');await settled(p);
    await p.evaluate(()=>{if(!inferSupport.checked)inferSupport.click();if(!lodReconstruct.checked)lodReconstruct.click();});
    await p.click('#canvas-expand');await settled(p);
    for(const width of [2560,3840]){
      const height=width===2560?1440:2160;
      const take=async(name,act)=>{
        const prev=await p.evaluate(()=>captureMotion());
        await act();
        const done=await settled(p,prev,true);
        const r={done,...await p.evaluate(inspect,name)};
        assert.equal(r.sig.w,width);assert.equal(r.sig.h,height-176);
        assert.equal(r.sig.n,65000);assert.equal(r.sig.count,Math.min(r.sig.unique,r.sig.pages?Math.floor((8388608-65000*19-r.sig.pages)/20):311026));
        results.cases.push(r);save();r.times=summarize(r);save();
        console.log(width,name,r.kept||'-',r.times.lag,r.times.requests,r.times.first,r.times.complete);
        return r;
      };
      const a=await take('center',()=>width===2560?p.evaluate(()=>{sampleControl.click();byId('lod-refine').click();}):p.setViewportSize({width,height}));
      async function drag(dx){
        const rect=await p.locator('#canvas').boundingBox(),x=rect.x+rect.width/2,y=rect.y+rect.height/2;
        await p.mouse.move(x,y);await p.mouse.down({button:'middle'});
        await p.mouse.move(x+9*dx,y);await p.mouse.move(x+dx,y);await p.mouse.up({button:'middle'});
      }
      const b=await take('right',()=>drag(1));
      assert(Math.abs(b.sig.pose.panX*Math.min(width*.36,b.sig.h*.6)*4-1)<1e-6);
      if(!args.includes('--base'))assert(b.percent>=85);
      const back=await take('reverse',()=>drag(-1));
      assert.deepEqual(back.sig,a.sig);
      async function wheel(delta){
        await p.mouse.move(width/2,height/2);
        await p.mouse.wheel(0,delta);await p.mouse.wheel(0,delta);
      }
      const high=await take('zoom',()=>wheel(-160));
      assert(Math.abs(high.sig.pose.zoom-4*Math.exp(.48))<1e-8);
      const home=await take('unzoom',()=>wheel(160));
      assert.deepEqual(home.sig,a.sig);
      if(!args.includes('--quick'))await verifyPick(p,width);
      // The sender is outside the page. A blocking render must not pause
      // generation of subsequent inputs. Chrome may coalesce wheel deltas.
      if(width===3840&&args.includes('--burst')){
        results.bursts=[];
        for(const delta of [-20,20]){
          const before=await p.evaluate(()=>{captureMotion();return {zoom:view.zoom,id:scene.lod.viewId};});
          const n=12,target=before.zoom*Math.exp(-delta*n*.0015);
          await p.mouse.move(width/2,height/2);
          const start=performance.now(),sent=[];
          await Promise.all(Array.from({length:n},async(_,i)=>{
            await new Promise(resolve=>setTimeout(resolve,32*i));
            sent.push(performance.now()-start);
            await p.mouse.wheel(0,delta);
          }));
          await p.waitForFunction(z=>Math.abs(view.zoom-z)<1e-8,target,{timeout:20000});
          const done=await settled(p,before.id,true);
          const r={sent,delta,done,...await p.evaluate(inspect,'burst')};
          results.bursts.push(r);save();r.times=summarize(r);save();
          const wheels=r.events.filter(e=>e.event==='wheel');
          assert.equal(wheels.reduce((sum,e)=>sum+e.delta,0),delta*n);
          assert(Math.abs(r.sig.pose.zoom-target)<1e-8);
          console.log(width,'burst',delta,r.times.lag,r.times.requests,r.times.complete);
        }
      }
    }
    assert.deepEqual(results.errors,[]);results.complete=true;save();
  }catch(error){
    console.error(await p.evaluate(()=>[view,scene?.lod?.viewId,sampleNote.textContent,window.events17?.slice(-3)]).catch(()=>null));
    throw error;
  }finally{await p.close();}
}
(async()=>{
  const b=await chromium.launch({executablePath:env.CHROME_BIN,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  try{results.chrome=b.version();await test(b);}finally{await b.close();}
})().catch(e=>{save();console.error(e);process.exitCode=1});
