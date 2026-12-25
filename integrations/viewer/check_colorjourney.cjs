'use strict';
// One offline entry. The default uses only synthetic clouds. The optional
// --real mode keeps the established full six-view reference comparison.
const fs=require('node:fs'), path=require('node:path'), {spawnSync}=require('node:child_process');
const {parseArgs}=require('node:util'), {createHash}=require('node:crypto');
const {values:opt}=parseArgs({options:{
  out:{type:'string'},group:{type:'string'},baseline:{type:'string'},real:{type:'boolean'}
}});
const env={...process.env};
const out=opt.out&&path.resolve(opt.out);
const viewer=path.resolve(env.LOD_VIEWER||path.join(__dirname,'../../_build/moonpcd-viewer.html'));
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
if(opt.real&&(!env.BOOKMARK_PCD||!env.BOOKMARK_VIEWS||!opt.group))
  throw Error('--real requires BOOKMARK_PCD, BOOKMARK_VIEWS and --group');
if(!opt.real)for(const k of ['BOOKMARK_PCD','BOOKMARK_VIEWS'])delete env[k];
for(const k of ['MOONPCD_AUTZEN','WIDE_PCD','JOURNEY_GROUP','BOOKMARK_OUT','WIDE_OUT','WIDECOLOR_OUT'])delete env[k];
env.LOD_VIEWER=viewer;
if(opt.group)env.JOURNEY_GROUP=path.resolve(opt.group);
const summary={viewer:hash(viewer),real:!!opt.real,group:opt.group&&hash(env.JOURNEY_GROUP),checks:[],passed:false};
if(out){
  fs.mkdirSync(out,{recursive:true});
  env.BOOKMARK_OUT=path.join(out,opt.real?'real':'legacy');
  env.WIDE_OUT=path.join(out,'wide');
  env.WIDECOLOR_OUT=path.join(out,'packed');
  if(opt.real&&path.resolve(env.JOURNEY_GROUP)===path.join(env.BOOKMARK_OUT,'exported-views.json'))
    throw Error('Choose an output folder separate from the group input');
}
const write=()=>{if(out)fs.writeFileSync(path.join(out,opt.real?'real.json':'suite.json'),JSON.stringify(summary,null,2))};
write();
for(const name of opt.real?['bookmarks']:['bookmarks','wide_bookmarks','packedrgb_guard','subpixel','wide_color']){
  const args=[path.join(__dirname,'check_'+name+'.cjs')];
  if(name==='wide_color'&&opt.baseline)args.push(path.resolve(opt.baseline));
  console.log('Running',name);
  const run=spawnSync(process.execPath,args,{env,encoding:'utf8',windowsHide:true});
  const log=(run.stdout||'')+(run.stderr||'');
  if(out)fs.writeFileSync(path.join(out,(opt.real?'real-':'')+name+'.log'),log);
  console.log(log.trim());
  summary.checks.push({name,status:run.status});write();
  if(run.error)throw run.error;
  if(run.status!==0)process.exit(run.status||1);
}
summary.passed=true;write();
console.log('Ordered bookmark suite passed',summary.viewer);
