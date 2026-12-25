'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url'),{chromium}=require('playwright-core');
const {POINT_PCD:source,PANEL_OUT:out,BOOKMARK_VIEWS:marks}=process.env;
const viewer=path.resolve(process.env.LOD_VIEWER||path.join(__dirname,'../../_build/moonpcd-viewer.html'));
assert(source && marks, 'Set POINT_PCD to Autzen.pcd and BOOKMARK_VIEWS to its saved camera folder');
const timeout=90000;
async function idle(p) {
  await p.waitForFunction(()=>!editor.inputBusy()&&!frame&&!gesture&&!meshJob?.worker&&!inferJob?.worker&&
    (!lodEnabled.checked||lod.currentView()),null,{timeout});
  await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
}
async function exercise(browser,screen,touch=false) {
  const errors=[], name=touch?'narrow':'desktop', data={screen,states:{},travel:[]};
  const p=await browser.newPage({offline:true,viewport:screen,deviceScaleFactor:1,isMobile:touch,hasTouch:touch});
  p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
  p.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())});
  await p.goto(pathToFileURL(viewer).href);
  await p.waitForFunction(()=>scene?.info.points&&!editor.inputBusy());
  await p.locator('#file').setInputFiles(source);
  await p.waitForFunction(()=>scene.info.points===10653336&&!editor.inputBusy(),null,{timeout});
  await idle(p);
  await p.evaluate(()=>{
    window.panelLog=[];
    for(const id of ['point-result','notice','lod-status','surface-note','detail-hint','bookmark-message']){
      const el=byId(id);
      new MutationObserver(()=>panelLog.push([Math.round(performance.now()),id,el.textContent,el.hidden]))
        .observe(el,{childList:true,attributes:true,attributeFilter:['hidden']});
    }
  });
  async function shot(key,fullPage=false) {
    await idle(p);
    const state=await p.evaluate(async()=>{
      const ids=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',scene.info.indexes)),
        x=>x.toString(16).padStart(2,'0')).join('');
      const box=e=>{const r=e.getBoundingClientRect();if(!r.width||!r.height)return null;
        return {x:Math.round(r.left),top:Math.round(r.top),bottom:Math.round(r.bottom),w:Math.round(r.width),h:Math.round(r.height),
          visible:r.top>=-.5&&r.bottom<=innerHeight+.5&&r.left>=-.5&&r.right<=innerWidth+.5};};
      const controls=['canvas','detail-focus','box','point-number','point-focus','point-result','surface-preview','surface-adjust',
        'surface-points','lod-infer-hold','lod-refine','view-bookmark','bookmark-nav','bookmark-next','bookmark-undo',
        'bookmark-dialog','bookmark-message','bookmark-load','edit-bar','range-controls','selection','values','display-controls','field','size','notice'];
      const positions=Object.fromEntries(controls.map(id=>[id,box(byId(id))]));
      const center=(positions.canvas.top+positions.canvas.bottom)/2;
      return {positions,ids,center,centerOnScreen:center>0&&center<innerHeight,scroll:scrollY,doc:document.documentElement.scrollHeight,
        overflow:document.documentElement.scrollWidth-innerWidth,checked:byId('lod-refine').checked,count:scene.info.count,
        view:{...view},status:byId('point-result').textContent,marker:detailBack?.index,selection:selected.size,
        innerScroll:byId('values').scrollHeight-byId('values').clientHeight,field:byId('field').value};
    });
    data.states[key]=state;
    console.log(name,key,'scroll',state.scroll,'center',state.center,'overflow',state.overflow);
    if(out){
      await p.screenshot({path:path.join(out,name+'-'+key+'.png')});
      if(fullPage)await p.screenshot({fullPage:true,path:path.join(out,name+'-'+key+'-all.png')});
    }
    return state;
  }
  async function act(id,f) {
    const el=p.locator('#'+id), r=await el.boundingBox();
    assert.ok(r,id);
    const before=await p.evaluate(()=>scrollY);
    if(f)await f(el);else if(touch)await el.tap();else await el.click();
    const after=await p.evaluate(()=>scrollY);
    data.travel.push({id,required:r.y<-.5||r.y+r.height>screen.height+.5,before,after});
  }
  await shot('start');
  await act('surface-preview');
  await p.waitForFunction(()=>scene.lod&&!frame,null,{timeout});
  const preview=await shot('preview');
  assert(!preview.checked);
  await act('surface-adjust');
  await shot('adjust',touch);
  await act('point-number',el=>el.fill('3482716'));
  await act('point-focus');
  await p.waitForFunction(()=>detailBack?.record,null,{timeout});
  const focus=await shot('focus',true);
  assert.equal(focus.marker,3482715);assert.equal(focus.selection,0);
  assert.match(focus.status,/3,482,716/);
  if(touch&&out){
    const y=Math.max(0,focus.positions.values.bottom-screen.height+6);
    await p.evaluate(dy=>window.scrollBy(0,dy),y);
    await p.screenshot({path:path.join(out,'narrow-readings.png')});
    data.fieldsScroll=y;
    data.backWithFields=await p.evaluate(()=>byId('detail-focus').getBoundingClientRect().top>=0);
    await p.evaluate(y=>window.scrollTo(0,y),focus.scroll);
  }
  await act('detail-focus');
  const back=await shot('return');
  assert.deepEqual(back.view,preview.view);
  await act('lod-refine',el=>el.check());
  await idle(p);
  await act('view-bookmark');
  await shot('dialog');
  await p.locator('#bookmark-file').setInputFiles(['6.97','8.4'].map(z=>path.join(marks,'stand-'+z+'x.json')));
  await act('bookmark-load');
  await p.waitForFunction(()=>!byId('bookmark-dialog').open,null,{timeout});
  const first=await shot('bookmark',touch);
  assert.equal(first.count,65000);assert.equal(first.view.zoom,6.967763939096302);
  await act('bookmark-next');
  const second=await shot('next');
  assert.equal(second.view.zoom,8.4);
  await act('bookmark-undo');await idle(p);
  data.messages=await p.evaluate(()=>panelLog);
  if(out)fs.writeFileSync(path.join(out,name+'.json'),JSON.stringify(data,null,2));
  console.log(name,'offscreen actions',data.travel.filter(t=>t.required).map(t=>t.id));
  const previous=process.env.PANEL_BEFORE &&
    JSON.parse(fs.readFileSync(path.join(process.env.PANEL_BEFORE,name+'.json'),'utf8'));
  for(const [key,current] of Object.entries(data.states)){
    assert.equal(current.overflow,0,key);
    if(key!=='dialog')assert(current.centerOnScreen,name+' '+key);
    if(previous){
      const old=previous.states[key];
      for(const field of ['w','h'])assert.equal(current.positions.canvas[field],old.positions.canvas[field],key+' '+field);
      for(const field of ['view','count','ids','selection','checked'])assert.deepEqual(current[field],old[field],key+' '+field);
    }
  }
  assert(focus.positions['detail-focus'].visible&&focus.positions['point-result'].visible);
  assert(first.positions['bookmark-next'].visible&&first.positions.canvas.visible);
  assert(second.positions['bookmark-undo'].visible&&second.positions.canvas.visible);
  if(!touch)assert(focus.positions.values.visible&&focus.innerScroll===0);
  if(touch && out)assert(data.backWithFields);
  await p.close();
  assert.deepEqual(errors,[]);
}
async function run(){
  if(out)fs.mkdirSync(out,{recursive:true});
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  try{
    await exercise(browser,{width:1280,height:720});
    await exercise(browser,{width:360,height:740},true);
  }finally{await browser.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1});
