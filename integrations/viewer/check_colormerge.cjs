'use strict';
// Node 20+, local Playwright-core and Chrome. No input files or network.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright-core');
const {make,sha}=require('./check_packedrgb.cjs');
const pagePath=path.resolve(process.argv[2]||process.env.LOD_VIEWER||path.join(__dirname,'../../_build/moonpcd-viewer.html'));
const out=process.env.MERGE_OUTPUT;
if(out)fs.mkdirSync(out,{recursive:true});
const report={viewer:sha(fs.readFileSync(pagePath)),hints:[],errors:[]};
function save(){if(out)fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report,null,2))}
const specs=type=>({type,name:'rgb',reps:9,noCount:true});
const markFile=(b,i)=>({name:'view'+i+'.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(b))});
async function test(p){
  const idle=async()=>{
    await p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
    await p.waitForFunction(()=>scene.lod?.kind==='ready'&&!gesture&&!frame&&lod.currentView()&&
      !scene.lod.preview&&!meshJob?.worker&&!inferJob?.worker&&!editor.inputBusy());
  };
  const hint=async(name,pattern)=>{
    await idle();
    await p.locator('#lod-sample-note').scrollIntoViewIfNeeded();
    const row=await p.evaluate(name=>{
      const n=sampleNote;
      return {name,window:[innerWidth,innerHeight],physical:[canvas.width,canvas.height],w:n.clientWidth,needs:n.scrollWidth,
        title:n.title,text:n.textContent,hidden:n.hidden,canSample:scene.lod.canSample,added:!!activeSamples(),
        refine:byId('lod-refine').checked,read:scene.lod.extraReadBytes,visible:n.getBoundingClientRect().bottom<=innerHeight+1};
    },name);
    report.hints.push(row);save();
    console.log(name,row.physical,row.w,row.needs,row.text);
    assert.match(row.text,pattern);
    assert(!row.hidden&&row.text===row.title&&row.w>=row.needs&&row.visible,JSON.stringify(row));
    assert(!row.added&&!row.read);
    if(row.text.includes('物理像素'))assert(row.text.startsWith(row.physical.join('×'))&&row.physical[0]*row.physical[1]<3000000);
    if(out)await p.locator('.viewer-lod').screenshot({path:path.join(out,name+'.png')});
  };
  async function open(type,wide=false){
    const fixture=await p.evaluateHandle(make,specs(type));
    await p.evaluate(({q,wide})=>{
      window.lastScene=scene;
      const dt=new DataTransfer();
      let body=q.file;
      if(wide){
        // A valid main RGB preview, but the first axis is F64.
        const header=new TextDecoder().decode(q.header).replace('SIZE 4 4 4 4','SIZE 8 4 4 4');
        const b=new Uint8Array(q.size*20),dv=new DataView(b.buffer),src=new DataView(q.block.buffer);
        for(let i=0;i<q.size;i++){
          dv.setFloat64(i*20,src.getFloat32(i*16,true),true);
          b.set(q.block.subarray(i*16+4,(i+1)*16),i*20+8);
        }
        body=new Blob([header,...Array(9).fill(new Blob([b]))]);
      }
      dt.items.add(new File([body],'same.pcd',{lastModified:123456789}));
      byId('file').files=dt.files;byId('file').dispatchEvent(new Event('change'));
    },{q:fixture,wide});
    await fixture.dispose();
    await p.waitForFunction(()=>!editor.inputBusy()&&(lastScene!==scene||!byId('notice').hidden));
    const info=await p.evaluate(()=>{
      delete window.lastScene;
      if(!byId('notice').hidden)throw Error(byId('notice').textContent);
      return {n:scene.info.points,source:viewerSource().name,mtime:viewerSource().lastModified,bytes:viewerSource().size,
        readonly:!editor.source(),rgb:fields.value,resting:!scene.lod,checked:sampleControl.checked};
    });
    assert.equal(info.source,'same.pcd');assert.equal(info.readonly,type==='F');
    assert.equal(info.rgb,'rgb');assert.equal(info.n,9*131072);assert(info.resting&&!info.checked);
    return info;
  }
  async function exportMark(){
    await p.click('#view-bookmark');
    const [dl]=await Promise.all([p.waitForEvent('download'),p.click('#bookmark-save')]);
    const mark=JSON.parse(fs.readFileSync(await dl.path(),'utf8'));
    await p.click('#bookmark-close');
    return mark;
  }
  async function importMark(marks){
    await p.click('#view-bookmark');
    await p.locator('#bookmark-file').setInputFiles(marks.map(markFile));
    await p.click('#bookmark-load');
    await p.waitForFunction(()=>!byId('bookmark-dialog').open||!byId('bookmark-save').disabled);
  }
  await p.goto(pathToFileURL(pagePath).href);
  await p.waitForFunction(()=>scene?.info&&!editor.inputBusy());
  report.float=await open('F');
  await p.click('#surface-preview');await idle();
  await p.check('#lod-samples');await hint('default',/300 万.*增大窗口/);
  await p.click('#surface-adjust');await hint('adjust',/300 万/);
  await p.uncheck('#lod-coverage');await hint('coverage',/增强表面覆盖/);
  await p.check('#lod-coverage');await p.selectOption('#field',{index:1});await hint('field',/原始 RGB/);
  await p.selectOption('#field','rgb');
  await p.setViewportSize({width:390,height:844});await hint('narrow',/300 万.*增大窗口/);
  await p.setViewportSize({width:320,height:720});await hint('compact',/300 万.*增大窗口/);
  await p.setViewportSize({width:1280,height:720});await idle();
  await p.click('#canvas-expand');await hint('expanded',/300 万.*请增大窗口/);
  await p.click('#canvas-expand');await idle();
  const original=await exportMark();
  report.original=original;
  assert(!original.refine);
  const n=await p.evaluate(()=>scene.normal);
  async function reference(type){
    const q=make(specs(type)),parts=[],size=4*1024*1024;
    const key=JSON.stringify([q.file.size,q.n,q.stride,n.magnitude,...n.center,n.span]);
    parts.push(sha(Buffer.from(key)));
    for(let i=0;i<q.file.size;i+=size)parts.push(sha(Buffer.from(await q.file.slice(i,i+size).arrayBuffer())));
    return sha(Buffer.from(parts.join(''),'hex'));
  }
  const f=await reference('F'),u=await reference('U');
  assert.equal(original.file,f);assert.notEqual(f,u);
  const first={...original,width:800,height:520,size:original.size===2?3:2,refine:true};
  const second={...first,width:960};
  await importMark([first,second]);
  assert(await p.evaluate(()=>!byId('bookmark-adopt').hidden&&!byId('lod-refine').checked));
  await p.click('#bookmark-adopt');
  await p.waitForFunction(()=>!byId('bookmark-dialog').open);
  await hint('fixed',/800×520.*撤回书签/);
  assert.equal(await p.evaluate(()=>Number(pointSize.value)),first.size);
  await p.click('#bookmark-next');await hint('next',/960×520.*撤回书签/);
  await p.click('#bookmark-undo');await idle();
  report.undo=await p.evaluate(()=>({size:Number(pointSize.value),refine:byId('lod-refine').checked,
    active:canvas.parentElement.classList.contains('bookmark-frame'),readonly:!editor.source()}));
  assert.deepEqual(report.undo,{size:original.size,refine:false,active:false,readonly:true});
  await p.click('#surface-preview');
  await p.waitForFunction(()=>!scene.lod&&!byId('lod-release').hidden&&!frame);
  await p.check('#lod-enable');await idle();
  report.resume=await p.evaluate(()=>({reused:scene.lod.reused,read:scene.lod.readBytes,checked:sampleControl.checked,
    readonly:!editor.source(),source:viewerSource().name}));
  assert.deepEqual(report.resume,{reused:true,read:make(specs('F')).header.length+48,checked:false,readonly:true,source:'same.pcd'});
  await importMark([original]);
  await p.waitForFunction(()=>!byId('bookmark-dialog').open);await idle();
  assert(await p.evaluate(()=>canvas.parentElement.classList.contains('bookmark-frame')));
  await p.click('#bookmark-undo');await idle();save();
  report.integer=await open('U');
  assert.equal(report.integer.bytes,report.float.bytes);assert.equal(report.integer.mtime,report.float.mtime);
  await p.check('#lod-enable');await idle();
  assert.equal(await p.evaluate(()=>scene.lod.reused===true),false);
  const next=await exportMark();report.integerMark=next;assert.equal(next.file,u);
  const unchanged={...original,size:next.size,refine:next.refine};
  await importMark([unchanged]);
  report.rejected=await p.textContent('#bookmark-message');
  assert.match(report.rejected,/内容或坐标基准不符/);
  await p.click('#bookmark-close');
  assert(await p.evaluate(()=>!!editor.source()&&!byId('edit-bar').hidden&&byId('bookmark-undo').hidden));
  await open('U',true);
  await p.check('#lod-enable');await idle();await p.check('#lod-refine');
  await hint('unsupported',/F32.*XYZ/);
  assert(await p.evaluate(()=>!scene.lod.canSample&&byId('lod-samples-label').hidden));
  assert.deepEqual(report.errors,[]);report.passed=true;save();
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'C:/Program Files/Google/Chrome/Application/chrome.exe',
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  const p=await browser.newPage({offline:true,viewport:{width:1280,height:720},deviceScaleFactor:1});
  p.on('pageerror',e=>report.errors.push(e.message));p.on('request',r=>{if(/^https?:/.test(r.url()))report.errors.push(r.url())});
  p.setDefaultTimeout(45000);
  try{await test(p);console.log('Packed-file bookmarks, same-name switch, restore and small hints passed')}
  catch(e){
    console.error(report.errors,await p.evaluate(()=>[byId('notice').textContent,byId('bookmark-message').textContent,
      byId('lod-status').textContent,sampleNote.textContent,view,scene.lod?.kind]).catch(()=>null));
    throw e;
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
