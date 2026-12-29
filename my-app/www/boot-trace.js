// Launch timings: where the time goes between opening the app and using it.
// Marks are milliseconds since the page started loading; `proc` is how long the
// native process had already been running by then (small = cold launch, large =
// iOS reloaded only the page). The last 30 launches are kept in BOOT_TRACE_V1.
(function () {
  'use strict';
  const KEY = 'BOOT_TRACE_V1', KEEP = 30;
  const marks = {};
  let closed = false;
  window.bootMark = function (name) {
    if (closed || marks[name] != null) return;   // first occurrence only
    marks[name] = Math.round(performance.now());
  };
  window.bootMark('head');
  document.addEventListener('DOMContentLoaded', () => window.bootMark('dom'));
  window.addEventListener('load', () => window.bootMark('load'));
  // Saved in steps: a launch in the background can be suspended early.
  let proc = null;
  async function save() {
    try {
      const at = Math.round(performance.timeOrigin), P = window.Capacitor?.Plugins;
      const rec = { at, vis: document.visibilityState, mode: (document.body.className.match(/mode-(\w+)/) || [])[1] || '', m: marks };
      if (proc == null) { try { const s = await P?.BackgroundAudio?.getState?.(); if (s && s.procStartMs > 0) proc = Math.round(at - s.procStartMs); } catch (_) {} }
      rec.proc = proc;
      const raw = P?.Preferences ? (await P.Preferences.get({ key: KEY })).value : localStorage.getItem(KEY);
      let list = []; try { list = JSON.parse(raw) || []; } catch (_) {}
      list = list.filter((r) => r.at !== at);
      list.push(rec);
      const out = JSON.stringify(list.slice(-KEEP));
      if (P?.Preferences) await P.Preferences.set({ key: KEY, value: out }); else localStorage.setItem(KEY, out);
    } catch (_) {}
  }
  setTimeout(save, 2500);
  setTimeout(save, 6000);
  setTimeout(() => { closed = true; save(); }, 12000);
})();
