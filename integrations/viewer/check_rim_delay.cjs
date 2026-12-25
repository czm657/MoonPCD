'use strict';
// A tilted plane with a small interior gap and a second hole crossing the
// right edge. The real inference worker receives only the visible rows.
// In place of a large file's optional rim query, feed the known exterior.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const viewer = process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html');

function fixture() {
  const rows=[], outside=[];
  // Keep both extrema in the overview and enable refinement above 65k.
  for(const sign of [-1,1])for(let i=0;i<12288;i++)rows.push([sign,sign,sign,0]);
  let seed=31;
  const rnd=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**31-1);
  for(let i=-620;i<202;i+=2)for(let j=-160;j<160;j+=2){
    let x=i+.8*rnd(),y=j+.8*rnd(),noise=.23*rnd();
    if(Math.abs(i)<140&&Math.abs(j)<40)continue;
    const tile=i>=-570&&i<-318&&j>=-20&&j<144;
    if(tile){
      if(i%4||j%4||(i>=-488&&i<-408&&j>=48&&j<84))continue;
      x=i+.5;y=j+.5;
    }
    const depth=tile?0:80+.18*x+.28*y+(j<=-40?78:0)+noise;
    const z=depth/(2304+.22*depth), scale=(1-.22*z)/2304;
    if(690+x>=800)outside.push(690+x,262+y,z);
    else rows.push([(290+x)*scale,(12.4+y)*scale,z,j<=-40?0xb34d1a:0x33b3cc]);
  }
  const head=['VERSION .7','FIELDS x y z rgb','SIZE 4 4 4 4','TYPE F F F U',
    'WIDTH '+rows.length,'HEIGHT 1','POINTS '+rows.length,'DATA binary',''].join('\n');
  const body=new DataView(new ArrayBuffer(16*rows.length));
  rows.forEach(([x,y,z,rgb],i)=>{
    body.setFloat32(16*i,x,true);body.setFloat32(16*i+4,y,true);
    body.setFloat32(16*i+8,z,true);body.setUint32(16*i+12,rgb,true);
  });
  window.exterior=Float64Array.from(outside);
  const files=new DataTransfer();
  files.items.add(new File([head,body.buffer],'rim.pcd'));
  byId('file').files=files.files;byId('file').dispatchEvent(new Event('change'));
  return rows.length;
}

async function exercise(p) {
  await p.goto(pathToFileURL(path.resolve(viewer)).href);
  await p.waitForFunction(()=>scene?.info.points&&!editor.inputBusy());
  await p.addStyleTag({content:'#canvas {width:800px;height:520px}'});
  const n=await p.evaluate(fixture);
  await p.waitForFunction(n=>scene.info.points===n&&!editor.inputBusy(),n);
  await p.selectOption('#field','rgb');
  await p.evaluate(()=>{
    view={yaw:0,pitch:Math.PI/2,zoom:8};
    pointSize.value=2.4;schedule();
    lod.requestRim=(_owner,_box,port)=>{
      window.started=performance.now();
      const deliver=()=>{port.postMessage(exterior);port.close()};
      if(window.feed==='throw')throw Error('Simulated dispatch failure');
      if(window.feed==='hold')window.releaseRim=deliver;
      else if(window.feed==='empty'){port.postMessage(null);port.close()}
      else deliver();
    };
  });
  await p.check('#lod-enable');
  await p.check('#lod-refine');
  await p.waitForFunction(()=>scene.lod?.camera.zoom===8&&lod.currentView());
  await p.check('#lod-mesh');
  await p.waitForFunction(()=>scene.lod?.meshReady&&!frame);
  const start=async feed=>{
    await p.uncheck('#lod-infer');
    await p.evaluate(feed=>{
      window.feed=feed;window.started=0;
      scene.lod.dispersedBytes=exterior.byteLength;scene.lod.added=1;
    },feed);
    await p.check('#lod-infer');
    await p.waitForFunction(()=>window.started||scene.lod.inferReady);
    assert.ok(await p.evaluate(()=>window.started>0),'Missing rim request');
  };
  const ready=()=>p.waitForFunction(()=>lod.currentView()&&!inferJob?.worker&&!meshJob?.worker&&
    !frame&&scene.lod.inferReady,null,{timeout:10000});
  const snapshot=()=>p.evaluate(async()=>{
    const sha=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',v)));
    return {ids:await sha(scene.info.indexes),bytes:await sha(scene.data),mesh:await sha(meshJob.indices),
      count:scene.lod.inferTriangles,vertices:await sha(inferJob.surface.vertices),indices:await sha(inferJob.surface.indices)};
  });
  await start('empty');await ready();
  const base=await snapshot();
  await start('throw');await ready();
  assert.deepEqual(await snapshot(),base);
  await start('full');await ready();
  const full=await snapshot();
  const retry=p.locator('#lod-rim-retry');
  assert.ok(await retry.isHidden());
  assert.ok(base.count>0&&full.count>base.count);
  for(const key of ['ids','bytes','mesh'])assert.deepEqual(full[key],base[key]);
  // The support is returned immediately. Keep the synchronous fit busy so
  // that no timer on the inference worker can run during the preview window.
  await p.evaluate(() => {
    const src = byId('infer-source');
    window.normalFit = src.textContent;
    const attach = 'function extendLodBoundary(';
    if (!src.textContent.includes(attach)) throw Error('missing boundary fit');
    const end = src.textContent.indexOf('{', src.textContent.indexOf(attach)) + 1;
    src.textContent = src.textContent.slice(0,end) +
      '\n const testDeadline = performance.now() + 1500; while (performance.now() < testDeadline) {}\n' +
      src.textContent.slice(end);
    window.beforeDraw = depthRenderer.draw;
    window.previews = [];
    window.firstIndices = meshJob.indices;
    window.ordinaryMesh = meshJob;
    window.startOwner = scene.lod;
    window.rimRequests = 0;
    window.fileReads = 0;
    window.fileSlice = Blob.prototype.slice;
    Blob.prototype.slice = function(...args) {
      if (this === viewerSource()) window.fileReads++;
      return window.fileSlice.apply(this,args);
    };
    window.delegate = lod.requestRim;
    lod.requestRim = (...args) => {
      window.rimRequests++;
      window.late = inferJob.worker.onmessage;
      return window.delegate(...args);
    };
    depthRenderer.draw = (...args) => {
      const layer = window.beforeDraw(...args);
      if (inferJob?.rimPending && inferJob.worker && scene.lod === window.startOwner && args[13]) {
        window.previews.push({
          elapsed: performance.now() - window.started,
          oldMesh: meshJob === window.ordinaryMesh && args[12] === window.firstIndices,
          marked: args[14] === inferMark.checked,
          ready: scene.lod.inferReady, published: scene.lod.inferTriangles,
          count: args[13].indices.length / 3, vertices: args[13].vertices, indices: args[13].indices
        });
      }
      return layer;
    };
  });
  await start('full');
  await ready();
  const fit = await p.evaluate(async () => {
    const sha = async v => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',v)));
    const first = window.previews[0];
    const out = {frames:window.previews.length, requests:window.rimRequests, reads:window.fileReads,
      elapsed:performance.now()-started};
    if (first) out.first = {...first, vertices:await sha(first.vertices), indices:await sha(first.indices)};
    return out;
  });
  assert.deepEqual(await snapshot(),full);
  assert.equal(fit.requests,1);
  assert.equal(fit.reads,0);
  assert(fit.first, 'synchronous fitting blocked the ordinary preview');
  assert(fit.first.oldMesh && fit.first.marked && !fit.first.ready && !fit.first.published);
  assert(fit.first.elapsed < fit.elapsed);
  assert.equal(fit.first.count,base.count);
  assert.deepEqual(fit.first.vertices,base.vertices);
  assert.deepEqual(fit.first.indices,base.indices);
  console.log('Ordinary preview during fit', {frames:fit.frames, ms:fit.first.elapsed,
    complete:fit.elapsed, triangles:fit.first.count, requests:fit.requests, reads:fit.reads});

  // Cancel before the deadline. Replay the previous callback even after
  // a fresh owner has taken over, then move while that owner is fitting.
  await start('full');
  await p.evaluate(() => {
    window.firstCancelled = window.late;
    window.previews.length = 0;
    inferControl.click();
  });
  await p.waitForTimeout(650);
  assert(await p.evaluate(() => !inferJob && !scene.lod.inferReady &&
    !window.previews.length && meshJob.indices === window.firstIndices));
  await start('full');
  await p.evaluate(() => {
    window.firstCancelled({data:null});
    window.secondCancelled = window.late;
  });
  await p.waitForFunction(() => window.previews.length || scene.lod.inferReady);
  assert(await p.evaluate(() => window.previews.length && inferJob?.worker && !scene.lod.inferReady));
  await p.evaluate(() => {
    byId('infer-source').textContent = window.normalFit;
    depthRenderer.draw = window.beforeDraw;
    Blob.prototype.slice = window.fileSlice;
    lod.requestRim = window.delegate;
    window.feed = 'empty';
    view.zoom = 6; schedule(); lod.consider(true);
  });
  await p.waitForFunction(() => scene.lod?.camera.zoom === 6);
  await ready();
  const changed = await snapshot();
  await p.evaluate(() => {
    window.firstCancelled({data:{rimPending:true}});
    window.secondCancelled({data:null});
  });
  await p.waitForTimeout(100);
  assert.deepEqual(await snapshot(),changed);
  await p.uncheck('#lod-infer');
  await p.evaluate(() => { view.zoom = 8; schedule(); lod.consider(true); });
  await p.waitForFunction(() => scene.lod?.camera.zoom === 8 && scene.lod.meshReady && !frame);
  await start('full'); await ready();
  assert.deepEqual(await snapshot(),full);
  console.log('Cancelled fit, changed camera, stale callbacks and fresh restart passed');

  const preview=async()=>{
    await start('hold');
    await p.waitForFunction(()=>inferJob?.rimPending||scene.lod.inferReady);
    assert.ok(await p.evaluate(()=>!!inferJob?.worker&&!scene.lod.inferReady&&!scene.lod.inferTriangles));
    assert.equal(await p.evaluate(()=>inferJob.surface.indices.length/3),base.count);
    assert.match(await p.textContent('#lod-infer-status'),/边缘支撑/);
  };
  await preview();
  await p.waitForFunction(()=>performance.now()-started>=650);
  await p.evaluate(()=>window.releaseRim());await ready();
  assert.deepEqual(await snapshot(),full);
  await preview();await ready();
  assert.ok(await p.evaluate(()=>inferJob.surface.rimTimeout));
  assert.deepEqual(await snapshot(),base);
  assert.ok(await retry.isVisible()&&await retry.isEnabled());
  await p.evaluate(()=>{
    const send=Worker.prototype.postMessage,slice=Blob.prototype.slice;
    const owner=scene.lod,mesh=meshJob,points=scene.points;
    const stats={inference:0,mesh:0,views:0,reads:0};
    Worker.prototype.postMessage=function(m,...args){
      if(m.xyz&&m.rgb)stats.inference++;
      else if(m.xyz)stats.mesh++;
      if(m.camera||m.file)stats.views++;
      return send.call(this,m,...args);
    };
    Blob.prototype.slice=function(...args){
      if(this===viewerSource())stats.reads++;
      return slice.apply(this,args);
    };
    window.endRetry=()=>{
      Worker.prototype.postMessage=send;
      Blob.prototype.slice=slice;
      return {...stats,reused:owner===scene.lod&&mesh===meshJob&&points===scene.points};
    };
    window.oldReply=window.releaseRim;
  });
  await retry.click();
  await p.evaluate(()=>byId('lod-rim-retry').dispatchEvent(new MouseEvent('click')));
  await p.waitForFunction(()=>window.releaseRim!==window.oldReply);
  await p.evaluate(()=>window.oldReply());
  await p.waitForFunction(()=>performance.now()-started>=650);
  assert.ok(await retry.isDisabled());
  assert.ok(await p.evaluate(()=>!!inferJob.worker&&!scene.lod.inferReady));
  assert.equal(await p.evaluate(()=>inferJob.surface.indices.length/3),base.count);
  await p.evaluate(()=>window.releaseRim());await ready();
  assert.deepEqual(await snapshot(),full);
  assert.deepEqual(await p.evaluate(()=>window.endRetry()),{inference:1,mesh:0,views:0,reads:0,reused:true});
  assert.ok(await retry.isHidden());
  await start('full');await ready();
  assert.deepEqual(await snapshot(),full);
  await preview();
  await p.evaluate(()=>{window.feed='empty';view.zoom=6;schedule();lod.consider(true)});
  await p.waitForFunction(()=>scene.lod?.camera.zoom===6);await ready();
  const moved=await snapshot();
  await p.evaluate(()=>window.releaseRim());
  await p.waitForTimeout(100);await ready();
  assert.deepEqual(await snapshot(),moved);
  const returnToGap=async()=>{
    await p.uncheck('#lod-infer');
    await p.evaluate(()=>{view.zoom=8;schedule();lod.consider(true)});
    await p.waitForFunction(()=>scene.lod?.camera.zoom===8&&scene.lod.meshReady&&!frame);
    await preview();await ready();
    assert.ok(await retry.isVisible());
    await p.evaluate(()=>{window.oldReply=window.releaseRim;window.oldReply()});
    await retry.click();
    await p.waitForFunction(()=>window.releaseRim!==window.oldReply);
  };
  await returnToGap();await ready();
  assert.deepEqual(await snapshot(),base);
  assert.ok(await retry.isHidden());
  assert.match(await p.textContent('#lod-infer-status'),/重试后/);
  await p.evaluate(()=>window.releaseRim());
  await p.evaluate(()=>{window.feed='empty';view.zoom=6;schedule();lod.consider(true)});
  await p.waitForFunction(()=>scene.lod?.camera.zoom===6);await ready();
  await returnToGap();
  await p.evaluate(()=>{window.feed='empty';view.zoom=6;schedule();lod.consider(true)});
  await p.waitForFunction(()=>scene.lod?.camera.zoom===6);await ready();
  await p.evaluate(()=>window.releaseRim());
  await p.waitForTimeout(100);await ready();
  assert.deepEqual(await snapshot(),moved);
  assert.ok(await retry.isHidden());
  console.log('Manual rim retry reused points and mesh, no view request or main File read, double click, timeout and stale pose passed');
  console.log('Rim preview, delayed completion, error, no reply, late reply and camera change passed',
    {base:base.count,complete:full.count});
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  try{
    const p=await browser.newPage({offline:true,viewport:{width:1280,height:850}});
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    p.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())});
    await exercise(p);
    assert.deepEqual(errors,[]);
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
