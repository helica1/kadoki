// FileAccess plugin will be available globally through Capacitor

// No import needed - Capacitor automatically registers plugins

// PERFORMANCE (Android-only jank fix): gate verbose console.log behind a runtime
// flag. On Android the WebView intercepts EVERY console.log on the UI thread and
// writes logcat synchronously; this app logs heavily (per-scroll [scroll-trace],
// per-switch deck-state saves, dict lookups), which janked scrolling + lookups
// ("unresponsive then perks up"). iOS's console path is cheap, so iOS stayed
// snappy. Default OFF for speed; `localStorage.setItem('KADOKI_DEBUG','1')` then
// reload re-enables it for diagnosis. console.error / console.warn are left
// intact so crashes/warnings still reach logcat.
(function () {
  try { window.__KDBG = (localStorage.getItem('KADOKI_DEBUG') === '1'); }
  catch (_) { window.__KDBG = false; }
  const _origLog = console.log.bind(console);
  console.log = function () { if (window.__KDBG) _origLog.apply(console, arguments); };
})();

// Cleared the first time displayCard is asked to start audio. Keeps the
// app silent on launch so the user can choose when to start playback.
window.startupAutoPlayBlocked = true;

// System-gesture safe zones (iOS + Android). A swipe that BEGINS within these
// edge bands belongs to the OS — top = notification shade / Control Center,
// bottom = app switcher / home — so the app's swipe handlers must ignore it,
// otherwise the system gesture also fires an in-app action. Generous enough to
// cover the status-bar/notch region up top and the gesture-nav pill / home
// indicator at the bottom on both platforms. `_inSystemGestureZone(clientY)` is
// called at the START point of every vertical-swipe handler.
window.SYS_GESTURE_TOP = 64;
window.SYS_GESTURE_BOTTOM = 72;
window._inSystemGestureZone = function (clientY) {
  if (!Number.isFinite(clientY)) return false;
  const vh = window.innerHeight || 0;
  // These margins were chosen for PORTRAIT. In landscape the viewport is less
  // than half as tall, so the same 64 + 72 px swallowed a third of the screen
  // and swipes there quietly did nothing — and the notification shade / home
  // indicator targets are smaller in landscape anyway.
  const landscape = (window.innerWidth || 0) > vh;
  const top = landscape ? 24 : window.SYS_GESTURE_TOP;
  const bottom = landscape ? 34 : window.SYS_GESTURE_BOTTOM;
  return clientY <= top || (vh > 0 && clientY >= vh - bottom);
};
// "Reverse horizontal swipe direction" pref. Swipe handlers (card / audio /
// read transport) read it synchronously from localStorage; preferences.js
// dual-writes localStorage + Capacitor Preferences on change. localStorage can
// be wiped while Capacitor Preferences survives — restore the local copy at
// boot so the toggle sticks (same pattern as AI_AUTO_PROCESS in ai.js).
// Hardwired ON: the reversed direction IS the intended swipe mapping (the
// old toggle + its pref are gone).
window._hSwipeReversed = () => true;
// KEEP_AWAKE_MIN survives a localStorage wipe via Capacitor Preferences (same
// pattern as REVERSE_H_SWIPE above). keep-awake.js reads localStorage.
(async () => {
  try {
    if (localStorage.getItem('KEEP_AWAKE_MIN') === null) {
      const p = window.Capacitor?.Plugins?.Preferences;
      if (p) {
        const r = await p.get({ key: 'KEEP_AWAKE_MIN' });
        if (r && r.value !== null && r.value !== undefined) {
          localStorage.setItem('KEEP_AWAKE_MIN', r.value);
          try { window.keepAwake?.refresh(); } catch (_) {}
        }
      }
    }
  } catch (_) {}
})();
// Cue → audio offset (ms). Compensates for two real-world issues:
//   (a) SRT timestamps tend to land *at* the first phoneme rather than
//       just before it, so playback starts mid-word.
//   (b) MP3 seek is frame-aligned (~26 ms granularity), can land *after*
//       the requested startMs.
// We start AUDIO_START_OFFSET_MS earlier than the cue says. End is left
// alone — we don't want to chop the trailing word.
window.AUDIO_START_OFFSET_MS = 150;
let allNotes = [];
let currentCardIndex = 0;
let currentAudio = null;

// Click-free <audio> element start/stop (rule: audio never starts or stops
// with a click). Steps .volume over ~30 ms before a pause / after a play.
// iOS WKWebView ignores .volume (always reads 1), so there these degrade to
// the plain pause()/play() — iOS clips that need it carry ramps baked in by
// AudioSlicer instead. Android WebView + macOS WKWebView honour .volume.
// A play that races a pending fade-out cancels it (per-element generation).
window.kadokiElFade = (function () {
  const MS = 30;
  let volOk = null;
  const supported = () => {
    if (volOk === null) {
      try { const a = new Audio(); a.volume = 0.5; volOk = Math.abs(a.volume - 0.5) < 0.01; }
      catch (_) { volOk = false; }
    }
    return volOk;
  };
  function ramp(el, to, ms, done) {
    const gen = el._kFadeGen = (el._kFadeGen || 0) + 1;
    const v0 = el.volume, t0 = performance.now();
    const step = () => {
      if (el._kFadeGen !== gen) return;
      const k = Math.min(1, (performance.now() - t0) / ms);
      try { el.volume = v0 + (to - v0) * k; } catch (_) {}
      if (k < 1) setTimeout(step, 5); else if (done) done();
    };
    setTimeout(step, 5);
  }
  // ---- Anki card clips (el._kCard): 10 ms in, 10 ms out — at a stop or swipe
  // AND just before the clip's own end. On iOS a card clip plays through a Web
  // Audio gain node (scheduled ramps): iOS has long ignored <audio>.volume
  // while still reading back what was set, so the probe can't be trusted. The
  // context runs only while clips play (an idle running context keeps the
  // audio hardware awake) and is suspended shortly after they stop.
  const CARD_MS = 10;
  let ctx = null, idleTimer = 0;
  function audioCtx() {
    // Pure Web Audio (no <audio> playing) counts as "ambient" on iOS and is
    // muted by the ring/silent switch; card clips are playback, like the
    // app's own player.
    try { if (navigator.audioSession && navigator.audioSession.type !== 'playback') navigator.audioSession.type = 'playback'; } catch (_) {}
    if (ctx === null) {
      try { const C = window.AudioContext || window.webkitAudioContext; ctx = C ? new C() : false; } catch (_) { ctx = false; }
    }
    if (!ctx) return null;
    clearTimeout(idleTimer);
    if (ctx.state === 'suspended') { try { ctx.resume(); } catch (_) {} }
    return ctx;
  }
  // iOS starts (and resumes) an AudioContext only from a user gesture; a
  // context made outside one (the next card's pre-decode) stays suspended
  // and plays silence. Every tap or swipe wakes it — the swipe that brings a
  // card in unlocks that card's clip.
  for (const t of ['touchend', 'pointerup', 'keydown']) {
    document.addEventListener(t, () => {
      if (ctx && ctx.state !== 'running') { try { ctx.resume(); } catch (_) {} }
    }, { capture: true, passive: true });
  }
  function idleSoon() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { try { if (ctx && ctx.state === 'running') ctx.suspend(); } catch (_) {} }, 30000);
  }
  // Route once, on first play (an element can't be un-routed). Without a
  // usable context the clip just plays unfaded, as before.
  function gainOf(el) {
    if (el._kGain !== undefined) return el._kGain;
    el._kGain = null;
    const c = audioCtx();
    if (c && c.state === 'running') {   // routing into a stalled context = silence
      try {
        const g = c.createGain();
        c.createMediaElementSource(el).connect(g);
        g.connect(c.destination);
        g.gain.value = 0;
        el._kGain = g;
        el.addEventListener('playing', () => cardShape(el));
        el.addEventListener('ratechange', () => { if (!el.paused) cardShape(el); });
        el.addEventListener('pause', idleSoon);
        el.addEventListener('ended', idleSoon);
      } catch (_) {}
    }
    return el._kGain;
  }
  // From the current position: ramp in, hold, ramp out ending at the clip's end.
  function cardShape(el) {
    const g = el._kGain, c = ctx;
    if (!g || !c) return;
    const t = c.currentTime, k = CARD_MS / 1000;
    const p = g.gain;
    p.cancelScheduledValues(t);
    p.setValueAtTime(p.value, t);
    p.linearRampToValueAtTime(1, t + k);
    const left = (el.duration - el.currentTime) / (el.playbackRate || 1);
    if (Number.isFinite(left) && left > 3 * k) {
      p.setValueAtTime(1, t + left - k - 0.002);
      p.linearRampToValueAtTime(0, t + left - 0.002);
    }
  }
  const useGain = () => !supported() || window.Capacitor?.getPlatform?.() === 'ios';
  // Volume path (Android / Mac): the same shape on el.volume.
  function cardTail(el) {
    clearTimeout(el._kTail);
    const left = (el.duration - el.currentTime) / (el.playbackRate || 1);
    if (Number.isFinite(left) && left > 0.03) {
      el._kTail = setTimeout(() => { el._kDucked = false; if (!el.paused) { el._kDucked = true; ramp(el, 0, CARD_MS); } }, (left - CARD_MS / 1000 - 0.002) * 1000);
    }
  }
  function cardPlay(el) {
    if (useGain()) {
      const g = gainOf(el);
      if (g) { audioCtx(); try { g.gain.cancelScheduledValues(ctx.currentTime); g.gain.setValueAtTime(0, ctx.currentTime); } catch (_) {} }
      return el.play();   // 'playing' shapes the ramps once sound actually starts
    }
    el._kDucked = false;
    if (el.paused) { try { el.volume = 0; } catch (_) {} }
    if (!el._kTailWired) {
      el._kTailWired = true;
      el.addEventListener('playing', () => cardTail(el));
      el.addEventListener('ratechange', () => { if (!el.paused) cardTail(el); });
    }
    const pr = el.play();
    ramp(el, 1, CARD_MS);
    return pr;
  }
  function cardPause(el, after) {
    clearTimeout(el._kTail);
    const g = el._kGain;
    if (useGain() && g && ctx && !el.paused) {
      const t = ctx.currentTime;
      try { g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(g.gain.value, t); g.gain.linearRampToValueAtTime(0, t + CARD_MS / 1000); } catch (_) {}
      const gen = el._kFadeGen = (el._kFadeGen || 0) + 1;
      setTimeout(() => { if (el._kFadeGen === gen) { try { el.pause(); } catch (_) {} } if (after) after(); }, CARD_MS + 4);
      return;
    }
    if (el.paused || !supported()) {
      el._kFadeGen = (el._kFadeGen || 0) + 1;
      try { el.pause(); } catch (_) {}
      if (after) after();
      return;
    }
    ramp(el, 0, CARD_MS, () => {
      try { el.pause(); } catch (_) {}
      try { el.volume = 1; } catch (_) {}
      if (after) after();
    });
  }

  return {
    // Fade out, then pause; `after` runs once the element is paused (also
    // immediately when already paused / unsupported).
    pause(el, after, ms) {
      if (el && el._kBuf) { el.pause(); if (after) after(); return; }   // kadokiClip: fades itself
      if (el && el._kCard) return cardPause(el, after);
      if (!el) { if (after) after(); return; }
      if (el.paused || !supported()) {
        el._kFadeGen = (el._kFadeGen || 0) + 1;   // drop any ramp still running
        try { el.pause(); } catch (_) {}
        if (after) after();
        return;
      }
      ramp(el, 0, ms || MS, () => {
        try { el.pause(); } catch (_) {}
        try { el.volume = 1; } catch (_) {}
        if (after) after();
      });
    },
    // play() with a fade-in (from the current level when a fade-out was
    // still running). Returns the play() promise.
    play(el, ms) {
      if (!el) return Promise.resolve();
      if (el._kBuf) return el.play();
      if (el._kCard) return cardPlay(el);
      if (!supported()) return el.play();
      el._kDucked = false;
      if (el.paused) { try { el.volume = 0; } catch (_) {} }
      const pr = el.play();
      ramp(el, 1, ms || MS);
      return pr;
    },
    // Ramp toward silence WITHOUT pausing — the tail of a clip whose own
    // end is a hard cut (onended still fires naturally).
    duck(el, ms) { if (el && !el.paused && supported() && el._kDucked !== true) { el._kDucked = true; ramp(el, 0, ms || MS); } },
    supported,
    useGain,
    audioCtx,
    idleSoon,
  };
})();

// iOS Anki card clips, decoded into memory and played straight from Web Audio
// (an <audio> element routed through Web Audio waits on its own buffering on
// every start, which made fast swiping lag). Start is immediate; every start
// and stop is a 10 ms ramp, so a swipe before the clip ends crossfades the old
// clip out under the new one. Decoded clips are kept for the last few cards
// and the next card is decoded ahead (prefetch).
// Plays the element-shaped subset card mode uses: play / pause / paused /
// ended / currentTime / duration / playbackRate / 'ended' / src / load.
// At a speed other than 1x (a buffer source would change the pitch) or for a
// clip the system can't decode, it falls back to an <audio> element.
window.kadokiClip = (function () {
  const MS = 10;
  const cache = new Map();   // src → Promise<AudioBuffer>; most recent last
  function decode(src) {
    if (cache.has(src)) { const p = cache.get(src); cache.delete(src); cache.set(src, p); return p; }
    const c = window.kadokiElFade.audioCtx();
    const p = (async () => {
      if (!c) throw new Error('no audio context');
      const ab = await (await fetch(src)).arrayBuffer();
      return await new Promise((res, rej) => c.decodeAudioData(ab, res, rej));
    })();
    p.catch(() => cache.delete(src));
    cache.set(src, p);
    while (cache.size > 8) cache.delete(cache.keys().next().value);
    return p;
  }
  // Needs the Audio Session API to escape the silent switch (iOS 16.4+);
  // without it card clips stay on <audio> elements.
  const usable = () => window.kadokiElFade.useGain() && (window.audioPlaybackRate || 1) === 1 && !!navigator.audioSession;

  class Clip {
    constructor(src) {
      this._kBuf = true;
      this.src = src;
      this.paused = true;
      this.ended = false;
      this.playbackRate = 1;
      this._off = 0; this._t0 = 0; this._gen = 0;
      this._node = null; this._gain = null; this._dur = NaN; this._el = null;
      this._ls = {};
      this._buf = decode(src);
    }
    addEventListener(t, fn) { (this._ls[t] = this._ls[t] || []).push(fn); }
    _fire(t) { for (const fn of (this._ls[t] || [])) { try { fn(); } catch (_) {} } }
    get duration() { return this._el ? this._el.duration : this._dur; }
    get currentTime() {
      if (this._el) return this._el.currentTime;
      const c = window.kadokiElFade.audioCtx();
      return (this._node && c) ? this._off + (c.currentTime - this._t0) : this._off;
    }
    set currentTime(v) {
      if (this._el) { this._el.currentTime = v; return; }
      const playing = !this.paused;
      if (playing) this._stop(0);
      this._off = Math.max(0, +v || 0);
      this.ended = false;
      if (playing) this.play();
    }
    async play() {
      if (this._el) { this.paused = false; this.ended = false; return this._el.play(); }
      this.paused = false; this.ended = false;
      const gen = ++this._gen;
      let buf;
      try { buf = await this._buf; }
      catch (_) {   // undecodable here: the <audio> element path
        if (gen !== this._gen || this.paused) return;
        return this._fallback();
      }
      const c = window.kadokiElFade.audioCtx();
      if (gen !== this._gen || this.paused) return;
      // Never silent: no running context (iOS hasn't allowed it to start) →
      // this clip plays on an <audio> element instead.
      if (!c || c.state !== 'running') {
        if (c) { try { await Promise.race([c.resume(), new Promise(r => setTimeout(r, 120))]); } catch (_) {} }
        if (gen !== this._gen || this.paused) return;
        if (!c || c.state !== 'running') return this._fallback();
      }
      this._dur = buf.duration;
      if (this._off >= buf.duration) this._off = 0;
      const g = c.createGain(), n = c.createBufferSource();
      n.buffer = buf;
      n.connect(g); g.connect(c.destination);
      const t = c.currentTime, k = MS / 1000, left = buf.duration - this._off;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(1, t + k);
      if (left > 3 * k) {
        g.gain.setValueAtTime(1, t + left - k);
        g.gain.linearRampToValueAtTime(0, t + left);
      }
      n.onended = () => {
        if (this._node !== n) return;   // stopped / replaced
        this._node = null; this._gain = null;
        this.paused = true; this.ended = true; this._off = 0;
        this._fire('ended');
        window.kadokiElFade.idleSoon();
      };
      n.start(t, this._off);
      this._node = n; this._gain = g; this._t0 = t;
    }
    // A plain <audio> (not routed through the context that isn't running;
    // unfaded, as card clips played before).
    _fallback() {
      this._el = new Audio(this.src);
      this._el.currentTime = this._off || 0;
      this._el.addEventListener('ended', () => { this.ended = true; this.paused = true; this._fire('ended'); });
      return this._el.play();
    }
    // Ramp out over 10 ms and stop (the next clip may already be fading in).
    _stop(ms) {
      const n = this._node, g = this._gain, c = window.kadokiElFade.audioCtx();
      this._node = null; this._gain = null;
      if (!n || !c) return;
      const t = c.currentTime, k = ms / 1000;
      try {
        g.gain.cancelScheduledValues(t);
        g.gain.setValueAtTime(g.gain.value, t);
        g.gain.linearRampToValueAtTime(0, t + k);
        n.stop(t + k + 0.002);
      } catch (_) { try { n.stop(); } catch (_) {} }
    }
    pause() {
      if (this._el) { try { this._el.pause(); } catch (_) {} this.paused = true; return; }
      this._gen++;
      if (this.paused) return;
      this._off = this.currentTime;
      this.paused = true;
      this._stop(MS);
      window.kadokiElFade.idleSoon();
    }
    load() {}
  }

  return {
    // A card clip: the in-memory player where it applies, else an <audio>.
    create(src) {
      if (!usable()) { const a = new Audio(src); a._kCard = true; return a; }
      return new Clip(src);
    },
    // Decode ahead (the next card), so its swipe never waits on a decode.
    prefetch(src) { if (src && usable()) decode(src).catch(() => {}); },
  };
})();

let stopwatchSeconds = 0;
let stopwatchTimeout = 20; // default timeout in seconds
let stopwatchInterval = null;
let lastInteractionTime = Date.now();
let viewedNotes = new Set();
let currentZip = null;
let currentApkgReader = null; // open zip.js ZipReader for the active deck (lazy media)
let _deckLoadInFlight = false; // serializes loadDeckFromFile against concurrent calls
let mediaCache = new Map(); // LRU cache for media files
let maxCacheSize = 50; // Limit cache to 50 media files

// Progressive loading state
let isLoadingComplete = false;
let backgroundProcessor = null;
let totalNotesExpected = 0;
let notesProcessed = 0;

// Capacitor-specific variables
let Filesystem, Preferences;
let currentFileUri = null; // Store file URI for Capacitor
let currentStoredPath = null; // Store app's private file path

// Enhanced debugging
function debugLog(message) {
  // Fast path: when debug logging is off and no on-screen console is wired,
  // skip building the timestamp/template string entirely. debugLog runs ~7–12×
  // per card swipe; on Android even this string work + a gated console.log adds
  // up to UI-thread jank during rapid swiping.
  if (!window.__KDBG && (!window.debugLog || window.debugLog === debugLog)) return;
  const timestamp = new Date().toLocaleTimeString();
  const logMessage = `[APP] ${timestamp}: ${message}`;
  console.log(logMessage);

  // Forward to a SEPARATE on-screen HTML debug console if one exists — but NEVER
  // when window.debugLog is THIS function. index.html does `window.debugLog =
  // debugLog` to expose it globally, so an unguarded forward calls itself
  // forever: a stack overflow on every debugLog call (and isCapacitorEnvironment
  // calls it repeatedly). That burned ~60k recursions, aborted the reading-mode
  // restore (→ opens a few lines back) and the card render (→ blank card), and
  // caused multi-second mode-switch lag.
  if (window.debugLog && window.debugLog !== debugLog) {
    window.debugLog(message);
  }
}

// Persistence keys for Capacitor
const PERSISTENCE_KEYS = {
  FILE_URI: 'ankiDeckFILE_URI',
  CARD_INDEX: 'ankiDeckCARD_INDEX',
  FILE_NAME: 'ankiDeckFILE_NAME',
  STORED_FILE_PATH: 'ankiDeckSTORED_FILE_PATH',
  LAST_ACCESSED: 'ankiDeckLAST_ACCESSED'
};

// Initialize Capacitor plugins with better error handling
async function initCapacitorPlugins() {
  debugLog("Initializing Capacitor plugins...");
  
  if (window.Capacitor) {
    debugLog("Capacitor core detected");
    
    // Try different ways to access the plugins
    let fsPlugin = null;
    let prefsPlugin = null;
    
    // Method 1: Try Capacitor.Plugins (standard way)
    if (window.Capacitor.Plugins) {
      debugLog("Capacitor.Plugins available");
      fsPlugin = window.Capacitor.Plugins.Filesystem;
      prefsPlugin = window.Capacitor.Plugins.Preferences;
    }
    
    // Method 2: Try direct plugin access (some versions)
    if (!fsPlugin && window.Filesystem) {
      debugLog("Trying direct window.Filesystem");
      fsPlugin = window.Filesystem;
    }
    if (!prefsPlugin && window.Preferences) {
      debugLog("Trying direct window.Preferences");
      prefsPlugin = window.Preferences;
    }
    
    // Method 3: Try Capacitor namespace (older versions)
    if (!fsPlugin && window.Capacitor.Filesystem) {
      debugLog("Trying Capacitor.Filesystem");
      fsPlugin = window.Capacitor.Filesystem;
    }
    if (!prefsPlugin && window.Capacitor.Preferences) {
      debugLog("Trying Capacitor.Preferences");
      prefsPlugin = window.Capacitor.Preferences;
    }
    
    // Method 4: Try importing plugins dynamically
    if (!fsPlugin || !prefsPlugin) {
      try {
        debugLog("Trying dynamic plugin import");
        const { Filesystem: DynamicFS, Preferences: DynamicPrefs } = await import('@capacitor/filesystem');
        if (!fsPlugin) fsPlugin = DynamicFS;
        if (!prefsPlugin) prefsPlugin = DynamicPrefs;
      } catch (importError) {
        debugLog(`Dynamic import failed: ${importError.message}`);
      }
    }
    
    // Set global references
    if (fsPlugin) {
      Filesystem = fsPlugin;
      window.Filesystem = fsPlugin;
      debugLog("✅ Filesystem plugin available");
    } else {
      debugLog("❌ Filesystem plugin not found");
    }
    
    if (prefsPlugin) {
      Preferences = prefsPlugin;
      window.Preferences = prefsPlugin;
      debugLog("✅ Preferences plugin available");
    } else {
      debugLog("❌ Preferences plugin not found");
    }
    
    // Test the plugins
    if (prefsPlugin) {
      try {
        await prefsPlugin.get({ key: 'test' });
        debugLog("✅ Preferences plugin working");
      } catch (testError) {
        debugLog(`⚠️ Preferences test failed: ${testError.message}`);
      }
    }
    
    const success = !!(fsPlugin && prefsPlugin);
    debugLog(`Capacitor initialization result: ${success}`);
    return success;
    
  } else {
    debugLog("⚠️ Capacitor not available (running in web environment)");
    return false;
  }
}

// Check if running in Capacitor environment
function isCapacitorEnvironment() {
  // Try multiple ways to detect working Capacitor plugins
  let hasFilesystem = false;
  let hasPreferences = false;
  
  // Check various possible locations for the plugins
  if (window.Capacitor) {
    // Standard location
    hasFilesystem = !!(window.Capacitor.Plugins?.Filesystem || 
                      window.Filesystem || 
                      window.Capacitor.Filesystem);
    hasPreferences = !!(window.Capacitor.Plugins?.Preferences || 
                       window.Preferences || 
                       window.Capacitor.Preferences);
  }
  
  const result = !!(window.Capacitor && hasFilesystem && hasPreferences);

  // Log the environment probe at most ONCE. This is a HOT path — called on every
  // preference read/write, many times per mode switch — and emitting 3 verbose
  // lines (the full Capacitor property + plugin list) each time was hundreds of
  // console.log → logcat JNI hops, contributing real mode-switch lag + log spam.
  if (!window._capEnvLogged) {
    window._capEnvLogged = true;
    debugLog(`Capacitor environment check: ${result} (Capacitor: ${!!window.Capacitor}, Plugins: ${!!window.Capacitor?.Plugins}, FS: ${hasFilesystem}, Prefs: ${hasPreferences})`);
    if (window.Capacitor) {
      debugLog(`Available Capacitor properties: ${Object.keys(window.Capacitor).join(', ')}`);
      if (window.Capacitor.Plugins) {
        debugLog(`Available Plugin names: ${Object.keys(window.Capacitor.Plugins).join(', ')}`);
      }
    }
  }
  
  return result;
}

// Make this function globally available
window.isCapacitorEnvironment = isCapacitorEnvironment;

// Enhanced save deck state with field mappings
async function saveDeckState() {
  debugLog(`Saving deck metadata: card ${currentCardIndex}, deck: ${document.getElementById('deckName').textContent}`);
  
  try {
    const currentTime = Date.now();
    const cardIndex = currentCardIndex.toString();
    const fileName = document.getElementById('deckName').textContent;
    
    if (fileName === 'No file chosen' || !fileName) {
      debugLog('Not saving deck state - no valid file name');
      return;
    }
    // Mid-switch: the live card index may still be the OUTGOING title's while the
    // deck name has flipped to the incoming one — don't cross-write per-deck state.
    if (window._positionSaveBlocked && window._positionSaveBlocked()) {
      debugLog('Not saving deck state - title switch in flight');
      return;
    }

    // DIRTY CHECK: skip the whole multi-key write burst when nothing
    // meaningful changed since the last successful save — the 30s interval
    // re-wrote identical values forever (incl. screen-off). lastAccessed is
    // deliberately excluded from the signature: it changes on every call by
    // construction, and persisting it only matters alongside a real change
    // (recency ordering still updates on load and card advances).
    const _sig = fileName + '|' + cardIndex + '|' + (currentFileUri || '') + '|' +
                 allNotes.length + '|' + (!!window.currentFieldMappings);
    if (window._lastDeckStateSig === _sig) {
      debugLog('Deck state unchanged - skipping save');
      return;
    }

    // Create deck info object with field mapping reference
    const deckInfo = {
      fileName: fileName,
      cardIndex: currentCardIndex,
      lastAccessed: currentTime,
      totalCards: allNotes.length,
      fileUri: currentFileUri || null,
      requiresManualSelection: !currentFileUri,
      hasCustomFieldMapping: !!window.currentFieldMappings
    };
    
    debugLog(`Saving with file URI: ${currentFileUri || 'none'}`);
    
    if (isCapacitorEnvironment()) {
      // Use Capacitor Preferences
      await window.Capacitor.Plugins.Preferences.set({
        key: PERSISTENCE_KEYS.CARD_INDEX,
        value: cardIndex
      });
      
      await window.Capacitor.Plugins.Preferences.set({
        key: PERSISTENCE_KEYS.FILE_NAME,
        value: fileName
      });
      
      await window.Capacitor.Plugins.Preferences.set({
        key: PERSISTENCE_KEYS.LAST_ACCESSED,
        value: currentTime.toString()
      });
      
      // Save file URI if we have one
      if (currentFileUri) {
        await window.Capacitor.Plugins.Preferences.set({
          key: PERSISTENCE_KEYS.FILE_URI,
          value: currentFileUri
        });
        debugLog(`Saved file URI: ${currentFileUri}`);
      }
      
      // Manage deck list
      await addDeckToList(deckInfo, true); // true = use Capacitor

      window._lastDeckStateSig = _sig;   // only after every write landed
      debugLog(`✅ Saved deck metadata (Capacitor): card ${currentCardIndex}`);
    } else {
      // Fallback to localStorage
      localStorage.setItem(PERSISTENCE_KEYS.CARD_INDEX, cardIndex);
      localStorage.setItem(PERSISTENCE_KEYS.FILE_NAME, fileName);
      localStorage.setItem(PERSISTENCE_KEYS.LAST_ACCESSED, currentTime.toString());
      
      if (currentFileUri) {
        localStorage.setItem(PERSISTENCE_KEYS.FILE_URI, currentFileUri);
      }
      
      // Manage deck list
      await addDeckToList(deckInfo, false); // false = use localStorage

      window._lastDeckStateSig = _sig;   // only after every write landed
      debugLog(`✅ Saved deck metadata (localStorage): card ${currentCardIndex}`);
    }
  } catch (error) {
    debugLog(`❌ Error saving deck metadata: ${error.message}`);
  }
}

// Remove the file storage function entirely since we never copy files
// This simplifies the codebase significantly

// Stream a content:// URI into the app cache and load it as a deck.
// Same path used by initial pick, recent-list tap, and startup auto-restore.
async function loadDeckFromUri(uri, fileName) {
  if (!window.Capacitor?.Plugins?.FileAccess) {
    throw new Error('FileAccess plugin not available');
  }

  debugLog(`📥 Materializing URI to cache: ${uri}`);
  showToast(window.i18n.fmt('ap.loading_file', { name: fileName }, 'Loading {name}…'), 2000);

  const { path, size, cached } = await window.Capacitor.Plugins.FileAccess.materializeToCache({ uri });
  debugLog(`Cache ready: ${path} (${size} bytes, cached=${cached})`);

  currentFileUri = uri;

  const deckNameEl = document.getElementById('deckName');
  deckNameEl.textContent = fileName;
  deckNameEl.className = 'file-name restored';
  deckNameEl.style.cursor = 'default';
  deckNameEl.onclick = null;

  // Pass the disk path straight through — loadDeckFromFile reads it by
  // byte-range. The old code fetch→blob→new File()'d the whole file into the JS
  // heap here, then loadDeckFromFile did file.arrayBuffer() — two full ~1 GB
  // copies before parsing even began. That double-copy was the OOM.
  await loadDeckFromFile({ path, size, name: fileName });
}

// Add or update deck in the deck list
async function addDeckToList(deckInfo, useCapacitor) {
  debugLog(`Adding deck to list: ${deckInfo.fileName} (useCapacitor: ${useCapacitor})`);
  
  try {
    let deckList = [];
    
    // Get existing deck list
    if (useCapacitor && window.Capacitor?.Plugins?.Preferences) {
      try {
        const result = await window.Capacitor.Plugins.Preferences.get({ key: 'ankiDeckList' });
        if (result.value) {
          deckList = JSON.parse(result.value);
        }
        debugLog(`Retrieved ${deckList.length} decks from Capacitor preferences`);
      } catch (capacitorError) {
        debugLog(`Failed to get deck list from Capacitor: ${capacitorError.message}`);
        // Fall back to localStorage
        useCapacitor = false;
      }
    }
    
    if (!useCapacitor) {
      const listJson = localStorage.getItem('ankiDeckList');
      if (listJson) {
        deckList = JSON.parse(listJson);
      }
      debugLog(`Retrieved ${deckList.length} decks from localStorage`);
    }
    
    // Remove existing entry for this deck (if any)
    const originalLength = deckList.length;
    deckList = deckList.filter(deck => deck.fileName !== deckInfo.fileName);
    debugLog(`Removed ${originalLength - deckList.length} duplicate entries`);
    
    // Add current deck to the beginning
    deckList.unshift(deckInfo);
    
    // Limit to 25 most recent decks
    deckList = deckList.slice(0, 25);
    
    // Save updated list
    const listJson = JSON.stringify(deckList);
    
    if (useCapacitor && window.Capacitor?.Plugins?.Preferences) {
      try {
        await window.Capacitor.Plugins.Preferences.set({
          key: 'ankiDeckList',
          value: listJson
        });
        debugLog(`✅ Saved deck list to Capacitor with ${deckList.length} decks`);
      } catch (capacitorError) {
        debugLog(`Failed to save to Capacitor: ${capacitorError.message}, falling back to localStorage`);
        localStorage.setItem('ankiDeckList', listJson);
        debugLog(`✅ Saved deck list to localStorage with ${deckList.length} decks`);
      }
    } else {
      localStorage.setItem('ankiDeckList', listJson);
      debugLog(`✅ Saved deck list to localStorage with ${deckList.length} decks`);
    }
    
  } catch (error) {
    debugLog(`❌ Error updating deck list: ${error.message}`);
  }
}

// Enhanced load deck state with detailed debugging
/**
 * Picks the most-recently-opened Title and restores it on launch.
 *   - Deck-based Title → mirrors deck info into legacy CARD_INDEX/FILE_URI/
 *     FILE_NAME prefs so loadDeckState() restores the right deck.
 *     Returns false so the caller still runs loadDeckState().
 *   - Deck-less Title with audiobook + SRT → loads via loadTitleAsSrtCards.
 *     Returns true (don't run legacy restore).
 *   - EPUB-only / audiobook-only Title → sets deckName label; returns false
 *     so the mode views render their empty-state until the user picks.
 */
async function autoRestoreFromTitles() {
  try {
    if (!window.titleStore) return false;
    const titles = await window.titleStore.list();
    window.bootMark?.('titles');
    if (!titles?.length) return false;
    // Skip any title quarantined after its deck hard-crashed on load — auto-
    // opening it would just re-trigger the crash. The user lifts the
    // quarantine by deliberately opening it from the Library.
    const sorted = titles.slice()
      .filter(t => !(window.isDeckQuarantined && window.isDeckQuarantined(t.id)))
      .sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0));
    let t = sorted[0];
    if (!t) return false;
    // Rebuild audio/SRT cache files from their stored URIs if they were
    // wiped from NSTemporaryDirectory (Xcode rebuild, iOS purge, etc.).
    // Without this the title looks "loaded" but the legacy prefs that get
    // synced below carry dead paths and audiobook playback fails silently.
    if (typeof window.rehydrateTitleCachePaths === 'function') {
      try { t = await window.rehydrateTitleCachePaths(t) || t; } catch (e) {}
    }
    window.bootMark?.('files');
    try { await window.migrateRenamedPlace?.(t); } catch (_) {}
    const a = t.attachments || {};
    debugLog(`autoRestoreFromTitles → "${t.name}" (id=${t.id})`);
    // Seed the never-regress FURTHEST audio mark from the service's durable
    // save (url-matched, forward-only, once per boot — latched inside) so the
    // true playhead of the last listen is recoverable no matter what any later
    // restore path overwrites. Fire-and-forget; never moves any position.
    try { window.abSeedFurthestFromNativeSave?.(t); } catch (_) {}
    window._bootHoldAudio = !!(a.audiobook && !a.deck && t.lastMode === 'audio');
    if (window._bootHoldAudio) window._bootAudioFirst = new Promise((r) => { window._bootAudioReady = () => setTimeout(r, 1200); });

    const setP = async (k, v) => {
      if (isCapacitorEnvironment() && window.Capacitor?.Plugins?.Preferences) {
        await window.Capacitor.Plugins.Preferences.set({ key: k, value: String(v) });
      } else {
        localStorage.setItem(k, String(v));
      }
    };

    // Deck-based: mirror to legacy keys so loadDeckState restores THIS deck.
    if (a.deck?.uri) {
      await setP(PERSISTENCE_KEYS.FILE_NAME, a.deck.name || t.name);
      await setP(PERSISTENCE_KEYS.FILE_URI,  a.deck.uri);
      const idx = Number.isFinite(t.lastCardIndex) ? t.lastCardIndex
                 : (a.deck.cardIndex || 0);
      await setP(PERSISTENCE_KEYS.CARD_INDEX, String(idx));
      await setP(PERSISTENCE_KEYS.LAST_ACCESSED, String(t.lastOpenedAt || Date.now()));
      window._activeTitleId = t.id;
      // Pre-warm EPUB chunk index in the background after the deck loads.
      // The deck restoration is async and fires from the legacy path; we
      // schedule a delayed prewarm so the heavy SRT parse + map build
      // overlap with idle time.
      if (a.epub && typeof window.prewarmReader === 'function') {
        setTimeout(() => window.prewarmReader(), 1500);
      }
      return false; // legacy path handles the actual load
    }

    // Deck-less with audiobook + SRT → build synthetic cards.
    if (a.audiobook && a.srt && typeof window.loadTitleAsSrtCards === 'function') {
      window._activeTitleId = t.id;
      const ok = await window.loadTitleAsSrtCards(t);
      // Pre-warm the reader in the background. EPUB parse + chunk index
      // takes 1–2 s on a large book; running it now means the first tap
      // on READ doesn't sit on a blank screen waiting for the parse.
      if (a.epub && typeof window.prewarmReader === 'function') {
        setTimeout(() => window.prewarmReader(), 0);
      }
      return !!ok;
    }

    // EPUB-only or audio-only: nothing to "load" at startup beyond labeling.
    // Crucially, RETURN TRUE so the caller does NOT fall through to
    // loadDeckState() — that would restore the legacy saved deck (some
    // OTHER title's cards) into CARD mode even though this title has no
    // deck. Also wipe any cards/audio so CARD mode starts genuinely empty.
    if (a.epub || a.audiobook) {
      const deckEl = document.getElementById('deckName');
      if (deckEl) {
        deckEl.textContent = t.name || 'Untitled';
        deckEl.className = 'file-name restored';
      }
      window._activeTitleId = t.id;
      if (typeof window.clearLoadedCardsAndAudio === 'function') {
        window.clearLoadedCardsAndAudio();
      }
      if (a.epub && typeof window.prewarmReader === 'function') {
        setTimeout(() => window.prewarmReader(), 0);
      }
      return true;
    }
    return false;
  } catch (e) {
    debugLog(`autoRestoreFromTitles failed: ${e?.message || e}`);
    return false;
  }
}

async function loadDeckState() {
  debugLog("Loading deck state...");
  
  try {
    let savedCardIndex, savedFileName, savedStoredPath, savedUri, savedLastAccessed;
    
    if (isCapacitorEnvironment()) {
      debugLog("Using Capacitor Preferences to load state");
      
      try {
        const cardResult = await Preferences.get({ key: PERSISTENCE_KEYS.CARD_INDEX });
        const nameResult = await Preferences.get({ key: PERSISTENCE_KEYS.FILE_NAME });
        const pathResult = await Preferences.get({ key: PERSISTENCE_KEYS.STORED_FILE_PATH });
        const uriResult = await Preferences.get({ key: PERSISTENCE_KEYS.FILE_URI });
        const timeResult = await Preferences.get({ key: PERSISTENCE_KEYS.LAST_ACCESSED });
        
        savedCardIndex = cardResult.value;
        savedFileName = nameResult.value;
        savedStoredPath = pathResult.value;
        savedUri = uriResult.value;
        savedLastAccessed = timeResult.value;
        
        debugLog(`Capacitor state loaded - Card: ${savedCardIndex}, File: ${savedFileName}, Path: ${savedStoredPath}, URI: ${savedUri}, Time: ${savedLastAccessed}`);
      } catch (capacitorError) {
        debugLog(`❌ Error loading from Capacitor: ${capacitorError.message}`);
      }
    } else {
      debugLog("Using localStorage to load state");
      
      // Fallback to localStorage
      savedCardIndex = localStorage.getItem(PERSISTENCE_KEYS.CARD_INDEX);
      savedFileName = localStorage.getItem(PERSISTENCE_KEYS.FILE_NAME);
      savedStoredPath = localStorage.getItem(PERSISTENCE_KEYS.STORED_FILE_PATH);
      savedUri = localStorage.getItem(PERSISTENCE_KEYS.FILE_URI);
      savedLastAccessed = localStorage.getItem(PERSISTENCE_KEYS.LAST_ACCESSED);
      
      debugLog(`localStorage state loaded - Card: ${savedCardIndex}, File: ${savedFileName}, Path: ${savedStoredPath}, URI: ${savedUri}, Time: ${savedLastAccessed}`);
    }
    
    if (savedCardIndex && savedFileName && savedFileName !== 'No file chosen') {
      debugLog(`✅ Found valid saved deck state: ${savedFileName}, card ${savedCardIndex}`);
      
      // Update UI to show last deck info
      const deckNameEl = document.getElementById('deckName');
      deckNameEl.textContent = window.i18n.fmt('ap.deck_auto_restoring', { name: savedFileName }, '{name} (Auto-restoring…)');
      deckNameEl.className = 'file-name restoring';
      deckNameEl.style.cursor = 'pointer';
      
      // Store the card index to restore after file is selected
      window.pendingCardIndex = parseInt(savedCardIndex);
      debugLog(`Set pending card index to: ${window.pendingCardIndex}`);
      
      // Try to auto-restore the file
      debugLog("Attempting auto-restore...");
      const restored = await tryAutoRestoreFile(savedStoredPath, savedFileName);
      
      if (!restored) {
        debugLog("Auto-restore failed, setting up manual restore");
        // Set up manual restore
        deckNameEl.textContent = window.i18n.fmt('ap.deck_tap_reopen', { name: savedFileName }, '{name} (Tap to reopen)');
        deckNameEl.className = 'file-name restoration-failed';
        deckNameEl.onclick = async () => {
          debugLog("User clicked to manually restore file");
          openFilePicker();
        };
        
        showToast(window.i18n.fmt('ap.last_deck_toast', { name: savedFileName, n: parseInt(savedCardIndex) + 1 }, 'Last deck: {name}. Tap filename to reopen and continue from card {n}.'), 5000);
      }
      
      return restored;
    } else {
      debugLog("No valid saved deck state found");
      return false;
    }
  } catch (error) {
    debugLog(`❌ Error loading deck state: ${error.message}`);
    return false;
  }
}

// Clear saved deck state
async function clearDeckState() {
  debugLog("Clearing deck state...");
  
  try {
    if (isCapacitorEnvironment()) {
      await Preferences.remove({ key: PERSISTENCE_KEYS.CARD_INDEX });
      await Preferences.remove({ key: PERSISTENCE_KEYS.FILE_NAME });
      await Preferences.remove({ key: PERSISTENCE_KEYS.STORED_FILE_PATH });
      await Preferences.remove({ key: PERSISTENCE_KEYS.FILE_URI });
      await Preferences.remove({ key: PERSISTENCE_KEYS.LAST_ACCESSED });
      // Note: We don't clear the deck list as that should persist
    } else {
      localStorage.removeItem(PERSISTENCE_KEYS.CARD_INDEX);
      localStorage.removeItem(PERSISTENCE_KEYS.FILE_NAME);
      localStorage.removeItem(PERSISTENCE_KEYS.STORED_FILE_PATH);
      localStorage.removeItem(PERSISTENCE_KEYS.FILE_URI);
      localStorage.removeItem(PERSISTENCE_KEYS.LAST_ACCESSED);
      // Note: We don't clear the deck list as that should persist
    }
    debugLog('✅ Cleared deck state');
  } catch (error) {
    debugLog(`❌ Error clearing deck state: ${error.message}`);
  }
}

// Enhanced auto-restore function with extensive debugging
async function tryAutoRestoreFile(maybeUri, savedFileName) {
  debugLog(`🔄 Auto-restore attempt: file="${savedFileName}", arg="${maybeUri}"`);
  // Vision-only diagnostic: every silent failure branch here reads as "the
  // deck just didn't load" on device. Lines accumulate and ride along on the
  // single boot-summary toast (individual toasts stomped each other).
  const kvTrace = (m) => {
    try { (window._kvTrace = window._kvTrace || []).push(m); } catch (_) {}
  };

  if (!savedFileName) {
    debugLog("❌ No saved file name provided");
    kvTrace('no saved file name');
    return false;
  }
  // FileAccess is what this function actually needs — the macOS shell has it
  // without the full Capacitor plugin set (isCapacitorEnvironment() is false
  // there by design). Plain web has neither and still bails.
  if (!window.Capacitor?.Plugins?.FileAccess) {
    debugLog("❌ FileAccess plugin not available - cannot auto-restore");
    kvTrace('FileAccess plugin unavailable');
    return false;
  }

  // Caller may pass the URI directly; otherwise pull it from Preferences.
  // Accept any scheme — Android documents arrive as `content://`, iOS
  // document-picker URIs as `file://`, and both flow through the
  // FileAccess plugin's bookmark store. The prior check filtered out
  // anything that wasn't `content://`, which silently nulled out every
  // iOS URI and dropped us into the "please select manually" fallback.
  let savedUri = (typeof maybeUri === 'string' && /^[a-z][a-z0-9+.\-]*:\/\//i.test(maybeUri))
    ? maybeUri : null;
  if (!savedUri) {
    try {
      const uriResult = await Preferences.get({ key: PERSISTENCE_KEYS.FILE_URI });
      savedUri = uriResult.value;
    } catch (e) {
      debugLog(`Could not read saved URI from Preferences: ${e.message}`);
    }
  }
  // visionOS: the Filesystem plugin is excluded from the xros build, so
  // isCapacitorEnvironment() is false there and every SAVE of FILE_URI goes
  // to localStorage — but this read only consulted Preferences. That store
  // mismatch was the "deck doesn't reload at launch" bug (boot trace:
  // "no saved URI"). Read both.
  if (!savedUri) {
    try { savedUri = localStorage.getItem(PERSISTENCE_KEYS.FILE_URI); } catch (_) {}
  }

  if (!savedUri) {
    debugLog("❌ No saved URI to restore from");
    kvTrace('no saved URI');
    return false;
  }

  // Confirm we still hold a persistable read grant on this URI.
  try {
    const { uris } = await window.Capacitor.Plugins.FileAccess.getPersistedUriPermissions();
    if (!uris.includes(savedUri)) {
      debugLog(`⚠️ No persisted permission for ${savedUri}; cleaning up`);
      kvTrace('permission lost for deck file');
      await Preferences.remove({ key: PERSISTENCE_KEYS.FILE_URI });
      try { localStorage.removeItem(PERSISTENCE_KEYS.FILE_URI); } catch (_) {}
      return false;
    }
  } catch (e) {
    debugLog(`getPersistedUriPermissions failed: ${e.message}`);
    kvTrace('permission check failed: ' + (e?.message || e));
    return false;
  }

  try {
    await loadDeckFromUri(savedUri, savedFileName);
    showToast(window.i18n.fmt('ap.auto_restored', { name: savedFileName }, 'Auto-restored: {name}'), 2000);
    return true;
  } catch (e) {
    debugLog(`❌ loadDeckFromUri failed: ${e.message}`);
    kvTrace('deck read failed: ' + (e?.message || e));
    // URI grant exists but read still failed — keep the URI; next attempt may succeed.
    return false;
  }
}

// Make this function globally available for library
window.tryAutoRestoreFile = tryAutoRestoreFile;

// Enhanced file input handler
async function setupFileInputWithUriCapture() {
  debugLog("Setting up file input with URI capture");
  
  const fileInput = document.getElementById('apkgFile');
  
  // Enhanced change handler
  fileInput.addEventListener('change', async (event) => {
    const file = event.target.files[0];
    if (!file) {
      debugLog("No file selected");
      return;
    }

    debugLog(`File selected via HTML input fallback: ${file.name} (${file.size} bytes)`);

    // Clear any previous restoration UI state
    const deckNameEl = document.getElementById('deckName');
    deckNameEl.className = 'file-name';
    deckNameEl.style.cursor = 'default';
    deckNameEl.onclick = null;

    await loadDeckFromFile(file);
  });
}

// Store file in app's private directory with better memory management
async function storeFileForPersistence(file) {
  if (!isCapacitorEnvironment()) {
    debugLog("Cannot store file - not in Capacitor environment");
    return null;
  }
  
  // Skip storage for very large files to prevent crashes
  const maxFileSize = 100 * 1024 * 1024; // 100MB limit
  if (file.size > maxFileSize) {
    debugLog(`File too large for storage (${Math.round(file.size / 1024 / 1024)}MB > ${Math.round(maxFileSize / 1024 / 1024)}MB)`);
    return null;
  }
  
  try {
    debugLog(`📁 Starting file storage for persistence: ${file.name} (${Math.round(file.size / 1024 / 1024)}MB)`);
    
    // Process file in chunks to avoid memory issues
    const chunkSize = 1024 * 1024; // 1MB chunks
    const chunks = [];
    
    for (let start = 0; start < file.size; start += chunkSize) {
      const end = Math.min(start + chunkSize, file.size);
      const chunk = file.slice(start, end);
      const arrayBuffer = await chunk.arrayBuffer();
      chunks.push(new Uint8Array(arrayBuffer));
      
      // Small delay to prevent blocking the UI
      if (chunks.length % 10 === 0) {
        await new Promise(resolve => setTimeout(resolve, 10));
        debugLog(`Processed ${Math.round((end / file.size) * 100)}% of file...`);
      }
    }
    
    // Combine chunks
    const totalSize = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const combined = new Uint8Array(totalSize);
    let offset = 0;
    
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }
    
    // Convert to base64
    debugLog("Converting to base64...");
    const base64Data = btoa(String.fromCharCode(...combined));
    
    // Generate a safe filename with timestamp to avoid conflicts
    const timestamp = Date.now();
    const safeFileName = file.name.replace(/[^a-zA-Z0-9.-]/g, '_');
    const filePath = `anki_decks/${timestamp}_${safeFileName}`;
    
    // Try different directories to find one that works
    const directories = [
      { name: 'Documents', dir: window.Capacitor.Plugins.Filesystem.Directory.Documents },
      { name: 'Data', dir: window.Capacitor.Plugins.Filesystem.Directory.Data },
      { name: 'Cache', dir: window.Capacitor.Plugins.Filesystem.Directory.Cache }
    ];
    
    let successPath = null;
    
    for (const { name, dir } of directories) {
      try {
        debugLog(`Trying to store in ${name} directory...`);
        
        // Write file to directory
        await window.Capacitor.Plugins.Filesystem.writeFile({
          path: filePath,
          data: base64Data,
          directory: dir,
          recursive: true
        });
        
        // Test that we can read it back
        await window.Capacitor.Plugins.Filesystem.stat({
          path: filePath,
          directory: dir
        });
        
        successPath = filePath;
        debugLog(`✅ Successfully stored file in ${name}: ${filePath}`);
        
        // Save the successful directory for later use
        await window.Capacitor.Plugins.Preferences.set({
          key: `${PERSISTENCE_KEYS.STORED_FILE_PATH}_DIR`,
          value: name
        });
        
        break;
        
      } catch (dirError) {
        debugLog(`❌ Failed to store in ${name}: ${dirError.message}`);
      }
    }
    
    if (successPath) {
      // Save the path to preferences
      await window.Capacitor.Plugins.Preferences.set({
        key: PERSISTENCE_KEYS.STORED_FILE_PATH,
        value: successPath
      });
      
      currentStoredPath = successPath;
      return successPath;
    } else {
      debugLog("❌ Failed to store file in any directory");
      return null;
    }
    
  } catch (error) {
    debugLog(`❌ Error storing file for persistence: ${error.message}`);
    return null;
  }
}

// Read file from app's private directory
async function readStoredFile(filePath, fileName) {
  if (!isCapacitorEnvironment() || !filePath) {
    debugLog("Cannot read stored file - invalid environment or path");
    return null;
  }
  
  try {
    debugLog(`📖 Reading stored file: ${filePath}`);
    
    // Get the directory that was used for storing
    let storedDir = window.Capacitor.Plugins.Filesystem.Directory.Documents; // default
    
    try {
      const dirResult = await window.Capacitor.Plugins.Preferences.get({ 
        key: `${PERSISTENCE_KEYS.STORED_FILE_PATH}_DIR` 
      });
      if (dirResult.value) {
        storedDir = window.Capacitor.Plugins.Filesystem.Directory[dirResult.value];
        debugLog(`Using stored directory: ${dirResult.value}`);
      }
    } catch (dirError) {
      debugLog(`Could not get stored directory, using Documents: ${dirError.message}`);
    }
    
    // Try the stored directory first
    try {
      const fileData = await window.Capacitor.Plugins.Filesystem.readFile({
        path: filePath,
        directory: storedDir
      });
      
      if (fileData && fileData.data) {
        debugLog("✅ Successfully read stored file data");
        // Convert base64 back to File object
        const arrayBuffer = Uint8Array.from(atob(fileData.data), c => c.charCodeAt(0)).buffer;
        return new File([arrayBuffer], fileName, { type: 'application/zip' });
      }
    } catch (primaryError) {
      debugLog(`Failed to read from primary directory: ${primaryError.message}`);
      
      // Try other directories as fallback
      const directories = [
        { name: 'Documents', dir: window.Capacitor.Plugins.Filesystem.Directory.Documents },
        { name: 'Data', dir: window.Capacitor.Plugins.Filesystem.Directory.Data },
        { name: 'Cache', dir: window.Capacitor.Plugins.Filesystem.Directory.Cache }
      ];
      
      for (const { name, dir } of directories) {
        if (dir === storedDir) continue; // Skip the one we already tried
        
        try {
          debugLog(`Trying to read from ${name} directory...`);
          const fileData = await window.Capacitor.Plugins.Filesystem.readFile({
            path: filePath,
            directory: dir
          });
          
          if (fileData && fileData.data) {
            debugLog(`✅ Successfully read from ${name} directory`);
            const arrayBuffer = Uint8Array.from(atob(fileData.data), c => c.charCodeAt(0)).buffer;
            return new File([arrayBuffer], fileName, { type: 'application/zip' });
          }
        } catch (dirError) {
          debugLog(`❌ Failed to read from ${name}: ${dirError.message}`);
        }
      }
    }
    
    debugLog("❌ Could not read file from any directory");
    
  } catch (error) {
    debugLog(`❌ Error reading stored file: ${error.message}`);
  }
  
  return null;
}

// Simple file picker with validation test.
// On Capacitor + FileAccess: uses the native picker, which grants persistable URI permission.
// Falls back to the HTML file input on web or if the plugin call fails.
async function openFilePicker() {
  debugLog("🔄 Opening file picker...");
  debugLog(`Current validation state: pendingCardIndex=${window.pendingCardIndex}, expectedDeckName="${window.expectedDeckName}"`);

  // Gate on FileAccess presence, not isCapacitorEnvironment() — the macOS
  // shell provides FileAccess without Preferences, and its native picker is
  // the only reliable path there (a programmatic input.click() outside a
  // user gesture is ignored by WKWebView).
  if (window.Capacitor?.Plugins?.FileAccess?.pickFileWithUri) {
    try {
      const { uri, name } = await window.Capacitor.Plugins.FileAccess.pickFileWithUri();
      debugLog(`Picker returned uri=${uri} name=${name}`);
      if (!uri) { debugLog('Picker cancelled (no uri)'); return; }
      await loadDeckFromUri(uri, name);
      return;
    } catch (e) {
      const msg = String(e?.message || e);
      if (msg.toLowerCase().includes('cancel')) {
        debugLog('User cancelled the picker');
        return;
      }
      debugLog(`⚠️ Native picker failed (${msg}); falling back to HTML input`);
      // fall through
    }
  }

  document.getElementById('apkgFile').click();
}

// Show toast notification
function showToast(message, duration = 3000) {
  debugLog(`Toast: ${message}`);
  
  // Remove existing toast if any
  const existingToast = document.getElementById('toast');
  if (existingToast) {
    existingToast.remove();
  }
  
  const toast = document.createElement('div');
  toast.id = 'toast';
  toast.textContent = message;
  // Dictionary-popup aesthetic: dark, slightly-shaded, blurred panel with a
  // subtle neutral border (no green/cyan accent), centered above all chrome.
  //   - z-index 9500 puts toasts above the header (3500), the shell menus
  //     (3600), the dict popup, etc. (cue-alignment overlay is 99999).
  //   - Animates in/out by transitioning opacity + a small lift/scale, so it
  //     fades smoothly instead of snapping in and vanishing.
  toast.style.cssText = `
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, calc(-50% + 8px)) scale(0.96);
    background: rgba(24, 24, 27, 0.94);
    -webkit-backdrop-filter: blur(14px);
    backdrop-filter: blur(14px);
    color: #f1f1f3;
    padding: 13px 20px;
    border-radius: 14px;
    font-size: 14px;
    line-height: 1.45;
    font-weight: 500;
    z-index: 9500;
    border: 1px solid rgba(255, 255, 255, 0.12);
    box-shadow: 0 10px 34px rgba(0, 0, 0, 0.55);
    max-width: 80%;
    text-align: center;
    pointer-events: none;
    opacity: 0;
    transition: opacity 180ms ease-out, transform 180ms ease-out;
  `;

  document.body.appendChild(toast);

  // Enter on the next frame so the transition animates from the initial state.
  requestAnimationFrame(() => {
    toast.style.opacity = '1';
    toast.style.transform = 'translate(-50%, -50%) scale(1)';
  });

  const EXIT_MS = 200;
  toast._hideTimer = setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translate(-50%, calc(-50% + 8px)) scale(0.96)';
    setTimeout(() => { if (toast.parentNode) toast.remove(); }, EXIT_MS);
  }, Math.max(0, duration));
}

// Update card index and save state
// Map a card index → the CUE index we persist for it (the card's first member
// cue). For 1-cue cards this is the index itself. Keeps the saved position in
// cue space so combined cards restore correctly across toggle/limit changes.
window._srtCardToCueAnchor = function (cardIdx) {
  try {
    const n = Array.isArray(allNotes) ? allNotes[cardIdx] : null;
    if (n && Array.isArray(n.cueIndices) && n.cueIndices.length) return n.cueIndices[0];
  } catch (_) {}
  return cardIdx;
};

// TIME (ms) of a cue anchor — persisted alongside the cue index so auto-
// transcribed titles can restore by time (their cue lists densify between
// sessions, which turns a saved index into a backward place-jump). Returns
// null for deck-card titles (window._srtCues may still hold a previous
// title's cues there — resolving against it would cross titles).
window._srtAnchorMsFor = function (cueIdx) {
  try {
    if (!(Array.isArray(window.allNotes) && window.allNotes.length && window.allNotes[0]?.isSrtCard)) return null;
    const c = Array.isArray(window._srtCues) ? window._srtCues[cueIdx] : null;
    return (c && Number.isFinite(c.startMs)) ? Math.round(c.startMs) : null;
  } catch (_) { return null; }
};

function updateCardIndex(newIndex) {
  if (newIndex >= 0 && newIndex < allNotes.length && newIndex !== currentCardIndex) {
    debugLog(`Updating card index from ${currentCardIndex} to ${newIndex}`);
    const _prevIdx = currentCardIndex;   // for the per-PAGE stats gate below
    // A genuine card navigation (swipe / keyboard / number-jump / auto-advance)
    // lifts the open/restart auto-play suppression, so this card and the ones
    // after it play normally. The INITIAL card on open/restart sets
    // currentCardIndex DIRECTLY + displayCard() (NOT through this function), so
    // it stays silent — which is the "stop the card auto-playing on open" fix.
    window.startupAutoPlayBlocked = false;
    currentCardIndex = newIndex;
    window.currentCardIndex = currentCardIndex;
    // Tell the reader so its cached cursor stays in sync. Otherwise a
    // later tab switch into READ could land on the prior reader position
    // (e.g., 96% from a previous progress-bar tap) instead of the chunk
    // matching the new card.
    if (typeof window.notifyCardIndexChanged === 'function') {
      try { window.notifyCardIndexChanged(newIndex); } catch (e) {}
    }
    // Refresh the top-left progress strip so card-mode swipes track
    // playhead position. SRT-cards titles map currentCardIndex 1:1
    // to cue index, so this just hands the index straight to the
    // paged reader's progress updater. Deck-card titles don't have a
    // clean card→cue mapping; we skip them (audio-driven cue updates
    // still drive the strip when audio is playing).
    if (Array.isArray(allNotes) && allNotes[0]?.isSrtCard &&
        typeof window.pagedUpdateProgressForCue === 'function') {
      try { window.pagedUpdateProgressForCue(window._srtCardToCueAnchor(newIndex)); } catch (_) {}
    }

    // Durable writes (deck state + per-title lastCardIndex) are the only costly
    // part here. With 1 cue == 1 card, auto-advance calls this EVERY cue (~every
    // few seconds) during continuous playback, so persisting on every silent
    // advance would write the prefs blob N× more than the old per-page model.
    // Throttle the durable writes during SILENT auto-advance to ~1.2s; a MANUAL
    // nav (no _skipNextCardAudioRestart) always persists immediately. Place stays
    // safe: the audio playhead is saved independently (native 5s + on pause), and
    // on resume the card re-syncs to it — so a ≤1.2s-stale lastCardIndex self-
    // corrects and never causes a backward jump. Saved in CUE space (== card
    // index now) so a combine-pref / layout change still restores correctly.
    const _isAutoAdvance = !!window._skipNextCardAudioRestart;
    const _nowP = Date.now();
    if (!_isAutoAdvance || !window._lastCardPersistAt || (_nowP - window._lastCardPersistAt) >= 1200) {
      window._lastCardPersistAt = _nowP;
      saveDeckState();
      if (window._activeTitleId && window.titleStore?.setCardIndex &&
          !(window._positionSaveBlocked && window._positionSaveBlocked())) {
        const _anchor = window._srtCardToCueAnchor(newIndex);
        window.titleStore.setCardIndex(window._activeTitleId, _anchor, window._srtAnchorMsFor(_anchor)).catch(() => {});
      }
    }
    // Stats: a card advance counts toward the card-mode counter (even if
    // it came from a swipe in card mode or a cross-mode sync). Also count
    // characters from the NEW card's expression so chars/hr reflects real
    // reading throughput, not just card flips.
    // "Cards read" should count on-screen PAGES, not cues — with 1 cue == 1 card
    // the auto-advance fires per cue, so gate the count on a real page change so
    // the metric keeps its historical (per-visible-card) meaning. Chars are still
    // summed per cue below (total throughput stays exact). [review #6]
    const _pageChanged = !(Array.isArray(allNotes) && allNotes[0]?.isSrtCard && window._srtCueToPage &&
      _prevIdx < window._srtCueToPage.length && newIndex < window._srtCueToPage.length &&
      window._srtCueToPage[_prevIdx] === window._srtCueToPage[newIndex]);
    if (_pageChanged && window.stats?.incrementCardCount) window.stats.incrementCardCount();
    if (window.stats?.incrementCardChars) {
      const newCard = allNotes[newIndex];
      const txt = newCard?.expression || '';
      // expression is HTML — count JP-only chars (strips markup + furigana) so
      // the card counter is the same unit as the read / audio counters.
      if (txt) window.stats.incrementCardChars(
        window.jpCharCountHtml ? window.jpCharCountHtml(txt) : txt.length);
    }

    displayCard();
    updateProgressBar();
  }
}

function startStopwatch() {
  if (stopwatchInterval) return;

  stopwatchInterval = setInterval(() => {
    const now = Date.now();
    if (now - lastInteractionTime >= stopwatchTimeout * 1000) {
      clearInterval(stopwatchInterval);
      stopwatchInterval = null;
      return;
    }

    stopwatchSeconds++;
    document.getElementById("stopwatch").textContent = `${stopwatchSeconds}s`;
  }, 1000);
}

function trackNoteView(index) {
  const id = allNotes[index]?.id || index;
  if (!viewedNotes.has(id)) {
    viewedNotes.add(id);
    updateNoteCounter();
  }
}

function updateNoteCounter() {
  document.getElementById("noteCounter").textContent = ' ' + window.i18n.fmt('ap.notes_count', { n: viewedNotes.size }, '{n} notes');
}

function resetNoteCounter() {
  viewedNotes.clear();
  updateNoteCounter();
}

function resetStopwatch() {
  stopwatchSeconds = 0;
  document.getElementById("stopwatch").textContent = `0s`;
  lastInteractionTime = Date.now();
}

// Read a file at an absolute cache path and return its bytes as a data URI.
// Capacitor's Filesystem.readFile is finicky about absolute paths and has
// returned empty for our slice files; fetching via the WebView's local
// server (convertFileSrc → http://localhost) is reliable for any path.
window.cacheFileToDataUri = async function (absPath, mime) {
  if (!absPath) return '';
  // Path 1 (proven for most callers / Android): fetch(convertFileSrc) → blob → dataURL.
  try {
    const url = window.Capacitor?.convertFileSrc
      ? window.Capacitor.convertFileSrc(absPath)
      : 'file://' + absPath;
    const res = await fetch(url);
    if (res.ok) {
      const blob = await res.blob();
      if (blob && blob.size > 0) {
        const uri = await new Promise((resolve) => {
          const fr = new FileReader();
          fr.onload = () => {
            let s = fr.result;
            if (mime && typeof s === 'string') s = s.replace(/^data:[^;]+;/, 'data:' + mime + ';');   // force MIME so Anki recognizes the format
            resolve(typeof s === 'string' ? s : '');
          };
          fr.onerror = () => resolve('');
          fr.readAsDataURL(blob);
        });
        if (uri) return uri;
      }
      console.warn('[cacheFileToDataUri] fetch ' + url + ' returned empty (blob ' + ((blob && blob.size) || 0) + 'B) — trying Filesystem');
    } else {
      console.warn('[cacheFileToDataUri] fetch ' + url + ' → ' + res.status + ' — trying Filesystem');
    }
  } catch (e) {
    console.warn('[cacheFileToDataUri] fetch path: ' + (e?.message || e) + ' — trying Filesystem');
  }
  // Path 2 (fallback): Capacitor Filesystem.readFile → base64 directly. Robust on
  // iOS for NSTemporaryDirectory slices, where the WKWebView fetch path returns an
  // empty blob (the cause of "scene/card audio sent but the file is empty").
  try {
    const fs = window.Capacitor?.Plugins?.Filesystem;
    if (fs && typeof fs.readFile === 'function') {
      const p = String(absPath).startsWith('file://') ? absPath : ('file://' + absPath);
      const r = await fs.readFile({ path: p });
      const b64 = (r && typeof r.data === 'string') ? r.data : '';
      if (b64) return 'data:' + (mime || 'application/octet-stream') + ';base64,' + b64;
      console.warn('[cacheFileToDataUri] Filesystem.readFile returned no data for ' + p);
    }
  } catch (e) {
    console.warn('[cacheFileToDataUri] Filesystem fallback: ' + (e?.message || e));
  }
  // Path 3 (native visionOS): the Filesystem plugin is excluded there
  // (iOS-only binary dependency) and the fetch path fails for tmp slices —
  // read through our own AudioSlicer.readBase64 instead.
  try {
    const sl = window.Capacitor?.Plugins?.AudioSlicer;
    if (sl && typeof sl.readBase64 === 'function') {
      const r = await sl.readBase64({ path: absPath });
      if (r && r.b64) return 'data:' + (mime || 'application/octet-stream') + ';base64,' + r.b64;
      console.warn('[cacheFileToDataUri] AudioSlicer.readBase64 returned no data');
    }
  } catch (e) {
    console.warn('[cacheFileToDataUri] AudioSlicer fallback: ' + (e?.message || e));
  }
  return '';
};

function fmtMmSs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '–:––';
  const s = Math.floor(ms / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function _currentShellMode() {
  if (document.body.classList.contains('mode-audio')) return 'audio';
  if (document.body.classList.contains('mode-read'))  return 'read';
  return 'card';
}

// Mode-aware bottom bar refresh. Card: N/M; Read: chars + %; Audio: time.
function updateProgressBar() {
  const bar = document.getElementById("progressFill");
  const label = document.getElementById("progressLabel");
  if (!bar || !label) return;

  const mode = _currentShellMode();
  if (mode === 'read' && typeof window.getReadProgress === 'function') {
    const p = window.getReadProgress();
    bar.style.width = (p.pct || 0).toFixed(2) + '%';
    label.textContent = p.total
      ? window.i18n.fmt('ap.read_progress', { cur: p.current.toLocaleString(), total: p.total.toLocaleString(), pct: p.pct.toFixed(1) }, '{cur} / {total} chars · {pct}%')
      : window.i18n.t('ap.open_epub_prompt', 'Open an EPUB');
    return;
  }
  if (mode === 'audio' && typeof window.getAudioProgress === 'function') {
    const a = window.getAudioProgress();
    bar.style.width = (a.pct || 0).toFixed(2) + '%';
    label.textContent = a.dur
      ? `${fmtHms(a.ms)} / ${fmtHms(a.dur)}`
      : '— / —';
    return;
  }
  // Card mode (default).
  // While subtitles are still being generated (no real SRT yet) the cue list
  // grows, so "10 / 71" is meaningless — show the audio position instead.
  if (window._srtAutoLive && typeof window.getAudioProgress === 'function') {
    const a = window.getAudioProgress();
    bar.style.width = (a.pct || 0).toFixed(2) + '%';
    label.textContent = a.dur ? `${fmtHms(a.ms)} / ${fmtHms(a.dur)}` : '';
    return;
  }
  const total = allNotes.length;
  const current = currentCardIndex + 1;
  const percent = total ? (current / total) * 100 : 0;
  bar.style.width = percent + "%";
  if (!isLoadingComplete && total < totalNotesExpected) {
    label.textContent = window.i18n.fmt('ap.card_progress_loading', { cur: current, total: total }, '{cur} / {total} (Loading…)');
  } else {
    label.textContent = total ? `${current} / ${total}` : window.i18n.t('ap.select_deck_prompt', 'Select a deck');
  }
}

function showLoadingProgress() {
  const progressEl = document.getElementById("progressLabel");
  if (progressEl && !isLoadingComplete) {
    const percent = totalNotesExpected > 0 ? Math.round((notesProcessed / totalNotesExpected) * 100) : 0;
    progressEl.textContent = window.i18n.fmt('ap.loading_progress', { pct: percent, done: notesProcessed, total: totalNotesExpected }, 'Loading: {pct}% ({done}/{total})');
  }
}

// Copy the current card's expression/text to the clipboard. Wired to the
// Card-mode "Auto-Advance" toggle (bottom-right, near COPY). ON (default): a
// swipe-down play carries the playhead seamlessly into the next card. OFF: it
// stops at the end of the current card.
window._autoAdvanceCards = true;
function _refreshAutoAdvanceBtn() {
  const b = document.getElementById('autoAdvanceBtn');
  if (!b) return;
  const on = window._autoAdvanceCards !== false;
  b.textContent = on ? window.i18n.t('ap.auto_on', 'Auto: ON') : window.i18n.t('ap.auto_off', 'Auto: OFF');
  b.classList.toggle('off', !on);
}
// The card-mode bottom bar is built once per card render with i18n.t(...), so a LIVE
// language switch leaves its labels stale until the next card change. Re-translate the
// visible pills in place when the language flips.
try {
  window.addEventListener('kai:lang', () => {
    try {
      const s = document.getElementById('cardCopySrtBtn'); if (s) s.textContent = window.i18n.t('ap.copy_srt', 'Copy SRT');
      const c = document.getElementById('cardCopyCardBtn'); if (c) c.textContent = window.i18n.t('ap.copy_card', 'Copy Card');
      _refreshAutoAdvanceBtn();
    } catch (_) {}
  });
} catch (_) {}
window.toggleAutoAdvance = function () {
  window._autoAdvanceCards = !(window._autoAdvanceCards !== false);
  const v = window._autoAdvanceCards ? '1' : '0';
  try { window.Capacitor?.Plugins?.Preferences?.set?.({ key: 'KADOKI_CARD_AUTOADVANCE', value: v }); } catch (_) {}
  try { localStorage.setItem('KADOKI_CARD_AUTOADVANCE', v); } catch (_) {}
  _refreshAutoAdvanceBtn();
};
(async () => {
  try {
    const P = window.Capacitor?.Plugins?.Preferences;
    const v = P ? (await P.get({ key: 'KADOKI_CARD_AUTOADVANCE' })).value : localStorage.getItem('KADOKI_CARD_AUTOADVANCE');
    window._autoAdvanceCards = (v === null || v === undefined) ? true : (v !== '0' && v !== 'false');
  } catch (_) { window._autoAdvanceCards = true; }
  _refreshAutoAdvanceBtn();
})();

// card-mode copy buttons. Brief visual confirmation on the button that fired.
function _copyTextWithFlash(text, btnId) {
  text = (text || '').trim();
  if (!text) return;
  const btn = btnId ? document.getElementById(btnId) : null;
  const restore = btn ? btn.textContent : null;
  const flash = (msg) => { if (btn) { btn.textContent = msg; setTimeout(() => { if (btn) btn.textContent = restore; }, 900); } };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(() => flash(window.i18n.t('ap.copied_flash', 'COPIED'))).catch(() => flash(window.i18n.t('ap.failed_flash', 'FAILED')));
  } else {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      flash(window.i18n.t('ap.copied_flash', 'COPIED'));
    } catch (e) { flash(window.i18n.t('ap.failed_flash', 'FAILED')); }
  }
}
// Copy the WHOLE visible card. For SRT-card titles that's the on-screen PAGE
// (all visible cues); "Copy SRT" copies just the single active cue. btnId
// defaults to the fixed deck-card COPY pill so the existing onclick still flashes.
window.copyCurrentCardText = function (btnId) {
  const card = allNotes?.[currentCardIndex];
  if (!card) return;
  let text = card.expression || '';
  try {
    if (card.isSrtCard && window._srtPages && window._srtCueToPage && window._srtPageText) {
      const pg = window._srtPages[window._srtCueToPage[currentCardIndex]];
      if (pg) text = window._srtPageText(pg) || text;
    }
  } catch (_) {}
  _copyTextWithFlash(text, btnId || 'cardCopyBtn');
};
// Copy just the CURRENT (narrated/active) single subtitle. On a combined card
// that's the active cue; on a single-cue card it's the whole (one-cue) card.
window.copyCurrentSrtText = function (btnId) {
  const card = allNotes?.[currentCardIndex];
  if (!card) return;
  let text = card.expression || '';
  if (window.comboCard && window.comboCard.isCombined(card)) {
    const ctx = window.comboCard.activeContext(card);
    text = (ctx && ctx.sentence) ? ctx.sentence
         : ((card.cueTexts && card.cueTexts[0]) || card.expression || '');
  }
  _copyTextWithFlash(text, btnId || 'cardCopySrtBtn');
};

// "Play card" pill: play this card from its START (vs the top-right transport /
// swipe-down, which toggle play/pause at the CURRENT playhead). Honors the
// Auto-Advance toggle so it flows into the next card just like normal playback.
window.playCardFromStart = async function () {
  const card = allNotes?.[currentCardIndex];
  if (!card || !card.audiobookPath || card.audiobookStartMs == null) return;
  const bg = window.Capacitor?.Plugins?.BackgroundAudio;
  if (!bg) return;
  const url = card.audiobookPath.startsWith('file://') ? card.audiobookPath : 'file://' + card.audiobookPath;
  try { window.waveform?.setPlaying?.(true); } catch (_) {}   // freeze-free instant cursor
  window.audioAutoAdvance = window._autoAdvanceCards !== false;
  _srtCardEndMs = (window.isContinuousMode && window.isContinuousMode())
    ? 0 : (window.audioAutoAdvance ? 0 : (card.audiobookEndMs || 0));
  _ensureBgListenersForSrtCards();
  // First audio touch since boot: preserve a url-matched saved playhead >60s
  // ahead (seed FURTHEST + History) BEFORE this play overwrites the durable
  // save — the tap is an explicit cue choice, so the play target is untouched.
  try { await window.abBeforeFirstCardPlay?.(card.audiobookPath, Math.round(card.audiobookStartMs)); } catch (_) {}
  try {
    await bg.play({ url, startMs: Math.max(0, Math.round(card.audiobookStartMs)), rate: window.audioPlaybackRate || 1 });
  } catch (e) { debugLog('playCardFromStart: ' + (e?.message || e)); }
};

// Play from an explicit ms within the current audiobook (card-mode dict-popup
// "Set playhead" → start of the SRT cue holding the looked-up word). Arms the
// same continuous-advance flags as playCardFromStart so it flows on from there.
window.playSrtCueFromMs = async function (startMs, audioPath, cueEndMs) {
  const card = allNotes?.[currentCardIndex];
  const path = audioPath || card?.audiobookPath;
  if (!path || !Number.isFinite(startMs)) return false;
  const bg = window.Capacitor?.Plugins?.BackgroundAudio;
  if (!bg) return false;
  const url = path.startsWith('file://') ? path : 'file://' + path;
  try { window.waveform?.setPlaying?.(true); } catch (_) {}
  window.audioAutoAdvance = window._autoAdvanceCards !== false;
  // When NOT continuous/auto-advancing, stop at the looked-up CUE's end (not the
  // whole combined card's end) so "Set playhead" auditions just that subtitle.
  _srtCardEndMs = (window.isContinuousMode && window.isContinuousMode())
    ? 0 : (window.audioAutoAdvance ? 0 : (Number.isFinite(cueEndMs) ? cueEndMs : (card?.audiobookEndMs || 0)));
  _ensureBgListenersForSrtCards();
  // Same first-touch preservation as playCardFromStart (explicit cue choice —
  // never overridden; the prior spot just becomes recoverable first).
  try { await window.abBeforeFirstCardPlay?.(path, Math.round(startMs)); } catch (_) {}
  try {
    await bg.play({ url, startMs: Math.max(0, Math.round(startMs) - (window.AUDIO_START_OFFSET_MS || 0)), rate: window.audioPlaybackRate || 1 });
    return true;
  } catch (e) { debugLog('playSrtCueFromMs: ' + (e?.message || e)); return false; }
};

// Bottom-bar tap handler. In audio mode this opens a slider modal so
// the user picks a target with a draggable handle (then taps Go) — much
// safer than jumping to wherever the finger first lands. Card/read keep
// the value prompt (precise input).
window.onProgressBarTap = function (e) {
  const mode = _currentShellMode();
  if (mode === 'read') {
    // READ mode: percent/character jump (works for EPUB-only titles too,
    // which have no cards). Falls back to the card jump only if the paged
    // reader's modal isn't available.
    if (typeof window.pagedOpenJumpModal === 'function') { window.pagedOpenJumpModal(); return; }
  }
  // Card AND audio mode: promptCardJump is mode-aware — its audio branch
  // takes mm:ss / seconds / % and seeks via jumpAudioToMs. (The 2026-05-30
  // audio block ("change playhead in Card/Read only") is lifted: the typed
  // prompt is a deliberate action, not an accidental bar tap, and the
  // furthest-listened bookmark + smart rewind now cover spot recovery.)
  promptCardJump();
};

function openAudioSeekDialog() {
  if (typeof window.getAudioProgress !== 'function') return;
  const a = window.getAudioProgress();
  if (!a.dur) return;
  // Build a one-shot modal with a slider + Go/Cancel.
  const existing = document.getElementById('audioSeekModal');
  if (existing) existing.remove();
  const overlay = document.createElement('div');
  overlay.id = 'audioSeekModal';
  overlay.style.cssText = `
    position:fixed; inset:0; background:rgba(0,0,0,0.82);
    display:flex; align-items:center; justify-content:center;
    z-index:3200; touch-action:none; padding:20px; box-sizing:border-box;
  `;
  const panel = document.createElement('div');
  panel.style.cssText = `
    background:var(--bg,#0c0c0c); border:1px solid var(--border,#2a2a2a);
    border-radius:14px; width:100%; max-width:520px;
    padding:22px;
    box-shadow:0 16px 40px rgba(0,0,0,0.6);
  `;
  panel.innerHTML = `
    <div class="label-cap" style="text-align:center;margin-bottom:10px;color:var(--text,#e8e8e8);">${window.i18n.t('ap.seek_title', 'Seek')}</div>
    <div style="display:flex;justify-content:space-between;font-family:var(--font-mono);font-size:.95rem;color:var(--accent-audio);margin-bottom:8px;">
      <span data-role="cur">${fmtHms(a.ms)}</span>
      <span style="color:#666;">${fmtHms(a.dur)}</span>
    </div>
    <input data-role="slider" type="range" min="0" max="${Math.round(a.dur)}" step="500" value="${Math.round(a.ms)}"
           style="width:100%;accent-color:var(--accent-audio);height:36px;">
    <div style="display:flex;gap:10px;margin-top:12px;justify-content:flex-end;">
      <button data-role="cancel" class="btn">${window.i18n.t('common.cancel', 'Cancel')}</button>
      <button data-role="go" class="btn btn-primary">${window.i18n.t('ap.seek_go', 'Go')}</button>
    </div>
  `;
  overlay.appendChild(panel);
  document.body.appendChild(overlay);
  const slider = panel.querySelector('[data-role="slider"]');
  const cur = panel.querySelector('[data-role="cur"]');
  slider.addEventListener('input', () => { cur.textContent = fmtHms(parseInt(slider.value)); });
  const close = () => overlay.remove();
  panel.querySelector('[data-role="cancel"]').addEventListener('click', close);
  panel.querySelector('[data-role="go"]').addEventListener('click', () => {
    const ms = parseInt(slider.value);
    if (Number.isFinite(ms) && typeof window.jumpAudioToMs === 'function') window.jumpAudioToMs(ms);
    close();
  });
  overlay.addEventListener('click', (ev) => { if (ev.target === overlay) close(); });
}

// Playback rate state model.
//
//   _playbackRates.global = single rate used when per-mode is off
//   _playbackRates.card / .read / .audio = per-mode rates when on
//   _playbackPerMode      = boolean flag
//
// window.audioPlaybackRate is the LIVE rate that downstream callers
// (bg.play({rate}), <audio>.playbackRate, etc.) read. It's updated
// whenever the speed changes OR the mode changes — so a single
// global setting is enough at the call sites.
window._playbackRates = window._playbackRates || {
  global: 1.0, card: 1.0, read: 1.0, audio: 1.0
};
window._playbackPerMode = !!window._playbackPerMode;

function _currentModeForSpeed() {
  // Remote listen (play from the lock screen / AirPods / watch — native tags
  // it): the user isn't looking at the screen, so it's audio whatever the mode.
  if (window._remoteListen) return 'audio';
  const b = document.body;
  if (b.classList.contains('mode-audio')) return 'audio';
  if (b.classList.contains('mode-read'))  return 'read';
  return 'card';
}

window.getActivePlaybackRate = function () {
  if (window._playbackPerMode) {
    return window._playbackRates[_currentModeForSpeed()] || 1.0;
  }
  return window._playbackRates.global || 1.0;
};

// Apply the active rate to live playback engines AND mirror to
// window.audioPlaybackRate so existing call sites that read that
// variable see the right value.
// Transient speed DRIFT (Preferences → Read → "Speed drift"): added on top of
// the saved rate while playback runs untouched, and dropped back to 0 on a
// lookup / scrub / manual change. Never persisted — the saved rate stays the
// speed the user chose.
window._rateDrift = 0;
window.effectivePlaybackRate = function () {
  const base = window.getActivePlaybackRate();
  const d = Number(window._rateDrift) || 0;
  return Math.round(Math.max(0.5, Math.min(3.0, base + d)) * 100) / 100;
};
// Set the ACTIVE mode's rate outright (the vertical speed drag). `live` skips
// the write-back to storage so a drag doesn't hammer Preferences.
window.setActivePlaybackRate = async function (r, live) {
  const MIN = 0.5, MAX = 3.0;
  r = Math.max(MIN, Math.min(MAX, Math.round((parseFloat(r) || 1) * 100) / 100));
  window._rateDrift = 0;
  if (window._playbackPerMode) window._playbackRates[_currentModeForSpeed()] = r;
  else { window._playbackRates.global = r; window._playbackRates.card = r; window._playbackRates.read = r; window._playbackRates.audio = r; }
  await window.applyActivePlaybackRate();
  if (!live) { try { await _persistPlaybackRates(); } catch (_) {} }
  return r;
};

window.applyActivePlaybackRate = async function () {
  const r = window.effectivePlaybackRate();
  window.audioPlaybackRate = r;
  try {
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    // The Audio-mode speed native applies itself on a remote play (JS may be
    // frozen behind the lock screen when it happens).
    const R = window._playbackRates;
    const listen = window._playbackPerMode ? R.audio : R.global;
    if (bg?.setListenRate && listen > 0) bg.setListenRate({ rate: listen }).catch?.(() => {});
    if (bg?.setRate) await bg.setRate({ rate: r, listen: !!window._remoteListen });
  } catch (_) {}
  try { if (currentAudio) currentAudio.playbackRate = r; } catch (_) {}
  // Let any live speed readout (the reader's top-right +/- control, the
  // speed dialog) repaint from a single source of truth.
  try { window.dispatchEvent(new CustomEvent('playback:rate', { detail: { rate: r } })); } catch (_) {}
};

// Persist all four rate slots + the per-mode flag.
async function _persistPlaybackRates() {
  const obj = {
    perMode: !!window._playbackPerMode,
    global: window._playbackRates.global,
    card:   window._playbackRates.card,
    read:   window._playbackRates.read,
    audio:  window._playbackRates.audio
  };
  try {
    const blob = JSON.stringify(obj);
    if (window.Capacitor?.Plugins?.Preferences) {
      await window.Capacitor.Plugins.Preferences.set({ key: 'PLAYBACK_RATES_V1', value: blob });
    } else {
      localStorage.setItem('PLAYBACK_RATES_V1', blob);
    }
    // Mirror to the legacy AUDIO_SPEED key so any code still reading
    // it picks up the current effective rate.
    const eff = window.getActivePlaybackRate();
    if (window.Capacitor?.Plugins?.Preferences) {
      await window.Capacitor.Plugins.Preferences.set({ key: 'AUDIO_SPEED', value: String(eff) });
    } else {
      localStorage.setItem('AUDIO_SPEED', String(eff));
    }
  } catch (_) {}
}

async function _restorePlaybackRates() {
  try {
    let raw = null;
    if (window.Capacitor?.Plugins?.Preferences) {
      const r = await window.Capacitor.Plugins.Preferences.get({ key: 'PLAYBACK_RATES_V1' });
      raw = r.value;
    } else {
      raw = localStorage.getItem('PLAYBACK_RATES_V1');
    }
    if (raw) {
      const obj = JSON.parse(raw);
      if (obj) {
        window._playbackPerMode = !!obj.perMode;
        if (Number.isFinite(obj.global)) window._playbackRates.global = obj.global;
        if (Number.isFinite(obj.card))   window._playbackRates.card   = obj.card;
        if (Number.isFinite(obj.read))   window._playbackRates.read   = obj.read;
        if (Number.isFinite(obj.audio))  window._playbackRates.audio  = obj.audio;
      }
    } else {
      // Legacy fallback: AUDIO_SPEED single value.
      let legacy = null;
      if (window.Capacitor?.Plugins?.Preferences) {
        const r = await window.Capacitor.Plugins.Preferences.get({ key: 'AUDIO_SPEED' });
        legacy = parseFloat(r.value);
      } else {
        legacy = parseFloat(localStorage.getItem('AUDIO_SPEED'));
      }
      if (Number.isFinite(legacy) && legacy > 0) {
        window._playbackRates.global = legacy;
        window._playbackRates.card = legacy;
        window._playbackRates.read = legacy;
        window._playbackRates.audio = legacy;
      }
    }
  } catch (_) {}
  await window.applyActivePlaybackRate();
}
_restorePlaybackRates();

// Refresh the active rate whenever the shell mode changes — for
// per-mode this swaps in the new rate.
window.addEventListener('shell:mode-change', () => {
  try { window.applyActivePlaybackRate(); } catch (_) {}
});

// Back-compat shim. The old single-setter used to write AUDIO_SPEED;
// new flow uses _playbackRates.global. Routes through the new state
// so old call sites stay correct.
window.setGlobalPlaybackRate = async function (rate) {
  const r = Math.max(0.25, Math.min(3.0, parseFloat(rate) || 1));
  window._playbackRates.global = r;
  if (!window._playbackPerMode) {
    // When per-mode is OFF, the single global rate is what's used.
    // Also normalize the per-mode slots so flipping per-mode ON later
    // doesn't reveal stale values.
    window._playbackRates.card = r;
    window._playbackRates.read = r;
    window._playbackRates.audio = r;
  }
  await window.applyActivePlaybackRate();
  await _persistPlaybackRates();
};

// Step the rate that is CURRENTLY in effect — the active mode's own slot
// when per-mode speed is on, otherwise the single global rate (kept in
// step with setGlobalPlaybackRate's slot-normalising so the two entry
// points never disagree). Snaps to the speed dialog's 0.05 grid and its
// 0.5–3.0 range. Returns the new effective rate.
window.nudgeActivePlaybackRate = async function (delta) {
  const STEP = 0.05, MIN = 0.5, MAX = 3.0;
  window._rateDrift = 0;   // a manual change is the new baseline
  const cur = window.getActivePlaybackRate();
  let r = cur + (parseFloat(delta) || 0);
  r = Math.max(MIN, Math.min(MAX, Math.round(r / STEP) * STEP));
  r = Math.round(r * 100) / 100;
  if (window._playbackPerMode) {
    window._playbackRates[_currentModeForSpeed()] = r;
  } else {
    window._playbackRates.global = r;
    window._playbackRates.card = r;
    window._playbackRates.read = r;
    window._playbackRates.audio = r;
  }
  await window.applyActivePlaybackRate();
  await _persistPlaybackRates();
  return r;
};

// ===================== CONTAINER PATH REBASE (iOS) =====================
// iOS app data lives under /var/mobile/Containers/Data/Application/<UUID>/…
// and the UUID CHANGES on every developer (devicectl/Xcode) install — App
// Store updates keep it. Absolute cachePaths persisted in the title store
// (auto-generated SRTs, synced media) then point into a container that no
// longer exists, the fetch silently fails, and the reader falls back to a
// stale cue cache (2026-09-08: a complete 12k-cue auto SRT "vanished" and
// every play landed at the old cache's frontier). Rebase such paths onto
// the CURRENT container at load time.
window._containerRoot = null;
window.getContainerRoot = async function () {
  if (window._containerRoot) return window._containerRoot;
  try {
    const fs = window.Capacitor?.Plugins?.Filesystem;
    if (!fs?.getUri) return null;
    const u = await fs.getUri({ directory: 'DATA', path: '' });
    const uri = String(u?.uri || '').replace(/^file:\/\//, '');
    const m = /^(.*\/Containers\/Data\/Application\/[0-9A-Fa-f-]+\/)/.exec(uri);
    if (m) window._containerRoot = m[1];
  } catch (_) {}
  return window._containerRoot;
};
window.rebaseContainerPath = async function (p) {
  try {
    if (!p || typeof p !== 'string') return p;
    const m = /^(.*\/Containers\/Data\/Application\/)([0-9A-Fa-f-]+)(\/.*)$/.exec(p);
    if (!m) return p;
    const root = await window.getContainerRoot();
    if (!root) return p;
    const rm = /^(.*\/Containers\/Data\/Application\/)([0-9A-Fa-f-]+)\/$/.exec(root);
    if (!rm || rm[2] === m[2]) return p;
    const out = rm[1] + rm[2] + m[3];
    try { window.debugLog?.('[container] rebased ' + m[2].slice(0, 8) + '→' + rm[2].slice(0, 8) + ' ' + m[3].slice(-40)); } catch (_) {}
    return out;
  } catch (_) { return p; }
};
setTimeout(() => { try { window.getContainerRoot(); } catch (_) {} }, 800);

// ===================== READ-MODE SPEECH ENGINE (iOS) =====================
// Appearance → Read → "Read-mode speech engine" = Sonic: the native plugin
// plays through KadokiReadEngine (pitch-synchronous time-stretch) while the
// READER is the visible view; audio mode and anything backgrounded stay on
// AVAudioPlayer. Keep the plugin's preferred engine in step with mode +
// visibility; with a file loaded the plugin hands off at the current position.
window._readEngineLast = null;
window._readEngineSync = async function () {
  try {
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (!bg || typeof bg.setEngine !== 'function') return;
    const prefV = window.appearance?.get?.('read')?.speechEngine;
    const pref = prefV === 'sonic' || prefV === 'speedy';
    const nonlinear = prefV === 'speedy';
    const inRead = document.body.classList.contains('mode-read') && !document.hidden;
    const want = (pref && inRead) ? 'speech' : 'default';
    // Android: the Speedy chain is always the player; only `nonlinear` is
    // mode-gated (Speedy in the reader, plain Sonic elsewhere).
    const nlWanted = nonlinear && inRead;
    const key = want + (nlWanted ? '+nl' : '');
    if (key === window._readEngineLast) return;
    window._readEngineLast = key;
    const r = await bg.setEngine({ engine: want, nonlinear: nlWanted });
    try { window.debugLog?.('[engine] want=' + want + ' switched=' + (r && r.switched) + ' active=' + (r && r.active)); } catch (_) {}
  } catch (_) {}
};
window.addEventListener('shell:mode-change', () => { setTimeout(() => window._readEngineSync(), 0); });
document.addEventListener('visibilitychange', () => { window._readEngineSync(); });
setTimeout(() => { try { window._readEngineSync(); } catch (_) {} }, 1500);

// Legacy slider handler (the bottom audiobook speed slider was
// removed 2026-05-30, but kept here for any reference that survived
// the DOM cleanup).
window.onAudiobookSpeedInput = function (v) {
  const r = parseFloat(v) || 1;
  if (window._speedDebounce) clearTimeout(window._speedDebounce);
  window._speedDebounce = setTimeout(() => window.setGlobalPlaybackRate(r), 80);
};

// ===================== PLAYBACK SPEED DIALOG =====================
//
// Opened from the MORE menu. Shows either a single global +/- card
// or three per-mode cards (color-coded) when "per mode" is checked.
window.openPlaybackSpeedDialog = function () {
  // Clean up any prior instance.
  const old = document.getElementById('playbackSpeedModal');
  if (old) old.remove();

  const overlay = document.createElement('div');
  overlay.id = 'playbackSpeedModal';
  overlay.style.cssText = `
    position:fixed; inset:0; background:rgba(0,0,0,0.78);
    display:flex; align-items:center; justify-content:center;
    z-index:9700; padding:20px; box-sizing:border-box;
  `;
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });

  const panel = document.createElement('div');
  panel.style.cssText = `
    background:#161616; border:1px solid #303030; border-radius:14px;
    padding:22px; max-width:420px; width:100%;
    box-shadow:0 16px 40px rgba(0,0,0,0.6);
    color:#e8e8e8;
    font-family:-apple-system,BlinkMacSystemFont,"Helvetica Neue",system-ui,sans-serif;
  `;

  const STEP = 0.05;
  const MIN = 0.5, MAX = 3.0;

  // One row factory: title + −/+ buttons + 1.0× preset + current value
  // display. Accent color tints the value + the 1.0× preset chip.
  function mkRow(label, accent, getter, setter) {
    const row = document.createElement('div');
    row.style.cssText = `
      display:flex; align-items:center; gap:10px;
      padding:14px 0; border-bottom:1px solid #2a2a2a;
    `;
    const lab = document.createElement('div');
    lab.textContent = label;
    lab.style.cssText = `
      flex:0 0 auto; min-width:60px; font-weight:600; font-size:14px;
      color:${accent};
      letter-spacing:0.04em;
    `;
    const minus = document.createElement('button');
    minus.textContent = '−';
    minus.style.cssText = `
      width:42px; height:42px; border-radius:10px;
      background:#222; color:#fff; border:1px solid #3a3a3a;
      font-size:20px; font-weight:600; cursor:pointer;
    `;
    const valDisplay = document.createElement('div');
    valDisplay.style.cssText = `
      flex:1; text-align:center;
      font-family:var(--font-mono,monospace);
      font-size:18px; font-weight:600;
      color:${accent}; font-variant-numeric:tabular-nums;
    `;
    const plus = document.createElement('button');
    plus.textContent = '+';
    plus.style.cssText = minus.style.cssText.replace('−', '+');
    const reset = document.createElement('button');
    reset.textContent = '1.0×';
    reset.style.cssText = `
      flex:0 0 auto;
      padding:0 12px; height:42px; border-radius:10px;
      background:transparent; color:${accent};
      border:1px solid ${accent};
      font-size:13px; font-weight:600; cursor:pointer;
      letter-spacing:0.04em;
    `;

    const render = () => { valDisplay.textContent = getter().toFixed(2) + '×'; };
    render();
    const clamp = (r) => Math.max(MIN, Math.min(MAX, Math.round(r / STEP) * STEP));
    minus.addEventListener('click', async () => { setter(clamp(getter() - STEP)); render(); await window.applyActivePlaybackRate?.(); await _persistPlaybackRates(); });
    plus.addEventListener('click',  async () => { setter(clamp(getter() + STEP)); render(); await window.applyActivePlaybackRate?.(); await _persistPlaybackRates(); });
    reset.addEventListener('click', async () => { setter(1.0); render(); await window.applyActivePlaybackRate?.(); await _persistPlaybackRates(); });

    row.appendChild(lab);
    row.appendChild(minus);
    row.appendChild(valDisplay);
    row.appendChild(plus);
    row.appendChild(reset);
    return { row, refresh: render };
  }

  const body = document.createElement('div');
  body.style.cssText = `margin-bottom:16px;`;

  const header = document.createElement('h3');
  header.textContent = window.i18n.t('ap.playback_speed', 'Playback Speed');
  header.style.cssText = `
    margin:0 0 4px 0; font-size:16px; font-weight:600;
    letter-spacing:0.02em;
  `;
  const sub = document.createElement('p');
  sub.style.cssText = `margin:0 0 12px 0; font-size:12px; color:#888;`;
  body.appendChild(header);
  body.appendChild(sub);

  // Re-render rows based on per-mode state.
  const rowsContainer = document.createElement('div');
  body.appendChild(rowsContainer);

  function renderRows() {
    rowsContainer.innerHTML = '';
    if (window._playbackPerMode) {
      sub.textContent = window.i18n.t('ap.speed_permode_on', 'Per-mode speed enabled. Each mode keeps its own rate.');
      const cardRow = mkRow(window.i18n.t('ap.mode_card', 'CARD'),  'var(--accent-card, #ff9550)',
        () => window._playbackRates.card,
        (v) => { window._playbackRates.card = v; });
      const readRow = mkRow(window.i18n.t('ap.mode_read', 'READ'),  'var(--accent-read, #4caf50)',
        () => window._playbackRates.read,
        (v) => { window._playbackRates.read = v; });
      const audioRow = mkRow(window.i18n.t('ap.mode_audio', 'AUDIO'), 'var(--accent-audio, #b794f6)',
        () => window._playbackRates.audio,
        (v) => { window._playbackRates.audio = v; });
      rowsContainer.appendChild(cardRow.row);
      rowsContainer.appendChild(readRow.row);
      rowsContainer.appendChild(audioRow.row);
    } else {
      sub.textContent = window.i18n.t('ap.speed_global_sub', 'Applies to all three modes (card, read, audio).');
      const globalRow = mkRow(window.i18n.t('ap.speed_label', 'SPEED'), '#00ffcc',
        () => window._playbackRates.global,
        (v) => {
          window._playbackRates.global = v;
          // Also keep per-mode slots aligned so flipping per-mode ON
          // later starts from the same baseline.
          window._playbackRates.card = v;
          window._playbackRates.read = v;
          window._playbackRates.audio = v;
        });
      rowsContainer.appendChild(globalRow.row);
    }
  }
  renderRows();

  // "Per mode" checkbox.
  const checkRow = document.createElement('label');
  checkRow.style.cssText = `
    display:flex; align-items:center; gap:10px;
    padding-top:14px; cursor:pointer;
    font-size:13px; color:#bbb;
  `;
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.checked = !!window._playbackPerMode;
  check.style.cssText = `width:18px; height:18px; cursor:pointer;`;
  const checkLab = document.createElement('span');
  checkLab.textContent = window.i18n.t('ap.speed_permode_label', 'Playback speed per mode');
  checkRow.appendChild(check);
  checkRow.appendChild(checkLab);
  check.addEventListener('change', async () => {
    window._playbackPerMode = !!check.checked;
    renderRows();
    await window.applyActivePlaybackRate?.();
    await _persistPlaybackRates();
  });

  // Close row.
  const closeRow = document.createElement('div');
  closeRow.style.cssText = `display:flex; justify-content:flex-end; margin-top:16px;`;
  const closeBtn = document.createElement('button');
  closeBtn.textContent = window.i18n.t('common.close', 'Close');
  closeBtn.style.cssText = `
    background:#2a2a2a; color:#fff; border:1px solid #3a3a3a;
    padding:8px 16px; border-radius:8px;
    font-size:14px; cursor:pointer;
  `;
  closeBtn.addEventListener('click', () => overlay.remove());
  closeRow.appendChild(closeBtn);

  panel.appendChild(body);
  panel.appendChild(checkRow);
  panel.appendChild(closeRow);
  overlay.appendChild(panel);
  document.body.appendChild(overlay);
};

// H:MM:SS (drops the hour segment when < 1 h so short clips read nicely).
function fmtHms(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '–:––';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return h + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
  return m + ':' + String(sec).padStart(2, '0');
}

// Mode-aware jump prompt. Used by the unified bottom bar.
function promptCardJump() {
  const mode = _currentShellMode();
  if (mode === 'read' && typeof window.getReadProgress === 'function') {
    const p = window.getReadProgress();
    if (!p.total) return;
    const input = prompt(
      `Jump to character (0–${p.total.toLocaleString()}) or % (e.g. "75%"):`,
      p.current.toString()
    );
    if (input == null) return;
    let target;
    const trimmed = input.trim();
    if (trimmed.endsWith('%')) {
      const pct = parseFloat(trimmed.replace('%', ''));
      if (!Number.isFinite(pct)) return;
      target = Math.round(p.total * pct / 100);
    } else {
      target = parseInt(trimmed.replace(/,/g, ''));
    }
    if (Number.isFinite(target) && typeof window.jumpReadingToChars === 'function') {
      try { window.abMarkUserNav?.(); } catch (_) {}   // deliberate jump — disables the first-touch audio floor
      window.jumpReadingToChars(target);
    }
    return;
  }
  if (mode === 'audio' && typeof window.getAudioProgress === 'function') {
    const a = window.getAudioProgress();
    if (!a.dur) return;
    // Prefill/labels use fmtHms (h:mm:ss past the hour) so they match the
    // timer strip and round-trip through the 3-part parser below.
    const input = prompt(
      `Jump to time. mm:ss, h:mm:ss, hours ("1h23" or "1:23h"), seconds, or % (current ${fmtHms(a.ms)} / ${fmtHms(a.dur)}):`,
      fmtHms(a.ms)
    );
    if (input == null) return;
    const trimmed = input.trim();
    let targetMs;
    // Hours:minutes needs an explicit "h" — a bare "1:23" already means
    // mm:ss. Accepted: "1h", "2.5h", "1h23", "1h23m", "1:23h".
    // Both regexes put hours in [1] and optional minutes in [2].
    const hm = trimmed.match(/^(\d+(?:\.\d+)?)\s*h(?:\s*(\d{1,2})\s*m?)?$/i) ||
               trimmed.match(/^(\d+):(\d{1,2})\s*h$/i);
    if (trimmed.endsWith('%')) {
      const pct = parseFloat(trimmed.replace('%', ''));
      if (!Number.isFinite(pct)) return;
      targetMs = Math.round(a.dur * pct / 100);
    } else if (hm) {
      targetMs = Math.round(parseFloat(hm[1]) * 3600000 + parseInt(hm[2] || '0', 10) * 60000);
    } else if (trimmed.includes(':')) {
      const parts = trimmed.split(':').map(s => parseInt(s, 10));
      let s = 0;
      if (parts.length === 2) s = parts[0] * 60 + parts[1];
      else if (parts.length === 3) s = parts[0] * 3600 + parts[1] * 60 + parts[2];
      else return;
      targetMs = s * 1000;
    } else {
      const sec = parseFloat(trimmed);
      if (!Number.isFinite(sec)) return;
      targetMs = Math.round(sec * 1000);
    }
    if (Number.isFinite(targetMs) && typeof window.jumpAudioToMs === 'function') {
      window.jumpAudioToMs(targetMs);
    }
    return;
  }
  // Card mode.
  const input = prompt(`Enter card number (1–${allNotes.length}):`);
  const num = parseInt(input);
  if (!isNaN(num) && num >= 1 && num <= allNotes.length) {
    try { window.abMarkUserNav?.(); } catch (_) {}   // deliberate jump — disables the first-touch audio floor
    updateCardIndex(num - 1);
  }
}

// Enhanced memory cleanup
function cleanupMemory() {
  debugLog("🧹 Starting memory cleanup...");
  
  // Stop background processing
  if (backgroundProcessor) {
    backgroundProcessor.stop = true;
    backgroundProcessor = null;
  }
  
  // Clear current data
  allNotes = [];
  currentCardIndex = 0;
  viewedNotes.clear();
  isLoadingComplete = false;
  totalNotesExpected = 0;
  notesProcessed = 0;
  
  // Clear field mapping data
  window.currentFieldNames = [];
  window.currentDeckName = '';
  window.currentFieldMappings = null;
  
  // Hide field mapping button
  const fieldMappingBtn = document.getElementById('fieldMappingBtn');
  if (fieldMappingBtn) {
    fieldMappingBtn.style.display = 'none';
  }
  
  // Stop audio (faded; the element is released once silent)
  if (currentAudio) {
    const _old = currentAudio;
    _old._kRetired = true;
    currentAudio = null;
    window.kadokiElFade.pause(_old, () => { try { _old.src = ''; _old.load(); } catch (_) {} });
  }
  
  // Clear stopwatch
  if (stopwatchInterval) {
    clearInterval(stopwatchInterval);
    stopwatchInterval = null;
  }
  
  // Clear media cache
  mediaCache.clear();

  // Clear ZIP reference
  currentZip = null;

  // Close the random-access deck reader (releases its file handle / buffers).
  if (currentApkgReader) {
    try { currentApkgReader.close(); } catch (e) {}
    currentApkgReader = null;
  }

  // Reset swipe listeners flag
  window.swipeListenersSetup = false;
  
  // Clear any dictionary data that might be loaded
  if (window.clearDictionaryData) {
    try {
      window.clearDictionaryData();
      debugLog("Dictionary data cleared");
    } catch (e) {
      debugLog(`Could not clear dictionary data: ${e.message}`);
    }
  }
  
  // Clear any blob URLs
  document.querySelectorAll('img, audio').forEach(el => {
    if (el.src && el.src.startsWith('blob:')) {
      URL.revokeObjectURL(el.src);
    }
  });
  
  // Force garbage collection if available
  if (window.gc) {
    window.gc();
  }
  
  debugLog("✅ Memory cleanup completed");
}

// LRU Cache implementation for media files
function addToMediaCache(filename, data) {
  if (mediaCache.size >= maxCacheSize) {
    // Remove oldest entry
    const firstKey = mediaCache.keys().next().value;
    const oldData = mediaCache.get(firstKey);
    if (oldData && oldData.startsWith('blob:')) {
      URL.revokeObjectURL(oldData);
    }
    mediaCache.delete(firstKey);
  }
  mediaCache.set(filename, data);
}

function getFromMediaCache(filename) {
  if (mediaCache.has(filename)) {
    const data = mediaCache.get(filename);
    // Move to end (most recently used)
    mediaCache.delete(filename);
    mediaCache.set(filename, data);
    return data;
  }
  return null;
}

// Safe JSON parser that handles various edge cases
function safeJsonParse(jsonString, fallback = null) {
  if (!jsonString) return fallback;
  
  try {
    // Handle binary data that might be passed as string
    if (jsonString instanceof Uint8Array) {
      jsonString = new TextDecoder().decode(jsonString);
    }
    
    // Clean up common JSON issues
    let cleanJson = jsonString.trim();
    
    // Remove null bytes that can corrupt JSON
    cleanJson = cleanJson.replace(/\0/g, '');
    
    // Basic validation before parsing
    if (!cleanJson.startsWith('{') && !cleanJson.startsWith('[')) {
      debugLog("Data doesn't look like JSON:" + cleanJson.substring(0, 100));
      return fallback;
    }
    
    return JSON.parse(cleanJson);
  } catch (error) {
    debugLog(`JSON parse error: ${error.message}`);
    debugLog("Problematic data (first 200 chars): " + (jsonString || '').toString().substring(0, 200));
    return fallback;
  }
}

// Enhanced function to safely get models from database with better field detection
function getModelsFromDatabase(db) {
  debugLog("Attempting to read models from database...");
  
  try {
    // First, check what tables exist
    const tablesResult = db.exec("SELECT name FROM sqlite_master WHERE type='table'");
    const tables = tablesResult[0] ? tablesResult[0].values.flat() : [];
    debugLog("Available tables: " + tables.join(', '));
    
    // Method 1: Try the new schema (notetypes table)
    if (tables.includes('notetypes')) {
      debugLog("Trying new schema (notetypes table)...");
      try {
        const noteTypesResult = db.exec("SELECT id, name, config FROM notetypes LIMIT 5");
        if (noteTypesResult[0] && noteTypesResult[0].values.length > 0) {
          const models = {};
          
          for (const [id, name, configData] of noteTypesResult[0].values) {
            debugLog(`Processing notetype: ${name} (ID: ${id})`);
            
            const config = safeJsonParse(configData, { flds: [] });
            
            if (config && config.flds) {
              models[id] = {
                id: id,
                name: name,
                flds: config.flds
              };
              debugLog(`✅ Loaded notetype: ${name} with ${config.flds.length} fields`);
              debugLog("Field names: " + config.flds.map(f => f.name).join(', '));
            } else {
              debugLog(`⚠️ No valid fields found for notetype: ${name}`);
              // Create a basic model even if config parsing failed
              models[id] = {
                id: id,
                name: name,
                flds: [
                  { name: "Expression" },
                  { name: "Meaning" }, 
                  { name: "Reading" },
                  { name: "Screenshot" },
                  { name: "Audio" }
                ]
              };
            }
          }
          
          if (Object.keys(models).length > 0) {
            debugLog("Successfully loaded models from new schema");
            return models;
          }
        }
      } catch (newSchemaError) {
        debugLog(`New schema method failed: ${newSchemaError.message}`);
      }
    }
    
    // Method 2: Try the legacy schema (col table)
    if (tables.includes('col')) {
      debugLog("Trying legacy schema (col table)...");
      try {
        const colResult = db.exec("SELECT models FROM col LIMIT 1");
        if (colResult[0] && colResult[0].values.length > 0) {
          const modelsData = colResult[0].values[0][0];
          debugLog(`Models data type: ${typeof modelsData}`);
          debugLog("Models data preview: " + (modelsData || '').toString().substring(0, 300));
          
          const models = safeJsonParse(modelsData, null);
          
          if (models && typeof models === 'object') {
            debugLog("✅ Successfully loaded models from legacy schema");
            debugLog("Found model IDs: " + Object.keys(models).join(', '));
            
            // Log field names for each model
            Object.values(models).forEach(model => {
              if (model.flds) {
                debugLog(`Model "${model.name}" fields: ` + model.flds.map(f => f.name).join(', '));
              }
            });
            
            return models;
          } else {
            debugLog("⚠️ Failed to parse models JSON from col table");
          }
        }
      } catch (legacyError) {
        debugLog(`Legacy schema method failed: ${legacyError.message}`);
      }
    }
    
    // Method 3: Create a fallback model structure with common field names
    debugLog("⚠️ Could not load models, creating fallback...");
    return {
      "1": {
        id: 1,
        name: "Default",
        flds: [
          { name: "Expression" },
          { name: "Meaning" },
          { name: "Reading" },
          { name: "Screenshot" },
          { name: "Audio" },
          { name: "Front" },
          { name: "Back" }
        ]
      }
    };
    
  } catch (error) {
    debugLog(`Error in getModelsFromDatabase: ${error.message}`);
    // Return a basic fallback model
    return {
      "1": {
        id: 1,
        name: "Fallback",
        flds: [
          { name: "Expression" },
          { name: "Screenshot" },
          { name: "Audio" }
        ]
      }
    };
  }
}

// Smart field content detector - analyzes actual content to determine field purpose
function analyzeFieldContent(content) {
  if (!content || typeof content !== 'string') return { type: 'unknown', score: 0 };
  
  const trimmed = content.trim();
  if (!trimmed) return { type: 'empty', score: 0 };
  
  // Check for image content
  if (trimmed.includes('<img') || trimmed.includes('.jpg') || trimmed.includes('.png') || 
      trimmed.includes('.jpeg') || trimmed.includes('.gif') || trimmed.includes('.webp')) {
    return { type: 'image', score: -5 }; // Negative score for non-expression content
  }
  
  // Check for audio content
  if (trimmed.includes('[sound:') || trimmed.includes('.mp3') || trimmed.includes('.m4a') || 
      trimmed.includes('.wav') || trimmed.includes('.ogg')) {
    return { type: 'audio', score: -5 }; // Negative score for non-expression content
  }
  
  // Check for HTML content (likely not main expression)
  if (trimmed.includes('<') && trimmed.includes('>')) {
    return { type: 'html', score: -3 }; // Negative score for HTML
  }
  
  // Check for furigana/reading fields with brackets - should NOT be selected as expression
  if (trimmed.includes('[') && trimmed.includes(']')) {
    // Count bracket pairs to determine if this is likely a reading field
    const openBrackets = (trimmed.match(/\[/g) || []).length;
    const closeBrackets = (trimmed.match(/\]/g) || []).length;
    if (openBrackets > 0 && closeBrackets > 0) {
      return { type: 'reading_furigana', score: -8 }; // Strong negative for reading fields
    }
  }
  
  // Check for IDs (more comprehensive patterns)
  if (/^[A-Za-z0-9]+_[A-Za-z0-9_.-]+$/.test(trimmed) || 
      /^\d+_\d+/.test(trimmed) ||
      /^[A-Za-z]+-[A-Za-z-]+-S\d+/.test(trimmed)) {
    return { type: 'id', score: -10 }; // Very negative score for IDs
  }
  
  // Check for very long content (likely not main expression)
  if (trimmed.length > 200) {
    return { type: 'long_text', score: 1 };
  }
  
  // Check for Japanese characters (likely expression) - HIGHEST PRIORITY
  if (/[\u3040-\u309f\u30a0-\u30ff\u4e00-\u9faf]/.test(trimmed)) {
    // Give extra points for longer Japanese text and mixed character types
    let score = 15; // Base high score
    if (trimmed.length > 10) score += 5; // Bonus for longer text
    if (/[\u4e00-\u9faf]/.test(trimmed) && /[\u3040-\u309f\u30a0-\u30ff]/.test(trimmed)) {
      score += 5; // Bonus for mixed kanji and kana
    }
    // Penalize if it has brackets (likely reading field mixed with Japanese)
    if (trimmed.includes('[') || trimmed.includes(']')) {
      score -= 12; // Heavy penalty for brackets in Japanese text
    }
    return { type: 'japanese', score: score };
  }
  
  // Check for short meaningful text (likely expression)
  if (trimmed.length >= 1 && trimmed.length <= 50 && !/^\d+$/.test(trimmed)) {
    return { type: 'short_text', score: 6 };
  }
  
  // Numbers only
  if (/^\d+$/.test(trimmed)) {
    return { type: 'number', score: -2 }; // Negative for pure numbers
  }
  
  return { type: 'text', score: 4 };
}

// Enhanced expression finder using content analysis
function findBestExpression(fields, fieldNames) {
  debugLog(`Finding best expression from ${fields.length} fields`);
  
  // First try: Look for fields with obvious expression names AND good content
  const expressionFieldNames = ["Expression", "Japanese", "Front", "Text", "Question", "Word", "Phrase"];
  // Explicitly avoid reading field names
  const avoidFieldNames = ["Reading", "Furigana", "Pronunciation", "Yomi"];
  
  for (const fieldName of expressionFieldNames) {
    const index = fieldNames.indexOf(fieldName);
    if (index >= 0 && fields[index]) {
      const analysis = analyzeFieldContent(fields[index]);
      // Only use named fields if they have positive scores and aren't reading fields
      if (analysis.score > 0 && analysis.type !== 'reading_furigana') {
        debugLog(`✅ Found expression in named field "${fieldName}": ${fields[index].substring(0, 50)}`);
        return fields[index].trim();
      }
    }
  }
  
  // Second try: Analyze all fields by content and find the highest scoring one
  const candidates = [];
  for (let i = 0; i < fields.length; i++) {
    const fieldName = fieldNames[i] || `Field${i}`;
    
    // Skip fields that are explicitly reading/furigana fields by name
    if (avoidFieldNames.some(avoid => fieldName.toLowerCase().includes(avoid.toLowerCase()))) {
      debugLog(`⚠️ Skipping field "${fieldName}" - identified as reading field by name`);
      continue;
    }
    
    const analysis = analyzeFieldContent(fields[i]);
    candidates.push({
      index: i,
      fieldName: fieldName,
      content: fields[i],
      analysis: analysis,
      score: analysis.score
    });
  }
  
  // Sort by score (higher is better)
  candidates.sort((a, b) => b.score - a.score);
  
  debugLog("Field analysis results:");
  candidates.forEach(c => {
    debugLog(`  ${c.fieldName} (Field ${c.index}): ${c.analysis.type} (score: ${c.score}) - "${c.content?.substring(0, 50)}..."`);
  });
  
  // Return the best candidate with a positive score
  for (const candidate of candidates) {
    if (candidate.score > 0 && candidate.content?.trim()) {
      debugLog(`✅ Selected field ${candidate.index} "${candidate.fieldName}" as expression (score: ${candidate.score}): ${candidate.content.substring(0, 50)}`);
      return candidate.content.trim();
    }
  }
  
  // Final fallback: return first non-empty field that's not clearly problematic
  for (let i = 0; i < fields.length; i++) {
    if (fields[i] && fields[i].trim()) {
      const analysis = analyzeFieldContent(fields[i]);
      if (analysis.type !== 'id' && analysis.type !== 'image' && analysis.type !== 'audio' && analysis.type !== 'reading_furigana') {
        debugLog(`⚠️ Fallback: using field ${i}: ${fields[i].substring(0, 50)}`);
        return fields[i].trim();
      }
    }
  }
  
  return "No content found";
}

// Lazy loading function for media files
async function loadMediaFile(filename, mediaPromises) {
  // Check cache first
  const cached = getFromMediaCache(filename);
  if (cached) {
    debugLog(`📦 Cache hit for ${filename}`);
    return cached;
  }
  
  // Load from ZIP if not cached
  if (mediaPromises[filename]) {
    try {
      const data = await mediaPromises[filename]();
      if (data) {
        addToMediaCache(filename, data);
        debugLog(`💾 Loaded and cached ${filename}`);
        return data;
      }
    } catch (error) {
      debugLog(`❌ Error loading media file ${filename}: ${error.message}`);
    }
  } else {
    // Diagnostic: the card referenced a file that isn't in the media manifest.
    // Usually a name-mismatch (path/encoding/case) between the card HTML and the
    // manifest. Show a few available keys to compare.
    const keys = Object.keys(mediaPromises || {});
    debugLog(`⚠️ Media "${filename}" not in manifest (${keys.length} entries). Sample: ${keys.slice(0, 4).join(', ')}`);
  }

  return null;
}

// Process a single note with custom field mapping support
function processSingleNote(noteRow, fieldNames, globalIndex) {
  const [id, flds] = noteRow;
  
  try {
    const fields = flds.split("\u001f");
    const fieldMap = {};
    fieldNames.forEach((name, idx) => fieldMap[name] = fields[idx] || "");

    let expression, imageFilename = null, audioFilename = null;

    // Check if we have custom field mappings
    if (window.currentFieldMappings) {
      debugLog(`Using custom field mappings for note ${id}`);
      
      // Use custom expression field
      if (window.currentFieldMappings.expression !== null) {
        expression = fields[parseInt(window.currentFieldMappings.expression)] || `Card ${globalIndex + 1}`;
      } else {
        expression = `Card ${globalIndex + 1}`;
      }
      
      // Use custom image field
      if (window.currentFieldMappings.image !== null) {
        const imageField = fields[parseInt(window.currentFieldMappings.image)];
        if (imageField) {
          const match = imageField.match(/<img[^>]+src=["']([^"']+)["']/i);
          if (match) {
            imageFilename = match[1].replace(/^.*[\/\\]/, '');
          }
        }
      }
      
      // Use custom audio field
      if (window.currentFieldMappings.audio !== null) {
        const audioField = fields[parseInt(window.currentFieldMappings.audio)];
        if (audioField) {
          const audioMatch = audioField.match(/\[sound:(.+?)\]/);
          if (audioMatch) {
            audioFilename = audioMatch[1];
          }
        }
      }
    } else {
      // Use automatic field detection
      expression = findBestExpression(fields, fieldNames);

      // Find image filename without loading (automatic detection)
      const imageFields = ["Screenshot", "Snapshot", "Image", "Picture", "Photo"];
      for (const fieldName of imageFields) {
        if (fieldMap[fieldName]) {
          const match = fieldMap[fieldName].match(/<img[^>]+src=["']([^"']+)["']/i);
          if (match) {
            imageFilename = match[1].replace(/^.*[\/\\]/, '');
            break;
          }
        }
      }

      // Find audio filename without loading (automatic detection)
      const audioFields = ["Audio", "Sound", "Pronunciation"];
      for (const fieldName of audioFields) {
        if (fieldMap[fieldName]) {
          const audioMatch = fieldMap[fieldName].match(/\[sound:(.+?)\]/);
          if (audioMatch) {
            audioFilename = audioMatch[1];
            break;
          }
        }
      }
    }

    

// Content-based audio fallback if not found by field name
if (!audioFilename) {
  for (const fld of fields) {
    if (!fld) continue;
    const m = fld.match(/\[sound:([^\]]+)\]/i);
    if (m) {
      audioFilename = m[1];
      debugLog(`🔊 Detected audio from content: ${audioFilename}`);
      break;
    }
  }
}
// Bare filename fallback (e.g. just 'word.mp3')
if (!audioFilename) {
  for (const fld of fields) {
    if (!fld) continue;
    const m = fld.trim().match(/([A-Za-z0-9_-]+\.(mp3|m4a|aac|wav|ogg))/i);
    if (m) {
      audioFilename = m[1];
      debugLog(`🔊 Detected audio bare filename: ${audioFilename}`);
      break;
    }
  }
}
// Content-based IMAGE fallback if not found by field name. Audio already has
// this; images didn't, so a card whose image field wasn't identified (e.g. a
// non-standard field name, or a new-schema notetype whose fields didn't parse)
// silently lost its picture while audio still resolved via its own scan.
if (!imageFilename) {
  for (const fld of fields) {
    if (!fld) continue;
    const m = fld.match(/<img[^>]+src=["']([^"']+)["']/i);
    if (m) {
      imageFilename = m[1].replace(/^.*[\/\\]/, '');
      debugLog(`🖼️ Detected image from content: ${imageFilename}`);
      break;
    }
  }
}
// Store note with media filenames only (not loaded data)
    const note = {
      id,
      expression: expression.trim() || `Card ${globalIndex + 1}`,
      allFields: fieldMap,
      rawFields: fields,
      imageFilename: imageFilename,
      audioFilename: audioFilename,
      imageHtml: "",
      audioSrc: ""
    };

    return note;

  } catch (noteError) {
    debugLog(`Warning: Error processing note ${id}: ${noteError.message}`);
    return {
      id,
      expression: `Error loading note ${id}`,
      imageFilename: null,
      audioFilename: null,
      imageHtml: "",
      audioSrc: "",
      allFields: {},
      rawFields: []
    };
  }
}

// PROGRESSIVE LOADING: Process first batch immediately, then continue in background
async function startProgressiveNoteProcessing(noteRows, models, mediaPromises) {

const namesFor = (mid) => {
  const m = models[mid];
  return (m && m.flds ? m.flds.map(f => f.name || f) : []);
};
  const totalNotes = noteRows[0].values.length;
    
  totalNotesExpected = totalNotes;
  notesProcessed = 0;
  
  debugLog(`🚀 Starting progressive loading for ${totalNotes} notes...`);
  
  // Process first 20 notes immediately for instant display
  const immediateCount = Math.min(20, totalNotes);
  debugLog(`⚡ Processing first ${immediateCount} notes immediately...`);
  
  for (let i = 0; i < immediateCount; i++) {
    const row = noteRows[0].values[i];
    const fieldNames = namesFor(row[2]);
    const note = processSingleNote([row[0], row[1]], fieldNames, i);
    allNotes.push(note);
    notesProcessed++;
  }
  
  debugLog(`✅ First ${immediateCount} notes ready for display!`);
  
  // Make variables globally accessible for dictionary system
  window.allNotes = allNotes;
  window.currentCardIndex = currentCardIndex;
  window.mediaPromises = mediaPromises;
  
  // Check if we need to restore to a specific card position BEFORE showing the first card
  if (window.pendingCardIndex !== undefined && window.pendingCardIndex >= 0) {
    if (window.pendingCardIndex < immediateCount) {
      // The target card is already loaded, jump to it immediately
      debugLog(`🎯 Jumping to saved card position: ${window.pendingCardIndex + 1}`);
      currentCardIndex = window.pendingCardIndex;
      window.currentCardIndex = currentCardIndex;
      window.pendingCardIndex = undefined;
      // Sync the paged reader / shared cue cursor to the restored index
      // (displayCard below doesn't notify; only manual nav did).
      try { window.notifyCardIndexChanged?.(currentCardIndex); } catch (_) {}
      showToast(window.i18n.fmt('ap.resumed_at_card', { n: currentCardIndex + 1 }, 'Resumed at card {n}'), 2000);
    } else {
      // Target card not loaded yet, will restore after background processing
      debugLog(`⏳ Target card ${window.pendingCardIndex + 1} not loaded yet, will restore after background processing`);
    }
  }
  
  // Show the current card (either card 1 or restored position)
  displayCard();
  updateProgressBar();
  
  // Continue processing remaining notes in background
  if (totalNotes > immediateCount) {
    debugLog(`📦 Starting background processing for remaining ${totalNotes - immediateCount} notes...`);
    
    backgroundProcessor = {
      stop: false,
      async process() {
        const batchSize = 50; // Process 50 notes at a time in background
        
        for (let batchStart = immediateCount; batchStart < totalNotes; batchStart += batchSize) {
          // Check if we should stop (e.g., new deck loaded)
          if (this.stop) {
            debugLog("Background processing stopped");
            return;
          }
          
          const batchEnd = Math.min(batchStart + batchSize, totalNotes);
          debugLog(`📦 Background processing batch: ${batchStart + 1}-${batchEnd} of ${totalNotes}`);
          
          // Process this batch
          for (let i = batchStart; i < batchEnd; i++) {
            if (this.stop) return;
            
            const row = noteRows[0].values[i];
    const fieldNames = namesFor(row[2]);
    const note = processSingleNote([row[0], row[1]], fieldNames, i);
            allNotes.push(note);
            notesProcessed++;
            
            // Check if this is the target card we were waiting for
            if (window.pendingCardIndex !== undefined && i === window.pendingCardIndex) {
              debugLog(`🎯 Target card ${window.pendingCardIndex + 1} now loaded, jumping to it`);
              currentCardIndex = window.pendingCardIndex;
              window.currentCardIndex = currentCardIndex;
              displayCard();
              updateProgressBar();
              // Tell the paged reader the index landed — without this the
              // reader stayed anchored at card 0 (the book start) and could
              // persist THAT over the real bookmark.
              try { window.notifyCardIndexChanged?.(currentCardIndex); } catch (_) {}
              showToast(window.i18n.fmt('ap.resumed_at_card', { n: currentCardIndex + 1 }, 'Resumed at card {n}'), 2000);
              window.pendingCardIndex = undefined;
            }
          }
          
          // Update progress display
          showLoadingProgress();
          updateProgressBar();
          
          // Small delay to keep UI responsive
          await new Promise(resolve => setTimeout(resolve, 10));
          
          // Periodic garbage collection
          if (batchStart % (batchSize * 10) === 0 && window.gc) {
            window.gc();
          }
        }
        
        // Mark loading as complete
        isLoadingComplete = true;
        updateProgressBar();
        debugLog(`✅ Background processing complete! All ${totalNotes} notes loaded.`);
        
        // Final check for pending card restoration
        if (window.pendingCardIndex !== undefined && window.pendingCardIndex >= 0 && window.pendingCardIndex < allNotes.length) {
          debugLog(`🎯 Final restoration to card ${window.pendingCardIndex + 1}`);
          currentCardIndex = window.pendingCardIndex;
          window.currentCardIndex = currentCardIndex;
          displayCard();
          updateProgressBar();
          try { window.notifyCardIndexChanged?.(currentCardIndex); } catch (_) {}
          showToast(window.i18n.fmt('ap.resumed_at_card', { n: currentCardIndex + 1 }, 'Resumed at card {n}'), 2000);
          window.pendingCardIndex = undefined;
        }
      }
    };
    
    // Start background processing
    backgroundProcessor.process().catch(error => {
      debugLog(`❌ Background processing failed: ${error.message}`);
      isLoadingComplete = true;
      updateProgressBar();
    });
  } else {
    // All notes processed immediately
    isLoadingComplete = true;
    updateProgressBar();
  }
  
  return allNotes;
}

// Enhanced deck loading with field mapping support

// Retrieve saved field mappings (expression/image/audio indices) for a given deck
async function getSavedFieldMappings(deckName) {
  try {
    const mappingKey = `fieldMapping_${deckName}`;
    let savedMappings = null;

    if (isCapacitorEnvironment()) {
      if (window.Capacitor?.Plugins?.Preferences) {
        const result = await window.Capacitor.Plugins.Preferences.get({ key: mappingKey });
        if (result.value) {
          savedMappings = JSON.parse(result.value);
        }
      }
    } else {
      const mappingJson = localStorage.getItem(mappingKey);
      if (mappingJson) {
        savedMappings = JSON.parse(mappingJson);
      }
    }
    return savedMappings;
  } catch (err) {
    debugLog(`⚠️ Error retrieving field mappings for ${deckName}: ${err.message}`);
    return null;
  }
}

async function loadDeckFromFile(source) {
  // Callers pass EITHER a File/Blob (the file picker — already disk-backed and
  // lazily sliceable) OR a disk descriptor { path, size, name } (auto-restore /
  // library open). The latter lets us read the archive by byte-range straight
  // off disk instead of copying the whole (up to ~1 GB) file into the JS heap.
  let file = null, path = null, size = 0, displayName = 'deck.apkg';
  if (source instanceof Blob) {
    file = source; displayName = source.name || displayName; size = source.size || 0;
  } else if (source && source.path) {
    path = source.path; size = source.size || 0; displayName = source.name || displayName;
  } else {
    debugLog('❌ loadDeckFromFile: invalid source'); return;
  }

  // Serialize against concurrent loads (double-tap, or auto-restore racing a
  // manual open). Two loads in flight would stomp currentApkgReader and leave
  // one ZipReader orphaned mid-parse. The `finally` at the end clears this.
  if (_deckLoadInFlight) {
    debugLog('⏳ Deck load already in progress — ignoring concurrent request');
    return;
  }
  _deckLoadInFlight = true;

  debugLog(`Loading deck: ${displayName} (${size ? Math.round(size / 1024 / 1024) + 'MB' : 'size unknown'})`);

  // Everything below runs under one try/finally so the in-flight flag is ALWAYS
  // cleared — a leak here would block every future load until app restart.
  try {
  // Arm the crash guard before the heavy read. Even with random-access reading,
  // a pathological deck could still exhaust memory; if that hard-kills the
  // WebView before we disarm, the next launch boots safe instead of looping.
  await markDeckLoadStart();

  resetCrossTitlePositionState();

  // Clean up memory from previous deck
  cleanupMemory();

  document.getElementById('deckName').textContent = displayName;

  // Store current deck name for field mapping
  window.currentDeckName = displayName;

// Attempt to load saved field mappings for this deck *before* processing notes
window.currentFieldMappings = await getSavedFieldMappings(displayName);
if (window.currentFieldMappings) {
  debugLog(`✅ Loaded saved field mappings for ${displayName}`);
} else {
  debugLog(`ℹ️ No saved field mappings for ${displayName}`);
}

    // Open the archive for RANDOM ACCESS — reads only the central directory now,
    // and individual entries on demand below. No whole-file buffering.
    debugLog("Opening deck archive (random-access)...");
    const apkg = await window.ApkgReader.open({ file, path, size });
    currentApkgReader = apkg.zipReader; // closed in cleanupMemory()
    debugLog(`✅ Archive opened (mode=${apkg.mode}); ${apkg.entries.length} entries`);

    // Index entries by name for O(1) lookup.
    const byName = new Map();
    for (const e of apkg.entries) byName.set(e.filename, e);

    // New-format (.anki21b) decks zstd-compress the DB, the media manifest, and
    // every media blob; legacy decks store a JSON media map and raw blobs.
    const newFormat = byName.has("collection.anki21b");

    // Media manifest → { "0": "real.mp3", ... }. Legacy = JSON; new = protobuf
    // MediaEntries (zstd) whose entry order IS the numbered zip member.
    let media = {};
    try {
      const manifestEntry = byName.get("media");
      if (manifestEntry) {
        if (newFormat) {
          const mb = window.ApkgReader.maybeZstd(await window.ApkgReader.entryBytes(manifestEntry));
          window.ApkgReader.decodeMediaEntries(mb).forEach((nm, i) => { if (nm) media[String(i)] = nm; });
          debugLog(`Loaded protobuf media manifest with ${Object.keys(media).length} files (new format)`);
        } else {
          media = safeJsonParse(await window.ApkgReader.entryText(manifestEntry), {});
          debugLog(`Loaded media manifest with ${Object.keys(media).length} files`);
        }
      }
    } catch (mediaError) {
      debugLog(`Warning: Could not load media manifest: ${mediaError.message}`);
      media = {};
    }

    // Lazy media: decode each entry from the archive only when a card asks for
    // it (Phase 1 keeps the base64 data-URI shape; disk-offload is a later phase).
    const mediaPromises = {};
    const deckReader = apkg.zipReader; // bind closures to THIS deck's reader
    for (const [id, name] of Object.entries(media)) {
      const entry = byName.get(id);
      if (!entry) continue;
      mediaPromises[name] = async () => {
        try {
          // If the deck was switched since these promises were built, the
          // reader has been closed by cleanupMemory — touching its entries
          // would throw. Bail quietly; the new deck has its own mediaPromises.
          if (currentApkgReader !== deckReader) return null;
          const ext = (name.split('.').pop() || '').toLowerCase();
          let mime = "application/octet-stream";
          if (["mp3", "m4a", "aac", "wav", "ogg"].includes(ext)) mime = `audio/${ext}`;
          if (["jpg", "jpeg", "png", "gif", "webp"].includes(ext)) mime = `image/${ext === "jpg" ? "jpeg" : ext}`;
          // macOS shell: blob URLs instead of data URIs. Re-parsing a multi-MB
          // base64 string through innerHTML on EVERY card advance (and fully
          // re-decoding the bitmap) was the desktop lag; a blob: URL is a
          // short stable key WebKit's decoded-image cache can actually hit.
          // Mobile keeps the data-URI shape unchanged. (The Anki send path
          // converts blob: back to a data URI at send time.)
          if (window.KADOKI_MAC) {
            const raw = newFormat
              ? window.ApkgReader.maybeZstd(await window.ApkgReader.entryBytes(entry))
              : await window.ApkgReader.entryBytes(entry);
            return URL.createObjectURL(new Blob([raw], { type: window.ApkgReader.sniffMime(raw, mime) }));
          }
          if (newFormat) {
            // Blob bytes are a zstd frame — decompress, then base64 ourselves
            // (zip.js's Data64URIWriter would encode the still-compressed bytes).
            // Sniff the real MIME from magic bytes: an <img> won't render a data
            // URI typed application/octet-stream, so a wrong extension → no image.
            const raw = window.ApkgReader.maybeZstd(await window.ApkgReader.entryBytes(entry));
            return window.ApkgReader.bytesToDataUri(raw, window.ApkgReader.sniffMime(raw, mime));
          }
          return await window.ApkgReader.entryDataUri(entry, mime);
        } catch (error) {
          debugLog(`Error loading media file ${name}: ${error.message}`);
          return null;
        }
      };
    }

    // Read ONLY the collection DB entry into sql.js (not the whole archive).
    // Prefer the NEWEST format present: a new-format export can include a
    // legacy collection.anki2 STUB alongside the real zstd collection.anki21b,
    // so checking anki2 first would load an empty placeholder.
    const dbCandidates = ["collection.anki21b", "collection.anki21", "collection.anki2"]
      .filter(k => byName.has(k));
    if (dbCandidates.length > 1) {
      debugLog(`⚠️ Multiple collection formats present (${dbCandidates.join(', ')}); using ${dbCandidates[0]}`);
    }
    const dbEntry = dbCandidates.length ? byName.get(dbCandidates[0]) : null;
    if (!dbEntry) throw new Error("No collection database found in the deck file");
    debugLog(`Loading ${dbEntry.filename}`);
    // maybeZstd decodes the new-format zstd DB and passes a raw sqlite DB through.
    const dbBytes = window.ApkgReader.maybeZstd(await window.ApkgReader.entryBytes(dbEntry));

    const SQL = await ensureSql();
    const db = new SQL.Database(dbBytes);
    debugLog("✅ Database loaded successfully");

    // Get models using the enhanced function
    const models = getModelsFromDatabase(db);
    // Build a complete list of field names across all note-types
    window.currentFieldNames = Array.from(new Set(Object.values(models).flatMap(m => m.flds.map(f => f.name || f))));

    const model = Object.values(models)[0];
    
    if (!model) {
      throw new Error("No valid models found in database");
    }

// Enhanced function to get actual field names from note data
function getActualFieldNames(noteRows, models) {
  debugLog("Analyzing actual note data to determine field structure...");
  
  try {
    // First, try to get field names from models
    const model = Object.values(models)[0];
    let modelFieldNames = [];
    
    if (model && model.flds) {
      modelFieldNames = model.flds.map(f => f.name || f);
      debugLog(`Model provides ${modelFieldNames.length} field names: ${modelFieldNames.join(', ')}`);
    }
    
    // Analyze actual note data to see how many fields we really have
    if (noteRows[0] && noteRows[0].values && noteRows[0].values.length > 0) {
      // Take the first few notes to analyze field structure
      const sampleSize = Math.min(5, noteRows[0].values.length);
      let maxFieldCount = 0;
      
      for (let i = 0; i < sampleSize; i++) {
        const [id, flds] = noteRows[0].values[i];
        const fields = flds.split("\u001f");
        maxFieldCount = Math.max(maxFieldCount, fields.length);
      }
      
      debugLog(`Actual note data shows ${maxFieldCount} fields per note`);
      
      // If we have more actual fields than model fields, create generic names
      if (maxFieldCount > modelFieldNames.length) {
        debugLog(`⚠️ Note data has more fields (${maxFieldCount}) than model (${modelFieldNames.length})`);
        
        const actualFieldNames = [];
        
        // Use model names for the fields we have
        for (let i = 0; i < maxFieldCount; i++) {
          if (i < modelFieldNames.length && modelFieldNames[i]) {
            actualFieldNames.push(modelFieldNames[i]);
          } else {
            // Create generic names for extra fields
            actualFieldNames.push(`Field ${i + 1}`);
          }
        }
        
        debugLog(`✅ Using actual field structure: ${actualFieldNames.join(', ')}`);
        return actualFieldNames;
      }
      
      // If model field count matches or exceeds actual fields, use model names
      if (modelFieldNames.length > 0) {
        debugLog(`✅ Using model field names: ${modelFieldNames.join(', ')}`);
        return modelFieldNames;
      }
    }
    
    // Fallback: create generic field names based on first note
    if (noteRows[0] && noteRows[0].values && noteRows[0].values.length > 0) {
      const [id, flds] = noteRows[0].values[0];
      const fields = flds.split("\u001f");
      const fallbackNames = fields.map((_, index) => `Field ${index + 1}`);
      
      debugLog(`⚠️ Fallback: created ${fallbackNames.length} generic field names`);
      return fallbackNames;
    }
    
    // Ultimate fallback
    debugLog("❌ Could not determine field structure, using default names");
    return ["Expression", "Meaning", "Reading", "Image", "Audio"];
    
  } catch (error) {
    debugLog(`❌ Error analyzing field structure: ${error.message}`);
    return ["Field 1", "Field 2", "Field 3", "Field 4", "Field 5"];
  }
}
    let noteRows;
    try {
      noteRows = db.exec("SELECT id, flds, mid FROM notes");
    } catch (notesError) {
      debugLog(`Error reading notes: ${notesError.message}`);
      throw new Error("Could not read notes from database: " + notesError.message);
    }

    if (!noteRows[0] || !noteRows[0].values || noteRows[0].values.length === 0) {
      throw new Error("No notes found in database");
    }

    debugLog(`Found ${noteRows[0].values.length} notes`);

    // Check for existing field mappings
    await loadFieldMappings(displayName);

    // START PROGRESSIVE LOADING - This will show first cards immediately!
    debugLog("🚀 Starting progressive loading...");
    await startProgressiveNoteProcessing(noteRows, models, mediaPromises);

    debugLog(`✅ Deck ready! ${noteRows[0].values.length} total notes loaded.`);

    // Survived the heavy load and first cards are showing → disarm the guard.
    markDeckLoadDone();

    // Show field mapping button
    const fieldMappingBtn = document.getElementById('fieldMappingBtn');
    if (fieldMappingBtn) {
      fieldMappingBtn.style.display = 'inline-block';
      debugLog('✅ Field mapping button shown');
    } else {
      debugLog('❌ Field mapping button not found');
    }

    // Save deck metadata
    saveDeckState();

    // Clear validation variables after successful load
    window.expectedDeckName = undefined;

    if (window.Capacitor && Capacitor.Plugins?.SplashScreen) {
      Capacitor.Plugins.SplashScreen.hide();
    }

  } catch (error) {
    debugLog(`❌ Detailed error: ${error.message}`);
    debugLog(`❌ Error stack: ${error.stack}`);

    // A caught error means the app is still alive (no hard crash), so this is
    // NOT a boot-loop situation → disarm the guard so the next launch isn't
    // needlessly forced into safe mode.
    markDeckLoadDone();

    // Clear validation variables on error too
    window.expectedDeckName = undefined;
    window.pendingCardIndex = undefined;

    alert(window.i18n.fmt('ap.error_loading_deck', { msg: error.message }, 'Error loading deck: {msg}\n\nCheck the debug console for more details.'));

    // Clean up on error
    cleanupMemory();
  } finally {
    _deckLoadInFlight = false;
  }
}

// Load existing field mappings for a deck
async function loadFieldMappings(deckName) {
  try {
    const mappingKey = `fieldMapping_${deckName}`;
    let savedMappings = null;
    
    if (isCapacitorEnvironment()) {
      const result = await window.Capacitor.Plugins.Preferences.get({ key: mappingKey });
      if (result.value) {
        savedMappings = JSON.parse(result.value);
      }
    } else {
      const mappingJson = localStorage.getItem(mappingKey);
      if (mappingJson) {
        savedMappings = JSON.parse(mappingJson);
      }
    }
    
    if (savedMappings) {
      debugLog(`Found existing field mappings for ${deckName}`);
      window.currentFieldMappings = savedMappings;
      return savedMappings;
    } else {
      debugLog(`No existing field mappings for ${deckName}`);
      window.currentFieldMappings = null;
      return null;
    }
  } catch (error) {
    debugLog(`Error loading field mappings: ${error.message}`);
    window.currentFieldMappings = null;
    return null;
  }
}

// Fixed displayCard with proper caching logic
// Place the (absolutely-positioned) upcoming subtitle just below the live one.
// The live .subtitle-text is position:absolute (the subtitle-offset rule), so
// flow can't stack them — measure and set the next one's top per card.
function _positionCardNextSub() {
  try {
    const container = document.getElementById('cardContainer');
    if (!container) return;
    const st = container.querySelector('.subtitle-text');
    const sn = container.querySelector('.subtitle-next');
    if (!st || !sn) return;
    const cr = container.getBoundingClientRect();
    const sr = st.getBoundingClientRect();
    const top = Math.round(sr.bottom - cr.top + 3);   // ~a normal line-break gap below the live subtitle
    sn.style.top = top + 'px';
    // Never let the upcoming subtitle run into the bottom cluster: clamp its
    // height to the gap above the waveform — or, if the waveform is hidden (pref
    // off → display:none → no offsetParent), above the button row instead — with
    // a fade at the cut so it reads as "…more". If barely any room, hide it.
    const wf = document.getElementById('srtCardWaveform');
    const row = document.getElementById('cardBtnRow');
    let boundaryTop = 0;
    // Require real waveform height (not just offsetParent) so a freshly-shown-but-
    // empty waveform doesn't mis-clamp the preview. [review P3]
    if (wf && wf.offsetParent !== null && wf.getBoundingClientRect().height > 20) boundaryTop = wf.getBoundingClientRect().top;
    else if (row && row.offsetParent !== null) boundaryTop = row.getBoundingClientRect().top;
    sn.style.maxHeight = '';
    sn.classList.remove('subtitle-next-clamped');
    sn.style.visibility = '';
    if (boundaryTop > 0) {
      const avail = Math.floor(boundaryTop - sr.bottom - 8);   // gap between live sub bottom & the bottom cluster
      const fontPx = parseFloat(getComputedStyle(sn).fontSize) || 18;
      if (avail < fontPx * 1.2) {
        sn.style.visibility = 'hidden';                  // not even one line fits → hide (keeps layout)
      } else if (sn.scrollHeight > avail) {
        sn.style.maxHeight = avail + 'px';
        sn.classList.add('subtitle-next-clamped');       // overflow:hidden + gradual bottom fade (CSS)
      }
    }
  } catch (_) {}
}

async function displayCard() {
  if (!allNotes || allNotes.length === 0) return;

  // Mark the card view as now reflecting the active title. ensureCardRenderedForActiveTitle()
  // compares this against window._activeTitleId so a title-switch that skipped the card
  // render (e.g. an EPUB title opened straight into READ mode) can't leave the previous
  // book's card on screen — see the "flush cards on title change" fix.
  window._cardRenderedTitleId = window._activeTitleId;
  window._loadedContentTitleId = window._activeTitleId;   // content is now live for this title

  // Capture which card we're rendering at function entry. If currentCardIndex
  // changes during the async media-load awaits (e.g., pendingCardIndex
  // restore runs after we start), we detect the drift before painting and
  // re-render for the new index.
  const capturedIndex = currentCardIndex;
  const card = allNotes[capturedIndex];
  // An out-of-range index must not throw mid-async (an uncaught rejection
  // here leaves the card container permanently BLANK — no retry ever fires).
  if (!card) { debugLog('displayCard: no card at index ' + capturedIndex + '/' + allNotes.length); return; }
  const container = document.getElementById("cardContainer");
  
  // Always start with the text content to avoid blank cards
  let imageHtml = "";
  let audioSrc = "";
  
  // Check if we have cached media
  if (card.imageHtml) {
    imageHtml = card.imageHtml;
  } else if (card.imageFilename && window.mediaPromises) {
    // Load image if not cached
    try {
      debugLog(`🖼️ Loading image: ${card.imageFilename}`);
      const imageData = await loadMediaFile(card.imageFilename, window.mediaPromises);
      if (imageData) {
        imageHtml = `<img src="${imageData}" class="card-image">`;
        card.imageHtml = imageHtml; // Cache for future use
      }
    } catch (error) {
      debugLog(`❌ Error loading image ${card.imageFilename}: ${error.message}`);
    }
  }
  
  if (card.audioSrc) {
    audioSrc = card.audioSrc;
  } else if (card.audioFilename && window.mediaPromises) {
    // Load audio if not cached
    try {
      debugLog(`🔊 Loading audio: ${card.audioFilename}`);
      audioSrc = await loadMediaFile(card.audioFilename, window.mediaPromises);
      if (audioSrc) {
        card.audioSrc = audioSrc; // Cache for future use
      }
    } catch (error) {
      debugLog(`❌ Error loading audio ${card.audioFilename}: ${error.message}`);
    }
  }

  // Idle-prefetch the NEXT card's media into the cache so a first visit's
  // archive inflate never lands on the swipe itself.
  try {
    const _nx = allNotes[capturedIndex + 1];
    if (_nx && window.mediaPromises && (_nx.imageFilename || _nx.audioFilename)) {
      setTimeout(() => {
        try {
          if (_nx.imageFilename && !_nx.imageHtml) loadMediaFile(_nx.imageFilename, window.mediaPromises);
          if (_nx.audioFilename && !_nx.audioSrc) {
            Promise.resolve(loadMediaFile(_nx.audioFilename, window.mediaPromises))
              .then((src) => { if (src) window.kadokiClip.prefetch(src); }).catch(() => {});
          } else if (_nx.audioSrc) window.kadokiClip.prefetch(_nx.audioSrc);
        } catch (_) {}
      }, 150);
    }
  } catch (_) {}

  // Re-read the card before rendering. The async awaits above may have
  // yielded long enough for the restore-pendingCardIndex path (or a swipe)
  // to update currentCardIndex. If so, recompute media for the new card
  // before painting — otherwise we'd render the stale card while the bar
  // shows the new position.
  if (currentCardIndex !== capturedIndex) {
    debugLog(`displayCard: index changed mid-await ${capturedIndex} → ${currentCardIndex}, re-rendering`);
    return displayCard();
  }
  // Upcoming-subtitle (next card's text), rendered grayed BELOW the current
  // one. Always emitted when a next card exists; CSS (body.pref-card-nextsub-on)
  // decides whether it's visible, so toggling the pref needs no re-render.
  const _nextNote = allNotes[capturedIndex + 1];
  const nextHtml = (_nextNote && _nextNote.expression)
    ? `<div class="subtitle-next">${_nextNote.expression}</div>` : '';
  // SRT-card path: this card's audio is a segment of an audiobook. Play via
  // BackgroundAudio plugin (no per-card mp3 file). Skip the new-Audio path.
  if (card.isSrtCard) {
    // PAGED card mode. card index == cue index (allNotes is 1 note per cue), so
    // the card count == cue count and never shifts with layout. A "page" is a
    // RENDER-time grouping of cues that fits the screen; the active cue
    // (currentCardIndex) is highlighted within its page, and the page only
    // re-flows when the active cue crosses a boundary (the "paged" feel).
    const _pageIdx = (window._srtCueToPage && capturedIndex < window._srtCueToPage.length)
      ? window._srtCueToPage[capturedIndex] : capturedIndex;
    const _page = (window._srtPages && window._srtPages[_pageIdx]) ||
                  { lo: capturedIndex, hi: capturedIndex, units: null, startDepth: 0 };
    const _activeOrdinal = capturedIndex - _page.lo;
    // FAST PATH: active cue is still inside the page already in the DOM → just
    // move the orange highlight. No innerHTML rebuild, no rise animation, no
    // waveform re-show (the page waveform stays; its cursor glides to the cue via
    // the seek below). Keeps per-cue advance cheap during continuous playback.
    // Fast path also applies to SINGLE-cue pages (no #comboSubtitle): when the
    // page is unchanged, leave the existing DOM in place instead of rebuilding +
    // re-firing the rise animation on a non-navigation displayCard (e.g. PLAY
    // from paused, or a same-cue mode re-entry). For a single-cue page there's
    // nothing to re-highlight; setActiveOrdinal below is a no-op there. [review #10]
    const _fastPath = (window._lastRenderedTitleId === window._activeTitleId) &&
                      (_pageIdx === window._lastRenderedPageIdx) &&
                      !!container.querySelector('.subtitle-text');
    if (_fastPath) {
      try { window.comboCard.setActiveOrdinal(_activeOrdinal); } catch (_) {}
    } else {
      // PAGE REBUILD (open / page flip / re-fit): render the page block with the
      // active cue highlighted and the next page grayed + faded below (cues that
      // don't fit the page spill into that preview — "incomplete cues faded").
      const _pageCard = window._buildSrtPageCard(_page);
      const _combo = _pageCard.cueIndices.length > 1;
      const _subHtml = _combo
        ? window.comboCard.buildSubtitleHTML(_pageCard)
        : `<div class="subtitle-text srt-active">${(window._srtCues && window._srtCues[capturedIndex] && window._srtCues[capturedIndex].text) || card.expression}</div>`;
      // Grayed faded preview = the NEXT page's text (what the rise animation
      // brings up when the active cue crosses this page's last cue).
      const _nextPage = window._srtPages && window._srtPages[_pageIdx + 1];
      const _nextTxt = _nextPage ? window._srtPageText(_nextPage) : '';
      const _nextHtmlPage = _nextTxt ? `<div class="subtitle-next">${_nextTxt}</div>` : '';
      // Measure the rise slot (old active → old next) BEFORE replacing the DOM,
      // so the new page rises from exactly where the grayed preview sat.
      let _cardSlot = 0;
      try {
        const _oldA = container.querySelector('.subtitle-text');
        const _oldN = container.querySelector('.subtitle-next');
        if (_oldA && _oldN && _oldN.offsetParent !== null && _oldN.style.visibility !== 'hidden') {
          const _d = _oldN.offsetTop - _oldA.offsetTop;
          if (_d > 0) _cardSlot = Math.min(Math.round(_d), 100);
        }
      } catch (_) {}
      container.innerHTML = `
        ${_subHtml}
        ${_nextHtmlPage}
        <div id="srtCardWaveform" style="width:100%;max-width:none;margin:auto 0 6px 0;order:2;align-self:stretch;flex:0 0 auto;"></div>
        <div id="cardBtnRow" class="card-btn-row" style="order:3;">
          <button type="button" class="card-pill card-pill-icon" id="cardPlayBtn" aria-label="${window.i18n.t('ap.play_card_from_start', 'Play card from start')}" onclick="window.playCardFromStart && window.playCardFromStart()">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><rect x="4" y="5" width="2.6" height="14" rx="1"/><path d="M9 5l11 7-11 7z"/></svg>
          </button>
          <button type="button" class="card-pill" id="cardCopySrtBtn" onclick="window.copyCurrentSrtText && window.copyCurrentSrtText('cardCopySrtBtn')">${window.i18n.t('ap.copy_srt', 'Copy SRT')}</button>
          <button type="button" class="card-pill" id="cardCopyCardBtn" onclick="window.copyCurrentCardText && window.copyCurrentCardText('cardCopyCardBtn')">${window.i18n.t('ap.copy_card', 'Copy Card')}</button>
          <button type="button" class="card-pill" id="autoAdvanceBtn" onclick="window.toggleAutoAdvance && window.toggleAutoAdvance()">${window.i18n.t('ap.auto_on', 'Auto: ON')}</button>
        </div>
      `;
      // The fixed COPY pill (index.html) is for DECK cards; hide it while an SRT
      // card is showing (the in-row Copy SRT / Copy Card replace it).
      document.body.classList.add('card-srt');
      if (typeof _refreshAutoAdvanceBtn === 'function') _refreshAutoAdvanceBtn();
      // Smooth page transition: the new page rises up (from where the grayed
      // next-page preview sat) and resolves faint→full — the "animation between
      // pages." Fresh element each rebuild → re-runs.
      const _riseEl = container.querySelector('.subtitle-text');
      if (_riseEl) {
        if (_cardSlot > 0) _riseEl.style.setProperty('--card-slot', _cardSlot + 'px');
        const _nextEl = container.querySelector('.subtitle-next');
        if (_nextEl) _nextEl.style.opacity = '0';
        _riseEl.classList.add('card-rise');
        _riseEl.addEventListener('animationend', () => {
          _positionCardNextSub();                       // settled transform → correct position
          const n = container.querySelector('.subtitle-next');
          if (n) { n.style.transition = 'opacity .3s ease-out'; n.style.opacity = ''; }  // fade in to its CSS 0.42
        }, { once: true });
      }
      // Wire dictionary tap handlers. For a multi-cue page wrapSubtitleTokens
      // skips the flatten (the per-cue spans are already built) and just wires
      // the existing .dict-frag spans, so per-cue lookup works the same.
      if (window.wrapSubtitleTokens) window.wrapSubtitleTokens();
      if (_combo) {
        window.comboCard.reset();
        // Highlight the ACTIVE cue (currentCardIndex), not the playhead — the
        // index is the single source of truth, kept synced by auto-advance.
        window.comboCard.afterRender(container, _pageCard, null, _activeOrdinal);
      }
      requestAnimationFrame(_positionCardNextSub);
      window._lastRenderedPageIdx = _pageIdx;
      window._lastRenderedTitleId = window._activeTitleId;
      if (window.syncReadingToCard) {
        try { window.syncReadingToCard(card.expression); } catch (e) {}
      }
    }
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (bg && card.audiobookPath && card.audiobookStartMs != null) {
      const url = card.audiobookPath.startsWith('file://') ? card.audiobookPath : 'file://' + card.audiobookPath;
      // Continuous play-through (PLAY button → audioAutoAdvance) lets the
      // audiobook flow through the inter-cue silence like audio mode, so don't
      // arm the per-cue end-stop. Single-card playback (navigating to a card
      // while paused) still stops at the cue's endMs.
      // Continuous mode is the ONLY mode now → audio always plays THROUGH cue
      // boundaries; never arm the per-cue end-stop. (It used to gate on
      // audioAutoAdvance, which wasn't reliably set the instant you switched to
      // card with audio playing, so the bg listener stopped audio at the cue
      // end — the "audio stops when switching to card mode" bug.)
      _srtCardEndMs = (window.isContinuousMode && window.isContinuousMode())
        ? 0 : (window.audioAutoAdvance ? 0 : (card.audiobookEndMs || 0));
      _ensureBgListenersForSrtCards();
      // When a cross-mode sync (e.g., switching to card mode while audio
      // was already playing) brought us here, audio is already at the
      // right position. Re-issuing bg.play would back-jump to startMs.
      // Just keep _srtCardEndMs armed and let auto-advance take over.
      // Also suppressed by startupAutoPlayBlocked on first launch so the
      // user gets a silent app open.
      if (window._skipNextCardAudioRestart || window.startupAutoPlayBlocked) {
        // Do NOT consume startupAutoPlayBlocked here — it must persist across
        // the several displayCard calls during open/restart init, and is
        // lifted only by a real card advance (updateCardIndex) or explicit
        // PLAY. Only the one-shot _skipNextCardAudioRestart is consumed.
        window._skipNextCardAudioRestart = false;
        console.log('[srt-card] silent-display idx=' + currentCardIndex);
      } else {
        const adjStart = Math.max(0, Math.round(card.audiobookStartMs) - (window.AUDIO_START_OFFSET_MS || 0));
        console.log('[srt-card] play idx=' + currentCardIndex +
          ' startMs=' + adjStart + ' endMs=' + card.audiobookEndMs);
        if (window._bgPlaying) {
          // Already playing this audiobook — a card swipe is just a position
          // jump within it; seek with a brief fade so it doesn't click (like the
          // audio-mode swipe), instead of restarting playback from scratch.
          try { bg.seek({ ms: adjStart, fadeMs: 70 }); } catch (_) {}
          // Post-swipe auto-advance guard: position events keep arriving with the
          // OLD (pre-seek) playhead for a moment, and the card-mode auto-advance
          // listener would re-derive the index from that lagging position and yank
          // the card BACK to the previous cue → the swipe "flicker" (visible on
          // iOS; a delayed re-adjust on Android). Hold THIS swiped-to card until
          // the playhead's derived index matches it (seek landed), with a failsafe
          // deadline. Direction-agnostic (works for prev and next swipes).
          window._cardAdvanceTargetIdx = currentCardIndex;
          window._cardAdvanceGuardUntil = Date.now() + 1200;
          window._cardAdvanceReached = false;   // fresh swipe → start in the pre-arrival hold phase
        } else {
          bg.play({
            url,
            startMs: adjStart,
            rate: window.audioPlaybackRate || 1
          }).catch(err => debugLog('SRT card play: ' + err.message));
        }
      }
    }
    // Render the per-PAGE waveform — REBUILD ONLY (on the fast path the page
    // waveform stays and its cursor just glides to the new cue). It spans the
    // whole page (first cue start → last cue end) plus the trailing silence up to
    // the next page, so the cursor is seen advancing across the page as the
    // orange highlight marches through its cues — and pre-renders the next page's
    // window so a page flip is instant. waveform.show() carries the playhead
    // across a same-source re-show so a flip doesn't cold-start the cursor.
    if (!_fastPath && window.waveform && card.audiobookPath &&
        !document.body.classList.contains('pref-card-waveform-off')) {
      const _cs = window._srtCues || [];
      const _WF_LEAD = 400, _WF_TRAIL = 1500;
      const _pageSpan = (pg) => pg ? {
        audiobookStartMs: (_cs[pg.lo] && _cs[pg.lo].startMs) || 0,
        audiobookEndMs: (_cs[pg.hi] && _cs[pg.hi].endMs) || 0,
      } : null;
      const _wfWin = (c, after) => {
        const s = Math.max(0, (c.audiobookStartMs || 0) - _WF_LEAD);
        let e = (c.audiobookEndMs || 0) + _WF_TRAIL;
        if (after && Number.isFinite(after.audiobookStartMs) && after.audiobookStartMs > e &&
            (after.audiobookStartMs - (c.audiobookEndMs || 0)) <= _WF_TRAIL) {
          e = after.audiobookStartMs;
        }
        if (e <= s) e = s + 1000;
        return { s, e };
      };
      const _curSpan = _pageSpan(_page) || { audiobookStartMs: card.audiobookStartMs || 0, audiobookEndMs: card.audiobookEndMs || 0 };
      const _nextSpan = _pageSpan(window._srtPages && window._srtPages[_pageIdx + 1]);
      const _next2Span = _pageSpan(window._srtPages && window._srtPages[_pageIdx + 2]);
      const _win = _wfWin(_curSpan, _nextSpan);
      const _pre = _nextSpan ? _wfWin(_nextSpan, _next2Span) : null;
      window.waveform.show({
        container: document.getElementById('srtCardWaveform'),
        srcPath: card.audiobookPath,
        startMs: _curSpan.audiobookStartMs,
        endMs: _curSpan.audiobookEndMs,
        viewStartMs: _win.s, viewEndMs: _win.e,
        cacheKey: 'p' + _pageIdx,
        preload: _pre ? { viewStartMs: _pre.s, viewEndMs: _pre.e, key: 'p' + (_pageIdx + 1) } : null,
      });
    }
    updateProgressBar();
    lastInteractionTime = Date.now();
    startStopwatch();
    trackNoteView(currentCardIndex);
    return;
  }
  // Deck (Anki flashcard) path — not an SRT card. Drop the SRT-only body flag so
  // the fixed COPY pill (deck cards' copy control) shows again.
  document.body.classList.remove('card-srt');
  // Always update the container with current content
  container.innerHTML = `
    ${imageHtml}
    <div class="subtitle-text">${card.expression}</div>
    ${nextHtml}
  `;
  // Movie-style subtitles (Appearance -> Card) overlay the line on the card
  // picture, so they only apply when this card HAS one — a subs2srs frame does,
  // a plain vocabulary card doesn't. CSS gates on this class; see theme.css.
  // Only the deck path sets it: SRT cards return above and are excluded from
  // the rule by :not(.card-srt) regardless of what this class says.
  document.body.classList.toggle('card-has-image', !!imageHtml);

  if (window.wrapSubtitleTokens) window.wrapSubtitleTokens();
  requestAnimationFrame(_positionCardNextSub);

  if (window.syncReadingToCard) {
    try { window.syncReadingToCard(card.expression); }
    catch (e) { debugLog(`syncReadingToCard error: ${e.message}`); }
  }

  // Check actual view visibility rather than a flag — flag can get stuck if
  // audiobook view was opened via the toolbar's 🎧 button instead of a shell
  // tab. The view itself is authoritative.
  const audiobookViewOpen = (() => {
    const v = document.getElementById('audiobookModeView');
    return !!(v && v.style.display !== 'none');
  })();
  if (audioSrc && !audiobookViewOpen) {
    // Stop previous audio now so nothing overlaps (a ~30 ms fade-out; it is
    // flagged retired so a stray 'ended' in that window can't auto-advance).
    if (currentAudio) {
      currentAudio._kRetired = true;
      window.kadokiElFade.pause(currentAudio);
    }
    // DEFER the new audio off the swipe's critical render path. `new Audio(
    // data:audio/mpeg;base64,...)` makes Android's WebView base64-decode + parse
    // the whole clip SYNCHRONOUSLY (cheap on iOS WKWebView), which stalled each
    // deck swipe. Let the card (text + image) paint first, then start audio on
    // the next macrotask — and skip it entirely if the user has already swiped
    // past this card, so rapid swiping never decodes audio it won't hear.
    const _audioForIdx = capturedIndex;
    const _src = audioSrc;
    setTimeout(() => {
      if (currentCardIndex !== _audioForIdx) return; // swiped on → stale, skip
      // 10 ms fades in / out, also at the clip's own end; instant in-memory
      // playback with crossfades on iOS (kadokiClip).
      const a = window.kadokiClip.create(_src);
      a.playbackRate = window.audioPlaybackRate || 1;
      a.addEventListener('ended', () => {
        if (a._kRetired) return;   // replaced / stopped while fading out
        // Don't auto-advance if audiobook mode has taken over.
        const ab = document.getElementById('audiobookModeView');
        if (ab && ab.style.display !== 'none') return;
        if (!window.audioAutoAdvance) return;
        const readingView = document.getElementById('readingModeView');
        const inReadingMode = readingView && readingView.style.display !== 'none';
        if (inReadingMode && window.readingAutoAdvance === false) return;
        if (currentCardIndex < allNotes.length - 1) goToNextCard();
      });
      currentAudio = a;
      // Suppress auto-play on the very first card after app launch (quiet
      // startup); NOT consumed here — lifted by a real card advance / PLAY.
      if (!window.startupAutoPlayBlocked) {
        window.kadokiElFade.play(a).catch(err => { debugLog(`Audio play error: ${err.message}`); });
      }
    }, 0);
  }
  
  updateProgressBar();
  lastInteractionTime = Date.now();
  startStopwatch();
  trackNoteView(currentCardIndex);
}

function setupSwipe() {
  // Check if event listeners are already set up to prevent duplicates
  if (window.swipeListenersSetup) {
    debugLog("Swipe listeners already set up, skipping...");
    return;
  }
  
  let touchStartY = 0;
  let touchStartX = 0;

  try {
    // Add a small delay to ensure DOM is ready and prevent memory crashes
    setTimeout(() => {
      try {
        const inReadingView = (target) => {
          if (!target) return false;
          const paged = document.getElementById('readingPagedView');
          if (paged && paged.style.display !== 'none' && paged.style.visibility !== 'hidden' && paged.contains(target)) return true;
          const view = document.getElementById('readingModeView');
          return !!(view && view.style.display !== 'none' && view.contains(target));
        };
        const libraryOpen = () => {
          const lib = document.getElementById('libraryPage');
          return !!(lib && lib.classList.contains('visible'));
        };
        const inWaveform = (target) => !!(target?.closest && target.closest('#srtCardWaveform'));
        // Audio mode owns its own touch handlers (the audiobookModeView's
        // own touchend does play/pause on down-swipe). Without this
        // guard, the document-level card handler ALSO fired for those
        // touches and replayed the SRT card audio → the "down-swipe
        // in audio replays instead of pausing" report.
        const inAudioView = (target) => {
          const av = document.getElementById('audiobookModeView');
          return !!(av && av.style.display !== 'none' && av.contains(target));
        };
        // Block card swipes whenever a modal is up (preferences / edit title /
        // reentry / etc.) so vertical scroll inside the modal doesn't fire
        // card-mode replay or send-to-Anki.
        const inModal = (target) => {
          if (document.body.classList.contains('prefs-open')) return true;
          // `.kai-modal` is the GENERIC marker every pop-up overlay should carry
          // so card-mode gestures (swipe→Anki/replay) never fire underneath it.
          // Tag any new full-screen overlay with class "kai-modal" (the gesture
          // shield in ai-images.js shieldOverlay() also adds it).
          return !!(target?.closest && target.closest(
            '#preferencesModal, #titleEditModal, #audiobookReentryModal, #readingSettingsModal, #readingStatsModal, .shell-menu, #aiSummaryOverlay, #kcharPopup, #bookmarksOverlay, #kchapterView, #kcharsScreen, #waveformEditorOverlay, .kai-modal'
          ));
        };

        // True when the current gesture started inside a subtitle that
        // is actually scrollable RIGHT NOW (scrollHeight > clientHeight).
        // Set in touchstart, consumed in touchend to suppress vertical
        // swipes (Anki / replay) so the user can scroll long subtitles
        // without accidentally sending the card. Horizontal swipes
        // (next/prev) still fire because they don't conflict with
        // vertical scroll.
        let inSubtitleSafeZone = false;
        const touchStartHandler = (e) => {
          if (libraryOpen()) return;
          if (inReadingView(e.target)) return;
          if (inWaveform(e.target)) return;
          if (inAudioView(e.target)) return;
          if (inModal(e.target)) return;
          if (e.touches && e.touches[0]) {
            touchStartY = e.touches[0].clientY;
            touchStartX = e.touches[0].clientX;
          }
          // Detect the safe-scroll zone at touchstart, not touchend —
          // the user can scroll within the subtitle and lift their
          // finger anywhere; what matters is where the gesture STARTED.
          inSubtitleSafeZone = false;
          const sub = e.target?.closest?.('.subtitle-text');
          // Only a GENUINELY scrollable subtitle is a safe zone. Combined cards
          // are overflow:hidden (never scroll → keep swipe transport shortcuts),
          // so a clipped combo (scrollHeight > clientHeight) must NOT count —
          // check the computed overflow, not just the content height.
          if (sub && sub.scrollHeight > sub.clientHeight + 1) {
            const ov = getComputedStyle(sub).overflowY;
            if (ov === 'auto' || ov === 'scroll') inSubtitleSafeZone = true;
          }
        };

        const touchEndHandler = async (e) => {
          if (libraryOpen()) return;
          if (inReadingView(e.target)) return;
          if (inWaveform(e.target)) return;
          if (inAudioView(e.target)) return;
          if (inModal(e.target)) return;
          if (!e.changedTouches || !e.changedTouches[0] || !allNotes || allNotes.length === 0) {
            return;
          }
          
          const deltaY = e.changedTouches[0].clientY - touchStartY;
          const deltaX = e.changedTouches[0].clientX - touchStartX;

          // Card-mode interaction signal — fires for any swipe past the
          // ~30px threshold even if we end up declining the action
          // (e.g. an up-swipe in the bottom 1/5 system-gesture zone).
          // Stray taps (both deltas < 30) intentionally do NOT count;
          // the timer stays stopped per the user's "swipe to restart"
          // rule. See stats.js bumpCard() docs.
          const isSwipe = Math.abs(deltaX) > 30 || Math.abs(deltaY) > 30;
          if (isSwipe && window.stats?.bumpCard) {
            try { window.stats.bumpCard(); } catch (_) {}
          }

          if (Math.abs(deltaX) > Math.abs(deltaY)) {
            // Arm the post-swipe auto-advance guard for the TARGET card BEFORE
            // navigating, for any SRT-card swipe — not only when audio is already
            // playing (the displayCard seek-branch only armed it for _bgPlaying).
            // Otherwise read→card→swipe (audio paused, then bg.play starts) lets a
            // lagging position event re-derive the old index and flash the card
            // back. The guard makes the position listener hold the swiped-to card
            // until the playhead actually reaches it.
            const _armSwipeGuard = (idx) => {
              if (Array.isArray(allNotes) && allNotes[idx] && allNotes[idx].isSrtCard) {
                window._cardAdvanceTargetIdx = idx;
                window._cardAdvanceGuardUntil = Date.now() + 1200;
                window._cardAdvanceReached = false;   // fresh swipe → start in the pre-arrival hold phase
              }
            };
            // "Reverse horizontal swipe direction" pref flips prev/next.
            const dxe = window._hSwipeReversed() ? -deltaX : deltaX;
            if (dxe < -30 && currentCardIndex < allNotes.length - 1) {
              try { window.abMarkUserNav?.(); } catch (_) {}   // deliberate card navigation (first-touch floor gate)
              _armSwipeGuard(currentCardIndex + 1);
              updateCardIndex(currentCardIndex + 1);
            } else if (dxe > 30 && currentCardIndex > 0) {
              try { window.abMarkUserNav?.(); } catch (_) {}   // deliberate card navigation (first-touch floor gate)
              _armSwipeGuard(currentCardIndex - 1);
              updateCardIndex(currentCardIndex - 1);
            }
          } else if (inSubtitleSafeZone) {
            // Vertical motion inside a scrollable subtitle — the user
            // is scrolling subtitle text, not invoking Anki / replay.
            // Native scroll has already handled the motion; we just
            // skip the swipe-actions branch.
            return;
          } else {
            // System-gesture safe zones: a vertical swipe that BEGAN at the very
            // top (notification shade / Control Center) or bottom (app switcher /
            // home) belongs to the OS — don't also fire replay / send-to-Anki.
            if (window._inSystemGestureZone?.(touchStartY)) return;
            if (deltaY > 30) {
              const card = allNotes[currentCardIndex];
              if (card?.isSrtCard) {
                // SRT-card: swipe-down is a TRANSPORT TOGGLE (like audio mode) —
                // start/stop wherever the playhead currently is. It does NOT
                // restart from the card's start; the waveform PREVIEW button is
                // "play from the start of this card".
                const bg = window.Capacitor?.Plugins?.BackgroundAudio;
                if (bg && card.audiobookPath) {
                  (async () => {
                    let s = null;
                    try { s = await bg.getState(); } catch (_) {}
                    if (s && s.playing) {
                      // Freeze the waveform cursor SYNCHRONOUSLY so it stops the
                      // instant we pause (not after the native 'state' round-trip).
                      try { window.waveform?.setPlaying?.(false); } catch (_) {}
                      try { await bg.pause(); } catch (_) {}
                      return;
                    }
                    try { window.waveform?.setPlaying?.(true); } catch (_) {}
                    // Resuming: Auto-Advance governs whether we play THROUGH cards.
                    const advance = window._autoAdvanceCards !== false;
                    window.audioAutoAdvance = advance;
                    _srtCardEndMs = advance ? 0 : (card.audiobookEndMs || 0);
                    // Hold the displayed card until the playhead settles, so a stale
                    // first position event can't flash the card backward on start.
                    window._cardAdvanceTargetIdx = currentCardIndex;
                    window._cardAdvanceGuardUntil = Date.now() + 1200;
                    window._cardAdvanceReached = false;   // fresh swipe → start in the pre-arrival hold phase
                    window._skipNextCardAudioRestart = true;
                    if (s && (s.ready || s.positionMs > 0)) {
                      try { await bg.resume(); } catch (_) {}
                    } else {
                      // Cold start (nothing loaded yet) → play this card from its start.
                      const url = card.audiobookPath.startsWith('file://') ? card.audiobookPath : 'file://' + card.audiobookPath;
                      try {
                        await bg.play({
                          url,
                          startMs: Math.max(0, Math.round(card.audiobookStartMs || 0) - (window.AUDIO_START_OFFSET_MS || 0)),
                          rate: window.audioPlaybackRate || 1
                        });
                      } catch (err) { debugLog('SRT play: ' + (err && err.message)); }
                    }
                  })();
                }
              } else if (currentAudio) {
                // Ramp out (if playing) before the jump back to 0, then ramp in.
                const _el = currentAudio;
                window.kadokiElFade.pause(_el, () => {
                  if (currentAudio !== _el) return;
                  _el.currentTime = 0;
                  window.kadokiElFade.play(_el).catch(err => {
                    debugLog(`Audio replay error: ${err.message}`);
                  });
                });
              }
            } else if (deltaY < -30) {
              // (Bottom-edge up-swipes — the app-switcher gesture — are already
              // filtered by the _inSystemGestureZone guard at the top of this
              // branch.)
              // Vision: swipe-up send-to-Anki disabled — a gaze pinch-drag
              // read as an up-swipe and fired Anki sends accidentally.
              // (The transport-ornament send button calls kadokiCardAnkiSend
              // directly there instead.)
              if (window.KADOKI_VISION) return;
              window.kadokiCardAnkiSend();
            }
          }
        };

        // Send the CURRENT card to Anki (waveform fine-tune for SRT cards,
        // then slice + send). Shared by the swipe-up gesture above and the
        // visionOS transport-ornament send button (swipes are disabled on
        // Vision, so the button is the only trigger there).
        window.kadokiCardAnkiSend = async function () {
              const card = allNotes[currentCardIndex];
              if (card && window.sendToAnki) {
                // Combined card: default the Anki send to the SINGLE currently-
                // narrated subtitle (the user can expand in the waveform editor).
                const _comboAC = (window.comboCard && window.comboCard.isCombined(card) &&
                                  window.comboCard.activeContext) ? window.comboCard.activeContext(card) : null;
                const expression = (_comboAC && _comboAC.sentence) ? _comboAC.sentence : card.expression;
                let imageData = card.imageHtml?.match(/src="([^"]+)"/)?.[1] || "";
                let audioData = card.audioSrc || "";
                // macOS blob-URL media → materialize to data URIs; the Anki
                // payload builders base64-split these strings.
                const _blobToDataUri = async (u) => {
                  const blob = await (await fetch(u)).blob();
                  return await new Promise((res, rej) => {
                    const fr = new FileReader();
                    fr.onload = () => res(fr.result);
                    fr.onerror = rej;
                    fr.readAsDataURL(blob);
                  });
                };
                try {
                  if (imageData.startsWith('blob:')) imageData = await _blobToDataUri(imageData);
                  if (audioData.startsWith('blob:')) audioData = await _blobToDataUri(audioData);
                } catch (_) {}
                // Fall back to the active Title's cover image for SRT-cards
                // (no card image of their own).
                if (!imageData && window._activeTitleId && window.titleStore?.list) {
                  try {
                    const titles = await window.titleStore.list();
                    const tit = titles.find(t => t.id === window._activeTitleId);
                    if (tit?.attachments?.cover?.dataUri) imageData = tit.attachments.cover.dataUri;
                  } catch (e) {}
                }
                // For SRT cards, open the waveform editor so the user can
                // fine-tune bounds before we slice + send. Cancel aborts.
                let finalExpression = expression;
                let finalTranslation = '';
                if (card.isSrtCard && card.audiobookPath && window.Capacitor?.Plugins?.AudioSlicer) {
                  let finalStart = Math.round(_comboAC && Number.isFinite(_comboAC.cueStartMs) ? _comboAC.cueStartMs : card.audiobookStartMs);
                  let finalEnd   = Math.round(_comboAC && Number.isFinite(_comboAC.cueEndMs) ? _comboAC.cueEndMs : card.audiobookEndMs);
                  console.log('[card-anki] currentCardIndex=' + currentCardIndex +
                    ' expression="' + (expression || '').slice(0, 40) + '"' +
                    ' audiobookStartMs=' + card.audiobookStartMs +
                    ' audiobookEndMs=' + card.audiobookEndMs +
                    ' path=' + card.audiobookPath);
                  if (window.waveform?.edit) {
                    // Combined cards expand by SUB-cue: feed the ORIGINAL cue list
                    // (window.__abCues) anchored at the active cue. Otherwise the
                    // editor expands by card.
                    const cuesForEdit = (_comboAC && Array.isArray(window.__abCues) && window.__abCues.length)
                      ? window.__abCues.map(c => ({ startMs: c.startMs, endMs: c.endMs, text: (c.text || '').replace(/<[^>]+>/g, '').trim() }))
                      : window.allNotes
                          ?.filter(n => n.isSrtCard)
                          .map(n => ({
                            startMs: n.audiobookStartMs,
                            endMs:   n.audiobookEndMs,
                            text:    (n.expression || '').replace(/<[^>]+>/g, '').trim()
                          }));
                    const editAnchor = (_comboAC && Number.isFinite(_comboAC.cueIndex)) ? _comboAC.cueIndex : currentCardIndex;
                    const result = await window.waveform.edit({
                      srcPath: card.audiobookPath,
                      startMs: finalStart,
                      endMs:   finalEnd,
                      title: expression,
                      cues: cuesForEdit,
                      cueIndex: editAnchor
                    });
                    if (!result) return; // user cancelled
                    finalStart = Math.round(result.startMs);
                    finalEnd   = Math.round(result.endMs);
                    if (result.text) finalExpression = result.text;
                    if (result.translation) finalTranslation = result.translation;
                    // Persist the adjusted bounds back into the in-memory card so
                    // the next replay/next-card transition uses them too — but NOT
                    // for a combined card, where shrinking to the Anki sub-clip
                    // would wrongly truncate the card's full playback span.
                    if (!_comboAC) {
                      card.audiobookStartMs = finalStart;
                      card.audiobookEndMs   = finalEnd;
                    }
                  }
                  try {
                    const slicer = window.Capacitor.Plugins.AudioSlicer;
                    console.log('[card-anki] slicing srcPath=' + card.audiobookPath +
                      ' finalStart=' + finalStart + ' finalEnd=' + finalEnd +
                      ' duration=' + (finalEnd - finalStart) + 'ms');
                    // Anki audio export contract: always 1.0x. AudioSlicer.slice
                    // does raw frame copy (MP3) or MediaMuxer remux (M4A) at
                    // native speed regardless of the user's playback rate.
                    const slice = await slicer.slice({
                      srcPath: card.audiobookPath,
                      startMs: finalStart,
                      endMs:   finalEnd
                    });
                    if (slice?.path) {
                      audioData = await window.cacheFileToDataUri(slice.path, slice.mime || 'audio/mp4');
                      debugLog('SRT slice for Anki → bytes=' + (audioData?.length || 0) + ' mime=' + (slice.mime || ''));
                    }
                  } catch (e) { debugLog('SRT slice for Anki: ' + e.message); }
                }
                sendToAnki({ expression: finalExpression, imageData, audioData, translation: finalTranslation });
              }
        };

        document.addEventListener("touchstart", touchStartHandler, { passive: true });
        document.addEventListener("touchend", touchEndHandler, { passive: true });
        
        // Mark as set up to prevent duplicates
        window.swipeListenersSetup = true;
        debugLog("✅ Swipe listeners set up successfully");
        
      } catch (listenerError) {
        debugLog(`Error setting up touch listeners: ${listenerError.message}`);
      }
    }, 100); // Small delay to prevent memory issues
    
  } catch (error) {
    debugLog(`Error in setupSwipe: ${error.message}`);
  }
}

// Add navigation functions for keyboard controls
function goToPreviousCard() {
  if (currentCardIndex > 0) {
    updateCardIndex(currentCardIndex - 1);
  }
}

function goToNextCard() {
  if (currentCardIndex < allNotes.length - 1) {
    updateCardIndex(currentCardIndex + 1);
  }
}

// Add keyboard navigation
document.addEventListener('keydown', (e) => {
  if (!allNotes || allNotes.length === 0) return;
  // Ignore card/audio shortcuts while typing in a field (regen caption box, etc.)
  // so Space/Arrows don't hijack text entry.
  const _t = e.target;
  if (_t && (_t.tagName === 'INPUT' || _t.tagName === 'TEXTAREA' || _t.isContentEditable)) return;

  switch(e.code) {
    case 'ArrowLeft':
      e.preventDefault();
      try { window.abMarkUserNav?.(); } catch (_) {}   // user nav, not auto-advance — disables the first-touch audio floor
      goToPreviousCard();
      break;
    case 'ArrowRight':
      e.preventDefault();
      try { window.abMarkUserNav?.(); } catch (_) {}
      goToNextCard();
      break;
    case 'Space':
      e.preventDefault();
      if (currentAudio) {
        const _el = currentAudio;
        window.kadokiElFade.pause(_el, () => {
          if (currentAudio !== _el) return;
          _el.currentTime = 0;
          window.kadokiElFade.play(_el).catch(err => {
            debugLog(`Audio replay error: ${err.message}`);
          });
        });
      }
      break;
  }
});

// Enhanced initialization with debugging
// =====================================================================
// Boot-crash guard
// ---------------------------------------------------------------------
// A title that crashes the app DURING restore (e.g. a ~1 GB deck that
// exhausts WebView memory and throws "Maximum call stack size exceeded")
// used to trap the app in a boot loop: every launch auto-restored the same
// title and crashed again before the UI ever became usable, with no way out.
//
// loadDeckFromFile() writes an "in-progress" flag to durable storage right
// before the heavy 1 GB ZIP+DB load and clears it once the deck reaches a
// usable state (or fails GRACEFULLY). An UNCAUGHT crash (OOM / stack overflow
// killing the WebView) leaves the flag set. So if a launch sees the flag
// still set, the previous deck load hard-crashed — we skip auto-restore, clear
// the legacy deck pointer, and drop the user into a usable empty app with
// their Library fully intact. This catches crashes from BOTH boot auto-restore
// AND a manual re-open of the same bad deck. A one-time "installed" check makes
// the FIRST launch of this build also boot safe, so an already-looping install
// recovers immediately on update.
// =====================================================================
const BOOT_GUARD_INPROGRESS_KEY  = 'KADOKI_BOOT_INPROGRESS_V1';
const BOOT_GUARD_INSTALLED_KEY   = 'KADOKI_BOOTGUARD_INSTALLED_V1';
const AUTORESTORE_SUPPRESSED_KEY = 'KADOKI_AUTORESTORE_SUPPRESSED_V1';
const DECK_QUARANTINE_KEY        = 'KADOKI_DECK_QUARANTINE_V1';

// localStorage is synchronous and persists across launches in the WebView, so
// it is the most durable place to record the "deck load in progress" marker
// right before a load that might HARD-OOM the process. Capacitor Preferences
// resolves set() BEFORE the value is flushed to disk (Android editor.apply() /
// iOS UserDefaults lazy sync), so an OOM kill can lose that write — the exact
// failure an adversarial review flagged. We write the marker to localStorage
// (sync) AND mirror to Preferences, and treat EITHER store reporting '1' as
// in-progress so a single lost write can't reopen the crash loop.
function _lsGet(key)      { try { return localStorage.getItem(key); } catch (e) { return null; } }
function _lsSet(key, v)   { try { localStorage.setItem(key, String(v)); } catch (e) {} }

async function _guardPrefGet(key) {
  try {
    if (isCapacitorEnvironment() && window.Capacitor?.Plugins?.Preferences) {
      const r = await window.Capacitor.Plugins.Preferences.get({ key });
      return r?.value ?? null;
    }
    return localStorage.getItem(key);
  } catch (e) { return null; }
}
async function _guardPrefSet(key, value) {
  try {
    if (isCapacitorEnvironment() && window.Capacitor?.Plugins?.Preferences) {
      await window.Capacitor.Plugins.Preferences.set({ key, value: String(value) });
    } else { localStorage.setItem(key, String(value)); }
  } catch (e) {}
}
async function _guardPrefRemove(key) {
  try {
    if (isCapacitorEnvironment() && window.Capacitor?.Plugins?.Preferences) {
      await window.Capacitor.Plugins.Preferences.remove({ key });
    } else { localStorage.removeItem(key); }
  } catch (e) {}
}

// In-progress marker: dual-written (localStorage + Preferences), read from either.
async function _readInProgress() {
  if (_lsGet(BOOT_GUARD_INPROGRESS_KEY) === '1') return true;
  return (await _guardPrefGet(BOOT_GUARD_INPROGRESS_KEY)) === '1';
}
function _writeInProgress(v) {
  _lsSet(BOOT_GUARD_INPROGRESS_KEY, v);              // sync, durable-ish
  return _guardPrefSet(BOOT_GUARD_INPROGRESS_KEY, v); // mirror; awaitable
}

// Quarantine = the set of Title ids whose deck hard-crashed on load. Stored in
// localStorage so it survives a kill. autoRestoreFromTitles refuses to
// auto-open a quarantined title; a deliberate Library open clears it.
function _getQuarantine() { try { return JSON.parse(_lsGet(DECK_QUARANTINE_KEY) || '[]'); } catch (e) { return []; } }
function _addQuarantine(id) {
  if (!id) return;
  const q = _getQuarantine();
  if (!q.includes(id)) { q.push(id); _lsSet(DECK_QUARANTINE_KEY, JSON.stringify(q)); }
}
function _removeQuarantine(id) {
  if (!id) return;
  _lsSet(DECK_QUARANTINE_KEY, JSON.stringify(_getQuarantine().filter(x => x !== id)));
}
window.isDeckQuarantined = function (id) { return !!id && _getQuarantine().includes(id); };

// Decide whether THIS launch should skip auto-restore: a deck load crashed
// last session (in-progress still set), this is the first run of the build, or
// auto-restore is still suppressed from a prior crash. `crashed` distinguishes
// a real crash (→ quarantine the culprit) from the benign first-launch check.
async function evaluateBootGuard() {
  let safe = false, reason = '', crashed = false;
  const inProgress = await _readInProgress();
  const installed  = await _guardPrefGet(BOOT_GUARD_INSTALLED_KEY);
  const suppressed = await _guardPrefGet(AUTORESTORE_SUPPRESSED_KEY);
  if (inProgress) {
    safe = true; crashed = true;
    reason = 'previous launch did not finish (deck load crashed)';
  }
  if (installed !== '1') {
    safe = true;
    reason = reason || 'first launch of crash-guard build';
    await _guardPrefSet(BOOT_GUARD_INSTALLED_KEY, '1');
  }
  if (suppressed === '1') {
    safe = true;
    reason = reason || 'auto-restore suppressed after a prior crash';
  }
  return { safe, reason, crashed };
}

// Enter safe mode: load nothing, wipe the legacy deck pointer so no fallback
// path can reload the crasher, and suppress auto-restore until the user
// deliberately opens a title from the Library.
async function enterSafeBoot(reason, crashed) {
  debugLog(`⚠️ SAFE BOOT engaged — ${reason}`);
  // We've recovered: clear the crash marker, wipe the legacy deck pointer so
  // no fallback path reloads the crasher, and suppress auto-restore until the
  // user deliberately opens a title from the Library.
  await _writeInProgress('0');
  await _guardPrefRemove(PERSISTENCE_KEYS.FILE_URI);
  await _guardPrefRemove(PERSISTENCE_KEYS.FILE_NAME);
  await _guardPrefRemove(PERSISTENCE_KEYS.CARD_INDEX);
  await _guardPrefRemove(PERSISTENCE_KEYS.STORED_FILE_PATH);
  await _guardPrefSet(AUTORESTORE_SUPPRESSED_KEY, '1');
  // If a REAL crash triggered this safe boot, quarantine the most-recently
  // opened deck Title (the culprit). Clearing only the legacy prefs isn't
  // enough — autoRestoreFromTitles would faithfully rebuild that pointer from
  // the surviving Title and loop us again. Quarantine blocks that rebuild
  // until the user deliberately re-opens the title.
  if (crashed) {
    try {
      const titles = (await window.titleStore?.list?.()) || [];
      const culprit = titles
        .filter(t => t?.attachments?.deck)
        .sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0))[0];
      if (culprit) { _addQuarantine(culprit.id); debugLog(`Quarantined likely crasher: ${culprit.id} (${culprit.name})`); }
    } catch (e) {}
  }
  const deckEl = document.getElementById('deckName');
  if (deckEl) { deckEl.textContent = 'No file chosen'; deckEl.className = 'file-name'; }
  // (crash-recovery toast removed per user request — it fired on ordinary cold
  // starts and read as alarming; safe-boot still quarantines the crasher silently.)
}

// Called by loadDeckFromFile around the heavy load. start() arms the crash
// marker (await it so the flag is persisted BEFORE the risky load); done()
// disarms it once the deck is usable or failed gracefully.
function markDeckLoadStart() { return _writeInProgress('1'); }
function markDeckLoadDone()  { _writeInProgress('0'); }

// Manual title opens are deliberate, so they clear the suppression set by a
// prior safe boot AND lift the quarantine on the opened title (the user is
// explicitly choosing to retry it), re-enabling auto-restore next launch.
window.clearAutoRestoreSuppression = function (titleId) {
  _guardPrefSet(AUTORESTORE_SUPPRESSED_KEY, '0');
  if (titleId) _removeQuarantine(titleId);
};

// The Anki database engine, loaded with the first Anki deck (most launches
// never need it).
let _sqlReady = null;
function ensureSql() {
  if (!_sqlReady) {
    _sqlReady = initSqlJs({ locateFile: () => "sql-wasm.wasm" }).then((S) => (window.SQL = S));
    _sqlReady.catch(() => { _sqlReady = null; });   // let the next deck try again
  }
  return _sqlReady;
}

async function init() {
  debugLog("🚀 App.js initialization started");

  // Initialize Capacitor plugins first
  window.bootMark?.('init');
  const capacitorReady = await initCapacitorPlugins();
  window.bootMark?.('plugins');
  debugLog(`Capacitor initialization result: ${capacitorReady}`);

  // Boot-crash guard FIRST: if the previous launch started but never reached
  // a stable state (a deck/title crashed during restore), skip auto-restore
  // this launch so we don't re-trigger the same crash and trap the user.
  const boot = await evaluateBootGuard();
  window.bootMark?.('guard');

  // Title-based auto-restore — preferred entry point. Picks the
  // most-recently-opened Title and either (a) bypasses legacy deck restore
  // entirely for deck-less Titles (SRT-cards / EPUB-only), or (b) mirrors
  // the deck attachment into the legacy keys so the existing flow restores
  // the same deck loadDeckState already knows how to handle.
  let titleLoaded = false;
  let restored = false;
  if (boot.safe) {
    await enterSafeBoot(boot.reason, boot.crashed);
  } else {
    titleLoaded = await autoRestoreFromTitles();
    debugLog(`Title-based restore: ${titleLoaded}`);
    restored = titleLoaded;
    if (!titleLoaded) {
      debugLog("Attempting legacy deck restore...");
      restored = await loadDeckState();
      debugLog(`Legacy deck restore: ${restored}`);
    }
  }
  // FIRST RUN / EMPTY LIBRARY: with nothing to restore the shell used to sit
  // on an empty Card view — a black screen with no way forward that App Review
  // rejected as "loaded to a blank screen". Open the Library instead, where
  // adding the first title starts. Runs on a safe boot too: a fresh install's
  // FIRST launch is always a safe boot (crash-guard "installed" check).
  if (!restored) {
    setTimeout(async () => {
      try {
        if (window.allNotes && window.allNotes.length) return;
        if (window._activeTitleId) return;
        const titles = (await window.titleStore?.list?.()) || [];
        if (titles.length) return;
        if (typeof window.openLibrary === 'function') window.openLibrary();
      } catch (e) { debugLog('[firstRun] open library failed: ' + (e?.message || e)); }
    }, 600);
  }
  // (Vision boot-trace toast removed after diagnosis: the failure was the
  // FILE_URI store mismatch fixed in tryAutoRestoreFile — kvTrace lines still
  // accumulate silently in window._kvTrace for future debugging.)
  const _isVisionBoot = (() => { try { return localStorage.getItem('KADOKI_IS_VISION') === '1'; } catch (_) { return false; } })();
  // visionOS fallback: the legacy restore chain can come up empty there (the
  // Filesystem plugin is excluded from the xros build, which flips every
  // isCapacitorEnvironment() branch) even though a Library tap loads the very
  // same title fine. So when NOTHING restored, run that proven path
  // automatically — the same function the Library tap calls. Delayed so the
  // inline-script world (loadTitleFromLibrary, titleStore) has settled.
  if (_isVisionBoot && !restored && !boot.safe) {
    setTimeout(async () => {
      try {
        if (window.allNotes && window.allNotes.length) return;   // something loaded after all
        const titles = (await window.titleStore?.list?.()) || [];
        const t = titles
          .filter(x => x && !x.cloudOnly && x.attachments &&
                       (x.attachments.deck || x.attachments.audiobook || x.attachments.epub))
          .filter(x => !(window.isDeckQuarantined && window.isDeckQuarantined(x.id)))
          .sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0))[0];
        if (t && typeof window.loadTitleFromLibrary === 'function') {
          debugLog('[visionBoot] restore chain empty — opening via library path: ' + t.name);
          window.loadTitleFromLibrary(t);
        }
      } catch (e) { debugLog('[visionBoot] fallback failed: ' + (e?.message || e)); }
    }, 900);
  }

  // Boot content has SETTLED (auto-restore + any deck/card render are done).
  // Signal the shell's mode-restore to switch into the last-used mode NOW —
  // strictly AFTER the card render, so the deck-default render and the 800ms
  // DOM-resync can't flip it back to card. (Firing earlier, on _activeTitleId
  // alone, switched into read before the card painted and got reset to card.)
  window._bootContentReady = true;
  window._bootHoldAudio = false;
  window.dispatchEvent(new CustomEvent('kai:boot-content'));
  window.bootMark?.('content');

  // Set up enhanced file input with URI capture and validation
  debugLog("Setting up file input with validation...");
  await setupFileInputWithUriCapture();
  debugLog("✅ File input setup completed");

  // Set up file picker
  const fileInput = document.getElementById('apkgFile');
  const label = fileInput.previousElementSibling;
  
  label.addEventListener('click', async (e) => {
    e.preventDefault();
    debugLog("📁 File picker label clicked - opening file picker");
    openFilePicker();
  });
  
  // Test that file input validation variables are accessible
  debugLog("🧪 Testing validation setup:");
  debugLog(`window.pendingCardIndex: ${window.pendingCardIndex}`);
  debugLog(`window.expectedDeckName: ${window.expectedDeckName}`);
  
  document.getElementById('cardContainer').addEventListener('dblclick', (e) => {
    const img = document.querySelector(".card-image");
    if (img && img.contains(e.target)) {
      const card = allNotes[currentCardIndex];
      navigator.clipboard.writeText(card.expression).then(() => {
        showToast('✓ ' + window.i18n.t('ap.copied_clipboard', 'Copied to clipboard'));
      }).catch(err => {
        debugLog(`Clipboard error: ${err.message}`);
      });
    }
  });

  setupSwipe();
  debugLog("✅ App.js initialization completed");
}

// Add periodic state saving (every 30 seconds)
setInterval(() => {
  if (allNotes && allNotes.length > 0) {
    saveDeckState();
  }
}, 30000);

// Save state when page is about to unload
window.addEventListener('beforeunload', () => {
  if (allNotes && allNotes.length > 0) {
    saveDeckState();
  }
});

window.onload = init;

// NOTE: the native splash is no longer hidden here at parse-time — that
// revealed the un-settled WebView too early (card-then-read flash). The boot
// cover in index.html now hands the splash off to itself after first paint and
// stays up until revealApp() (mode + position restored). See index.html.

// Make functions accessible to other scripts
window.displayCard = displayCard;

// Flush stale cards on a title switch. A title opened straight into READ mode
// skips the card render (skipCardDisplay) to avoid a font/color flash, so the
// #cardContainer keeps the PREVIOUS title's card until something re-renders.
// syncCardToCurrentCue early-returns when the mapped card index happens to match
// the new title's restored index, so it can't be relied on. This forces a fresh
// displayCard whenever the card view is showing a different title than the active
// one. Called on every entry into card mode (shell.js). No-op when already fresh.
window.ensureCardRenderedForActiveTitle = function () {
  try {
    if (!Array.isArray(window.allNotes) || window.allNotes.length === 0) {
      // Self-heal for auto-transcribed titles: if the card build silently
      // failed at title open (transient stat/cache miss → 0-cue snapshot),
      // the CARD tab would stay blank forever — no merge event retries it
      // while transcription is idle. Retry the full load ONCE per title on
      // card entry.
      const tid = window._activeTitleId;
      if (tid && window.autoTranscribe && window.titleStore && window._autoCardHealTried !== tid) {
        window._autoCardHealTried = tid;
        (async () => {
          try {
            const t = (await window.titleStore.list()).find(x => x.id === tid);
            const a = (t && t.attachments) || {};
            if (t && a.audiobook && typeof window.loadTitleAsSrtCards === 'function' &&
                (a.srt || await window.autoTranscribe.available())) {
              debugLog('[autoCards] blank card view — retrying loadTitleAsSrtCards');
              if (window._activeTitleId !== tid) return;
              // Never let the rebuilt card move or start the audio.
              window._skipNextCardAudioRestart = true;
              const ok = await window.loadTitleAsSrtCards(t, !document.body.classList.contains('mode-card'), { keepAudio: true });
              debugLog('[autoCards] self-heal reload → ' + ok);
              if (ok && typeof window.refreshTabAvailability === 'function') window.refreshTabAvailability();
            }
          } catch (e) { debugLog('[autoCards] self-heal failed: ' + (e?.message || e)); }
        })();
      }
      return;
    }
    if (window._activeTitleId == null) return;                       // unknown title — leave as-is
    // Also re-render when the DOM page no longer contains the active cue, not
    // only on a title change. persistReadCue (reading past a page boundary in
    // read mode) advances currentCardIndex WITHOUT rendering a card, so a paused
    // read→card re-entry could otherwise leave the stale page on screen with the
    // wrong line highlighted (displayCard is now the sole highlight driver).
    // displayCard is cheap when nothing moved (fast path). [review P2]
    const _srt = !!window.allNotes[0]?.isSrtCard;
    // Replace a hidden-open ESTIMATED line budget with a measured one now that
    // the card view is actually visible (title opened straight into audio mode
    // → budget was estimated → pages could over/under-fill). No-op when the
    // budget is unchanged (the refit's own guard).
    if (_srt) { try { window._refitSrtCardsForLayout?.(); } catch (_) {} }
    // MODE ENTRY MUST NEVER MOVE AUDIO (never-lose-place). displayCard's
    // seek/play branches are for swipes; entering the card tab is passive.
    // While the audiobook is playing, additionally adopt the card at the
    // LIVE playhead — read mode only syncs the card index on debounced
    // saves, and a stale index here used to seek the audio backward (even
    // to 0:00) on a read→card tab switch, resetting the listening place.
    if (_srt) {
      if (window._bgPlaying && Number.isFinite(window._lastBgPosMs) &&
          window._lastBgPosAt && (Date.now() - window._lastBgPosAt) < 15000) {
        const pos = window._lastBgPosMs;
        let idx = Math.max(0, Math.min(window.allNotes.length - 1, window.currentCardIndex || 0));
        while (idx + 1 < window.allNotes.length && (window.allNotes[idx + 1].audiobookStartMs || 0) <= pos) idx++;
        while (idx > 0 && (window.allNotes[idx].audiobookStartMs || 0) > pos + 1) idx--;
        if (idx !== window.currentCardIndex && typeof updateCardIndex === 'function') {
          window._skipNextCardAudioRestart = true;
          updateCardIndex(idx);
          return;   // updateCardIndex rendered the card (silently)
        }
      }
      window._skipNextCardAudioRestart = true;
    }
    const _pageMismatch = _srt && window._srtCueToPage &&
      window.currentCardIndex < window._srtCueToPage.length &&
      window._srtCueToPage[window.currentCardIndex] !== window._lastRenderedPageIdx;
    if (window._cardRenderedTitleId === window._activeTitleId && !_pageMismatch) {
      window._skipNextCardAudioRestart = false;   // nothing rendered — don't leave a stale one-shot armed
      return; // already fresh
    }
    if (typeof window.displayCard === 'function') window.displayCard();
  } catch (_) {}
};
window.goToPreviousCard = goToPreviousCard;
window.goToNextCard = goToNextCard;
window.updateCardIndex = updateCardIndex;

// Fully release the card-mode Audio element. Used when audiobook mode takes
// over so the card's audio (and its ended → auto-advance listener) can't
// double-play over the audiobook.
window.stopCardAudio = function () {
  if (currentAudio) {
    const _old = currentAudio;
    _old._kRetired = true;
    currentAudio = null;
    window.kadokiElFade.pause(_old, () => { try { _old.src = ''; } catch (e) {} });
  }
};

// Persist the reading location for SRT-cards titles (where card index === cue
// index): as the user reads in read mode, keep the card synced + save the
// position so a relaunch restores the last-read line, not a stale spot. Only
// applies to SRT-cards titles; deck/epub titles use the per-book scrollLeft.
window.persistReadCue = function (cueIdx) {
  if (!Number.isFinite(cueIdx) || cueIdx < 0) return;
  if (window._positionSaveBlocked && window._positionSaveBlocked()) return;   // never write the prior title's cue mid-switch
  if (!(allNotes && allNotes.length && allNotes[0]?.isSrtCard)) return;
  // cueIdx is a CUE index. With combined cards one card holds many cues
  // (window._srtCueToCard), so the bound is the CUE count (NOT allNotes.length,
  // which is the smaller card count — bounding against it dropped deep reads and
  // lost the place). Map cue→card for the in-memory card index; SAVE in cue space.
  const map = window._srtCueToCard;
  const cueCount = map ? map.length : allNotes.length;
  if (cueIdx >= cueCount) return;
  currentCardIndex = map ? map[cueIdx] : cueIdx;   // keep the card synced to reading
  window.currentCardIndex = currentCardIndex;
  if (window._activeTitleId && window.titleStore?.setCardIndex) {
    window.titleStore.setCardIndex(window._activeTitleId, cueIdx, window._srtAnchorMsFor(cueIdx)).catch(() => {});
  }
};

// Jump the loaded audiobook to the previous/next subtitle cue — used by the
// lock-screen prev/next-track (⏮⏭) buttons. The audiobook is already loaded
// while in audio mode, so a plain seek is enough; the position events repaint
// the cue text + waveform.
window.lockScreenCueJump = async function (dir) {
  const cues = (window.pagedCues?.length ? window.pagedCues : window.__abCues) || [];
  const bg = window.Capacitor?.Plugins?.BackgroundAudio;
  if (!cues.length || !bg) return;
  // Derive the current cue from the LIVE native playhead. _lastAudioCueIdx is
  // a shared cursor that reader scrolling / reader entry / card renders all
  // overwrite WITHOUT moving the audio — so lock-screen ⏮⏭ used to navigate
  // relative to the READ spot (possibly far from what's playing). The cursor
  // remains only the fallback when native state is unavailable.
  let cur = -1;
  try {
    const s = await bg.getState();
    const pos = Number(s?.positionMs);
    if (s && (s.ready || pos > 0) && Number.isFinite(pos) && pos >= 0) {
      let lo = 0, hi = cues.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if ((cues[mid].startMs ?? 0) <= pos) lo = mid; else hi = mid - 1;
      }
      cur = lo;
    }
  } catch (_) {}
  if (cur < 0 && Number.isFinite(window._lastAudioCueIdx) && window._lastAudioCueTitleId === window._activeTitleId) cur = window._lastAudioCueIdx;
  // Playhead unknown → STAY PUT. Never coerce to 0 and seek the book start:
  // the lock-screen ⏮⏭ used to jump to the very beginning when the cursor was
  // -1/NaN. prev/next only navigates relative to a real, known playhead.
  if (!Number.isFinite(cur) || cur < 0) return;
  const target = Math.max(0, Math.min(cues.length - 1, cur + dir));
  const cue = cues[target];
  if (!cue || !Number.isFinite(cue.startMs)) return;
  window._lastAudioCueIdx = target; window._lastAudioCueTitleId = window._activeTitleId;
  window._audioStatsSeekTs = Date.now();   // jumped-over span wasn't heard — stats anchor, don't credit
  const ms = Math.max(0, Math.round(cue.startMs) - (window.AUDIO_START_OFFSET_MS || 0));
  try { bg.seek({ ms, fadeMs: 40 }); } catch (_) {}   // brief fade so the jump doesn't click
};

// Drop any loaded cards + card audio WITHOUT tearing down the dictionary,
// media cache, or other subsystems (unlike cleanupMemory). Used when a
// deck-less title (EPUB-only / audio-only) becomes active so CARD mode
// doesn't keep showing — or reload — the previous title's cards.
// Drop the transient, cross-title position/stats state when a NEW title loads,
// so the new book restores its OWN saved position instead of inheriting the
// previous book's playhead (e.g. opening book B and jumping to book A's 2%) and
// so the read char counter re-anchors per book instead of jumping.
// ── Title-switch contamination guard ───────────────────────────────────────
// _activeTitleId flips to the INCOMING title at the very start of a title switch
// (index.html loadTitleFromLibrary), but the incoming book's content (allNotes /
// paged chunks / loaded audio) only goes live a few seconds later, after it's
// parsed/indexed. In that window the live position globals still belong to the
// OUTGOING title while _activeTitleId already names the incoming one — so any
// per-title position SAVE fired then writes the old book's spot under the new
// book's id (and the reverse on the way back). That is the cross-title place
// contamination.
//
// _loadedContentTitleId names the title whose content is ACTUALLY live right now.
// It is stamped ONLY where content goes live (displayCard, the SRT-cards load,
// the paged reader, the audio cue cursor). _positionSaveBlocked() reports whether
// it's unsafe to write a per-title position: blocked when a switch is in flight,
// or when we KNOW the live content belongs to a different title than
// _activeTitleId. Fail-OPEN when unknown (null = cold boot) so first-ever saves
// still land. Works for existing titles too — the guard is at save time and
// depends on nothing stored.
if (typeof window._loadedContentTitleId === 'undefined') window._loadedContentTitleId = null;
window._positionSaveBlocked = function () {
  if (window._titleSwitchInFlight) return true;
  if (window._clipPreview) return true;   // the player is auditioning a clip, not at the user's place
  const c = window._loadedContentTitleId;
  return c != null && c !== window._activeTitleId;
};

function resetCrossTitlePositionState(opts) {
  window._lastAudioCueIdx = -1;
  window._lastAudioCueTitleId = null;
  window._lastAudioCueIdxForStats = -1;
  // Audio-stats continuity baseline (playhead vs wall-clock). Clearing these
  // forces the first cue advance of the new title to re-anchor without
  // crediting, so a title switch can never dump a cross-title span.
  window._audioStatsLastWallMs = 0;
  window._audioStatsLastPosMs = -1;
  // Reentry-dialog divergence state is PER-TITLE. If it survives a title
  // load, opening a brand-new title re-shows the "prior card N vs new card M"
  // dialog using the previous title's stale prior-position — which is exactly
  // the "dialog on fresh title open" bug. A new title has no audio↔cursor
  // divergence, so clear all of it here.
  window._audioPositionUnresolved = false;
  window._priorCardIdx = null;
  window._priorCardIdxAtMs = 0;
  window._priorReaderCursorIdx = null;
  window._priorReaderCursorAtMs = 0;
  window._reentryDismissedByTab = false;
  // Drop the PREVIOUS title's loaded audio + its stale source paths. Without
  // this, after switching titles the BackgroundAudio plugin still holds the old
  // title's file (state.ready === true) and read-mode/audio PLAY RESUMED it —
  // the "plays the old title's audio" bug. The next play then does a fresh
  // bg.play with the new title's path (resolved via _pagedAudioPath).
  // Launch restore of a listening title: if iOS reloaded only the page, native
  // may still be playing this very book — it holds on and the restore takes the
  // player over as it is, instead of a stop and a restart.
  const hold = !!window._bootHoldAudio;
  window._bootHoldAudio = false;
  // Rebuilding the cards of the title already open (opening the Timeline does
  // that) must leave its loaded, possibly playing, book alone.
  if (opts?.keepAudio) return;
  try { window.Capacitor?.Plugins?.BackgroundAudio?.stop?.(hold ? { bootHold: true } : {}); } catch (e) {}
  window._pagedAudioPath = null;
  // The position mirror belongs to the OLD title now. A scrub that started
  // before the new audio was ready anchored on it and parked the new title at
  // the old title's playhead (PLACE-LOSS 2026-11-07, Duo fold switch).
  window._lastBgPosMs = NaN;
  window._lastBgPosTitle = null;
  window._currentReadingAudiobookPath = null;
  window._audiobookSrcPath = null;
  window._bgPlaying = false;
  // Drop the previous title's dict lookup context (sentence + cue audio path +
  // cueStartMs). Without this, opening an EPUB-only title and looking up a word
  // inherited the prior audio title's cue audio → the dict popup wrongly showed
  // the "Set playhead" section. Re-set fresh by the next lookup.
  window.lookupContext = null;
  try { window.stats?.rebaselineRead?.(); } catch (e) {}
}

window.clearLoadedCardsAndAudio = function () {
  resetCrossTitlePositionState();
  try {
    if (typeof backgroundProcessor === 'object' && backgroundProcessor) {
      backgroundProcessor.stop = true;
    }
  } catch (e) {}
  allNotes = [];
  window.allNotes = allNotes;
  currentCardIndex = 0;
  try { viewedNotes.clear(); } catch (e) {}
  isLoadingComplete = false;
  totalNotesExpected = 0;
  notesProcessed = 0;
  if (typeof window.stopCardAudio === 'function') window.stopCardAudio();
  if (typeof window.invalidateAbContext === 'function') window.invalidateAbContext();
  const cc = document.getElementById('cardContainer');
  if (cc) cc.innerHTML = '';
  try { updateProgressBar(); } catch (e) {}
};

// =====================================================================
// SRT-derived card engine: when a Title has no Anki deck but DOES have an
// audiobook + SRT, build synthetic notes from the SRT cues. Each "card" is
// one cue; audio is played as a segment of the audiobook via the
// BackgroundAudio plugin (seek to startMs, stop when position >= endMs).
// =====================================================================

let _srtCardEndMs = 0;
let _srtEndListenerAttached = false;
window._bgPlaying = false;

function _ensureBgListenersForSrtCards() {
  if (_srtEndListenerAttached) return;
  const bg = window.Capacitor?.Plugins?.BackgroundAudio;
  if (!bg) return;
  _srtEndListenerAttached = true;
  bg.addListener('state', (d) => {
    const _wasPlaying = !!window._bgPlaying;
    window._bgPlaying = !!d.playing;
    // Native tags playback started remotely (lock screen / AirPods / watch);
    // it clears when playback is started from the app. Speed follows it.
    if (typeof d.remote === 'boolean' && d.remote !== !!window._remoteListen) {
      window._remoteListen = d.remote;
      try { window.applyActivePlaybackRate(); } catch (_) {}
    }
    // DELIBERATE-PAUSE MARK (never-lose-place). Read-mode PLAY re-resolves a
    // start position and distrusts a playhead more than VIS_TOL_MS from the
    // top of the page on screen — but a full page of vertical text is often
    // MORE than that much audio, so pausing mid-page and pressing play
    // restarted at the top of the page. Remember where playback actually
    // stopped (and which page was showing); the resume path trusts that.
    if (_wasPlaying && !d.playing) {
      // Speed drift is a reward for uninterrupted listening — stopping ends
      // it, so the next start is at the speed the user actually chose.
      try { window.speedDrift?.reset('pause'); } catch (_) {}
      try {
        bg.getState().then((s) => {
          if (!s || !Number.isFinite(s.positionMs) || s.positionMs <= 0) return;
          let vis = null;
          try { const v = window._pagedVisibleCueStartMs?.(); if (Number.isFinite(v)) vis = v; } catch (_) {}
          window._readPauseMark = { ms: s.positionMs, visMs: vis, ts: Date.now() };
        }).catch(() => {});
      } catch (_) {}
    }
    // Card waveform: the draggable bounds show only when STOPPED. Re-render the
    // editor on every play/pause from THIS persistent listener (set _bgPlaying
    // first, above, so render() reads the correct state). The editor's own
    // state listener is attached async per re-show and can miss a pause that
    // lands right after a card advance — which is why the bounds didn't appear.
    if (document.body.classList.contains('mode-card')) {
      try { window.waveform?.renderNow?.(); } catch (_) {}
    }
    // Strip refresh on play/pause only matters in AUDIO mode (where
    // the strip shows mm:ss / mm:ss). In read mode, the user wants
    // the scroll-derived character position; in card mode, card N/M.
    // Letting this fire in those modes was racing the scroll/card
    // handlers and overwriting their output with the audio cue's
    // chunk char-offset (or '—' when the cue index was stale),
    // producing the dash-flicker the user reported.
    if (document.body.classList.contains('mode-audio')) {
      try { window.pagedUpdateProgressForCue?.(window._lastAudioCueIdx ?? -1); } catch (_) {}
    }
  });
  // Prime the play-state mirror from truth. When these listeners attach
  // MID-playback (auto-transcribed titles bootstrap their cards after audio
  // already started), the transition-only 'state' event has long fired and
  // window._bgPlaying would stay false — dead card-waveform playhead, and
  // displayCard taking the restart branch instead of the seek branch.
  try {
    bg.getState?.().then?.((s) => {
      if (s && typeof s.playing === 'boolean') window._bgPlaying = s.playing;
    }).catch?.(() => {});
  } catch (_) {}
  // Lock screen / Control Center remote commands. The audiobook is the ONLY
  // content the lock screen ever controls (card SRT clips are just segments of
  // the same audiobook file). A remote "play" resumes IN PLACE — the app never
  // changes mode on its own; stats.js attributes hidden read/card listening to
  // audio without a mode switch.
  bg.addListener('remoteCommand', (d) => {
    const action = d?.action;
    // Staleness guard: on iOS, lock-screen commands fired while the WebView is
    // suspended queue up and REPLAY on foreground — possibly minutes later,
    // when acting on them would yank a long-running playback (a stale prevCue
    // = a big backward seek). Native stamps `ts` (epoch ms, same device
    // clock); drop anything older than a few seconds. Commands without ts
    // (older native build) pass through unchanged.
    const ts = Number(d?.ts);
    if (Number.isFinite(ts) && ts > 0 && Date.now() - ts > 5000) {
      debugLog(`[remote] dropping stale '${action}' (${Math.round((Date.now() - ts) / 1000)}s old)`);
      return;
    }
    if (action === 'play') {
      // Disarm the SRT-card end-boundary auto-pause IMMEDIATELY (synchronously)
      // so the ~150ms position events can't pause the audio the lock screen
      // just resumed at the current card's end.
      _srtCardEndMs = 0;
      // (2026-09-13) No mode switch. Switching to audio here also persisted Audio
      // as the title's mode, so a lock-screen / Bluetooth play from Read made the
      // next launch reopen in Audio. Native already resumed playback in place.
    } else if (action === 'nextCue' || action === 'prevCue') {
      try { window.lockScreenCueJump?.(action === 'nextCue' ? 1 : -1); } catch (_) {}
    }
  });
  // Lock-screen title + cover follow the audio FILE: native drops them the
  // moment a different file loads and asks for that file's. Answer with the
  // title that owns the file (the active one, unless its audiobook clearly
  // isn't this file), so a title switched in Read / Card mode and then played
  // — from the app or the lock screen — never shows the previous cover.
  bg.addListener('metadataNeeded', async (d) => {
    const url = String(d?.url || '');
    if (!url) return;
    const base = (p) => { try { return decodeURIComponent(String(p || '').split('/').pop()); } catch (_) { return String(p || '').split('/').pop(); } };
    const want = base(url);
    const owns = (t) => {
      const a = t?.attachments?.audiobook;
      if (a && base(a.cachePath) === want) return true;
      return Array.isArray(t?.attachments?.series) && t.attachments.series.some(e => base(e?.cachePath || e?.path) === want);
    };
    try {
      const ts = window.titleStore;
      if (!ts) return;
      let t = window._activeTitleId ? await ts.get(window._activeTitleId) : null;
      if (!t || (t.attachments?.audiobook && !owns(t))) {
        const all = (await ts.list?.()) || [];
        t = all.find(owns) || t;
      }
      if (!t) return;
      const name = t.attachments?.audiobook?.name || t.name || 'Audiobook';
      await bg.setMetadata({ url, title: name, subtitle: '', artwork: t.attachments?.cover?.dataUri || '' });
    } catch (_) {}
  });
  bg.addListener('position', (d) => {
    // Staleness guard (same rationale as remoteCommand above): position events
    // emitted while the WebView is suspended queue in the bridge and REPLAY in
    // a burst on foreground. Each replayed event carries a progressively later
    // (but stale) playhead, and the auto-advance below walked the card through
    // the whole backlog one page-rebuild at a time — the "scrolling ~2 pages
    // per second for 20s" bug after a phone call. Drop anything older than a
    // few seconds; the live ~150ms poll repopulates immediately. Events
    // without ts (older native build) pass through unchanged.
    const _ts = Number(d?.ts);
    if (Number.isFinite(_ts) && _ts > 0 && Date.now() - _ts > 3000) return;
    // Live playhead mirror for synchronous consumers (card-mode ENTRY adopts
    // the playing position instead of trusting a stale card index).
    window._lastBgPosMs = d.positionMs || 0;
    window._lastBgPosTitle = window._activeTitleId;   // whose playhead this is (scrub anchors check it)
    window._lastBgPosAt = Date.now();
    // Same constraint as the state handler — only repaint the strip
    // in audio mode, never while the page is hidden (screen off: the strip
    // isn't visible; the first foreground tick repaints). ~3 Hz throttle.
    const now = Date.now();
    if (!document.hidden &&
        document.body.classList.contains('mode-audio') &&
        (!window._lastStripUpdateAt || (now - window._lastStripUpdateAt) > 300)) {
      window._lastStripUpdateAt = now;
      try { window.pagedUpdateProgressForCue?.(window._lastAudioCueIdx ?? -1); } catch (_) {}
    }
    // Paged card mode: the orange highlight is driven by currentCardIndex (the
    // active cue), which the auto-advance below keeps synced to the playhead via
    // updateCardIndex → displayCard (fast path = move highlight). No separate
    // playhead-driven highlight here (it would double-drive + drift across the
    // inter-cue silence).
    // Continuous play-through (card mode, PLAY pressed): the audiobook flows
    // past cue boundaries — including the silences between sentences — and we
    // advance the DISPLAYED card to track the playhead WITHOUT restarting audio
    // (silent display), so it listens straight through like audio mode.
    // Advance the displayed card to follow the playhead whenever the transport
    // is flowing through cards (i.e. NOT armed to stop at a card end). Gating on
    // !_srtCardEndMs alone (not also window.audioAutoAdvance) fixes the bug where,
    // after a manual swipe-ahead in continuous mode, _srtCardEndMs was 0 but
    // audioAutoAdvance was false → audio kept playing but the card never advanced.
    if (!_srtCardEndMs &&
        document.body.classList.contains('mode-card') &&
        Array.isArray(allNotes) && allNotes.length && allNotes[0]?.isSrtCard) {
      const pos = d.positionMs || 0;
      let idx = currentCardIndex;
      while (idx + 1 < allNotes.length && (allNotes[idx + 1].audiobookStartMs || 0) <= pos) idx++;
      while (idx > 0 && (allNotes[idx].audiobookStartMs || 0) > pos + 1) idx--;
      // document.hidden: nobody sees the card DOM while backgrounded — skip
      // updateCardIndex/displayCard (battery: no page rebuilds screen-off) but
      // KEEP the durable cue anchor tracking the background listen: the
      // cold-boot restore reads title.lastCardIndex and has no native floor,
      // so freezing it for a whole background listen would reopen at the
      // screen-off card (and playing from there = a backward seek). On
      // foreground, the visibilitychange card re-sync (or the first live
      // event while playing) walks the DOM to the playhead in one call.
      if (document.hidden) {
        if (idx !== currentCardIndex) {
          const _nowP = Date.now();
          if (!window._lastCardPersistAt || (_nowP - window._lastCardPersistAt) >= 1200) {
            window._lastCardPersistAt = _nowP;
            if (window._activeTitleId && window.titleStore?.setCardIndex &&
                !(window._positionSaveBlocked && window._positionSaveBlocked())) {
              const _anchor = window._srtCardToCueAnchor(idx);
              window.titleStore.setCardIndex(window._activeTitleId, _anchor, window._srtAnchorMsFor(_anchor)).catch(() => {});
            }
          }
        }
        return;
      }
      // Post-swipe guard (relation-based, ported from read-mode _readerCueHlGuarded):
      // a swipe seeks to target.start − AUDIO_START_OFFSET_MS, so a BACKWARD swipe
      // lands inside the PREVIOUS (target−1 = "two-back") cue. The old exact-equality
      // release zeroed the latch the first time idx===target, then a lagging event
      // reporting idx=target−1 (the 150ms lead-in) leaked through and briefly painted
      // the two-back cue. Suppress by RELATION across the whole window: before the
      // playhead first reaches the target, hold EITHER side (a stale idx>target can't
      // yank the card forward; the lead-in idx<target can't flash backward); AFTER
      // arrival, keep blocking only the lead-in (idx<target) while genuine forward
      // progress passes. Failsafe deadline so a dropped seek can't freeze advance.
      if (window._cardAdvanceGuardUntil > 0) {
        if (Date.now() > window._cardAdvanceGuardUntil) {
          window._cardAdvanceGuardUntil = 0;
          window._cardAdvanceReached = false;
        } else if (idx === window._cardAdvanceTargetIdx) {
          window._cardAdvanceReached = true;          // playhead reached the swiped-to cue
          // fall through (idx === currentCardIndex here → updateCardIndex no-ops)
        } else if (!window._cardAdvanceReached || idx < window._cardAdvanceTargetIdx) {
          return;                                     // hold: pre-arrival (either side) or post-arrival lead-in (two-back)
        }
        // else: reached && idx > target → genuine forward advance; fall through.
      }
      if (idx !== currentCardIndex && typeof updateCardIndex === 'function') {
        window._skipNextCardAudioRestart = true; // update the card UI, keep audio flowing
        updateCardIndex(idx);
      }
      return;
    }
    if (!_srtCardEndMs) return;
    // Single-clip playback (paused → navigate to a card): stop at the cue's
    // end. In read or audio mode the user expects audio to flow past cues.
    if (!document.body.classList.contains('mode-card')) return;
    if ((d.positionMs || 0) >= _srtCardEndMs - 50) {
      _srtCardEndMs = 0; // disarm
      try { bg.pause(); } catch (e) {}
    }
  });
}
// The play-state mirror (window._bgPlaying), the playhead mirror and the
// lock-screen handlers live in these listeners, and every title needs them —
// not only one whose subtitle cards were built. An EPUB + audiobook title that
// shows only READ / AUDIO never builds cards, so the play button and the timer
// sat on a stale "paused" while audio played. Attach at boot.
(function attachBgListenersAtBoot(tries) {
  if (_srtEndListenerAttached) return;
  if (window.Capacitor?.Plugins?.BackgroundAudio) { _ensureBgListenersForSrtCards(); return; }
  if (tries > 0) setTimeout(() => attachBgListenersAtBoot(tries - 1), 250);
})(40);

// ---------------------------------------------------------------------------
// Screen-fit card sizing. The combine grouper packs subtitles until a card
// would exceed the rendered LINES that fit on screen (not an arbitrary char
// count — many short one-line sentences eat vertical space without many chars).
// The budget derives from the viewport + the card font size + the 92% text
// width, so cards never need scrolling unless a SINGLE subtitle is genuinely
// longer than the screen. Recomputed on title-open + orientation/font change.
// ---------------------------------------------------------------------------
window.computeCardLineBudget = function () {
  try {
    const root = document.documentElement;
    const rootPx = parseFloat(getComputedStyle(root).fontSize) || 16;
    let fontPx = 1.875 * rootPx;
    const fsVar = (getComputedStyle(root).getPropertyValue('--font-size-card') || '').trim();
    if (fsVar) {
      const n = parseFloat(fsVar);
      if (Number.isFinite(n)) fontPx = /px$/.test(fsVar) ? n : n * rootPx;  // rem/em/bare → ×root
    }
    if (!Number.isFinite(fontPx) || fontPx < 8) fontPx = 1.875 * rootPx;
    const vw = window.innerWidth || 390, vh = window.innerHeight || 700;
    const lineH = fontPx * 1.5;                                   // .combo line-height
    const textW = Math.max(40, vw * 0.92 - 40);                   // 92% width − 2×20px padding
    const charsPerLine = Math.max(6, Math.floor(textW / (fontPx * 0.98)));  // CJK full-width advance

    // Vertical space for the subtitle text = top of the box → top of the bottom
    // bar (waveform + button row). Measure it off a card already on screen
    // (most accurate, device-exact); else estimate.
    let availH = 0;
    const sub = document.querySelector('#cardContainer .subtitle-text');
    // Measure to the boundary BELOW the subtitle = the waveform when it's showing,
    // else the button row (waveform pref off → display:none → offsetParent null) —
    // the same boundary pick _positionCardNextSub uses. This sizes the page to the
    // ACTUAL available height whether or not the waveform is visible, so a page
    // never overflows into the waveform when it's shown (the reported bug).
    const wf = document.getElementById('srtCardWaveform');
    const row = document.getElementById('cardBtnRow');
    const waveOff = document.body.classList.contains('pref-card-waveform-off');
    let boundaryTop = 0;
    // Only treat the waveform as the boundary when it has REAL height. offsetParent
    // alone is fooled by a freshly-shown-but-EMPTY (height≈0, margin-top:auto →
    // bottom-pinned) waveform right after toggling the pref ON, which would size
    // pages as if no waveform existed and then let a page overflow it once it
    // actually renders (the reported "cues overwrite the waveform" bug). [review P3]
    if (wf && wf.offsetParent !== null && wf.getBoundingClientRect().height > 20) {
      boundaryTop = wf.getBoundingClientRect().top;
    } else if (waveOff && row && row.offsetParent !== null) {
      boundaryTop = row.getBoundingClientRect().top;
    }
    // (waveform ON but not yet laid out → boundaryTop stays 0 → use the estimate
    // below, which conservatively reserves the waveform via bottomReserve.)
    if (sub && boundaryTop > 0) {
      const subTop = sub.getBoundingClientRect().top;
      if (boundaryTop > subTop + lineH) availH = boundaryTop - subTop - 8;
    }
    if (!availH) {
      // First open (no card laid out yet) → estimate. Reserve for the bottom
      // cluster: waveform (~130) + button row (~46) + margins when the waveform
      // is on, or just the button row when its pref is off.
      const topReserve = 110;                      // safe-area-top + --subtitle-offset + padding
      const bottomReserve = waveOff ? 90 : 200;    // (waveform 130 +) button row 46 + margins
      availH = Math.max(lineH * 2, vh - topReserve - bottomReserve);
    }
    const maxLines = Math.max(2, Math.floor(availH / lineH) - 1);  // −1 line breathing room
    return { maxLines, charsPerLine, lineH, maxHeightPx: Math.round(availH) };
  } catch (_) {
    return { maxLines: 8, charsPerLine: 12, lineH: 0, maxHeightPx: 0 };
  }
};

// Set the autoscroll container's max-height to the computed text height so the
// combined card never overlaps (crowds under) the waveform; a genuinely long
// single subtitle still scrolls within it.
window.applyComboMaxHeightVar = function (budget) {
  try {
    const b = budget || window.computeCardLineBudget();
    let px = (b && Number.isFinite(b.maxHeightPx)) ? b.maxHeightPx : 0;
    // NEVER leave the CSS default (62vh — far taller than the gap above the
    // waveform, which is exactly what let a page paint over the waveform). If the
    // measure/estimate failed, fall back to the same conservative reserve the
    // estimate branch uses (not a flat half-viewport, which over-allocates on
    // short/landscape screens). [review #14]
    if (!(px > 0)) {
      const vh = window.innerHeight || 700;
      const waveOff = document.body.classList.contains('pref-card-waveform-off');
      px = Math.max(120, vh - 110 - (waveOff ? 90 : 200));
    }
    document.documentElement.style.setProperty('--combo-max-h', px + 'px');
  } catch (_) {}
};

// Shared SRT-note builder (title-open + layout re-fit). ALWAYS one note per cue
// → allNotes.length === cue count, currentCardIndex === cue index, swipe = ±1
// cue. The multi-cue-on-screen view is now a RENDER-time PAGE (see
// _computeSrtPages / the displayCard SRT branch), NOT baked into the note list,
// so the card count never changes with layout (font / screen / waveform) and
// place can't be lost to regrouping. cueToCard stays null (identity) — every
// persistence/restore site already handles the null case as cue==card.
window._buildSrtNotesFromCues = function (cues, abPath, budget) {
  const notes = cues.map((c) => ({
    expression: c.text,
    imageFilename: null, audioFilename: null, imageHtml: '', audioSrc: '',
    audiobookPath: abPath,
    audiobookStartMs: c.startMs,
    audiobookEndMs: c.endMs,
    cueIndex: c.index,
    isSrtCard: true,
  }));
  return { notes, cueToCard: null };
};

// ---------------------------------------------------------------------------
// Render-time PAGE layer. A "page" is a screen-fit run of cues shown together
// in card mode (the active cue highlighted). Pages are a DISPLAY grouping only
// — the note list stays 1-per-cue, so the card count == cue count regardless of
// layout. _srtPages[p] = {lo, hi, units, startDepth} over cue indices;
// _srtCueToPage[cueIdx] = page index. Recomputed on title-open + layout change;
// currentCardIndex (place) is never touched by a recompute.
// ---------------------------------------------------------------------------
window._srtPages = null;
window._srtCueToPage = null;
window._computeSrtPages = function (budget) {
  const cues = window._srtCues;
  if (!Array.isArray(cues) || !cues.length) { window._srtPages = null; window._srtCueToPage = null; return; }
  let groups;
  // _srtCombineOn OFF ⇒ one cue per page (single-cue cards). ON (default) ⇒
  // pack cues into screen-fit pages via the (repurposed) cue grouper — same math
  // that used to size the combined CARDS, now sizing display PAGES.
  if (window._srtCombineOn !== false && window.cueGrouper && typeof window.cueGrouper.groupCues === 'function') {
    const opts = (budget && Number.isFinite(budget.maxLines) && Number.isFinite(budget.charsPerLine))
      ? { maxLines: budget.maxLines, charsPerLine: budget.charsPerLine }
      : { maxChars: 80 };
    groups = window.cueGrouper.groupCues(cues, opts) || [];
  } else {
    groups = cues.map((c, i) => ({ cueIndices: [i] }));
  }
  const pages = [];
  const cueToPage = new Int32Array(cues.length);
  let covered = 0;
  groups.forEach((g) => {
    const idxs = g.cueIndices;
    if (!idxs || !idxs.length) return;
    const lo = idxs[0], hi = idxs[idxs.length - 1];
    const p = pages.length;
    pages.push({ lo, hi, units: g.units, startDepth: g.startDepth || 0 });
    for (let c = lo; c <= hi && c < cueToPage.length; c++) { cueToPage[c] = p; covered++; }
  });
  // Safety: the grouper should cover every cue contiguously, but if it ever
  // didn't, fall back to 1-cue pages so no cue is unaddressable (place safety).
  if (covered !== cues.length || !pages.length) {
    pages.length = 0;
    for (let i = 0; i < cues.length; i++) { pages.push({ lo: i, hi: i, units: null, startDepth: 0 }); cueToPage[i] = i; }
  }
  window._srtPages = pages;
  window._srtCueToPage = cueToPage;
};

// Transient comboCard-shaped object for one page (a contiguous cue slice).
window._buildSrtPageCard = function (page) {
  const cues = window._srtCues || [];
  const lo = page.lo, hi = page.hi;
  const cueTexts = [], cueStartMs = [], cueEndMs = [], cueIndices = [];
  for (let i = lo; i <= hi; i++) {
    const c = cues[i] || {};
    cueTexts.push((c.text || '').trim());
    cueStartMs.push(c.startMs);
    cueEndMs.push(c.endMs);
    cueIndices.push(i);
  }
  return {
    combined: cueIndices.length > 1,
    cueTexts, cueStartMs, cueEndMs, cueIndices,
    units: page.units || [[0, Math.max(0, hi - lo)]],
    startDepth: page.startDepth || 0,
    startMs: cueStartMs[0], endMs: cueEndMs[cueEndMs.length - 1],
    audiobookPath: window._srtAbPath,
  };
};

// Plain joined text of a page — the grayed/faded .subtitle-next preview of the
// NEXT page (parity with the old next-card preview: raw cue text).
window._srtPageText = function (page) {
  const cues = window._srtCues || [];
  let t = '';
  for (let i = page.lo; i <= page.hi; i++) t += (cues[i] && cues[i].text ? cues[i].text : '');
  return t;
};

// Re-fit the active SRT-card title for the current screen size — PLACE-SAFE BY
// CONSTRUCTION. Fires on orientation / font-size / waveform-toggle change. The
// note list (1 per cue) NEVER changes with layout, so this only recomputes the
// render PAGE boundaries and re-renders the page holding the (unchanged) active
// cue. currentCardIndex is never reassigned → a re-fit can't move the user's
// place (this deletes the old cue↔card index remap that used to run here).
window._refitSrtCardsForLayout = function () {
  try {
    if (!Array.isArray(window.allNotes) || !window.allNotes.length) return;
    if (!window.allNotes[0] || !window.allNotes[0].isSrtCard) return;
    if (!Array.isArray(window._srtCues) || !window._srtCues.length) return;
    const budget = window.computeCardLineBudget();
    window.applyComboMaxHeightVar(budget);
    // Skip the (heavier) page recompute when the budget didn't materially change
    // (a keyboard resize etc.). The max-height var was already updated above.
    const prev = window._lastCardBudget;
    if (prev && budget && prev.maxLines === budget.maxLines && prev.charsPerLine === budget.charsPerLine) return;
    window._lastCardBudget = budget;
    window._computeSrtPages(budget);             // re-flow display pages only
    window._lastRenderedPageIdx = -1;            // page set changed → force a rebuild
    // Arm the audio-restart skip ONLY when we're actually about to re-render in
    // card mode. Arming it unconditionally would leave a STALE flag when the
    // refit fires in read/audio mode (no displayCard to consume it) — a later
    // swipe would then take the silent branch (no bg.seek, no _cardAdvanceGuard)
    // and the next position event would snap the card back to the playhead,
    // reverting the swipe (a backward jump). [review P1]
    if (document.body.classList.contains('mode-card') && typeof displayCard === 'function') {
      window._skipNextCardAudioRestart = true;
      displayCard();
    }
    if (typeof updateProgressBar === 'function') updateProgressBar();
  } catch (e) { try { debugLog('refit: ' + (e?.message || e)); } catch (_) {} }
};
(function () {
  let _refitTimer = null;
  const sched = () => { clearTimeout(_refitTimer); _refitTimer = setTimeout(() => { try { window._refitSrtCardsForLayout(); } catch (_) {} }, 280); };
  window.addEventListener('resize', sched);
  window.addEventListener('orientationchange', sched);
  // appearance.js calls this after a font-size / layout-affecting change.
  window.onCardLayoutChanged = sched;
})();

// Bootstrap cards for a FRESH audio-only title: it opened with 0 transcribed
// cues (loadTitleAsSrtCards bailed), audio mode is running, and the first cue
// batches have now landed. Wires the same state loadTitleAsSrtCards would,
// WITHOUT the cross-title resets (same title, audio already live) and without
// rendering — the card view fills in when the user actually switches to it.
window._bootstrapAutoSrtCards = function (titleId, cues, audioPath) {
  try {
    if (!titleId || titleId !== window._activeTitleId) return false;
    if (window._srtAutoLive) return false;                       // already live
    if (Array.isArray(window.allNotes) && window.allNotes.length) return false;
    if (!Array.isArray(cues) || cues.length < 5) return false;
    window._srtCues = cues;
    window._srtAbPath = audioPath;
    if (window._srtCombineOn === undefined) window._srtCombineOn = true;
    const budget = (typeof window.computeCardLineBudget === 'function') ? window.computeCardLineBudget() : null;
    if (typeof window.applyComboMaxHeightVar === 'function') window.applyComboMaxHeightVar(budget);
    window._lastCardBudget = budget;
    const built = window._buildSrtNotesFromCues(cues, audioPath, budget);
    allNotes = built.notes;
    window.allNotes = allNotes;
    window._srtCueToCard = built.cueToCard;
    notesProcessed = allNotes.length;
    totalNotesExpected = allNotes.length;
    isLoadingComplete = true;
    // Start at the live audio position (this title is mid-listen by definition).
    let idx = 0;
    try {
      const ms = window.getAudioProgress?.()?.ms;
      if (Number.isFinite(ms) && window.srtParser) {
        const at = window.srtParser.findCueAtTime(cues, ms);
        if (at >= 0) idx = at;
      }
    } catch (_) {}
    currentCardIndex = idx;
    window.currentCardIndex = idx;
    window._computeSrtPages(budget);
    window._lastRenderedPageIdx = -1;
    window._srtAutoLive = titleId;
    window._loadedContentTitleId = titleId;   // these cards are this title's (same stamp as loadTitleAsSrtCards)
    // Same wiring loadTitleAsSrtCards does — without this the play-state
    // mirror and card-end watcher never attach for bootstrapped titles.
    _ensureBgListenersForSrtCards();
    if (typeof window.refreshTabAvailability === 'function') window.refreshTabAvailability();
    return true;
  } catch (e) { try { debugLog('autoBootstrap: ' + (e?.message || e)); } catch (_) {} return false; }
};

// Live refresh for AUTO-transcribed card titles (window._srtAutoLive set by
// loadTitleAsSrtCards, called by auto-transcribe.js as new cues finalize).
// Rebuilds the 1-note-per-cue list from the transcriber's growing cue array.
// Appends only extend the list; BACKFILL inserts shift cue indices, so the
// current card is re-anchored by TIME (audiobookStartMs) — place-safe.
window._refreshAutoSrtCards = function (cues) {
  try {
    if (!window._srtAutoLive || window._srtAutoLive !== window._activeTitleId) return;
    if (!Array.isArray(cues) || !cues.length) return;
    if (!Array.isArray(window.allNotes) || !window.allNotes.length || !window.allNotes[0].isSrtCard) return;
    const prevIdx = Math.max(0, Math.min(window.allNotes.length - 1, window.currentCardIndex || 0));
    const curNote = window.allNotes[prevIdx];
    const curStart = (curNote && Number.isFinite(curNote.audiobookStartMs)) ? curNote.audiobookStartMs : null;
    // Snapshot the currently RENDERED page's identity before the rebuild so we
    // can keep the displayCard fast path hot when it survives unchanged.
    const prevPageIdx = window._lastRenderedPageIdx;
    const prevPage = (Array.isArray(window._srtPages) && prevPageIdx >= 0) ? window._srtPages[prevPageIdx] : null;
    window._srtCues = cues;
    const built = window._buildSrtNotesFromCues(cues, window._srtAbPath, window._lastCardBudget);
    allNotes = built.notes;
    window.allNotes = allNotes;
    notesProcessed = allNotes.length;
    totalNotesExpected = allNotes.length;
    isLoadingComplete = true;
    let newIdx = prevIdx;
    if (curStart != null) {
      let lo = 0, hi = cues.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (cues[mid].startMs <= curStart) lo = mid; else hi = mid - 1; }
      newIdx = lo;
    }
    currentCardIndex = Math.max(0, Math.min(allNotes.length - 1, newIdx));
    window.currentCardIndex = currentCardIndex;
    window._computeSrtPages(window._lastCardBudget);
    // Keep the rendered-page marker when the page under the user survived the
    // rebuild at the same index with the same cue range (frontier APPENDS
    // never touch earlier pages). Unconditionally resetting it made the next
    // cue advance rebuild the whole page block (~every refresh during live
    // transcription) instead of just sliding the orange highlight — the page
    // must only visibly flip when the active cue crosses a page boundary.
    const newPageIdx = (window._srtCueToPage && currentCardIndex < window._srtCueToPage.length)
      ? window._srtCueToPage[currentCardIndex] : -1;
    const newPage = (Array.isArray(window._srtPages) && newPageIdx >= 0) ? window._srtPages[newPageIdx] : null;
    const pageSurvived = !!(prevPage && newPage && newPageIdx === prevPageIdx &&
                            newPage.lo === prevPage.lo && newPage.hi === prevPage.hi);
    if (!pageSurvived) window._lastRenderedPageIdx = -1;   // real change → next render rebuilds
    // Re-render immediately only when the remap actually moved the user's card
    // in visible card mode; otherwise the next natural render (cue advance /
    // swipe) picks the new pages up without flicker.
    if (newIdx !== prevIdx && document.body.classList.contains('mode-card') && typeof displayCard === 'function') {
      window._skipNextCardAudioRestart = true;
      displayCard();
    }
    if (typeof updateProgressBar === 'function') updateProgressBar();
  } catch (e) { try { debugLog('autoRefresh: ' + (e?.message || e)); } catch (_) {} }
};

/**
 * Load a Title that has audiobook + SRT but no deck. Parses the SRT,
 * builds a synthetic allNotes array (one entry per cue), sets up state,
 * and displays the first (or saved) card.
 */
// Tracks which Title is currently active so we can persist lastCardIndex.
window._activeTitleId = null;

// True iff a cache file is gone/empty (OS evicted it). Conservative: only reports
// missing when stat fails/zero on BOTH path forms (matches drive-sync-media fileSize).
async function _cacheFileMissing(path) {
  const fs = window.Capacitor?.Plugins?.Filesystem;
  if (!fs || !path) return false;
  const p = path.indexOf('file://') === 0 ? path : 'file://' + path;
  try { const s = await fs.stat({ path: p }); if (s && s.size > 0) return false; } catch (_) {}
  try { const s = await fs.stat({ path }); if (s && s.size > 0) return false; } catch (_) {}
  return true;
}

window.loadTitleAsSrtCards = async function (title, skipCardDisplay, opts) {
  const ab = title?.attachments?.audiobook;
  const srtAtt = title?.attachments?.srt;
  if (!ab || !window.srtParser) return false;
  // No SRT attachment → on-device auto-transcription source (iOS 26+).
  // Cards build from the transcribed cue cache / live cue list instead of an
  // SRT file; auto-transcribe.js keeps them fresh via _refreshAutoSrtCards.
  const _autoMode = !srtAtt;
  if (_autoMode && !window.autoTranscribe) return false;
  // Folder-imported titles carry {uri,name} lazily. rehydrateTitleCachePaths
  // normally fills cachePath before we get here, but be robust to ordering /
  // a silent rehydrate failure: materialize straight from the uri if needed.
  const _fa = window.Capacitor?.Plugins?.FileAccess;
  for (const att of [ab, srtAtt]) {
    if (!att) continue;
    // Lazy native {uri}: materialize to a cache path.
    if (!att.cachePath && att.uri && _fa?.materializeToCache) {
      try { const m = await _fa.materializeToCache({ uri: att.uri }); if (m?.path) att.cachePath = m.path; } catch (e) {}
    }
    // SYNCED media (no uri): its CACHE file may be gone (OS eviction, or an iOS
    // reinstall that wiped the container + rotated its UUID, leaving a stale
    // absolute path). ensureLocalPath re-resolves to the CURRENT container by the
    // deterministic filename + re-downloads if missing. SRT is small → await (cues
    // need it); the audiobook is large → BACKGROUND so the card isn't blocked
    // (kai:synced-media-ready re-arms the audio when it lands).
    if (att.driveFileId && window.driveSyncMedia?.ensureLocalPath && title?.id) {
      const kind = (att === ab) ? 'audiobook' : 'srt';
      try { const p = await window.driveSyncMedia.ensureLocalPath(title.id, kind, att, { background: kind === 'audiobook' }); if (p) att.cachePath = p; } catch (e) {}
    }
  }
  if (!ab.cachePath || (!_autoMode && !srtAtt.cachePath)) {
    alert(window.i18n.t('ap.load_audio_sub_failed', 'Could not load the audio/subtitles for this title.'));
    return false;
  }
  resetCrossTitlePositionState(opts);

  // Read + parse SRT. iOS can EVICT the materialized cache file (iCloud
  // offload) while leaving a stale cachePath / 0-byte placeholder, so the
  // fetch fails with "Load failed" on first open and only a manual reload
  // (which re-materializes) works. Self-heal: on a read failure, force a fresh
  // materialize from the original uri and retry ONCE so the first open works.
  const _toFileUrl = (p) => (window.Capacitor && typeof window.Capacitor.convertFileSrc === 'function')
    ? window.Capacitor.convertFileSrc(p)
    : ('file://' + p);
  async function _readSrtText(att) {
    try {
      const res = await fetch(_toFileUrl(att.cachePath));
      if (!res.ok) throw new Error('SRT fetch status ' + res.status);
      const t = await res.text();
      if (!t) throw new Error('SRT empty (evicted placeholder?)');
      return t;
    } catch (e) {
      // (1) native source → re-materialize from the original uri (iCloud/bookmark).
      if (att.uri && _fa?.materializeToCache) {
        const m = await _fa.materializeToCache({ uri: att.uri });   // re-streams / downloads from iCloud
        if (m?.path) {
          att.cachePath = m.path;
          const res2 = await fetch(_toFileUrl(att.cachePath));
          if (res2.ok) return await res2.text();
        }
      }
      // (2) synced source (no uri / dead uri) → re-download from Drive by its id.
      if (att.driveFileId && att.size && window.driveSyncMedia?.downloadMedia && title?.id) {
        try {
          await window.driveSyncMedia.downloadMedia(title.id, { kind: 'srt', name: att.name, size: att.size, driveFileId: att.driveFileId });
          const t2 = (await window.titleStore.list()).find(x => x.id === title.id);
          const srt2 = t2?.attachments?.srt;
          if (srt2?.cachePath) { att.cachePath = srt2.cachePath; const res3 = await fetch(_toFileUrl(att.cachePath)); if (res3.ok) return await res3.text(); }
        } catch (_) {}
      }
      throw e;
    }
  }
  // ── Cue-index cache ──────────────────────────────────────────────────────
  // Skip the file read + full SRT parse (the per-open "re-index" the user sees)
  // when this exact subtitle file was parsed before. Keyed by titleId + a file
  // signature (name|size) so a changed/replaced file re-parses. The screen-
  // dependent steps below (card build, page layout) still run on the cached
  // cues — those are fast in-memory passes; the read+parse was the slow part.
  let cues = [];
  let _cuesFromCache = false;
  let _autoAnchorMs = null;
  if (_autoMode) {
    // Auto-transcription source: live cue list when the transcriber is active
    // for this title, else its sig-checked persistent cache. 0 cues (fresh
    // title, nothing transcribed yet) → quiet false; the open flow falls back
    // to the plain audio-only open and cards appear on a later visit.
    try {
      const got = await window.autoTranscribe.getCuesSnapshot(title.id, ab.cachePath, ab.name);
      cues = got?.cues || [];
      if (Number.isFinite(got?.cardAnchorMs)) _autoAnchorMs = got.cardAnchorMs;
    } catch (e) { debugLog('[autoCards] snapshot failed: ' + (e?.message || e)); }
    if (!cues.length) { debugLog('[autoCards] 0 cues in snapshot — no cards built'); return false; }
  } else {
  const _srtSig = (srtAtt.name || '') + '|' + (srtAtt.size || 0);
  if (srtAtt.size && title?.id && window.blobStore?.get) {
    try {
      const raw = await window.blobStore.get('SRT_CUES_V1_' + title.id);
      if (raw) {
        const obj = JSON.parse(raw);
        if (obj && obj.sig === _srtSig && Array.isArray(obj.cues) && obj.cues.length) {
          cues = obj.cues;
          _cuesFromCache = true;
        }
      }
    } catch (_) {}
  }
  if (!_cuesFromCache) {
    try {
      const text = await _readSrtText(srtAtt);
      cues = window.srtParser.parseSrt(text);
    } catch (e) {
      alert(window.i18n.t('ap.srt_read_failed', 'Failed to read SRT for this title:') + ' ' + (e?.message || e));
      return false;
    }
  }
  if (!cues.length) {
    alert(window.i18n.t('ap.srt_zero_cues', 'SRT parsed but found 0 cues. Check the file format.'));
    return false;
  }
  }

  // Normalize cue indices to array position so they line up with
  // srtParser.findCueAtTime (which returns an array index) and the cue→card map.
  cues.forEach((c, i) => { c.index = i; });

  // Auto-generated SRT parsed fresh (no word data in the SRT format): copy
  // cached word timings back on for the karaoke highlight.
  if (!_autoMode && srtAtt?.auto && title?.id) {
    try { window.autoTranscribe?.enrichWordTimes?.(title.id, cues); } catch (_) {}
  }

  // Persist the parsed cues for an instant reopen (only when freshly parsed).
  if (!_autoMode && !_cuesFromCache && srtAtt.size && title?.id && window.blobStore?.set) {
    try {
      window.blobStore.set('SRT_CUES_V1_' + title.id,
        JSON.stringify({ sig: (srtAtt.name || '') + '|' + (srtAtt.size || 0), cues }));
    } catch (_) {}
  }

  // Read the "Combine short subtitles" preference (default ON). The per-card
  // size is no longer a manual char value — it's derived from the SCREEN
  // (computeCardLineBudget) so cards fit without scrolling regardless of device.
  let _combineOn = true;
  try {
    const _P = window.Capacitor?.Plugins?.Preferences;
    const _gv = async (k) => _P ? (await _P.get({ key: k })).value : localStorage.getItem(k);
    const _rv = await _gv('KADOKI_COMBINE_SUBS');
    _combineOn = (_rv === null || _rv === undefined) ? true : (_rv !== '0' && _rv !== 'false');
  } catch (_) {}
  window._srtCombineOn = _combineOn;
  // Stash the raw cues + audio path so the layout re-fit (orientation / font
  // size change) can regroup for the new screen size without re-reading the SRT.
  window._srtCues = cues;
  window._srtAbPath = ab.cachePath;

  // Synthesize notes via the shared builder (also used by the layout re-fit).
  const _budget = (typeof window.computeCardLineBudget === 'function') ? window.computeCardLineBudget() : null;
  if (typeof window.applyComboMaxHeightVar === 'function') window.applyComboMaxHeightVar(_budget);
  window._lastCardBudget = _budget;
  const _built = window._buildSrtNotesFromCues(cues, ab.cachePath, _budget);
  let notes = _built.notes, cueToCard = _built.cueToCard;
  window._srtCueToCard = cueToCard;   // null ⇒ 1 cue == 1 card (always)
  // Build the render-time page layer for the current screen, and force a fresh
  // page render on open.
  window._computeSrtPages(_budget);
  window._lastRenderedPageIdx = -1;
  window._lastRenderedTitleId = null;

  // Stop any prior background-processing of a previous deck.
  if (typeof backgroundProcessor === 'object' && backgroundProcessor) {
    backgroundProcessor.stop = true;
  }
  // Wire state.
  allNotes = notes;
  window.allNotes = allNotes;
  notesProcessed = notes.length;
  totalNotesExpected = notes.length;
  isLoadingComplete = true;
  // Restore the saved card position. The per-title position is anchored in CUE
  // space (historically 1 cue == 1 card so lastCardIndex == a cue index, and
  // updateCardIndex keeps saving the cue anchor). Mapping cue → card means
  // toggling "Combine subtitles" or changing the limit never throws the user to
  // the wrong card — it lands on the card holding that cue.
  let restoreIdx = 0;
  // Cue index at (or just before) a given audio time in the CURRENT cue list.
  const _cardIdxAtMs = (ms) => {
    let lo = 0, hi = cues.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cues[mid].startMs <= ms) lo = mid; else hi = mid - 1;
    }
    return cueToCard ? cueToCard[lo] : Math.max(0, Math.min(notes.length - 1, lo));
  };
  if (_autoMode && Number.isFinite(title.lastCardMs)) {
    // AUTO-transcribed titles restore by TIME, never by index: the cue list
    // DENSIFIES between save and reopen (book-match phrase splitting, the
    // word-timing retrofit's splice-replace, the cold-snapshot re-split), so
    // a saved cue index maps minutes earlier in the reopened list — and each
    // reopen re-saves the earlier spot, compounding toward the start (the
    // Ring minute-44 → minute-1 place loss). lastCardMs is stamped by every
    // setCardIndex save site; time survives any re-split.
    restoreIdx = _cardIdxAtMs(title.lastCardMs);
  } else if (Number.isFinite(title.lastCardIndex)) {
    // Index restore: exact for normal SRT titles (immutable cue lists) and
    // the legacy fallback for auto titles saved before lastCardMs existed.
    const savedCue = Math.max(0, Math.min(cues.length - 1, title.lastCardIndex));
    restoreIdx = cueToCard
      ? cueToCard[savedCue]
      : Math.max(0, Math.min(notes.length - 1, savedCue));
  } else if (_autoMode && Number.isFinite(_autoAnchorMs)) {
    // No saved position at all (first card open) — land at the transcriber's
    // time anchor (usually the audio playhead region).
    restoreIdx = _cardIdxAtMs(_autoAnchorMs);
  }
  currentCardIndex = restoreIdx;
  window.currentCardIndex = restoreIdx;
  window._activeTitleId = title.id;
  window._loadedContentTitleId = title.id;   // SRT-cards content is now live for this title
  // Title swap invalidates the audiobook pre-warm cache + reader warm flag.
  // Not for a same-title rebuild: without its context the audio engine no longer
  // owns this book and stops saving the listening place.
  if (!opts?.keepAudio && typeof window.invalidateAbContext === 'function') window.invalidateAbContext();
  window.dispatchEvent(new CustomEvent('shell:title-change'));

  // Show the title as the "deck name" so the rest of the app (which reads
  // currentDeckName from #deckName) uses the title for pref namespacing.
  const deckEl = document.getElementById('deckName');
  if (deckEl) {
    deckEl.textContent = title.name || 'Untitled';
    deckEl.className = 'file-name restored';
    deckEl.style.cursor = 'default';
    deckEl.onclick = null;
  }
  // Sync the audiobook + SRT into per-(pseudo-)deck prefs so the audio mode
  // can also find them when switching tabs.
  try {
    await window.Capacitor?.Plugins?.Preferences?.set?.({ key: 'READING_AUDIO_PAIR_' + title.name, value: ab.cachePath });
    await window.Capacitor?.Plugins?.Preferences?.set?.({ key: 'READING_AUDIO_NAME_' + title.name, value: ab.name });
    if (srtAtt) {
      await window.Capacitor?.Plugins?.Preferences?.set?.({ key: 'READING_SRT_PAIR_' + title.name, value: srtAtt.cachePath });
      await window.Capacitor?.Plugins?.Preferences?.set?.({ key: 'READING_SRT_NAME_' + title.name, value: srtAtt.name });
    }
  } catch (e) { debugLog('pref sync: ' + e.message); }
  // Flag the live-updating card source so auto-transcribe.js refreshes the
  // note list as new cues finalize (cleared when a real SRT source loads).
  window._srtAutoLive = _autoMode ? title.id : null;

  _ensureBgListenersForSrtCards();

  // Plumb the parsed cues into reading-mode so its position listener +
  // cue-precise highlight work right away in audio/read mode without
  // requiring a tab switch to "wake up".
  if (typeof window.setAudiobookContextForSrtCards === 'function') {
    window.setAudiobookContextForSrtCards({
      audioPath: ab.cachePath,
      audioName: ab.name,
      cues
    });
  }

  // Stop any prior card audio.
  if (typeof window.stopCardAudio === 'function') window.stopCardAudio();

  // Skip the card render when opening straight into read mode — rendering a
  // card then switching modes is what causes the font/color flash.
  if (!skipCardDisplay) displayCard();
  updateProgressBar();
  return true;
};

window.setReadingPlaybackRate = function (rate) {
  const r = parseFloat(rate);
  if (!Number.isFinite(r) || r <= 0) return;
  window.audioPlaybackRate = r;
  if (currentAudio) currentAudio.playbackRate = r;
};

window.ensureCardMediaLoaded = async function (card) {
  if (!card || !window.mediaPromises) return card;
  try {
    if (!card.imageHtml && card.imageFilename) {
      const imageData = await loadMediaFile(card.imageFilename, window.mediaPromises);
      if (imageData) card.imageHtml = `<img src="${imageData}" class="card-image">`;
    }
  } catch (e) { debugLog(`ensureCardMediaLoaded image: ${e.message}`); }
  try {
    if (!card.audioSrc && card.audioFilename) {
      const audioSrc = await loadMediaFile(card.audioFilename, window.mediaPromises);
      if (audioSrc) card.audioSrc = audioSrc;
    }
  } catch (e) { debugLog(`ensureCardMediaLoaded audio: ${e.message}`); }
  return card;
};

function _currentCardIsSrtCard() {
  return !!(Array.isArray(allNotes) && allNotes[currentCardIndex]?.isSrtCard);
}

window.isReadingPlaying = function () {
  // Reader mode (now routing through bg for the audiobook) — and SRT-card
  // mode both delegate to BackgroundAudio plugin state.
  if (document.body.classList.contains('mode-read')) return !!window._bgPlaying;
  if (_currentCardIsSrtCard()) return !!window._bgPlaying;
  return !!(currentAudio && !currentAudio.paused && !currentAudio.ended);
};

// Is a loaded-but-paused playhead trustworthy enough to just resume?
//   • It agrees with the page on screen → yes (the common case).
//   • It is exactly where the user paused AND the page hasn't moved since →
//     yes, even if that's deep into the visible page (a page of vertical text
//     can be minutes of audio; see the pause mark in the state listener).
//   • Otherwise it's a stale restore / EOF clamp → the caller restarts from
//     the visible line.
function _readResumeTrusted(s, visMs, tolMs) {
  if (!Number.isFinite(visMs) || !Number.isFinite(s.positionMs)) return true;
  if (Math.abs(s.positionMs - visMs) <= tolMs) return true;
  const m = window._readPauseMark;
  if (m && Number.isFinite(m.ms) && Math.abs(s.positionMs - m.ms) < 2500 &&
      (!Number.isFinite(m.visMs) || Math.abs(visMs - m.visMs) <= tolMs)) {
    try { window.debugLog?.('[reader-play] resuming at the deliberate pause mark ' + Math.round(s.positionMs)); } catch (_) {}
    return true;
  }
  return false;
}

window.toggleReadingPlayback = function () {
  const inReader = document.body.classList.contains('mode-read');

  // Reader mode with an audiobook paired (deck OR SRT-card title): PLAY
  // operates on the audiobook playhead via BackgroundAudio so the cue
  // highlight follows. Otherwise reader-mode PLAY would start the deck
  // card's per-mp3 audio, which the highlight code can't track.
  if (inReader) {
    // Fallback chain for audiobook source:
    //   1. The chunk-active cue's audiobook path (publishChunkCueRange)
    //   2. The global audiobook context path (set when ensureCueContext
    //      / setAudiobookContextForSrtCards loads abAudioPath)
    //   3. SRT-card title's per-note audiobookPath
    // Source priority: the PAGED reader's current-title audiobook FIRST. The
    // legacy _currentReadingAudiobookPath / _audiobookSrcPath come from the
    // legacy reader's abAudioPath (cached by deck name) which doesn't refresh
    // when the paged reader loads a new title — that staleness is what made
    // read-mode PLAY play the OLD title's audio after switching titles.
    const audiobookPath = window._pagedAudioPath ||
                          window._currentReadingAudiobookPath ||
                          window._audiobookSrcPath ||
                          (window.allNotes?.[window.currentCardIndex]?.audiobookPath);
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (audiobookPath && bg) {
      // Start point fallback — play the line the user SEES:
      //   1. Paged read cursor's cue startMs (window._pagedReadCueStartMs) —
      //      the visible/restored line. (Cursor-first for SRT-card titles too:
      //      card→read entry now syncs lastReadCueIdx in centerOnActiveCard,
      //      so the old "card index is truer" ordering is obsolete — and the
      //      card fallback below still covers a null cursor.)
      //   2. Legacy _currentReadingCueStartMs (if a legacy session set it)
      //   3. SRT-card's audiobookStartMs (cold boot before any scroll/follow)
      //   4. NOTHING known → resolve the saved/durable position below —
      //      NEVER 0. The old `?? 0` fallback restarted the book from the
      //      beginning on a fresh open into READ mode (place-scare).
      const readCueMs = (typeof window._pagedReadCueStartMs === 'function')
        ? window._pagedReadCueStartMs() : null;
      // 1b. The page the user is LOOKING AT, resolved like "set playhead"
      //     (alignment map → position-bounded text match). Covers the cold
      //     boot where the cursor is still unknown — the card fallback below
      //     could be card 0 there (= the start of the book).
      const visMs = (typeof window._pagedVisibleCueStartMs === 'function') ? window._pagedVisibleCueStartMs() : null;
      const cardMs = window.allNotes?.[window.currentCardIndex]?.audiobookStartMs;
      let startCueMs = Number.isFinite(readCueMs) ? readCueMs
        : Number.isFinite(visMs) ? visMs
        : Number.isFinite(window._currentReadingCueStartMs) ? window._currentReadingCueStartMs
        : Number.isFinite(cardMs) ? cardMs
        : null;
      let startSrc = Number.isFinite(readCueMs) ? 'cursor' : Number.isFinite(visMs) ? 'visible'
        : Number.isFinite(window._currentReadingCueStartMs) ? 'legacy' : Number.isFinite(cardMs) ? 'card' : 'none';
      // GROUND TRUTH = the page on screen. Any remembered cursor that disagrees
      // with what the user is LOOKING AT by more than 45 s is stale — a cold
      // boot restored the view but not the cursor, an earlier session's cue
      // survived a title reload, etc. Play what the user sees.
      const VIS_TOL_MS = 45000;
      if (Number.isFinite(visMs) && Number.isFinite(startCueMs) && Math.abs(visMs - startCueMs) > VIS_TOL_MS) {
        try { window.debugLog?.('[reader-play] cursor ' + Math.round(startCueMs) + ' disagrees with visible page ' + Math.round(visMs) + ' (src=' + startSrc + ') → visible wins'); } catch (_) {}
        startCueMs = visMs; startSrc = 'visible-override';
      }
      const hasCue = Number.isFinite(startCueMs);
      const startMs = hasCue ? Math.max(0, Math.round(startCueMs) - (window.AUDIO_START_OFFSET_MS || 0)) : 0;
      const url = audiobookPath.startsWith('file://') ? audiobookPath : 'file://' + audiobookPath;
      console.log('[reader-play] audiobookPath=' + audiobookPath + ' startMs=' + startMs + ' src=' + startSrc);
      try { window.debugLog?.('[reader-play] start=' + startMs + ' src=' + startSrc + ' cursor=' + readCueMs + ' vis=' + visMs + ' card=' + cardMs + '@' + window.currentCardIndex); } catch (_) {}
      try { window._diag?.('[paged-diag] reader-play start=' + startMs + ' src=' + startSrc + ' cursor=' + readCueMs + ' vis=' + visMs + ' card=' + cardMs + '@' + window.currentCardIndex + ' readCue=' + (window._pagedReadCueIdx ? window._pagedReadCueIdx() : '?')); } catch (_) {}
      bg.getState().then(s => {
        console.log('[reader-play] state.playing=' + s.playing + ' state.ready=' + s.ready);
        try { window._diag?.('[paged-diag] reader-play state playing=' + s.playing + ' ready=' + s.ready + ' pos=' + s.positionMs + ' engine=' + s.engine); } catch (_) {}
        if (s.playing) {
          // Record the mark here too: this is the path the reader's
          // down-swipe and the transport button take.
          try {
            let _v = null; try { const q = window._pagedVisibleCueStartMs?.(); if (Number.isFinite(q)) _v = q; } catch (_) {}
            if (Number.isFinite(s.positionMs) && s.positionMs > 0) window._readPauseMark = { ms: s.positionMs, visMs: _v, ts: Date.now() };
          } catch (_) {}
          bg.pause();
        } else if (s.ready && _readResumeTrusted(s, visMs, VIS_TOL_MS)) {
          bg.resume();
        } else if (s.ready) {
          // A loaded-but-paused player parked FAR from the page on screen
          // (a stale restore, an EOF clamp): resuming it is a place-jump.
          // Restart from the visible line instead.
          const ms = Math.max(0, Math.round(visMs) - (window.AUDIO_START_OFFSET_MS || 0));
          try { window.debugLog?.('[reader-play] ready@' + s.positionMs + ' far from visible ' + Math.round(visMs) + ' → play from visible'); } catch (_) {}
          (async () => {
            // Untranscribed page: sync to it first (≤20 s) — see autoTranscribe.refineStart.
            let m = ms;
            try { m = await (window.autoTranscribe?.refineStart?.(ms) ?? ms); } catch (_) {}
            bg.play({ url, startMs: m, rate: window.audioPlaybackRate || 1 }).catch(() => {});
          })();
        } else {
          // Pause any deck-mode card audio first so we don't get a
          // cacophony of two sources.
          try { if (currentAudio && !currentAudio.paused) window.kadokiElFade.pause(currentAudio); } catch (e) {}
          (async () => {
            let ms = startMs;
            // Cold start with NO cue context: resolve the best known position
            // (JS save + the service's durable url-matched save) instead of 0.
            if (!hasCue && typeof window.abBestColdStartMs === 'function') {
              try { ms = await window.abBestColdStartMs(audiobookPath, 0); } catch (_) {}
            }
            // SANITY FLOOR (never-lose-place): a resolved start at the very
            // beginning of the audio while the reader is visibly DEEP in the
            // book is a bogus resolution (stale card 0, cursor 0, a title
            // phrase matched at its first occurrence) — never a real intent.
            // Re-resolve from the visible page, else the durable saved spot.
            try {
              const frac = window._pagedVisibleFrac?.();
              if (ms < 5000 && Number.isFinite(frac) && frac > 0.03) {
                let alt = null;
                const vis = window._pagedVisibleCueStartMs?.();
                if (Number.isFinite(vis) && vis > 5000) alt = Math.max(0, Math.round(vis) - (window.AUDIO_START_OFFSET_MS || 0));
                if (alt == null && typeof window.abBestColdStartMs === 'function') {
                  const d = await window.abBestColdStartMs(audiobookPath, 0);
                  if (d > 5000) alt = d;
                }
                if (alt != null) {
                  console.warn('[reader-play] floor: start ' + ms + 'ms rejected at ' + Math.round(frac * 100) + '% of book → ' + alt + 'ms');
                  try { window.debugLog?.('[reader-play] floor ' + ms + '→' + alt + ' frac=' + frac.toFixed(3) + ' src=' + startSrc); } catch (_) {}
                  ms = alt;
                }
              }
            } catch (_) {}
            // Untranscribed page: sync to it first (≤20 s) — see autoTranscribe.refineStart.
            try { ms = await (window.autoTranscribe?.refineStart?.(ms) ?? ms); } catch (_) {}
            bg.play({ url, startMs: ms, rate: window.audioPlaybackRate || 1 })
              .then(() => console.log('[reader-play] bg.play resolved @' + ms))
              .catch(err => console.warn('[reader-play] bg.play err: ' + err?.message));
          })();
        }
      }).catch((err) => { console.warn('[reader-play] getState err:', err); });
      return true;
    }
  }

  // SRT-card mode: PLAY → always (re)start the current card from its
  // startMs (don't merely resume). PAUSE → pause.
  if (_currentCardIsSrtCard()) {
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (!bg) return false;
    bg.getState().then(s => {
      if (s.playing) {
        bg.pause();
      } else {
        // Force a fresh play from the start of the current card.
        window.startupAutoPlayBlocked = false;
        window._skipNextCardAudioRestart = false;
        try { displayCard(); } catch (e) { debugLog('PLAY-kick: ' + e.message); }
      }
    }).catch(() => {});
    return true;
  }
  // Deck-card mode: PLAY → restart current card audio from 0.
  if (!currentAudio) {
    if (Array.isArray(allNotes) && allNotes.length > 0 && typeof displayCard === 'function') {
      window.startupAutoPlayBlocked = false;
      try { displayCard(); } catch (e) { debugLog(`PLAY-kick displayCard error: ${e.message}`); }
      return true;
    }
    return false;
  }
  if (currentAudio.paused || currentAudio.ended) {
    try { currentAudio.currentTime = 0; } catch (e) {}
    window.kadokiElFade.play(currentAudio).catch(err => debugLog(`Play toggle error: ${err.message}`));
    return true;
  }
  window.kadokiElFade.pause(currentAudio);
  return false;
};

/* === Preferences Persistence Helpers === */
function isCapacitorEnv() { return typeof isCapacitorEnvironment === 'function' && isCapacitorEnvironment(); }

function setPersistent(key, value) {
  try {
    if (isCapacitorEnv() && window.Capacitor?.Plugins?.Preferences) {
      window.Capacitor.Plugins.Preferences.set({ key, value: value.toString() });
    } else {
      localStorage.setItem(key, value.toString());
    }
  } catch (e) { console.error('setPersistent', e); }
}

async function getPersistent(key) {
  try {
    if (isCapacitorEnv() && window.Capacitor?.Plugins?.Preferences) {
      const res = await window.Capacitor.Plugins.Preferences.get({ key });
      return res.value;
    } else {
      return localStorage.getItem(key);
    }
  } catch (e) { console.error('getPersistent', e); return null; }
}

async function loadCounters() {
  try {
    const elapsed = await getPersistent('STOPWATCH_ELAPSED');
    if (elapsed) {
      stopwatchSeconds = parseInt(elapsed);
      const sw = document.getElementById('stopwatch');
      if (sw) sw.textContent = `${stopwatchSeconds}s`;
    }
    const notes = await getPersistent('NOTE_COUNTER');
    if (notes) {
      const cnt = parseInt(notes);
      const nc = document.getElementById('noteCounter');
      if (nc) nc.textContent = ' ' + window.i18n.fmt('ap.notes_count', { n: cnt }, '{n} notes');
    }
    const tout = await getPersistent('STOPWATCH_TIMEOUT');
    if (tout) {
      stopwatchTimeout = parseInt(tout);
    }
  } catch (e) { console.error('loadCounters', e); }
}

window.addEventListener('DOMContentLoaded', () => {
  loadCounters();
  // (No dict-store term-set pre-warm any more — deinflection answers term
  // existence per-tap via dictStore.existsBulk, so there is no boot scan.)
});

/* Periodic persistence — dirty-checked so we don't issue two native Preferences
 * (flash) writes every 5s forever even when nothing changed (the stopwatch is
 * usually not running and the note counter rarely grows). Only writes the value
 * that actually changed since the last write. */
let _lastPersistedStopwatch = null, _lastPersistedNoteCount = null;
setInterval(() => {
  if (stopwatchSeconds !== _lastPersistedStopwatch) {
    _lastPersistedStopwatch = stopwatchSeconds;
    setPersistent('STOPWATCH_ELAPSED', stopwatchSeconds);
  }
  if (viewedNotes.size !== _lastPersistedNoteCount) {
    _lastPersistedNoteCount = viewedNotes.size;
    setPersistent('NOTE_COUNTER', viewedNotes.size);
  }
}, 5000);
