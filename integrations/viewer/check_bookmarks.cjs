'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const viewer = path.resolve(process.env.LOD_VIEWER || path.join(__dirname, '../../_build/moonpcd-viewer.html'));
const output = process.env.BOOKMARK_OUT;
const timeout = 45000;

async function idle(page) {
  await page.waitForFunction(() => !editor.inputBusy() && lod.currentView() && !meshJob?.worker &&
    !inferJob?.worker && !frame && !gesture && !scene.lod.warning, null, { timeout });
}

async function snapshot(page) {
  return page.evaluate(async () => {
    const digest = async data => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
      x => x.toString(16).padStart(2, '0')).join('');
    return { pose: { yaw: view.yaw, pitch: view.pitch, zoom: view.zoom, panX: view.panX ?? 0, panY: view.panY ?? 0 },
      width: canvas.clientWidth, height: canvas.clientHeight, count: scene.info.count,
      ids: await digest(scene.info.indexes), rows: await digest(scene.data),
      mesh: scene.lod.meshTriangles || 0, inferred: scene.lod.inferTriangles || 0,
      settings: [pointSize.value, fields.value, renderMode.value, edl.value, byId('lod-refine').checked,
        lodCoverage.checked, lodReconstruct.checked, meshControl.checked, inferControl.checked, inferMark.checked] };
  });
}

async function open(page) {
  if (!await page.isVisible('#view-bookmark')) await page.click('#surface-adjust');
  await page.click('#view-bookmark');
  assert.ok(await page.isVisible('#bookmark-dialog'));
}

async function download(page, name) {
  await open(page);
  const [event] = await Promise.all([
    page.waitForEvent('download', { timeout }),
    page.click('#bookmark-save'),
  ]);
  assert.equal(event.suggestedFilename(), 'MoonPCD-view.json');
  const text = fs.readFileSync(await event.path(), 'utf8');
  assert.ok(text.length <= 1024 && !text.includes('.pcd'));
  const mark = JSON.parse(text);
  assert.deepEqual(Object.keys(mark), ['moonpcd', 'file', 'width', 'height', 'size', 'refine',
    'yaw', 'pitch', 'zoom', 'panX', 'panY']);
  if (name && output) fs.writeFileSync(path.join(output, name + '.json'), text);
  await page.click('#bookmark-close');
  return mark;
}

async function apply(page, mark, rejection = null) {
  await open(page);
  const text = typeof mark === 'string' ? mark : JSON.stringify(mark);
  await page.locator('#bookmark-file').setInputFiles({
    name: 'view.json', mimeType: 'application/json', buffer: Buffer.from(text),
  });
  await page.click('#bookmark-load');
  await page.waitForFunction(() => !byId('bookmark-dialog').open || !byId('bookmark-save').disabled, null, { timeout });
  const status = await page.textContent('#bookmark-message');
  if (rejection) {
    assert.ok(await page.isVisible('#bookmark-dialog'), 'Unexpected application: ' + text.slice(0, 20));
    assert.match(status, rejection);
    await page.click('#bookmark-close');
  } else {
    assert.ok(await page.isHidden('#bookmark-dialog'), status);
    await idle(page);
  }
}

async function setup(page, source, count) {
  const before = await page.evaluate(() => request);
  await page.locator('#file').setInputFiles(source);
  await page.waitForFunction(({ before, count }) => request > before && scene.info.points === count &&
    !editor.inputBusy() && !scene.lod && !byId('lod-label').hidden, { before, count }, { timeout });
  await page.selectOption('#field', 'rgb');
  await page.check('#lod-enable');
  await idle(page);
}

// A renamed file with the same bytes is the same cloud. A single colour
// change in the middle must fail even when length, bounds and XYZ agree.
function fixture(changed = false, filename = 'private-xyz.pcd', n = 81 * 61) {
  const raw = Buffer.alloc(n * 16);
  for (let i = 0; i < n; i++) {
    const x = i % 81 - 40, y = Math.floor(i / 81) - 30;
    raw.writeFloatLE(x, 16*i);
    raw.writeFloatLE(y, 16*i+4);
    raw.writeFloatLE(.15*x+.08*y, 16*i+8);
    raw.writeUInt32LE(0x509ac2, 16*i+12);
  }
  if (changed) raw[Math.floor(n/2) * 16 + 12]++;
  const header = Buffer.from(['VERSION 0.7','FIELDS x y z rgb','SIZE 4 4 4 4',
    'TYPE F F F U','WIDTH '+n,'HEIGHT 1','POINTS '+n,'DATA binary',''].join('\n'));
  return { name:filename, mimeType:'application/octet-stream', buffer:Buffer.concat([header,raw]) };
}

async function synthetic(page) {
  const n = 81*61;
  await setup(page, fixture(), n);
  await page.evaluate(() => {
    view = {yaw:.48,pitch:.73,zoom:2.2,panX:.032,panY:-.015};
    schedule();
  });
  await idle(page);
  const saved = await snapshot(page);
  const mark = await download(page);
  assert.equal(mark.zoom,2.2);
  assert.ok(!JSON.stringify(mark).includes('private'));
  await page.click('#reset');
  await idle(page);
  const before = await snapshot(page);
  const text = JSON.stringify(mark);
  for (const bad of [
    'not json', 'null', '[]', '{}', text+' '.repeat(1025), text.replace('{','{"zoom":3,'),
    text.replace('"zoom":2.2','"zoom":1e999'), {...mark, extra:true}, {...mark, moonpcd:2},
    {...mark,width:1e5}, {...mark,height:0}, {...mark,width:1920,height:1536},
    {...mark,size:2.3}, {...mark,yaw:8128}, {...mark,pitch:2}, {...mark,zoom:0.1799},
    {...mark,panX:null}, {...mark,panY:'0.2'}, {...mark,panY:undefined}, {...mark,refine:1},
    {...mark,file:'<script>window.bookmarkInjection=true</script>'},
    text.replace('{','{"__proto__":{"bookmarkInjection":true},'),
  ]) await apply(page,bad,/格式/);
  await apply(page,{...mark,panX:30},/范围/);
  await apply(page,{...mark,file:'a'.repeat(64)},/内容/);
  await apply(page,{...mark,size:3},/手动/);
  await apply(page,{...mark,refine:!mark.refine},/手动/);
  assert.deepEqual(await snapshot(page),before);
  assert.ok(!await page.evaluate(() => window.bookmarkInjection || ({}).bookmarkInjection));
  await page.click('#box');
  await apply(page,mark,/框选/);
  assert.equal(await page.getAttribute('#box','aria-pressed'),'true');
  await page.click('#box');
  await page.selectOption('#edit-scope','all');
  await apply(page,mark,/框选/);
  await page.selectOption('#edit-scope','preview');
  if (await page.getAttribute('#box','aria-pressed') === 'true') await page.click('#box');
  await page.evaluate(() => { selected.add(2); showSelection(); });
  await apply(page,mark,/选点/);
  assert.ok(await page.evaluate(() => selected.size===1 && selected.has(2)));
  await page.click('#clear');
  await page.evaluate(() => editor.setBusy(true));
  await apply(page,mark,/编辑/);
  assert.ok(await page.evaluate(() => editor.inputBusy()));
  await page.evaluate(() => editor.setBusy(false));
  await page.evaluate(() => { scene.lod.preview=true; });
  await apply(page,mark,/等待/);
  await page.evaluate(() => { scene.lod.preview=false; schedule(); });
  await idle(page);
  console.log('Invalid inputs and busy states rejected');
  await page.click('#detail-focus');
  await apply(page,mark,/操作|定位/);
  assert.ok(await page.evaluate(() => locating));
  await page.click('#detail-focus');
  await page.evaluate(() => {
    const read=Blob.prototype.arrayBuffer;
    let resolve;
    const pause = new Promise(r=>{resolve=r});
    window.releaseBookmark=()=>{Blob.prototype.arrayBuffer=read;resolve()};
    Blob.prototype.arrayBuffer=async function(){
      if(this.size>1024){window.bookmarkPaused=true;await pause}
      return read.call(this);
    };
  });
  await open(page);
  await page.locator('#bookmark-file').setInputFiles({
    name:'camera.json',mimeType:'application/json',buffer:Buffer.from(text)
  });
  await page.click('#bookmark-load');
  await page.waitForFunction(()=>window.bookmarkPaused);
  await page.keyboard.press('Escape');
  await page.evaluate(()=>window.releaseBookmark());
  await idle(page);
  assert.deepEqual(await snapshot(page),before);
  console.log('Cancellation passed');
  await setup(page,fixture(true),n);
  const changed = await snapshot(page);
  await apply(page,mark,/内容/);
  assert.deepEqual(await snapshot(page),changed);
  await setup(page,fixture(false,'renamed.pcd'),n);
  await page.setViewportSize({width:360,height:740});
  await idle(page);
  const narrow = await snapshot(page);
  await apply(page,mark);
  assert.deepEqual(await snapshot(page),saved);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=360));
  console.log('Identity test, re-open and narrow restore passed');
  const rect = await page.locator('#canvas').evaluate(c=>{
    c.scrollIntoView({block:'center'});
    const b=c.getBoundingClientRect();
    return {x:b.x,y:b.y,w:b.width,h:b.height};
  });
  const x=rect.x+rect.w/2,y=rect.y+rect.h/2;
  await page.mouse.move(x,y);
  await page.mouse.down({button:'middle'});
  await page.mouse.move(x+18,y-7,{steps:3});
  await page.mouse.up({button:'middle'});
  await idle(page);
  const moved = await snapshot(page);
  const f = Math.min(.36*saved.width,.6*saved.height) * saved.pose.zoom;
  assert.ok(Math.abs((moved.pose.panX-saved.pose.panX)*f - 18*saved.width/rect.w)<1.1);
  await page.click('#detail-focus');
  const at=await page.evaluate(()=>{
    const r=canvas.getBoundingClientRect();
    const p=scene.points.find(v=>Math.abs(v.sx-canvas.clientWidth/2)<30&&Math.abs(v.sy-canvas.clientHeight/2)<30);
    return [r.x+p.sx*r.width/canvas.clientWidth,r.y+p.sy*r.height/canvas.clientHeight];
  });
  await page.mouse.click(...at);
  await page.waitForFunction(()=>detailBack!==null);
  await idle(page);
  await apply(page,mark,/操作|定位/);
  await page.click('#detail-focus');
  await idle(page);
  assert.deepEqual(await snapshot(page),moved);
  await page.click('#bookmark-undo');
  await idle(page);
  assert.deepEqual(await snapshot(page),narrow);
  await apply(page,mark);
  const cdp=await page.context().newCDPSession(page);
  const touch=(type,d)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:d?
    [{x:x-d,y,id:1},{x:x+d,y,id:2}]:[]});
  await page.locator('#canvas').evaluate(c=>c.scrollIntoView({block:'center'}));
  await touch('touchStart',34);
  await touch('touchMove',52);
  await touch('touchEnd');
  await cdp.detach();
  await idle(page);
  assert.ok((await snapshot(page)).pose.zoom>mark.zoom*1.25);
  await page.click('#reset');
  await idle(page);
  assert.ok(await page.isHidden('#bookmark-undo'));
  assert.deepEqual(await snapshot(page),narrow);
  await apply(page,mark);
  await page.uncheck('#lod-enable');
  await page.waitForFunction(()=>byId('view-bookmark').hidden);
  assert.ok(await page.evaluate(()=>!canvas.parentElement.classList.contains('bookmark-frame')&&
    byId('view-bookmark').hidden&&byId('bookmark-undo').hidden));
  console.log('Synthetic validation, source identity, busy states, cancel, touch, pan, locate and undo passed.');
}

async function real(page) {
  // Use the same Alt-wheel anchor and shift as the optional real navigation
  // test. Coordinates specific to this fixture never enter the application.
  const layout = await page.addStyleTag({ content: '.stage, #canvas {width:800px;height:520px}' });
  await setup(page, path.resolve(process.env.BOOKMARK_PCD), 10653336);
  if (!await page.isChecked('#lod-refine')) await page.check('#lod-refine');
  await page.check('#lod-mesh');
  await page.check('#lod-infer');
  await page.evaluate(() => {
    view = { yaw: .48, pitch: .73, zoom: 4 };
    pointSize.value = 2.4;
    edl.value = .8;
    schedule();
  });
  await idle(page);
  const canvasElement = page.locator('#canvas');
  await canvasElement.scrollIntoViewIfNeeded();
  const box = await canvasElement.boundingBox();
  await page.mouse.move(box.x + 395, box.y + 255);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(box.x + 573, box.y + 181, { steps: 3 });
  await page.mouse.up({ button: 'middle' });
  await idle(page);
  await page.mouse.move(box.x + 280, box.y + 202);
  await page.keyboard.down('Alt');
  await page.mouse.wheel(0, -370);
  await page.keyboard.up('Alt');
  await page.waitForFunction(() => view.zoom > 6);
  await idle(page);
  const first = await snapshot(page), mark = await download(page, 'stand-6.97x');
  assert.ok(Math.abs(mark.zoom - 4 * Math.exp(.555)) < 1e-10);
  assert.equal(mark.width, 800); assert.equal(mark.height, 520); assert.equal(mark.refine, true);
  assert.ok(first.count === 65000 && first.inferred > 0 && first.mesh > 0);
  await page.evaluate(() => zoom(8.4 / view.zoom, { offsetX: 280, offsetY: 202 }));
  await idle(page);
  const second = await snapshot(page), edge = await download(page, 'stand-8.4x');
  assert.ok(Math.abs(edge.zoom - 8.4) < 1e-12);
  assert.equal(mark.file, edge.file);
  console.log('Saved', first, second);
  await page.click('#reset');
  await idle(page);
  const start = await snapshot(page);
  await apply(page, mark);
  assert.deepEqual(await snapshot(page), first);
  await page.locator('#canvas').scrollIntoViewIfNeeded();
  if (output) await canvasElement.screenshot({ path: path.join(output, 'restored-6.97x.png') });
  await apply(page, edge);
  assert.deepEqual(await snapshot(page), second);
  await page.locator('#canvas').scrollIntoViewIfNeeded();
  if (output) await canvasElement.screenshot({ path: path.join(output, 'restored-8.4x.png') });
  await page.click('#bookmark-undo');
  await idle(page);
  assert.deepEqual(await snapshot(page), start);
  await layout.evaluate(node => node.remove());
  await idle(page);
  await page.setViewportSize({ width: 360, height: 740 });
  await idle(page);
  const small = await snapshot(page);
  await apply(page, mark);
  assert.deepEqual(await snapshot(page), first);
  assert.ok(await page.evaluate(() => canvas.getBoundingClientRect().width <= 360 &&
    document.documentElement.scrollWidth <= 360));
  if (output) await page.locator('.stage').screenshot({ path: path.join(output, 'restored-narrow.png') });
  await page.click('#bookmark-undo');
  await idle(page);
  assert.deepEqual(await snapshot(page), small);
  if (output) fs.writeFileSync(path.join(output, 'real.json'), JSON.stringify({first,second,start,small}, null, 2));
  console.log('Real bookmarks passed');
}

// Instrument only the open File in the main page. View-specific refinement
// reads take place in a separate worker and are not fingerprint scans.
async function probe(page) {
  return page.evaluate(() => {
    const source = viewerSource();
    if (!window.bookmarkSlices) {
      const slice = Blob.prototype.slice;
      Blob.prototype.slice = function(start, end, ...rest) {
        if (this === window.bookmarkSlices.source) window.bookmarkSlices.blocks.push([start,end]);
        return slice.call(this,start,end,...rest);
      };
    }
    window.bookmarkSlices = { source, blocks:[] };
    return source.size;
  });
}
async function scans(page, size, n) {
  const expected = [];
  for (let i = 0; i < n; i++) {
    for (let start = 0; start < size; start += 4 * 1024 ** 2) {
      expected.push([start, start + 4 * 1024 ** 2]);
    }
  }
  assert.deepEqual(await page.evaluate(() => window.bookmarkSlices.blocks), expected);
}
function asFile(mark, index) {
  return { name:'view-' + index + '.json', mimeType:'application/json',
    buffer:Buffer.from(typeof mark === 'string' ? mark : JSON.stringify(mark)) };
}
async function batch(page, marks, reject = null) {
  await open(page);
  await page.locator('#bookmark-file').setInputFiles(typeof marks==='string'?marks:marks.map(asFile));
  const start = Date.now();
  await page.click('#bookmark-load');
  await page.waitForFunction(() => !byId('bookmark-dialog').open || !byId('bookmark-save').disabled, null, {timeout});
  const elapsed = Date.now() - start;
  const text = await page.textContent('#bookmark-message');
  if (reject) {
    assert.ok(await page.isVisible('#bookmark-dialog'));
    assert.match(text,reject);
    await page.click('#bookmark-close');
  } else {
    assert.ok(await page.isHidden('#bookmark-dialog'), text);
    await idle(page);
  }
  await page.waitForFunction(() => !byId('bookmark-file').files.length);
  return elapsed;
}
async function walk(page, delta) {
  const id = delta > 0 ? 'bookmark-next' : 'bookmark-prev';
  const start = Date.now();
  await page.click('#'+id, {timeout:12000});
  await idle(page);
  return Date.now()-start;
}
async function saveGroup(page, marks, name) {
  await open(page);
  const save = page.locator('#bookmark-save-group');
  assert.ok(await save.isVisible());
  assert.ok(await page.isHidden('#bookmark-load'));
  if (output) await page.locator('#bookmark-dialog').screenshot({path:path.join(output,'save-group.png')});
  const [dl] = await Promise.all([page.waitForEvent('download',{timeout}),save.click()]);
  assert.equal(dl.suggestedFilename(),'MoonPCD-views.json');
  const text = fs.readFileSync(await dl.path(),'utf8');
  assert.ok(Buffer.byteLength(text)<=17*1024 && !text.includes('.pcd'));
  assert.deepEqual(JSON.parse(text),marks);
  if (output && name) fs.writeFileSync(path.join(output,name+'.json'),text);
  await page.click('#bookmark-close');
  return text;
}
async function realBatch(page) {
  const folder = process.env.BOOKMARK_VIEWS;
  const data = name => JSON.parse(fs.readFileSync(path.join(folder,name+'.json'),'utf8'));
  const names = ['6.97','7.6','8.4','8.8','8.9'];
  if (fs.existsSync(path.join(folder,'stand-8.95x.json'))) names.push('8.95');
  const marks = names.map(name=>data('stand-'+name+'x'));
  const refs = [data('real').first, data('target-7.6'), data('real').second, data('target-8.8'), data('target-8.9')];
  if (names.includes('8.95')) refs.push(data('target-8.95'));
  await setup(page,path.resolve(process.env.BOOKMARK_PCD),10653336);
  await page.check('#lod-refine');
  await page.check('#lod-mesh');
  await page.check('#lod-infer');
  await page.evaluate(()=>{pointSize.value=2.4; edl.value=.8; schedule()});
  await idle(page);
  const before = await snapshot(page), size = await probe(page);
  const elapsed = await batch(page,marks);
  const report = { size, elapsed, visits:[] };
  const sequence = names.map((_,i)=>i);
  for (const index of [...sequence, ...sequence.slice(0,-1).reverse()]) {
    const time = report.visits.length ? await walk(page, index - report.visits.at(-1).index) : 0;
    const view = await snapshot(page), ref = refs[index];
    for (const key of ['pose','width','height','count','ids','rows','mesh','inferred']) assert.deepEqual(view[key],ref[key],names[index]+' '+key);
    assert.equal(await page.isDisabled('#bookmark-prev'),index===0);
    assert.equal(await page.isDisabled('#bookmark-next'),index===marks.length-1);
    await scans(page,size,1);
    console.log(index, names[index], view.ids.slice(0,12), time);
    report.visits.push({index,time,...view});
    if (index===2 && output && report.visits.length===3) {
      await page.screenshot({path:path.join(output,'batch.png')});
    }
  }
  await page.focus('#canvas');
  report.keyboard=[names[0]];
  for (let i=1;i<marks.length;i++) {
    await page.keyboard.press('Shift+ArrowRight');
    await atBookmark(page,i);
    const view=await snapshot(page);
    for (const key of Object.keys(view)) assert.deepEqual(view[key],report.visits[i][key],names[i]+' '+key);
    report.keyboard.push(names[i]);
  }
  if(output)await page.screenshot({path:path.join(output,'keyboard-last.png')});
  await page.focus('#bookmark-prev');
  await page.keyboard.press('ArrowLeft');
  await atBookmark(page,marks.length-2);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'bookmark-nav');
  await burst(page,-(marks.length-2));
  await atBookmark(page,0);
  assert.equal((await snapshot(page)).ids,refs[0].ids);
  await scans(page,size,1);
  console.log('Keyboard visits, reverse burst and one fingerprint passed',report.keyboard);
  const supplied=process.env.JOURNEY_GROUP;
  if(supplied) assert.deepEqual(JSON.parse(fs.readFileSync(supplied,'utf8')),marks);
  const group = await saveGroup(page,marks,supplied?'exported-views':'Autzen-views');
  await scans(page,size,2);
  await page.click('#bookmark-undo');
  await idle(page);
  assert.deepEqual(await snapshot(page),before);
  await probe(page);
  await batch(page,supplied||[group]);
  for (const i of sequence) {
    if (i) await walk(page,1);
    const view=await snapshot(page);
    for (const key of Object.keys(view)) assert.deepEqual(view[key],report.visits[i][key],names[i]+' '+key);
    await scans(page,size,1);
  }
  console.log('Ordered JSON group of',group.length,'bytes matched all',marks.length,'views in one scan');
  await page.click('#bookmark-undo');
  await idle(page);
  assert.deepEqual(await snapshot(page),before);
  assert.ok(await page.isHidden('#bookmark-nav'));
  await scans(page,size,1);
  const separate = await batch(page,[marks[0]]);
  assert.ok(await page.isHidden('#bookmark-nav'));
  await scans(page,size,2);
  console.log('Verified',marks.length,'views in one scan of',size,'bytes, import ms',elapsed,'separate import ms',separate);
  if (output) fs.writeFileSync(path.join(output,'batch-real.json'),JSON.stringify({...report,separate},null,2));
  await page.click('#bookmark-undo');
  await idle(page);
  await page.uncheck('#lod-refine');
  await page.click('#surface-preview');
  await idle(page);
  await differentSettings(page);
  const original = await snapshot(page);
  await probe(page);
  await offer(page,[marks[0],marks[3]]);
  assert.deepEqual(await snapshot(page),original);
  await scans(page,size,0);
  if (output) await page.screenshot({path:path.join(output,'offer-desktop.png')});
  await adopt(page);
  const visits=[];
  for (const index of [0,3]) {
    if (index) await walk(page,1);
    const view=await snapshot(page);
    for (const key of ['pose','width','height','count','ids','rows','mesh','inferred'])
      assert.deepEqual(view[key],refs[index][key],key);
    assert.deepEqual(view.settings,report.visits[index].settings);
    visits.push(view);
    if (output) await page.locator('#canvas').screenshot({path:path.join(output,'adopt-'+names[index]+'.png')});
  }
  await page.click('#bookmark-undo');
  await idle(page);
  assert.deepEqual(await snapshot(page),original);
  await scans(page,size,1);
  if (output) fs.writeFileSync(path.join(output,'adopt-real.json'),JSON.stringify({original,visits},null,2));
  console.log('Confirmed two views in one scan, compared with matching settings, undid both');
}

async function differentSettings(page) {
  await page.evaluate(()=>{pointSize.value=1.6;pointSize.dispatchEvent(new Event('input'))});
  await idle(page);
  assert.ok(!await page.isChecked('#lod-refine'));
}
async function offer(page, marks) {
  await open(page);
  await page.locator('#bookmark-file').setInputFiles(marks.map(asFile));
  assert.ok(await page.isHidden('#bookmark-adopt'));
  await page.click('#bookmark-load');
  await page.waitForFunction(()=>!byId('bookmark-save').disabled || !byId('bookmark-dialog').open);
  assert.ok(await page.isVisible('#bookmark-adopt'),await page.textContent('#bookmark-message'));
  assert.match(await page.textContent('#bookmark-message'),/手动/);
}
async function adopt(page, reject=false, keyboard=false) {
  if (keyboard) await page.press('#bookmark-adopt','Enter');
  else await page.click('#bookmark-adopt');
  await page.waitForFunction(()=>!byId('bookmark-save').disabled || !byId('bookmark-dialog').open,null,{timeout});
  assert.equal(await page.isVisible('#bookmark-dialog'),reject,await page.textContent('#bookmark-message'));
  assert.ok(await page.isHidden('#bookmark-adopt'));
  if (reject) await page.click('#bookmark-close');
  await idle(page);
}
async function syntheticAdopt(page) {
  const n = 81*820;
  await setup(page,fixture(false,'more.pcd',n),n);
  await page.uncheck('#lod-refine');
  await differentSettings(page);
  const before=await snapshot(page);
  const a={...await download(page),size:2.4,refine:true,width:800,height:520,zoom:2.2};
  const b={...a,zoom:3};
  const size=await probe(page);
  await batch(page,[a,{...b,refine:false}],/分批/);
  await offer(page,[a,b]);
  await page.evaluate(()=>byId('bookmark-adopt').click());
  assert.ok(await page.isVisible('#bookmark-adopt'));
  await page.locator('#bookmark-file').setInputFiles(['{}'].map(asFile));
  assert.ok(await page.isHidden('#bookmark-adopt'));
  await page.click('#bookmark-close');
  await scans(page,size,0);
  await offer(page,[{...a,file:'0'.repeat(64)}]);
  await adopt(page,true);
  assert.match(await page.textContent('#bookmark-message'),/内容/);
  assert.deepEqual(await snapshot(page),before);
  await scans(page,size,1);
  await offer(page,[a,b]);
  await adopt(page);
  await walk(page,1);
  const adopted=await snapshot(page);
  assert.deepEqual(adopted.settings,before.settings.map((v,i)=>i===0?'2.4':i===4?true:v));
  assert.equal(adopted.pose.zoom,3);
  await batch(page,[a,'{}'],/格式/);
  assert.deepEqual(await snapshot(page),adopted);
  assert.match(await page.textContent('#bookmark-position'),/2\/2/);
  await scans(page,size,2);
  await page.click('#surface-preview');
  await idle(page);
  await page.click('#surface-adjust');
  await page.click('#bookmark-undo');
  await idle(page);
  await page.click('#surface-preview');
  await idle(page);
  assert.deepEqual(await snapshot(page),before);
  assert.equal(await page.textContent('#size-label'),'1.6');
  await offer(page,[{...a,refine:false}]);
  await adopt(page,false,true);
  assert.ok(!await page.isChecked('#lod-refine'));
  assert.equal(await page.textContent('#size-label'),'2.4');
  await offer(page,[a,b]);
  await adopt(page);
  assert.ok(await page.isChecked('#lod-refine'));
  await offer(page,[{...b,refine:false}]);
  await adopt(page);
  assert.ok(await page.isHidden('#bookmark-nav') && !await page.isChecked('#lod-refine'));
  await page.click('#bookmark-undo');
  await idle(page);
  assert.deepEqual(await snapshot(page),before);
  await offer(page,[a]);
  await adopt(page);
  await page.click('#reset');
  await idle(page);
  assert.deepEqual(await snapshot(page),before);
  await page.setViewportSize({width:360,height:740});
  await idle(page);
  const narrow=await snapshot(page);
  for (const replace of [false,true]) {
    await offer(page,[a,b]);
    const box=await page.locator('#bookmark-adopt').boundingBox();
    assert.ok(box.x>=0 && box.x+box.width<=360 && box.y>=0 && box.y+box.height<=740);
    if (output && !replace) await page.screenshot({path:path.join(output,'offer-mobile.png')});
    await page.evaluate(()=>{
      const read=Blob.prototype.arrayBuffer;
      let resume;
      const pause=new Promise(r=>{resume=r});
      window.delayed=false;
      window.release=()=>{Blob.prototype.arrayBuffer=read;resume()};
      Blob.prototype.arrayBuffer=async function() {
        if(this.size>1024){window.delayed=true;await pause}
        return read.call(this);
      };
    });
    await page.click('#bookmark-adopt');
    await page.waitForFunction(()=>window.delayed);
    assert.deepEqual(await snapshot(page),narrow);
    if (replace) await setup(page,fixture(true,'different.pcd',n),n);
    else await page.keyboard.press('Escape');
    await page.evaluate(()=>window.release());
    await idle(page);
    assert.ok(await page.isHidden('#bookmark-undo') && await page.isHidden('#bookmark-nav'));
    assert.deepEqual((await snapshot(page)).settings,narrow.settings);
    if (!replace) assert.deepEqual(await snapshot(page),narrow);
  }
  console.log('Explicit adoption, stale inputs, failed identity, mixed batch, preset undo, cancel and file switch passed');
}

async function syntheticBatch(page) {
  const n = 81*61;
  await page.setViewportSize({width:1380,height:950});
  await setup(page,fixture(),n);
  const a = {...await download(page), width:800,height:520,zoom:2.2};
  const b = {...a, width:860,height:480,zoom:3.1};
  const before = await snapshot(page), size = await probe(page);
  const hidden = async () => {
    assert.ok(await page.isHidden('#bookmark-nav'));
    assert.equal(await page.textContent('#bookmark-position'),'');
    assert.ok(await page.isHidden('#bookmark-undo'));
  };
  for (const [values,reason] of [
    [Array(17).fill(a),/16/], [[a, ' '.repeat(1025)], /第 2.*格式/],
    [[a, {...b,extra:true}], /第 2.*格式/],
    [[a, {...b,panY:32}], /第 2.*范围/],
    [[a, {...b,file:'a'.repeat(64)}], /第 2.*不一致/],
    [[a, {...b,refine:!a.refine}], /第 2.*分批/],
    [[a, {...b,size:3}], /第 2.*分批/],
  ]) {
    await batch(page,values,reason);
    await hidden();
    await scans(page,size,0);
    assert.deepEqual(await snapshot(page),before);
  }
  console.log('Bad final entries rejected atomically before reading the cloud');
  await page.evaluate(()=>{
    const read = Blob.prototype.arrayBuffer;
    let resume;
    const wait = new Promise(r=>resume=r);
    window.continueRead = () => { Blob.prototype.arrayBuffer=read;resume() };
    Blob.prototype.arrayBuffer = async function(){
      if (this.size > 1024) { window.batchWaiting=true; await wait; }
      return read.call(this);
    };
  });
  await open(page);
  await page.locator('#bookmark-file').setInputFiles([a,b].map(asFile));
  await page.click('#bookmark-load');
  await page.waitForFunction(()=>window.batchWaiting);
  await page.keyboard.press('Escape');
  await page.waitForFunction(()=>!byId('bookmark-file').files.length);
  await page.evaluate(()=>window.continueRead());
  await idle(page);
  await hidden();
  assert.deepEqual(await snapshot(page),before);
  await probe(page);
  await batch(page,[a,b,...Array(14).fill(a)]);
  await scans(page,size,1);
  assert.match(await page.textContent('#bookmark-position'),/1\/16/);
  await page.click('#detail-focus');
  assert.ok(await page.isDisabled('#bookmark-next'));
  await page.keyboard.press('Escape');
  assert.ok(await page.isEnabled('#bookmark-next'));
  await page.click('#box');
  await page.waitForFunction(()=>byId('bookmark-next').disabled,null,{timeout:4000});
  assert.equal((await snapshot(page)).pose.zoom,a.zoom);
  await page.click('#box');
  await page.evaluate(()=>{pointSize.value=3;pointSize.dispatchEvent(new Event('input'))});
  await idle(page);
  assert.ok(await page.isDisabled('#bookmark-next'));
  await page.evaluate(size=>{pointSize.value=size;pointSize.dispatchEvent(new Event('input'))},a.size);
  await idle(page);
  await walk(page,1);
  assert.equal((await snapshot(page)).pose.zoom,b.zoom);
  await scans(page,size,1);
  await page.click('#reset');
  await idle(page);
  await hidden();
  assert.deepEqual(await snapshot(page),before);
  await page.setViewportSize({width:360,height:740});
  await idle(page);
  const narrow = await snapshot(page);
  await batch(page,[a,b]);
  await walk(page,1);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=360));
  if (output) await page.locator('#bookmark-nav').screenshot({path:path.join(output,'narrow-batch.png')});
  await page.click('#bookmark-undo');
  await idle(page);
  await hidden();
  assert.deepEqual(await snapshot(page),narrow);
  await scans(page,size,2);
  await page.setViewportSize({width:1380,height:950});
  await idle(page);
  if (await page.isVisible('#canvas-expand')) {
    await page.click('#canvas-expand');
    await idle(page);
    await batch(page,[a,b]);
    await walk(page,1);
    const fixed = await snapshot(page);
    await page.click('#canvas-expand');
    await idle(page);
    assert.deepEqual(await snapshot(page),fixed);
    await walk(page,-1);
    await page.click('#bookmark-undo');
    await idle(page);
    await hidden();
    console.log('Expanded frame coexistence passed');
  }
  await batch(page,[a,b]);
  await setup(page,fixture(true),n);
  await hidden();
  await probe(page);
  await batch(page,[a,b],/内容/);
  await scans(page,size,1);
  await hidden();
  await setup(page,fixture(false,'renamed.pcd'),n);
  await batch(page,[a,b]);
  await page.evaluate(()=>{selected.add(2);showSelection();schedule()});
  await idle(page);
  assert.ok(await page.isDisabled('#bookmark-next'));
  page.once('dialog',d=>d.accept());
  await page.click('#edit-delete');
  await page.waitForFunction(n=>scene.info.points===n-1&&!editor.inputBusy(),n);
  await hidden();
  await page.click('#edit-undo');
  await page.waitForFunction(n=>scene.info.points===n&&!editor.inputBusy(),n);
  await hidden();
  console.log('Batch bounds, cancellation, selection, settings, reset, narrow layout, file change and edit passed');
  if (output) fs.writeFileSync(path.join(output,'batch-synthetic.json'),JSON.stringify({
    samples:n, invalidCases:7, expanded:await page.isVisible('#canvas-expand'), result:'passed'
  },null,2));
}

async function atBookmark(page,index) {
  await page.waitForFunction(n=>byId('bookmark-position').textContent.startsWith('书签 '+n+'/'),index+1,{timeout});
  await idle(page);
}
// Dispatch a deterministic key burst within one task, including repeat.
async function burst(page,n) {
  await page.evaluate(n=>{
    for(let i=0;i<Math.abs(n);i++){
      const e=new KeyboardEvent('keydown',{bubbles:true,cancelable:true,key:n>0?'ArrowRight':'ArrowLeft',
        shiftKey:document.activeElement===canvas,repeat:i!==0});
      if(document.activeElement.dispatchEvent(e))throw Error('Navigation key unhandled');
    }
  },n);
}
async function syntheticKeys(page) {
  await page.setViewportSize({width:360,height:740});
  await setup(page,fixture(),81*61);
  const mark=await download(page);
  const marks=[2,2.2,2.5,3,3.5,4].map(zoom=>({...mark,width:800,height:520,zoom}));
  const before=await snapshot(page),size=await probe(page);
  await batch(page,marks);
  await page.evaluate(()=>{
    window.keyPoses=[];
    const post=Worker.prototype.postMessage;
    Worker.prototype.postMessage=function(msg,...rest) {
      if(msg.id&&msg.camera) {
        keyPoses.push(msg.camera.view.zoom);
        if(window.pauseKey) {
          window.pauseKey=false;
          const receive=this.onmessage;
          this.onmessage=e=>{
            if(e.data.id!==msg.id||e.data.kind!=='view') return receive.call(this,e);
            this.onmessage=receive;
            window.releaseKey=()=>{
              window.releaseKey=null;
              receive.call(this,e);
            };
          };
        }
      }
      return post.call(this,msg,...rest);
    };
    window.endKeys=()=>{Worker.prototype.postMessage=post};
  });
  await page.focus('#canvas');
  await page.keyboard.press('ArrowRight');
  await idle(page);
  assert.equal((await snapshot(page)).pose.yaw,mark.yaw+.12);
  await page.evaluate(()=>{window.keyPoses=[]});
  await burst(page,5);
  await atBookmark(page,5);
  assert.deepEqual(await page.evaluate(()=>keyPoses),[4]);
  await page.focus('#bookmark-prev');
  await page.keyboard.press('ArrowLeft');
  await atBookmark(page,4);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'bookmark-nav');
  if (output) await page.locator('#bookmark-nav').screenshot({path:path.join(output,'keyboard-mobile.png')});
  await burst(page,-4);
  await atBookmark(page,0);
  assert.deepEqual(await page.evaluate(()=>keyPoses),[4,3.5,2]);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=360));
  await page.evaluate(()=>{
    const send=node=>node.dispatchEvent(new KeyboardEvent('keydown',{
      bubbles:true,cancelable:true,key:'ArrowRight',shiftKey:true}));
    canvas.focus();send(canvas);
    for(const id of ['size','field','clear','view-bookmark']){
      const el=byId(id);el.focus();
      if(!send(el))throw Error(id+' intercepted');
    }
    byId('view-bookmark').click();
    if(!send(byId('bookmark-close')))throw Error('Dialog intercepted');
    byId('bookmark-close').click();
  });
  await page.waitForTimeout(150);
  assert.equal((await snapshot(page)).pose.zoom,2);
  await page.focus('#canvas');
  await page.evaluate(()=>{window.keyPoses=[];window.pauseKey=true});
  await page.keyboard.press('Shift+ArrowRight');
  await page.waitForFunction(()=>!!window.releaseKey);
  await burst(page,4);
  await page.waitForTimeout(150);
  assert.deepEqual(await page.evaluate(()=>keyPoses),[2.2]);
  assert.match(await page.textContent('#bookmark-position'),/待切 6\/6/);
  if (output) await page.locator('#bookmark-nav').screenshot({path:path.join(output,'waiting.png')});
  await page.evaluate(()=>window.releaseKey());
  await atBookmark(page,5);
  assert.deepEqual(await page.evaluate(()=>keyPoses),[2.2,4]);
  const menu=page.locator('#bookmark-jump');
  assert.equal(await menu.inputValue(),'6');
  await page.evaluate(()=>{window.keyPoses=[]});
  await menu.selectOption('1');await atBookmark(page,0);
  assert.deepEqual(await page.evaluate(()=>keyPoses),[2]);
  // A native direct choice can also restore the current view after motion.
  await page.focus('#canvas');await page.keyboard.press('ArrowRight');await idle(page);
  assert.equal(await menu.inputValue(),'');
  await menu.selectOption('1');await atBookmark(page,0);
  assert.equal((await snapshot(page)).pose.yaw,mark.yaw);
  await menu.press('End');await atBookmark(page,5);
  assert.equal(await menu.inputValue(),'6');
  // Coalesce native choices before dispatch, and while a real view is in flight.
  await page.evaluate(()=>{
    window.keyPoses=[];
    window.chooseMany=numbers=>{
      const select=byId('bookmark-jump');
      for(const number of numbers){
        select.value=number;
        select.dispatchEvent(new Event('change',{bubbles:true}));
      }
    };
    window.chooseMany([2,4,5,1]);
  });
  await atBookmark(page,0);
  assert.deepEqual(await page.evaluate(()=>keyPoses),[2]);
  await page.evaluate(()=>{window.pauseKey=true});
  await menu.selectOption('4');
  await page.waitForFunction(()=>!!window.releaseKey);
  assert.ok(await menu.isEnabled());
  await page.evaluate(()=>window.chooseMany([5,2,6]));
  await page.waitForTimeout(160);
  assert.match(await page.evaluate(()=>byId('bookmark-jump').selectedOptions[0].label),/待切 6\/6/);
  assert.deepEqual(await page.evaluate(()=>keyPoses),[2,3]);
  if(output)await page.locator('#bookmark-nav').screenshot({path:path.join(output,'jump-wait.png')});
  await page.evaluate(()=>window.releaseKey());await atBookmark(page,5);
  assert.deepEqual(await page.evaluate(()=>keyPoses),[2,3,4]);
  await page.evaluate(()=>{selected.add(3);showSelection();schedule()});
  await idle(page);
  assert.ok(await menu.isDisabled());
  await page.click('#clear');await idle(page);
  await page.focus('#canvas');
  await page.evaluate(()=>{window.pauseKey=true});
  await page.keyboard.press('Shift+ArrowLeft');
  await page.waitForFunction(()=>!!window.releaseKey);
  await burst(page,-2);
  await menu.selectOption('2');
  await page.click('#bookmark-undo');
  await page.evaluate(()=>{window.releaseKey();window.endKeys()});
  await idle(page);
  assert.deepEqual(await snapshot(page),before);
  assert.ok(await page.isHidden('#bookmark-nav'));
  assert.equal(await menu.locator('option').count(),0);
  await scans(page,size,1);
  console.log('Direct jump, same-pose restore, busy final choice, selection lock and stale undo passed');
  console.log('Narrow keyboard coalescing, buttons, focus, controls, delayed reply and undo passed');
}
async function syntheticGroup(page) {
  await page.setViewportSize({width:360,height:740});
  await setup(page,fixture(),81*61);
  const a = {...await download(page),width:800,height:520,zoom:3};
  const b = {...a,width:810,zoom:2}, c = {...a,height:480,zoom:2.5};
  const before = await snapshot(page), size = await probe(page);
  const raw = JSON.stringify(a), pad = raw.replace('{','{'+' '.repeat(1024-raw.length));
  await batch(page,['['+Array(16).fill(pad).join(',')+']']);
  assert.match(await page.textContent('#bookmark-position'),/1\/16/);
  await page.selectOption('#bookmark-jump','16');await atBookmark(page,15);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=360));
  if(output)await page.locator('#bookmark-nav').screenshot({path:path.join(output,'jump-16.png')});
  await page.click('#bookmark-undo');
  await idle(page);
  await batch(page,[a,b,c]);
  await walk(page,1);
  await page.focus('#canvas');
  await page.keyboard.press('ArrowRight');
  await idle(page);
  assert.notEqual((await snapshot(page)).pose.yaw,b.yaw);
  const group = await saveGroup(page,[a,b,c]);
  await scans(page,size,3);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=360));
  await page.click('#bookmark-undo');
  await idle(page);
  assert.deepEqual(await snapshot(page),before);
  await open(page);
  assert.ok(await page.isHidden('#bookmark-save-group'));
  await page.click('#bookmark-close');
  await probe(page);
  await batch(page,[group]);
  for (const expected of [a,b,c]) {
    if (expected!==a) await walk(page,1);
    const view = await snapshot(page);
    assert.deepEqual([view.pose.zoom,view.pose.yaw,view.width,view.height],
      [expected.zoom,expected.yaw,expected.width,expected.height]);
  }
  await scans(page,size,1);
  const last=await snapshot(page);
  for (const [items,reason] of [
    [[[a]],/格式/], [[Array(17).fill(a)],/16/], [[group+' '.repeat(17*1024)],/格式/],
    [['['+raw+','+pad.replace('{','{ ')+']'],/第 2.*格式/],
    [['['+raw+','+raw.replace('{','{"zoom":3,')+']'],/第 2.*格式/],
    [['['+raw+',\u00a0'+raw+']'],/格式/], [[group,b],/单独/], [[a,group],/单独/],
    [[[a,[b,c]]],/格式/], [[[a,{...b,path:'file:///private'}]],/格式/],
    [[[a,b,{...c,file:'0'.repeat(64)}]],/不一致/],
    [[[a,b,{...c,refine:!a.refine}]],/分批/], [[[a,b,{...c,panX:31}]],/范围/],
  ]) {
    await batch(page,items,reason);
    await scans(page,size,1);
    assert.match(await page.textContent('#bookmark-position'),/3\/3/);
    assert.deepEqual(await snapshot(page),last);
  }
  await batch(page,[[a,b].map(m=>({...m,file:'0'.repeat(64)}))],/内容/);
  await scans(page,size,2);
  assert.deepEqual(await snapshot(page),last);
  // A cancelled save must not download or clear the current batch.
  let downloaded=false;
  const onDownload=()=>{downloaded=true};
  page.on('download',onDownload);
  await page.evaluate(()=>{
    const read=Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer=async function(){
      if(this.size>1024) await new Promise(resume=>{
        window.resumeGroup=()=>{Blob.prototype.arrayBuffer=read;resume()};
      });
      return read.call(this);
    };
  });
  await open(page);
  await page.click('#bookmark-save-group');
  await page.waitForFunction(()=>!!window.resumeGroup);
  await page.keyboard.press('Escape');
  await page.evaluate(()=>window.resumeGroup());
  await idle(page);
  assert.deepEqual(await snapshot(page),last);
  assert.match(await page.textContent('#bookmark-position'),/3\/3/);
  await scans(page,size,3);
  await page.click('#bookmark-undo');
  await idle(page);
  await offer(page,[JSON.stringify([a,b].map(m=>({...m,size:3})),null,2)]);
  await scans(page,size,3);
  await adopt(page);
  await scans(page,size,4);
  assert.equal((await snapshot(page)).settings[0],'3');
  await page.click('#bookmark-undo');
  await idle(page);
  assert.deepEqual(await snapshot(page),before);
  page.off('download',onDownload);
  assert.ok(!downloaded);
  console.log('Ordered group saved independently of moved camera, size limits, mixed inputs, identity and adoption passed');
}
async function syntheticDrop(page) {
  const n=81*61;
  await page.setViewportSize({width:360,height:740});
  await setup(page,fixture(),n);
  const a={...await download(page),width:800,height:520,zoom:2.5}, b={...a,zoom:3};
  const before=await snapshot(page),size=await probe(page);
  const drop=(marks,target='canvas')=>page.evaluate(({marks,target})=>{
    const dataTransfer=new DataTransfer();
    if(target==='reopen'){byId('bookmark-dialog').close();target='canvas'}
    for(const [i,m] of marks.entries())dataTransfer.items.add(
      new File([JSON.stringify(m)],m===null?'other.pcd':i+'.JSON'));
    for(const type of ['dragover','drop'])if(byId(target).dispatchEvent(
      new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer})))throw Error('Uncaught file drag');
  },{marks,target});
  const count=()=>page.evaluate(()=>byId('bookmark-file').files.length);
  const applyDrop=async()=>{
    await page.click('#bookmark-load');
    await page.waitForFunction(()=>!byId('bookmark-dialog').open||!byId('bookmark-save').disabled);
  };
  await page.evaluate(()=>{
    const read=File.prototype.text;
    window.dropReads=0;
    File.prototype.text=function(){window.dropReads++;return read.call(this)};
  });
  for (const items of [[a,null],Array(17).fill(a),[' '.repeat(18*1024)]]) {
    await drop(items);
    assert.ok(await page.isHidden('#bookmark-dialog'));
  }
  await page.click('#box');await drop([a]);
  assert.ok(await page.isHidden('#bookmark-dialog'));
  assert.equal(await page.getAttribute('#box','aria-pressed'),'true');
  await page.click('#box');
  await drop([a,b]);
  assert.equal(await count(),2);
  await drop([b],'reopen');
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
  assert.equal(await count(),1);
  assert.ok(await page.isEnabled('#bookmark-load'));
  await drop([[a,{...b,extra:true}]],'bookmark-file');
  assert.equal(await count(),1);
  assert.equal(await page.evaluate(()=>dropReads),0);
  await scans(page,size,0);
  assert.deepEqual(await snapshot(page),before);
  if(output)await page.locator('#bookmark-dialog').screenshot({path:path.join(output,'dropped.png')});
  await applyDrop();
  assert.match(await page.textContent('#bookmark-message'),/第 2.*格式/);
  await drop([{...a,size:3}],'bookmark-dialog');await applyDrop();
  assert.ok(await page.isVisible('#bookmark-adopt'));
  await drop([a,null],'bookmark-file');
  assert.ok(await page.isHidden('#bookmark-adopt')&&await page.isDisabled('#bookmark-load'));
  assert.equal(await count(),0);
  // A native picker can be set to show all extensions. Even a valid
  // bookmark renamed to .pcd must not join this batch.
  const reads=await page.evaluate(()=>dropReads);
  await page.locator('#bookmark-file').setInputFiles([asFile(a,0),{...asFile(b,1),name:'other.PCD'}]);
  await applyDrop();
  assert.match(await page.textContent('#bookmark-message'),/打开 PCD.*单独/);
  assert.equal(await page.evaluate(()=>dropReads),reads);
  await scans(page,size,0);
  // A replacement must invalidate the old fingerprint before it finishes.
  await page.evaluate(()=>{
    const read=Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer=async function(){
      if(this.size>1024)await new Promise(r=>{window.resumeDrop=()=>{Blob.prototype.arrayBuffer=read;r()}});
      return read.call(this);
    };
  });
  await drop([a],'bookmark-dialog');
  await page.click('#bookmark-load');
  await page.waitForFunction(()=>!!window.resumeDrop);
  await drop([[b,a]],'bookmark-dialog');
  await page.evaluate(()=>window.resumeDrop());
  await idle(page);
  assert.deepEqual(await snapshot(page),before);
  assert.ok(await page.isEnabled('#bookmark-load'));
  await applyDrop();await idle(page);
  assert.equal((await snapshot(page)).pose.zoom,b.zoom);
  await walk(page,1);
  assert.equal((await snapshot(page)).pose.zoom,a.zoom);
  await scans(page,size,2);
  await page.click('#bookmark-undo');await idle(page);
  assert.deepEqual(await snapshot(page),before);
  await drop([a,b]);
  await setup(page,fixture(true),n);
  assert.ok(await page.isHidden('#bookmark-dialog'));
  assert.equal(await count(),0);
  const changed=await snapshot(page);
  await probe(page);
  await drop([a,b]);await applyDrop();
  assert.match(await page.textContent('#bookmark-message'),/内容/);
  await scans(page,size,1);
  assert.deepEqual(await snapshot(page),changed);
  await page.click('#bookmark-close');
  await page.evaluate(()=>{selected.add(2);showSelection();schedule()});
  await drop([a]);
  assert.ok(await page.isHidden('#bookmark-dialog')&&await page.evaluate(()=>selected.has(2)));
  page.once('dialog',d=>d.accept());
  await page.click('#edit-delete');
  await page.waitForFunction(n=>scene.info.points===n-1&&!editor.inputBusy(),n);
  await drop([a]);
  assert.ok(await page.isHidden('#bookmark-dialog'));
  assert.ok(await page.evaluate(()=>editor.bookmarkBlocked()));
  console.log('Drop preselection, mixed files, stale checks, replacement, file switch, edit and identity passed');
}
// The hidden test input supplies actual file handles to the drag event. The
// product's own file inputs, decoder, index and verification stay untouched.
async function pairedDrop(page) {
  const real=!!process.env.BOOKMARK_PCD;
  const expectDialog=()=>page.isVisible('#companion-dialog');
  const shoot=async name=>{if(output)await page.screenshot({path:path.join(output,name+'.png')})};
  const drop=async(files,target='canvas')=>{
    await page.evaluate(()=>{
      const area=document.createElement('input');
      area.type='file';area.id='drag-source';area.hidden=area.multiple=true;
      document.body.appendChild(area);
    });
    await page.locator('#drag-source').setInputFiles(files);
    await page.evaluate(target=>{
      const input=byId('drag-source'), dataTransfer=new DataTransfer();
      for(const file of input.files)dataTransfer.items.add(file);
      input.remove();
      for(const type of ['dragover','drop'])byId(target).dispatchEvent(
        new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer}));
    },target);
  };
  const ready=async()=>{
    await page.waitForFunction(()=>byId('bookmark-dialog').open&&!byId('bookmark-load').disabled,null,{timeout});
    await idle(page);
    assert.ok(await page.evaluate(()=>surfaceSession&&byId('bookmark-file').files.length===1&&
      !byId('bookmark-dialog').hidden&&!byId('bookmark-undo').offsetWidth&&!window.markReads));
  };
  const observe=()=>page.evaluate(()=>{
    window.markReads=0;
    const text=File.prototype.text;
    File.prototype.text=function(){if(/\.json$/i.test(this.name))window.markReads++;return text.call(this)};
  });
  const choose=async()=>{
    await page.click('#bookmark-load');
    await page.waitForFunction(()=>!byId('bookmark-dialog').open||!byId('bookmark-save').disabled,null,{timeout});
    if(await page.isVisible('#bookmark-adopt'))await page.click('#bookmark-adopt');
    await page.waitForFunction(()=>!byId('bookmark-dialog').open||!byId('bookmark-save').disabled,null,{timeout});
    await idle(page);
  };
  if(real) {
    const read=name=>JSON.parse(fs.readFileSync(path.join(process.env.BOOKMARK_VIEWS,name+'.json')));
    const refs=[read('real').first,read('target-7.6'),read('real').second,read('target-8.8'),read('target-8.9'),read('target-8.95')];
    await observe();
    await drop([process.env.JOURNEY_GROUP,process.env.BOOKMARK_PCD]);
    assert.ok(await expectDialog());
    await shoot('confirm');
    await page.click('#companion-open');
    await ready();
    const initial=await snapshot(page), size=await probe(page);
    await shoot('ready');
    await choose();
    assert.ok(await page.isHidden('#bookmark-dialog'),await page.textContent('#bookmark-message'));
    await page.click('#surface-adjust');
    const views=[];
    for(const [i,ref] of refs.entries()){
      if(i)await walk(page,1);else await idle(page);
      const current=await snapshot(page);
      for(const key of ['pose','width','height','count','ids','rows','mesh','inferred'])
        assert.deepEqual(current[key],ref[key],i+' '+key);
      await scans(page,size,1);
      if(i===1)await shoot('stand');
      views.push(current);
      console.log('Pair',i+1,current.pose.zoom,current.ids.slice(0,12),current.mesh,current.inferred);
    }
    await page.click('#bookmark-undo');await idle(page);
    assert.deepEqual(await snapshot(page),initial);
    if(output)fs.writeFileSync(path.join(output,'visits.json'),JSON.stringify({size,initial,views},null,2));
    console.log('Autzen group, one fingerprint and undo passed');
    return;
  }
  await setup(page,fixture(),81*61);
  const a={...await download(page),size:3.2,width:800,height:520,zoom:2.5};
  const pair=[fixture(),asFile([a,{...a,zoom:3}],0)];
  // A file offer is cancellable even before the first example is decoded.
  await page.addInitScript(()=>{
    const send=Worker.prototype.postMessage;
    Worker.prototype.postMessage=function(...args){
      Worker.prototype.postMessage=send;
      window.startDemo=()=>send.apply(this,args);
    };
  });
  await page.setViewportSize({width:360,height:740});await page.reload();
  await page.waitForFunction(()=>!!window.startDemo&&!scene);
  await observe();
  await drop(pair);assert.ok(await expectDialog());
  await page.keyboard.press('Escape');assert.ok(!await expectDialog());
  await drop(pair);await page.click('#companion-open');await ready();
  assert.ok(await page.evaluate(()=>viewerSource() instanceof File));
  await page.click('#bookmark-close');await page.click('#demo');
  await page.waitForFunction(()=>typeof viewerSource()==='string'&&!editor.inputBusy());
  const sample=await page.evaluate(()=>viewerSource());
  for(const bad of [[pair[0],fixture()], [...pair,fixture()], [pair[0],asFile(' '.repeat(17*1024+1),0)]]) {
    await drop(bad);assert.ok(!await expectDialog());
  }
  await drop(pair);assert.ok(await expectDialog());await shoot('confirm-360');
  assert.ok(await page.evaluate(()=>byId('companion-dialog').scrollWidth<=byId('companion-dialog').clientWidth));
  await page.click('#companion-cancel');assert.equal(await page.evaluate(()=>viewerSource()),sample);
  // A second open while the decoder is outstanding cancels the companion.
  await drop(pair);
  await page.evaluate(()=>byId('companion-open').addEventListener('click',()=>byId('demo').click(),{once:true}));
  await page.click('#companion-open');
  await page.waitForFunction(()=>!editor.inputBusy()&&typeof viewerSource()==='string');
  assert.ok(await page.isHidden('#bookmark-dialog'));
  // A comparison dialog opened during decode must not acquire a second modal.
  await drop(pair);
  await page.evaluate(()=>byId('companion-open').addEventListener('click',()=>byId('pair-dialog').showModal(),{once:true}));
  await page.click('#companion-open');
  await page.waitForFunction(()=>!editor.inputBusy()&&viewerSource() instanceof File);
  assert.ok(await page.isVisible('#pair-dialog')&&await page.isHidden('#bookmark-dialog'));
  assert.ok(await page.evaluate(()=>!surfaceSession&&!lodEnabled.checked));
  await page.keyboard.press('Escape');
  // Closing while a new index is still cold must not reopen the dialog.
  await drop(pair,'open');
  await page.evaluate(()=>{
    const send=Worker.prototype.postMessage;
    Worker.prototype.postMessage=function(m,...args){
      if(!m?.file)return send.call(this,m,...args);
      Worker.prototype.postMessage=send;
      window.startIndex=()=>send.call(this,m,...args);
    };
  });
  await page.click('#companion-open');
  await page.waitForFunction(()=>!!window.startIndex&&byId('bookmark-dialog').open);
  assert.ok(await page.isDisabled('#bookmark-load'));
  await page.click('#bookmark-close');await page.evaluate(()=>window.startIndex());await idle(page);
  assert.ok(await page.isHidden('#bookmark-dialog'));
  assert.ok(await page.evaluate(()=>!byId('bookmark-file').files.length&&!window.markReads));
  const local=await snapshot(page);
  await drop(pair);assert.ok(!await expectDialog());assert.deepEqual(await snapshot(page),local);
  await drop(pair,'open');await page.click('#companion-open');await ready();await shoot('ready-360');
  const initial=await snapshot(page),size=await probe(page);await choose();
  assert.ok(await page.isHidden('#bookmark-dialog'));
  await page.click('#surface-adjust');await walk(page,1);await scans(page,size,1);
  assert.equal((await snapshot(page)).pose.zoom,3);
  await page.click('#bookmark-undo');await idle(page);assert.deepEqual(await snapshot(page),initial);
  await page.evaluate(()=>{window.markReads=0});
  await drop([fixture(true),pair[1]],'open');await page.click('#companion-open');await ready();
  const changed=await snapshot(page);await choose();
  assert.match(await page.textContent('#bookmark-message'),/内容或坐标基准不符/);
  assert.deepEqual(await snapshot(page),changed);
  await page.click('#bookmark-close');
  await page.evaluate(()=>{selected.add(2);showSelection();schedule()});
  await drop(pair,'open');assert.ok(!await expectDialog());
  page.once('dialog',d=>d.accept());
  await page.click('#edit-delete');
  await page.waitForFunction(()=>scene.info.points===81*61-1&&!editor.inputBusy());
  await drop(pair,'open');assert.ok(!await expectDialog());
  assert.ok(await page.evaluate(()=>editor.bookmarkBlocked()&&scene.info.points===81*61-1));
  console.log('Cold page, sample, mixed inputs, supersession, cancel index, second open, mismatch, undo and edits passed');
}
async function syntheticUnit(page) {
  const cdp = await page.context().newCDPSession(page);
  const screen = async (width,height,deviceScaleFactor) => {
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor,mobile:false});
    await page.waitForFunction(r=>devicePixelRatio===r,deviceScaleFactor);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    if(await page.evaluate(()=>!!scene.lod))await idle(page);
  };
  const pixels = () => page.evaluate(()=>[canvas.clientWidth,canvas.clientHeight,canvas.width,canvas.height]);
  const native = async () => {
    const [w,h,pw,ph] = await pixels();
    const ratio = await page.evaluate(()=>Math.min(devicePixelRatio,2));
    assert.deepEqual([pw,ph],[Math.round(w*ratio),Math.round(h*ratio)]);
  };
  const undo = async () => { await page.click('#bookmark-undo'); await idle(page); await native(); };
  async function fixed(mark,reject) {
    await open(page);
    assert.ok(await page.isHidden('#bookmark-unit'));
    await page.locator('#bookmark-file').setInputFiles(asFile(mark,0));
    assert.ok(!await page.isChecked('#bookmark-unit'));
    await page.check('#bookmark-unit');
    await page.click('#bookmark-load');
    await page.waitForFunction(()=>!byId('bookmark-dialog').open||!byId('bookmark-save').disabled);
    if (reject) {
      assert.ok(await page.isVisible('#bookmark-dialog'));
      assert.match(await page.textContent('#bookmark-message'),reject);
      await page.click('#bookmark-close');
    } else assert.ok(await page.isHidden('#bookmark-dialog'),await page.textContent('#bookmark-message'));
    await idle(page);
  }
  await screen(1280,790,1.5);
  await setup(page,fixture(),81*61);
  const a={...await download(page),width:800,height:520,zoom:2.5};
  const b={...a,width:713,height:437,zoom:3};
  await apply(page,a);
  assert.deepEqual(await pixels(),[800,520,1200,780]);
  await undo();
  const before=await snapshot(page);
  // Selecting another batch in the same dialog requires an explicit choice.
  await open(page);
  const file=page.locator('#bookmark-file'), unit=page.locator('#bookmark-unit');
  await file.setInputFiles(asFile(a,0));
  await unit.check();
  await file.setInputFiles([]);
  assert.ok(await unit.isHidden());
  await file.setInputFiles(asFile([a,b],1));
  assert.ok(!await unit.isChecked(),'previously hidden option leaked into a new batch');
  await unit.check();
  await file.setInputFiles(asFile(b,2));
  assert.ok(!await unit.isChecked(),'native file replacement retained the old option');
  await unit.check();
  await page.evaluate(mark=>{
    const data=new DataTransfer();
    data.items.add(new File([JSON.stringify(mark)],'replacement.json',{type:'application/json'}));
    byId('bookmark-dialog').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));
  },a);
  assert.ok(!await unit.isChecked(),'drop replacement retained the old option');
  await page.click('#bookmark-load');
  await page.waitForFunction(()=>!byId('bookmark-dialog').open);
  await idle(page);assert.deepEqual(await pixels(),[800,520,1200,780]);
  await undo();
  await fixed({...a,width:2049},/格式/);
  await fixed({...a,file:'0'.repeat(64)},/内容/);
  await native();
  assert.deepEqual(await snapshot(page),before);
  await fixed([a,b]);
  assert.deepEqual(await pixels(),[800,520,800,520]);
  await saveGroup(page,[a,b]);
  await screen(360,740,2);
  assert.deepEqual(await pixels(),[800,520,800,520]);
  assert.ok((await page.locator('#canvas').boundingBox()).width<=360);
  await page.tap('#bookmark-next');await idle(page);
  assert.deepEqual(await pixels(),[713,437,713,437]);
  await page.focus('#canvas');await page.keyboard.press('Shift+ArrowLeft');
  await page.waitForFunction(()=>view.zoom===2.5);await idle(page);
  assert.deepEqual(await pixels(),[800,520,800,520]);
  await undo();
  await screen(2240,880,1.25);
  await page.click('#canvas-expand');await idle(page);
  const [width,height,pixelWidth,pixelHeight]=await pixels();
  const wide={...a,moonpcd:2,width,height,pixelWidth,pixelHeight,samples:false};
  await fixed(wide,/大画布书签/);
  await fixed({...wide,pixelWidth:pixelWidth+1},/物理像素/);
  await apply(page,wide);await undo();
  await page.click('#canvas-expand');await idle(page);
  await fixed(a);await page.click('#reset');await idle(page);await native();
  await fixed(a);
  await setup(page,fixture(true),81*61);await native();
  await open(page);
  await file.setInputFiles(asFile(a,0));
  assert.ok(!await unit.isChecked(),'switching cloud retained 1x consent');
  await page.click('#bookmark-close');
  assert.ok(await page.isHidden('#bookmark-undo'));
  await cdp.detach();
  console.log('Optional 1x, native default, device change, mixed sizes, unchanged export, v2 rejection, reset and source replacement passed');
}

async function run() {
  if (output) fs.mkdirSync(output, { recursive:true });
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
    args: ['--use-angle=swiftshader','--enable-unsafe-swiftshader'] });
  const errors = [];
  try {
    const page = await browser.newPage({ offline:true, viewport:{width:1380,height:950}, hasTouch:true, deviceScaleFactor:1 });
    page.on('pageerror', e => { console.error(e.message); errors.push(e.message); });
    page.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
    await page.goto(pathToFileURL(viewer).href);
    await page.waitForFunction(() => scene?.info.points && !editor.inputBusy());
    if (process.env.BOOKMARK_UNIT) await syntheticUnit(page);
    else if (process.env.BOOKMARK_PAIR) await pairedDrop(page);
    else if (process.env.BOOKMARK_VIEWS && process.env.BOOKMARK_PCD) await realBatch(page);
    else if (process.env.BOOKMARK_PCD) await real(page);
    else { await synthetic(page); await syntheticBatch(page); await syntheticAdopt(page); await syntheticKeys(page); await syntheticGroup(page); await syntheticDrop(page); }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}
run().catch(error => {console.error(error); process.exitCode=1;});
