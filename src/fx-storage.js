/* VIVIMUSIC WEB (Firefox) — fx-storage.js  (content script, isolated world)
 *
 * Firefox's storage.local.get occasionally fails right as a page loads
 * ("An unexpected error occurred"). The callback then gets `undefined`, and
 * every module reading its settings in that moment would silently fall back
 * to "off". Retry such reads a few times before giving up.
 */
(() => {
  'use strict';
  if (window.__viviStorageRetry) return;
  window.__viviStorageRetry = true;
  const area = chrome.storage && chrome.storage.local;
  if (!area) return;
  const nativeGet = area.get.bind(area);

  const read = (keys, tries) => new Promise((resolve, reject) => {
    Promise.resolve(nativeGet(keys)).then(resolve, (err) => {
      if (tries <= 0) { reject(err); return; }
      setTimeout(() => read(keys, tries - 1).then(resolve, reject), 250);
    });
  });

  function get(keys, callback) {
    const p = read(keys === undefined ? null : keys, 4);
    if (typeof callback !== 'function') return p;
    p.then(callback, (err) => {
      console.warn('[Vivimusic] storage read failed:', err && err.message);
      // still answer, as the browser would with nothing stored: the defaults asked for, else {}
      // (a caller waiting on its callback must not wait forever)
      callback(keys && typeof keys === 'object' && !Array.isArray(keys) ? { ...keys } : {});
    });
    return undefined;
  }

  // A saved map (song or pair -> something) changed by `change(map)`: read afresh, changed, written, one after the
  // other, in every tab. Writing this page's own copy back lost another tab's entries, and after a read that failed
  // at page load (get above answers with the defaults) the whole map. Rejects when it can't be read: nothing is written.
  // (Firefox's locks are the page's: they can't read a promise of ours ("Permission denied to access property then")
  // and every save failed, so there only this tab's own writes wait for each other)
  const locks = window.wrappedJSObject ? null : navigator.locks;
  const chains = new Map();
  window.__viviMapWrite = (key, change) => {
    const run = async () => {
      const s = await read({ [key]: {} }, 4);
      if (!s) throw new Error('the saved data could not be read');
      const map = { ...(s[key] || {}) };
      change(map);
      await area.set({ [key]: map });
    };
    const p = (chains.get(key) || Promise.resolve()).catch(() => {})
      .then(() => (locks?.request ? locks.request('vivi-map-' + key, run) : run()));
    chains.set(key, p);
    return p;
  };

  try { area.get = get; } catch { /* read-only in this browser: keep the native one */ }
})();
