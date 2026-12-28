/* Vivimusic Web+ — automix/split.js  (isolated world, before crossfade.js)
 *
 * Mixes drawn with parts of a song (automix.js normalizeSplit): only the voice, only the drums, or
 * several of these together, each looping on its own. The parts a mix plays are put together ahead
 * of it, in the analysis frame (split-host.js), as one piece of sound at the song's own speed: a tape.
 * The song's stretch deck holds it after the song and jumps to it as it does to any other second.
 * Drawn drums are a piece of their own, played past the stretcher, which would blur them.
 * Off by default (the setting "Split voice and music"). Without it, or when a tape isn't ready in
 * time, a mix plays as drawn for whole songs.
 */
(() => {
  'use strict';
  const RETRY_MS = 20000, ASK_MS = 120000, KEEP = 4;   // tapes kept: two sides of the coming mix, and of the one playing
  let on = false, state = null;
  const tapes = new Map();   // key -> { state: 'loading' | 'ready' | 'failed', buf, at, done }
  const A = () => window.__viviAutomix;
  const log = (...a) => console.log('%c[ViVi crossfade]', 'color:#ff805c', ...a);

  const speedOf = (m, side) => (side === 'in' ? A().inSpeedAt(m, m.split.in[0].at) : m.style === 'blend' && m.outRate > 1.0001 ? m.outRate : m.speedOut || 1);
  const jobOf = (m, side, sampleRate) => ({ id: side === 'in' ? m.nextId : m.fromId, layers: m.split[side], rate: speedOf(m, side), sampleRate });
  const sidesOf = (m) => ['out', 'in'].filter((s) => m?.split?.[s]?.length);
  const entry = (m, side, sampleRate) => tapes.get(JSON.stringify(jobOf(m, side, sampleRate)));

  // The tapes the mix plays, started once each; resolves when all are here or failed
  function prepare(m, ctx) {
    return Promise.all(sidesOf(m).map((side) => {
      const job = jobOf(m, side, ctx.sampleRate), key = JSON.stringify(job), was = tapes.get(key);
      if (was && (was.state !== 'failed' || performance.now() - was.at < RETRY_MS)) return was.done;
      const t = { key, state: 'loading', buf: null, at: performance.now(), done: null };
      tapes.delete(key);
      tapes.set(key, t);
      for (const k of [...tapes.keys()].slice(0, -KEEP)) tapes.delete(k);
      t.done = (async () => {
        try {
          const bytes = await A().audioBytes(job.id);
          const ch = await A().askFrame({ type: 'split', ...job, bytes, until: Date.now() + ASK_MS }, [bytes], ASK_MS);
          const made = (x) => { const b = ctx.createBuffer(2, x[0].length, ctx.sampleRate); x.forEach((y, c) => b.copyToChannel(y, c)); return b; };
          const buf = t.buf = made(ch.slice(0, 2));
          // its drawn drums, played beside the stretcher
          if (ch.length > 2) t.drums = { buf: made(ch.slice(2)), at: Math.min(...job.layers.filter((l) => l.part === 'hits').map((l) => l.at)) };
          t.state = 'ready';
          log(`automix: ${side === 'in' ? "the next song's" : "the playing song's"} split parts are ready (${buf.duration.toFixed(1)} s, in ${Math.round(performance.now() - t.at)} ms)`);
        } catch (e) {
          t.state = 'failed';
          t.at = performance.now();
          log('automix: no split parts for this mix (for now):', e?.message || e);
        }
      })();
      return t.done;
    }));
  }
  const ready = (m, ctx) => sidesOf(m).every((s) => entry(m, s, ctx.sampleRate)?.state === 'ready');
  const tape = (m, side, ctx) => { const t = m?.split?.[side]?.length ? entry(m, side, ctx.sampleRate) : null; return t?.state === 'ready' ? t : null; };

  // ───────── the setting, and the model it needs ─────────
  let asked = false;
  function follow() {
    const want = on ? !['ready', 'nogpu'].includes(state?.state) : !!state && state.state !== 'off';
    if (!want || asked) return;
    asked = true;
    A()?.askFrame({ type: 'splitModel', id: 'model', on }, [], 3600000).catch((e) => log('split:', e?.message || e)).finally(() => { asked = false; if (!on) follow(); });
  }
  try {
    chrome.storage.local.get({ automixSplit: false, automixSplitState: null }, (r) => { on = r.automixSplit === true; state = r.automixSplitState; follow(); });
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local') return;
      if (ch.automixSplitState) {
        state = ch.automixSplitState.newValue || null;
        if (on && state?.state === 'off') follow();   // (turned on again while the model was being removed)
      }
      if (ch.automixSplit) {
        on = ch.automixSplit.newValue === true;
        if (!on) tapes.clear();
        // (turned off while it downloads: the frame stops the download)
        asked = false;
        if (on && state?.state === 'nogpu') state = null;
        follow();
      }
    });
  } catch { /* extension context gone */ }

  window.__viviSplit = { usable: () => on && state?.state === 'ready', prepare, ready, tape };
})();
