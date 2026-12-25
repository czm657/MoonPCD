'use strict';
// Optional EXPAND_PCD uses the same local large-file fixture as the navigation test.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const viewer = path.resolve(process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html'));
const out = process.env.EXPAND_OUT, cloud = process.env.EXPAND_PCD;
const report = {}, timeout = 90000;
const classes = { qhd:{width:2560,height:1440}, uhd:{width:3840,height:2160}, desktop:{width:1440,height:900} };
let errors = [];
async function open(browser, viewport, raw=false) {
  const p = await browser.newPage({offline:true,viewport,deviceScaleFactor:1});
  p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
  p.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())});
  await p.addInitScript(disable=>{
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(type,...rest) {
      if(type==='webgl2' && disable)return null;
      const result=get.call(this,type,...rest);
      if(type==='webgl2'&&result)window.capturedGL=result;
      return result;
    };
  },raw);
  await p.goto(pathToFileURL(viewer).href);
  await p.waitForFunction(()=>scene?.info.points&&!editor.inputBusy());
  return p;
}
async function idle(p) {
  await p.waitForFunction(()=>!editor.inputBusy() && !frame && !gesture && !meshJob?.worker && !inferJob?.worker &&
    (!lodEnabled.checked || lod.currentView()) && canvas.width===Math.round(canvas.clientWidth * canvasPixelRatio(canvas.clientWidth,canvas.clientHeight)),null,{timeout});
  await p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
}
async function openFile(p, file, count) {
  await p.locator('#file').setInputFiles(file);
  await p.waitForFunction(n=>scene?.info.points===n && !editor.inputBusy(),count,{timeout});
  await idle(p);
}
async function shot(p,key) {
  await idle(p);
  const value = await p.evaluate(async ()=>{
    const hash = async x=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',x)),
      b=>b.toString(16).padStart(2,'0')).join('');
    const bounds = id=>{const r=byId(id).getBoundingClientRect();return [r.x,r.y,r.width,r.height]};
    const visible = id=>{const [x,y,w,h]=bounds(id);return w>0 && h>0 && x>=-1 && y>=-1 && x+w<=innerWidth+1 && y+h<=innerHeight+1};
    return {viewport:[innerWidth,innerHeight],dpr:devicePixelRatio,css:[canvas.clientWidth,canvas.clientHeight],
      backing:[canvas.width,canvas.height],rect:bounds('canvas'),mode:renderMode.value,
      expanded:byId('canvas-expand').getAttribute('aria-pressed')==='true',chrome:visible('canvas-expand'),
      actions:Object.fromEntries(['edit-cancel','surface-points','lod-infer-hold','reset','box','view-bookmark'].map(id=>[id,visible(id)])),
      selected:selected.size,total:scene.info.points,count:scene.info.count,pose:{...view},
      ids:scene.lod?await hash(scene.info.indexes):null,records:await hash(scene.data),
      refine:byId('lod-refine').checked,enabled:lodEnabled.checked,bytes:scene.lod?.extraReadBytes,
      mesh:scene.lod?.meshTriangles,infer:scene.lod?.inferTriangles,
      focused:document.fullscreenElement!==null,overflow:document.documentElement.scrollWidth-innerWidth};
  });
  assert.equal(value.focused,false);assert.equal(value.overflow,0,key);
  if(value.expanded){
    assert(value.chrome&&value.actions.reset&&value.actions.box,key);
    assert(value.backing[0]*value.backing[1]<=3840*2160);
    assert(Math.max(...value.backing)<=4096);
  }
  if(out && ['qhd','uhd','narrow','marked','minimum','restored'].includes(key)) {
    const png=await p.screenshot({path:path.join(out,key+'.png'),timeout});
    assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],value.viewport);
  }
  report[key]=value;
  console.log(key,value.css.join('x'),value.backing.join('x'),value.mode,value.ids?.slice(0,12)||'-',value.infer);
  return value;
}
async function change(p, state) {
  await p.click('#canvas-expand');
  await p.waitForFunction(expected=>document.documentElement.classList.contains('canvas-expanded')===expected,state);
  await idle(p);
}
async function resize(p, size) {
  await p.setViewportSize(size);
  await idle(p);
}
function same(a,b) {
  for(const k of ['pose','count','records','ids','enabled','refine','mode','css','backing','mesh','infer']) {
    assert.deepEqual(a[k],b[k],k);
  }
}
async function pick(p) {
  const target=await p.evaluate(()=>{
    syncFrame(true);
    const b=canvas.getBoundingClientRect(),w=canvas.clientWidth,h=canvas.clientHeight;
    for(const point of scene.points){
      if(Math.abs(point.sx-w*.43)>w*.32||Math.abs(point.sy-h*.5)>h*.3) continue;
      const x=Math.round(b.x+point.sx*b.width/w),y=Math.round(b.y+point.sy*b.height/h);
      const id=pickPoint((x-b.x)*w/b.width,(y-b.y)*h/b.height);
      if(id===point.i)return {x,y,id,record:scene.info.indexes?.[id] ?? id};
    }
    throw Error('No pickable point');
  });
  await p.mouse.click(target.x,target.y);
  await p.waitForFunction(()=>selected.size===1);
  const actual=await p.evaluate(()=>{const id=[...selected][0];return scene.info.indexes?.[id]??id});
  assert.equal(actual,target.record);
  await p.click('#canvas-panel');
  assert.ok(await p.isVisible('#clear'));
  await p.locator('#clear').click();
  await p.click('#canvas-panel');
  await idle(p);
  return actual;
}
async function real(p) {
  await openFile(p,path.resolve(cloud),10653336);
  await p.selectOption('#field','rgb');
  await p.evaluate(()=>{view={yaw:.48,pitch:.73,zoom:4};schedule()});
  await p.click('#surface-preview');
  await idle(p);
  const initial=await shot(p,'initial');
  assert.equal(initial.refine,false);
  for(const [key,screen] of [['qhd',classes.qhd],['uhd',classes.uhd]]){
    await resize(p,screen);
    const start=await shot(p,key+'Before');
    const t=Date.now();
    await change(p,true);
    const elapsed=Date.now()-t, wide=await shot(p,key);
    wide.transitionMs=elapsed;
    assert.ok(wide.css[0]===screen.width&&wide.css[1]>=screen.height-310);
    assert.equal(wide.mode,'depth');assert.equal(wide.enabled,true);assert.equal(wide.refine,false);
    assert.equal(wide.bytes,0);assert.equal(wide.total,initial.total);assert.deepEqual(wide.pose,initial.pose);
    assert.ok(wide.actions['surface-points']);
    if(wide.infer)assert.ok(wide.actions['lod-infer-hold']);
    if(key==='uhd'){
      await p.click('#surface-adjust');
      await idle(p);
      await p.click('#view-bookmark');
      const [dl]=await Promise.all([p.waitForEvent('download'),p.click('#bookmark-save')]);
      const mark=JSON.parse(fs.readFileSync(await dl.path(),'utf8'));
      assert.equal(mark.moonpcd,2);
      assert.equal(mark.samples,false);
      assert.deepEqual([mark.width,mark.height,mark.pixelWidth,mark.pixelHeight],
        await p.evaluate(()=>[canvas.clientWidth,canvas.clientHeight,canvas.width,canvas.height]));
      await p.keyboard.press('Escape');
      assert.equal(await p.isVisible('#bookmark-dialog'),false);
      assert.equal(await p.getAttribute('#canvas-expand','aria-pressed'),'true');
      await p.click('#surface-adjust');
      await idle(p);
    }
    const hold=p.locator('#surface-points');
    await hold.hover();await p.mouse.down();
    await p.waitForFunction(()=>heldControl===pointsHold);
    await p.mouse.up();await idle(p);
    wide.pick=await pick(p);
    await p.locator('#canvas-expand').focus();
    await p.keyboard.press('Escape');
    const restored=await shot(p,key+'After');
    assert(!restored.expanded);
    same(start,restored);
  }
  if(process.env.EXPAND_MARKS){
    const marks=process.env.EXPAND_MARKS;
    await resize(p,classes.desktop);
    await p.click('#surface-adjust');
    await p.check('#lod-refine');
    await idle(p);
    const prior=await shot(p,'prior');
    await p.click('#view-bookmark');
    await p.locator('#bookmark-file').setInputFiles(path.join(marks,'stand-6.97x.json'));
    await p.click('#bookmark-load');
    await p.waitForFunction(()=>!byId('bookmark-dialog').open,null,{timeout});
    const normal=await shot(p,'bookmark');
    assert.deepEqual(normal.css,[800,520]);
    assert.equal(normal.ids,JSON.parse(fs.readFileSync(path.join(marks,'real.json'))).first.ids);
    await change(p,true);
    const fixed=await shot(p,'marked');
    same(normal,fixed);
    assert.ok(fixed.rect[2]>800&&Math.abs(fixed.rect[2]/fixed.rect[3]-800/520)<1e-5);
    assert.ok(fixed.actions['surface-points']&&fixed.actions['lod-infer-hold']&&fixed.actions['view-bookmark']);
    await p.hover('#lod-infer-hold');await p.mouse.down();await p.waitForFunction(()=>heldControl===inferHold);
    await p.mouse.up();await idle(p);
    fixed.pick=await pick(p);
    await change(p,false);same(normal,await shot(p,'markedExit'));
    await p.click('#bookmark-undo');
    await idle(p);
    same(prior,await shot(p,'restored'));
    await change(p,true);
    const openWide=await shot(p,'openWide');
    await p.click('#view-bookmark');
    await p.locator('#bookmark-file').setInputFiles(path.join(marks,'stand-8.4x.json'));
    await p.click('#bookmark-load');
    await p.waitForFunction(()=>!byId('bookmark-dialog').open,null,{timeout});
    const second=await shot(p,'loadedWide');
    const expected=JSON.parse(fs.readFileSync(path.join(marks,'real.json'))).second;
    assert.equal(second.ids,expected.ids);assert.equal(second.records,expected.rows);
    await resize(p,{width:1200,height:720});
    const minimum=await shot(p,'minimum');
    same(second,minimum);
    assert.ok(minimum.chrome&&minimum.actions['surface-points']&&minimum.actions['lod-infer-hold']);
    assert.ok(minimum.rect[2]>0&&minimum.rect[3]>0&&minimum.rect[3]<520);
    minimum.pick=await pick(p);
    await resize(p,classes.desktop);
    await p.click('#bookmark-undo');
    same(openWide,await shot(p,'undoWide'));
    await change(p,false);
    same(prior,await shot(p,'exited'));
  }
  console.log('Autzen expansion passed');
}

async function box(p) {
  await p.selectOption('#edit-scope','all');
  const {x,y}=await p.evaluate(()=>{
    const point=scene.points.find(pt=>pt.coord[0]<0);
    const q=projection(canvas.clientWidth,canvas.clientHeight)(point.coord);
    const rect=canvas.getBoundingClientRect();
    return {x:rect.x+q.sx,y:rect.y+q.sy};
  });
  await p.mouse.move(x-9,y-9);await p.mouse.down();
  await p.mouse.move(x+9,y+9,{steps:3});await p.mouse.up();
}
async function editing(p) {
  const head='VERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nWIDTH 60000\nHEIGHT 1\nPOINTS 60000\nDATA binary\n';
  const bytes=Buffer.alloc(12*60000);
  for(let i=2;i<60000;i++)bytes.writeFloatLE(4,i*12);
  await openFile(p,{name:'synthetic.pcd',mimeType:'application/octet-stream',
    buffer:Buffer.concat([Buffer.from(head),bytes])},60000);
  await change(p,true);
  const before=await shot(p,'editBefore');
  await box(p);
  const matched=p.locator('#edit-count').filter({hasText:/预览选中 1 点 · 全量命中 2 /});
  await matched.waitFor();
  await p.locator('#canvas-expand').focus();
  await p.keyboard.press('Escape');
  const frozen=await shot(p,'frozen');
  assert.equal(frozen.expanded,false);
  assert.equal(frozen.selected,1);
  await matched.waitFor();
  await change(p,true);
  p.once('dialog',d=>d.accept());
  await p.click('#edit-delete');
  await p.waitForFunction(()=>scene.info.points===59998&&!editor.inputBusy());
  await shot(p,'deleted');
  await p.click('#edit-undo');
  await p.waitForFunction(()=>scene.info.points===60000&&!editor.inputBusy());
  const undone=await shot(p,'undone');
  assert.equal(before.records,undone.records);
  // Pause the next count only, so the real cancel action is deterministic.
  await p.evaluate(()=>{
    const post=Worker.prototype.postMessage;
    Worker.prototype.postMessage=function(msg,...args){
      if(msg.query?.kind==='box' && !msg.output) {
        Worker.prototype.postMessage=post;
        return;
      }
      return post.call(this,msg,...args);
    };
  });
  await box(p);
  const cancel=p.locator('#edit-cancel');
  await cancel.waitFor({timeout:5000});
  const c=await cancel.boundingBox();
  assert.ok(c.x>=0&&c.y>=0&&c.x+c.width<=classes.desktop.width&&c.y+c.height<=classes.desktop.height);
  await cancel.click();
  await p.locator('#notice').filter({hasText:'已取消'}).waitFor();
  const cancelled=await shot(p,'cancelled');
  assert.equal(cancelled.records,before.records);
  assert.equal(cancelled.total,60000);
  await change(p,false);
}
async function synthetic(p,browser) {
  const initial=await shot(p,'desktop');
  await change(p,true);
  const wide=await shot(p,'wide');
  assert.equal(wide.css[0],1440);
  await p.click('#canvas-panel');await p.keyboard.press('Escape');
  assert.equal(await p.isVisible('#viewer-inspector'),false);
  await p.keyboard.press('Escape');
  same(initial,await shot(p,'returned'));
  await change(p,true);
  const cdp=await p.context().newCDPSession(p);
  async function display(screen,scale) {
    await cdp.send('Emulation.setDeviceMetricsOverride',{...screen,deviceScaleFactor:scale,mobile:false});
    await p.waitForFunction(dpr=>devicePixelRatio===dpr &&
      canvas.width===Math.round(canvas.clientWidth*canvasPixelRatio(canvas.clientWidth,canvas.clientHeight)),scale,{timeout});
    await idle(p);
  }
  await display(classes.desktop,2);
  const dpr=await shot(p,'dpr2');
  assert.equal(dpr.backing[0],2880);
  dpr.pick=await pick(p);
  await display(classes.qhd,2);
  const cap=await shot(p,'capped');
  assert.equal(cap.backing[0],4096);
  cap.pick=await pick(p);
  await display({width:3200,height:2380},2);
  const area=await shot(p,'area');
  assert.ok(area.backing[0]<4096 && area.backing[0]*area.backing[1]>8200000);
  await display(classes.desktop,1);
  await p.mouse.move(720,420);await p.mouse.down({button:'middle'});
  await p.mouse.move(791,370,{steps:4});await p.mouse.up({button:'middle'});
  const moved=await shot(p,'moved');
  assert.ok(moved.pose.panX>0&&moved.pose.panY<0);
  await change(p,false);
  assert.deepEqual((await shot(p,'movedReturn')).pose,moved.pose);
  await change(p,true);
  await p.evaluate(()=>window.capturedGL.getExtension('WEBGL_lose_context').loseContext());
  await p.waitForFunction(()=>renderMode.value==='raw'&&!depthRenderer);
  const lost=await shot(p,'lost');
  lost.pick=await pick(p);
  await cdp.detach();
  await resize(p,{width:360,height:740});
  await p.waitForFunction(()=>!document.documentElement.classList.contains('canvas-expanded'));
  const narrow=await shot(p,'narrow');
  assert(!narrow.chrome);
  const raw=await open(browser,classes.desktop,true);
  await change(raw,true);
  const fallback=await shot(raw,'fallback');
  assert.equal(fallback.mode,'raw');
  fallback.pick=await pick(raw);
  await change(raw,false);
  await editing(raw);
  await raw.close();
  console.log('DPR, fallback, projection, box, cancellation and undo passed');
}

async function start(){
 if(out)fs.mkdirSync(out,{recursive:true});
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
 try{
   const p=await open(browser,cloud?classes.qhd:classes.desktop);
   if(cloud)await real(p);else await synthetic(p,browser);
   await p.close();
   assert.deepEqual(errors,[]);
   if(out)fs.writeFileSync(path.join(out,cloud?'real.json':'synthetic.json'),JSON.stringify(report,null,2));
 }finally{await browser.close()}
}
start().catch(e=>{console.error(e);process.exitCode=1});
