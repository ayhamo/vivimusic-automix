(() => {
  'use strict';
  // vivi+ hook: the 2 is this script's version, here and in the messages (ytm-transfer.js too): a tab that was open
  // during an update still runs the old script, which must not answer. Raise it when this file changes.
  if (window.__VIVI_YTM_TRANSFER_BRIDGE_2__) return;
  window.__VIVI_YTM_TRANSFER_BRIDGE_2__ = true;

  function cfg(key, fallback = null) {
    try { return window.ytcfg?.get?.(key) ?? fallback; } catch { return fallback; }
  }
  function context() {
    const c = cfg('INNERTUBE_CONTEXT');
    if (c && typeof c === 'object') {
      const ctx = structuredClone(c);
      // Brand-account sessions: make sure requests act on the active account.
      const delegated = cfg('DELEGATED_SESSION_ID');
      if (delegated) { ctx.user = ctx.user || {}; if (!ctx.user.onBehalfOfUser) ctx.user.onBehalfOfUser = delegated; }
      return ctx;
    }
    return { client: { clientName: cfg('INNERTUBE_CLIENT_NAME', 'WEB_REMIX'), clientVersion: cfg('INNERTUBE_CLIENT_VERSION', '1.20260901.01.00'), hl: navigator.language || 'en-US', gl: 'US' } };
  }
  async function sha1(text) {
    const b = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(b), x => x.toString(16).padStart(2,'0')).join('');
  }
  function cookie(name) {
    const prefix = name + '=';
    for (const part of document.cookie.split(';')) {
      const v = part.trim();
      if (v.startsWith(prefix)) return decodeURIComponent(v.slice(prefix.length));
    }
    return null;
  }
  async function authHeader() {
    const sapisid = cookie('SAPISID') || cookie('__Secure-3PAPISID') || cookie('__Secure-1PAPISID');
    if (!sapisid) return null;
    const ts = Math.floor(Date.now()/1000);
    return `SAPISIDHASH ${ts}_${await sha1(`${ts} ${sapisid} ${location.origin}`)}`;
  }
  async function ytmFetch(endpoint, body, attempt = 0, signedOut = false) {
    const key = cfg('INNERTUBE_API_KEY');
    if (!key) throw new Error('YouTube Music is still loading. Reload the YouTube Music tab and retry.');
    const headers = {'Content-Type':'application/json','Accept':'application/json'};
    const auth = signedOut ? null : await authHeader();
    if (auth) headers.Authorization = auth;
    // Same identity headers the YouTube Music web client sends, so requests
    // go to the account currently active in the tab (not just Google account #0).
    const authUser = signedOut ? null : cfg('SESSION_INDEX'); if (authUser !== null && authUser !== undefined && authUser !== '') headers['X-Goog-AuthUser'] = String(authUser);
    const pageId = signedOut ? null : cfg('DELEGATED_SESSION_ID'); if (pageId) headers['X-Goog-PageId'] = String(pageId);
    headers['X-Origin'] = location.origin;
    const r = await fetch(`${location.origin}/youtubei/v1/${endpoint}?key=${encodeURIComponent(key)}`, {method:'POST',credentials:signedOut?'omit':'include',headers,body:JSON.stringify(body),cache:'no-store'});
    // One retry only on a transient failure (5xx) — enough to ride out a
    // brief hiccup without meaningfully slowing down the normal case, where
    // this branch never triggers at all.
    if (r.status >= 500 && attempt < 1) {
      await new Promise(res => setTimeout(res, 500));
      return ytmFetch(endpoint, body, attempt + 1, signedOut);
    }
    // vivi+ hook: too many requests. Half a second doesn't help there: transfer.js pauses, as long as it takes.
    if (r.status === 429) throw Object.assign(new Error('YouTube Music is limiting requests (429)'), { limited: true });
    if (signedOut && r.status === 403) throw Object.assign(new Error('YouTube Music refuses signed-out searches for now (403)'), { blocked: true });
    const text = await r.text();
    if (!r.ok) throw new Error(`YouTube Music request failed (${r.status}): ${text.slice(0,220)}`);
    return text ? JSON.parse(text) : {};
  }
  // vivi+ hook: plus/song-match.js decides which result is the song, or that none is. The search is signed
  // out: signed in, it can leave out the best hit (seen on one account: most well-known originals missing).
  const ONLY_SONGS='EgWKAQIIAWoKEAkQBRAKEAMQBA==',ONLY_VIDEOS='EgWKAQIQAWoKEAkQChAFEAMQBA==';
  // After many searches Google can refuse signed-out ones for a while (a "Sorry" page, 403): then signed in, where
  // a song that isn't in the results may only have been left out, so it counts as not searched.
  let blockedUntil=0;
  async function searchTrack(t){
    const M=globalThis.__viviSongMatch,ctx=context(); delete ctx.user;
    let signedIn=false;
    const qs=M.queries(t);
    const search=async(query,params)=>{
      let d=null;
      if(Date.now()>=blockedUntil){
        try{d=await ytmFetch('search',{context:ctx,query,params},0,true)}catch(e){if(!e.blocked)throw e;blockedUntil=Date.now()+600000}
      }
      if(!d){signedIn=true;d=await ytmFetch('search',{context:context(),query,params})}
      if(!d?.contents)throw new Error('YouTube Music sent no search results.');   // not the same as nothing found
      return M.rows(d);
    };
    const songs=[];
    for(const q of qs){
      const found=await search(q,ONLY_SONGS),hit=M.pick(t,found);
      if(hit)return hit;
      songs.push(found);
    }
    // every search has the same song first: it may be it under a name in another script
    if(songs[0].length&&songs.every(f=>f[0]?.videoId===songs[0][0].videoId)){const hit=M.pick(t,songs[0],true);if(hit)return hit}
    const video=M.pick(t,await search(qs[0],ONLY_VIDEOS));
    if(!video&&signedIn)throw new Error('YouTube Music refuses signed-out searches for now.');
    return video;
  }
  async function createPlaylist(title,description=''){
    const d=await ytmFetch('playlist/create',{context:context(),title,description,privacyStatus:'PRIVATE'});
    const id=d?.playlistId || d?.playlistId?.value; if(!id) throw new Error('YouTube Music did not return a playlist ID.'); return id;
  }
  async function addVideos(playlistId,videoIds){
    let added=0;
    // Smaller batches are handled reliably by YouTube Music's edit_playlist
    // endpoint; larger ones (e.g. 50 at once) have been observed to fail
    // without an 'actions' field in the response, which must NOT be treated
    // as success — doing so previously caused Vivi to report tracks as
    // "added" when YouTube Music had actually added nothing.
    const CHUNK = 20;
    for(let i=0;i<videoIds.length;i+=CHUNK){
      const chunk=videoIds.slice(i,i+CHUNK).filter(Boolean);
      if(!chunk.length)continue;
      // vivi+ hook: no check for doubles, or a playlist with a song twice has the whole request refused
      const d=await ytmFetch('browse/edit_playlist',{context:context(),playlistId,actions:chunk.map(id=>({action:'ACTION_ADD_VIDEO',addedVideoId:id,dedupeOption:'DEDUPE_OPTION_SKIP'}))});
      // Only count a chunk as added when YouTube Music explicitly confirms
      // success. A missing/ambiguous response is treated as 0 added, not as
      // a guessed success — better to under-report than to lie about it.
      if(d?.status==='STATUS_SUCCEEDED') added+=chunk.length;
    }
    return added;
  }
  const rt = x => x?.runs?.map(r=>r?.text||'').join('') || x?.simpleText || '';
  function findKey(n, key, depth = 0) {
    if (!n || typeof n !== 'object' || depth > 12) return null;
    if (n[key]) return n[key];
    for (const v of Object.values(n)) { const r = findKey(v, key, depth + 1); if (r) return r; }
    return null;
  }
  // Ask YouTube Music which account the session is actually acting as.
  // This is the same server-side truth that playlists get created under.
  async function accountInfo() {
    const out = { name: '', email: '', handle: '', photo: '', key: '' };
    try {
      const d = await ytmFetch('account/account_menu', { context: context() });
      const h = findKey(d, 'activeAccountHeaderRenderer');
      if (h) {
        out.name = rt(h.accountName);
        out.email = rt(h.email);
        out.handle = rt(h.channelHandle);
        const th = h.accountPhoto?.thumbnails || [];
        out.photo = th.length ? th[th.length - 1].url || '' : '';
      }
    } catch (e) { if (e?.limited) throw e; }   // vivi+ hook: limited is not another account
    const sync = String(cfg('DATASYNC_ID') || cfg('DELEGATED_SESSION_ID') || '');
    out.key = [sync, out.email, out.handle, out.name, cfg('SESSION_INDEX') ?? ''].join('|');
    return out;
  }
  async function ready(){
    if(!location.hostname.includes('music.youtube.com')) throw new Error('Open YouTube Music first.');
    if(!cfg('INNERTUBE_API_KEY')) throw new Error('YouTube Music is still loading. Reload the tab and retry.');
    if(!await authHeader()) throw new Error('YouTube Music login session not visible. Sign in to YouTube Music and retry.');
    return {ok:true,title:document.title||'YouTube Music',account:await accountInfo()};
  }
  window.addEventListener('message', async ev=>{
    if(ev.source!==window || ev.data?.source!=='VIVI_YTM_TRANSFER_CONTENT_2') return;
    const {id,op,payload}=ev.data;
    const reply={source:'VIVI_YTM_TRANSFER_PAGE_2',id};
    try {
      if(op==='READY') reply.result=await ready();
      else if(op==='SEARCH') reply.result={ok:true,result:await searchTrack(payload.track)};
      else if(op==='CREATE') reply.result={ok:true,playlistId:await createPlaylist(payload.title,payload.description||'')};
      else if(op==='ADD') reply.result={ok:true,added:await addVideos(payload.playlistId,payload.videoIds||[])};
      else throw new Error('Unknown YouTube Music transfer operation.');
    } catch(e) { reply.result={ok:false,error:e?.message||String(e),limited:!!e?.limited}; }
    window.postMessage(reply,'*');
  });
})();
