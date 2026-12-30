'use strict';
const $ = id => document.getElementById(id);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const nameOf = path => String(path ?? '').split(/[\\/]/).filter(Boolean).at(-1) ?? '';
const fmt = bytes => Math.round(bytes / 1024 ** 3).toLocaleString() + ' GiB';
const chip = (text, color) => '<span class="chip '+color+'"><i></i>'+escapeHtml(text)+'</span>';
let state, busy = false, selected, drag, generation = 0;
const icons = {Building:'⚒', Testing:'◉', Waiting:'◷', Idle:'◇', Installing:'＋', Removing:'−', Unavailable:'!', Failed:'!'};

async function request(name, input) { return window.orca.plugin.request(name,input); }
function feedback(text, fail = false) {
  $('feedback').textContent=text;
  $('feedback').classList.toggle('error',fail);
}
function setMarkup(id, html) {
  const target=$(id);
  if(target.dataset.rendered!==html){
    target.innerHTML=html;
    target.dataset.rendered=html;
  }
}
function age(ms) {
  const seconds=Math.max(0,Math.floor(ms/1000));
  if(seconds<60) return seconds+'s';
  if(seconds<3600) return Math.floor(seconds/60)+'m '+seconds%60+'s';
  return Math.floor(seconds/3600)+'h '+Math.floor(seconds%3600/60)+'m';
}
function tickAges(){
  for(const node of document.querySelectorAll('[data-since]')){
    node.textContent=age(Date.now()-Number(node.dataset.since));
  }
}
async function refresh() {
  if(busy || drag) return;
  const token=++generation;
  try {
    const next=await request('build.view');
    if(token!==generation || busy || drag) return;
    state=next; render();
  } catch(error) {
    if(token===generation) feedback(error.message,true);
  }
}
async function action(name, input, success, beforeRender) {
  if(busy) return false;
  ++generation; busy=true;
  try {
    state=await request(name,input);
    if(beforeRender) beforeRender(state);
    feedback(success ?? '');
    render();
    return true;
  } catch(error) {
    feedback(error.message,true);
    return false;
  } finally { busy=false; }
}
function engineView(engine) {
  const job=state.jobs.find(item=>item.state==='running' && item.root.toLowerCase()===engine.root.toLowerCase());
  const active=engine.activity.find(item=>item.progress) ??
    engine.activity.find(item=>item.label==='Automation tests') ??
    engine.activity.find(item=>item.project) ?? engine.activity[0];
  const operation=engine.managed?.state;
  let status='Idle';
  if(operation==='copying') status='Installing';
  else if(operation==='removing') status='Removing';
  else if(operation==='failed') status='Failed';
  else if(!engine.ready) status='Unavailable';
  else if(job) status=job.done>0?'Testing':'Building';
  else if(active?.label==='Automation tests') status='Testing';
  else if(active?.progress) status='Building';
  else if(active) status='Activity';
  else if(!engine.canBuild) status='Monitor only';
  const tone={Building:'mint',Testing:'blue',Installing:'blue',Removing:'gold',Waiting:'gold',Activity:'gold',Failed:'danger'}[status] ?? 'grey';
  return {engine,job,active,status,tone};
}
function showProgress(progress, detail='') {
  if(!progress?.total) return progress?.message || detail ?
    '<p class="sub">'+escapeHtml(progress?.message ?? detail)+'</p>' : '';
  const percent=Math.min(100, Math.round(progress.completed/progress.total*10000)/100);
  return '<div class="step">'+progress.completed+' of '+progress.total+' build actions complete</div>'+
    '<div class="meter" role="progressbar" aria-label="Build actions" aria-valuenow="'+percent+'"><span style="width:'+percent+'%"></span></div>'+
    '<p class="sub">'+escapeHtml(progress.message)+'</p>';
}
function checklist(job){
  return (job.tests?['Build Editor','Run automation']:['Build Editor']).map((step,index)=>{
    const status=index<job.done?'Passed':index>job.done || job.state==='queued'?'Pending':
      job.state==='running'?'Running':job.state==='failed'?'Failed':'Pending';
    return '<div class="spread step"><span>'+step+'</span><span>'+status+'</span></div>';
  }).join('');
}
function renderInstallations() {
  const engines=state.engines.map(engineView);
  if(!engines.some(item=>item.engine.root===selected)) selected=engines[0]?.engine.root;
  setMarkup('bank',engines.map(({engine,job,active,status,tone},index)=>
    '<button class="tile" data-install="'+index+'" aria-pressed="'+(selected===engine.root)+'">'+
    '<div class="spread"><span class="icon '+tone+'" aria-hidden="true">'+(icons[status]??'◌')+'</span>'+chip(status,tone)+'</div>'+
    '<strong>'+escapeHtml(nameOf(engine.root))+'</strong><small>'+escapeHtml(nameOf(job?.project ?? active?.project)||
    (status==='Idle'?'Ready for a build':active?.label ?? status))+'</small></button>').join(''));
  const item=engines.find(view=>view.engine.root===selected);
  if(!item){setMarkup('detail','<p class="empty">No local Unreal installations detected.</p>');return;}
  const {engine,job,active,status,tone}=item;
  const workspace=job?.project ?? active?.project;
  const since=job?.startedAt ?? active?.since;
  const copy=engine.managed;
  let operation='';
  if(copy?.state==='copying') operation='Copying engine files. Keep Orca open while the copy runs.';
  if(copy?.state==='removing') operation='Removing this managed copy.';
  if(copy?.detail) operation=copy.detail;
  const body='<div class="spread"><h3>'+escapeHtml(nameOf(engine.root))+'</h3>'+chip(status,tone)+'</div>'+
    '<p class="sub install-path">'+escapeHtml(engine.root)+'</p>'+
    '<div class="work"><div class="spread"><strong>'+escapeHtml(nameOf(workspace) ||
    (status==='Idle'?'Ready for a build':active?.label ?? status))+'</strong>'+
    (since?'<span class="sub" data-since="'+since+'"></span>':'')+'</div>'+
    (active&&!job?'<p class="sub">'+escapeHtml(active.label)+' · Started outside Orca queue</p>':'')+
    showProgress(job?.progress ?? active?.progress,job?.detail ||
      (active?.label==='UnrealBuildTool' && !active.progress?'Waiting for a matching Unreal build log.':''))+
    (operation?'<p class="sub">'+escapeHtml(operation)+'</p>':'')+'</div>'+
    (job?checklist(job)+'<p class="sub job-path">'+escapeHtml(job.output)+'</p>':'')+
    (active&&!job?engine.activity.filter(other=>other!==active && other.project!==active.project)
      .map(other=>'<div class="spread step"><span>'+escapeHtml(nameOf(other.project)||other.label)+'</span><span>'+escapeHtml(other.label)+'</span></div>').join(''):'')+
    (copy?.state==='ready'?'<footer><small>Managed copy</small><button class="button danger" id="remove-install" '+(status==='Idle'?'':'disabled')+'>Remove installation</button></footer>':'');
  setMarkup('detail',body);
}
function eta(job) {
  const est=job.estimate;
  if(!est) return '<span class="chip grey">Unknown</span>';
  const duration=est.low===est.high?est.low+' min':est.low+'–'+est.high+' min';
  const [label,color]=est.minutes<=5?['Quick','mint']:est.minutes<=15?['Standard','blue']:['Long','gold'];
  return '<span class="chip '+color+'" title="Based on '+est.samples+' comparable jobs">'+label+' <span>'+duration+'</span></span>';
}
function renderQueue(){
  const queued=state.jobs.filter(job=>job.state==='queued');
  $('count').textContent='· '+queued.length;
  const modes={manual:['☰ Manual order','Sort shortest first'],shortest:['↑ Shortest first','Sort longest first'],longest:['↓ Longest first','Sort shortest first']};
  const [current,next]=modes[state.sort] ?? modes.manual;
  $('sort').textContent=current; $('sort').title=next; $('sort').setAttribute('aria-label',current+' · '+next);
  $('sort').disabled=queued.length<2;
  $('pause').disabled=false;
  $('pause').textContent=state.paused?'Resume queue':'Pause queue';
  setMarkup('queue',queued.map((job,index)=>
    '<div class="queue-row" role="listitem" data-row="'+index+'" data-id="'+escapeHtml(job.id)+'"><span class="rank">'+(index+1)+'</span>'+
    '<div class="job"><strong>'+escapeHtml(nameOf(job.project))+'</strong><small>'+
    (job.kind==='clean'?'Clean ':job.kind==='incremental'?'Incremental ':'')+'Editor build'+(job.tests?' + automation':'')+
    (job.detail?' · '+escapeHtml(job.detail):job.hold?' · Waiting for '+escapeHtml(job.hold.drive):'')+'</small></div>'+
    eta(job)+'<button class="grip" data-grip="'+index+'" title="Drag to reorder · Arrow keys to move" aria-label="Reorder '+escapeHtml(nameOf(job.project))+ '" >⠿</button>'+
    (job.hold?'<button class="row-action" data-start="'+escapeHtml(job.id)+'" aria-label="Start '+escapeHtml(nameOf(job.project))+' now">▶</button>':'')+
    '<button class="row-action" data-cancel="'+escapeHtml(job.id)+'" aria-label="Remove '+escapeHtml(nameOf(job.project))+' from queue" title="Remove from queue" >×</button></div>').join('')||
    '<p class="empty">No waiting builds.</p>');
  const results=state.jobs.filter(job=>job.finishedAt).sort((a,b)=>b.finishedAt-a.finishedAt).slice(0,6);
  setMarkup('recent',results.length?'<h2>Recent results</h2>'+results.map(job=>
    '<details class="result"><summary>'+escapeHtml(nameOf(job.project))+
    ' '+chip(job.state==='passed'?'Passed':'Failed',job.state==='passed'?'mint':'danger')+'</summary>'+
    '<div><span class="sub">'+escapeHtml(nameOf(job.root))+' · '+age(job.finishedAt-job.startedAt)+'</span>'+
    checklist(job)+(job.detail?'<p class="sub">'+escapeHtml(job.detail)+'</p>':'')+
    (job.output?'<p class="sub job-path">'+escapeHtml(job.output)+'</p>':'')+'</div></details>').join(''):'');
}
function render(){
  if(!state) return;
  $('setup').disabled=false; $('setup').textContent=state.setup?'⚙ Edit setup':'⚙ Setup';
  $('add').disabled=!state.setup || state.engines.some(e=>['copying','removing'].includes(e.managed?.state));
  $('setup').classList.toggle('primary',!state.setup);
  $('add').classList.toggle('primary',!!state.setup);
  $('setup-required').hidden=!!state.setup;
  $('setup-required').textContent='Complete setup to add installations.';
  $('enqueue').disabled=false;
  if(state.monitorError) feedback(state.monitorError,true);
  renderInstallations();
  if(!drag) renderQueue();
  tickAges();
}
$('bank').onclick=event=>{
  const tile=event.target.closest('[data-install]');
  if(!tile)return;
  selected=state.engines[Number(tile.dataset.install)].root;
  renderInstallations(); tickAges();
  $('bank').querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
};
function updateBuildOptions(){
  const scripts=$('project-scripts').checked;
  const needsFilter=$('tests').checked && !scripts;
  $('test-options').hidden=!needsFilter;
  $('test-filter').required=needsFilter;
  $('test-filter').disabled=!needsFilter;
  $('editor-target').disabled=scripts;
}
$('tests').onchange=updateBuildOptions;
$('project-scripts').onchange=updateBuildOptions;
updateBuildOptions();
$('submit').onsubmit=async event=>{
  event.preventDefault();
  const input={
    project:$('workspace').value.trim(), tests:$('tests').checked,
    target:$('editor-target').value.trim(), testFilter:$('test-filter').value.trim(),
    useProjectScripts:$('project-scripts').checked
  };
  if(await action('build.enqueue',input,'Build queued.')) $('workspace').value='';
};
$('pause').onclick=()=>action('build.pause',{paused:!state.paused});
$('sort').onclick=()=>action('build.sort',{mode:state.sort==='shortest'?'longest':'shortest'});
$('queue').onclick=event=>{
  const start=event.target.closest('[data-start]');
  if(start) void action('build.start',{id:start.dataset.start});
  const button=event.target.closest('[data-cancel]');
  if(button) void action('build.move',{id:button.dataset.cancel,move:'remove'},'Removed from the queue.');
};
function moveJob(from,to) {
  if(from===to) return;
  const jobs=state.jobs.filter(job=>job.state==='queued');
  const [job]=jobs.splice(from,1);
  if(!job)return;
  void action('build.reorder',{id:job.id,before:jobs[to]?.id ?? null},'Queue order updated.').then(ok=>{
    if(ok) [...$('queue').querySelectorAll('[data-row]')].find(row=>row.dataset.id===job.id)?.querySelector('[data-grip]').focus({preventScroll:true});
  });
}
function clearDrag() {
  const active=drag; drag=undefined;
  document.querySelectorAll('.dragging,.drop-before,.drop-after').forEach(row=>row.classList.remove('dragging','drop-before','drop-after'));
  if(active?.handle.hasPointerCapture(active.pointerId)) active.handle.releasePointerCapture(active.pointerId);
  return active;
}
$('queue').addEventListener('pointerdown',event=>{
  const handle=event.target.closest('[data-grip]');
  if(!handle||event.button!==0||drag||busy)return;
  const index=Number(handle.dataset.grip);
  drag={handle,pointerId:event.pointerId,from:index,to:index,startY:event.clientY};
  handle.setPointerCapture(event.pointerId);
});
$('queue').addEventListener('pointermove',event=>{
  if(!drag||drag.pointerId!==event.pointerId)return;
  if(Math.abs(event.clientY-drag.startY)<4&&!drag.active)return;
  drag.active=true;
  const rows=[...$('queue').querySelectorAll('[data-row]')];
  let boundary=rows.findIndex(row=>{const box=row.getBoundingClientRect();return event.clientY<(box.top+box.bottom)/2;});
  if(boundary<0)boundary=rows.length;
  drag.to=boundary>drag.from?boundary-1:boundary;
  rows.forEach((row,index)=>{
    row.classList.toggle('dragging',index===drag.from);
    row.classList.toggle('drop-before',drag.to!==drag.from&&index===boundary);
    row.classList.toggle('drop-after',drag.to!==drag.from&&boundary===rows.length&&index===rows.length-1);
  });
});
$('queue').addEventListener('pointerup',event=>{
  if(!drag||drag.pointerId!==event.pointerId)return;
  const active=clearDrag();
  if(active.active)moveJob(active.from,active.to);
});
for(const name of ['pointercancel','lostpointercapture']){
  $('queue').addEventListener(name,event=>{if(drag?.pointerId===event.pointerId)clearDrag();});
}
$('queue').addEventListener('keydown',event=>{
  if(event.key==='Escape'&&drag){clearDrag();return;}
  const handle=event.target.closest('[data-grip]');
  if(!handle||busy)return;
  const from=Number(handle.dataset.grip);
  const last=$('queue').querySelectorAll('[data-row]').length-1;
  const destinations={ArrowUp:from-1,ArrowDown:from+1,Home:0,End:last};
  if(!Object.hasOwn(destinations,event.key))return;
  event.preventDefault(); moveJob(from,Math.min(last,Math.max(0,destinations[event.key])));
});

function modal(title, glyph, overview, body, button, danger=false){
  $('dialog-body').innerHTML='<header class="modal-heading"><span class="modal-icon '+(danger?'danger':'mint')+'" aria-hidden="true">'+glyph+'</span>'+
    '<div><h3 id="dialog-title">'+title+'</h3><p>'+overview+'</p></div></header>'+body+
    '<p class="modal-error" id="modal-error" role="alert"></p>'+
    '<div class="dialog-actions"><button class="button" id="dismiss">Cancel</button>'+
    '<button id="confirm" class="button '+(danger?'danger':'primary')+'">'+button+'</button></div>';
  $('dismiss').onclick=()=>$('dialog').close();
  $('dialog').showModal();
}
async function modalAction(name,input,message,onChange){
  $('confirm').disabled=true;
  $('modal-error').textContent='';
  try {
    ++generation;
    state=await request(name,input);
    if(onChange)onChange(state);
    feedback(message); $('dialog').close(); render();
  } catch(error) {
    $('modal-error').textContent=error.message; $('confirm').disabled=false;
  }
}
function capacityBar(volume, after, label) {
  const percent=Math.max(0,Math.min(100,after/volume.total*100));
  return '<div class="capacity-bar" role="meter" aria-label="'+label+'" aria-valuenow="'+Math.round(percent)+'"><span style="width:'+percent+'%"></span></div>';
}
$('setup').onclick=async ()=>{
  if(!state)return;
  const ready=state.engines.filter(engine=>engine.ready&&engine.canBuild&&(!engine.managed||engine.managed.state==='ready'));
  const secondary=ready.filter(e=>e.canRegister);
  const driveRoot=volume=>volume.drive+'\\Unreal Engines';
  const source=ready.find(e=>e.root===state.setup?.source)?.root ?? ready.find(e=>e.root===selected)?.root ?? ready[0]?.root ?? '';
  modal(state.setup?'Edit installation setup':'Installation setup','⚙','Choose a source and default location for future copies.',
    '<section class="modal-section"><h4>Existing installations</h4><div class="discovery">'+
    (ready.map(e=>'<label class="discovery-row"><input type="radio" name="copy-source" value="'+escapeHtml(e.root)+'" aria-label="Copy from '+escapeHtml(e.root)+'">'+
    '<div><strong>'+escapeHtml(nameOf(e.root))+'</strong><small class="install-path">'+escapeHtml(e.root)+'</small></div>'+
    chip(e.managed?'Managed copy':'Existing install',e.managed?'mint':'grey')+'</label>').join('')||'<p class="empty">No complete Unreal Engine installations detected.</p>')+
    '</div>'+(secondary.length?'<label class="adoption">Manage in Orca<select id="manage-secondary"><option value="">None</option>'+
      secondary.map(e=>'<option value="'+escapeHtml(e.root)+'">'+escapeHtml(nameOf(e.root))+'</option>').join('')+'</select></label>':'')+
    '</section><section class="modal-section"><h4>Drives on this PC</h4><div id="setup-drives" class="drive-grid"><p class="sub">Reading drives…</p></div></section>'+
    '<label class="field" for="source">Source for future copies<input id="source" spellcheck="false"></label>'+
    '<label class="field" for="managed">Default folder for managed copies<input id="managed" spellcheck="false"></label>'+
    '<small>The default applies to future copies.</small>','Save setup');
  $('source').value=source;
  const choices=$('dialog').querySelectorAll('[name="copy-source"]');
  for(const choice of choices){
    choice.checked=choice.value===source;
    choice.onchange=()=>{ $('source').value=choice.value; };
  }
  $('source').oninput=()=>{
    for(const choice of choices) choice.checked=choice.value.toLowerCase()===$('source').value.trim().toLowerCase();
  };
  $('managed').value=state.setup?.managedRoot ?? '';
  $('confirm').onclick=()=>modalAction('build.setup',{source:$('source').value,managedRoot:$('managed').value,registerSecondary:$('manage-secondary')?.value ?? ''},'Installation setup saved.');
  const target=$('setup-drives');
  try {
    const drives=await request('build.volumes');
    if(!$('dialog').open || $('setup-drives')!==target)return;
    if(!$('managed').value && drives.length) $('managed').value=driveRoot([...drives].sort((a,b)=>b.free-a.free)[0]);
    function draw(){
      const selectedDrive=$('managed').value.trim().slice(0,2).toUpperCase();
      target.innerHTML=drives.map(d=>'<div class="drive-card '+(selectedDrive===d.drive?'selected-drive':'')+'"><div class="spread"><strong>'+
        escapeHtml(d.drive)+' drive</strong>'+(selectedDrive===d.drive?chip('Default','mint'):'')+'</div><div class="drive-value">'+
        fmt(d.free)+' <small>free</small></div>'+capacityBar(d,d.free,'Free drive space')+'<small>'+fmt(d.total)+' total</small></div>').join('')||
        '<p class="sub">No drive capacity is available.</p>';
    }
    $('managed').oninput=draw; draw();
  } catch(error){if($('setup-drives')===target)target.textContent=error.message;}
};
$('add').onclick=()=>{
  if(!state?.setup)return;
  modal('Add installation','＋','Make a separate copy of the engine for another build.',
    '<div class="source-panel"><span class="eyelabel">Copy from</span><strong class="install-path">'+escapeHtml(state.setup.source)+'</strong></div>'+
    '<label class="field" for="destination">Destination folder<input id="destination" spellcheck="false"></label>'+
    '<div id="remaining" class="capacity-preview" aria-live="polite"></div>','Copy installation');
  const input=$('destination');
  input.value=state.suggested ?? '';
  let sequence=0;
  let timer;
  async function preview(){
    const version=++sequence;
    const original=input.value;
    $('confirm').disabled=true;
    $('remaining').textContent='Checking destination and drive space…';
    try {
      const d=await request('build.preview',{root:original});
      if(version!==sequence || $('destination')!==input || !$('dialog').open || input.value!==original)return;
      const after=d.free-d.estimated;
      $('remaining').innerHTML='<div class="spread"><strong>'+escapeHtml(d.drive)+' drive</strong>'+
        chip(after<0?'Insufficient space':'Estimated to fit',after<0?'danger':'blue')+'</div>'+
        '<div class="capacity-stats"><div><small>Free now</small><strong>'+fmt(d.free)+'</strong></div><div><small>Estimated copy size</small><strong>'+
        fmt(d.estimated)+'</strong></div><div><small>'+(after<0?'Space needed':'Free after copy')+'</small><strong class="'+
        (after<0?'shortfall':'remaining-space')+'">'+fmt(Math.abs(after))+'</strong></div></div>'+
        capacityBar(d,Math.max(0,after),'Estimated free space after copy');
      $('confirm').disabled=after<0;
    } catch(error){
      if(version===sequence&&$('destination')===input&&$('dialog').open&&input.value===original) $('remaining').textContent=error.message;
    }
  }
  input.oninput=()=>{clearTimeout(timer);$('confirm').disabled=true;timer=setTimeout(preview,220);};
  $('confirm').onclick=()=>modalAction('build.install',{root:input.value},'Engine copy started.',next=>{
    selected=next.engines.find(engine=>engine.managed?.state==='copying')?.root;
  });
  void preview();
};
$('detail').onclick=event=>{
  if(event.target.id!=='remove-install')return;
  const engine=state.engines.find(engine=>engine.root===selected);
  if(!engine?.managed)return;
  modal('Remove managed installation?','−','This deletes the engine copy at the path below.',
    '<div class="source-panel"><strong>'+escapeHtml(nameOf(engine.root))+'</strong><span class="sub install-path">'+escapeHtml(engine.root)+'</span></div>',
    'Remove installation',true);
  $('confirm').onclick=()=>modalAction('build.uninstall',{id:engine.managed.id},'Removal started.');
};
setInterval(tickAges,1000);
setInterval(refresh,4000);
void refresh();
