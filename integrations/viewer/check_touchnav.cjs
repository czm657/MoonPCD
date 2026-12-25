'use strict';

// Offline, mobile Chromium. Optional TOUCH_PCD (Autzen), TOUCH_BASE and TOUCH_OUT.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const viewer = path.resolve(process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html'));
const out = process.env.TOUCH_OUT, errors = [];
const sha = f => require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const report = { html: sha(viewer) };
const pose = { yaw: 0, pitch: Math.PI/2, zoom: 1.4, panX: .065, panY: -.035 };

function fixture(name='touch.pcd') {
  const points = [[-1,-1,-1],[1,1,1]];
  for (let y=-30; y<=30; y++) for (let x=-35; x<=35; x++) {
    if (x*x+y*y>16) points.push([x/50, y/50, 0]);
  }
  points.push([0,0,.45]);
  const size = points.length;
  const header = Buffer.from(['VERSION 0.7','FIELDS x y z rgb','SIZE 4 4 4 4','TYPE F F F U',
    'WIDTH '+size,'HEIGHT 1','POINTS '+size,'DATA binary',''].join('\n'));
  const rows = Buffer.alloc(size*16);
  points.forEach((xyz,i) => {
    xyz.forEach((n,k)=>rows.writeFloatLE(n,i*16+k*4));
    rows.writeUInt32LE(i === size-1 ? 0xffffff : 0x5392ab, i*16+12);
  });
  return { name, mimeType:'application/octet-stream', buffer: Buffer.concat([header,rows]) };
}

async function page(browser, file=viewer) {
  const p = await browser.newPage({ offline:true, viewport:{width:390,height:844}, deviceScaleFactor:1,
    hasTouch:true, isMobile:true });
  p.on('pageerror',e=>{ errors.push(e.message); console.error(e.message); });
  p.on('request',r=>{ if (/^https?:/.test(r.url())) errors.push(r.url()); });
  await p.goto(pathToFileURL(file).href);
  await p.waitForFunction(()=>scene?.points.length && !editor.inputBusy() && !frame);
  return p;
}
async function load(p, input) {
  const name = typeof input === 'string' ? path.basename(input) : input.name;
  await p.locator('#file').setInputFiles(input);
  await p.waitForFunction(n=>byId('source').textContent===n && !editor.inputBusy() && !frame,name);
  assert.ok(await p.isHidden('#notice'), await p.textContent('#notice'));
  await p.evaluate(()=>{window.originalFile=editor.source();});
}
async function steady(p, last=-1, layers=false) {
  await p.waitForFunction(([last,layers])=>!gesture && !frame && scene.lod?.viewId > last &&
    lod.currentView() && sameCamera(scene.lod.camera,view) && !scene.lod.preview &&
    (!layers || (scene.lod.meshReady && scene.lod.inferReady)),[last,layers]);
}
async function setView(p,value) {
  await p.evaluate(v=>{view=v; lod.consider(true); schedule();},value);
  await steady(p);
}
function state() {
  return { view:{...view}, id:scene.lod?.viewId, zoom:visualViewport.scale, gesture:!!gesture,
    selected:[...selected].map(i=>scene.info.indexes[i]), clean:editor.source()===window.originalFile &&
    byId('edit-save').disabled && byId('edit-delete').disabled && byId('edit-undo').disabled,
    busy:editor.inputBusy(), locating, status:byId('lod-status').textContent };
}
function safe(s, before) {
  assert.ok(!s.busy && s.clean && !s.gesture && s.zoom===1, JSON.stringify(s));
  assert.deepEqual(s.selected, []);
  if (before) assert.deepEqual(s.view,before);
}
async function touches(p) {
  const cdp=await p.context().newCDPSession(p);
  const rect = await p.locator('#canvas').evaluate(c=>{
    const y = c.getBoundingClientRect().top+scrollY;
    window.scrollTo(0,Math.max(0,y-120));
    const b=c.getBoundingClientRect();
    return {x:b.x,y:b.y,w:c.clientWidth,h:c.clientHeight};
  });
  const send = (type,pts=[])=>cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints:pts.map(([x,y],id)=>({x:rect.x+x,y:rect.y+y,id:id+1})) });
  return { ...rect, cdp, send, start:pts=>send('touchStart',pts), move:pts=>send('touchMove',pts),
    end:()=>send('touchEnd'), cancel:()=>send('touchCancel'), close:()=>cdp.detach() };
}
const pair = (x,y,d)=>[[x-d/2,y],[x+d/2,y]];
async function synthetic(browser) {
  const p=await page(browser);
  await load(p,fixture());
  assert.match(await p.textContent('#nav-hint'),/双指/);
  assert.ok(await p.evaluate(()=>getComputedStyle(canvas).touchAction==='none' &&
    getComputedStyle(document.body).touchAction==='auto' && document.documentElement.scrollWidth<=innerWidth));
  await p.check('#lod-enable');
  await steady(p);
  const tests=[];
  for (const mode of ['depth','raw']) {
    await p.selectOption('#render-mode',mode);
    await setView(p,pose);
    const t=await touches(p);
    const start=await p.evaluate(state);
    const q=await p.evaluate(()=>{
      const i=scene.info.indexes.indexOf(scene.info.points-1);
      const {sx,sy,depth}=scene.points[i];
      return {x:sx,y:sy,depth,id:scene.info.points-1};
    });
    const center=[q.x-21,q.y+15];
    await t.start(pair(q.x,q.y,76));
    await t.move(pair(q.x+9,q.y-7,114));
    await t.move(pair(...center,190));
    const moving=await p.evaluate(()=>({active:!!gesture?.pinch, id:scene.lod.viewId, moved:gesture?.moved}));
    assert.ok(moving.active && moving.moved && moving.id===start.id);
    await t.end();
    await steady(p,start.id);
    const end=await p.evaluate(state); safe(end);
    assert.equal(end.view.yaw,pose.yaw); assert.equal(end.view.pitch,pose.pitch);
    assert.ok(Math.abs(end.view.zoom-3.5)<1e-4,JSON.stringify(end));
    const check=await p.evaluate(([x,y])=>{
      const i=scene.info.indexes.indexOf(scene.info.points-1);
      const {sx,sy,depth}=scene.points[i];
      return {error:Math.hypot(sx-x,sy-y),depth,hit:scene.info.indexes[pickPoint(x,y)]};
    },center);
    assert.ok(check.error<.001 && check.depth===q.depth && check.hit===q.id,JSON.stringify(check));
    await t.start([center]); await t.end();
    assert.deepEqual((await p.evaluate(state)).selected,[q.id]);
    await p.evaluate(()=>byId('clear').click());
    await steady(p);
    await t.start(pair(164,191,124)); await t.move(pair(193,168,124)); await t.end();
    await steady(p,end.id);
    const panned=await p.evaluate(state); safe(panned);
    const scale=Math.min(t.w*.36,t.h*.6)*end.view.zoom;
    assert.ok(Math.abs((panned.view.panX-end.view.panX)*scale-29)<.001);
    assert.ok(Math.abs((panned.view.panY-end.view.panY)*scale+23)<.001);
    assert.equal(end.view.zoom,panned.view.zoom);
    await t.start(pair(183,215,150)); await t.move(pair(162,199,60)); await t.end();
    await steady(p,panned.id);
    const inward=await p.evaluate(state); safe(inward);
    assert.ok(Math.abs(inward.view.zoom-1.4)<.001);
    tests.push({mode,q,center,check,end,panned,inward});
    await t.close();
  }
  report.anchor=tests;
  await p.selectOption('#render-mode','depth');
  await setView(p,pose);
  const t=await touches(p);
  const a=pair(167,181,100), b=pair(178,169,232);
  await t.start(a); await t.move(b); await t.cancel();
  await steady(p); safe(await p.evaluate(state),pose);
  for (const [from,to,limit] of [[24,300,12],[310,12,.18]]) {
    await t.start(pair(180,222,from)); await t.move(pair(180,222,to));
    await p.waitForFunction(z=>gesture?.pinch && view.zoom===z,limit);
    await t.cancel();
    await steady(p); safe(await p.evaluate(state),pose);
  }
  await t.start(pair(170,170,5)); await t.move(b); await t.end();
  await steady(p); safe(await p.evaluate(state),pose);
  await t.start(a); await t.move(b);
  await p.waitForFunction(()=>view.zoom>3 && !!gesture?.pinch);
  const third=await p.evaluate(()=>({...view}));
  await t.start([...b,[159,230]]);
  await t.move([[45,115],[262,298],[212,174]]); await t.end();
  await steady(p); safe(await p.evaluate(state),third);
  await setView(p,pose);
  // Chromium CDP touchEnd releases all contacts. Interleave each individual
  // pointerup into a real captured pair, then continue moving before touchEnd.
  for (const which of ['first','second']) {
    await t.start(a); await t.move(b);
    await p.waitForFunction(()=>view.zoom>3 && !!gesture?.pinch);
    const committed=await p.evaluate(which=>{
      const id=which==='first'?gesture.id:gesture.pinch.id;
      const before={...view};
      canvas.dispatchEvent(new PointerEvent('pointerup',{pointerType:'touch',pointerId:id,bubbles:true}));
      return before;
    },which);
    await t.move(pair(160,150,60)); await t.end();
    await steady(p); safe(await p.evaluate(state),committed);
    await setView(p,pose);
  }
  await t.start(a); await t.move(b);
  await p.waitForFunction(()=>view.zoom>3 && !!gesture?.pinch);
  await p.evaluate(()=>canvas.releasePointerCapture(gesture.pinch.id));
  await t.move(pair(159,212,210)); await t.end();
  await steady(p); safe(await p.evaluate(state),pose);
  await t.start(a); await t.move([[31,-49],[321,200]]); await t.end();
  await steady(p);
  const outside=await p.evaluate(state); safe(outside); assert.ok(outside.view.zoom>pose.zoom);
  await setView(p,pose);
  await t.start(a); await t.move(b);
  await p.selectOption('#render-mode','raw');
  await t.end(); await steady(p); safe(await p.evaluate(state),pose);
  await p.selectOption('#render-mode','depth');
  await p.evaluate(()=>byId('detail-focus').click());
  await t.start(a); await t.move(b); await t.end();
  await steady(p); const locate=await p.evaluate(state); safe(locate,pose); assert.ok(locate.locating);
  await p.evaluate(()=>byId('detail-focus').click());
  await p.evaluate(()=>{byId('edit-scope').value='all';byId('edit-scope').dispatchEvent(new Event('change'));});
  await t.start(a); await t.move(b); await t.end();
  await p.waitForFunction(()=>!frame);
  safe(await p.evaluate(state),pose);
  assert.ok(await p.evaluate(()=>editor.fullBox() && byId('box').getAttribute('aria-pressed')==='true' &&
    !byId('edit-count').textContent.includes('全量命中')));
  await p.evaluate(()=>{
    byId('edit-scope').value='preview';byId('edit-scope').dispatchEvent(new Event('change'));byId('box').click();
    setRangeBusy(true);
  });
  await t.start(a); await t.move(b); await t.end();
  await p.evaluate(()=>setRangeBusy(false));
  await steady(p); safe(await p.evaluate(state),pose);
  await t.start([[150,185]]); await t.move([[184,205]]); await t.end();
  await steady(p);
  const rotated=await p.evaluate(state); safe(rotated); assert.ok(rotated.view.yaw!==pose.yaw);
  await t.start(a); await t.move(b);
  await load(p,fixture('replacement.pcd'));
  await t.end();
  safe(await p.evaluate(state),{yaw:.48,pitch:.73,zoom:1});
  await t.close();
  report.transitions={outside,rotated,locate,third};
  await p.close();
}

// Time completed application draws, not worker replies. Require a new,
// settled LOD set at the released camera and the actual rendered layers.
function observeDraws() {
  const draw = depthRenderer.draw, drawn = lod.drawn;
  let layers;
  depthRenderer.draw = (...args)=>{
    const result=draw(...args);
    layers={set:args[0]===scene.points, mesh:!!args[12]?.length, infer:!!args[13]?.indices?.length};
    return result;
  };
  canvas.addEventListener('pointerup',e=>{
    const log=window.touchTiming;
    if (!log || e.pointerType!=='touch') return;
    log.moving ??= {live:!!gesture?.pinch, viewId:scene.lod.viewId, pose:{...view}};
    log.up=performance.now();
    log.event=e.timeStamp;
    log.pose={...view};
  },true);
  lod.drawn = (...args)=>{
    drawn(...args);
    const log=window.touchTiming;
    if (!log?.up || log.infer || gesture || !layers?.set || scene.lod.viewId<=log.previous ||
        !lod.currentView() || scene.lod.preview || !sameCamera(log.pose,view) ||
        !sameCamera(scene.lod.camera,view)) return;
    const now=performance.now();
    log.points ??= now;
    if (layers.mesh) log.mesh ??= now;
    if (layers.infer && layers.mesh && scene.lod.inferReady) {
      log.infer=now;
      requestAnimationFrame(()=>{ log.nextFrame=performance.now(); });
    }
  };
}
async function snapshot() {
  const draw=depthRenderer.draw;
  let pixels;
  depthRenderer.draw=(...args)=>{
    const layer=draw(...args), gl=layer.getContext('webgl2');
    pixels=new Uint8Array(layer.width*layer.height*4);
    gl.readPixels(0,0,layer.width,layer.height,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
    return layer;
  };
  try { schedule(); syncFrame(true); } finally { depthRenderer.draw=draw; }
  if (!pixels?.some(Boolean)) throw Error('Missing WebGL pixels');
  const hash=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',v)),
    b=>b.toString(16).padStart(2,'0')).join('');
  return { pose:{...view}, count:scene.info.count, added:scene.lod.added, bytes:scene.lod.extraReadBytes,
    triangles:scene.lod.meshTriangles, inferred:scene.lod.inferTriangles,
    indexes:await hash(scene.info.indexes), records:await hash(scene.data),
    mesh:await hash(meshJob.indices), inference:await hash(inferJob.surface.vertices),
    image:await hash(pixels) };
}
async function autzen(browser, file) {
  const p=await page(browser,file);
  await load(p,path.resolve(process.env.TOUCH_PCD));
  await p.tap('#surface-preview');
  await steady(p);
  assert.equal(await p.evaluate(()=>scene.info.points),10653336);
  assert.ok(!await p.isChecked('#lod-refine'));
  return p;
}
async function enableReads(p) {
  await p.click('#surface-adjust');
  await p.check('#lod-refine');
  await p.click('#surface-adjust');
  await steady(p);
}
async function checkHold(p,t,id,expected) {
  const button = await p.locator(id).boundingBox();
  const control = [button.x+button.width/2-t.x,button.y+button.height/2-t.y];
  await t.start([control]);
  await p.waitForFunction(s=>document.querySelector(s).getAttribute('aria-pressed')==='true',id);
  await t.start([control,...pair(150,200,92)]);
  await t.move([control,...pair(185,170,188)]);
  assert.equal(await p.getAttribute(id,'aria-pressed'),'true');
  await t.end();
  await steady(p,-1,true);
  safe(await p.evaluate(state),expected.pose);
  assert.equal(await p.getAttribute(id,'aria-pressed'),'false');
  assert.deepEqual(await p.evaluate(snapshot),expected);
}
async function real(browser) {
  const p=await autzen(browser,viewer);
  const start=await p.evaluate(()=>({...view}));
  await p.evaluate(observeDraws);
  const runs=[];
  for (let i=0;i<3;i++) {
    if (i) await setView(p,start);
    if (i===1) await enableReads(p);
    const t=await touches(p), x=Math.round(t.w*.5), y=Math.round(t.h*.48);
    await p.evaluate(()=>{window.touchTiming={previous:scene.lod.viewId};});
    await t.start(pair(x,y,64));
    for (let k=1;k<=5;k++) await t.move(pair(x-4*k,y+2*k,64+40*k));
    await t.end();
    await p.waitForFunction(()=>window.touchTiming.nextFrame);
    const log=await p.evaluate(()=>{const v=window.touchTiming;window.touchTiming=null;return v;});
    const moving=log.moving;
    const end=await p.evaluate(state);
    safe(end);
    assert.ok(moving.live && moving.viewId===log.previous && end.id>log.previous);
    assert.deepEqual(end.view,moving.pose);
    assert.ok(Math.abs(end.view.zoom-start.zoom*264/64)<.0001);
    const final=await p.evaluate(snapshot);
    assert.ok(i ? final.added>0 && final.bytes>0 : !final.bytes);
    const ms=Object.fromEntries(['points','mesh','infer','nextFrame'].map(k=>[k,+(log[k]-log.up).toFixed(1)]));
    const sinceEvent=Object.fromEntries(['points','mesh','infer','nextFrame'].map(k=>[k,+(log[k]-log.event).toFixed(1)]));
    assert.ok(ms.points>=0 && ms.mesh>=ms.points && ms.infer>=ms.mesh);
    console.log('Autzen',i,final.count,final.added,final.triangles,final.inferred,ms);
    runs.push({refine:!!i,moving,end,final,log,ms,sinceEvent});
    if (out && i<2) await p.screenshot({path:path.join(out,i?'refined.png':'default.png')});
    if (!i) {
      await checkHold(p,t,'#surface-points',final);
      await checkHold(p,t,'#lod-infer-hold',final);
    }
    await t.close();
  }
  assert.deepEqual(runs[1].final,runs[2].final);
  report.real={start,runs};
  await p.close();
  if (process.env.TOUCH_BASE) {
    const file=path.resolve(process.env.TOUCH_BASE), base=await autzen(browser,file);
    const reference=[];
    for (const r of runs.slice(0,2)) {
      if (r.refine) { await setView(base,start); await enableReads(base); }
      await setView(base,r.final.pose);
      await steady(base,-1,true);
      const check=await base.evaluate(snapshot);
      assert.deepEqual(check,r.final);
      reference.push(check);
    }
    report.reference={html:sha(file),reference};
    console.log('Reference IDs, records, geometry and WebGL pixels matched');
    await base.close();
  }
}

async function run() {
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  try {
    report.chrome=browser.version();
    if (out) fs.mkdirSync(out,{recursive:true});
    await synthetic(browser);
    console.log('Two-contact and safety tests passed', report.anchor.map(a=>[a.mode,a.check]));
    if (process.env.TOUCH_PCD) await real(browser);
    assert.deepEqual(errors,[]);
    if (out) fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report,null,2));
  } finally { await browser.close(); }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
