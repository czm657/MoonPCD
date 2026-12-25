'use strict';
// Synthetic File objects only. Use a native expanded canvas so the active
// sample layer and both kinds of bookmark rejection are observable together.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright-core');
const {make,sha}=require('./check_packedrgb.cjs');
const html=path.resolve(process.env.LOD_VIEWER||path.join(__dirname,'../../_build/moonpcd-viewer.html'));
const out=process.env.WIDECOLOR_OUT, viewport={width:2304,height:1600};
const report={viewer:sha(fs.readFileSync(html)),errors:[]};
const spec=type=>({type,name:'rgb',reps:9,noCount:true});
const item=(m,i)=>({name:i+'.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(m))});
function record(){
  if(out)fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report,null,2));
}
async function expected(type,n){
  const q=make(spec(type)),chunk=4*1024*1024,parts=[],ranges=[];
  parts.push(sha(Buffer.from(JSON.stringify([q.file.size,q.n,q.stride,n.magnitude,...n.center,n.span]))));
  for(let i=0;i<q.file.size;i+=chunk){
    const bytes=Buffer.from(await q.file.slice(i,i+chunk).arrayBuffer());
    parts.push(sha(bytes));ranges.push([i,bytes.length]);
  }
  return {file:sha(Buffer.from(parts.join(''),'hex')),ranges};
}
async function idle(p,extra=true){
  await p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
  await p.waitForFunction(extra=>!frame&&!gesture&&!editor.inputBusy()&&lod.currentView()&&!scene.lod.preview&&
    !meshJob?.worker&&!inferJob?.worker&&scene.lod.width===canvas.clientWidth&&scene.lod.height===canvas.clientHeight&&
    !!activeSamples()===extra,extra);
}
async function snap(p,q,extra=true){
  await idle(p,extra);
  return p.evaluate(async q=>{
    const hash=async a=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',a)),
      b=>b.toString(16).padStart(2,'0')).join('');
    const ids=scene.info.indexes,s=activeSamples(),seen=new Set();
    if(ids.length>65000||!ids.length||(s&&!s.indexes.length)||scene.lod.extraReadBytes>16*1024*1024)
      throw Error('unexpected point or I/O budget');
    const check=(indexes,bytes)=>{
      const raw=new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      if(raw.length!==indexes.length*q.stride)throw Error('row count mismatch');
      for(let i=0;i<indexes.length;i++){
        const id=indexes[i],src=id%q.size*q.stride;
        if(id>=q.n||seen.has(id))throw Error('duplicate or out-of-range ID '+id);
        seen.add(id);
        for(let j=0;j<q.stride;j++)if(raw[i*q.stride+j]!==q.block[src+j])throw Error('changed record '+id);
      }
    };
    check(ids,scene.data);if(s)check(s.indexes,s.bytes);
    return {
      pose:[view.yaw,view.pitch,view.zoom,view.panX,view.panY],
      screen:[canvas.clientWidth,canvas.clientHeight,canvas.width,canvas.height],
      settings:[Number(pointSize.value),byId('lod-refine').checked,sampleControl.checked],
      main:[ids.length,await hash(ids),await hash(scene.data)],
      samples:s?[s.indexes.length,await hash(s.indexes),await hash(s.bytes),await hash(s.pixels),s.pages?await hash(s.pages):null]:null,
      readonly:!editor.source(),editHidden:byId('edit-bar').hidden,
      fixed:canvas.parentElement.classList.contains('bookmark-frame')
    };
  },q);
}
async function open(p,type,q,extra=true){
  await p.evaluate(q=>{
    window.previous=scene;
    const dt=new DataTransfer();
    dt.items.add(new File([q.file],'same.pcd',{lastModified:123456789}));
    byId('file').files=dt.files;byId('file').dispatchEvent(new Event('change'));
  },q);
  await p.waitForFunction(()=>!editor.inputBusy()&&(previous!==scene||!byId('notice').hidden));
  const info=await p.evaluate(()=>{
    delete window.previous;
    if(!byId('notice').hidden)throw Error(byId('notice').textContent);
    const source=typeof viewerSource==='function'?viewerSource():editor.source();
    if(window.releaseView){
      // Deliver a stale F32 result only after the new U32 File has opened.
      window.releaseView();window.restoredAfterSwitch=true;
    }
    if(!(source instanceof File)||scene.lod||activeSamples()||sampleControl.checked||!byId('bookmark-undo').hidden||
        !byId('bookmark-nav').hidden||byId('bookmark-position').textContent!=='')
      throw Error('stale file, bookmark or samples');
    view={yaw:0,pitch:Math.PI/2,zoom:4,panX:0,panY:0};pointSize.value=2.4;edl.value=0;schedule();
    return {name:source.name,mtime:source.lastModified,size:source.size,normal:scene.normal};
  });
  if(!await p.evaluate(()=>document.documentElement.classList.contains('canvas-expanded')))await p.click('#canvas-expand');
  await p.check('#lod-enable');await idle(p,false);
  assert(!await p.evaluate(()=>scene.lod.reused));
  if(extra){await p.check('#lod-samples');await idle(p,false)}
  await p.check('#lod-refine');await idle(p,extra);
  const reference=await snap(p,q,extra);
  assert.equal(reference.readonly,type==='F');assert.equal(reference.editHidden,type==='F');
  assert(!reference.fixed&&reference.screen[2]*reference.screen[3]<=3840*2160);
  assert.deepEqual(reference.settings,[2.4,true,extra]);
  return {info,reference,read:await p.evaluate(()=>scene.lod.extraReadBytes)};
}
async function dialog(p){
  await p.click('#view-bookmark');
  await p.evaluate(()=>{window.scans=[]});
}
async function save(p,ref){
  await dialog(p);
  const [download]=await Promise.all([p.waitForEvent('download'),p.click('#bookmark-save')]);
  const text=fs.readFileSync(await download.path(),'utf8'),a=JSON.parse(text);
  assert(text.length<=1024&&!text.includes('.pcd'));
  assert(a.moonpcd===2&&a.samples&&a.refine&&a.file===ref.file);
  assert.deepEqual(await p.evaluate(()=>scans),ref.ranges);
  await p.click('#bookmark-close');
  return a;
}
async function drop(p,list,target='canvas'){
  const raw=typeof list==='string'?[fs.readFileSync(list,'utf8')]:list.map(m=>m===null?null:JSON.stringify(m));
  return p.evaluate(({raw,target})=>{
    window.scans=[];
    const source=viewerSource(),dataTransfer=new DataTransfer();
    raw.forEach((s,i)=>dataTransfer.items.add(s===null?source:new File([s],i+'.json')));
    const accepted=byId(target).dispatchEvent(new DragEvent('drop',{dataTransfer,bubbles:true,cancelable:true}));
    if(viewerSource()!==source||scans.length)throw Error('Drop changed or read the original File');
    return {accepted,open:byId('bookmark-dialog').open,count:byId('bookmark-file').files.length};
  },{raw,target});
}
async function load(p,list,ranges,reject,drag=false){
  if(drag)assert.deepEqual(await drop(p,list),{accepted:false,open:true,count:typeof list==='string'?1:list.length});
  else{
    await dialog(p);
    await p.locator('#bookmark-file').setInputFiles(typeof list==='string'?list:list.map(item));
  }
  await p.click('#bookmark-load');
  await p.waitForFunction(()=>!byId('bookmark-dialog').open||!byId('bookmark-save').disabled);
  const message=await p.textContent('#bookmark-message');
  assert.equal(await p.isVisible('#bookmark-dialog'),!!reject,message);
  assert.deepEqual(await p.evaluate(()=>scans),ranges);
  if(reject){
    assert.match(message,reject);
    await p.click('#bookmark-close');
    return message;
  }
}
async function ordered(p,type,marks,ranges){
  const save='#bookmark-save-group';
  if(type==='F'){
    // The browser may ignore a download request. Suppress the default
    // action for one attempt only, then verify the same group can be saved.
    let downloaded=false;
    const track=()=>{downloaded=true};
    p.on('download',track);
    await dialog(p);
    await p.evaluate(()=>{
      const cancel=e=>{
        if(e.target.download!=='MoonPCD-views.json')return;
        e.preventDefault();
        window.declinedGroup=true;
      };
      const dispatch=HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click=function(){
        HTMLAnchorElement.prototype.click=dispatch;
        this.addEventListener('click',cancel,{once:true});
        return dispatch.call(this);
      };
    });
    await p.click(save);
    await p.waitForFunction(()=>window.declinedGroup&&!byId('bookmark-save-group').disabled);
    assert.match(await p.textContent('#bookmark-message'),/已请求/);
    await p.click('#bookmark-close');
    await at(p,1);
    p.off('download',track);assert(!downloaded);
    assert.deepEqual(await p.evaluate(()=>scans),ranges);
  }
  await dialog(p);
  assert(await p.isVisible(save)&&await p.isHidden('#bookmark-load'));
  const [dl]=await Promise.all([p.waitForEvent('download'),p.click(save)]);
  assert.equal(dl.suggestedFilename(),'MoonPCD-views.json');
  const raw=fs.readFileSync(await dl.path());
  assert(raw.length<=17*1024&&!raw.includes('.pcd'));
  assert.deepEqual(JSON.parse(raw),marks);
  assert.deepEqual(await p.evaluate(()=>scans),ranges);
  if(out)fs.writeFileSync(path.join(out,type+'-views.json'),raw);
  await p.click('#bookmark-close');
  return {bytes:raw.length,hash:sha(raw),count:marks.length,declined:type==='F',data:JSON.parse(raw)};
}
// Track only actual camera requests. Hold one final worker reply while the
// UI remains live, including the interim preview and asynchronous samples.
async function instrument(p){
  await p.evaluate(()=>{
    window.sentViews=[];
    const post=Worker.prototype.postMessage;
    Worker.prototype.postMessage=function(m,...args){
      if(m.id&&m.camera){
        sentViews.push(m.camera.view.panX);
        if(window.holdView){
          window.holdView=false;
          const receive=this.onmessage;
          this.onmessage=e=>{
            if(e.data.id!==m.id||e.data.kind!=='view')return receive.call(this,e);
            this.onmessage=receive;
            window.releaseView=()=>{window.releaseView=null;receive.call(this,e)};
          };
        }
      }
      return post.call(this,m,...args);
    };
  });
}
async function burst(p,n){
  await p.evaluate(n=>{
    for(let i=0;i<Math.abs(n);i++){
      const e=new KeyboardEvent('keydown',{bubbles:true,cancelable:true,key:n>0?'ArrowRight':'ArrowLeft',
        shiftKey:document.activeElement===canvas,repeat:i>0});
      if(document.activeElement.dispatchEvent(e))throw Error('missed bookmark key');
    }
  },n);
}
async function at(p,n){
  await p.waitForFunction(n=>byId('bookmark-position').textContent.startsWith('书签 '+n+'/6'),n);
  await idle(p);
}
async function pending(p){
  await p.focus('#canvas');
  await p.evaluate(()=>{window.sentViews=[];window.holdView=true});
  await p.keyboard.press('Shift+ArrowRight');
  await p.waitForFunction(()=>!!window.releaseView);
  await burst(p,4);
  await p.waitForTimeout(150);
  assert.match(await p.textContent('#bookmark-position'),/待切 6\/6/);
  assert.deepEqual(await p.evaluate(()=>sentViews),[-.02]);
}
async function baseline(browser,file){
  const b=await browser.newPage({offline:true,viewport,deviceScaleFactor:1});
  try{
    await b.goto(pathToFileURL(file).href);
    await b.waitForFunction(()=>scene?.info&&!editor.inputBusy());
    const q=await b.evaluateHandle(make,spec('U'));
    const {reference}=await open(b,'U',q,false);
    await b.evaluate(()=>{view={...view,panX:.02};schedule()});
    report.baseline={viewer:sha(fs.readFileSync(file)),reference,initial:await snap(b,q,false)};
    record();
  }finally{await b.close()}
}
async function run(p,type){
  const q=await p.evaluateHandle(make,spec(type)),r=report[type]=await open(p,type,q);
  const ref=await expected(type,r.info.normal),a=r.mark=await save(p,ref);
  r.scans=ref.ranges;
  assert.deepEqual([a.width,a.height,a.pixelWidth,a.pixelHeight],r.reference.screen);
  console.log(type,r.reference.screen,r.reference.main[0],r.reference.samples[0],a.file.slice(0,12));
  record();
  await p.evaluate(()=>{view={...view,panX:.02};schedule()});
  const initial=r.initial=await snap(p,q);
  assert.notDeepEqual(initial.pose,r.reference.pose);
  if(type==='U'){
    assert(await p.evaluate(()=>window.restoredAfterSwitch&&!!editor.source()&&!byId('edit-bar').hidden));
    r.staleRejected=true;
    if(report.baseline)for(const name of ['reference','initial'])for(const key of ['pose','screen','main'])
      assert.deepEqual(r[name][key],report.baseline[name][key],name+' '+key);
  }
  const marks=[0,-.02,.01,-.01,.015,.02].map(panX=>({...a,panX}));
  r.rejected={};
  const refuse={accepted:false,open:false,count:0};
  for(const list of [[null,marks],[a,null]]){
    assert.deepEqual(await drop(p,list),refuse);
    assert.match(await p.textContent('#notice'),/打开 PCD.*单独/);
    assert.deepEqual(await drop(p,list,'before-file'),refuse);
  }
  assert.deepEqual(await drop(p,[null],'before-file'),{...refuse,accepted:true});
  assert.deepEqual(await snap(p,q),initial);
  if(type==='U'){
    assert.deepEqual(r.info,report.F.info);
    assert.notEqual(a.file,report.F.mark.file);
    // Use the U canvas dimensions to reach identity validation even when
    // the read-only file has a different toolbar height.
    r.rejected.wrongFile=await load(p,[{...a,file:report.F.mark.file}],ref.ranges,/内容或坐标基准不符/);
    r.rejected.oldGroup=await load(p,[report.F.group.data],[],/需画布/);
    r.rejected.typedGroup=await load(p,[marks.map(m=>({...m,file:report.F.mark.file}))],ref.ranges,/内容或坐标基准不符/);
  }else{
    // Fail the last part of the original File only, leaving the private
    // decoder view readable. A partial scan must never authorize a replay.
    await p.evaluate(offset=>{window.failAt=offset},ref.ranges.at(-1)[0]);
    r.rejected.lastChunk=await load(p,[a],ref.ranges,/无法核对/);
    await p.evaluate(()=>{delete window.failAt});
    if(process.env.JOURNEY_GROUP){
      r.rejected.otherCloud=await load(p,process.env.JOURNEY_GROUP,ref.ranges,/内容或坐标基准不符/);
      r.rejected.droppedCloud=await load(p,process.env.JOURNEY_GROUP,ref.ranges,/内容或坐标基准不符/,true);
    }
  }
  r.rejected.buffer=await load(p,[{...a,pixelWidth:a.pixelWidth+1}],[],/物理像素/);
  r.rejected.mixed=await load(p,[marks,a],[],/单独/);
  r.rejected.lastSize=await load(p,[[...marks.slice(0,-1),{...marks.at(-1),pixelHeight:a.pixelHeight+1}]],[],/第 6.*物理像素/);
  r.rejected.dropSize=await load(p,[[...marks.slice(0,-1),{...marks.at(-1),pixelHeight:a.pixelHeight+1}]],[],/第 6.*物理像素/,true);
  await p.uncheck('#lod-samples');await idle(p,false);
  r.rejected.switch=await load(p,[a],[],/请手动勾选/);
  r.rejected.groupSwitch=await load(p,[marks],[],/请手动勾选/);
  r.rejected.dropSwitch=await load(p,[marks],[],/请手动勾选/,true);
  assert(await p.evaluate(()=>!sampleControl.checked&&!activeSamples()&&byId('bookmark-undo').hidden));
  await p.check('#lod-samples');
  assert.deepEqual(await snap(p,q),initial);
  await load(p,[marks],ref.ranges,null,true);
  r.dropped=await snap(p,q);
  assert.deepEqual(r.dropped,r.reference);
  await p.click('#bookmark-undo');assert.deepEqual(await snap(p,q),initial);
  console.log(type,'original File, mixed drops, v2 checks, ordered drop and undo passed');
  await load(p,marks,ref.ranges);
  await at(p,1);
  r.group=await ordered(p,type,marks,ref.ranges);
  await p.click('#bookmark-undo');assert.deepEqual(await snap(p,q),initial);
  await load(p,out?path.join(out,type+'-views.json'):[r.group.data],ref.ranges);
  r.recalled=await snap(p,q);assert.deepEqual(r.recalled,r.reference);
  await p.click('#bookmark-next');
  const next=await snap(p,q);assert.equal(next.pose[3],-.02);
  await p.click('#bookmark-prev');assert.deepEqual(await snap(p,q),r.reference);
  await pending(p);
  if(out)await p.locator('#bookmark-nav').screenshot({path:path.join(out,type+'-pending.png')});
  await p.evaluate(()=>window.releaseView());await at(p,6);
  r.last=await snap(p,q);assert.deepEqual(r.last,initial);
  await p.focus('#bookmark-prev');await burst(p,-5);await at(p,1);
  assert.equal(await p.evaluate(()=>document.activeElement.id),'bookmark-nav');
  r.reverse=await snap(p,q);assert.deepEqual(r.reverse,r.reference);
  r.requests=await p.evaluate(()=>sentViews);assert.deepEqual(r.requests,[-.02,.02,0]);
  assert.deepEqual(await p.evaluate(()=>scans),ref.ranges);
  console.log(type,'queued / last / reverse',r.requests);
  record();
  await p.setViewportSize({width:2100,height:1200});await idle(p,false);
  await p.waitForFunction(()=>byId('bookmark-next').disabled&&!sampleNote.hidden&&sampleNote.textContent.includes('300 万'));
  r.small=await p.evaluate(()=>({title:byId('bookmark-undo').title,note:sampleNote.textContent,
    checked:sampleControl.checked,width:canvas.width,height:canvas.height,
    forced:canvas.parentElement.style.getPropertyValue('--bookmark-width')}));
  assert.match(r.small.title,/画布/);assert(r.small.checked&&!r.small.forced&&r.small.width*r.small.height<3000000);
  await p.focus('#canvas');await burst(p,5);await p.waitForTimeout(150);
  assert.match(await p.textContent('#bookmark-position'),/书签 1\/6/);
  assert.deepEqual(await p.evaluate(()=>[view.panX,view.yaw]),[0,0]);
  if(out)await p.locator('.viewer-lod').screenshot({path:path.join(out,type+'-smaller.png')});
  await p.setViewportSize(viewport);
  assert.deepEqual(await snap(p,q),r.reference);
  await p.waitForFunction(()=>!byId('bookmark-next').disabled);
  await pending(p);
  await p.click('#bookmark-undo');await p.evaluate(()=>window.releaseView());
  r.undo=await snap(p,q);assert.deepEqual(r.undo,initial);
  assert(await p.isHidden('#bookmark-undo')&&await p.isHidden('#bookmark-next'));
  assert.deepEqual(await p.evaluate(()=>scans),ref.ranges);
  if(type==='F'){
    await load(p,[r.group.data],ref.ranges);await at(p,1);
    await pending(p); // leave an outstanding F result across the next open()
  }
  r.passed=true;record();
  await q.dispose();
}
(async()=>{
  if(out)fs.mkdirSync(out,{recursive:true});
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'C:/Program Files/Google/Chrome/Application/chrome.exe',
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  const p=await browser.newPage({offline:true,viewport,deviceScaleFactor:1});
  p.setDefaultTimeout(30000);
  p.on('pageerror',e=>report.errors.push(e.message));p.on('request',r=>{if(/^https?:/.test(r.url()))report.errors.push(r.url())});
  try{
    if(process.argv[2])await baseline(browser,path.resolve(process.argv[2]));
    await p.goto(pathToFileURL(html).href);await p.waitForFunction(()=>scene?.info&&!editor.inputBusy());
    await instrument(p);
    await p.evaluate(()=>{
      const slice=Blob.prototype.slice;
      Blob.prototype.slice=function(...args){
        const part=slice.apply(this,args);
        if(byId('bookmark-dialog').open&&this===viewerSource()){
          scans.push([args[0],part.size]);
          if(args[0]===window.failAt)throw Error('injected read failure');
        }
        return part;
      };
    });
    for(const type of ['F','U'])await run(p,type);
    assert.deepEqual(report.errors,[]);
    report.passed=true;
    console.log('Packed F32/U32 ordered groups, cancelled download, queued keys, resize, file switch and undo passed');
  }catch(e){
    console.error(await p.evaluate(()=>[byId('notice').textContent,byId('bookmark-message').textContent,
      byId('lod-status').textContent,sampleNote.textContent,view,canvas.width,canvas.height]).catch(()=>null));
    throw e;
  }finally{record();await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
