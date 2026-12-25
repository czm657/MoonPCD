'use strict';
// Minimal eight-row fixture, no external data.
const {chromium}=require('playwright-core');
const fs=require('node:fs'),assert=require('node:assert/strict'),path=require('node:path');
const {pathToFileURL}=require('node:url');
const {make,sha}=require('./check_packedrgb.cjs');
const file=path.resolve(process.argv[2]||process.env.LOD_VIEWER||path.join(__dirname,'../../_build/moonpcd-viewer.html'));
const q=make({reps:1}),orig=Buffer.from(q.header).toString().replaceAll('131072','8');
const bytes=Buffer.from(q.block.subarray(0,8*16));
const data=(name,header,body=bytes)=>({name:name+'.pcd',mimeType:'application/octet-stream',buffer:Buffer.concat([Buffer.from(header),body])});
(async()=>{
  const b=await chromium.launch({executablePath:process.env.CHROME_BIN||'C:/Program Files/Google/Chrome/Application/chrome.exe',
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  const errors=[],results={viewer:sha(fs.readFileSync(file)),bad:{},ok:{}};
  try{
    const p=await b.newPage({offline:true});
    p.on('pageerror',e=>errors.push(e.message));
    p.on('download',()=>errors.push('unexpected download'));
    await p.goto(pathToFileURL(file).href);
    await p.waitForFunction(()=>scene?.info&&!editor.inputBusy());
    async function load(f,reject=false){
      await p.locator('#file').setInputFiles(f);
      await p.waitForFunction(name=>!editor.inputBusy()&&
        ((!byId('notice').hidden&&byId('notice').textContent.includes(name))||byId('source').textContent===name),f.name);
      const info=await p.evaluate(async()=>{
        const file=viewerSource(),notice=byId('notice');
        return {name:file.name,editable:!!editor.source(),toolbar:!byId('edit-bar').hidden,
          error:notice.hidden?null:notice.textContent,rgb:fields.value,count:scene.info.count,
          main:Array.from(new Uint8Array(scene.data.buffer,scene.data.byteOffset,scene.data.byteLength)),
          file:Array.from(new Uint8Array(await file.arrayBuffer()))};
      });
      const original=reject?data('float',orig):f;
      assert.equal(info.name,original.name);
      assert.deepEqual(Buffer.from(info.file),original.buffer);assert.deepEqual(Buffer.from(info.main),bytes);
      assert.equal(info.editable,original.name==='integer.pcd');
      assert.equal(info.toolbar,info.editable);assert.equal(info.count,8);assert.equal(info.rgb,'rgb');
      if(reject){assert(info.error);results.bad[f.name]=info.error}
      else{assert(!info.error);results.ok[f.name]={editable:info.editable,count:info.count,raw:sha(original.buffer)}}
    }
    await load(data('float',orig));
    await p.evaluate(()=>{selected.add(0);showSelection();document.activeElement.blur()});
    await p.keyboard.press('Delete');
    assert(await p.evaluate(()=>scene.info.points===8&&editor.source()===undefined&&!editor.inputBusy()&&selected.size===1));
    await load(data('ascii',orig.replace('binary','ascii'),Buffer.from('0 0 0 0\n'.repeat(8))),true);
    await load(data('compressed',orig.replace('binary','binary_compressed')),true);
    await load(data('big',orig.replace('DATA binary','ENDIAN big\r\nDATA binary')),true);
    await load(data('short',orig,bytes.subarray(0,-1)),true);
    await load(data('count',orig.replace('COUNT 1 1 1 1','COUNT 1 1 1 2'),Buffer.alloc(160)),true);
    const badXYZ=Buffer.from(bytes);badXYZ.writeUInt32LE(0x7f800000,0);
    await load(data('badX',orig,badXYZ),true);
    const integer=data('integer',orig.replace('F F\r\nCOUNT','F U\r\nCOUNT'));
    await load(integer);
    await p.evaluate(()=>{window.integerSource=editor.source();selected.add(2);showSelection()});
    await p.click('#edit-delete');
    await p.waitForFunction(()=>scene.info.points===7&&!editor.inputBusy());
    const after=await p.evaluate(()=>Array.from(new Uint8Array(scene.data.buffer,scene.data.byteOffset,scene.data.byteLength)));
    assert.deepEqual(Buffer.from(after),Buffer.concat([bytes.subarray(0,32),bytes.subarray(48)]));
    await p.click('#edit-undo');
    await p.waitForFunction(()=>scene.info.points===8&&!editor.inputBusy());
    const restored=await p.evaluate(async()=>({original:editor.source()===integerSource,
      bytes:Array.from(new Uint8Array(await integerSource.arrayBuffer())),valid:!byId('edit-redo').disabled}));
    assert(restored.original&&restored.valid);
    assert.deepEqual(Buffer.from(restored.bytes),integer.buffer);
    results.uintEdit={deleted:3,remaining:7,undone:restored.original,unchanged:true};
    await load(data('floatAgain',orig));
    assert(await p.evaluate(()=>byId('edit-bar').hidden&&!editor.source()&&!editor.bookmarkBlocked()));
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify(results,null,2));
  }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
