'use strict';
// Offline browser check. WIDE_PCD optionally exercises the original Autzen fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const html = path.resolve(process.env.LOD_VIEWER || path.join(__dirname,'../../_build/moonpcd-viewer.html'));
const cloud = process.env.WIDE_PCD, out = process.env.WIDE_OUT;
const results = {}, errors = [];
function fixture() {
  const count=128*80, body=Buffer.alloc(count*16);
  for (let i=0; i<count; i++) {
    body.writeFloatLE(i%128,16*i);
    body.writeFloatLE(i>>7,16*i+4);
    body.writeFloatLE((i%128)*.2,16*i+8);
    body.writeUInt32LE(0x409fc0,16*i+12);
  }
  const header=['VERSION 0.7','FIELDS x y z rgb','SIZE 4 4 4 4','TYPE F F F U',
    'WIDTH '+count,'HEIGHT 1','POINTS '+count,'DATA binary',''].join('\n');
  return {name:'grid.pcd',mimeType:'application/octet-stream',buffer:Buffer.concat([Buffer.from(header),body])};
}
async function idle(p, samples=false) {
  await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
  await p.waitForFunction(extra=>lod.currentView() && !frame && !editor.inputBusy() && !meshJob?.worker &&
    !inferJob?.worker && (!extra || activeSamples()) && scene.lod.width===canvas.clientWidth &&
    scene.lod.height===canvas.clientHeight, samples);
}
async function shot(p,name,extra=false) {
  await idle(p,extra);
  const result=await p.evaluate(async()=>{
    const hash=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',v)),
      n=>n.toString(16).padStart(2,'0')).join('');
    const s=activeSamples();
    return {
      pose:{yaw:view.yaw,pitch:view.pitch,zoom:view.zoom,panX:view.panX??0,panY:view.panY??0},
      size:[canvas.clientWidth,canvas.clientHeight,canvas.width,canvas.height],
      fixed:canvas.parentElement.classList.contains('bookmark-frame'),
      mode:renderMode.value, n:scene.info.count, ids:await hash(scene.info.indexes), rows:await hash(scene.data),
      options:[pointSize.value,byId('lod-refine').checked,sampleControl.checked,meshControl.checked,inferControl.checked],
      mesh:scene.lod.meshTriangles||0, inferred:scene.lod.inferTriangles||0,
      extra:s?[s.indexes.length,await hash(s.indexes),await hash(s.pixels),s.pages?await hash(s.pages):null,await hash(s.bytes)]:null
    };
  });
  assert.ok(!result.fixed && result.size[2]*result.size[3]<=3840*2160);
  if (name) {
    results[name]=result;
    console.log(name,result.size,result.ids.slice(0,12),result.extra?.[0]);
    if(out)fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(results,null,2));
  }
  return result;
}
async function save(p,label) {
  await p.click('#view-bookmark');
  const [dl]=await Promise.all([p.waitForEvent('download'),p.click('#bookmark-save')]);
  const json=fs.readFileSync(await dl.path(),'utf8'), data=JSON.parse(json);
  assert.ok(json.length<=1024&&!json.includes('.pcd'));
  assert.equal(data.moonpcd,2);
  assert.equal(data.samples,Boolean(cloud));
  assert.deepEqual([data.width,data.height,data.pixelWidth,data.pixelHeight],
    await p.evaluate(()=>[canvas.clientWidth,canvas.clientHeight,canvas.width,canvas.height]));
  if(out)fs.writeFileSync(path.join(out,label+'.json'),json);
  await p.click('#bookmark-close');
  return data;
}
function item(mark,i) {
  return {name:'m'+i+'.json',mimeType:'application/json',
    buffer:Buffer.from(typeof mark==='string'?mark:JSON.stringify(mark))};
}
async function load(p,list,reject) {
  await p.click('#view-bookmark');
  await p.locator('#bookmark-file').setInputFiles(list.map(item));
  await p.click('#bookmark-load');
  await p.waitForFunction(()=>!byId('bookmark-dialog').open||!byId('bookmark-save').disabled);
  const msg=await p.textContent('#bookmark-message');
  assert.equal(await p.isVisible('#bookmark-dialog'),Boolean(reject),msg);
  if(reject) {
    assert.match(msg,reject);
    if(out&&msg.includes('当前 '))await p.locator('#bookmark-dialog').screenshot({path:path.join(out,'mismatch.png')});
    await p.click('#bookmark-close');
  }
  await idle(p);
}
async function target(p) {
  await p.evaluate(()=>{view={yaw:.48,pitch:.73,zoom:4,panX:.04,panY:-.02};schedule()});
  await idle(p,!!cloud);
}
async function synthetic(p) {
  await target(p);
  const reference=await shot(p,'reference'), a=await save(p,'wide'), b={...a,zoom:3};
  await p.click('#reset');
  const initial=await shot(p,'initial');
  const legacy={...a,moonpcd:1,width:800,height:520};
  for(const k of ['pixelWidth','pixelHeight','samples'])delete legacy[k];
  await p.evaluate(()=>{
    const source=editor.source(), slice=Blob.prototype.slice;
    window.scanCount=0;
    Blob.prototype.slice=function(...args){if(this===source)scanCount++;return slice.apply(this,args)};
  });
  for(const mark of [
    {...a,moonpcd:1},{...a,moonpcd:3},{...a,samples:1},{...a,pixelWidth:null},
    {...a,width:1e7},{...a,height:0},{...a,width:1920,height:900},
    {...a,pixelWidth:4097},{...a,pixelWidth:4096,pixelHeight:2160},
    {...a,pixelHeight:a.height-.5},{...a,pixelHeight:undefined},{...a,unknown:1},
    JSON.stringify(a).replace('{','{"pixelWidth":123,')
  ])await load(p,[mark],/格式/);
  await load(p,[a,legacy],/分批/);
  await load(p,[a,{...b,samples:true}],/附加实测点/);
  await load(p,[{...a,pixelHeight:a.pixelHeight+1}],/物理像素/);
  await p.evaluate(()=>{window.savedCheck=depthRenderer.hasRaster;depthRenderer.hasRaster=()=>false});
  await load(p,[a],/WebGL2/);
  await p.evaluate(()=>{depthRenderer.hasRaster=window.savedCheck});
  assert.equal(await p.evaluate(()=>scanCount),0);
  await load(p,[{...a,file:'0'.repeat(64)}],/内容/);
  assert.deepEqual(await shot(p),initial);
  await load(p,[a,b]);
  assert.deepEqual(await shot(p,'recalled'),reference);
  assert.equal(await p.evaluate(()=>scanCount),2); // rejected identity, then the entire valid batch
  await p.click('#bookmark-next');await idle(p);
  assert.equal((await shot(p)).pose.zoom,b.zoom);
  await p.click('#bookmark-prev');await idle(p);
  assert.deepEqual(await shot(p),reference);
  const cdp=await p.context().newCDPSession(p);
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:2560,height:1440,deviceScaleFactor:1.25,mobile:false});
  await p.waitForFunction(()=>canvas.width===3200&&byId('bookmark-next').disabled,null,{timeout:10000});
  assert.match(await p.getAttribute('#bookmark-undo','title'),/物理像素/);
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:2560,height:1440,deviceScaleFactor:1,mobile:false});
  await p.waitForFunction(()=>canvas.width===2560&&!byId('bookmark-next').disabled,null,{timeout:10000});
  assert.deepEqual(await shot(p,'sameRaster'),reference);
  // Detaching releases the override and can change the actual viewport.
  await cdp.detach();
  await p.setViewportSize({width:2200,height:1350});
  const smaller=await shot(p,'smaller');
  assert.ok(smaller.size[0]<reference.size[0]&&await p.isDisabled('#bookmark-next'));
  assert.match(await p.getAttribute('#bookmark-undo','title'),/画布/);
  assert.ok(!await p.evaluate(()=>canvas.parentElement.style.getPropertyValue('--bookmark-width')));
  await p.click('#bookmark-undo');await idle(p);
  await load(p,[a],/画布/);
  assert.equal(await p.evaluate(()=>scanCount),2);
  await p.setViewportSize({width:4200,height:800});await idle(p);
  await p.click('#view-bookmark');
  await p.click('#bookmark-save');
  await p.locator('#bookmark-message').filter({hasText:'超出书签尺寸'}).waitFor();
  assert.equal(await p.evaluate(()=>scanCount),2);
  await p.click('#bookmark-close');
  await p.setViewportSize({width:2560,height:1440});await idle(p);
  await load(p,[[a,legacy]],/分批/);
  await load(p,[[a,{...b,samples:true}]],/附加实测点/);
  assert.equal(await p.evaluate(()=>scanCount),2);
  await load(p,[[b,a]]);
  await p.click('#view-bookmark');
  const [dl]=await Promise.all([p.waitForEvent('download'),p.click('#bookmark-save-group')]);
  const group=fs.readFileSync(await dl.path(),'utf8');
  assert.deepEqual(JSON.parse(group),[b,a]);
  await p.click('#bookmark-close');
  await p.click('#bookmark-undo');await idle(p);
  await load(p,[group]);
  assert.equal((await shot(p)).pose.zoom,b.zoom);
  await p.click('#bookmark-next');await idle(p);
  assert.deepEqual(await shot(p),reference);
  await p.click('#bookmark-undo');await idle(p);
  assert.equal(await p.evaluate(()=>scanCount),5);
  console.log('Ordered v2 group and separate scans for import, save and re-import passed');
  await load(p,[a]);
  await p.setViewportSize({width:1120,height:740});
  const normal=await shot(p,'exited');
  assert.ok(normal.size[0]<1120&&normal.size[2]<1120);
  assert.match(await p.getAttribute('#bookmark-undo','title'),/放大画布/);
  await p.click('#bookmark-undo');await idle(p);
  await load(p,[a],/放大画布/);
  assert.ok(await p.isHidden('#bookmark-undo'));
  await load(p,[legacy]);
  assert.equal(await p.evaluate(()=>canvas.clientWidth),800);
  console.log('Malformed input, hardware, identity, batch, resize, exit, undo and v1 passed');
}
async function real(p) {
  for (const [name,width,height] of [['qhd',2560,1440],['uhd',3840,2160]]) {
    await p.setViewportSize({width,height});await idle(p);
    await target(p);
    const reference=await shot(p,name,true);
    const data=await save(p,name);
    await p.click('#reset');await idle(p);
    const initial=await shot(p,name+'Before');
    await p.uncheck('#lod-samples');await idle(p);
    await load(p,[data],/附加实测点/);
    assert.ok(!await p.isChecked('#lod-samples'));
    await p.check('#lod-samples');await idle(p);
    await load(p,[data]);
    assert.deepEqual(await shot(p,name+'After',true),reference);
    if(out)await p.screenshot({path:path.join(out,name+'-restored.png')});
    await p.click('#bookmark-undo');await idle(p);
    assert.deepEqual(await shot(p,name+'Undo'),initial);
  }
  console.log('Autzen CSS, raster, camera, source bytes, mesh and additional candidates reproduced');
}
async function main() {
  if(out)fs.mkdirSync(out,{recursive:true});
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  try {
    const p=await browser.newPage({offline:true,viewport:{width:2560,height:1440},deviceScaleFactor:1});
    p.setDefaultTimeout(60000);
    p.on('pageerror',e=>errors.push(String(e)));
    p.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())});
    await p.goto(pathToFileURL(html).href);
    await p.waitForFunction(()=>scene?.info?.points&&!editor.inputBusy());
    await p.locator('#file').setInputFiles(cloud?path.resolve(cloud):fixture());
    await p.waitForFunction(n=>scene.info.points===n&&!editor.inputBusy(),cloud?10653336:128*80);
    await p.click(cloud?'#surface-preview':'#lod-enable');
    await idle(p);
    if(cloud)await p.click('#surface-adjust');
    await p.click('#canvas-expand');await idle(p);
    if(cloud) {
      await p.check('#lod-samples');
      await p.check('#lod-refine');
      await idle(p);
      await real(p);
    } else await synthetic(p);
    assert.deepEqual(errors,[]);
  } finally {await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
