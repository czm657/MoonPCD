'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url'),{chromium}=require('playwright-core');
const {POINT_PCD:source,POINT_OUT:out,POINT_MARK:mark}=process.env;
const viewer=path.resolve(process.env.LOD_VIEWER||path.join(__dirname,'../../_build/moonpcd-viewer.html'));
const report={}, timeout=90000;
async function idle(page) {
  await page.waitForFunction(()=>!editor.inputBusy()&&!frame&&!gesture&&!meshJob?.worker&&!inferJob?.worker&&
    (!lodEnabled.checked||lod.currentView()),null,{timeout});
}
async function setup(page) {
  await page.locator('#file').setInputFiles(source);
  await page.waitForFunction(()=>scene.info.points===10653336&&!editor.inputBusy(),null,{timeout});
  await page.selectOption('#field','rgb');
  await page.check('#lod-enable');await idle(page);
  await page.evaluate(()=>{
    view={yaw:.48,pitch:.73,zoom:2,panX:.035,panY:-.025};
    schedule();
  });
  await idle(page);
  await page.evaluate(()=>{
    window.slices=[];
    const slice=Blob.prototype.slice;
    Blob.prototype.slice=function(start,end,...args){
      if(this===scene?.range?.file)window.slices.push([start,end]);
      return slice.call(this,start,end,...args);
    };
  });
}
async function snapshot(page,key) {
  await idle(page);
  const result=await page.evaluate(async()=>{
    const hash=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
      x=>x.toString(16).padStart(2,'0')).join('');
    const point=scene.points.find(p=>selected.has(p.i));
    return { pose:{...view}, total:scene.info.points,count:scene.info.count,stride:scene.info.stride,offset:scene.info.dataOffset,
      ids:await hash(scene.info.indexes), rows:await hash(scene.data), selected:selected.size, selectedNo:point&&scene.info.indexes[point.i]+1,
      distance:point&&Math.hypot(point.sx-canvas.clientWidth/2,point.sy-canvas.clientHeight/2),
      input:pointNumber.value,selection:byId('selection').textContent,readings:Array.from(byId('values').querySelectorAll('dd'),x=>x.textContent),
      lod:lodEnabled.checked,refine:byId('lod-refine').checked,slices:[...window.slices],jump:scene.range.focus,
      mesh:scene.lod?.meshTriangles,inferred:scene.lod?.inferTriangles,extra:scene.lod?.extraReadBytes,
      label:byId('detail-focus').textContent,hasReturn:!!detailBack};
  });
  report[key]=result;
  return result;
}
async function capture(page,name) {
  if(out)await page.screenshot({path:path.join(out,name+'.png')});
}
async function jump(page,number) {
  await page.fill('#point-number',String(number));
  await page.click('#point-focus');
}
function same(start,end) {
  for(const key of ['pose','ids','rows','total','count','lod','refine','selected','jump'])
    assert.deepEqual(end[key],start[key],key);
  assert.equal(end.hasReturn,false);
}
async function exercise(page,initial,target) {
  const unknown=await page.evaluate(t=>{
    const ids=new Set(scene.info.indexes);
    for(let n=t+1;n<t+4096;n++)if(!ids.has(n-1))return n;
  },target);
  assert(unknown>target);
  async function verify(number,key,sampled,start=initial) {
    await page.evaluate(()=>{window.slices=[]});
    if(sampled)await jump(page,number);
    else {
      await page.fill('#point-number',String(number));
      await page.press('#point-number','Enter');
    }
    await page.waitForFunction(()=>detailBack?.record||(!pendingFocus&&!byId('point-result').hidden));
    const result=await snapshot(page,key);
    const state=await page.evaluate(()=>{
      const status=byId('point-result').textContent;
      if (!detailBack?.record)return {status};
      const w=canvas.clientWidth,h=canvas.clientHeight;
      const {sx,sy}=projection(w,h)(detailBack.coord);
      const pixels=context.getImageData(Math.round(sx)-11,Math.round(sy)-11,22,22).data;
      let cyan=0;
      for(let i=0;i<pixels.length;i+=4) {
        if(pixels[i]===156&&pixels[i+1]===231&&pixels[i+2]===247)cyan++;
      }
      return {status,dx:sx-w/2,dy:sy-h/2,cyan,no:detailBack.index+1,included:scene.info.indexes.includes(detailBack.index)};
    });
    result.reference=state;
    console.log(key,JSON.stringify(state),result.slices);
    assert.equal(state.no,number,state.status);
    assert.ok(Math.hypot(state.dx,state.dy)<.01);
    assert.ok(state.cyan>5);
    assert.ok(state.status.includes(state.included?'已在':'不在'));
    assert.equal(result.selected,0);assert.equal(result.lod,true);assert.equal(result.refine,start.refine);
    assert.equal(result.input,String(number));assert(result.selection.includes('参照'));
    assert.equal(result.label,'返回视角');
    const pos=initial.offset+initial.stride*(number-1);
    const expected=Buffer.alloc(initial.stride),fd=fs.openSync(source,'r');
    try{assert.equal(fs.readSync(fd,expected,0,initial.stride,pos),initial.stride)}finally{fs.closeSync(fd)}
    assert.deepEqual(result.readings,[expected.readFloatLE(0),expected.readFloatLE(4),expected.readFloatLE(8),
      ...expected.subarray(12)].map(String));
    assert.deepEqual(result.slices,sampled?[]:[[pos,pos+initial.stride]]);
    await capture(page,key);
    await page.click('#view-bookmark');
    assert.match(await page.textContent('#bookmark-message'),/返回定位/);
    await page.click('#bookmark-close');
    await page.click('#detail-focus');
    same(start,await snapshot(page,key+'Return'));
  }
  await verify(target,'sampled',true);
  await verify(unknown,'notSampled',false);
  for(const invalid of ['0','-1','1.3',String(initial.total+1)]) {
    await jump(page,invalid);
    assert.match(await page.textContent('#notice'),/整数点号/);
    same(initial,await snapshot(page,'rejected'));
  }
  await page.click('#box');
  await jump(page,target);
  assert.match(await page.textContent('#point-result'),/框选/);
  await page.click('#box');await idle(page);
  await page.evaluate(()=>{selected.add(0);showSelection();schedule()});
  await jump(page,target);
  assert.match(await page.textContent('#point-result'),/选点/);
  assert.equal(await page.evaluate(()=>selected.size),1);
  await page.click('#clear');await idle(page);
  await page.evaluate(async n=>{
    editor.setBusy(true);
    await focusOriginal(n-1);
    editor.setBusy(false);
    refreshDetail();
  },target);
  assert.match(await page.textContent('#point-result'),/编辑/);
  same(initial,await snapshot(page,'protected'));
  if(mark) {
    await page.check('#lod-refine');await idle(page);
    await page.check('#lod-mesh');
    await page.check('#lod-infer');await idle(page);
    const dense=await snapshot(page,'dense');
    const seen=await page.evaluate(n=>scene.info.indexes.includes(n-1),unknown);
    await verify(unknown,'surface',seen,dense);
    assert.ok(report.surface.mesh>0&&report.surface.inferred>0);
    await page.click('#view-bookmark');
    const many=await page.locator('#bookmark-nav').count()>0;
    const files=many?[mark,path.join(path.dirname(mark),'stand-8.4x.json')]:[mark];
    await page.locator('#bookmark-file').setInputFiles(files);
    await page.click('#bookmark-load');
    await page.waitForFunction(()=>!byId('bookmark-dialog').open,null,{timeout});
    const fixed=await snapshot(page,'fixed');
    await jump(page,target);
    assert.match(await page.textContent('#point-result'),/书签/);
    same(fixed,await snapshot(page,'stillFixed'));
    if(many){
      await page.click('#bookmark-next');await idle(page);
      assert.equal((await snapshot(page,'second')).pose.zoom,8.4);
    }
    await page.click('#bookmark-undo');await idle(page);
    await page.uncheck('#lod-refine');await idle(page);
  }
  await page.selectOption('#render-mode','raw');await idle(page);
  const raw=await snapshot(page,'raw');
  for(const [key,n] of [['first',1],['last',initial.total]]) {
    const seen=await page.evaluate(n=>scene.info.indexes.includes(n-1),n);
    await verify(n,key,seen,raw);
  }
  await page.selectOption('#render-mode','depth');await idle(page);
  await page.uncheck('#lod-infer');
  await page.uncheck('#lod-mesh');await idle(page);
  await page.evaluate(()=>{
    const start=FileReader.prototype.readAsArrayBuffer;
    FileReader.prototype.readAsArrayBuffer=function(blob){
      if(blob.size!==scene.info.stride)return start.call(this,blob);
      FileReader.prototype.readAsArrayBuffer=start;
      window.releaseRow=()=>start.call(this,blob);
    };
  });
  await jump(page,unknown);
  await page.waitForFunction(()=>!!pendingFocus&&!!window.releaseRow);
  await page.click('#demo');
  await page.waitForFunction(()=>scene.info.points===4972&&!editor.inputBusy());
  await page.evaluate(()=>window.releaseRow());
  await page.waitForFunction(()=>!pendingReads.size);
  await idle(page);
  assert.ok(await page.evaluate(()=>!detailBack&&!pendingFocus&&byId('point-focus').hidden&&!selected.size));
  assert.equal(await page.textContent('#point-result'),'');
  console.log('Point records, bounds, edit/selection, bookmarks, late file switch passed');
}
async function run() {
  if(!source)throw Error('POINT_PCD must specify the real navigation fixture');
  if(out)fs.mkdirSync(out,{recursive:true});
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  const errors=[];
  try{
    const page=await browser.newPage({offline:true,viewport:{width:1430,height:960},deviceScaleFactor:1});
    page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
    page.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())});
    await page.goto(pathToFileURL(viewer).href);
    await page.waitForFunction(()=>scene?.info.points&&!editor.inputBusy());
    await setup(page);
    const initial=await snapshot(page,'initial');
    const target=3482714;
    report.sampled=await page.evaluate(n=>scene.info.indexes.includes(n-1),target);
    console.log('opened',initial.count,initial.stride,initial.offset,'target in initial sample',report.sampled);
    const before=await page.locator('#point-focus').count()===0;
    if(before){
      await page.fill('#point-number',String(target));await page.click('#locate-point');
      await page.waitForFunction(n=>scene.range.focus===n-1&&!editor.inputBusy(),target);
      const prior=await snapshot(page,'legacy');
      console.log(JSON.stringify(prior));
      await capture(page,'legacy');
    }else await exercise(page,initial,target);
    assert.deepEqual(errors,[]);
    if(out)fs.writeFileSync(path.join(out,before?'baseline.json':'focus.json'),JSON.stringify(report,null,2));
  } finally{await browser.close()}
}
run().catch(e=>{console.error(e); process.exitCode=1});
