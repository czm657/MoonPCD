'use strict';
// Exercise only the labels. No renderer, point cloud or browser needed.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const src = fs.readFileSync(process.argv[2] || path.join(__dirname,'web/viewer.js'),'utf8');
const hint = src.slice(src.indexOf('function sampleHint()'),src.indexOf('function inspectExtra('));
const elements = { 'lod-refine':{ checked:true }, 'lod-samples-label':{} };
const s = { diskRefine:true,canSample:true,dispersedBytes:10000,added:2 };
const ui = {
  scene:{ lod:s, rgb:()=>{}, info:{stride:15,fields:['x','y','z'].map(name=>({name,type:'F32'}))} },
  fields:{value:'rgb'}, sampleControl:{checked:true}, sampleNote:{}, lodCoverage:{checked:true},
  renderMode:{value:'depth'}, depthRenderer:{}, surfaceOptions:{hidden:false}, view:{zoom:2},
  document:{ documentElement:{classList:{contains:()=>false}} },
  canvas:{width:2000,height:1500,parentElement:{classList:{contains:()=>false}}},
  innerWidth:1920,innerHeight:1080,devicePixelRatio:1,
  sampleReadout:'', sampleOwner:null, pointsHold:{}, heldControl:null, gesture:null,
  selected:new Set(),editor:{inputBusy:()=>false}, activeSamples:()=>null,
  number:new Intl.NumberFormat('en-US'),byId:id=>elements[id],settledLodPose:()=>true,lod:{currentView:()=>true}
};
vm.runInNewContext(hint,ui);
function check(pattern) {
  const data=()=>JSON.stringify([s,ui.canvas,ui.fields,ui.renderMode,ui.sampleControl,ui.lodCoverage,ui.view,elements['lod-refine']]);
  const before=data();
  ui.sampleStatus();
  assert.equal(data(),before);
  assert.equal(ui.sampleNote.hidden,false);
  assert.match(ui.sampleNote.textContent,pattern);
  assert.equal(ui.sampleNote.title,ui.sampleNote.textContent);
}
ui.canvas.width=1999;
check(/1999×1500.*300 万.*增大窗口/);
ui.innerWidth=2560;ui.innerHeight=1440;
check(/点「放大画布」/);
ui.innerWidth=320;ui.innerHeight=720;
check(/请增大窗口$/);
ui.innerWidth=2560;ui.innerHeight=1440;
ui.document.documentElement.classList.contains=()=>true;
check(/请增大窗口/);
ui.canvas.parentElement.classList.contains=()=>true;
check(/撤回书签/);
ui.canvas.width=2000;
ui.view.zoom=1.99;
elements['lod-refine'].checked=false;
ui.surfaceOptions.hidden=true;
check(/调整.*近景补载.*2 倍/);
ui.lodCoverage.checked=false;
check(/调整.*增强表面覆盖/);
ui.fields.value='0';
check(/原始 RGB/);
ui.renderMode.value='raw';
check(/深度点/);
ui.depthRenderer=null;
check(/WebGL2/);
ui.renderMode.value='depth';
if (hint.includes('canSample')) {
  s.canSample=false;
  ui.sampleStatus();
  assert.ok(ui.sampleNote.hidden && elements['lod-samples-label'].hidden);
  ui.fields.value='rgb';
  elements['lod-refine'].checked=true;
  check(/记录布局/);
  ui.scene.info.stride=65;
  check(/65 字节.*64 字节/);
  ui.scene.info.stride=24;
  ui.scene.info.fields[0].type='F64';
  check(/F32.*XYZ/);
  ui.scene.info.fields[0].type='F32';
  ui.scene.rgb=null;ui.fields.value='0';
  check(/无可用 RGB/);
  ui.scene.rgb=()=>{};ui.fields.value='rgb';
  s.canSample=true;
  ui.scene.info.stride=16;
} else {
  ui.scene.rgb=null;
  check(/U8/);
  ui.scene.rgb=()=>{};
  ui.scene.info.fields[0].type='U32';
  check(/F32/);
  ui.scene.info.fields[0].type='F32';
}
ui.fields.value='rgb';ui.lodCoverage.checked=true;
elements['lod-refine'].checked=true;
check(/放大到 2 倍/);
ui.view.zoom=2;
ui.selected.add(0);
check(/清空选区/);
ui.selected.clear();
ui.gesture={};
check(/停稳/);
ui.gesture=null;
s.added=0;
check(/平移/);
s.added=2;s.sampleRatio=1;
check(/整理/);
s.realSamples=null;
check(/平移/);
ui.heldControl=ui.pointsHold;
check(/暂停/);
s.sampleError='无法核对可见像素，已跳过附加实测点。';
check(/无法核对/);
s.warning='read failure';
check(/已清除/);
delete s.warning;delete s.sampleError;ui.heldControl=null;
ui.activeSamples=()=>s.realSamples;
s.realSamples={pixels:new Uint32Array(17),token:{}};
check(/附加候选 17.*仅透明像素/);
ui.sampleReadout='原文件第 33 点（只读）';
check(/第 33 点/);
ui.sampleControl.checked=false;
ui.sampleStatus();
assert.ok(ui.sampleNote.hidden);
console.log('Sample hint visibility, thresholds, controls, readout and error priority passed');
