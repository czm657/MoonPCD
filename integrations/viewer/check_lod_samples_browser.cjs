'use strict';
// Offline optional integration. Uses real controls and viewport sizes, never overrides CSS.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const hash=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
const pcd=process.env.MOONPCD_AUTZEN;
if(!pcd){console.log('Skipped: set MOONPCD_AUTZEN to local Autzen.pcd');process.exit(0)}
const {chromium}=require('playwright-core');
const html=path.resolve(process.argv[2]||process.env.LOD_VIEWER||path.join(__dirname,'../../_build/moonpcd-viewer.html'));
const source=fs.readFileSync(pcd),offset=source.indexOf('DATA binary\n')+12;
assert.equal(hash(source),'d311a57d5cddb87b7dd2fef433dfab1b687fb1c7ea5b82082628495deab00e5e');
const out=process.env.SAMPLE_OUTPUT,base=process.argv.includes('--base'),state=process.argv.includes('--state');
if(out)fs.mkdirSync(out,{recursive:true});
const report={viewer:hash(fs.readFileSync(html)),views:{}},errors=[];
const save=()=>{if(out)fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report,null,2))};
const change=(p,zoom,pan=false)=>p.evaluate(({zoom,pan})=>{
  view={yaw:.48,pitch:.73,zoom,panX:pan ? .063 : 0,panY:pan ? -.034 : 0};
  pointSize.value=2.4;edl.value=.8;schedule();
},{zoom,pan});
async function settle(p,extra=false){
  await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  await p.waitForFunction(extra=>scene.lod?.kind==='ready'&&lod.currentView()&&!frame&&!gesture&&
    !scene.lod.preview&&!meshJob?.worker&&!inferJob?.worker&&!editor.inputBusy()&&
    scene.lod.width===canvas.clientWidth&&scene.lod.height===canvas.clientHeight&&
    (!extra||!!activeSamples()),extra,{timeout:100000});
}
async function open(browser){
  const p=await browser.newPage({offline:true,viewport:{width:2560,height:1440},deviceScaleFactor:1});
  p.setDefaultTimeout(90000);
  p.on('pageerror',e=>errors.push(String(e)));
  p.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())});
  await p.addInitScript(()=>{
    window.calls={pose:0,resident:0,pause:0,resume:0,drop:0,cancel:0,terminate:0,releases:0};
    const post=Worker.prototype.postMessage,stop=Worker.prototype.terminate;
    Worker.prototype.postMessage=function(m,...args){
      if(m?.camera&&m.id){calls.pose++;window.lodThread=this}
      if(m?.samplesOnly)calls.resident++;
      if(m?.pause)calls.pause++;
      if(m?.resume)calls.resume++;
      if(m?.dropSamples)calls.drop++;
      if(m?.cancel)calls.cancel++;
      return post.call(this,m,...args);
    };
    Worker.prototype.terminate=function(){if(this===window.lodThread)calls.terminate++;return stop.call(this)};
    const data=WebGL2RenderingContext.prototype.bufferData;
    WebGL2RenderingContext.prototype.bufferData=function(target,arg,...args){
      if(target===this.ARRAY_BUFFER&&arg===0)calls.releases++;
      return data.call(this,target,arg,...args);
    };
  });
  await p.goto(pathToFileURL(html).href);
  await p.waitForFunction(()=>scene?.info?.points&&!editor.inputBusy());
  await p.locator('#file').setInputFiles(path.resolve(pcd));
  await p.waitForFunction(()=>scene?.info.points===10653336&&!editor.inputBusy());
  await p.selectOption('#field','rgb');
  await change(p,4);
  await p.click('#surface-preview');await settle(p);
  if(!await p.isVisible('#lod-refine'))await p.click('#surface-adjust');
  await p.check('#lod-reconstruct');
  await p.click('#canvas-expand');await settle(p);
  assert.equal(await p.getAttribute('#canvas-expand','aria-pressed'),'true');
  assert.equal(await p.isChecked('#lod-refine'),false);
  if(!base){
    assert(!await p.isChecked('#lod-samples'));
    await p.check('#lod-samples');await settle(p);
    assert(await p.evaluate(()=>!activeSamples()&&!scene.lod.extraReadBytes));
  }
  await p.check('#lod-refine');await settle(p,!base);
  return p;
}
async function shot(p,name,enabled,probe=false){
  await settle(p,enabled);
  const item=await p.evaluate(async({enabled,probe})=>{
    const sha=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
    const {width:w,height:h,clientWidth:cw,clientHeight:ch}=canvas;
    const d=canvasPixelRatio(cw,ch),l=scene.lod;
    const fn=depthRenderer.draw;let args;
    depthRenderer.draw=(...v)=>{args=v;return fn(...v)};
    try{schedule();syncFrame(true)}finally{depthRenderer.draw=fn}
    const s=args[18],position=canvas.getBoundingClientRect();
    if(!!s!==enabled||args[10]||!args[16]||!args[12]||args[3]!==d)throw Error('Unexpected render layer');
    const tmp=document.createElement('canvas');tmp.width=w;tmp.height=h;
    const ctx=tmp.getContext('2d',{willReadFrequently:true});
    const grab=v=>{
      const image=fn(...v.slice(0,19));
      if(image.width!==w||image.height!==h||image.getContext('webgl2').getError())throw Error('Invalid GL');
      ctx.clearRect(0,0,w,h);ctx.drawImage(image,0,0);
      return new Uint32Array(ctx.getImageData(0,0,w,h).data.buffer);
    };
    // Read a copy. Frequent readback on the live context changes Chrome's
    // rendering backend and the antialiasing of the background grid.
    const actual=()=>{
      ctx.clearRect(0,0,w,h);ctx.drawImage(canvas,0,0);
      return new Uint32Array(ctx.getImageData(0,0,w,h).data.buffer);
    };
    const pixels=actual(),gl=grab(args);
    let covered=0;for(const color of gl)if(color>>>24)covered++;
    const meta={viewport:[innerWidth,innerHeight],expanded:document.documentElement.classList.contains('canvas-expanded'),
      size:[cw,ch],physical:[w,h],dpr:devicePixelRatio,d,pose:{...view},id:l.viewId,n:scene.points.length,
      read:l.extraReadBytes,ids:await sha(scene.info.indexes),bytes:await sha(scene.data),
      geometry:[l.meshTriangles,l.inferTriangles],covered,gl:await sha(gl),canvas:await sha(pixels),mainMs:l.viewMs,
      calls:{...calls},targets:{},count:s?.indexes.length||0,ms:s?.ms,resident:s?.resident};
    if(!s)return meta;
    const physical = s.pages ? new Uint32Array(s.pixels.length) : s.pixels;
    if (s.pages) {
      for (let p=0; p+1<s.pages.length; p++)
        for (let j=s.pages[p]; j<s.pages[p+1]; j++) physical[j]=p*256+s.pixels[j];
    }
    meta.rows=[await sha(s.indexes),await sha(s.bytes),await sha(physical)];
    meta.support=!!args[17];
    const v=args.slice();v[18]=null;
    const a=grab(v);v[13]=null;
    const mesh=probe&&args[13]?.indices.length?grab(v):null;
    if(probe&&args[17]){
      const alt=args.slice();alt[17]=false;
      const plain=grab(alt);
      let changed=0,wrong=0;
      for(let k=0;k<plain.length;k++)if(gl[k]!==plain[k]){
        changed++;
        if(!mesh||(mesh[k]>>>24)||!(a[k]>>>24))wrong++;
      }
      meta.bands={changed,wrong};
    }
    let prior=0,gain=0,changed=0,unexpected=0,visible=0,altered=0,outside=0,actualGain=0,partial=0;
    for(let i=0;i<gl.length;i++)if(a[i]>>>24){prior++;if(a[i]!==gl[i])changed++}
    const {indexes,offsets,bytes,stride}=s;
    for(let i=0;i<indexes.length;i++){
      const j=i*stride,k=physical[i];
      const x=(k%w)*cw/w, y=Math.floor(k/w)*ch/h;
      const target=probe&&Number.isInteger(x)&&Number.isInteger(y)&&x>cw*.2&&x<cw*.8&&y>ch*.18&&y<ch*.83;
      if(!(a[k]>>>24)){
        const color=((255<<24)|(bytes[j+offsets[2]]<<16)|(bytes[j+offsets[1]]<<8)|bytes[j+offsets[0]])>>>0;
        if(gl[k]!==color)unexpected++;
        if(pixels[k]===color)visible++;
        gain++;
      }
      if(target&&(!(a[k]>>>24)||(mesh&&!(mesh[k]>>>24)))){
        const role=a[k]>>>24?'hidden':'free';
        meta.targets[role]??={x:x+position.x,y:y+position.y,id:indexes[i],row:Array.from(bytes.subarray(j,j+stride))};
      }
    }
    // Compare the native on-screen 2D canvas at the same transform, including the grid.
    sampleControl.click();syncFrame(true);
    const before=actual();
    meta.outliers=[];
    for(let i=0;i<gl.length;i++)if(before[i]!==pixels[i]){
      if((a[i]||gl[i]===a[i])&&meta.outliers.length<16)meta.outliers.push([i%w,Math.floor(i/w),a[i],gl[i],before[i],pixels[i]]);
      if(a[i]>>>24)altered++;
      if(gl[i]===a[i])outside++;
      if(before[i]>>>24)partial++;else actualGain++;
    }
    if(d!==1){
      for(let i=0;i<physical.length;i++){
        const k=physical[i],x=Math.ceil((k%w)*cw/w),y=Math.ceil(Math.floor(k/w)*ch/h);
        if(x<cw*.1||x>cw*.9||y<ch*.1||y>ch*.9||(a[k]>>>24)||Math.floor(x*w/cw)+Math.floor(y*h/ch)*w!==k)continue;
        const role=pixels[k]===before[k]?'masked':'visible';
        meta.targets[role]??={x:x+position.x,y:y+position.y,id:indexes[i],row:Array.from(bytes.subarray(i*stride,(i+1)*stride))};
        if(meta.targets.masked&&meta.targets.visible)break;
      }
    }
    sampleControl.click();syncFrame(true);
    const replay=actual();
    let drift=0,first=-1;
    for(let i=0;i<replay.length;i++)if(replay[i]!==pixels[i]){drift++;if(first<0)first=i}
    Object.assign(meta,{drift,first,driftValues:[pixels[first],replay[first]],reuse:[activeSamples()===s,args[16]===lodGeometry.pointLayer]});
    Object.assign(meta,{gain,prior,changed,unexpected,visible,altered,outside,actualGain,partial,
      fractional:cw*d!==w||ch*d!==h});
    return meta;
  },{enabled,probe});
  report.views[name]=item;save();
  console.log(name,item.size,item.physical,item.d,item.covered,item.gain,item.visible,item.altered,item.ms);
  assert.equal(item.n,65000);
  assert(item.read<=15728640);
  if(enabled){
    assert.deepEqual(item.reuse,[true,true]);
    assert.equal(item.changed+item.unexpected+item.altered+item.drift+item.outside,0);
    assert.equal(item.gain,item.covered-item.prior);
    if(item.fractional)assert(item.partial===0&&item.actualGain>0&&item.visible>=item.actualGain*.99);
    else assert(item.gain>0&&item.visible>item.gain*.99);
    for(const t of Object.values(item.targets)){
      const i=offset+t.id*15;
      assert.deepEqual(t.row,Array.from(source.subarray(i,i+15)));
    }
  }
  if(out&&item.dpr===1)await p.screenshot({path:path.join(out,name+'.png'),timeout:90000});
  return item;
}
async function pair(p,name,probe=false){
  if(base)return shot(p,name,false);
  const on=await shot(p,name,true,probe);
  await p.uncheck('#lod-samples');
  const off=await shot(p,name+'-off',false);
  for(const k of ['ids','bytes','size','id','pose','geometry','read'])assert.deepEqual(on[k],off[k],k);
  assert.equal(on.calls.pose,off.calls.pose);
  assert.equal(on.prior,off.covered);
  await p.check('#lod-samples');await settle(p,true);
  return on;
}
async function views(p){
  await pair(p,'angle',true);
  await change(p,4,true);await pair(p,'pan');
  await p.setViewportSize({width:3840,height:2160});await change(p,8);
  await pair(p,'steep',true);
}
async function ratioTest(p){
  const cdp=await p.context().newCDPSession(p);
  await p.check('#lod-support');await settle(p,true);
  async function clickTargets(m){
    for(const role of ['visible','masked']){
      const t=m.targets[role];assert(t);
      assert.deepEqual(await p.evaluate(()=>[devicePixelRatio,scene.lod.sampleRatio,canvas.width,canvas.height]),
        [m.dpr,m.d,...m.physical]);
      await p.mouse.click(t.x,t.y);
      const result=await p.evaluate(id=>({right:sampleReadout.includes(number.format(id+1)),selected:selected.size}),t.id);
      assert.deepEqual(result,{right:role==='visible',selected:0});
    }
    m.clicked=true;
  }
  const initial=await p.evaluate(()=>({id:scene.lod.viewId,reads:calls.pose,css:[canvas.clientWidth,canvas.clientHeight]}));
  for(const dpr of [2,1]){
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:2560,height:1440,deviceScaleFactor:dpr,mobile:false});
    await p.waitForFunction(d=>devicePixelRatio===d&&activeSamples()?.resident&&canvas.width===Math.round(canvas.clientWidth*
      canvasPixelRatio(canvas.clientWidth,canvas.clientHeight))&&scene.lod.sampleRatio===canvasPixelRatio(canvas.clientWidth,canvas.clientHeight),dpr);
    const m=await shot(p,'dpr'+dpr,true,true);
    assert(m.support&&m.bands.changed>0&&!m.bands.wrong);
    assert.equal(m.id,initial.id);assert.equal(m.calls.pose,initial.reads);
    assert.deepEqual(m.size,initial.css);
    assert(m.physical[0]*m.physical[1]<=3840*2160);
    if(dpr===2){
      await clickTargets(m);
      if(out)fs.writeFileSync(path.join(out,'dpr2.png'),Buffer.from((await cdp.send('Page.captureScreenshot')).data,'base64'));
    }
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  const old=await p.evaluate(()=>{window.older=scene.lod;return older.viewId});
  await p.setViewportSize({width:2560,height:1510});
  const h=await shot(p,'height',true);
  assert(h.size[0]===initial.css[0]&&h.size[1]!==initial.css[1]&&h.id!==old);
  assert(await p.evaluate(()=>!older.realSamples&&!older.sampleRatio));
  await p.setViewportSize({width:4320,height:1510});
  const w=await shot(p,'capped',true,true);
  assert(w.support&&!w.bands.wrong&&Boolean(w.bands.changed)===Boolean(w.geometry[1]));
  assert(w.size[1]===h.size[1]&&w.size[0]!==h.size[0]&&w.id!==h.id&&w.d<1&&w.physical[0]===4096);
  await clickTargets(w);
  await p.setViewportSize({width:3840,height:2480});
  const max=await shot(p,'area',true);
  assert(max.d<1&&max.physical[0]*max.physical[1]<=3840*2160);
  // Simulate failure of the optional texture upload. Leave the viewer and the source file intact.
  report.maskFailure=await p.evaluate(()=>{
    const proto=WebGL2RenderingContext.prototype,upload=proto.texImage2D,get=proto.getError;
    let fail=false;
    proto.texImage2D=function(...args){if(args[2]===this.ALPHA){fail=true;return}return upload.apply(this,args)};
    proto.getError=function(){if(fail){fail=false;return this.OUT_OF_MEMORY}return get.call(this)};
    try{schedule();syncFrame(true)}
    finally{proto.texImage2D=upload;proto.getError=get}
    return {skipped:scene.lod.realSamples===null,n:scene.points.length,mode:renderMode.value,
      note:scene.lod.sampleError,released:!activeSamples()};
  });
  assert.deepEqual(report.maskFailure,{skipped:true,n:65000,mode:'depth',note:'无法核对可见像素，已跳过附加实测点。',released:true});
}
async function faultTest(p){
  await p.check('#lod-support');await settle(p,true);
  report.bufferFailure=await p.evaluate(()=>{
    const {indexes,pages}=activeSamples(), n=indexes.length;
    const proto=WebGL2RenderingContext.prototype,put=proto.bufferData,get=proto.getError;
    let fail=false,refused=0;
    depthRenderer.releaseSamples();
    proto.bufferData=function(target,data,...args){
      if(pages ? data instanceof Uint16Array&&data.length===3*n : data instanceof Uint32Array&&data.length===2*n){fail=true;refused++;return}
      return put.call(this,target,data,...args);
    };
    proto.getError=function(){if(fail){fail=false;return this.OUT_OF_MEMORY}return get.call(this)};
    try{schedule();syncFrame(true)}
    finally{proto.bufferData=put;proto.getError=get}
    return {refused,empty:scene.lod.realSamples===null&&!activeSamples(),note:sampleNote.textContent,
      main:scene.points.length,mode:renderMode.value,mesh:meshControl.checked,infer:inferControl.checked,
      bands:!supportLegend.hidden};
  });
  assert.deepEqual(report.bufferFailure,{refused:1,empty:true,note:'附加点绘制失败，已保留主点和曲面。',
    main:65000,mode:'depth',mesh:true,infer:true,bands:true});save();
  await change(p,4,true);await settle(p,true);
  await p.evaluate(()=>{window.older=scene.lod});
  let installed=0;
  for(const w of p.workers())if(await w.evaluate(()=>{
    if(typeof lodRealSamples!=='function')return false;
    const slice=File.prototype.slice;
    File.prototype.slice=function(...args){
      const b=slice.apply(this,args);
      if(b.size===15){File.prototype.slice=slice;return new Blob([new Uint8Array(b.size)])}
      return b;
    };
    return true;
  }))installed++;
  assert.equal(installed,1);
  await change(p,4);await settle(p);
  report.validationFailure=await p.evaluate(()=>({empty:!activeSamples()&&!older.realSamples&&!older.sampleRatio&&
    !scene.lod.realSamples&&!scene.lod.added,warning:scene.lod.warning,note:sampleNote.textContent,
    refine:byId('lod-refine').checked,main:scene.points.length,read:scene.lod.extraReadBytes}));
  const v=report.validationFailure;
  assert(v.empty&&!v.refine&&v.warning.includes('原文件记录已变化')&&v.note.includes('已清除')&&v.main>0,JSON.stringify(v));
  save();
}
async function releaseTest(p){
  // Observe posts within the actual pointerup event, independent of timer jitter.
  await p.evaluate(()=>{
    window.actions=[];
    canvas.addEventListener('pointerup',()=>{
      window.beforePost=calls.pose;window.priorOwner=scene.lod;
    },true);
    canvas.addEventListener('pointerup',()=>{
      actions.push({posts:calls.pose-beforePost,cleared:!priorOwner.realSamples&&!priorOwner.sampleRatio,
        hidden:!activeSamples(),pan:view.panX});
      delete window.priorOwner;
    });
  });
  report.release=[];
  for(const x of [1230,1200]){
    await p.mouse.move(x===1200?1230:1200,720);
    await p.mouse.down({button:'middle'});await p.mouse.move(x,720,{steps:3});
    assert(await p.evaluate(()=>gesture?.moved&&!activeSamples()));
    await p.mouse.up({button:'middle'});await settle(p,true);
    const entry=await p.evaluate(()=>({...actions.at(-1),n:scene.points.length,
      extra:activeSamples().indexes.length,resident:activeSamples().resident,read:scene.lod.extraReadBytes}));
    report.release.push(entry);save();
    assert(entry.posts===1&&entry.cleared&&entry.hidden&&entry.n===65000&&entry.extra>0&&!entry.resident);
    assert(entry.read>960&&entry.read<15728640&&Boolean(entry.pan)===(x===1230));
  }
}
async function lifecycle(p){
  if(process.argv.includes('--release'))return releaseTest(p);
  if(process.argv.includes('--fault'))return faultTest(p);
  if(process.argv.includes('--ratio'))return ratioTest(p);
  const m=await shot(p,'pick',true,true);
  const {free,hidden}=m.targets;
  assert(free&&hidden);
  const click=async(t,shown)=>{
    await p.mouse.click(t.x,t.y);
    const result=await p.evaluate(id=>({id:sampleReadout.includes(number.format(id+1)),text:sampleReadout,n:selected.size}),t.id);
    assert(result.n===0&&result.id===shown,JSON.stringify({t,shown,result}));
    return result;
  };
  report.picks=[await click(free,true),await click(hidden,false)];
  await p.check('#lod-support');await settle(p,true);
  const support=await shot(p,'support',true,true);
  for(const k of ['id','ids','bytes','geometry','rows','gain','covered'])assert.deepEqual(support[k],m[k],k);
  assert(support.support&&support.bands.changed>0&&!support.bands.wrong&&support.gl!==m.gl);
  assert(await p.evaluate(()=>!supportLegend.hidden));
  report.picks.push(await click(free,true),await click(hidden,false));
  for(const [button,target,shown] of [['surface-points',free,false],['lod-infer-hold',hidden,true]]){
    await p.focus('#'+button);await p.keyboard.down('Space');
    await p.waitForFunction(id=>heldControl===byId(id)&&!frame,button);
    assert(await p.evaluate(()=>supportLegend.hidden));
    report.picks.push(await click(target,shown));
    assert(await p.evaluate(id=>heldControl===byId(id),button));
    await p.keyboard.up('Space');await settle(p,true);
    assert(await p.evaluate(()=>!supportLegend.hidden));
  }
  await p.uncheck('#lod-support');await settle(p,true);
  const target=await p.evaluate(()=>{
    const w=canvas.clientWidth,h=canvas.clientHeight,r=canvas.getBoundingClientRect();
    const box=()=>{
      select(.55*w,.55*h,{startX:.45*w,startY:.45*h},'replace');
      const ids=Array.from(selected,i=>scene.info.indexes[i]);
      selected.clear();showSelection();schedule();return ids;
    };
    const a=box();
    sampleControl.click();syncFrame(true);
    if(!a.length||JSON.stringify(a)!==JSON.stringify(box()))throw Error('Box selection changed');
    sampleControl.click();syncFrame(true);
    for(const point of scene.points){
      const x=Math.floor(point.sx),y=Math.floor(point.sy);
      if(x<w*.3||x>w*.7||y<h*.3||y>h*.7)continue;
      if(depthRenderer.pick(x,y,w,h,.01)===point.i)return {x:x+r.x,y:y+r.y,id:scene.info.indexes[point.i],box:a.length};
    }
  });
  await p.mouse.click(target.x,target.y);
  assert.deepEqual(await p.evaluate(()=>Array.from(selected,i=>scene.info.indexes[i])),[target.id]);
  report.primary=target;
  await p.click('#canvas-panel');await p.click('#clear');await p.click('#canvas-panel');await settle(p,true);
  await p.evaluate(()=>{window.older=scene.lod});
  await p.click('#canvas-panel');await p.fill('#point-number',String(free.id+1));
  await p.click('#point-focus');
  await p.waitForFunction(()=>detailBack?.record&&!pendingFocus&&lod.currentView(),null,{timeout:20000});
  await settle(p,true);
  report.focus=await p.evaluate(()=>{
    const w=canvas.clientWidth,h=canvas.clientHeight,{sx,sy}=projection(w,h)(detailBack.coord);
    return {id:detailBack.index,bytes:Array.from(new Uint8Array(detailBack.record.buffer)),
      distance:Math.hypot(sx-w*.5,sy-h*.5),selected:selected.size,n:scene.points.length,
      cleared:!older.realSamples&&!older.sampleRatio,idChanged:older.viewId!==scene.lod.viewId,
      newCount:activeSamples().indexes.length,read:scene.lod.extraReadBytes};
  });
  const f=report.focus;
  assert(f.id===free.id&&f.distance<.01&&f.n===65000&&!f.selected&&f.cleared&&f.idChanged&&f.read<=15728640);
  assert.deepEqual(f.bytes,free.row);save();
  await p.click('#canvas-panel');await p.click('#detail-focus');await settle(p,true);
  const back=await shot(p,'return',true);
  for(const k of ['ids','bytes','pose','geometry','rows','gl','canvas'])assert.deepEqual(back[k],m[k],k);
  save();
  await p.click('#canvas-expand');await settle(p);
  assert(await p.evaluate(()=>!activeSamples()&&!scene.lod.realSamples&&!scene.lod.sampleRatio));
  await p.click('#view-bookmark');
  const [dl]=await Promise.all([p.waitForEvent('download'),p.click('#bookmark-save')]);
  const mark=JSON.parse(fs.readFileSync(await dl.path(),'utf8'));
  await p.click('#bookmark-close');
  await p.click('#canvas-expand');await settle(p,true);
  await p.evaluate(()=>{window.older=scene.lod});
  await p.click('#view-bookmark');
  await p.locator('#bookmark-file').setInputFiles([800,960].map(width=>({name:'view-'+width+'.json',mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify({...mark,width,height:520}))})));
  await p.click('#bookmark-load');
  await p.waitForFunction(()=>!byId('bookmark-dialog').open&&canvas.clientWidth===800&&canvas.clientHeight===520);
  await settle(p);
  assert(await p.evaluate(()=>!older.realSamples&&!activeSamples()&&!scene.lod.realSamples&&!scene.lod.sampleRatio));
  report.fixed=await shot(p,'fixed',false);
  await p.click('#bookmark-next');await settle(p);
  assert(await p.evaluate(()=>canvas.clientWidth===960&&!activeSamples()&&!scene.lod.realSamples&&!scene.lod.sampleRatio));
  report.next=await shot(p,'next',false);
  await p.click('#bookmark-prev');await settle(p);
  assert(await p.evaluate(()=>canvas.clientWidth===800&&!activeSamples()&&!scene.lod.realSamples&&!scene.lod.sampleRatio));
  const prev=await shot(p,'prev',false);
  assert.equal(prev.ids,report.fixed.ids);
  await p.click('#bookmark-undo');await settle(p,true);
  await p.setViewportSize({width:800,height:520});await settle(p);
  assert(await p.evaluate(()=>!document.documentElement.classList.contains('canvas-expanded')&&!activeSamples()&&
    !scene.lod.realSamples&&!scene.lod.sampleRatio&&devicePixelRatio===1));
  report.small=await p.evaluate(()=>[canvas.width,canvas.height,scene.lod.viewId]);
  await p.setViewportSize({width:2560,height:1440});await p.click('#canvas-expand');await settle(p,true);
  await pauseTest(p);
}
async function pauseTest(p){
  // A settled overlay has a live upload. Pausing releases it even before another draw.
  const info=await p.evaluate(()=>{window.older=scene.lod;return {...calls}});
  await p.click('#surface-preview');
  await p.waitForFunction(()=>!scene.lod&&!byId('lod-release').hidden&&!frame);
  report.park=await p.evaluate(()=>({empty:!older.realSamples&&!older.sampleRatio,checked:sampleControl.checked,...calls}));
  assert(report.park.empty&&!report.park.checked&&report.park.pause===info.pause+1&&report.park.releases>info.releases);
  await p.check('#lod-enable');await settle(p);
  report.resume=await p.evaluate(()=>({reused:scene.lod.reused,bytes:scene.lod.readBytes,extra:scene.lod.extraReadBytes,
    samples:!!scene.lod.realSamples,refine:byId('lod-refine').checked}));
  assert(report.resume.reused&&!report.resume.refine&&!report.resume.extra&&!report.resume.samples&&report.resume.bytes===offset+45);
  await p.check('#lod-samples');
  // Pause after receipt of the primary view, before the secondary message.
  await p.evaluate(()=>{
    const thread=window.lodThread;
    window.arrivals=0;
    const received=e=>{
      if(e.data.kind==='samples')window.arrivals++;
      if(e.data.kind!=='view'||!e.data.camera.sampleRatio)return;
      window.parkedOwner=scene.lod;
      if(parkedOwner.realSamples||!parkedOwner.sampleRatio)throw Error('Expected pending overlay');
      lodEnabled.click();
    };
    thread.addEventListener('message',received);
  });
  await p.check('#lod-refine');
  await p.waitForFunction(()=>window.parkedOwner&&!scene.lod&&!byId('lod-release').hidden);
  const start=Date.now();
  await p.waitForFunction(()=>calls.terminate>0&&byId('lod-release').hidden,null,{timeout:30000});
  report.expire=await p.evaluate(()=>({empty:!parkedOwner.realSamples&&!parkedOwner.sampleRatio,arrivals,...calls}));
  report.expire.ms=Date.now()-start;
  assert(report.expire.empty&&report.expire.drop>info.drop&&report.expire.arrivals===0&&report.expire.ms>=13000);
  save();
}
async function main(){
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'C:/Program Files/Google/Chrome/Application/chrome.exe',
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  let p;
  try{
    p=await open(browser);
    if(state)await lifecycle(p);
    else await views(p);
    assert.deepEqual(errors,[]);save();
    if(!out)console.log(JSON.stringify(report));
  }catch(e){
    if(p)console.error(await p.evaluate(()=>[view,scene?.lod?.camera,scene?.lod?.kind,scene?.lod?.preview,
      scene?.lod?.sampleRatio,byId('lod-sample-note')?.textContent,calls]).catch(()=>null));
    console.error(errors);throw e;
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
