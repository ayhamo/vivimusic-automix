'use strict';
const $=id=>document.getElementById(id);
const sourceList=$('sourceList'), start=$('start'), spStatus=$('spStatus'), ytStatus=$('ytStatus'), log=$('log'), queue=$('queue'), selInfo=$('selInfo');
let sources=[], transferring=false, cancelRequested=false, ytAccount=null, ytChecking=false, ytLastCheck=0, st={matched:0,missed:0,unsearched:0}, timer=null, t0=0;
const counts=new Map();
const baseTitle=document.title;

function direct(type,data={}){return new Promise((resolve,reject)=>chrome.runtime.sendMessage({type,...data},r=>chrome.runtime.lastError?reject(new Error(chrome.runtime.lastError.message)):resolve(r)))}
async function ytm(payload,passive=false){const r=await direct('VIVI_YTM_TRANSFER',{payload,passive});if(!r?.ok)throw Object.assign(new Error(r?.error||'YouTube Music request failed'),{limited:!!r?.limited});return r}
// vivi+ hook: when YouTube Music limits requests, the same one is asked again after a pause, each longer than
// the last. A refused request was not carried out, so asking again adds nothing twice.
const PAUSES_S=[5,15,30,60,120];
// lockedKey: the account the playlist belongs in, looked up again before one is made and after every pause.
async function patientYtm(payload,say,lockedKey){
  for(let i=0;;i++){
    try{
      if(lockedKey&&(i||payload.type==='VIVI_YTM_TRANSFER_CREATE')){
        const cur=await checkYtm();
        if(cur.account.key!==lockedKey)throw fatal(`YouTube Music account changed to ${acctName(cur.account)}. Stopped so nothing is added to the wrong account.`);
        if(cancelRequested)throw new Error('Stopped');
      }
      return await ytm(payload);
    }catch(e){
      if(!e.limited||i>=PAUSES_S.length||cancelRequested)throw e;
      writeLog(`YouTube Music is limiting requests, waiting ${PAUSES_S[i]} s…`);
      // (by the clock: a hidden tab's timers can run only once a minute)
      const end=Date.now()+PAUSES_S[i]*1000;
      for(let s;(s=Math.ceil((end-Date.now())/1000))>0&&!cancelRequested;){say(`YouTube Music is limiting requests, going on in ${s} s`);await new Promise(r=>setTimeout(r,1000))}
      if(cancelRequested)throw e;
    }
  }
}
function esc(s){return String(s).replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]))}
function writeLog(t){const d=document.createElement('div');d.textContent=t;log.appendChild(d);log.scrollTop=log.scrollHeight}
function fmtTime(ms){const s=Math.floor(ms/1000);return `${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`}
function hideBrokenImgs(root){root.querySelectorAll('img').forEach(i=>i.addEventListener('error',()=>{i.style.visibility='hidden'}))}

/* ---------- account cards ---------- */
function setProfile(el,{tag,name,sub,photo,note}){
  const initial=(name||'?').trim().charAt(0).toUpperCase()||'?';
  el.innerHTML=`<div class="acct">${photo?`<img src="${esc(photo)}" referrerpolicy="no-referrer" alt="">`:`<div class="ph">${esc(initial)}</div>`}<div class="who"><div class="tag">${esc(tag)}</div><b>${esc(name)}</b>${sub?`<div class="sub">${esc(sub)}</div>`:''}</div></div>${note?`<div class="acctNote">${esc(note)}</div>`:''}`;
  const img=el.querySelector('img');
  if(img)img.addEventListener('error',()=>{const ph=document.createElement('div');ph.className='ph';ph.textContent=initial;img.replaceWith(ph)});
}
function acctLine(a){return [a.email,a.handle].filter(Boolean).join(' · ')}
function acctName(a){return a?.name||a?.email||a?.handle||'YouTube Music account'}
function renderYt(a,note){setProfile(ytStatus,{tag:'Connected · playlists go to this account',name:acctName(a),sub:acctLine(a)!==acctName(a)?acctLine(a):'',photo:a.photo,note})}
// Re-reads which YouTube Music account is active. `passive` never opens or
// focuses a tab, so it is safe to run in the background while the page is idle.
async function checkYtm(passive=false){
  const r=await ytm({type:'VIVI_YTM_TRANSFER_READY'},passive);
  const a=r.account||{name:'',email:'',handle:'',photo:'',key:''};
  const changed=!!ytAccount&&ytAccount.key!==a.key;
  ytAccount=a;
  renderYt(a,changed?'Account changed — now using this account.':'');
  return {account:a,changed};
}
async function recheckYtm(){
  if(transferring||ytChecking||document.hidden||Date.now()-ytLastCheck<4000)return;
  ytChecking=true;ytLastCheck=Date.now();
  try{await checkYtm(true)}catch(e){ytAccount=null;ytStatus.textContent=e.message}
  finally{ytChecking=false;updateSelection()}
}
window.addEventListener('focus',recheckYtm);
document.addEventListener('visibilitychange',recheckYtm);
setInterval(recheckYtm,15000);
window.addEventListener('beforeunload',e=>{if(transferring){e.preventDefault();e.returnValue=''}});

/* ---------- playlist picker ---------- */
const iconHtml=p=>p.image?`<img class="icon" src="${esc(p.image)}" alt="">`:`<div class="icon"></div>`;
function selectedIds(){return [...sourceList.querySelectorAll('input:checked')].map(i=>i.dataset.id)}
function canStart(n){return !transferring&&!!ytAccount&&!!window.__playlists&&n>0}
function updateSelection(){
  const ids=selectedIds();
  let tracks=0,unknown=0;
  for(const id of ids){const c=counts.get(id);if(Number.isFinite(c))tracks+=c;else unknown++}
  sourceList.querySelectorAll('.source').forEach(r=>r.classList.toggle('selected',r.querySelector('input').checked));
  selInfo.classList.remove('warnText');
  selInfo.textContent=ids.length?`${ids.length} selected · ${tracks}${unknown?'+':''} tracks`:'Select playlists to transfer';
  start.textContent=ids.length?`Transfer ${ids.length} playlist${ids.length>1?'s':''}`:'Transfer selected';
  start.disabled=!canStart(ids.length);
}
function renderSources(){
  sourceList.innerHTML='';sources=[];
  const list=window.__playlists||[];
  if(!list.length){sourceList.innerHTML='<div class="empty">No playlists found in this Spotify account.</div>';updateSelection();return}
  for(const p of list){
    const row=document.createElement('label');
    row.className='source';
    row.dataset.playlistId=p.id;row.dataset.name=(p.name||'').toLowerCase();
    const known=Number(p.tracks);
    if(Number.isFinite(known)&&known>0)counts.set(p.id,known);
    const count=Number.isFinite(known)&&known>0?`${known} tracks`:'Checking tracks…';
    row.innerHTML=`<input type="checkbox" data-kind="playlist" data-id="${esc(p.id)}">${iconHtml(p)}<div class="name"><b>${esc(p.name)}</b><div class="meta track-count">${count}${p.owner?' · '+esc(p.owner):''}</div></div>`;
    sourceList.appendChild(row);
    sources.push({kind:'playlist',id:p.id,name:p.name,image:p.image});
  }
  hideBrokenImgs(sourceList);
  applyFilter();updateSelection();refreshPlaylistCounts();
}
function applyFilter(){const q=$('filter').value.trim().toLowerCase();sourceList.querySelectorAll('.source').forEach(r=>{r.hidden=!!q&&!r.dataset.name.includes(q)})}
async function refreshPlaylistCounts(){
  const queueRows=[...sourceList.querySelectorAll('.source[data-playlist-id]')];
  const workers=Math.min(3,queueRows.length);
  async function worker(){
    while(queueRows.length){
      const row=queueRows.shift();
      if(!row||transferring)return;
      const meta=row.querySelector('.track-count');
      try{
        const r=await direct('VIVI_SPOTIFY_TRANSFER_PLAYLIST_COUNT',{playlistId:row.dataset.playlistId});
        if(r?.ok&&meta){
          const owner=(meta.textContent||'').match(/ · .+$/)?.[0]||'';
          counts.set(row.dataset.playlistId,Number(r.count)||0);
          meta.textContent=`${Number(r.count)||0} tracks${owner}`;
          updateSelection();
        }
      }catch{if(meta)meta.textContent='Track count unavailable'}
    }
  }
  await Promise.all(Array.from({length:workers},()=>worker()));
}
async function load(){
  start.disabled=true;
  spStatus.textContent='Checking Spotify…';ytStatus.textContent='Checking YouTube Music…';
  try{
    const su=await direct('VIVI_SPOTIFY_TRANSFER_USER');
    if(!su?.ok)throw new Error(su?.error||'Connect Spotify first');
    setProfile(spStatus,{tag:'Connected · playlists are read from this account',name:su.user?.name||'Spotify account',photo:su.user?.image});
    ytAccount=null;await checkYtm();
    const pl=await direct('VIVI_SPOTIFY_TRANSFER_PLAYLISTS');
    if(!pl?.ok)throw new Error(pl?.error||'Could not read Spotify playlists');
    window.__playlists=pl.items||[];renderSources();
  }catch(e){
    sourceList.innerHTML=`<div class="empty">${esc(e.message)}</div>`;start.disabled=true;
    if(e.message.toLowerCase().includes('spotify'))spStatus.textContent=e.message;
    if(e.message.toLowerCase().includes('youtube'))ytStatus.textContent=e.message;
  }
}

/* ---------- transfer ---------- */
async function fetchTracks(sel){const r=await direct('VIVI_SPOTIFY_TRANSFER_PLAYLIST_TRACKS',{playlistId:sel.id});if(!r?.ok)throw new Error(r?.error||'Could not read playlist');return r.items||[]}
const qrow=id=>queue.querySelector(`[data-id="${CSS.escape(id)}"]`);
function setRow(id,state,text,pct){const r=qrow(id);if(!r)return;r.dataset.state=state;r.querySelector('.qstatus').textContent=text;if(pct!=null)r.querySelector('.qbar i').style.width=pct+'%'}
function setOverall(si,frac,n){const p=Math.min(100,Math.round(((si+frac)/n)*100));$('bar').style.width=p+'%';document.title=`${p}% · Transferring`}
function updateStats(){$('statMatched').textContent=`${st.matched} matched`;$('statMissed').textContent=missText(st.missed,st.unsearched)}
// not found: searched, and no result was the song. Not searched: YouTube Music never answered.
function missText(missed,unsearched){return `${missed} not found${unsearched?` · ${unsearched} not searched`:''}`}
function fatal(msg){const e=new Error(msg);e.fatal=true;return e}

async function transferOne(sel,si,n,lockedKey){
  setRow(sel.id,'active','Reading tracks…',0);
  writeLog(`Reading ${sel.name}…`);
  const tracks=await fetchTracks(sel);
  writeLog(`${tracks.length} tracks found.`);
  const found=[],missed=[],unsearched=[],retryQueue=[];
  let limited=false;
  const say=t=>setRow(sel.id,'active',t);
  async function searchOne(t){
    try{
      const r=await patientYtm({type:'VIVI_YTM_TRANSFER_SEARCH',track:t},say);
      if(r.result?.videoId){found.push({...t,videoId:r.result.videoId});st.matched++;updateStats();return true}
      // Genuinely no match on YouTube Music — not a transient failure, so not worth retrying.
      missed.push(t);st.missed++;updateStats();writeLog(`Not found: ${t.artist} — ${t.song}`);return true;
    }catch(e){if(e.limited&&!cancelRequested)limited=true;return false}
  }
  function notSearched(t){unsearched.push(t);st.unsearched++;updateStats()}
  for(let i=0;i<tracks.length;i++){
    if(cancelRequested)break;
    if(limited){notSearched(tracks[i]);continue}
    setRow(sel.id,'active',`Matching ${i+1}/${tracks.length}`,Math.round((i/tracks.length)*100));
    setOverall(si,0.85*(i/Math.max(1,tracks.length)),n);
    if(!await searchOne(tracks[i]))retryQueue.push(tracks[i]);
  }
  if(!cancelRequested&&retryQueue.length){
    writeLog(`Retrying ${retryQueue.length} track(s) that failed to search…`);
    for(const t of retryQueue){
      if(cancelRequested)break;
      if(limited||!await searchOne(t)){notSearched(t);writeLog(`Search failed: ${t.artist} — ${t.song}`)}
    }
  }
  if(limited)writeLog(`YouTube Music keeps limiting requests: ${unsearched.length} track(s) not searched. Try again later.`);
  const base={id:sel.id,name:sel.name,total:tracks.length,matched:found.length,missed,unsearched,limited};
  if(cancelRequested){setRow(sel.id,'skipped','Stopped before creating playlist');writeLog('Stopped before creating this playlist.');return {...base,added:0,cancelled:true}}
  if(!found.length){setRow(sel.id,'failed',limited?'YouTube Music is limiting requests — playlist not created':missed.length?'No matches found — playlist not created':'Not searched — playlist not created',100);writeLog(`No tracks matched for “${sel.name}”; skipped.`);return {...base,added:0,empty:true}}
  setRow(sel.id,'active','Creating playlist…',100);setOverall(si,0.88,n);
  writeLog(`Creating “${sel.name}”…`);
  let cr;
  try{cr=await patientYtm({type:'VIVI_YTM_TRANSFER_CREATE',title:sel.name,description:`Transferred from Spotify with ViviMusic Xten on ${new Date().toLocaleDateString()}`},say,lockedKey)}
  catch(e){
    // no playlist, but the lists of what was and wasn't found are kept
    if(cancelRequested&&!e.fatal){setRow(sel.id,'skipped','Stopped before creating playlist');writeLog('Stopped before creating this playlist.');return {...base,added:0,cancelled:true}}
    setRow(sel.id,'failed',e.fatal?'Stopped — account changed':`Failed: ${e.message}`,100);
    writeLog(e.fatal?`TRANSFER STOPPED: ${e.message}`:`Failed “${sel.name}”: ${e.message}`);
    return {...base,added:0,limited:base.limited||!!e.limited,error:e.message,fatal:!!e.fatal};
  }
  const ids=found.map(x=>x.videoId);
  let added=0;
  // vivi+ hook: 20 at a time, the page's own CHUNK, so a refused request is asked again alone
  const STEP=20;
  for(let i=0;i<ids.length;i+=STEP){
    if(cancelRequested){base.stopped='Stopped';writeLog(`Stopped after adding ${added} of ${ids.length}.`);break}
    setRow(sel.id,'active',`Adding tracks ${Math.min(i+STEP,ids.length)}/${ids.length}`,100);
    try{
      const ar=await patientYtm({type:'VIVI_YTM_TRANSFER_ADD',playlistId:cr.playlistId,videoIds:ids.slice(i,i+STEP)},say,lockedKey);
      // Trust the real count from YouTube Music, including a genuine 0.
      const got=Number(ar.added)||0,asked=Math.min(STEP,ids.length-i);
      added+=got;
      if(got<asked){base.stopped=`YouTube Music refused ${asked-got} track(s)`;writeLog(`YouTube Music refused ${asked-got} track(s), from “${found[i].song}” on.`)}
    }catch(e){
      // the playlist is there, with what was added so far: say so
      base.limited=base.limited||!!e.limited;base.stopped=e.message;base.fatal=!!e.fatal;
      if(e.limited||e.fatal||cancelRequested){writeLog(`Adding stopped after ${added} of ${ids.length}: ${e.message}`);break}
      writeLog(`${Math.min(STEP,ids.length-i)} track(s) could not be added, from “${found[i].song}” on: ${e.message}`);
    }
    setOverall(si,0.88+0.12*Math.min(1,(i+STEP)/ids.length),n);
  }
  setRow(sel.id,added===tracks.length?'done':'partial',`${added}/${tracks.length} added${missed.length||unsearched.length?` · ${missText(missed.length,unsearched.length)}`:''}`,100);
  writeLog(`Done: ${added}/${tracks.length} added.`);
  return {...base,added,playlistId:cr.playlistId};
}

async function run(){
  const chosen=selectedIds().map(id=>sources.find(s=>s.id===id)).filter(Boolean);
  if(!chosen.length||transferring)return;
  let lockedKey;
  try{
    const c=await checkYtm();
    lockedKey=c.account.key;
    if(c.changed){selInfo.textContent='YouTube Music account changed — check it above, then press Transfer again.';selInfo.classList.add('warnText');return}
  }catch(e){selInfo.textContent=`Cannot start: ${e.message}`;selInfo.classList.add('warnText');return}
  const target=ytAccount;
  transferring=true;cancelRequested=false;start.disabled=true;
  st={matched:0,missed:0,unsearched:0};updateStats();log.innerHTML='';
  const byId=new Map((window.__playlists||[]).map(p=>[p.id,p]));
  queue.innerHTML=chosen.map(s=>`<div class="qrow" data-id="${esc(s.id)}" data-state="queued">${iconHtml(byId.get(s.id)||{})}<div class="qmain"><b>${esc(s.name)}</b><div class="qstatus">Queued</div><div class="qbar"><i></i></div></div><span class="qstate"></span></div>`).join('');
  hideBrokenImgs(queue);
  $('picker').classList.add('hidden');$('results').classList.add('hidden');$('progress').classList.remove('hidden');
  $('stop').disabled=false;$('stop').textContent='Stop';
  $('progressTitle').textContent=`Transferring to ${acctName(target)}`;
  $('progressSub').textContent=`Playlist 1 of ${chosen.length}`;
  setOverall(0,0,chosen.length);
  t0=Date.now();$('statElapsed').textContent='0:00';timer=setInterval(()=>{$('statElapsed').textContent=fmtTime(Date.now()-t0)},1000);
  window.scrollTo({top:0,behavior:'smooth'});
  writeLog(`Transferring to YouTube Music account: ${acctName(target)}${acctLine(target)?' ('+acctLine(target)+')':''}`);
  const allResults=[];let fatalMsg='',limited=false;
  for(let si=0;si<chosen.length;si++){
    const sel=chosen[si];
    if(cancelRequested||fatalMsg||limited){setRow(sel.id,'skipped',limited?'Skipped — YouTube Music is limiting requests':'Skipped');allResults.push({id:sel.id,name:sel.name,total:counts.get(sel.id)||0,added:0,skipped:true});continue}
    $('progressSub').textContent=`Playlist ${si+1} of ${chosen.length} · ${sel.name}`;
    try{const done=await transferOne(sel,si,chosen.length,lockedKey);allResults.push(done);limited=!!done.limited;if(done.fatal)fatalMsg=done.error||done.stopped}
    catch(e){
      limited=!!e.limited;
      writeLog(e.fatal?`TRANSFER STOPPED: ${e.message}`:`Failed “${sel.name}”: ${e.message}`);
      setRow(sel.id,'failed',e.fatal?'Stopped — account changed':`Failed: ${e.message}`,100);
      allResults.push({id:sel.id,name:sel.name,total:0,matched:0,missed:[],added:0,error:e.message});
      if(e.fatal)fatalMsg=e.message;
    }
    setOverall(si+1,0,chosen.length);
  }
  transferring=false;clearInterval(timer);document.title=baseTitle;
  if(limited&&!fatalMsg&&!cancelRequested)fatalMsg='YouTube Music is limiting requests. Try again later.';
  showResults(allResults,{cancelled:cancelRequested,fatalMsg,target,elapsed:Date.now()-t0});
}

function showResults(list,{cancelled,fatalMsg,target,elapsed}){
  const added=list.reduce((a,x)=>a+(x.added||0),0);
  $('resultTitle').textContent=fatalMsg?'Transfer stopped':cancelled?'Transfer stopped':'Transfer complete';
  $('resultSub').textContent=`${added} track${added===1?'':'s'} added to ${acctName(target)}${acctLine(target)?' · '+acctLine(target):''} · ${fmtTime(elapsed)}${fatalMsg?' · '+fatalMsg:''}`;
  $('resultList').innerHTML=list.map(x=>{
    const ok=x.added>0&&x.added===x.total, bad=!!x.error||x.empty||x.cancelled||x.added===0, counted=x.skipped?'':missText(x.missed?.length||0,x.unsearched?.length||0)+' · ';
    const pill=x.error?'Failed':x.cancelled?'Stopped':x.skipped?'Skipped':x.empty?(x.missed?.length?'No matches':'Not searched'):`${x.added}/${x.total} added`;
    const link=x.playlistId?`<a href="https://music.youtube.com/playlist?list=${encodeURIComponent(x.playlistId)}" target="_blank" rel="noopener">Open in YouTube Music ↗</a>`:'';
    const listed=(ts,what)=>ts?.length?`<details><summary>Show ${ts.length} track${ts.length>1?'s':''} ${what}</summary><div class="misslist">${ts.map(t=>`<div>${esc(t.artist)} — ${esc(t.song)}</div>`).join('')}</div></details>`:'';
    const miss=listed(x.missed,'not found')+listed(x.unsearched,'not searched');
    return `<div class="resultRow"><div class="rtop"><b>${esc(x.name)}</b><span class="pill ${ok?'ok':bad?'bad':'warn'}">${esc(pill)}</span></div><div class="meta">${counted}${x.total} source tracks${x.error||x.stopped?' · '+esc(x.error||`not all added: ${x.stopped}`):''}</div>${link}${miss}</div>`;
  }).join('');
  $('progress').classList.add('hidden');$('results').classList.remove('hidden');
  window.scrollTo({top:0,behavior:'smooth'});
}

$('reload').onclick=load;
start.onclick=run;
$('stop').onclick=()=>{cancelRequested=true;$('stop').disabled=true;$('stop').textContent='Stopping…';writeLog('Stopping after the current track…')};
$('again').onclick=()=>{
  $('results').classList.add('hidden');$('picker').classList.remove('hidden');
  sourceList.querySelectorAll('input:checked').forEach(i=>{i.checked=false});
  updateSelection();recheckYtm();window.scrollTo({top:0,behavior:'smooth'});
};
$('filter').addEventListener('input',applyFilter);
$('selAll').onclick=()=>{sourceList.querySelectorAll('.source:not([hidden]) input').forEach(i=>{i.checked=true});updateSelection()};
$('selNone').onclick=()=>{sourceList.querySelectorAll('input:checked').forEach(i=>{i.checked=false});updateSelection()};
sourceList.addEventListener('change',updateSelection);
// Banner art: prefers a bundled src/header-art.webp, falls back to the remote copy,
// and quietly hides itself if neither loads (the banner still looks fine without it).
(()=>{
  const art=$('heroArt');if(!art)return;
  const sources=['header-art.webp','https://static.gamsgocdn.com/image/47cb0258a860d502f253589115b65369.webp'];
  let i=0;
  const next=()=>{
    if(i>=sources.length){art.style.display='none';console.warn('[Vivi] Banner image could not be loaded.');return}
    art.src=sources[i++];
  };
  art.addEventListener('load',()=>art.classList.add('on'));
  art.addEventListener('error',next);
  next(); // listeners are attached first, so a failed local file can never be missed
})();
load();
