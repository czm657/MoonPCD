'use strict';
// Offline Chrome/Playwright-core. Both synthetic and optional real-derived
// fixtures exist only as in-memory Blobs, never as converted disk files.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright-core');
const {make,readSource,sha}=require('./check_packedrgb.cjs');
const file=path.resolve(process.argv[2]||process.env.LOD_VIEWER||path.join(__dirname,'../../_build/moonpcd-viewer.html'));
const out=process.env.PACKED_OUTPUT;
const raw=readSource();
if(raw)assert.equal(sha(raw),'24c03bfd44c6f72cfdf6d40de917a3b6daf7b021ca576c7cdbef766ff33d1564');
if(out)fs.mkdirSync(out,{recursive:true});
const report={viewer:sha(fs.readFileSync(file)),source:raw&&sha(raw),tests:{}};
function save(){if(out)fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report,null,2))}
async function settle(p,extra=false){
  await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
  await p.waitForFunction(extra=>scene?.lod?.kind==='ready'&&lod.currentView()&&!frame&&!gesture&&
    !scene.lod.preview&&!editor.inputBusy()&&(!extra||!!activeSamples()),extra,{timeout:75000});
}
async function test(browser,key,spec){
  const page=await browser.newPage({offline:true,viewport:{width:2560,height:1440},deviceScaleFactor:1});
  const errors=[];
  page.setDefaultTimeout(35000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())});
  page.on('download',()=>errors.push('unexpected download'));
  try{
    await page.goto(pathToFileURL(file).href);
    await page.waitForFunction(()=>scene?.info&&!editor.inputBusy());
    const fixture=await page.evaluateHandle(make,spec);
    await page.evaluate(q=>{
      const dt=new DataTransfer();dt.items.add(q.file);byId('file').files=dt.files;
      byId('file').dispatchEvent(new Event('change'));
    },fixture);
    await page.waitForFunction(()=>!editor.inputBusy()&&(!byId('notice').hidden||/\.pcd$/.test(byId('source').textContent)));
    const preview=await page.evaluate(q=>{
      if(!byId('notice').hidden)throw Error(byId('notice').textContent);
      const packed=scene.info.fields.find(f=>/^rgba?$/.test(f.name));
      const {stride}=scene.info;
      let bad=0;
      for(const pt of scene.points){
        const j=pt.i*stride+q.offset;
        for(let k=0;k<3;k++)if(Math.round(pt.rgb[k]*255)!==scene.data.getUint8(j+2-k))bad++;
      }
      return {name:byId('source').textContent,packed,edit:!byId('edit-bar').hidden,
        editorSource:!!editor.source(),range:!!scene.range,points:scene.info.points,rgb:fields.value,
        n:scene.points.length,bad,sourceSize:viewerSource().size,choice:fields.selectedOptions[0].text};
    },fixture);
    assert.equal(preview.rgb,'rgb');assert.equal(preview.bad,0);
    assert.equal(preview.points,spec.reps*131072);assert.equal(preview.range,preview.sourceSize>64*1024**2);
    assert.equal(preview.edit,spec.type!=='F');assert.equal(preview.editorSource,preview.edit);
    assert.equal(preview.packed.sourceType,spec.type==='F'?'F32':undefined);
    if(spec.raw){
      const bytes=await page.evaluate(async q=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',q.block))),fixture);
      const expected=Buffer.alloc(21*131072);
      for(let i=0;i<131072;i++){
        const j=i*21,k=i*15;
        expected[j]=i%251;
        expected.writeUInt32LE((0xff000000|raw[k+12]<<16|raw[k+13]<<8|raw[k+14])>>>0,j+1);
        raw.copy(expected,j+5,k+8,k+12);
        expected.writeUInt16LE(i%65536,j+9);expected.writeUInt16LE(65535-i%65536,j+11);
        raw.copy(expected,j+13,k,k+8);
      }
      preview.sourceTile=Buffer.from(bytes).toString('hex');
      assert.equal(preview.sourceTile,sha(expected));
    }
    await page.evaluate(real=>{
      view={yaw:0,pitch:Math.PI/2,zoom:real?2:4,panX:0,panY:0};
      pointSize.value=1.5;edl.value=0;schedule();
    },!!spec.raw);
    await page.click('#canvas-expand');
    await page.check('#lod-enable');await settle(page);
    assert(await page.isVisible('#lod-samples'));
    assert(!await page.isChecked('#lod-samples')&&!await page.isChecked('#lod-refine'));
    await page.check('#lod-samples');await settle(page);
    assert(await page.evaluate(()=>!activeSamples()&&!scene.lod.extraReadBytes));
    await page.check('#lod-refine');await settle(page);
    console.log(key,await page.evaluate(()=>[canvas.width,canvas.height,scene.lod.sampleRatio,
      scene.lod.added,scene.lod.warning,byId('lod-sample-note').textContent]));
    assert(await page.evaluate(()=>scene.lod.sampleRatio>0));
    await settle(page,true);
    const result=await page.evaluate(async q=>{
      const s=activeSamples(),l=scene.lod;
      const main=scene.info.indexes,{stride,block,size,offset}=q;
      const {width:w,height:h}=canvas;const rect=canvas.getBoundingClientRect();
      if(w!==canvas.clientWidth||h!==canvas.clientHeight)throw Error('requires 1x canvas');
      const copy=document.createElement('canvas');copy.width=w;copy.height=h;
      const ctx=copy.getContext('2d',{willReadFrequently:true});
      function image(){
        ctx.clearRect(0,0,w,h);ctx.drawImage(canvas,0,0);
        return new Uint32Array(ctx.getImageData(0,0,w,h).data.buffer);
      }
      const after=image();
      sampleControl.click();syncFrame(true);
      const before=image();
      sampleControl.click();syncFrame(true);
      const restored=image();
      const physical = s.pages ? new Uint32Array(s.pixels.length) : s.pixels;
      if (s.pages) {
        for (let p=0; p+1<s.pages.length; p++)
          for (let j=s.pages[p]; j<s.pages[p+1]; j++) physical[j]=p*256+s.pixels[j];
      }
      const used=new Set(),keys=new Set(physical);
      const counts={gain:0,wrong:0,outside:0,alteredOpaque:0,drift:0,badRow:0,badMain:0,nonfinite:0};
      const bits=new DataView(block.buffer);
      function checkRow(bytes,i,id){
        if(used.has(id)||id<0||id>=q.n)throw Error('bad source ID '+id);
        used.add(id);
        const src=id%size*stride;
        for(let k=0;k<stride;k++)if(bytes[i*stride+k]!==block[src+k])counts.badRow++;
        return src;
      }
      const input=new Uint8Array(scene.data.buffer,scene.data.byteOffset,scene.data.byteLength);
      for(const pt of scene.points){
        const src=checkRow(input,pt.i,main[pt.i])+offset;
        for(let k=0;k<3;k++)if(Math.round(pt.rgb[k]*255)!==block[src+2-k])counts.badMain++;
      }
      for(let i=0;i<w*h;i++){
        if(before[i]!==after[i]&&!keys.has(i))counts.outside++;
        if(before[i]!==after[i]&&(before[i]>>>24)===255)counts.alteredOpaque++;
        if(restored[i]!==after[i])counts.drift++;
      }
      let target;
      for(let i=0;i<s.indexes.length;i++){
        const id=s.indexes[i],src=checkRow(s.bytes,i,id),k=physical[i];
        if(before[k]>>>24)continue;
        const raw=bits.getUint32(src+offset,true);
        const expected=(0xff000000|((raw&255)<<16)|(raw&65280)|((raw>>>16)&255))>>>0;
        if(after[k]!==expected)counts.wrong++;
        counts.gain++;
        const special=(raw&0x7f800000)===0x7f800000;
        if(special)counts.nonfinite++;
        const x=k%w,y=Math.floor(k/w);
        if(x>w*.1&&x<w*.9&&y>h*.1&&y<h*.9&&(!target||special&&!target.special)){
          target={x:x+rect.left,y:y+rect.top,id,raw,special,record:Array.from(block.subarray(src,src+stride))};
        }
      }
      const original=viewerSource(),head=new Uint8Array(await original.slice(0,q.header.length).arrayBuffer());
      if(!head.every((b,i)=>b===q.header[i]))throw Error('original header changed');
      return {target,counts,main:main.length,extra:s.indexes.length,uniquePixels:keys.size,offsets:s.offsets,
        read:l.extraReadBytes,sortMs:s.ms,budget:input.length+main.byteLength+s.bytes.length+s.indexes.byteLength+s.pixels.byteLength+(s.pages?.byteLength||0),
        canvas:[w,h],title:byId('lod-samples-label').title};
    },fixture);
    const {target:t,counts:c}=result;
    console.log(key,JSON.stringify({counts:c,main:result.main,extra:result.extra,bytes:result.read,click:t?.id}));
    assert.equal(c.badRow+c.badMain+c.wrong+c.outside+c.drift+c.alteredOpaque,0);
    assert(c.gain>100&&t&&c.nonfinite>0&&t.special);
    assert.equal(result.extra,result.uniquePixels);
    assert(result.read<=16*1024**2&&result.budget<=8*1024**2&&result.title.includes('16 MiB'));
    await page.mouse.click(t.x,t.y);
    const click=await page.evaluate(t=>({right:sampleReadout.includes(number.format(t.id+1)),
      selected:selected.size,text:sampleReadout,still:!!activeSamples()}),t);
    assert(click.right&&!click.selected&&click.still,JSON.stringify(click));
    const label=spec.type==='F'?'0x'+t.raw.toString(16).padStart(8,'0'):String(t.raw);
    assert(click.text.includes(spec.name+'='+label));
    if(spec.raw){
      result.sourcePoint=4100000+t.id%131072+1;
      const j=(result.sourcePoint-4100001)*15;
      assert.deepEqual([t.record[3],t.record[2],t.record[1]],Array.from(raw.subarray(j+12,j+15)));
    }
    if(spec.extra)assert(click.text.includes('tag=')&&click.text.includes('ring='));
    if(spec.type==='F'){
      await page.keyboard.press('Delete');
      assert(await page.evaluate(()=>!editor.source()&&byId('edit-bar').hidden&&!!activeSamples()));
    }
    if(preview.range){
      await page.click('#canvas-panel');
      await page.fill('#point-number',String(t.id+1));await page.click('#point-focus');
      await page.waitForFunction(()=>detailBack?.record&&!pendingFocus&&lod.currentView());
      await settle(page,true);
      result.focus=await page.evaluate(()=>({id:detailBack.index,bytes:Array.from(new Uint8Array(detailBack.record.buffer)),
        selected:selected.size,edit:!byId('edit-bar').hidden}));
      assert.deepEqual(result.focus,{id:t.id,bytes:t.record,selected:0,edit:spec.type!=='F'});
      await page.click('#canvas-panel');await page.click('#detail-focus');await settle(page,true);
    }
    if(out)await page.screenshot({path:path.join(out,key+'.png'),timeout:90000});
    await page.uncheck('#lod-enable');
    await page.waitForFunction(()=>!scene.lod&&!frame);
    await page.check('#lod-enable');await settle(page);
    result.resume=await page.evaluate(()=>({reused:scene.lod.reused,read:scene.lod.readBytes,n:scene.info.points,
      extra:!!activeSamples(),editable:!!editor.source()}));
    assert(result.resume.reused&&!result.resume.extra&&result.resume.editable===preview.edit);
    assert.equal(result.resume.read,preview.sourceSize-preview.points*(spec.extra?21:16)+(spec.extra?63:48));
    if(preview.range&&spec.type==='F'){
      // A float colour can contain an infinity bit pattern. An unseen
      // infinite coordinate must still stop the complete LOD scan.
      await page.uncheck('#lod-enable');
      await page.waitForFunction(()=>!scene.lod&&!frame);
      const bad=await page.evaluate(()=>{
        const src=viewerSource(),info=scene.info;
        const sampled=new Set(info.indexes);
        let i=0;while(sampled.has(i))i++;
        const x=info.fields.find(f=>f.name==='x').offset;
        const at=info.dataOffset+info.stride*i+x;
        if(!Number.isSafeInteger(at)||at+4>src.size)throw Error('Invalid fixture offset');
        const other=new File([src.slice(0,at),new Uint8Array([0,0,128,127]),src.slice(at+4)],
          'invalid-coordinate.pcd',{lastModified:src.lastModified});
        const dt=new DataTransfer();dt.items.add(other);byId('file').files=dt.files;
        byId('file').dispatchEvent(new Event('change'));return i;
      });
      await page.waitForFunction(()=>!editor.inputBusy()&&byId('source').textContent==='invalid-coordinate.pcd');
      assert(await page.evaluate(i=>!scene.info.indexes.includes(i)&&!editor.source(),bad));
      await page.check('#lod-enable');
      await page.waitForFunction(()=>byId('lod-status').textContent.includes('细节索引未应用')&&!scene.lod);
      result.invalid=await page.evaluate(()=>({message:byId('lod-status').textContent,
        noEdit:!editor.source(),noCache:byId('lod-release').hidden,noSamples:!activeSamples()}));
      assert(result.invalid.message.includes('point '+(bad+1)+' x[0]: infinity')&&
        result.invalid.noEdit&&result.invalid.noCache&&result.invalid.noSamples,JSON.stringify(result.invalid));
    }
    assert.deepEqual(errors,[]);
    report.tests[key]={preview,...result,click};save();
  }catch(e){
    console.error(errors,await page.evaluate(()=>[byId('source').textContent,byId('notice').textContent,
      byId('point-result').textContent,byId('lod-status').textContent,byId('lod-sample-note').textContent,
      scene?.lod?.kind,scene?.lod?.canSample,scene?.lod?.warning,fields.value,canvas.width,canvas.height]).catch(()=>null));
    throw e;
  }finally{await page.close()}
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'C:/Program Files/Google/Chrome/Application/chrome.exe',
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  try{
    const cases={float16:{name:'rgb',type:'F',reps:33,noCount:true},uint21:{name:'rgba',type:'U',extra:true,reps:9}};
    if(raw)cases.autzen21={name:'rgba',type:'F',extra:true,reps:9,raw:raw.toString('base64')};
    for(const [key,spec] of Object.entries(cases))if(!process.env.PACKED_CASE||key===process.env.PACKED_CASE)await test(browser,key,spec);
    if(!out)console.log(JSON.stringify(report));
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
