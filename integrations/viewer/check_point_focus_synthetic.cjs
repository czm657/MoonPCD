'use strict';

// Offline CI coverage for typed original point numbers. No external cloud.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const html = path.resolve(process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html'));
const stride = 64, rows = 16384, total = rows * 65, timeout = 60000;
const invalid = 512, outside = 513, precise = 514; // zero-based rows in an overview gap

async function fixture(page, infinity) {
  const name = infinity ? 'bad.pcd' : 'coordinates.pcd';
  await page.evaluate(({ name, infinity, rows, stride, total, invalid, outside, precise }) => {
    // A 65 MiB logical payload crosses the range-preview threshold. Reuse
    // the same 1 MiB Blob for every ordinary tile. Z is deliberately unaligned.
    const header = ['VERSION 0.7','FIELDS tag z vec x y','SIZE 4 8 4 8 8','TYPE U F I F F',
      'COUNT 1 1 9 1 1','WIDTH '+total,'HEIGHT 1','POINTS '+total,'DATA binary',''].join('\n');
    const tile = new DataView(new ArrayBuffer(rows * stride));
    for (let i = 0; i < rows; i++) {
      const p = i*stride;
      tile.setUint32(p, i, true);
      tile.setFloat64(p+4, 5e11 + i%8/16, true);
      tile.setFloat64(p+48, 1e12 + (i%128-64)/8, true);
      tile.setFloat64(p+56, -1e12 + ((i>>7)-64)/8, true);
    }
    const parts = Array(total/rows).fill(new Blob([tile]));
    tile.setFloat64(invalid*stride+48, infinity ? Infinity : NaN, true);
    tile.setFloat64(outside*stride+4, 5e11 + 1024, true);
    const p = precise*stride;
    tile.setUint32(p, 4294967295, true);
    tile.setFloat64(p+4, 500000000000.0625, true);
    for (let j=0;j<9;j++) tile.setInt32(p+12+4*j, j-4, true);
    tile.setFloat64(p+48, 1000000000000.125, true);
    tile.setFloat64(p+56, -999999999999.875, true);
    parts[0] = new Blob([tile]);
    const transfer = new DataTransfer();
    transfer.items.add(new File([header,...parts], name));
    const input = document.getElementById('file');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change',{bubbles:true}));
  }, {name,infinity,rows,stride,total,invalid,outside,precise});
  await page.waitForFunction(name => byId('source').textContent===name && !editor.inputBusy(),name,{timeout});
  assert.ok(await page.evaluate(indices => indices.every(i=>!scene.info.indexes.includes(i)),[invalid,outside,precise]));
  await page.check('#lod-enable');
}

async function idle(page) {
  await page.waitForFunction(()=>!pendingFocus && !frame && !editor.inputBusy() && lod.currentView(),null,{timeout});
}

async function snapshot(page) {
  await idle(page);
  return page.evaluate(async()=>{
    const digest = async source => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',source)));
    return { pose:{...view}, count:scene.info.count, rows:await digest(scene.data), ids:await digest(scene.info.indexes),
      back:!!detailBack, selected:selected.size, refine:byId('lod-refine').checked, fields:byId('values').textContent };
  });
}

async function point(page, value) {
  await page.fill('#point-number',String(value));
  await page.press('#point-number','Enter');
}

async function exercise(page) {
  // Infinity in a genuine source is rejected by the indexer, even if its
  // row was not part of the opening sample. NaN is permitted but unlocatable.
  await fixture(page,true);
  await page.locator('#lod-status').filter({hasText:/infinity/i}).waitFor({timeout});
  assert.ok(!await page.isChecked('#lod-enable') && await page.isHidden('#point-focus'));
  await fixture(page,false);
  await idle(page);
  await page.evaluate(()=>{ view={yaw:.48,pitch:.73,zoom:1.12,panX:.04,panY:-.02};schedule() });
  const initial = await snapshot(page);
  const missing = await page.evaluate(()=>{
    const ids = new Set(scene.info.indexes);
    for (let i=600; i<4000; i++) if (!ids.has(i)) return i;
  });
  assert.ok(Number.isInteger(missing));
  // Main-page, one-row fault injection only. The actual file, worker's
  // point index and camera remain untouched.
  await page.evaluate(()=>{
    const source = scene.range.file;
    const slice=Blob.prototype.slice;
    window.focusReads=[];
    Blob.prototype.slice=function(a,b,...rest) {
      if (this!==source || b-a!==scene.info.stride) return slice.call(this,a,b,...rest);
      focusReads.push([a,b]);
      const fault=window.fault;
      window.fault=null;
      if (fault==='short') return slice.call(this,a,b-1);
      if (fault==='infinity') {
        const row=new DataView(new ArrayBuffer(b-a));
        row.setFloat64(56,-Infinity,true);
        return new Blob([row]);
      }
      return slice.call(this,a,b,...rest);
    };
  });
  for (const bad of [0,-1,1.25,'1e3',total+1,'999999999999999999']) {
    await point(page,bad);
    assert.match(await page.textContent('#notice'),/整数点号/);
    assert.deepEqual(await snapshot(page),initial);
  }
  assert.equal(await page.evaluate(()=>focusReads.length),0);
  for (const [row, fault, pattern] of [
    [invalid,null,/有限值/], [outside,null,/范围/],
    [missing,'short',/完整的原始记录/], [missing,'infinity',/有限值/],
  ]) {
    await page.evaluate(f=>{window.fault=f},fault);
    await point(page,row+1);
    assert.deepEqual(await snapshot(page),initial);
    assert.match(await page.textContent('#point-result'),pattern);
  }
  const offset=await page.evaluate(()=>scene.info.dataOffset);
  const block=i=>[offset+i*stride,offset+(i+1)*stride];
  assert.deepEqual(await page.evaluate(()=>focusReads),[invalid,outside,missing,missing].map(block));
  console.log('Invalid indexes, NaN, both infinities, view clipping and one-byte short read passed');

  await point(page,precise+1);
  await idle(page);
  const result=await page.evaluate(()=>{
    const w=canvas.clientWidth,h=canvas.clientHeight;
    const p=projection(w,h)(detailBack.coord);
    return { dx:p.sx-w/2, dy:p.sy-h/2, row:detailBack.index, selected:selected.size,
      fields:Array.from(byId('values').querySelectorAll('dd'),el=>el.textContent) };
  });
  assert.equal(result.row,precise);
  assert.ok(Math.hypot(result.dx,result.dy)<.01);
  assert.equal(result.selected,0);
  assert.deepEqual(result.fields,['4294967295','500000000000.0625','-4, -3, -2, -1, 0, 1, 2, 3, 4',
    '1000000000000.125','-999999999999.875']);
  await page.click('#detail-focus');
  assert.deepEqual(await snapshot(page),initial);
  console.log('Unaligned F64, reordered fields, vector, U32, centering and byte-exact view return passed');

  const resident = await page.evaluate(()=>scene.info.indexes.find(i=>i>514));
  assert.ok(Number.isInteger(resident));
  for (const [i, reads] of [[resident,[]],[missing,[block(missing)]]]) {
    await page.evaluate(()=>{window.focusReads=[]});
    await point(page,i+1);
    await idle(page);
    assert.deepEqual(await page.evaluate(()=>({
      index:detailBack?.index, tag:byId('values').querySelector('dd')?.textContent, reads:focusReads
    })),{index:i, tag:String(i%rows), reads});
    await page.click('#detail-focus');
    assert.deepEqual(await snapshot(page),initial);
  }
  console.log('Resident point reused, absent point read once at the original offset');

  // Hold a real asynchronous read, then deliver it after another file opens.
  await page.evaluate(()=>{
    const read = FileReader.prototype.readAsArrayBuffer;
    FileReader.prototype.readAsArrayBuffer=function(blob) {
      if (blob.size!==scene.info.stride) return read.call(this,blob);
      FileReader.prototype.readAsArrayBuffer=read;
      window.resumeRow=()=>read.call(this,blob);
    };
  });
  await point(page,missing+1);
  await page.waitForFunction(()=>pendingFocus && !!window.resumeRow);
  const next=Buffer.from('VERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nWIDTH 2\nHEIGHT 1\nPOINTS 2\nDATA ascii\n1 2 3\n4 5 6\n');
  await page.locator('#file').setInputFiles({name:'next.pcd',mimeType:'application/octet-stream',buffer:next});
  await page.waitForFunction(()=>scene.info.points===2 && !editor.inputBusy());
  await page.evaluate(()=>window.resumeRow());
  await page.waitForFunction(()=>!pendingReads.size && !frame);
  assert.ok(await page.evaluate(()=>!detailBack && !pendingFocus && !selected.size &&
    byId('source').textContent==='next.pcd' && byId('point-focus').hidden &&
    !byId('point-result').textContent && !byId('values').textContent));
  console.log('Late read after file replacement ignored');
}

async function run() {
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  const errors=[];
  try {
    const page=await browser.newPage({offline:true,viewport:{width:1280,height:720}});
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())});
    await page.goto(pathToFileURL(html).href);
    await page.waitForFunction(()=>scene?.info.points && !editor.inputBusy());
    await exercise(page);
    assert.deepEqual(errors,[]);
  } finally {await browser.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1});
