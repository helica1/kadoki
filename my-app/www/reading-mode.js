(function () {
  const KEYS = {
    EPUB_URI: 'READING_EPUB_URI',
    EPUB_NAME: 'READING_EPUB_NAME',
    FONT: 'READING_FONT',
    FONT_SIZE: 'READING_FONT_SIZE',
    VERTICAL: 'READING_VERTICAL',
    HIGHLIGHT: 'READING_HIGHLIGHT_COLOR',
    AUTO_ADVANCE: 'READING_AUTO_ADVANCE',
    TIME_SEC: 'READING_TIME_SEC',
    CHARS: 'READING_CHARS_TOTAL',
    PROGRESS_MODE: 'READING_PROGRESS_MODE',
    MODE_OPEN: 'READING_MODE_OPEN',
    AUDIOBOOK_OPEN: 'READING_AUDIOBOOK_OPEN',
    PAIRING_PREFIX: 'READING_PAIRING_',
    CURSOR_PREFIX: 'READING_CURSOR_',
    AUDIO_PAIR_PREFIX: 'READING_AUDIO_PAIR_',     // <deck> → audio cache file path
    AUDIO_NAME_PREFIX: 'READING_AUDIO_NAME_',     // <deck> → audio display name
    SRT_PAIR_PREFIX: 'READING_SRT_PAIR_',         // <deck> → srt cache file path
    SRT_NAME_PREFIX: 'READING_SRT_NAME_',         // <deck> → srt display name
    AUDIO_LAST_POS_PREFIX: 'READING_AUDIO_LAST_POS_', // <deck> → ms position
    AUDIO_LAST_CHUNK_PREFIX: 'READING_AUDIO_LAST_CHUNK_', // <deck> → chunk idx
    AUDIO_LAST_TS_PREFIX: 'READING_AUDIO_LAST_TS_' // <deck> → wall-clock ms of last LISTENING (drives smart rewind)
  };

  const DEFAULT_HIGHLIGHT = '#4caf50'; // green — matches the read-mode accent

  let timerStart = null;
  let timerInterval = null;
  let cumulativeSec = 0;
  let cumulativeChars = 0;
  let currentEpubName = null;
  let currentEpubUri = null;   // uri of the loaded book — identifies it even when two books share a filename
  let chunks = [];
  let lastMatchedIdx = -1;
  let firstSyncForBook = true;
  let toolbarShown = true;
  let playStatePollInterval = null;

  function rlog(msg) {
    if (window.debugLog) window.debugLog('[READ] ' + msg);
    else console.log('[READ] ' + msg);
  }

  function isCap() {
    return typeof window.isCapacitorEnvironment === 'function' && window.isCapacitorEnvironment();
  }

  async function setPref(key, value) {
    if (isCap() && window.Capacitor?.Plugins?.Preferences) {
      await window.Capacitor.Plugins.Preferences.set({ key, value: String(value) });
    } else {
      localStorage.setItem(key, String(value));
    }
  }

  async function getPref(key) {
    if (isCap() && window.Capacitor?.Plugins?.Preferences) {
      const res = await window.Capacitor.Plugins.Preferences.get({ key });
      return res.value;
    }
    return localStorage.getItem(key);
  }

  function currentDeckName() {
    const el = document.getElementById('deckName');
    const raw = (el?.textContent || '').trim();
    if (!raw) return null;
    return raw.replace(/\s*\((Tap to reopen|Auto-restoring\.\.\.)\)\s*$/i, '').trim() || null;
  }

  function pairingKey(deckName) {
    return KEYS.PAIRING_PREFIX + deckName;
  }
  function cursorKey(deckName, epubName) {
    return KEYS.CURSOR_PREFIX + deckName + '__' + epubName;
  }

  async function savePairing(deckName, epubName) {
    if (!deckName || !epubName) return;
    await setPref(pairingKey(deckName), epubName);
  }
  async function getPairedEpub(deckName) {
    if (!deckName) return null;
    return await getPref(pairingKey(deckName));
  }
  async function saveCursor(deckName, epubName, idx) {
    if (!deckName || !epubName || idx < 0) return;
    await setPref(cursorKey(deckName, epubName), idx);
  }
  async function getCursor(deckName, epubName) {
    if (!deckName || !epubName) return -1;
    const v = await getPref(cursorKey(deckName, epubName));
    const n = parseInt(v);
    return Number.isFinite(n) ? n : -1;
  }

  // -------- Audiobook + SRT deck-pairing helpers --------

  async function saveAudiobookPairing(deckName, cachePath, displayName) {
    if (!deckName || !cachePath) return;
    await setPref(KEYS.AUDIO_PAIR_PREFIX + deckName, cachePath);
    if (displayName) await setPref(KEYS.AUDIO_NAME_PREFIX + deckName, displayName);
  }
  async function getAudiobookPairing(deckName) {
    if (!deckName) return null;
    let path = await getPref(KEYS.AUDIO_PAIR_PREFIX + deckName);
    let name = await getPref(KEYS.AUDIO_NAME_PREFIX + deckName);
    // Fallback: when legacy prefs are missing (older title, or post-rehydrate
    // edge case), read straight from the active title's attachment.
    if (!path && window._activeTitleId && window.titleStore) {
      try {
        const titles = await window.titleStore.list();
        const t = titles.find(x => x.id === window._activeTitleId);
        const ab = t?.attachments?.audiobook;
        if (ab?.cachePath) { path = ab.cachePath; name = name || ab.name; }
      } catch (e) {}
    }
    if (!path) return null;
    return { path, name: name || 'audiobook' };
  }
  async function saveSrtPairing(deckName, cachePath, displayName) {
    if (!deckName || !cachePath) return;
    await setPref(KEYS.SRT_PAIR_PREFIX + deckName, cachePath);
    if (displayName) await setPref(KEYS.SRT_NAME_PREFIX + deckName, displayName);
  }
  // A pairing pref that points at a dead file (SRT detached in the title
  // builder, or a cache path from an older app container) keeps failing the
  // audio-mode SRT load AND blocks the auto-transcription branch, which is
  // gated on "no SRT". Callers clear it on a definitive read failure; the
  // titleStore attachment fallback is untouched, so a temporarily
  // unavailable-but-real SRT recovers on its own.
  async function clearSrtPairing(deckName) {
    if (!deckName) return;
    try { await setPref(KEYS.SRT_PAIR_PREFIX + deckName, ''); } catch (_) {}
    try { await setPref(KEYS.SRT_NAME_PREFIX + deckName, ''); } catch (_) {}
  }
  window.clearSrtPairingForDeck = clearSrtPairing;

  async function getSrtPairing(deckName) {
    if (!deckName) return null;
    let path = await getPref(KEYS.SRT_PAIR_PREFIX + deckName);
    let name = await getPref(KEYS.SRT_NAME_PREFIX + deckName);
    if (!path && window._activeTitleId && window.titleStore) {
      try {
        const titles = await window.titleStore.list();
        const t = titles.find(x => x.id === window._activeTitleId);
        const sr = t?.attachments?.srt;
        if (sr?.cachePath) { path = sr.cachePath; name = name || sr.name; }
      } catch (e) {}
    }
    if (!path) return null;
    return { path, name: name || 'subtitles' };
  }
  async function saveAudiobookLastPosition(deckName, ms, chunkIdx, listenTs) {
    if (!deckName) return;
    if (Number.isFinite(ms) && ms >= 0) {
      await setPref(KEYS.AUDIO_LAST_POS_PREFIX + deckName, Math.floor(ms));
    }
    if (Number.isFinite(chunkIdx) && chunkIdx >= 0) {
      await setPref(KEYS.AUDIO_LAST_CHUNK_PREFIX + deckName, chunkIdx);
    }
    // Last-LISTENED wall clock (not last-saved: the foreground reconcile saves
    // without listening). Powers the smart rewind across cold boots.
    if (Number.isFinite(listenTs) && listenTs > 0) {
      await setPref(KEYS.AUDIO_LAST_TS_PREFIX + deckName, Math.floor(listenTs));
    }
  }
  // Expose deck-pairing getters to the shell so it can grey out tabs for
  // modes the current title doesn't enable.
  window.getEpubPairingForDeck = async (deck) => deck ? await getPairedEpub(deck) : null;
  window.getAudiobookPairingForDeck = async (deck) => deck ? await getAudiobookPairing(deck) : null;
  window.getSrtPairingForDeck = async (deck) => deck ? await getSrtPairing(deck) : null;

  async function getAudiobookLastPosition(deckName) {
    if (!deckName) return { ms: 0, chunkIdx: -1, ts: 0 };
    const ms = parseInt(await getPref(KEYS.AUDIO_LAST_POS_PREFIX + deckName));
    const chunkIdx = parseInt(await getPref(KEYS.AUDIO_LAST_CHUNK_PREFIX + deckName));
    const ts = parseInt(await getPref(KEYS.AUDIO_LAST_TS_PREFIX + deckName));   // last-listened wall clock
    return {
      ms: Number.isFinite(ms) ? ms : 0,
      chunkIdx: Number.isFinite(chunkIdx) ? chunkIdx : -1,
      ts: Number.isFinite(ts) ? ts : 0
    };
  }

  function formatSec(total) {
    total = Math.floor(total);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`;
  }

  function startTimer() {
    if (timerStart !== null) return;
    timerStart = Date.now();
    const label = document.getElementById('readingTimerLabel');
    timerInterval = setInterval(() => {
      const sessionSec = (Date.now() - timerStart) / 1000;
      if (label) label.textContent = formatSec(cumulativeSec + sessionSec);
    }, 1000);
  }

  async function stopTimer() {
    if (timerStart === null) return;
    const sessionSec = (Date.now() - timerStart) / 1000;
    cumulativeSec += sessionSec;
    timerStart = null;
    clearInterval(timerInterval);
    timerInterval = null;
    await setPref(KEYS.TIME_SEC, Math.floor(cumulativeSec));
    rlog(`Timer stopped: session ${sessionSec.toFixed(1)}s, cumulative ${cumulativeSec.toFixed(0)}s`);
  }

  function ensureFontOverrideStyle() {
    if (document.getElementById('readingFontOverride')) return;
    const style = document.createElement('style');
    style.id = 'readingFontOverride';
    style.textContent = `
      #readingModeContent, #readingModeContent * {
        font-family: var(--reader-font, serif) !important;
      }
      #readingModeContent {
        font-size: var(--reader-font-size, 1.1rem);
        background: #000000;
      }
      #readingModeContent .reading-chunk {
        transition: background-color 0.25s ease;
        border-radius: 3px;
      }
      /* Active chunk: text-color recolor (matches Android shadowing flow).
         No box / no background — Japanese text stays readable, and the
         mode-color text is enough signal that this is the active line. */
      #readingModeContent .reading-chunk.active {
        color: color-mix(in srgb, var(--accent-read, #4caf50) 75%, white 25%);
      }
      /* Up-swipe selection: paint the chunk in mode color so the user
         sees that the swipe registered. The cue-precise highlight (CSS
         Custom Highlight API) draws on top for the exact cue range when
         abChunkToCue has a mapping. This chunk-level style is the fallback
         when the cue map is missing OR when CSS.highlights isn't supported. */
      #readingModeContent .reading-chunk.long-press-armed { /* no-op */ }
      #readingModeContent .reading-chunk.pending {
        background-color: color-mix(in srgb, var(--accent-read, #4caf50) 14%, transparent);
        box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent-read, #4caf50) 50%, transparent);
        border-radius: 4px;
      }
      /* When a cue-precise highlight IS active, drop the chunk-level tint
         so the cue underline isn't competing with a colored box. */
      body.has-cue-highlight #readingModeContent .reading-chunk.pending {
        background-color: transparent;
        box-shadow: none;
      }
      #readingModeContent, #readingModeContent .reading-chunk {
        -webkit-user-select: none;
        user-select: none;
        -webkit-touch-callout: none;
        -webkit-tap-highlight-color: transparent;
      }
      /* In reading mode, dict-frags should be invisible until highlighted.
         Override the global rgba(0,0,0,0.1) background applied by enhanced-dictionary.js. */
      #readingModeContent .dict-frag {
        background-color: transparent !important;
      }
      #readingModeContent .dict-frag.highlight {
        background-color: var(--reader-highlight-bg, rgba(0,255,204,0.22)) !important;
        color: inherit !important;
      }
      #readingTimerLabel.paused { color: #ff5555 !important; }
      #readingFloatingControls {
        position: fixed; z-index: 2900;
        display: flex; gap: 4px; padding: 4px;
        background: rgba(34,34,34,0.95);
        border: 1px solid #555; border-radius: 999px;
        box-shadow: 0 6px 24px rgba(0,0,0,0.6);
      }
      #readingFloatingControls button {
        background: transparent; color: #fff; border: none;
        padding: 8px 12px; font-size: 16px; border-radius: 999px;
        min-width: 36px;
      }
      #readingFloatingControls button:active {
        background: rgba(255,255,255,0.15);
      }
      #readingModeToolbar.hidden {
        transform: translateY(-110%) !important;
      }
      #readingModeContent.vertical {
        writing-mode: vertical-rl;
        -webkit-writing-mode: vertical-rl;
        text-orientation: mixed;
        -webkit-text-orientation: mixed;
        overflow-x: auto !important;
        overflow-y: hidden !important;
        height: 100%;
        /* Lock the scroll origin in vertical-rl so the start-of-text edge
           stays fixed — iOS WebKit sometimes "snaps back" to scrollLeft=0
           after a layout change (dict popup, font resize, etc.). */
        overscroll-behavior: contain;
        -webkit-overflow-scrolling: touch;
      }
      /* Lock horizontal scrolling in horizontal mode — chunks that overflow
         their inline-axis should clip, never become a hidden scrollable. */
      #readingModeContent:not(.vertical) {
        overscroll-behavior: contain;
      }
      #readingModeContent.vertical hr {
        border: 0 !important;
        border-right: 1px solid #333 !important;
        margin: 0 32px !important;
        height: auto !important;
        width: 0 !important;
        align-self: stretch;
      }
    `;
    document.head.appendChild(style);
  }

  async function applyFontPrefs() {
   try {
    ensureFontOverrideStyle();
    // Parallelize the 5 prefs reads. Capacitor's Preferences plugin does a
    // JNI hop per call (~50–100 ms on Android), so sequencing 5 of them
    // was eating 250–500 ms on every reader open. Promise.all collapses
    // that to roughly the cost of the slowest single call.
    const [font, size, vertical, hi, auto] = await Promise.all([
      getPref(KEYS.FONT),
      getPref(KEYS.FONT_SIZE),
      getPref(KEYS.VERTICAL),
      getPref(KEYS.HIGHLIGHT),
      getPref(KEYS.AUTO_ADVANCE)
    ]);
    document.documentElement.style.setProperty('--reader-font', font || 'serif');
    document.documentElement.style.setProperty('--reader-font-size', (size || '1.875') + 'rem');
    // Writing mode: vertical-rl on Android (Chromium WebView has solid
    // support), horizontal on iOS. iOS WKWebView has chronic vertical-rl
    // layout bugs — the chunk's backing store gets corrupted whenever a
    // popup opens / a CSS var changes / any reflow happens, producing
    // the "screen goes black after dict opens" report. Going horizontal
    // sidesteps the entire bug class. The gesture map still works:
    // up/down scroll = page advance, FAST up/down swipe (thresholded by
    // SWIPE_MIN_DELTA + SWIPE_MAX_TIME) = Anki / play.
    const isIOS = window.Capacitor?.getPlatform?.() === 'ios';
    applyVertical(!isIOS);
    applyHighlightColor(hi || DEFAULT_HIGHLIGHT);
    // Default to STOP at cue end. User must explicitly enable
    // auto-advance via the Preferences toggle (auto === 'true').
    window.readingAutoAdvance = auto === 'true';
   } catch (e) {
    // Never let font-pref application bubble an unhandled rejection — under
    // extreme memory pressure (e.g. a huge deck loading) this path has thrown
    // "Maximum call stack size exceeded", which would otherwise brick boot.
    try { rlog && rlog('applyFontPrefs failed: ' + (e?.message || e)); } catch (_) {}
   }
  }

  function hexToRgba(hex, alpha) {
    let h = (hex || '').replace('#', '');
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
      return `rgba(0,255,204,${alpha})`;
    }
    return `rgba(${r},${g},${b},${alpha})`;
  }

  function applyHighlightColor(hex) {
    document.documentElement.style.setProperty('--reader-highlight-bg', hexToRgba(hex, 0.22));
    document.documentElement.style.setProperty('--reader-highlight-ring', hexToRgba(hex, 0.45));
  }
  // Derive the reading highlight color from the current read-mode accent.
  // Called on startup and whenever mode colors change so the highlight
  // tracks the user's chosen read accent automatically.
  function applyHighlightFromAccent() {
    const cs = getComputedStyle(document.body);
    const hex = (cs.getPropertyValue('--accent-read').trim()) || '#4caf50';
    applyHighlightColor(hex);
  }
  // Re-derive when mode colors update (Preferences → Mode accent colors).
  window.addEventListener('shell:mode-change', applyHighlightFromAccent);
  // Also poll once after each storage write — mode-colors.js writes the
  // CSS var on every picker change. We catch up on next render tick.
  document.addEventListener('DOMContentLoaded', applyHighlightFromAccent);
  if (document.readyState !== 'loading') queueMicrotask(applyHighlightFromAccent);

  function applyVertical(vertical) {
    const content = document.getElementById('readingModeContent');
    if (!content) return;
    // Remember the current chunk so we can scroll it back into view after
    // WebKit recomputes layout for the new writing-mode (otherwise the
    // viewport snaps to origin, which in vertical-rl looks like "back
    // to the beginning of the book").
    const targetIdx = lastMatchedIdx >= 0 ? lastMatchedIdx : -1;
    content.classList.toggle('vertical', !!vertical);
    if (targetIdx >= 0 && chunks[targetIdx]) {
      // Two-frame restore covers both the immediate reflow and any deferred
      // layer-tree work iOS WebKit kicks off after writing-mode changes.
      const recenter = () => {
        try {
          const el = chunks[targetIdx];
          if (el && typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
          }
        } catch (e) {}
      };
      requestAnimationFrame(() => { recenter(); requestAnimationFrame(recenter); });
    }
  }
  window.applyReaderVerticalNow = applyVertical;

  function showToolbar() {
    const tb = document.getElementById('readingModeToolbar');
    if (!tb) return;
    tb.classList.remove('hidden');
    toolbarShown = true;
  }
  function hideToolbar() {
    const tb = document.getElementById('readingModeToolbar');
    if (!tb) return;
    tb.classList.add('hidden');
    toolbarShown = false;
  }
  function toggleToolbar() {
    if (toolbarShown) hideToolbar();
    else showToolbar();
  }

  function refreshPlayPauseButton() {
    const btn = document.getElementById('readingPlayPauseBtn');
    if (!btn) return;
    const playing = typeof window.isReadingPlaying === 'function' && window.isReadingPlaying();
    btn.textContent = playing ? '⏸' : '▶';
  }

  function startPlayStatePoll() {
    if (playStatePollInterval) return;
    playStatePollInterval = setInterval(refreshPlayPauseButton, 600);
  }
  function stopPlayStatePoll() {
    if (!playStatePollInterval) return;
    clearInterval(playStatePollInterval);
    playStatePollInterval = null;
  }

  window.toggleReadingPlaybackUI = function () {
    if (typeof window.toggleReadingPlayback === 'function') {
      window.toggleReadingPlayback();
    }
    refreshPlayPauseButton();
  };

  const LONG_PRESS_MS = 500;
  // Looser thresholds — the user reported having to swipe 2-3 times before
  // down-swipe-to-play registered. 60px / 400ms missed slow swipes on
  // vertical-rl content. 36px / 700ms catches the natural finger motion
  // without producing false positives against actual scroll (which still
  // sets the `moved` flag and short-circuits at touchend).
  const SWIPE_MIN_DELTA = 36;     // px
  const SWIPE_MAX_TIME = 700;     // ms
  let longPressTimer = null;
  let longPressFired = false;
  let floatingControlsTimer = null;
  let pendingChunk = null;
  let totalBookChars = 0;     // RAW char total — flat-text coordinate (cue align / highlight)
  let totalBookJpChars = 0;   // Japanese-only total (ttu standard) — what we DISPLAY
  let progressMode = 0; // 0=percent, 1=current/total, 2=remaining
  let progressBarShown = false;

  function clearPendingChunk() {
    // Sweep all .pending chunks, not just the tracked one. Same race
    // protection as clearActiveHighlight — pendingChunk can fall out of
    // sync with the DOM during fast scroll on iOS, leaving green-tinted
    // chunks stranded across the page (the smear the user keeps seeing).
    const content = document.getElementById('readingModeContent');
    if (content) {
      content.querySelectorAll('.reading-chunk.pending').forEach(el =>
        el.classList.remove('pending'));
    }
    pendingChunk = null;
    try { if (window.CSS?.highlights) CSS.highlights.delete('cue-pending'); } catch (e) {}
  }

  function setPendingChunk(chunk) {
    if (!chunk) return;
    if (pendingChunk && pendingChunk !== chunk) {
      pendingChunk.classList.remove('pending');
    }
    pendingChunk = chunk;
    chunk.classList.add('pending');
    // Set cue-precise pending highlight: dashed underline on the chunk's
    // matched SRT cue text only (never on surrounding sentence chars).
    const cIdx = chunks.indexOf(chunk);
    if (abChunkToCue && cIdx >= 0) {
      const cueIdx = abChunkToCue[cIdx];
      const cueText = (cueIdx >= 0 && abCues[cueIdx]) ? abCues[cueIdx].text : '';
      if (cueText) setCueHighlightFor('cue-pending', cIdx, cueText);
      else { try { CSS.highlights.delete('cue-pending'); } catch (e) {} }
    }
  }

  function handleDownSwipe() {
    if (pendingChunk) {
      const target = pendingChunk;
      clearPendingChunk();
      seekToChunk(target);
      // seekToChunk → updateCardIndex → displayCard plays the new card.
      // If audio happened to be paused before, ensure it's playing now.
      if (typeof window.isReadingPlaying === 'function' && !window.isReadingPlaying() &&
          typeof window.toggleReadingPlayback === 'function') {
        window.toggleReadingPlayback();
      }
      refreshPlayPauseButton();
      return;
    }
    if (typeof window.toggleReadingPlayback === 'function') {
      window.toggleReadingPlayback();
      refreshPlayPauseButton();
    }
  }

  function handleUpSwipe(chunk) {
    if (!chunk) return;
    setPendingChunk(chunk);
    showSelectionActionPopup(chunk);
  }

  // Small floating popup with two actions — COPY (cue text only) and
  // ADD TO ANKI (which itself opens the waveform editor for audio).
  // Position is clamped to a safe viewport area so the user can always
  // reach the buttons, regardless of where the chunk landed.
  function showSelectionActionPopup(chunk) {
    hideSelectionActionPopup();
    if (!chunk) return;
    // Prefer the matched SRT cue's text (so the selection is precisely the
    // subtitle the user heard); fall back to the chunk text if no map.
    let text = '';
    const cIdx = chunks.indexOf(chunk);
    if (abChunkToCue && cIdx >= 0) {
      const cueIdx = abChunkToCue[cIdx];
      if (cueIdx >= 0 && abCues?.[cueIdx]) text = abCues[cueIdx].text;
    }
    if (!text) text = textWithoutRuby(chunk).trim();
    if (!text) return;
    const rect = chunk.getBoundingClientRect();
    const pop = document.createElement('div');
    pop.id = 'readSelectionPopup';
    pop.style.cssText = `
      position:fixed; z-index:2800;
      background:var(--panel,#161616); color:var(--text,#e8e8e8);
      border:1px solid var(--border,#2a2a2a); border-radius:8px;
      padding:6px; display:flex; gap:6px; font-size:.78rem;
      box-shadow:0 8px 24px rgba(0,0,0,0.6);
      max-width:92vw;
    `;
    const mkBtn = (label, fn) => {
      const b = document.createElement('button');
      b.className = 'btn';
      b.style.cssText = 'padding:8px 14px;font-size:.74rem;letter-spacing:.1em;text-transform:uppercase;font-weight:700;';
      b.textContent = label;
      b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
      return b;
    };
    pop.appendChild(mkBtn('Copy', () => {
      try { navigator.clipboard.writeText(text); } catch (e) {}
      hideSelectionActionPopup();
    }));
    pop.appendChild(mkBtn('Add to Anki', async () => {
      hideSelectionActionPopup();
      await sendChunkToAnki(chunk, text);
    }));
    document.body.appendChild(pop);
    // Position: above the chunk if room, below if not, else clamped to a
    // safe band that stays clear of the top header (~48px) and bottom bar
    // (~36px) so it's always reachable.
    const popRect = pop.getBoundingClientRect();
    const TOP_MARGIN = 64;
    const BOTTOM_MARGIN = 72;
    let top = rect.top - popRect.height - 10;
    if (top < TOP_MARGIN) top = rect.bottom + 8;
    const maxTop = window.innerHeight - popRect.height - BOTTOM_MARGIN;
    if (top > maxTop) top = maxTop;
    top = Math.max(TOP_MARGIN, top);
    let left = rect.left + (rect.width - popRect.width) / 2;
    left = Math.max(8, Math.min(window.innerWidth - popRect.width - 8, left));
    pop.style.left = Math.round(left) + 'px';
    pop.style.top  = Math.round(top) + 'px';
    setTimeout(() => {
      const dismiss = (e) => {
        if (pop.contains(e.target)) return;
        hideSelectionActionPopup();
        document.removeEventListener('touchstart', dismiss, true);
        document.removeEventListener('mousedown', dismiss, true);
      };
      document.addEventListener('touchstart', dismiss, true);
      document.addEventListener('mousedown', dismiss, true);
    }, 0);
  }
  function hideSelectionActionPopup() {
    const p = document.getElementById('readSelectionPopup');
    if (p) p.remove();
  }

  // Resolve the audiobook range a chunk corresponds to (via chunkToCue map).
  function chunkCueRange(chunk) {
    if (!abChunkToCue || !abAudioPath || !chunk) return null;
    const i = chunks.indexOf(chunk);
    if (i < 0) return null;
    const cueIdx = abChunkToCue[i];
    if (cueIdx < 0 || !abCues?.[cueIdx]) return null;
    return { srcPath: abAudioPath, startMs: abCues[cueIdx].startMs, endMs: abCues[cueIdx].endMs };
  }

  async function adjustAudioForChunk(chunk) {
    const r = chunkCueRange(chunk);
    if (!r) { alert('This sentence has no matched audiobook cue.'); return; }
    if (!window.waveform?.edit) return;
    const text = textWithoutRuby(chunk).trim();
    // Locate the anchor cue so the editor can expose text-range handles.
    const chunkIdx = chunks.indexOf(chunk);
    const cueIdx = (chunkIdx >= 0 && abChunkToCue) ? abChunkToCue[chunkIdx] : -1;
    const adjusted = await window.waveform.edit({
      srcPath: r.srcPath,
      startMs: Math.round(r.startMs),
      endMs:   Math.round(r.endMs),
      title: text,
      cues: abCues,
      cueIndex: cueIdx
    });
    if (!adjusted) return;
    // Persist override on the chunk's dataset so a subsequent Add-to-Anki
    // (or Adjust) uses the new bounds.
    chunk.dataset.audioStartMs = Math.round(adjusted.startMs);
    chunk.dataset.audioEndMs   = Math.round(adjusted.endMs);
  }

  async function sendChunkToAnki(chunk, text) {
    if (!window.sendToAnki) { alert('Anki integration not loaded'); return; }
    // Bounds: chunk-level override (set by Adjust audio) wins; else cue range.
    let startMs = chunk.dataset.audioStartMs ? parseInt(chunk.dataset.audioStartMs) : NaN;
    let endMs   = chunk.dataset.audioEndMs   ? parseInt(chunk.dataset.audioEndMs)   : NaN;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      const r = chunkCueRange(chunk);
      if (r) { startMs = Math.round(r.startMs); endMs = Math.round(r.endMs); }
    }
    let audioData = '';
    let finalText = text;
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && abAudioPath &&
        window.Capacitor?.Plugins?.AudioSlicer) {
      // Let user fine-tune before send. Cancel = abort.
      const chunkIdx = chunks.indexOf(chunk);
      const cueIdx = (chunkIdx >= 0 && abChunkToCue) ? abChunkToCue[chunkIdx] : -1;
      const adjusted = await window.waveform.edit({
        srcPath: abAudioPath, startMs, endMs, title: text,
        cues: abCues, cueIndex: cueIdx
      });
      if (!adjusted) return;
      if (adjusted.text) finalText = adjusted.text;
      try {
        // Anki audio export contract: ALWAYS 1.0x. AudioSlicer.slice does
        // raw frame copy (MP3) or MediaMuxer remux (M4A) from the source
        // file at native speed — it ignores window.audioPlaybackRate by
        // design. The user's listening speed only affects in-app playback
        // (bg.play({rate})), never the file written for Anki.
        const slice = await window.Capacitor.Plugins.AudioSlicer.slice({
          srcPath: abAudioPath,
          startMs: Math.round(adjusted.startMs),
          endMs:   Math.round(adjusted.endMs)
        });
        if (slice?.path && typeof window.cacheFileToDataUri === 'function') {
          audioData = await window.cacheFileToDataUri(slice.path, slice.mime || 'audio/mp4');
          console.log('[read-anki] slice bytes=' + (audioData?.length || 0) + ' mime=' + (slice.mime || ''));
        }
      } catch (e) { console.warn('slice for Anki:', e); }
    }
    // Image: prefer Title cover for non-deck titles.
    let imageData = '';
    try {
      if (window._activeTitleId && window.titleStore?.list) {
        const titles = await window.titleStore.list();
        const tit = titles.find(t => t.id === window._activeTitleId);
        if (tit?.attachments?.cover?.dataUri) imageData = tit.attachments.cover.dataUri;
      }
    } catch (e) {}
    await window.sendToAnki({ expression: finalText, imageData, audioData });
  }

  // NO-OP placeholder for backward compatibility — the reader no longer
  // wraps chunks into per-char spans. caretRangeFromPoint + CSS Custom
  // Highlight API replaced the wrap path so iOS WKWebView never has to
  // relayout the chunk's render tree in vertical-rl (the source of the
  // "screen goes black after dictionary opens" crash).
  function wrapChunkForLookup() { /* deprecated */ }

  // Walk the chunk's text nodes in display order, skipping rt/rp (ruby
  // readings). Returns { textNodes, flatText } where flatText is the
  // concatenation of nodeValues — used to compute char-level offsets.
  function flattenChunkText(chunk) {
    const walker = document.createTreeWalker(chunk, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        let cur = node.parentNode;
        while (cur && cur !== chunk) {
          if (cur.tagName === 'RT' || cur.tagName === 'RP') return NodeFilter.FILTER_REJECT;
          cur = cur.parentNode;
        }
        return node.nodeValue && node.nodeValue.length ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    const textNodes = [];
    let flatText = '';
    let n;
    while ((n = walker.nextNode())) { textNodes.push(n); flatText += n.nodeValue; }
    return { textNodes, flatText };
  }

  // Paint the lookup highlight via CSS Custom Highlight API. No DOM
  // mutation — the chunk's render tree is untouched.
  function setReaderDictHighlight(chunk, textNodes, charStart, length) {
    if (!window.CSS?.highlights || typeof Highlight === 'undefined') return;
    if (!textNodes.length) { CSS.highlights.delete('reader-dict-lookup'); return; }
    let acc = 0, sNode = null, sOff = 0, eNode = null, eOff = 0;
    const charEnd = charStart + length;
    for (const node of textNodes) {
      const next = acc + node.nodeValue.length;
      if (sNode === null && charStart < next) {
        sNode = node; sOff = charStart - acc;
      }
      if (charEnd <= next) {
        eNode = node; eOff = charEnd - acc; break;
      }
      acc = next;
    }
    if (!sNode) { CSS.highlights.delete('reader-dict-lookup'); return; }
    if (!eNode) {
      eNode = textNodes[textNodes.length - 1];
      eOff = eNode.nodeValue.length;
    }
    try {
      const range = new Range();
      range.setStart(sNode, sOff);
      range.setEnd(eNode, Math.min(eOff, eNode.nodeValue.length));
      CSS.highlights.set('reader-dict-lookup', new Highlight(range));
    } catch (e) {
      try { CSS.highlights.delete('reader-dict-lookup'); } catch (er) {}
    }
  }
  function clearReaderDictHighlight() {
    try { window._dictLookupHl?.clear?.(); } catch (e) {}
    try { CSS.highlights?.delete?.('reader-dict-lookup'); } catch (e) {}
  }
  // Expose so dict popup-close can clear it.
  window._clearReaderDictHighlight = clearReaderDictHighlight;

  async function lookupAtPoint(chunk, x, y) {
    if (typeof window.performDictLookupAtPosition !== 'function') {
      rlog('Dictionary not available (performDictLookupAtPosition missing)');
      return;
    }
    rlog(`lookupAtPoint x=${x} y=${y} chunk=${chunks.indexOf(chunk)}`);
    // Flatten the chunk's text upfront — we'll use this either as the
    // direct source of truth, or as the fallback if caretRangeFromPoint
    // can't resolve cleanly on iOS.
    const { textNodes, flatText } = flattenChunkText(chunk);
    if (!textNodes.length || !flatText) {
      rlog('lookupAtPoint: chunk has no text nodes');
      return;
    }

    // Try caretRangeFromPoint. iOS WKWebView sometimes returns a Range
    // whose startContainer is an element (e.g. a wrapping <ruby> base
    // span); when that happens, walk into the first text descendant.
    const caret = (document.caretRangeFromPoint?.(x, y)) ||
                  (document.caretPositionFromPoint?.(x, y));
    let node = caret ? (caret.startContainer || caret.offsetNode) : null;
    let offset = caret ? ((caret.startContainer ? caret.startOffset : caret.offset) | 0) : 0;
    if (node && node.nodeType !== 3) {
      // Walk down to first text node, prefer one in our chunk.
      const tw = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      const t = tw.nextNode();
      if (t && chunk.contains(t)) { node = t; offset = 0; }
      else { node = null; }
    }

    // If caret didn't land cleanly inside our chunk, fall back to a
    // bounding-rect search: walk every text node in the chunk and find
    // the character whose client rect contains (x, y).
    let charIndex = -1;
    if (node && chunk.contains(node)) {
      // Skip if on rt/rp.
      let p = node.parentNode, skip = false;
      while (p && p !== chunk) {
        if (p.tagName === 'RT' || p.tagName === 'RP') { skip = true; break; }
        p = p.parentNode;
      }
      if (!skip) {
        // caretRangeFromPoint snaps to the nearest character BOUNDARY, so a tap
        // past a glyph's midpoint returns the next boundary → the word would
        // start one char too far in the reading direction ("misses the first
        // letter", device-dependent on Android). Correct to the glyph whose box
        // actually contains the tap (parallels reading-mode-paged.js).
        try {
          const _len = node.nodeValue ? node.nodeValue.length : 0;
          const _in = (s, e) => {
            if (s < 0 || e > _len || s >= e) return false;
            const rr = document.createRange(); rr.setStart(node, s); rr.setEnd(node, e);
            const rcs = rr.getClientRects();
            for (let i = 0; i < rcs.length; i++) { const rc = rcs[i];
              if (x >= rc.left - 0.5 && x <= rc.right + 0.5 && y >= rc.top - 0.5 && y <= rc.bottom + 0.5) return true; }
            return false;
          };
          if (!_in(offset, offset + 1) && _in(offset - 1, offset)) offset = offset - 1;
        } catch (_) {}
        let acc = 0;
        for (const tn of textNodes) {
          if (tn === node) { charIndex = acc + offset; break; }
          acc += tn.nodeValue.length;
        }
      }
    }
    if (charIndex < 0 || charIndex >= flatText.length) {
      // Fallback: use Range bounding rects to find the char under (x,y).
      const r = new Range();
      let acc = 0;
      outer:
      for (const tn of textNodes) {
        for (let i = 0; i < tn.nodeValue.length; i++) {
          r.setStart(tn, i);
          r.setEnd(tn, i + 1);
          const rect = r.getBoundingClientRect();
          if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
            charIndex = acc + i;
            break outer;
          }
        }
        acc += tn.nodeValue.length;
      }
      // Last resort: tap was on a chunk but no exact char — use chunk start.
      if (charIndex < 0) {
        rlog(`lookupAtPoint: caret + bounding-rect both failed, using chunk start`);
        charIndex = 0;
      } else {
        rlog(`lookupAtPoint: bounding-rect fallback found char ${charIndex}`);
      }
    } else {
      rlog(`lookupAtPoint: caret resolved char ${charIndex}`);
    }
    if (charIndex >= flatText.length) charIndex = flatText.length - 1;

    // Establish Anki context: sentence, card AND audiobook cue range
    // come from the TAPPED chunk — not from whatever cue happens to be
    // currently playing. (Bug: previously the Anki "Add" used the
    // playing cue, sending the wrong audio + sentence for the word.)
    const cardIdx = findCardForChunk(chunk);
    const card = (cardIdx >= 0 && Array.isArray(window.allNotes)) ? window.allNotes[cardIdx] : null;
    const chunkIdxLocal = chunks.indexOf(chunk);
    let cueAudioPath = null, cueStartMs = null, cueEndMs = null, cueText = '', cueIdxOut = -1;
    if (abChunkToCue && chunkIdxLocal >= 0) {
      let cueIdx = abChunkToCue[chunkIdxLocal];
      // Fallback when this chunk has no directly mapped cue: walk neighbor
      // chunks outward looking for one with a cue. Without this, dict
      // lookups in unmapped sentences fell back to the currently-playing
      // cue's audio — which sent the wrong sentence to Anki (user's bug
      // report: "if a word is looked up in a sentence that is NOT
      // selected it should use the SRT including the looked up word").
      if (cueIdx < 0) {
        for (let i = 1; i < 8 && (chunkIdxLocal - i >= 0 || chunkIdxLocal + i < chunks.length); i++) {
          if (chunkIdxLocal - i >= 0 && abChunkToCue[chunkIdxLocal - i] >= 0) {
            cueIdx = abChunkToCue[chunkIdxLocal - i];
            rlog(`lookupAtPoint: chunk ${chunkIdxLocal} unmapped, using prev cue from chunk ${chunkIdxLocal - i}`);
            break;
          }
          if (chunkIdxLocal + i < chunks.length && abChunkToCue[chunkIdxLocal + i] >= 0) {
            cueIdx = abChunkToCue[chunkIdxLocal + i];
            rlog(`lookupAtPoint: chunk ${chunkIdxLocal} unmapped, using next cue from chunk ${chunkIdxLocal + i}`);
            break;
          }
        }
      }
      if (cueIdx >= 0 && abCues[cueIdx]) {
        cueAudioPath = abAudioPath;
        cueStartMs = abCues[cueIdx].startMs;
        cueEndMs   = abCues[cueIdx].endMs;
        cueText    = abCues[cueIdx].text;
        cueIdxOut  = cueIdx;
      }
    }
    window.lookupContext = {
      source: 'reading',
      card,
      cardIdx,
      sentence: cueText || textWithoutRuby(chunk),
      cueAudioPath,
      cueStartMs,
      cueEndMs,
      cueIndex: cueIdxOut,
      cues: abCues
    };

    try {
      await window.performDictLookupAtPosition(chunk, textNodes, flatText, charIndex, setReaderDictHighlight);
    } catch (e) {
      rlog(`Dictionary error: ${e.message}`);
    }
  }

  // Locate which card (in window.allNotes) corresponds to a chunk.
  // Prefer the cached cardIdx if syncReadingToCard already matched this chunk;
  // otherwise scan allNotes forward from currentCardIndex.
  function findCardForChunk(chunk) {
    if (!chunk) return -1;
    if (chunk.dataset.cardIdx) {
      const i = parseInt(chunk.dataset.cardIdx);
      if (Number.isFinite(i) && Array.isArray(window.allNotes) && i >= 0 && i < window.allNotes.length) {
        return i;
      }
    }
    const notes = window.allNotes;
    if (!Array.isArray(notes) || !notes.length) return -1;
    const chunkNorm = chunk.dataset.norm || '';
    if (!chunkNorm) return -1;
    const cur = Math.max(0, window.currentCardIndex | 0);
    // Search outward from current index.
    for (let dist = 0; dist < notes.length; dist++) {
      for (const dir of [+1, -1]) {
        const i = cur + dir * dist;
        if (i < 0 || i >= notes.length) continue;
        const exp = notes[i] && notes[i].expression;
        if (!exp) continue;
        const expNorm = normalizeText(textWithoutRubyFromHtml(exp));
        if (!expNorm) continue;
        if (chunkNorm === expNorm || chunkNorm.includes(expNorm) || expNorm.includes(chunkNorm)) {
          return i;
        }
      }
    }
    return -1;
  }

  function hideFloatingControls() {
    const m = document.getElementById('readingFloatingControls');
    if (m) m.remove();
    if (floatingControlsTimer) {
      clearTimeout(floatingControlsTimer);
      floatingControlsTimer = null;
    }
  }

  function showFloatingControls(x, y) {
    hideFloatingControls();
    const wrap = document.createElement('div');
    wrap.id = 'readingFloatingControls';

    const mkBtn = (label, onTap) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      const fire = (e) => {
        e.stopPropagation();
        e.preventDefault();
        onTap();
        refreshPlayPauseButton();
        // Refresh local play/pause label.
        const playBtn = wrap.querySelector('[data-action="play"]');
        if (playBtn) {
          const playing = typeof window.isReadingPlaying === 'function' && window.isReadingPlaying();
          playBtn.textContent = playing ? '⏸' : '▶';
        }
      };
      b.addEventListener('click', fire);
      b.addEventListener('touchend', fire, { passive: false });
      return b;
    };

    const prevBtn = mkBtn('⏮', () => { if (window.goToPreviousCard) window.goToPreviousCard(); });
    const playing = typeof window.isReadingPlaying === 'function' && window.isReadingPlaying();
    const playBtn = mkBtn(playing ? '⏸' : '▶', () => {
      if (typeof window.toggleReadingPlayback === 'function') window.toggleReadingPlayback();
    });
    playBtn.dataset.action = 'play';
    const nextBtn = mkBtn('⏭', () => { if (window.goToNextCard) window.goToNextCard(); });

    wrap.appendChild(prevBtn);
    wrap.appendChild(playBtn);
    wrap.appendChild(nextBtn);
    document.body.appendChild(wrap);

    // Position near tap; clamp to viewport. Prefer above the tap when possible.
    const rect = wrap.getBoundingClientRect();
    let px = x - rect.width / 2;
    let py = y - rect.height - 14; // above the tap
    if (py < 8) py = y + 14;        // not enough room above → below
    px = Math.min(Math.max(8, px), window.innerWidth - rect.width - 8);
    py = Math.min(Math.max(8, py), window.innerHeight - rect.height - 8);
    wrap.style.left = px + 'px';
    wrap.style.top = py + 'px';

    // Auto-dismiss after 4s.
    floatingControlsTimer = setTimeout(hideFloatingControls, 4000);

    // Dismiss on outside tap.
    setTimeout(() => {
      const dismiss = (e) => {
        if (wrap.contains(e.target)) return;
        hideFloatingControls();
        document.removeEventListener('touchstart', dismiss, true);
        document.removeEventListener('mousedown', dismiss, true);
      };
      document.addEventListener('touchstart', dismiss, true);
      document.addEventListener('mousedown', dismiss, true);
    }, 0);
  }

  function seekToChunk(chunk) {
    if (!chunk) return;
    // Resolve target card BEFORE any visual change. setActive used to tag
    // chunk.dataset.cardIdx with the current (old) index, which then made
    // findCardForChunk return the old card and updateCardIndex no-op.
    const cardIdx = findCardForChunk(chunk);
    const chunkIdx = chunks.indexOf(chunk);

    if (cardIdx >= 0) {
      const oldCardIdx = window.currentCardIndex;
      if (typeof window.updateCardIndex === 'function') {
        window.updateCardIndex(cardIdx);
      } else if (Array.isArray(window.allNotes)) {
        window.currentCardIndex = cardIdx;
        if (typeof window.displayCard === 'function') window.displayCard();
      }
      // If the card didn't change, displayCard wasn't called and the highlight
      // didn't move. Force it to land on the chunk the user picked.
      if (cardIdx === oldCardIdx && chunkIdx >= 0) {
        setActive(chunkIdx);
        tagChunkWithCard(chunkIdx, cardIdx);
      }
    } else if (chunkIdx >= 0) {
      // No matching card; just highlight visually.
      setActive(chunkIdx);
    }
  }

  function handleLongPressOnChunk(chunk /* , x, y */) {
    if (!chunk) return;
    chunk.classList.remove('long-press-armed');
    // Long press = seek playback to this sentence ("region selection").
    seekToChunk(chunk);
  }

  function installContentTapHandler() {
    const content = document.getElementById('readingModeContent');
    if (!content || content.dataset.tapInstalled === '1') return;
    content.dataset.tapInstalled = '1';
    let tStart = 0, xStart = 0, yStart = 0, moved = false;
    let pressedChunk = null;
    let pressedX = 0, pressedY = 0;
    let startScrollTop = 0, startScrollLeft = 0;

    const clearLongPress = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
      if (pressedChunk) pressedChunk.classList.remove('long-press-armed');
    };

    content.addEventListener('touchstart', (e) => {
      if (!e.touches?.[0]) return;
      markInteraction();
      // Clear any stale pending-chunk selection from a prior swipe — it
      // shouldn't linger across a fresh scroll. Without this, the user
      // saw green-tinted chunks accumulating as they scrolled through
      // the book after even one accidental up-swipe.
      if (typeof clearPendingChunk === 'function') clearPendingChunk();
      hideSelectionActionPopup();
      // If the dictionary popup is open, any tap inside the EPUB content area
      // should close it (and NOT trigger a new lookup or any other gesture).
      const popup = document.getElementById('dictPopup');
      if (popup && popup.style.display !== 'none' && !popup.contains(e.target)) {
        popup.style.display = 'none';
        popup.innerHTML = '';
        tStart = -1; // mark this touch sequence as "consumed"
        return;
      }
      tStart = Date.now();
      xStart = e.touches[0].clientX;
      yStart = e.touches[0].clientY;
      pressedX = xStart;
      pressedY = yStart;
      moved = false;
      longPressFired = false;
      startScrollTop = content.scrollTop;
      startScrollLeft = content.scrollLeft;
      hideFloatingControls();
      pressedChunk = e.target && e.target.closest ? e.target.closest('.reading-chunk') : null;
      if (pressedChunk) {
        pressedChunk.classList.add('long-press-armed');
        longPressTimer = setTimeout(() => {
          longPressFired = true;
          handleLongPressOnChunk(pressedChunk, pressedX, pressedY);
        }, LONG_PRESS_MS);
      }
    }, { passive: true });

    content.addEventListener('touchmove', (e) => {
      if (!e.touches?.[0]) return;
      const dx = Math.abs(e.touches[0].clientX - xStart);
      const dy = Math.abs(e.touches[0].clientY - yStart);
      // 16px threshold (was 10) — iOS touch reports a few px of jitter on
      // a stationary finger, and the 10px gate was killing dict lookups
      // in horizontal mode (any pre-touchend movement turned tap → scroll
      // and bailed before reaching lookupAtPoint).
      if (dx > 16 || dy > 16) {
        moved = true;
        clearLongPress();
      }
    }, { passive: true });

    content.addEventListener('touchend', (e) => {
      // Touch that was consumed by outside-tap-to-close on the dict popup.
      if (tStart < 0) {
        tStart = 0;
        return;
      }
      const touch = e.changedTouches && e.changedTouches[0];
      const targetChunk = e.target && e.target.closest ? e.target.closest('.reading-chunk') : null;
      const wasLongPress = longPressFired;
      clearLongPress();

      if (wasLongPress) return; // long-press already handled (seek)
      if (e.target && e.target.closest('button, a, input, select, textarea')) return;

      const dt = Date.now() - tStart;
      const dx = touch ? (touch.clientX - xStart) : 0;
      const dy = touch ? (touch.clientY - yStart) : 0;
      const adx = Math.abs(dx), ady = Math.abs(dy);

      // Gesture axis depends on writing mode:
      //   vertical-rl (Android): page advance is horizontal scroll, so a
      //     fast VERTICAL swipe is a free gesture. Up = select-to-Anki,
      //     down = play/pause.
      //   horizontal (iOS): page advance is vertical scroll, so a fast
      //     HORIZONTAL swipe is the free gesture. Left = select-to-Anki,
      //     right = play/pause. (Up/down swipes would collide with scroll
      //     intent.)
      const isVertical = content.classList.contains('vertical');
      if (isVertical) {
        // Skip vertical swipes that began in the OS edge zones (notification
        // shade up top / app switcher at the bottom).
        if (dt < SWIPE_MAX_TIME && ady > SWIPE_MIN_DELTA && ady > adx * 2 && adx < 24
            && !window._inSystemGestureZone?.(yStart)) {
          if (dy < 0) { if (targetChunk) handleUpSwipe(targetChunk); }
          else        { handleDownSwipe(); }
          return;
        }
      } else {
        if (dt < SWIPE_MAX_TIME && adx > SWIPE_MIN_DELTA && adx > ady * 2 && ady < 24) {
          if (dx < 0) { if (targetChunk) handleUpSwipe(targetChunk); }
          else        { handleDownSwipe(); }
          return;
        }
      }

      if (moved) return; // ordinary scroll/drag
      if (dt > LONG_PRESS_MS - 20) return;

      if (targetChunk) {
        // Short tap on a chunk → dictionary lookup at the touched character.
        lookupAtPoint(targetChunk, pressedX, pressedY);
        return;
      }
      // Empty / margin tap. Bottom 90 px toggles the inside-reading progress
      // bar (book %). Other margins toggle the shell chrome (full-screen).
      const bottomZone = 90; // px
      if (pressedY > window.innerHeight - bottomZone) {
        toggleProgressBar();
      } else if (typeof window.shellToggleChrome === 'function') {
        window.shellToggleChrome();
      }
    }, { passive: true });

    content.addEventListener('touchcancel', clearLongPress, { passive: true });
  }

  function refreshTimerUI() {
    const label = document.getElementById('readingTimerLabel');
    const bigBtn = document.getElementById('readerTimerBigBtn');
    const running = timerStart !== null;
    if (label) {
      label.classList.toggle('paused', !running);
      if (!running) label.textContent = formatSec(cumulativeSec);
    }
    if (bigBtn) {
      bigBtn.textContent = running ? 'Pause Timer' : 'Start Timer';
      bigBtn.style.background = running ? '#4caf50' : '#f44336';
    }
  }

  function refreshStatsModal() {
    // Pull live values from the per-mode stats module. The modal lays out
    // three side-by-side sections (CARD / READ / AUDIO).
    const s = window.stats;
    if (!s) return;
    const setText = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    const setRunning = (id, running) => {
      const el = document.getElementById(id);
      if (el) el.dataset.running = running ? '1' : '0';
    };

    const cardSec  = s.getCardSec();
    const readSec  = s.getReadSec();
    const audioSec = s.getAudioSec();

    setText('statsCardTime',  formatSec(cardSec));
    setText('statsCardCount', s.getCardCount().toLocaleString());
    const cardChars = (typeof s.getCardChars === 'function') ? s.getCardChars() : 0;
    setText('statsCardChars', cardChars.toLocaleString());
    if (cardSec < 1 || cardChars === 0) {
      setText('statsCardRate', '—');
    } else {
      setText('statsCardRate', Math.round(cardChars / (cardSec / 3600)).toLocaleString());
    }
    setRunning('statsCard', s.isRunning('card'));

    setText('statsReadTime',  formatSec(readSec));
    // Live chars from stats.js (chunk-based, persisted across orientations).
    // Falls back to the legacy cumulativeChars only if the new tracker
    // isn't exposed yet.
    const readChars = (typeof s.getReadChars === 'function')
      ? s.getReadChars()
      : cumulativeChars;
    setText('statsReadChars', readChars.toLocaleString());
    if (readSec < 1 || readChars === 0) {
      setText('statsReadRate', '—');
    } else {
      setText('statsReadRate', Math.round(readChars / (readSec / 3600)).toLocaleString());
    }
    setRunning('statsRead', s.isRunning('read'));

    setText('statsAudioTime', formatSec(audioSec));
    // Watch listening: separate line under the audio total (hidden until any).
    try {
      const wSec = (typeof s.getWatchSec === 'function') ? s.getWatchSec() : 0;
      const wRow = document.getElementById('statsAudioWatchRow');
      if (wRow) wRow.style.display = wSec >= 60 ? '' : 'none';
      setText('statsAudioWatchTime', formatSec(wSec));
    } catch (_) {}
    const audioChars = (typeof s.getAudioChars === 'function') ? s.getAudioChars() : 0;
    setText('statsAudioChars', audioChars.toLocaleString());
    if (audioSec < 1 || audioChars === 0) {
      setText('statsAudioRate', '—');
    } else {
      setText('statsAudioRate', Math.round(audioChars / (audioSec / 3600)).toLocaleString());
    }
    setRunning('statsAudio', s.isRunning('audio'));

    // Video Titles — own bucket (stats.js `video`): shown once it has ever
    // accrued, or while a video is running right now.
    try {
      const vSec = (typeof s.getVideoSec === 'function') ? s.getVideoSec() : 0;
      const vChars = (typeof s.getVideoChars === 'function') ? s.getVideoChars() : 0;
      const vRun = s.isRunning('video');
      const vBlock = document.getElementById('statsVideo');
      if (vBlock) vBlock.style.display = (vSec >= 1 || vChars > 0 || vRun) ? '' : 'none';
      setText('statsVideoTime', formatSec(vSec));
      setText('statsVideoChars', vChars.toLocaleString());
      setText('statsVideoRate', (vSec < 1 || vChars === 0) ? '—' : Math.round(vChars / (vSec / 3600)).toLocaleString());
      setRunning('statsVideo', vRun);
    } catch (_) {}

    // AI material (Characters / Timeline / Scenes pages) — time only.
    const aiSec = (typeof s.getAiSec === 'function') ? s.getAiSec() : 0;
    setText('statsAiTime', formatSec(aiSec));
    setRunning('statsAi', s.isRunning('ai'));

    // Vocab review (SRS overlay) — time only, split out from AI material.
    const srsSec = (typeof s.getSrsSec === 'function') ? s.getSrsSec() : 0;
    setText('statsSrsTime', formatSec(srsSec));
    setRunning('statsSrs', s.isRunning('srs'));
  }

  let statsRefreshTimer = null;

  // ---- Inactivity auto-pause ------------------------------------------------
  const INACTIVITY_MS = 60000;
  let lastInteractionMs = Date.now();
  let inactivityInterval = null;
  let autoStoppedByInactivity = false;

  function markInteraction() {
    lastInteractionMs = Date.now();
    if (autoStoppedByInactivity && timerStart === null) {
      autoStoppedByInactivity = false;
      startTimer();
      refreshTimerUI();
    }
  }
  window.markReadingInteraction = markInteraction;

  // Strict post-pause rule (user, 2026-08-26): the timer stops 10 s after the
  // PLAYHEAD stops, unless the user has interacted since (scroll/tap = still
  // reading silently — then the normal 60 s idle rule applies instead). Any
  // interaction after the auto-stop revives the timer (markInteraction).
  const PLAYHEAD_STOP_GRACE_MS = 10000;
  let _watchWasPlaying = false;
  let _playheadStopAt = 0;
  function startInactivityWatcher() {
    if (inactivityInterval) return;
    lastInteractionMs = Date.now();
    inactivityInterval = setInterval(() => {
      if (timerStart === null) return; // already paused (manually or auto)
      const playing = (typeof window.isReadingPlaying === 'function' && window.isReadingPlaying()) ||
                      !!window._bgPlaying;
      if (playing) {
        lastInteractionMs = Date.now(); // playback counts as active
        _watchWasPlaying = true;
        _playheadStopAt = 0;
        return;
      }
      if (_watchWasPlaying) { _watchWasPlaying = false; _playheadStopAt = Date.now(); }
      if (_playheadStopAt && lastInteractionMs <= _playheadStopAt &&
          Date.now() - _playheadStopAt >= PLAYHEAD_STOP_GRACE_MS) {
        _playheadStopAt = 0;
        autoStoppedByInactivity = true;
        stopTimer();
        refreshTimerUI();
        rlog('Timer auto-paused (10 s after playhead stop)');
        return;
      }
      if (Date.now() - lastInteractionMs >= INACTIVITY_MS) {
        autoStoppedByInactivity = true;
        stopTimer();
        refreshTimerUI();
        rlog('Timer auto-paused (1 min idle, no audio)');
      }
    }, 2000);
  }
  function stopInactivityWatcher() {
    if (!inactivityInterval) return;
    clearInterval(inactivityInterval);
    inactivityInterval = null;
  }

  // Snapshot for the shell's persistent timer label (shell polls this).
  // Returns the timer of the currently active mode.
  window.getReadingTimerState = function () {
    const s = window.stats;
    if (!s) return { running: false, totalSec: 0 };
    // Delegate to stats.js's own mode resolution (not a duplicate here) —
    // it already knows a video Title in mode-audio reports as 'video', a
    // separate timer/color from plain audiobook listening. A local copy of
    // this logic previously always said 'audio', so the header pill kept
    // showing the (correctly idle) audio timer while video's own timer
    // silently ran underneath — looked exactly like "stuck at 0:00, paused".
    const mode = s.currentMode();
    return { running: s.isRunning(mode), totalSec: s.liveTotal(mode) };
  };

  // Snapshot of reading-mode progress for the unified bottom bar.
  window.getReadProgress = function () {
    const p = progressForIdx(lastMatchedIdx);
    return { current: p.current, total: p.total, pct: p.pct };
  };
  // Jump reading mode to a target character offset (resolves to nearest chunk).
  window.jumpReadingToChars = function (targetChars) {
    // targetChars is in JP-only units (the value the progress bar / jump
    // prompt show), so resolve it through the parallel jpOff/jpLen table.
    if (!chunks || !chunks.length || !totalBookJpChars) return;
    const target = Math.max(0, Math.min(totalBookJpChars, Math.floor(targetChars)));
    // Pick the chunk whose [off, off+len) contains the target.
    let best = 0;
    for (let i = 0; i < chunks.length; i++) {
      const off = parseInt(chunks[i].dataset.jpOff) || 0;
      const len = parseInt(chunks[i].dataset.jpLen) || 0;
      if (target < off + len) { best = i; break; }
      best = i;
    }
    setActive(best);
    const el = chunks[best];
    const content = document.getElementById('readingModeContent');
    if (el && content) content.scrollTop = el.offsetTop - 100;
    refreshProgressBar();
  };

  // Cross-mode sync: when switching INTO card mode, jump the card index
  // to wherever the user was — audio cue if playing, otherwise reader cursor.
  // Sets a global flag so displayCard skips its bg.play() (audio is already
  // running at the right position; restarting would cause a back-jump).
  window.syncCardToCurrentCue = function (prevMode) {
    if (!Array.isArray(window.allNotes)) return;
    const isSrt = !!window.allNotes[0]?.isSrtCard;

    // Pick the most reliable source-of-truth for "where the user is".
    // Order: audio cue → reader cursor (lastMatchedIdx → chunk → cue).
    // Ownership gate: abCurrentCueIdx belongs to the audio context the engine
    // has LOADED — on a title open the new title's notes are in while the
    // engine may still hold the PREVIOUS title's cues, and syncing from that
    // cursor persisted the old title's position into the new title's card
    // index. Treat the cue as unknown instead.
    let cueIdx = abEngineOwnsActiveDeck() ? abCurrentCueIdx : -1;
    // Coming from READ with audio PAUSED: the user's reading line is fresher
    // than where the audio last stopped (silent read-ahead is normal) —
    // prefer the live paged read cursor. While playing, the audio cue stays
    // the source of truth (continuous-mode follow).
    if (prevMode === 'read' && !window._bgPlaying &&
        typeof window._pagedReadCueIdx === 'function') {
      const rc = window._pagedReadCueIdx();
      if (Number.isFinite(rc) && rc >= 0) cueIdx = rc;
    }
    if (cueIdx < 0 && abChunkToCue && lastMatchedIdx >= 0) {
      const mapped = abChunkToCue[lastMatchedIdx];
      if (mapped >= 0) cueIdx = mapped;
    }

    let target = -1;
    if (isSrt) {
      // SRT-cards mode: map the live cue → its card. With combined cards one
      // card holds several cues (window._srtCueToCard); otherwise cue == card.
      const map = window._srtCueToCard;
      target = (map && cueIdx >= 0 && cueIdx < map.length) ? map[cueIdx] : cueIdx;
    } else if (abCueToChunk && cueIdx >= 0) {
      // Deck-card mode: cue → chunk → card via tagged dataset.
      const chunkIdx = abCueToChunk[cueIdx];
      if (chunkIdx >= 0 && chunks[chunkIdx]) {
        const tagged = parseInt(chunks[chunkIdx].dataset.cardIdx);
        if (Number.isFinite(tagged)) target = tagged;
      }
    }
    if (target < 0 || target === window.currentCardIndex) return;
    window._skipNextCardAudioRestart = true;
    if (typeof window.updateCardIndex === 'function') window.updateCardIndex(target);
  };

  // Audio-mode progress (mm:ss / mm:ss + percent) for the unified bar.
  window.getAudioProgress = function () {
    const ms = abPositionRef.ms || 0;
    const dur = abPositionRef.durMs || 0;
    return { ms, dur, pct: dur ? (ms / dur) * 100 : 0 };
  };
  window.jumpAudioToMs = async function (targetMs) {
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (!bg) return;
    window._audioStatsSeekTs = Date.now();   // jumped-over span wasn't heard — stats anchor, don't credit
    try { await bg.seek({ ms: Math.max(0, Math.round(targetMs)) }); } catch (e) {}
  };

  window.toggleReadingTimer = function () {
    // Toggle the CURRENT mode's stats timer — which is what the shell
    // pill + timer menu read from. Legacy `timerStart` is kept in sync
    // (used by some refresh helpers + the legacy stats fields).
    const s = window.stats;
    const mode = s ? s.currentMode() : 'card';
    if (s && s.isRunning(mode)) {
      s.stopMode(mode);
      if (timerStart !== null) stopTimer();
    } else {
      if (s) s.startMode(mode);
      if (timerStart === null && mode === 'read') startTimer();
    }
    refreshTimerUI();
    refreshStatsModal();
  };

  window.openReadingStats = async function () {
    const modal = document.getElementById('readingStatsModal');
    if (!modal) return;
    // Auto-pause playback when stats opens — user is reviewing stats,
    // not using the app actively.
    if (typeof window.isReadingPlaying === 'function' && window.isReadingPlaying() &&
        typeof window.toggleReadingPlayback === 'function') {
      window.toggleReadingPlayback();
      refreshPlayPauseButton();
    }
    if (timerStart !== null) await stopTimer();
    // Per-mode timers (stats.js): stop whichever is running.
    if (window.stats?.stopAll) window.stats.stopAll();
    modal.style.display = 'flex';
    refreshTimerUI();
    refreshStatsModal();
    // Re-render the yesterday section if it was left expanded — a rollover
    // since the last open would otherwise show a stale snapshot.
    const ySection = document.getElementById('statsYesterdaySection');
    if (ySection && ySection.style.display !== 'none') renderYesterdayStats();
    if (statsRefreshTimer) clearInterval(statsRefreshTimer);
    statsRefreshTimer = setInterval(refreshStatsModal, 1000);
  };

  window.closeReadingStats = function () {
    const modal = document.getElementById('readingStatsModal');
    if (modal) modal.style.display = 'none';
    if (statsRefreshTimer) {
      clearInterval(statsRefreshTimer);
      statsRefreshTimer = null;
    }
  };

  // "Yesterday's stats" — static render of the 3 AM-boundary snapshot
  // (STATS_PREV_V1) saved by the stats.js daily rollover.
  function renderYesterdayStats() {
    const snap = window.stats?.getYesterday ? window.stats.getYesterday() : null;
    const empty = document.getElementById('statsYesterdayEmpty');
    const body = document.getElementById('statsYesterdayBody');
    if (!snap) {
      if (empty) empty.style.display = '';
      if (body) body.style.display = 'none';
      return;
    }
    if (empty) empty.style.display = 'none';
    if (body) body.style.display = '';
    const setText = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    const rate = (sec, chars) => (sec < 1 || !chars) ? '—' : Math.round(chars / (sec / 3600)).toLocaleString();
    const c = snap.modes.card || {};
    const r = snap.modes.read || {};
    const a = snap.modes.audio || {};
    const ai = snap.modes.ai || {};
    setText('statsYesterdayDay', snap.day || '');
    setText('statsYCardTime',  formatSec(c.sec || 0));
    setText('statsYCardCount', (c.cards || 0).toLocaleString());
    setText('statsYCardChars', (c.chars || 0).toLocaleString());
    setText('statsYCardRate',  rate(c.sec || 0, c.chars || 0));
    setText('statsYReadTime',  formatSec(r.sec || 0));
    setText('statsYReadChars', (r.chars || 0).toLocaleString());
    setText('statsYReadRate',  rate(r.sec || 0, r.chars || 0));
    setText('statsYAudioTime',  formatSec(a.sec || 0));
    setText('statsYAudioChars', (a.chars || 0).toLocaleString());
    setText('statsYAudioRate',  rate(a.sec || 0, a.chars || 0));
    const v = snap.modes.video || {};
    const vBlock = document.getElementById('statsYVideo');
    if (vBlock) vBlock.style.display = ((v.sec || 0) >= 60 || (v.chars || 0) > 0) ? '' : 'none';
    setText('statsYVideoTime',  formatSec(v.sec || 0));
    setText('statsYVideoChars', (v.chars || 0).toLocaleString());
    setText('statsYVideoRate',  rate(v.sec || 0, v.chars || 0));
    setText('statsYAiTime',     formatSec(ai.sec || 0));
  }

  window.toggleYesterdayStats = function () {
    const section = document.getElementById('statsYesterdaySection');
    if (!section) return;
    if (section.style.display !== 'none') {
      section.style.display = 'none';
      return;
    }
    renderYesterdayStats();
    section.style.display = '';
  };

  window.resetReadingTimer = async function () {
    cumulativeSec = 0;
    cumulativeChars = 0;
    if (timerStart !== null) {
      timerStart = Date.now();
    }
    chunks.forEach(c => { delete c.dataset.counted; });
    await setPref(KEYS.TIME_SEC, 0);
    await setPref(KEYS.CHARS, 0);
    // Reset all per-mode stats counters.
    if (window.stats?.resetAll) window.stats.resetAll();
    refreshTimerUI();
    refreshStatsModal();
    const label = document.getElementById('readingTimerLabel');
    if (label && timerStart !== null) label.textContent = formatSec(0);
  };

  // Reset a single mode's stats (card / read / audio). Wired to the
  // per-section "Reset" buttons in the stats modal.
  window.resetReadingTimerFor = function (mode) {
    if (!mode) return;
    if (mode === 'read') { cumulativeChars = 0; cumulativeSec = 0; }
    if (window.stats?.resetMode) window.stats.resetMode(mode);
    refreshStatsModal();
  };

  // 3 AM daily rollover (stats.js checkRollover) — the legacy read-timer
  // counters are a parallel store to stats.js, so the rollover resets them
  // through this hook exactly like resetReadingTimer does (minus the
  // stats.resetAll the rollover already performed itself). stats.js loads
  // before this file, so a boot-time rollover leaves the pending flag and
  // we consume it on registration.
  window._statsDayRolloverLegacyReset = function () {
    cumulativeSec = 0;
    cumulativeChars = 0;
    if (timerStart !== null) timerStart = Date.now();
    chunks.forEach(c => { delete c.dataset.counted; });
    setPref(KEYS.TIME_SEC, 0);
    setPref(KEYS.CHARS, 0);
    refreshTimerUI();
    refreshStatsModal();
  };
  if (window._statsLegacyDayResetPending) {
    window._statsLegacyDayResetPending = false;
    try { window._statsDayRolloverLegacyReset(); } catch (e) {}
  }

  window.readingAnkiCount = window.readingAnkiCount || 0;

  // Strip ruby annotations (furigana) so the normalized text matches the SRT/deck text.
  function textWithoutRuby(el) {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('rt, rp').forEach(n => n.remove());
    return clone.textContent || '';
  }

  // Normalize for matching: strip whitespace and common JP/EN punctuation, lowercase.
  function normalizeText(s) {
    if (!s) return '';
    return s
      .replace(/[\s　]+/g, '')
      .replace(/[「」『』、。・…！？!?,.;:""'']/g, '')
      .toLowerCase();
  }

  // Split a block's innerHTML into per-sentence pieces. Honors:
  //   - sentence terminators 。！？
  //   - trailing closing quotes 」』")】 stick to the preceding sentence
  //   - never split inside HTML tags
  //   - never split inside <rt> or <rp> (furigana)
  //   - if the boundary lands inside open inline tags (em, span, b...),
  //     close them in the preceding sentence and reopen them in the next.
  function splitHtmlIntoSentences(html) {
    const out = [];
    let buf = '';
    let i = 0;
    let inTag = false;
    const tagStack = [];
    const closing = (n) => /^<\/([a-zA-Z][a-zA-Z0-9]*)/.exec(n);
    const opening = (n) => /^<([a-zA-Z][a-zA-Z0-9]*)([^>]*)>/.exec(n);
    const isRtOpen = (s) => /^<rt[\s>]/.test(s) || /^<rp[\s>]/.test(s);
    const isRtClose = (s) => /^<\/(rt|rp)>/.test(s);
    const inRuby = () => tagStack.some(t => t === 'rt' || t === 'rp');

    while (i < html.length) {
      const ch = html[i];
      if (ch === '<' && !inTag) {
        const rest = html.slice(i);
        if (isRtOpen(rest)) {
          tagStack.push(/^<(rt|rp)/.exec(rest)[1]);
        } else if (isRtClose(rest)) {
          // pop matching rt/rp
          for (let k = tagStack.length - 1; k >= 0; k--) {
            if (tagStack[k] === 'rt' || tagStack[k] === 'rp') {
              tagStack.splice(k, 1);
              break;
            }
          }
        } else {
          const c = closing(rest);
          const o = c ? null : opening(rest);
          if (c) {
            const name = c[1].toLowerCase();
            for (let k = tagStack.length - 1; k >= 0; k--) {
              if (tagStack[k] === name) {
                tagStack.splice(k, 1);
                break;
              }
            }
          } else if (o) {
            const name = o[1].toLowerCase();
            const attrs = o[2] || '';
            const selfClosing = /\/\s*$/.test(attrs) ||
              /^(br|img|hr|input|meta|link|source|wbr)$/i.test(name);
            if (!selfClosing) tagStack.push(name);
          }
        }
        inTag = true;
      }
      buf += ch;
      if (ch === '>') {
        inTag = false;
      } else if (!inTag && !inRuby() && (ch === '。' || ch === '！' || ch === '？')) {
        // Absorb trailing closing punctuation into this chunk.
        let j = i + 1;
        while (j < html.length && /[」』""''\)）\]】]/.test(html[j])) {
          buf += html[j];
          j++;
        }
        // If we are inside open inline tags at this point, close them in the
        // current chunk and reopen at the start of the next chunk.
        const open = tagStack.slice();
        if (open.length) {
          const close = open.slice().reverse().map(t => `</${t}>`).join('');
          const reopen = open.map(t => `<${t}>`).join('');
          out.push(buf + close);
          buf = reopen;
        } else {
          out.push(buf);
          buf = '';
        }
        i = j;
        continue;
      }
      i++;
    }
    if (buf.trim()) out.push(buf);
    return out;
  }

  function chunkRenderedContent(root) {
    const blocks = root.querySelectorAll('p, li, blockquote, h1, h2, h3, h4, h5, h6');
    const result = [];
    blocks.forEach(block => {
      const totalNorm = normalizeText(textWithoutRuby(block));
      if (!totalNorm) return;
      const parts = splitHtmlIntoSentences(block.innerHTML);
      if (parts.length <= 1) {
        block.classList.add('reading-chunk');
        block.dataset.norm = totalNorm;
        result.push(block);
        return;
      }
      block.innerHTML = parts.map(p => `<span class="reading-chunk">${p}</span>`).join('');
      block.querySelectorAll(':scope > .reading-chunk').forEach(span => {
        const norm = normalizeText(textWithoutRuby(span));
        if (!norm) {
          // empty after stripping ruby/punct — unwrap
          while (span.firstChild) span.parentNode.insertBefore(span.firstChild, span);
          span.parentNode.removeChild(span);
          return;
        }
        span.dataset.norm = norm;
        result.push(span);
      });
    });
    return result;
  }

  function computeChunkCharOffsets() {
    let acc = 0, jpAcc = 0;
    chunks.forEach(c => {
      const base = textWithoutRuby(c);
      const len = base.length;                                    // RAW: flat-text coordinate
      const jpLen = window.jpCharCount ? window.jpCharCount(base) : len; // JP-only: display/stats
      c.dataset.charOffset = String(acc);
      c.dataset.charLen = String(len);
      c.dataset.jpOff = String(jpAcc);
      c.dataset.jpLen = String(jpLen);
      acc += len;
      jpAcc += jpLen;
    });
    totalBookChars = acc;       // raw coordinate space (cue alignment / highlight)
    totalBookJpChars = jpAcc;   // displayed total — matches ttu / desktop reader
    // Persist for the library's progress display. Namespaced by deck +
    // epub name so each (book,deck) pair tracks separately. Use plain
    // localStorage so the sync library render can read it without a
    // Capacitor Preferences round-trip. Store the JP-only total so the
    // library % uses the same unit as the position written below.
    try {
      const deck = currentDeckName();
      if (deck && currentEpubName) {
        localStorage.setItem('READING_TOTAL_CHARS_' + deck + '_' + currentEpubName, String(jpAcc));
      }
    } catch (e) {}
  }

  function progressForIdx(idx) {
    // Reported in JP-only chars (ttu unit) so the bottom bar / library match
    // the desktop reader. Uses the parallel jpOff/jpLen table, NOT the raw
    // charOffset coordinate space.
    if (idx < 0 || !chunks[idx] || !totalBookJpChars) {
      return { current: 0, total: totalBookJpChars, pct: 0 };
    }
    const c = chunks[idx];
    const off = parseInt(c.dataset.jpOff) || 0;
    const len = parseInt(c.dataset.jpLen) || 0;
    const current = off + len;
    const pct = totalBookJpChars ? (current / totalBookJpChars) * 100 : 0;
    return { current, total: totalBookJpChars, pct };
  }

  function formatProgressLabel(p) {
    if (!p.total) return '—';
    switch (progressMode) {
      case 1:
        return `${p.current.toLocaleString()} / ${p.total.toLocaleString()}`;
      case 2:
        return `${(p.total - p.current).toLocaleString()} left`;
      default:
        return `${p.pct.toFixed(1)}%`;
    }
  }

  function refreshProgressBar() {
    const p = progressForIdx(lastMatchedIdx);
    const fill = document.getElementById('readingProgressFill');
    const label = document.getElementById('readingProgressLabel');
    if (fill) fill.style.width = `${Math.max(0, Math.min(100, p.pct))}%`;
    if (label) label.textContent = formatProgressLabel(p);
  }

  function showProgressBar() {
    const bar = document.getElementById('readingProgressBar');
    if (!bar) return;
    bar.style.transform = 'translateY(0)';
    progressBarShown = true;
    refreshProgressBar();
  }
  function hideProgressBar() {
    const bar = document.getElementById('readingProgressBar');
    if (!bar) return;
    bar.style.transform = 'translateY(110%)';
    progressBarShown = false;
  }
  function toggleProgressBar() {
    if (progressBarShown) hideProgressBar();
    else showProgressBar();
  }

  window.cycleReadingProgressMode = function () {
    progressMode = (progressMode + 1) % 3;
    setPref(KEYS.PROGRESS_MODE, String(progressMode));
    refreshProgressBar();
  };

  function clearActiveHighlight() {
    // Belt-and-suspenders: the "green smear" the user has been seeing
    // through every iteration is multiple chunks carrying the .active
    // class simultaneously — `lastMatchedIdx` gets out of sync with the
    // DOM during fast iOS scroll, and the old single-index cleanup leaves
    // orphaned green chunks behind. Sweep the whole tree so the invariant
    // ("at most one .active chunk") is guaranteed regardless of any race.
    const content = document.getElementById('readingModeContent');
    if (content) {
      content.querySelectorAll('.reading-chunk.active').forEach(el =>
        el.classList.remove('active'));
    }
  }

  // iOS ruby-base fix: WebKit's ::highlight() color reaches the furigana (rt)
  // but NOT the kanji BASE inside <ruby>, so the active cue's kanji stayed white
  // on iOS. We instead color the EXISTING <ruby> elements within the active cue's
  // range via a class (no DOM mutation → safe in the vertical-rl WKWebView path
  // that crashes on structural reflow). Shared by both readers; both call these.
  if (!window._applyCueRubyColor) {
    window._cueRubyEls = [];
    window._clearCueRubyColor = function () {
      const arr = window._cueRubyEls || [];
      for (let i = 0; i < arr.length; i++) { try { arr[i].classList.remove('cue-ruby-active'); } catch (_) {} }
      window._cueRubyEls = [];
    };
    window._applyCueRubyColor = function (range /*, anchorChunk (unused) */) {
      window._clearCueRubyColor();
      if (!range) return;
      const out = [];
      try {
        const chunkOf = (node) => {
          let n = (node && node.nodeType === 3) ? node.parentNode : node;
          while (n && !(n.classList && n.classList.contains('reading-chunk'))) n = n.parentNode;
          return n;
        };
        // Scope the <ruby> query to the smallest correct subtree: the single chunk
        // when the cue stays in one (the overwhelmingly common case → cheap), else
        // the range's common ancestor. querySelectorAll('ruby') is nesting-safe
        // (no DOM-sibling assumption); intersectsNode filters to the cue range.
        const sc = chunkOf(range.startContainer);
        const ec = chunkOf(range.endContainer);
        let root = (sc && sc === ec) ? sc : range.commonAncestorContainer;
        if (root && root.nodeType === 3) root = root.parentNode;
        if (!root || !root.querySelectorAll) return;
        const rubies = root.querySelectorAll('ruby');
        for (let i = 0; i < rubies.length; i++) {
          try { if (range.intersectsNode(rubies[i])) { rubies[i].classList.add('cue-ruby-active'); out.push(rubies[i]); } } catch (_) {}
        }
      } catch (_) {}
      window._cueRubyEls = out;
    };
  }

  // Cue-precise highlight. Uses CSS Custom Highlight API to mark just the
  // characters of the currently-playing SRT cue inside a chunk (without
  // mutating the DOM). Falls back silently if the API is unavailable.
  function clearCueHighlight() {
    try { if (window.CSS?.highlights) CSS.highlights.delete('cue-active'); } catch (e) {}
    try { window._clearCueRubyColor && window._clearCueRubyColor(); } catch (e) {}
    document.body.classList.remove('has-cue-highlight');
  }
  function setCueHighlight(chunkIdx, cueText) {
    setCueHighlightFor('cue-active', chunkIdx, cueText);
    if (document.body && CSS.highlights?.has?.('cue-active')) {
      document.body.classList.add('has-cue-highlight');
    } else {
      document.body.classList.remove('has-cue-highlight');
    }
  }
  // The green cue highlight belongs to this LEGACY reader only. With the paged
  // reader in use (always, unless the PAGED_DISABLE kill switch is set) it
  // must never register: these ranges sit on the hidden legacy DOM, use this
  // reader's own cue map, and ::highlight paint bleeds onto visible text on
  // WebKit — a green line in the wrong place.
  function _legacyCueHlOn() {
    try { return localStorage.getItem('PAGED_DISABLE') === '1'; } catch (_) { return false; }
  }
  function setCueHighlightFor(name, chunkIdx, cueText) {
    if (!_legacyCueHlOn() || !window.CSS?.highlights || typeof Highlight === 'undefined' || !cueText) {
      try { CSS.highlights?.delete?.(name); } catch (e) {}
      return;
    }
    const chunk = chunks[chunkIdx];
    if (!chunk) { try { CSS.highlights.delete(name); } catch (e) {} return; }
    // Collect visible text nodes (skip ruby readings inside <rt>/<rp>).
    const flat = [];
    const walker = document.createTreeWalker(chunk, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        let cur = node.parentNode;
        while (cur && cur !== chunk) {
          if (cur.tagName === 'RT' || cur.tagName === 'RP') return NodeFilter.FILTER_REJECT;
          cur = cur.parentNode;
        }
        return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    let n;
    while ((n = walker.nextNode())) flat.push({ node: n, text: n.nodeValue });
    const flatStr = flat.map(f => f.text).join('');
    const normFlat = normalizeText(flatStr);
    const normCue  = normalizeText(cueText);
    if (!normCue) { clearCueHighlight(); return; }
    const startInNorm = normFlat.indexOf(normCue);
    if (startInNorm < 0) { clearCueHighlight(); return; }
    const endInNorm = startInNorm + normCue.length;
    // Map raw → normalized index by walking once.
    const STRIP = /[\s　「」『』、。・…！？!?,.;:""'']/;
    let rawStart = -1, rawEnd = flatStr.length, rawNormPos = 0;
    for (let i = 0; i < flatStr.length; i++) {
      if (rawStart < 0 && rawNormPos >= startInNorm) rawStart = i;
      if (rawNormPos >= endInNorm) { rawEnd = i; break; }
      if (!STRIP.test(flatStr[i])) rawNormPos++;
    }
    if (rawStart < 0) { clearCueHighlight(); return; }
    // Map raw position back to (node, offset).
    let acc = 0, sNode = null, sOff = 0, eNode = null, eOff = 0;
    for (const f of flat) {
      const next = acc + f.text.length;
      if (sNode === null && rawStart < next) { sNode = f.node; sOff = rawStart - acc; }
      if (eNode === null && rawEnd <= next) { eNode = f.node; eOff = rawEnd - acc; break; }
      acc = next;
    }
    if (sNode === null) { try { CSS.highlights.delete(name); } catch (e) {} return; }
    if (eNode === null) {
      eNode = flat[flat.length - 1].node;
      eOff = flat[flat.length - 1].text.length;
    }
    try {
      const range = new Range();
      range.setStart(sNode, sOff);
      range.setEnd(eNode, Math.min(eOff, eNode.nodeValue.length));
      CSS.highlights.set(name, new Highlight(range));
      // iOS: color the kanji base of any <ruby> in the active cue (see helper).
      if (name === 'cue-active') { try { window._applyCueRubyColor && window._applyCueRubyColor(range, chunk); } catch (_) {} }
    } catch (e) {
      try { CSS.highlights.delete(name); } catch (er) {}
    }
  }

  // Publishes the audiobook range that corresponds to a chunk (via the
  // chunkToCue map). The dictionary uses these to open the waveform editor
  // for "Add word with sentence audio" flows.
  function publishChunkCueRange(idx) {
    try {
      window._currentReadingAudiobookPath = null;
      window._currentReadingCueStartMs = null;
      window._currentReadingCueEndMs   = null;
      if (!abChunkToCue || idx < 0 || !abAudioPath) return;
      const cueIdx = abChunkToCue[idx];
      if (cueIdx < 0 || !abCues?.[cueIdx]) return;
      window._currentReadingAudiobookPath = abAudioPath;
      window._currentReadingCueStartMs    = abCues[cueIdx].startMs;
      window._currentReadingCueEndMs      = abCues[cueIdx].endMs;
    } catch (e) {}
  }

  function setActive(idx, opts) {
    clearActiveHighlight();
    lastMatchedIdx = idx;
    // Mirror to a global so shell.js can capture this snapshot when
    // the user enters audio mode (used by the audio→read reentry
    // modal's "prior reading position" display). Module-local var
    // would otherwise be invisible.
    try { window._readingLastMatchedIdx = idx; } catch (_) {}
    publishChunkCueRange(idx);
    const el = chunks[idx];
    if (!el) return;
    el.classList.add('active');
    if (opts && opts.instantScroll) el.dataset._instantScroll = '1';
    if (opts && opts.center) el.dataset._scrollCenter = '1';
    if (!el.dataset.counted) {
      // Credit the "characters read" stat in JP-only chars so it's the same
      // unit as the card / audio counters (cross-mode consistency).
      const len = window.jpCharCount ? window.jpCharCount(textWithoutRuby(el))
                                      : textWithoutRuby(el).length;
      if (len > 0) {
        // Only credit cumulativeChars when the user is actually in
        // reader mode. setActive is called by the audio cue listener
        // (abUpdateCueDisplay) on every cue advance regardless of
        // which mode is active — so without this gate, pure audio-
        // mode listening with no reader visible would inflate the
        // "characters read" stat. Reading-while-listening (mode-read
        // + audio playing) IS counted, which is the intended
        // definition of reading.
        //
        // We mark dataset.counted regardless so the chunk isn't
        // re-evaluated later. That handles the "user listened in
        // audio mode, switched to reader, the catchup-scroll lands
        // on these same chunks" giant-swoop case — those chunks
        // are already marked from their original audio-mode pass,
        // so the swoop doesn't retroactively credit them.
        if (document.body.classList.contains('mode-read')) {
          cumulativeChars += len;
          setPref(KEYS.CHARS, Math.floor(cumulativeChars));
        }
        el.dataset.counted = '1';
      }
    }
    // Mirror the CURRENT POSITION (chunk's char offset + length) to
    // localStorage so the library card can show actual reading progress —
    // not the cumulative chars-ever-read counter, which would only go up
    // and never reflect where the user is. The position is the END of the
    // active chunk so a freshly-opened book reads 0% and a fully-read
    // book reads 100%.
    try {
      const deck = currentDeckName();
      if (deck && currentEpubName) {
        // JP-only position so the library % matches the JP total stored above.
        const off = parseInt(el.dataset.jpOff) || 0;
        const len = parseInt(el.dataset.jpLen) || 0;
        localStorage.setItem('READING_POS_' + deck + '_' + currentEpubName,
                             String(off + len));
      }
    } catch (e) {}
    const view = document.getElementById('readingModeView');
    if (view && view.style.display !== 'none') {
      paginatedScrollToChunk(el);
    }
    // Always update the progress bar DOM — the bar's fill width has to be
    // correct whether it's currently visible or not, because the user can
    // toggle it on without us re-running setActive. The DOM write is cheap.
    refreshProgressBar();
  }

  // Pseudo-pagination: if the chunk is fully inside the scrollable viewport,
  // do nothing (the highlight just moves within the visible page). If it's
  // not fully visible (advanced past the page edge), smooth-scroll so the
  // chunk lands at the reading-start edge of the viewport.
  //   horizontal mode → top edge
  //   vertical-rl     → right edge (start of inline-flow direction)
  function paginatedScrollToChunk(el) {
    const container = document.getElementById('readingModeContent');
    if (!container) return;
    const isVertical = container.classList.contains('vertical');
    // In vertical-rl, iOS WebKit's scrollIntoView blanks the viewport
    // catastrophically — even with explicit instantScroll/scrollCenter
    // hints we couldn't get a working centered position. SKIP scrolling
    // entirely in vertical-rl; the .active class + text-color recolor
    // make the chunk findable, and the user manually scrolls.
    // (We still do the early-return for non-explicit updates in
    // horizontal mode for parity with the user's Android workflow.)
    if (isVertical) {
      // Clear the dataset flags so they don't pile up.
      delete el.dataset._instantScroll;
      delete el.dataset._scrollCenter;
      return;
    }
    const explicitScroll = !!(el.dataset._instantScroll || el.dataset._scrollCenter);
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    const tol = 2; // px tolerance for "fully visible"

    const fullyVisible =
      eRect.top    >= cRect.top    - tol &&
      eRect.bottom <= cRect.bottom + tol &&
      eRect.left   >= cRect.left   - tol &&
      eRect.right  <= cRect.right  + tol;
    if (fullyVisible && !el.dataset._scrollCenter) return;

    const behavior = el.dataset._instantScroll ? 'instant' : 'smooth';
    const block    = el.dataset._scrollCenter  ? 'center'  : 'start';
    delete el.dataset._instantScroll;
    delete el.dataset._scrollCenter;
    try {
      el.scrollIntoView({ behavior, block, inline: 'start' });
    } catch (e) {
      el.scrollIntoView(true);
    }
  }

  // Tag a chunk with the card index it matches. Only called from
  // syncReadingToCard (audio-driven), where we know the mapping is correct.
  function tagChunkWithCard(idx, cardIdx) {
    const el = chunks[idx];
    if (!el || !Number.isFinite(cardIdx) || cardIdx < 0) return;
    el.dataset.cardIdx = String(cardIdx);
  }

  // Find the first chunk index whose normalized text contains the normalized target.
  function findContainsFrom(targetNorm, startIdx) {
    if (!targetNorm) return -1;
    for (let i = Math.max(0, startIdx); i < chunks.length; i++) {
      if (chunks[i].dataset.norm.includes(targetNorm)) return i;
    }
    return -1;
  }

  // Fuzzy initial alignment: find the first chunk where a substantial prefix of
  // the card text appears. Handles minor edition differences at the start.
  function findInitialAlignment(targetNorm) {
    if (!targetNorm) return -1;
    const minLen = Math.max(6, Math.floor(targetNorm.length * 0.6));
    for (let i = 0; i < chunks.length; i++) {
      const chunkNorm = chunks[i].dataset.norm;
      if (chunkNorm.includes(targetNorm)) return i;
      // Try shrinking prefix from the end down to minLen
      for (let len = targetNorm.length - 1; len >= minLen; len--) {
        if (chunkNorm.includes(targetNorm.slice(0, len))) return i;
      }
    }
    return -1;
  }

  async function syncReadingToCard(expression) {
    if (!chunks.length || !expression) return;
    const target = normalizeText(textWithoutRubyFromHtml(expression));
    if (!target) return;

    let idx = -1;
    if (firstSyncForBook || lastMatchedIdx < 0) {
      idx = findInitialAlignment(target);
      firstSyncForBook = false;
    } else {
      // Steady state: search forward from cursor, then wrap to start.
      idx = findContainsFrom(target, lastMatchedIdx);
      if (idx < 0) idx = findContainsFrom(target, 0);
    }

    if (idx < 0) {
      rlog(`No EPUB chunk matches: "${target.slice(0, 40)}"`);
      return;
    }

    setActive(idx);
    if (typeof window.currentCardIndex === 'number') {
      tagChunkWithCard(idx, window.currentCardIndex);
    }
    const deck = currentDeckName();
    if (deck && currentEpubName) {
      await saveCursor(deck, currentEpubName, idx);
      await savePairing(deck, currentEpubName);
    }
  }

  // card.expression may itself contain HTML (e.g. <ruby>) when sourced from
  // richer fields. Strip tags before normalizing.
  function textWithoutRubyFromHtml(html) {
    if (typeof html !== 'string' || html.indexOf('<') < 0) return html || '';
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    return textWithoutRuby(tmp);
  }

  async function pickReadingEpub() {
    if (!isCap() || !window.Capacitor?.Plugins?.FileAccess) {
      alert('Reading mode requires the native FileAccess plugin.');
      return;
    }
    try {
      const { uri, name } = await window.Capacitor.Plugins.FileAccess.pickFileWithUri();
      rlog(`EPUB picked: ${name}`);
      await setPref(KEYS.EPUB_URI, uri);
      await setPref(KEYS.EPUB_NAME, name);
      await loadEpubFromUri(uri, name);
    } catch (e) {
      const msg = String(e?.message || e);
      if (!msg.toLowerCase().includes('cancel')) rlog(`Pick failed: ${msg}`);
    }
  }

  // -------- Audiobook + SRT picking (paired with the loaded deck) --------

  // After picking either file, if the audio view is open AND both files are
  // now paired, kick off playback automatically.
  async function maybeAutoStartAudio(deck) {
    const view = document.getElementById('audiobookModeView');
    if (!view || view.style.display === 'none') return;
    const audio = await getAudiobookPairing(deck);
    const srt = await getSrtPairing(deck);
    if (audio && srt && typeof window.openAudiobookMode === 'function') {
      window.openAudiobookMode({ seekToCurrentPosition: false });
    } else {
      // Still missing one — re-render the inline picker with updated checkmarks.
      renderInlineAudiobookPicker(!audio, !srt);
    }
  }

  async function pickAudiobookFile() {
    const fa = window.Capacitor?.Plugins?.FileAccess;
    if (!fa) { alert('FileAccess plugin not loaded.'); return; }
    const deck = currentDeckName();
    if (!deck) { alert('Load a deck first so the audiobook can be paired with it.'); return; }
    try {
      const picked = await fa.pickFileWithUri({ kind: 'audio' });
      if (!picked || !picked.uri) return;
      const mat = await fa.materializeToCache({ uri: picked.uri });
      if (!mat || !mat.path) { alert('Audiobook materialize failed.'); return; }
      await saveAudiobookPairing(deck, mat.path, picked.name || 'audiobook');
      rlog(`Audiobook paired with "${deck}": ${picked.name}`);
      await maybeAutoStartAudio(deck);
    } catch (e) {
      const msg = String(e?.message || e);
      if (!msg.toLowerCase().includes('cancel')) alert('Audiobook pick failed: ' + msg);
    }
  }

  async function pickSrtFile() {
    const fa = window.Capacitor?.Plugins?.FileAccess;
    if (!fa) { alert('FileAccess plugin not loaded.'); return; }
    const deck = currentDeckName();
    if (!deck) { alert('Load a deck first so the SRT can be paired with it.'); return; }
    try {
      // 'any' since SRT mime is typically application/x-subrip and not in
      // most picker filters by default.
      const picked = await fa.pickFileWithUri({ kind: 'any' });
      if (!picked || !picked.uri) return;
      const mat = await fa.materializeToCache({ uri: picked.uri });
      if (!mat || !mat.path) { alert('SRT materialize failed.'); return; }
      await saveSrtPairing(deck, mat.path, picked.name || 'subtitles');
      rlog(`SRT paired with "${deck}": ${picked.name}`);
      await maybeAutoStartAudio(deck);
    } catch (e) {
      const msg = String(e?.message || e);
      if (!msg.toLowerCase().includes('cancel')) alert('SRT pick failed: ' + msg);
    }
  }

  window.pickAudiobookFile = pickAudiobookFile;
  window.pickSrtFile = pickSrtFile;

  // -------- Audiobook mode --------

  let abCues = [];
  let abCueToChunk = null;
  let abChunkToCue = null;
  let abCurrentCueIdx = -1;
  // Post-swipe seek guard (wall-clock deadline). A swipe seeks the playhead, but
  // it only ARRIVES at the target after the fade + 150ms lead-in + poll latency;
  // until then, lagging position events would repaint the old/lead-in cue and
  // flicker the display. While set, abUpdateCueDisplay holds the swipe target.
  let _abSeekGuardUntil = 0;
  // Let the paged reader's Set-Playhead jump force the NEXT position event to
  // re-render and re-fire __onPagedCueUpdate, even when the audio lands on the
  // SAME cue index that was already current. Without this, abUpdateCueDisplay's
  // `idx === abCurrentCueIdx` early return swallows the update upstream of the
  // paged green-paint hook — the "Set Playhead → line not highlighted green" bug.
  window._resetAbCueGate = function () { abCurrentCueIdx = -2; };
  let abAudioPath = null;
  let abAudioName = '';
  let abLastSrtName = ''; // name of the SRT used to build the current maps — fingerprint input for cue-alignment cache
  let abListenersAttached = false;
  let abScrubbing = false;
  let abPositionRef = { ms: 0, durMs: 0 };
  // ── Smart rewind (audio mode only) ──
  // After ≥10 min without listening, the next audio-mode resume starts 30s
  // early to re-establish context. Applied only at a paused→playing transition
  // (or to the play({startMs}) target) — never to a running playhead — and the
  // furthest-listened high-water mark is untouched.
  const SMART_REWIND_IDLE_MS = 10 * 60 * 1000;
  const SMART_REWIND_MS = 30 * 1000;
  let _lastListenWallMs = 0;   // wall clock of the last observed playhead ADVANCE
  let _abPrevEventMs = -1;     // advance detector for the position listener
  let abOpenedDeckName = null; // deck that owns the open audio session (save key)
  // ── First-audio-touch-since-boot gate (media-switch place-loss fix) ──
  // A boot-restored card/read cursor is a restore ARTIFACT until either (a) this
  // JS session starts/observes live audio, or (b) the user deliberately
  // navigates. Only while BOTH are false may the seekToCurrentPosition path
  // apply the forward-only native floors below (abApplyNativeFloorsForSeek).
  let _abSessionHadAudio = false;        // transport call issued / live playing tick seen this JS boot
  let _abUserNavigatedSinceBoot = false; // user-initiated card swipe or paged page-turn this JS boot
  let _abPrevStatePlaying = false;       // dedicated prev-playing tracker (NOT window._bgPlaying — app.js overwrites it)
  // User-gesture navigation hook (card swipe in app.js, page turn in the paged
  // reader). Programmatic navigation (boot restore, cue-driven advance,
  // mode-switch reconciliation) must NOT call this.
  window.abMarkUserNav = function () { _abUserNavigatedSinceBoot = true; };

  // Expose abCues + abAudioPath to the paged reader as a fallback —
  // its own loadAudiobookCues can fail silently (title-store missing
  // SRT attachment, deck-pairing miss), leaving pagedCues=0 and
  // breaking Anki audio. The legacy reader, which loads SRT via
  // audio-mode pairing, is the source of truth in those cases.
  Object.defineProperty(window, '__abCues', { get() { return abCues; }, configurable: true });
  Object.defineProperty(window, '__abAudioPath', { get() { return abAudioPath; }, configurable: true });

  // Clear the legacy audiobook context so a title WITHOUT audio (EPUB-only)
  // can't leak the PREVIOUS audio title's cues into the paged reader. The paged
  // reader's cue lookups fall back to window.__abCues when its own pagedCues is
  // empty (`pagedCues?.length ? pagedCues : window.__abCues`), so without this a
  // stale __abCues made findNearestChunkCue bind a phantom "Set playhead" that
  // played the old title's audio, and made ensureGreenOnEnter scroll to a stale
  // cue — clobbering the restored EPUB scroll position. Called by the paged
  // reader's loadAudiobookCues the moment it confirms the title has no audio/SRT.
  window._clearLegacyAudioContext = function () {
    abCues = [];
    abCueToChunk = null;
    abChunkToCue = null;
    abCurrentCueIdx = -1;
    abAudioPath = null;
    abAudioName = '';
    abLastSrtName = '';
    abContextLoadedForDeck = null;
  };

  function abFmtMs(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '–:––';
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    const h = Math.floor(m / 60);
    const ss = String(s % 60).padStart(2, '0');
    const mm = String(m % 60).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
  }

  // Render an inline picker UI inside the audiobook view's cue text area —
  // used when the user opens AUDIO mode but no pairing is set for the deck.
  function renderInlineAudiobookPicker(missingAudio, missingSrt) {
    const cueEl = document.getElementById('audiobookCueText');
    if (!cueEl) return;
    const deck = currentDeckName() || 'this title';
    const missingList = [missingAudio ? 'audiobook' : null, missingSrt ? 'subtitles' : null]
      .filter(Boolean).join(' and ');
    // Pigments-styled card matching the rest of the app: dark panel, thin
    // border, uppercase mode-color heading, outlined buttons that go
    // accent-color when an action is needed and muted-grey when satisfied.
    cueEl.innerHTML = `
      <div style="max-width:420px;margin:32px auto;text-align:left;
                  font-family:var(--font-sans);font-size:.9rem;line-height:1.55;
                  background:var(--panel,#161616);
                  border:1px solid var(--border,#2a2a2a);
                  border-radius:12px;
                  padding:22px 22px 18px 22px;">
        <div style="font-size:.7rem;letter-spacing:.18em;text-transform:uppercase;
                    color:var(--accent-audio,#b794f6);font-weight:700;
                    margin-bottom:10px;">Audiobook not paired</div>
        <div style="color:var(--text,#e8e8e8);margin-bottom:18px;">
          Missing ${missingList} for <span style="color:var(--accent-audio,#b794f6);font-weight:600;">${deck}</span>. Pick the file${missingAudio && missingSrt ? 's' : ''} below, then tap AUDIO again.
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${pickerButtonHtml('window.pickAudiobookFile', 'Audiobook',  '.mp3 · .m4b · .m4a', missingAudio)}
          ${pickerButtonHtml('window.pickSrtFile',       'Subtitles',  '.srt',                missingSrt)}
        </div>
      </div>
    `;
  }

  // Single picker button — outlined when the file is missing (accent
  // border + accent text), filled+muted when already paired.
  function pickerButtonHtml(handlerExpr, label, hint, missing) {
    const stateStyles = missing
      ? 'background:transparent;color:var(--accent-audio,#b794f6);' +
        'border:1px solid var(--accent-audio,#b794f6);'
      : 'background:var(--panel-elev,#1f1f1f);color:var(--text-muted,#888);' +
        'border:1px solid var(--border,#2a2a2a);';
    const check = missing ? '' :
      '<span style="color:var(--accent-read,#4caf50);font-weight:700;margin-left:6px;">✓</span>';
    return `
      <button onclick="${handlerExpr} && ${handlerExpr}()"
              style="${stateStyles}padding:12px 14px;border-radius:8px;
                     font-family:var(--font-sans);font-size:.85rem;font-weight:600;
                     letter-spacing:.04em;cursor:pointer;
                     display:flex;align-items:center;justify-content:space-between;
                     transition:background .15s ease;">
        <span>${label}${check}</span>
        <span style="font-size:.7rem;letter-spacing:.08em;text-transform:uppercase;
                     color:${missing ? 'var(--text-muted,#888)' : 'var(--text-faint,#555)'};
                     font-weight:500;">${missing ? hint : 'Re-pick'}</span>
      </button>
    `;
  }

  // Public setter for SRT-card titles (deck-less, no EPUB). app.js's
  // loadTitleAsSrtCards already parsed the SRT; we just plumb it into
  // the closure state so abUpdateCueDisplay works and the position
  // listener gets attached.
  window.setAudiobookContextForSrtCards = function ({ audioPath, audioName, cues }) {
    if (!Array.isArray(cues) || !cues.length || !audioPath) return;
    abAudioPath = audioPath;
    abAudioName = audioName || 'Audiobook';
    abCues = cues;
    // Expose path globally so reader-mode PLAY can route through bg even
    // when no chunk-cue is bound yet (publishChunkCueRange only fires
    // after a setActive call).
    window._audiobookSrcPath = audioPath;
    abAttachListenersOnce();
  };

  // Live-updating cue ingest for on-device auto-transcription
  // (auto-transcribe.js). Replaces the module cue array wholesale — the
  // orchestrator owns the master sorted list — and forces a repaint on the
  // next position tick. Cue↔chunk maps are dropped while the list is still
  // growing (they rebuild lazily from the final list). Never touches the
  // playhead or any saved position.
  // Adopt the audio context for an auto-transcribed (no-SRT) title WITHOUT a
  // full context load. The paged resolver calls this on a fresh open into
  // READ mode so PLAY / Set-playhead / dict cue audio work before audio mode
  // is ever visited (they read abAudioPath via __abAudioPath).
  window.abAdoptAutoAudio = function (path, name) {
    if (!path) return;
    abAudioPath = path;
    abAudioName = name || '';
    window._audiobookSrcPath = path;
    // CRITICAL: the paged reader's cue-follow, read-cursor tracking
    // (lastReadCueIdx) and position saving are ALL driven by the legacy
    // position listener — historically attached only on audio-mode entry.
    // A cold start straight into READ mode (this path) must attach it too,
    // or the highlight never advances and mode switches lose the place.
    abAttachListenersOnce();
  };

  window.abIngestAutoCues = function (cues) {
    if (!Array.isArray(cues) || !cues.length) return;
    abCues = cues;
    abCueToChunk = null;
    abChunkToCue = null;
    abCurrentCueIdx = -2;  // force re-render even when the cue index is unchanged
  };

  // Build cue↔chunk maps via the preprocessing module (cue-alignment.js)
  // when available, with the legacy srtParser.buildCueChunkMaps as fallback.
  // Returns the matched count for logging.
  async function _buildAbCueMaps(srtName) {
    if (!chunks.length || !abCues.length) {
      abCueToChunk = null;
      abChunkToCue = null;
      return 0;
    }
    // Stale chunks (rendered for a previous title): never align this title's
    // cues against them — see the paged reader's identical guard.
    if (window._legacyEpubTitleId && window._activeTitleId && window._legacyEpubTitleId !== window._activeTitleId) {
      try { window._diag?.('[paged-diag] legacy alignment skipped: chunks are ' + window._legacyEpubTitleId + ', active ' + window._activeTitleId); } catch (_) {}
      abCueToChunk = null; abChunkToCue = null;
      return 0;
    }
    // Try the new preprocessing first.
    if (window.cueAlignment?.loadOrBuild) {
      let progress = null;
      try {
        const titleId = window._activeTitleId || null;
        const epubName = currentEpubName || '';
        // Peek for cache hit so the overlay only appears on fresh builds.
        const peekFp = window.cueAlignment.computeFingerprint({
          epubName, srtName: srtName || '',
          cueCount: abCues.length,
          totalChars: window.cueAlignment.extractFlatText(chunks).length
        });
        const peekHit = titleId
          ? await window.cueAlignment.loadAlignment(titleId, peekFp)
          : null;
        if (!peekHit && window.cueAlignment.showProgress) {
          progress = window.cueAlignment.showProgress({
            title: 'Preparing book',
            sub:   'Aligning subtitles to text…'
          });
        }
        const t0 = performance.now();
        const { alignment, cached } = await window.cueAlignment.loadOrBuild({
          titleId, epubName, srtName: srtName || '', chunks, cues: abCues, who: 'legacy',
          onProgress: progress ? (p) => progress.update(p) : null
        });
        const dt = Math.round(performance.now() - t0);
        const ratio = alignment.matchedRatio;
        rlog(`Legacy alignment: ${alignment.matched}/${alignment.cueCount}` +
             ` (ratio=${ratio.toFixed(2)}, ${cached ? 'cache' : 'fresh'}, ${dt}ms)`);
        if (ratio >= window.cueAlignment.MIN_MATCHED_RATIO) {
          const maps = window.cueAlignment.buildCueToChunk(alignment, chunks);
          abCueToChunk = maps.cueToChunk;
          abChunkToCue = maps.chunkToCue;
          return alignment.matched;
        }
        rlog(`Legacy alignment ratio too low; falling back to legacy matcher`);
        // Only a CACHED low-ratio alignment is worth evicting. A fresh one was
        // never saved — and clearing here after a fresh miss threw away the
        // good cache whenever this ran with racy inputs.
        if (cached) { try { await window.cueAlignment.clearAlignment(titleId); } catch (e) {} }
      } catch (e) {
        rlog('Legacy alignment error; falling back:', e.message);
        try { window._diag?.('[paged-diag] legacy alignment error: ' + (e && e.message)); } catch (_) {}
      } finally {
        if (progress) { try { progress.close(); } catch (e) {} }
      }
    }
    // Legacy fallback path.
    const maps = window.srtParser.buildCueChunkMaps(abCues, chunks, (s) => normalizeText(s));
    abCueToChunk = maps.cueToChunk;
    abChunkToCue = maps.chunkToCue;
    let matched = 0;
    for (let i = 0; i < abCueToChunk.length; i++) if (abCueToChunk[i] >= 0) matched++;
    return matched;
  }

  // Data-only cue context loader — pulls the SRT into abCues and builds
  // cue↔chunk maps without showing any UI. Used by loadEpubFromUri so the
  // reading-mode highlight can follow audio even when the user never opens
  // the audio mode view.
  async function ensureCueContextLoaded() {
    // Cues already loaded — but maps may not be built yet if cues were
    // loaded BEFORE chunks (e.g. user opened audio mode before reader).
    // Rebuild if needed; otherwise we're done.
    if (abCues.length) {
      const needsMaps = chunks.length &&
        (!abCueToChunk || abCueToChunk.length !== abCues.length);
      if (needsMaps) {
        const matched = await _buildAbCueMaps(abLastSrtName);
        rlog(`Rebuilt cue maps post-chunks: ${matched}/${abCues.length} cues mapped`);
      }
      return true;
    }
    const deck = currentDeckName();
    if (!deck) return false;
    const audio = await getAudiobookPairing(deck);
    const srt   = await getSrtPairing(deck);
    if (!audio || !srt) {
      // Audio-only title with on-device transcription support: expose the
      // audio path so read-mode PLAY can route through bg, and let the
      // auto-transcriber stream cues in (abIngestAutoCues). Maps stay unbuilt
      // until the generated SRT is final.
      if (audio && !srt && window.autoTranscribe && await window.autoTranscribe.available()) {
        abAudioPath = audio.path;
        abAudioName = audio.name;
        window._audiobookSrcPath = audio.path;
        window.autoTranscribe.activate({ audioPath: audio.path, audioName: audio.name });
        abContextLoadedForDeck = deck;
        return abCues.length > 0;
      }
      return false;
    }
    abAudioPath = audio.path;
    abAudioName = audio.name;
    window._audiobookSrcPath = audio.path;
    try {
      try { const rb = await window.rebaseContainerPath?.(srt.path); if (rb) srt.path = rb; } catch (_) {}
      const url = window.Capacitor?.convertFileSrc
        ? window.Capacitor.convertFileSrc(srt.path) : 'file://' + srt.path;
      const res = await fetch(url);
      if (!res.ok) throw new Error('fetch status ' + res.status);
      const text = await res.text();
      abCues = window.srtParser.parseSrt(text);
      abLastSrtName = srt.name || '';
      // Auto-generated SRT: copy cached word timings back on (karaoke).
      try { window.autoTranscribe?.enrichWordTimes?.(window._activeTitleId, abCues); } catch (_) {}
      try { window.abStartSrtWordTiming?.(audio, abCues); } catch (_) {}
    } catch (e) {
      // Dead pairing (SRT detached / file gone): clear it and fall through
      // to on-device transcription when available, instead of a dead mode.
      await clearSrtPairing(deck);
      if (window.autoTranscribe && await window.autoTranscribe.available()) {
        rlog('SRT pairing dead (' + (e?.message || e) + ') — switching to auto-transcription');
        window.autoTranscribe.activate({ audioPath: audio.path, audioName: audio.name });
        abContextLoadedForDeck = deck;
        return abCues.length > 0;
      }
      return false;
    }
    await _buildAbCueMaps(abLastSrtName);
    // Mark pre-warm successful so a later openAudiobookMode skips re-loading.
    abContextLoadedForDeck = deck;
    return true;
  }

  // Pre-warm: if we've already loaded the cue context for the current deck,
  // openAudiobookMode can skip the "Loading audiobook…" placeholder. Tracks
  // by deck name; null if a fresh load is needed.
  let abContextLoadedForDeck = null;

  function invalidateAbContext() {
    abContextLoadedForDeck = null;
  }
  window.invalidateAbContext = invalidateAbContext;

  async function abLoadContextForCurrentDeck() {
    const deck = currentDeckName();
    if (!deck) {
      // Show inline message instead of an alert.
      const cueEl = document.getElementById('audiobookCueText');
      if (cueEl) cueEl.textContent = 'Load a deck first, then return to the AUDIO tab.';
      return false;
    }
    const audio = await getAudiobookPairing(deck);
    const srt = await getSrtPairing(deck);
    if (!audio || !srt) {
      // Audio-only title + on-device transcription support (iOS 26
      // SpeechTranscriber) → generate cues live instead of demanding an SRT.
      // auto-transcribe.js streams finalized cues in via abIngestAutoCues;
      // once the whole file is covered it attaches a real .srt to the title
      // and this branch never runs again for it.
      if (audio && !srt && window.autoTranscribe && await window.autoTranscribe.available()) {
        // Different title/audio than the current context → drop stale cues.
        if (abContextLoadedForDeck !== deck || abAudioPath !== audio.path) {
          abCues = [];
          abCueToChunk = null;
          abChunkToCue = null;
          abCurrentCueIdx = -1;
        }
        abAudioPath = audio.path;
        abAudioName = audio.name;
        abLastSrtName = '';
        window._audiobookSrcPath = audio.path;
        abContextLoadedForDeck = deck;
        window.autoTranscribe.activate({ audioPath: audio.path, audioName: audio.name });
        return true;
      }
      renderInlineAudiobookPicker(!audio, !srt);
      // Also make sure the audiobook view is visible so the user sees the picker.
      const view = document.getElementById('audiobookModeView');
      if (view) view.style.display = 'flex';
      return false;
    }
    // Fast path: pre-warmed for this deck, paths unchanged. Skip the
    // ~500 ms SRT fetch+parse+map. Caller hides "Loading audiobook…".
    if (abContextLoadedForDeck === deck && abCues?.length && abAudioPath === audio.path) {
      return true;
    }
    abAudioPath = audio.path;
    abAudioName = audio.name;
    window._audiobookSrcPath = audio.path;
    // Read + parse SRT from cache file. Use convertFileSrc so the WebView's
    // local server serves the file via its allowed origin (raw file:// won't
    // work for arbitrary paths inside the WebView fetch sandbox).
    try {
      try { const rb = await window.rebaseContainerPath?.(srt.path); if (rb) srt.path = rb; } catch (_) {}
      const url = (window.Capacitor && typeof window.Capacitor.convertFileSrc === 'function')
        ? window.Capacitor.convertFileSrc(srt.path)
        : 'file://' + srt.path;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`fetch status ${res.status}`);
      const text = await res.text();
      abCues = window.srtParser.parseSrt(text);
      abLastSrtName = srt.name || '';
      rlog(`SRT: ${abCues.length} cues from ${srt.name}`);
      // Auto-generated SRT: copy cached word timings back on (karaoke).
      try { window.autoTranscribe?.enrichWordTimes?.(window._activeTitleId, abCues); } catch (_) {}
      try { window.abStartSrtWordTiming?.(audio, abCues); } catch (_) {}
    } catch (e) {
      // Dead pairing (SRT detached in the title builder, stale cache path):
      // clear it and fall through to on-device transcription when available
      // — the stale pref must not fail audio mode OR block the auto branch.
      await clearSrtPairing(deck);
      if (window.autoTranscribe && await window.autoTranscribe.available()) {
        rlog('SRT pairing dead (' + (e?.message || e) + ') — switching to auto-transcription');
        abCues = [];
        abCueToChunk = null;
        abChunkToCue = null;
        abCurrentCueIdx = -1;
        abLastSrtName = '';
        abContextLoadedForDeck = deck;
        window.autoTranscribe.activate({ audioPath: audio.path, audioName: audio.name });
        return true;
      }
      alert('Failed to read SRT: ' + (e?.message || e));
      return false;
    }
    // Build cue↔chunk maps (uses already-loaded EPUB chunks).
    if (chunks.length && abCues.length) {
      const matched = await _buildAbCueMaps(abLastSrtName);
      rlog(`Cue↔chunk: ${matched}/${abCues.length} cues mapped`);
    } else {
      abCueToChunk = null;
      abChunkToCue = null;
      rlog('No EPUB chunks yet — cue↔chunk mapping skipped');
    }
    abContextLoadedForDeck = deck;
    return true;
  }

  // Render an audiobook cue with per-char dict-frag spans so each character
  // is individually tappable for dictionary lookup. Only re-tokenizes when
  // the cue actually changes (gated by the idx === abCurrentCueIdx check
  // in the caller), so the cost is paid once every 2–10 s, not every poll.
  function renderAudiobookCueTokens(host, text, cueIdx) {
    host.innerHTML = '';
    host.dataset.cueIdx = String(cueIdx);
    for (const ch of text) {
      if (ch === '\n') { host.appendChild(document.createElement('br')); continue; }
      const sp = document.createElement('span');
      sp.className = 'dict-frag';
      sp.textContent = ch;
      host.appendChild(sp);
    }
    try { abApplyWordChunks(host); } catch (_) {}
  }

  // ---- Vision word chunks -------------------------------------------------
  // Group the flat per-char spans into dictionary-word wrappers (.kword) so
  // visionOS renders ONE gaze-hover glow per WORD — the targeting feedback
  // for lookups. The char spans stay pointer-events:none; the wrapper is the
  // interactive element, so the hover region is word-sized. Particles and
  // short kana runs are deliberately left inert (no glow noise: nobody looks
  // up は). Vision-only: phones keep the flat span list untouched.
  // Token lives PER HOST ELEMENT (cueEl._kwToken), not a single shared
  // counter: the previous-cue panel and the current-cue panel each run
  // their own independent abApplyWordChunks call on every cue advance, and
  // a shared counter meant the second call (previous) always invalidated
  // the first (current) before its async loop finished — current never
  // finished tokenizing, so it never got .kword wrappers, hover, or taps.
  async function abApplyWordChunks(cueEl) {
    if (!window.KADOKI_VISION) return;
    if (!cueEl) return;
    if (typeof window.dictSegmentWord !== 'function') { cueEl._kwDone = true; return; }
    const tok = (cueEl._kwToken = (cueEl._kwToken || 0) + 1);
    // Vision video panel (2026-08-30): the word-chip wrapping this function
    // adds (per-word padding) makes the panel measurably taller/wider than
    // the plain flat-text render it started from — pushSubs() mirrors to the
    // native 3D panel on every DOM mutation, so without this flag it sends
    // the plain layout first and the chip layout a beat later, and the
    // native panel visibly resizes/repositions between the two. cueEl._kwDone
    // stays false for the whole run so pushSubs can hold off and send only
    // the FINAL layout — no visible jump.
    cueEl._kwDone = false;
    const frags = Array.from(cueEl.querySelectorAll('.dict-frag'));
    if (!frags.length) { cueEl._kwDone = true; return; }
    // UTF-16 offset of each frag (a frag is one code point — may be 2 units).
    const offs = []; let acc = 0;
    for (const f of frags) { offs.push(acc); acc += (f.textContent || '').length; }
    const text = frags.map(f => f.textContent).join('');
    const isJa = (ch) => /[぀-ヿ一-鿿㐀-䶿々〆]/.test(ch);
    const hasKanjiKana = (s) => /[゠-ヿ一-鿿㐀-䶿々]/.test(s);
    const segs = [];
    let pos = 0;
    while (pos < text.length) {
      if (!isJa(text[pos])) { pos++; continue; }
      let r = null;
      try { r = await window.dictSegmentWord(text, pos); } catch (_) {}
      if (tok !== cueEl._kwToken || !cueEl.isConnected) return;   // cue changed mid-run
      const len = (r && r.length >= 1) ? r.length : 1;
      const surface = text.substr(pos, len);
      if (hasKanjiKana(surface) || surface.length >= 3) segs.push({ u16: pos, len });
      pos += len;
    }
    if (tok !== cueEl._kwToken || !cueEl.isConnected) return;
    const fragIdxAt = (u16) => offs.indexOf(u16);   // ≤ ~200 entries; must align exactly
    for (let i = segs.length - 1; i >= 0; i--) {
      const fs = fragIdxAt(segs[i].u16);
      if (fs < 0) continue;
      let fe = fs;
      const endU16 = segs[i].u16 + segs[i].len;
      while (fe + 1 < frags.length && offs[fe + 1] < endU16) fe++;
      const first = frags[fs];
      if (!first || !first.parentNode) continue;
      // Every frag in the run must share a parent — skip runs the squiggle
      // marker (or anything else) has already re-wrapped.
      let ok = true;
      for (let k = fs + 1; k <= fe; k++) {
        if (!frags[k] || frags[k].parentNode !== first.parentNode) { ok = false; break; }
      }
      if (!ok) continue;
      const w = document.createElement('span');
      w.className = 'kword';
      w._kwFragStart = fs;   // word identity — copied onto the hit overlays
      first.parentNode.insertBefore(w, first);
      for (let k = fs; k <= fe; k++) w.appendChild(frags[k]);
    }
    if (!document.getElementById('abKwordStyle')) {
      const st = document.createElement('style');
      st.id = 'abKwordStyle';
      // EXPERIMENTALLY ESTABLISHED: gaze-hover regions attach to the
      // INNERMOST hit-testable elements. Hit-testable per-char frags → a
      // flickering capsule per character; inert frags inside a listener-
      // carrying wrapper → no region at all. So the chars stay inert and the
      // glow target is a transparent word-sized overlay (.kword-hit below) —
      // childless, so IT is the innermost target: one steady capsule per word.
      // The word overlays are the ONLY hit-testable things in the subtitle —
      // wrappers and frags are fully inert, so the region system has exactly
      // one candidate per word (kills the letter-level flicker AND quantizes
      // taps to words structurally).
      // Same rules apply to the previous-cue panel (visionOS video Titles) —
      // it runs the identical word-chunking pipeline and must be word-level
      // hit-testable too, not just the current cue.
      st.textContent = '#audiobookCueText, #audiobookPrevCueText { position: relative; }' +
        '#audiobookCueText .kword, #audiobookPrevCueText .kword { pointer-events: none; }' +
        '#audiobookCueText .kword-hit, #audiobookPrevCueText .kword-hit { position: absolute; pointer-events: auto; cursor: pointer; border-radius: 8px; z-index: 2; background: transparent; }';
      document.head.appendChild(st);
    }
    // Build the word hit overlays from each wrapper's laid-out rects (a word
    // wrapping across lines yields one overlay per line fragment). Rebuilt
    // with every cue render (innerHTML reset wipes them with the frags).
    // Each overlay carries its word's frag index: a tap on it looks up THAT
    // word — never the individual character under the gaze point.
    try {
      const base = cueEl.getBoundingClientRect();
      const noop = () => {};
      const rects = [];
      for (const w of Array.from(cueEl.querySelectorAll('.kword'))) {
        for (const r of Array.from(w.getClientRects())) {
          if (!(r.width > 0 && r.height > 0)) continue;
          rects.push({ left: r.left - base.left, top: r.top - base.top,
                       width: r.width, height: r.height, fs: w._kwFragStart });
        }
      }
      // ANTI-FLICKER: the system capsule blinked because the gaze kept
      // crossing dead zones between words (particles, spacing) where no
      // overlay exists. Fill each same-line gap with a SEPARATE overlay
      // (not by widening the word's own — that visually swallowed the
      // が/を into the word's highlight). The gap strip glows as its own
      // small capsule and a tap on it looks up the word it follows.
      rects.sort((a, b) => (Math.abs(a.top - b.top) > a.height / 2 ? a.top - b.top : a.left - b.left));
      const gapRects = [];
      for (let i = 0; i + 1 < rects.length; i++) {
        const a = rects[i], b = rects[i + 1];
        if (Math.abs(a.top - b.top) <= a.height / 2 && b.left > a.left) {
          const gap = b.left - (a.left + a.width);
          if (gap > 2 && gap < 140) {
            gapRects.push({ left: a.left + a.width + 1, top: a.top,
                            width: gap - 2, height: a.height, fs: a.fs });
          }
        }
      }
      for (const rc of rects.concat(gapRects)) {
        const h = document.createElement('span');
        h.className = 'kword-hit';
        h._kwFragStart = rc.fs;
        h.style.left = rc.left + 'px';
        h.style.top = (rc.top - 3) + 'px';           // vertical slack: steadier
        h.style.width = rc.width + 'px';             // capsule as the gaze
        h.style.height = (rc.height + 6) + 'px';     // drifts off the line
        h.addEventListener('touchstart', noop, { passive: true });
        h.addEventListener('click', noop);
        cueEl.appendChild(h);
      }
      // Name/place squiggle runs get their own capsule; tap forwards to the
      // wrapper's OWN handler (character/place popup, not the dictionary).
      // Squiggles are marked asynchronously (1.5s poll), so run once now and
      // once after the marker has had a chance.
      const nameOverlays = () => {
        if (tok !== cueEl._kwToken || !cueEl.isConnected) return;
        const nbase = cueEl.getBoundingClientRect();
        for (const nm of Array.from(cueEl.querySelectorAll('.kchar-name, .kplace-name'))) {
          if (nm._kvHit) continue;
          nm._kvHit = 1;
          for (const r of Array.from(nm.getClientRects())) {
            if (!(r.width > 0 && r.height > 0)) continue;
            const h = document.createElement('span');
            h.className = 'kword-hit kv-name-hit';
            h.style.left = (r.left - nbase.left) + 'px';
            h.style.top = (r.top - nbase.top - 3) + 'px';
            h.style.width = r.width + 'px';
            h.style.height = (r.height + 6) + 'px';
            h.style.zIndex = '3';   // names win over the word overlays beneath
            h.addEventListener('touchstart', noop, { passive: true });
            h.addEventListener('click', (e) => { e.stopPropagation(); try { nm.click(); } catch (_) {} });
            cueEl.appendChild(h);
          }
        }
      };
      nameOverlays();
      setTimeout(nameOverlays, 1900);
      cueEl._kwDone = true;
    } catch (_) { cueEl._kwDone = true; }
  }
  // Swipe-down on the audiobook view toggles bg play/pause, matching
  // the reader's behavior. Attached once. Skip swipes that originate
  // inside the cue text (dict tap area) or on the transport / scrub
  // controls so taps on those still fire normally.
  function installAudiobookSwipeHandler() {
    const view = document.getElementById('audiobookModeView');
    if (!view || view.dataset.swipeWired === '1') return;
    view.dataset.swipeWired = '1';
    let startX = 0, startY = 0, startT = 0, started = false, fired = false;
    // Advance/rewind ONE subtitle. Steps from the SAME (array,index) pair that
    // drives the on-screen subtitle — abCues + abCurrentCueIdx, kept live every
    // position tick by abUpdateCueDisplay — then SEEKS the playhead and repaints
    // immediately. Earlier this stepped from window._lastAudioCueIdx indexed
    // into pagedCues, a different pair the audio view doesn't maintain, so a
    // swipe landed on the wrong cue ("moves an unclear second or two"). In a gap
    // between cues, derive prev/next from the live position. swipe-RIGHT (dx>0)
    // → previous, swipe-LEFT (dx<0) → next.
    _abNavByDx = (dx) => navByDx(dx);   // transport-bar buttons reuse the swipe's cue-step logic
    const navByDx = (dx, seekImpl) => {
      // "Reverse horizontal swipe direction" pref: flip ONCE here so every
      // internal branch (current-cue step + both in-gap derivations) stays
      // consistent with the flipped mapping.
      if (window._hSwipeReversed && window._hSwipeReversed()) dx = -dx;
      const cues = abCues;
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      if (!cues.length || !bg) return;                    // can't resolve → stay put
      const posMs = (abPositionRef && Number.isFinite(abPositionRef.ms)) ? abPositionRef.ms : 0;
      let cur = (Number.isFinite(abCurrentCueIdx) && abCurrentCueIdx >= 0)
        ? abCurrentCueIdx                                  // the cue the view is showing
        : (window.srtParser?.findCueAtTime ? window.srtParser.findCueAtTime(cues, posMs) : -1);
      let target;
      if (Number.isFinite(cur) && cur >= 0) {
        target = cur + (dx > 0 ? -1 : 1);                 // RIGHT = prev, LEFT = next
      } else if (dx < 0) {                                // in a gap, going forward → next cue after pos
        target = cues.findIndex(c => c.startMs > posMs);
      } else {                                            // in a gap, going back → last cue before pos
        target = -1;
        for (let i = cues.length - 1; i >= 0; i--) { if (cues[i].startMs < posMs) { target = i; break; } }
      }
      if (!Number.isFinite(target) || target < 0 || target > cues.length - 1) return; // edge → no wrap, no clamp-to-0
      const cue = cues[target];
      if (!cue || !Number.isFinite(cue.startMs)) return;
      window._lastAudioCueIdx = target; window._lastAudioCueTitleId = window._activeTitleId;
      window._audioStatsSeekTs = Date.now();   // swiped-over span wasn't heard — stats anchor, don't credit
      const ms = Math.max(0, Math.round(cue.startMs) - (window.AUDIO_START_OFFSET_MS || 0));
      const dir = dx > 0 ? -1 : 1;
      if (typeof seekImpl === 'function') { try { seekImpl(ms, dir); } catch (_) {} }       // scrub-flick: land straight there
      else { try { bg.seek({ ms, fadeMs: 40, rampFrom: dir < 0 ? 1 : 0 }); } catch (_) {} }   // brief fade; back = 1× re-listen ramp
      // Show the target subtitle immediately (works even while paused), then HOLD
      // it ~0.55s so the lagging position events (fade + lead-in + poll) can't
      // flicker the cue back to the old/previous line while the playhead catches
      // up. Consecutive swipes re-point and re-arm this.
      _abSeekGuardUntil = 0;                                 // let the immediate repaint through
      try { abUpdateCueDisplay(Math.round(cue.startMs)); } catch (_) {}
      _abSeekGuardUntil = Date.now() + 550;
    };
    // HOLD-TO-SCRUB (2026-09-09): press and hold ~HOLD_MS with the finger
    // still, then drag horizontally → the same turntable scrub as read mode
    // (swipe left = forward). Video Titles scrub the picture too (native
    // seeks the AVPlayer at the finger) and show the PREVIOUS subtitle above
    // the current one for context. A plain quick swipe stays the one-cue jump.
    // (2026-09-09 round 2: no hold any more — ANY horizontal drag scrubs from
    // its first pixels; round 3: previous-subtitle panel removed again; a quick flick (< FLICK_MS, > 30 px) resolves on
    // release as the one-cue step, landing in a single transition.)
    const SCRUB_START_PX = 8, FLICK_MS = 220, SPAN_MS_AUDIO = 9000;   // doubled 2026-09-09 (user); ≈ half a screen ≈ two subtitles
    let scrubOn = false, touchState = null, scrubStartT = 0, scrubDx = 0;
    const clearHold = () => {};
    const scrubHooks = {
      paint: (idx, cue, t) => { try { window.abScrubPaintCue?.(idx, cue, t); } catch (_) {} },
      land: (idx, t) => {
        try { window.abScrubClearPrev?.(); } catch (_) {}
        _abSeekGuardUntil = 0;
        abCurrentCueIdx = -2;                        // let the next position event re-render
        try { if (Number.isFinite(t)) abUpdateCueDisplay(Math.round(t)); } catch (_) {}
      },
      cancel: () => { try { window.abScrubClearPrev?.(); } catch (_) {} abCurrentCueIdx = -2; },
    };
    const endScrub = (cancel) => {
      if (!scrubOn) return;
      scrubOn = false;
      document.body.classList.remove('kv-scrubbing');
      try { window.kadokiScrub?.end(!!cancel); } catch (_) {}
    };
    // SPEED DRAG (same feel as the reader's): a SLOW vertical drag changes
    // the playback speed live, up = faster, with the big speed HUD showing the
    // actual rate. A quick downward flick stays the play/pause toggle.
    const SPD_FLICK_V = 0.55, SPD_DWELL_MS = 200, SPD_MIN_PX = 24, SPD_PX_PER_X = 320, SPD_MIN = 1.0, SPD_MAX = 2.0;
    let spdOn = false, spdBase = 1, spdTarget = 1, spdAnchorY = 0, spdLastApply = 0, spdIdle = null;
    const spdCommit = () => { try { window.setActivePlaybackRate?.(spdTarget, false); } catch (_) {} };
    const spdEnd = () => {
      if (spdIdle) { clearTimeout(spdIdle); spdIdle = null; }
      window._kSpeedDragActive = false;
      if (!spdOn) return;
      spdOn = false;
      spdCommit();
      try { window.kHaptic?.(); } catch (_) {}
      try { window.kadokiSpeedHud?.hide(900); } catch (_) {}
    };
    const contentScrolls = () => {
      const c = document.getElementById('audiobookContent');
      return !!c && c.scrollHeight > c.clientHeight + 2;
    };
    view.addEventListener('touchstart', (e) => {
      if (!e.touches?.[0]) return;
      fired = false;
      spdEnd();
      clearHold(); scrubOn = false; touchState = null;
      // Bail only on interactive controls that own their own gestures
      // (transport buttons + scrub bar). We DON'T bail on #audiobookCueText
      // anymore: a horizontal swipe that starts on the subtitle text must
      // still navigate cues. The dict-frag lookup fires on `click`, which
      // iOS only synthesizes for a tap (minimal movement) — a swipe/drag
      // never produces a click — so tracking swipes over the text can't
      // trigger a stray lookup. (Bug: swipes only worked over the cover art
      // because the text was excluded here.)
      const t = e.target;
      if (t?.closest?.('.transport-row, button, input, [data-role="scrub"]')) {
        started = false;
        return;
      }
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      startT = Date.now();
      started = true;
      // Finger-down: snapshot the playhead + warm the engine (like the reader).
      const scrubMode = (window.kadokiScrub && window.kadokiScrub.mode) ? window.kadokiScrub.mode() : 'off';
      if (scrubMode !== 'off' && window.kadokiScrub && abCues.length) {
        const bg = window.Capacitor?.Plugins?.BackgroundAudio;
        try { bg?.getState?.().then((st) => { touchState = st; }).catch(() => {}); } catch (_) {}
        try { if (scrubMode === 'audio' && window._bgPlaying && typeof bg?.scrubPrime === 'function') bg.scrubPrime({}).catch(() => {}); } catch (_) {}
      }
    }, { passive: true });
    // Responsiveness: fire the cue jump the INSTANT a horizontal swipe is
    // recognized mid-gesture, rather than waiting for the finger to lift. The
    // touchend delay (plus iOS's gesture disambiguation) was the perceived
    // lag/choppiness. `fired` latches so one swipe = one cue and touchend
    // doesn't double-fire.
    view.addEventListener('touchmove', (e) => {
      if (!started || !e.touches?.[0]) return;
      const t = e.touches[0];
      const dx = t.clientX - startX, dy = t.clientY - startY;
      const ax = Math.abs(dx), ay = Math.abs(dy);
      if (scrubOn) { scrubDx = dx; try { window.kadokiScrub?.move(dx); } catch (_) {} return; }
      if (spdOn) {
        try { if (e.cancelable) e.preventDefault(); } catch (_) {}
        const want = Math.max(SPD_MIN, Math.min(SPD_MAX,
          Math.round((spdBase + (spdAnchorY - t.clientY) / SPD_PX_PER_X) * 100) / 100));
        if (want !== spdTarget) {
          spdTarget = want;
          try { window.kadokiSpeedHud?.show(want); } catch (_) {}
          const now = Date.now();
          if (now - spdLastApply > 90) { spdLastApply = now; try { window.setActivePlaybackRate?.(want, true); } catch (_) {} }
        }
        if (spdIdle) clearTimeout(spdIdle);
        spdIdle = setTimeout(() => { spdIdle = null; spdCommit(); }, 900);
        return;
      }
      if (fired) return;
      const vertical = ay > ax * 1.5 && ax < 50;
      const hasAudio = !!(abAudioPath || window._bgPlaying);
      const inShade = !!window._inSystemGestureZone?.(startY);
      // Claim a vertical drag early (iOS otherwise hands it to native scroll
      // and stops sending moves) — unless the subtitle text actually scrolls.
      if (vertical && ay > 8 && hasAudio && !inShade && !contentScrolls()) {
        try { if (e.cancelable) e.preventDefault(); } catch (_) {}
      }
      const elapsed = Date.now() - startT;
      if (vertical && hasAudio && !inShade && ay > SPD_MIN_PX && elapsed > SPD_DWELL_MS && ay / Math.max(1, elapsed) < SPD_FLICK_V) {
        spdOn = true;
        window._kSpeedDragActive = true;
        fired = true;                 // this gesture is ours: no cue jump, no toggle
        spdBase = Math.max(SPD_MIN, Math.min(SPD_MAX, Number(window.effectivePlaybackRate?.() || window.audioPlaybackRate || 1)));
        spdTarget = spdBase;
        spdAnchorY = t.clientY;
        try { window.kadokiSpeedHud?.show(spdBase); } catch (_) {}
        try { window.kHaptic?.(); } catch (_) {}
        return;
      }
      const scrubMode = (window.kadokiScrub && window.kadokiScrub.mode) ? window.kadokiScrub.mode() : 'off';
      if (scrubMode !== 'off' && window.kadokiScrub && abCues.length && ax >= SCRUB_START_PX && ax >= ay) {
        scrubOn = true; scrubStartT = Date.now(); scrubDx = dx;
        document.body.classList.add('kv-scrubbing');
        const dim = view.clientWidth || window.innerWidth || 360;
        const hooks = Object.assign({ spanMs: SPAN_MS_AUDIO }, scrubHooks);
        const ok = window.kadokiScrub?.begin({ touchState, dim, commitT: scrubStartT, hooks });
        if (!ok) { scrubOn = false; document.body.classList.remove('kv-scrubbing'); }
        else { try { window.kadokiScrub?.move(dx); } catch (_) {} }
        return;
      }
      if (ax > 30 && ax > ay * 1.5) { fired = true; navByDx(dx); }
    }, { passive: false });
    // iOS WKWebView: when a gesture starts inside a scrollable element
    // (#audiobookContent has overflow:auto), the native scroll engine can
    // claim a horizontal swipe and fire `touchcancel` INSTEAD OF `touchend`
    // — so the left/right swipe was silently lost on iOS while it worked on
    // Android (which always delivers touchend). The `touch-action:pan-y` now
    // set on the audiobook containers keeps horizontal gestures in JS; binding
    // `touchcancel` to the same handler is the belt-and-suspenders so a swipe
    // is still acted on even if iOS ends the sequence with cancel.
    const onAudiobookSwipeEnd = (e) => {
      if (spdOn) { spdEnd(); started = false; return; }
      if (scrubOn) {
        started = false;
        // Quick flick → one-cue step, landing straight there (single transition).
        const quick = (Date.now() - scrubStartT) < FLICK_MS && Math.abs(scrubDx) > 30;
        scrubOn = false;
        document.body.classList.remove('kv-scrubbing');
        if (quick) {
          let land = null;
          try { land = window.kadokiScrub?.end(true); } catch (_) {}
          navByDx(scrubDx, land || undefined);
        } else {
          try { window.kadokiScrub?.end(false); } catch (_) {}
        }
        return;
      }
      if (!started) return;
      started = false;
      if (fired) return; // horizontal cue jump already handled live in touchmove
      const dt = Date.now() - startT;
      if (dt > 600) return; // not a quick swipe
      const t = e.changedTouches?.[0];
      if (!t) return;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      const ax = Math.abs(dx), ay = Math.abs(dy);
      // Fallback horizontal detection — a quick flick that lifted before the
      // touchmove threshold tripped. swipe-LEFT advances, swipe-RIGHT goes back.
      if (ax > 30 && ax > ay * 1.5) { navByDx(dx); return; }
      // Down-swipe (> 50 px vertical, mostly vertical) → play/pause toggle.
      // Skip if it began in the OS notification-shade / app-switcher edge zone.
      if (dy > 50 && ay > ax * 1.5 && !window._inSystemGestureZone?.(startY)) {
        const bg = window.Capacitor?.Plugins?.BackgroundAudio;
        if (!bg) return;
        bg.getState().then(async (s) => {
          if (s?.playing) bg.pause();
          else if (s?.ready) { await maybeSmartRewindBeforeResume(bg, s); bg.resume(); }
          else window.openAudiobookMode?.({});   // nothing loaded: start from the saved place
        }).catch(() => {});
      }
    };
    view.addEventListener('touchend', onAudiobookSwipeEnd, { passive: true });
    view.addEventListener('touchcancel', onAudiobookSwipeEnd, { passive: true });
  }

  // Tap handler for the audiobook subtitle: on dict-frag tap, set up
  // lookupContext with the tapped cue's audio range so a subsequent
  // "Add to Anki" pulls the right sentence/audio.
  // ---- Vision Pro transport bar -------------------------------------------
  // Shown when the hardware is a RealityDevice (compatibility mode lies about
  // everything else — see BackgroundAudio.deviceModel). Big gaze-sized
  // buttons: cue back / play-pause / cue forward, plus the 辞書 pill that
  // toggles dictionary interactivity on the subtitle text. NO seek bar, ever.
  // ── SRT word timing via on-device transcription (2026-09-09) ────────────
  // A title with its own SRT gets the same karaoke as auto-transcribed ones:
  // the transcriber runs in TIMING-ONLY mode (never replaces the SRT) and
  // its word times are aligned onto the SRT text. Cold-aligns from the cache
  // first so a re-open has timings immediately.
  window.abStartSrtWordTiming = async function (audio, cues) {
    try {
      const at = window.autoTranscribe;
      if (!at || !audio?.path || !Array.isArray(cues) || !cues.length) return;
      if (!at.srtWordTimingWanted?.()) return;
      if (!(await at.available())) return;
      const tid = window._activeTitleId;
      try { await at.enrichSrtWordTimes(tid, cues); } catch (_) {}
      if (window._activeTitleId !== tid) return;
      // Auto-generated SRT: its word times come from the transcription cache
      // (enrichWordTimes) — re-timing it live only re-did the work and painted
      // the cues w-less meanwhile.
      try {
        const tt = (await window.titleStore?.list?.())?.find?.((x) => x.id === tid);
        if (tt?.attachments?.srt?.auto) return;
      } catch (_) {}
      at.activate({ audioPath: audio.path, audioName: audio.name, timingOnly: true });
    } catch (_) {}
  };

  // ── Drag-scrub painter for audio/video mode (kadokiScrub hooks) ──────────
  // Shows cue idx as the current subtitle (karaoke span bound so the word
  // fill follows the scrub clock) and the PREVIOUS cue above it — pinned by
  // video-mode.js positionCuePanel so the current line never moves.
  // Word timings for the karaoke fill. Real ones (cue.w, from transcription)
  // when present; otherwise SYNTHESIZED per character, spread evenly over
  // the cue's duration (Japanese morae are close to uniform) — good enough
  // for a live indicator under the finger. Scrub-only: playback keeps the
  // block-style subtitle for SRTs without timings.
  function _cueWithWordTimes(cue) {
    if (!cue || (Array.isArray(cue.w) && cue.w.length)) return cue;
    const text = String(cue.text || '');
    const dur = Math.max(300, (cue.endMs || cue.startMs + 2000) - cue.startMs);
    const idxs = [];
    for (let i = 0; i < text.length; i++) if (!/[\s　「」『』、。・…！？!?,.;:()（）]/.test(text[i])) idxs.push(i);
    if (!idxs.length) return cue;
    const lead = Math.min(120, dur * 0.05), tail = Math.min(200, dur * 0.08);
    const per = (dur - lead - tail) / idxs.length;
    const w = [];
    for (let k = 0; k < idxs.length; k++) w.push(idxs[k], 1, Math.round(lead + k * per), Math.round(lead + (k + 1) * per));
    return Object.assign({}, cue, { w, _wSynth: true });
  }
  function _abKaraokeCue(cue) {
    if (!cue || (Array.isArray(cue.w) && cue.w.length)) return cue;
    const synth = document.body.classList.contains('kadoki-video-title') ||
      !!(window.ytCollection && window.ytCollection.isActive && window.ytCollection.isActive());
    return synth ? _cueWithWordTimes(cue) : cue;
  }
  // Duo split transcript (video-mode.js) reads the live cue list.
  window.abCueList = function () { return abCues; };
  window.abCurrentCueIndex = function () { return abCurrentCueIdx; };
  window.abScrubPaintCue = function (idx, cue, t) {
    try {
      if (!abCues.length || !(idx >= 0) || !abCues[idx]) return;
      abCurrentCueIdx = idx;
      const cueEl = document.getElementById('audiobookCueText');
      if (cueEl) {
        renderAudiobookCueTokens(cueEl, abCues[idx].text, idx);
        const cw = _cueWithWordTimes(abCues[idx]);
        try { window.wordHighlight?.setSpanCue(cueEl, cw); } catch (_) {}
        try { window._diag?.('[paged-diag] scrub paint cue#' + idx + ' w=' + (cw && cw.w ? cw.w.length / 4 : 0) + (cw && cw._wSynth ? ' synth' : (abCues[idx]._wAligned ? ' aligned' : ' native'))); } catch (_) {}
        try { window.kvDuoSplitOnCue?.(idx); } catch (_) {}
      }
      // (2026-09-09, user) No previous-subtitle panel while scrubbing: the
      // finger already walks the cue list in the regular spot, so the line
      // above was redundant. Release lands the video at the finger (the
      // highlighted word), not at the cue start — see scrubEnd/landVia.
      const nextEl = document.getElementById('audiobookNextCueText');
      if (nextEl) { const nx = abCues[idx + 1]; nextEl.textContent = (nx && nx.text) ? nx.text : ''; }
    } catch (_) {}
  };
  // Alignment just landed word times on the cue currently on screen → re-bind
  // the karaoke span so the fill switches from synthetic/none to REAL timing
  // immediately (during a scrub or playback), not at the next cue change.
  window.abRefreshSpanTiming = function () {
    try {
      const idx = abCurrentCueIdx;
      if (!(idx >= 0) || !abCues[idx]) return;
      const cueEl = document.getElementById('audiobookCueText');
      if (!cueEl || String(cueEl.dataset.cueIdx) !== String(idx)) return;
      if (!(Array.isArray(abCues[idx].w) && abCues[idx].w.length)) return;
      window.wordHighlight?.setSpanCue(cueEl, abCues[idx]);
      try { window._diag?.('[paged-diag] span re-bound with aligned timing cue#' + idx); } catch (_) {}
    } catch (_) {}
  };
  window.abScrubClearPrev = function () {
    try { const p = document.getElementById('audiobookPrevCueText'); if (p) { p.innerHTML = ''; delete p.dataset.cueIdx; } } catch (_) {}
  };

  let _abNavByDx = null;          // assigned by installAudiobookSwipeHandler
  let _abTpBound = false;
  let _kvDetected = false;
  // Vision detection must run at BOOT, not first-audio-open: a session that
  // starts in read/card mode needs the body class (word overlays, ghost
  // popup, transport bar) immediately. Retries cover a late bridge.
  setTimeout(() => { try { detectVisionDevice(); } catch (_) {} }, 700);
  setTimeout(() => { try { detectVisionDevice(); setupAbTransportBar(); } catch (_) {} }, 2500);
  async function detectVisionDevice() {
    if (_kvDetected) return;
    try {
      if (localStorage.getItem('KADOKI_VISION_UI') === '1') { window.KADOKI_VISION = true; }
      else {
        const bg = window.Capacitor?.Plugins?.BackgroundAudio;
        if (!bg || typeof bg.deviceModel !== 'function') {
          return;
        }
        const r = await bg.deviceModel();
        // Debug builds: device diagnostics on without the localStorage flag.
        try { if (r && r.debugBuild && !window._diag) window._diag = function () { console.warn.apply(console, arguments); }; } catch (_) {}
        try { if (r && r.simFold) window.__kadokiSimFold = true; } catch (_) {}
        // Compat mode fakes utsname ("iPad13,4" observed on device) — match on
        // the deeper signals instead; ANY hit means visionOS. A REAL machine
        // string means the NATIVE visionOS build: the transport is a system
        // ornament there, so the in-window HTML bar stays hidden
        // (kadoki-vision-native instead of kadoki-vision).
        const model = String(r?.model || '');
        const sig = (String(r?.productName || '') + ' ' + String(r?.hwTarget || '') + ' ' +
                     String(r?.hwProduct || '') + ' ' + model);
        const isVision = !!r?.visionClass || /visionos|xros|reality/i.test(sig);
        if (!isVision) return;
        window.KADOKI_VISION = true;
        window.KADOKI_VISION_NATIVE = model.startsWith('RealityDevice');
      }
      _kvDetected = true;
      document.body.classList.add(window.KADOKI_VISION_NATIVE ? 'kadoki-vision-native' : 'kadoki-vision');
      // Durable sync marker: detection lands ~700ms after boot, but app.js's
      // init (auto-restore) runs earlier — persist so the NEXT boot can gate
      // Vision-only diagnostics from its very first line.
      try { localStorage.setItem('KADOKI_IS_VISION', '1'); } catch (_) {}
      // Native build: keep the ornament informed of the ACTIVE MODE so it can
      // overlap the window bottom in audio mode (lots of dead black space
      // there) but hang fully below in card/read mode.
      if (window.KADOKI_VISION_NATIVE) {
        let lastMode = '';
        const pushMode = () => {
          const b = document.body.classList;
          const m = b.contains('mode-audio') ? 'audio' : (b.contains('mode-read') ? 'read' : 'card');
          if (m === lastMode) return;
          lastMode = m;
          try { window.Capacitor?.Plugins?.BackgroundAudio?.tpState?.({ mode: m }); } catch (_) {}
        };
        try { new MutationObserver(pushMode).observe(document.body, { attributes: true, attributeFilter: ['class'] }); } catch (_) {}
        pushMode();
        kvInstallCardNavZones();
      }
    } catch (_) {}
  }
  // Card-mode gaze nav zones (Vision native only): three big transparent
  // buttons — left = previous card, bottom-center = replay, right = next.
  // Each is its own interaction region, so the system hover glow lights the
  // whole zone (glyph included) when gazed. Clicks synthesize the existing
  // keyboard shortcuts (ArrowLeft / Space / ArrowRight), so navigation and
  // replay run the exact same code paths as a hardware keyboard — including
  // abMarkUserNav and the audio-floor bookkeeping. z-index 1 keeps them
  // UNDER the word-lookup overlays (z2/z3): gaze on text = dictionary, gaze
  // beside it = navigation. Being <button>s, the shell's chrome tap handler
  // skips them automatically.
  // GAZE GLOW OFF (user call, 2026-08-22): a band lighting up whenever the
  // gaze crossed the picture was distracting, and on a spatial card it also
  // flashed on advance (the zone's glow/:active state is hidden under the
  // depth layer until the card swap exposes the page for a frame). So the
  // zones are pointer-events:none — an element that is not a hit-test target
  // gets no hover region — and the pinch is resolved by COORDINATES from a
  // document-level capture listener instead (same pattern as the audio
  // subtitle frags). Word overlays still win: a click whose target is any
  // interactive element or the subtitle never reaches the zone check.
  const KV_NAV_ZONES = [['kvCardPrev', 'ArrowLeft'], ['kvCardReplay', 'Space'], ['kvCardNext', 'ArrowRight']];
  function kvInstallCardNavZones() {
    if (document.getElementById('kvCardPrev')) return;
    const mk = (id, glyph) => {
      const b = document.createElement('div');
      b.id = id;
      b.className = 'kv-cardnav-zone';
      b.innerHTML = '<span>' + glyph + '</span>';
      b.setAttribute('aria-hidden', 'true');
      document.body.appendChild(b);
    };
    mk('kvCardPrev',   '‹');
    mk('kvCardReplay', '⟲');
    mk('kvCardNext',   '›');
    document.addEventListener('click', (e) => {
      try {
        const b = document.body.classList;
        if (!b.contains('mode-card') || b.contains('card-srt')) return;
        const t = e.target;
        if (t && t.closest && t.closest('.kv-card-hit, .subtitle-text, .dict-frag, #dictPopup, button, a, input, select, textarea, [role="button"], .kai-modal, #cardCopyBtn, #kvSpatialDiag')) return;
        const x = e.clientX, y = e.clientY;
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        for (const [id, code] of KV_NAV_ZONES) {
          const z = document.getElementById(id);
          if (!z || getComputedStyle(z).display === 'none') continue;
          const r = z.getBoundingClientRect();
          if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          try { document.dispatchEvent(new KeyboardEvent('keydown', { code })); } catch (_) {}
          return;
        }
      } catch (_) {}
    }, true);
  }
  // ---- transport actions (MODULE scope: the visionOS ornament must work in
  // EVERY mode — the old inside-setup wiring only existed after audio mode
  // had opened once, which left the ornament dead in card mode) --------------
  // Audio mode with a loaded engine → our faded toggle (150ms; the native
  // default 20ms clicks). EVERY other situation → shellTogglePlay, the
  // mode-aware universal path (loads/starts card+read playback properly —
  // the raw bg toggle silently no-oped when the app booted into read mode
  // and the engine wasn't loaded yet).
  const tpTogglePlay = () => {
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (!bg) return;
    bg.getState().then(async (s) => {
      const inAudio = document.body.classList.contains('mode-audio');
      if (inAudio && s?.playing) { bg.pause({ fadeMs: 150 }); return; }
      if (inAudio && s?.ready) { await maybeSmartRewindBeforeResume(bg, s); bg.resume({ fadeMs: 150 }); return; }
      if (typeof window.shellTogglePlay === 'function') window.shellTogglePlay();
    }).catch(() => {
      try { if (typeof window.shellTogglePlay === 'function') window.shellTogglePlay(); } catch (_) {}
    });
  };
  // Cue steps go through the swipe handler's navByDx, which flips for the
  // "reverse swipe" pref — pre-flip so the BUTTONS always mean prev/next.
  // No-op until audio mode has initialized (navByDx is cue-based).
  const tpStepCue = (dir) => {
    if (!_abNavByDx) return;
    let dx = dir > 0 ? -100 : 100;              // navByDx: dx<0 = next
    try { if (window._hSwipeReversed && window._hSwipeReversed()) dx = -dx; } catch (_) {}
    _abNavByDx(dx);
  };
  let _abPaintDictPill = null;   // set by setupAbTransportBar (HTML pill visual)
  const tpApplyDict = () => {
    const off = localStorage.getItem('AB_DICT_LOOKUP') === '0';
    try { if (_abPaintDictPill) _abPaintDictPill(off); } catch (_) {}
    let st = document.getElementById('abDictModeStyle');
    if (off && !st) {
      st = document.createElement('style');
      st.id = 'abDictModeStyle';
      // pointer-events does NOT cascade as a block — cover the wrappers and
      // the frags inside them (both set explicit auto) as well.
      st.textContent = '#audiobookCueText, #audiobookCueText .kword, #audiobookPrevCueText, #audiobookPrevCueText .kword { pointer-events: none !important; }' +
        '#audiobookCueText .kword-hit, #audiobookPrevCueText .kword-hit { display: none !important; }' +
        '.subtitle-text .kv-card-hit { display: none !important; }';
      document.head.appendChild(st);
    } else if (!off && st) st.remove();
    // mirror into the native visionOS ornament (no-op elsewhere)
    try { window.Capacitor?.Plugins?.BackgroundAudio?.tpState?.({ dictOn: !off }); } catch (_) {}
  };
  const tpFlipDict = () => {
    try {
      const off = localStorage.getItem('AB_DICT_LOOKUP') === '0';
      localStorage.setItem('AB_DICT_LOOKUP', off ? '1' : '0');
    } catch (_) {}
    tpApplyDict();
  };
  // Native visionOS transport ornament: registered at LOAD, not at audio
  // init. Capacitor's triggerWindowJSEvent copies the data's properties
  // DIRECTLY onto the event object (no `detail`) — read e.action first.
  // Hardware keyboard (visionOS): MainViewController takes ← → Space as
  // UIKeyCommands and replays them here as the same document keydown the
  // nav zones synthesize, so every existing handler applies unchanged.
  window.addEventListener('kadokiKey', (e) => {
    let d = e && e.detail;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (_) { d = null; } }
    const code = (e && e.code) || (d && d.code) || '';
    if (!code) return;
    const a = document.activeElement;
    if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable)) return;
    const key = code === 'Space' ? ' ' : code;
    try { document.dispatchEvent(new KeyboardEvent('keydown', { code, key, bubbles: true, cancelable: true })); } catch (_) {}
  });
  // Tell native when a text field has focus so the key commands stand down.
  if (window.KADOKI_VISION_NATIVE) {
    const isField = (el) => !!(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable));
    const pushTyping = (on) => { try { window.Capacitor?.Plugins?.BackgroundAudio?.tpState?.({ typing: !!on }); } catch (_) {} };
    document.addEventListener('focusin', (e) => { if (isField(e.target)) pushTyping(true); }, true);
    document.addEventListener('focusout', (e) => { if (isField(e.target)) setTimeout(() => pushTyping(isField(document.activeElement)), 50); }, true);
  }
  window.addEventListener('kadokiTransport', (e) => {
    let d = e && e.detail;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (_) { d = { action: d }; } }
    const action = (e && e.action) || (d && d.action) || '';
    if (action === 'toggle') tpTogglePlay();
    else if (action === 'replay') { try { window.kadokiVideoMode?.replayCurrent?.(); } catch (_) {} }
    else if (action === 'epPrev') { try { window.kadokiVideoMode?.advanceEpisode?.(-1, true, true); } catch (_) {} }
    else if (action === 'epNext') { try { window.kadokiVideoMode?.advanceEpisode?.(1, true, true); } catch (_) {} }
    else if (action === 'epBrowse') { try { window.kadokiVideoMode?.openBrowser?.(); } catch (_) {} }
    else if (action === 'ankiSend') {
      // Ornament send button (Vision — swipe-up send is disabled there).
      // Video titles send the current subtitle + frame grab + audio clip;
      // card mode sends the current card through the same path as swipe-up.
      try {
        if (window.kadokiVideoMode?.isVideoTitle?.()) window.kadokiVideoMode.ankiSend();
        else if (window.kadokiCardAnkiSend) window.kadokiCardAnkiSend();
      } catch (err) { console.warn('ankiSend:', err); }
    }
    else if (action === 'prev') tpStepCue(-1);
    else if (action === 'next') tpStepCue(1);
    else if (action === 'dict') tpFlipDict();
    else if (action === 'spatial') {
      // Audio mode + video title: the cube toggles the video AI-3D stereo;
      // otherwise it's card mode's flat ⇄ spatial pictures switch.
      try {
        if (!(window.kadokiVideoMode && window.kadokiVideoMode.maybeToggle3d())) window.kvSpatial?.toggle?.();
      } catch (_) {}
    }
    else if (action === 'summary') {
      // visionOS transport bar: the chapter summary is reachable from EVERY
      // mode here, not just audio (openCurrentChapter resolves the chapter
      // from whichever modality is active and opens a self-contained popup).
      try { window.aiTimeline && window.aiTimeline.openCurrentChapter && window.aiTimeline.openCurrentChapter(window._activeTitleId); } catch (_) {}
    } else if (action === 'chrome') {
      try { window.shellToggleChrome && window.shellToggleChrome(); } catch (_) {}
    } else if (action === 'menu') {
      // No event → openShellMoreMenu anchors to the header hamburger's rect
      // (clamped on-screen even while the chrome is hidden).
      try { window.openShellMoreMenu && window.openShellMoreMenu(); } catch (_) {}
    } else if (action.indexOf('mode:') === 0) {
      try { window.setShellMode && window.setShellMode(action.slice(5), { force: true }); } catch (_) {}
    }
  });

  function setupAbTransportBar() {
    if (_abTpBound) return;
    const bar = document.getElementById('abTransportBar');
    if (!bar) return;
    _abTpBound = true;
    const prev = document.getElementById('abTpPrev');
    const next = document.getElementById('abTpNext');
    const play = document.getElementById('abTpPlay');
    const dict = document.getElementById('abTpDict');
    const stepCue = tpStepCue, togglePlay = tpTogglePlay;
    prev?.addEventListener('click', (e) => { e.stopPropagation(); stepCue(-1); });
    next?.addEventListener('click', (e) => { e.stopPropagation(); stepCue(1); });
    play?.addEventListener('click', (e) => { e.stopPropagation(); togglePlay(); });
    // Icon + visibility sync (cheap poll, only while the bar exists on Vision).
    setInterval(() => {
      try {
        if (!play || document.hidden || !document.body.classList.contains('kadoki-vision')) return;
        const want = window._bgPlaying ? '❚❚' : '▶';
        if (play.textContent !== want) play.textContent = want;
        const chromeBtn = document.getElementById('abTpChrome');
        if (chromeBtn) {
          const g = document.body.classList.contains('chrome-hidden') ? '⌃' : '⌄';
          if (chromeBtn.textContent !== g) chromeBtn.textContent = g;
        }
        // Movie mode (辞書 off): controls appear when paused, vanish while
        // playing — the movie-player idiom. Dictionary mode keeps the bar
        // pinned (it's the only pause control when text taps are lookups).
        const dictOff = localStorage.getItem('AB_DICT_LOOKUP') === '0';
        bar.classList.toggle('tp-auto-hidden', dictOff && !!window._bgPlaying);
      } catch (_) {}
    }, 800);
    // Chrome (top bar) toggle lives ON the transport bar now — tap-anywhere
    // chrome toggling is disabled in audio mode on Vision.
    document.getElementById('abTpChrome')?.addEventListener('click', (e) => {
      e.stopPropagation();
      try { window.shellToggleChrome && window.shellToggleChrome(); } catch (_) {}
    });
    // Movie mode: a click anywhere on the audio view (not on controls) is
    // play/pause, faded. In dictionary mode clicks belong to word lookup.
    document.getElementById('audiobookModeView')?.addEventListener('click', (e) => {
      if (!window.KADOKI_VISION) return;
      if (localStorage.getItem('AB_DICT_LOOKUP') !== '0') return;
      const t = e.target;
      if (t && t.closest && t.closest('button, input, #abTransportBar, #abRepeatBar, [data-role="scrub"], .transport-row')) return;
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      if (!bg) return;
      bg.getState().then(async (s) => {
        if (s?.playing) bg.pause({ fadeMs: 150 });
        else if (s?.ready) { await maybeSmartRewindBeforeResume(bg, s); bg.resume({ fadeMs: 150 }); }
      }).catch(() => {});
    });
    // 辞書 pill: ON (default) = words tappable for lookup; OFF = the subtitle
    // is fully inert (no gaze glow, no accidental lookups; swipes still work
    // through the parent view). Logic lives in tpApplyDict/tpFlipDict (module
    // scope, shared with the ornament) — this wires the pill visual.
    _abPaintDictPill = (off) => { dict?.classList.toggle('dict-off', off); };
    tpApplyDict();
    dict?.addEventListener('click', (e) => { e.stopPropagation(); tpFlipDict(); });
  }

  let _abCueDictBound = false;
  function installAudiobookCueTapHandler() {
    if (_abCueDictBound) return;
    if (!document.getElementById('audiobookCueText')) return;
    _abCueDictBound = true;
    // visionOS gaze-capsule fix, round 2. Moving the container listener to
    // document root wasn't enough — ancestor touch listeners (the swipe
    // navigator on the whole audiobook view) still made WebKit emit a
    // gaze-hover capsule per character span. Definitive fix: the spans are
    // pointer-events:none, so they CANNOT be hit-test targets (→ no
    // interaction regions, no capsules); the tap lands on the container and
    // the tapped character is resolved by COORDINATES instead of by event
    // target. Identical behavior for finger taps on phones.
    if (!document.getElementById('abCueDictStyle')) {
      const st = document.createElement('style');
      st.id = 'abCueDictStyle';
      st.textContent = '#audiobookCueText .dict-frag, #audiobookPrevCueText .dict-frag { pointer-events: none; }';
      document.head.appendChild(st);
    }
    // A tap while the dictionary popup is open only CLOSES it — it must not
    // look up whatever word sat under the finger (2026-11-24, user: "the
    // whole app works this way except the new video mode"). The capture-
    // phase dismiss in enhanced-dictionary.js hides the popup at touchstart,
    // so by click time it's already gone: remember, at the START of the
    // gesture, whether it was open.
    const _popupOpenNow = () => { const p = document.getElementById('dictPopup'); return !!(p && p.style.display !== 'none' && p.offsetParent !== null); };
    let _popupOpenAtDownTs = 0;
    const _noteDown = () => {
      if (_popupOpenNow()) _popupOpenAtDownTs = Date.now();
      else if (Date.now() - _popupOpenAtDownTs > 80) _popupOpenAtDownTs = 0;   // pointerdown + touchstart of ONE tap share a mark
    };
    document.addEventListener('touchstart', _noteDown, { capture: true, passive: true });
    document.addEventListener('pointerdown', _noteDown, { capture: true, passive: true });
    window.kadokiTapWasDictDismiss = () =>
      (Date.now() - _popupOpenAtDownTs < 1200) ||
      (window._dictPopupDismissedTs && Date.now() - window._dictPopupDismissedTs < 500);
    document.addEventListener('click', async (e) => {
      const t0 = e.target;
      if (window.kadokiTapWasDictDismiss()) {
        const p = document.getElementById('dictPopup');
        if (p && p.contains(t0)) return;
        try { if (_popupOpenNow()) window.hideDictPopup?.(); } catch (_) {}
        return;
      }
      // The PREVIOUS-cue panel (visionOS video Titles only) is dict-tappable
      // exactly like the current one — check it FIRST so a tap there resolves
      // against ITS OWN element (and therefore its own dataset.cueIdx), not
      // the currently-playing cue's.
      const prevCueEl = document.getElementById('audiobookPrevCueText');
      const cueEl = (prevCueEl && t0 && t0.nodeType === 1 && prevCueEl.contains(t0))
        ? prevCueEl : document.getElementById('audiobookCueText');
      if (!cueEl) return;
      if (!(t0 === cueEl || (t0 && t0.nodeType === 1 && cueEl.contains(t0)))) return;
      // Name/place squiggle wrappers own their taps (char/place popup) — with
      // the frags inert the wrapper IS the target now, so guard explicitly.
      if (t0.closest && t0.closest('.kchar-name, .kplace-name')) return;
      if (typeof window.performDictLookup !== 'function') return;
      const spans = Array.from(cueEl.querySelectorAll('.dict-frag'));
      if (!spans.length) return;
      let idx = -1;
      if (t0.classList && t0.classList.contains('kword-hit') && Number.isFinite(t0._kwFragStart)) {
        // Tap landed on a word overlay: look up THAT word (its first char —
        // the deinflector reproduces the same longest match the chunker
        // found), regardless of which character the gaze point was over.
        idx = t0._kwFragStart;
      } else {
        // Coordinate hit test (spans are inert): find the char under the tap.
        // No rect match = tapped the padding — same outcome as the old
        // target-must-be-a-frag check.
        const x = e.clientX, y = e.clientY;
        for (let i = 0; i < spans.length; i++) {
          const r = spans[i].getBoundingClientRect();
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) { idx = i; break; }
        }
      }
      if (idx < 0 || idx >= spans.length) return;
      const cueIdx = parseInt(cueEl.dataset.cueIdx);
      const cue = Number.isFinite(cueIdx) ? abCues[cueIdx] : null;
      window.lookupContext = {
        source: 'audiobook',
        card: null,
        cardIdx: -1,
        sentence: cue ? cue.text : '',
        cueAudioPath: abAudioPath,
        cueStartMs: cue ? cue.startMs : null,
        cueEndMs:   cue ? cue.endMs   : null,
        cueIndex:   Number.isFinite(cueIdx) ? cueIdx : -1,
        cues:       abCues
      };
      try { await window.performDictLookup(spans, idx); }
      catch (err) { rlog('Audiobook dict error: ' + (err?.message || err)); }
    });
  }

  // ---- Lock-screen subtitle artwork --------------------------------------
  // Render the current subtitle into a square image and push it as the Now
  // Playing artwork, so the sentence is BIG and readable on the lock screen /
  // Always-On Display (the artist-slot text is tiny). Driven from the cue-
  // change path below, so it only re-renders when the subtitle changes.
  // Toggle off with localStorage.LOCKSCREEN_SUBTITLE_ART = '0' (uses cover art).
  let _subArtCanvas = null;
  function _subtitleArtEnabled() {
    try { return localStorage.getItem('LOCKSCREEN_SUBTITLE_ART') !== '0'; } catch (_) { return true; }
  }
  function _wrapToWidth(ctx, text, maxW) {
    // Character-based wrap — correct for Japanese (no spaces) and fine for
    // romaji. Each line is grown until the next char would overflow maxW.
    const lines = [];
    let line = '';
    for (const ch of text) {
      const test = line + ch;
      if (line && ctx.measureText(test).width > maxW) { lines.push(line); line = ch; }
      else line = test;
    }
    if (line) lines.push(line);
    return lines;
  }
  function renderSubtitleArtwork(rawText) {
    try {
      const text = String(rawText || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      if (!text) return '';
      const S = 600, PAD = 48, maxW = S - PAD * 2, maxH = S - PAD * 2;
      let cv = _subArtCanvas;
      if (!cv) { cv = _subArtCanvas = document.createElement('canvas'); cv.width = S; cv.height = S; }
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, S, S);
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const font = (px) => `600 ${px}px "Hiragino Mincho ProN", "YuMincho", Georgia, serif`;
      // Largest font (80→24px) at which every wrapped line fits the box.
      let lines = [], fontPx = 24;
      for (let px = 80; px >= 24; px -= 2) {
        ctx.font = font(px);
        const wrapped = _wrapToWidth(ctx, text, maxW);
        lines = wrapped; fontPx = px;
        if (wrapped.length * (px * 1.35) <= maxH) break;
      }
      ctx.font = font(fontPx);
      const lineH = fontPx * 1.35;
      let y = (S - lines.length * lineH) / 2 + lineH / 2;
      for (const ln of lines) { ctx.fillText(ln, S / 2, y); y += lineH; }
      return cv.toDataURL('image/jpeg', 0.9);
    } catch (_) { return ''; }
  }
  // Re-push the lock-screen artwork to match the CURRENT preference state.
  // Called by the Preferences "subtitle as cover art" toggle so flipping it
  // takes effect immediately (not at the next play-start): ON → re-render the
  // current cue's subtitle art; OFF → restore the title's cover (or clear to
  // plain if the title has none).
  window._refreshLockscreenArt = async function () {
    try {
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      if (!bg) return;
      const cueText = (abCurrentCueIdx >= 0 && abCues[abCurrentCueIdx]) ? abCues[abCurrentCueIdx].text : '';
      if (_subtitleArtEnabled()) {
        if (!cueText) return;                  // nothing playing yet — next cue will paint
        if (bg.setSubtitleArt) {
          bg.setSubtitleArt({ text: cueText }).catch(() => {});
        } else {
          const art = renderSubtitleArtwork(cueText);
          if (art) bg.setMetadata({ title: abAudioName || 'Audiobook', subtitle: cueText, artwork: art }).catch(() => {});
        }
      } else {
        let coverArt = '';
        try {
          if (window.titleStore && window._activeTitleId) {
            const t = await window.titleStore.get(window._activeTitleId);
            coverArt = t?.attachments?.cover?.dataUri || '';
          }
        } catch (_) {}
        bg.setMetadata({ title: abAudioName || 'Audiobook', subtitle: cueText, artwork: coverArt }).catch(() => {});
      }
    } catch (_) {}
  };

  // Synchronous path: cue idx → text, chunk highlight, cue-precise paint.
  // Runs every position event. Nothing here can await — that was the bug
  // where a hung await on titleStore.list() (Preferences plugin slowness)
  // would block the highlight sync forever after the first cue painted.
  // "Syncing subtitles" indicator for auto-transcribed titles: shown in the
  // cue area whenever the playhead sits in audio the on-device job hasn't
  // reached yet (a seek into the middle of the book). findCueAtTime would
  // otherwise return the LAST transcribed cue, freezing a stale line on screen
  // with no hint that anything is happening. Bar = the job's progress toward
  // the playhead; small line = whole-book coverage.
  let _abSyncShown = false, _abSyncLastPaint = 0, _abSyncTimer = null, _abSyncPosMs = 0;
  function abRenderSyncIndicator(cueEl, st) {
    const now = Date.now();
    if (_abSyncShown && now - _abSyncLastPaint < 250) return;
    _abSyncLastPaint = now;
    const pct = Math.round((st.progress || 0) * 100);
    const cov = st.coveragePct >= 0 ? (window.i18n?.t?.('at.overall', 'overall') || 'overall') + ' ' + st.coveragePct + '%' : '';
    if (!document.getElementById('abSyncStyle')) {
      const css = document.createElement('style');
      css.id = 'abSyncStyle';
      css.textContent =
        '.ab-sync{display:flex;flex-direction:column;align-items:center;gap:10px;padding:6px 0;}' +
        '.ab-sync-label{font-size:.8em;opacity:.85;}' +
        '.ab-sync-track{width:min(60vw,320px);height:6px;border-radius:3px;background:rgba(255,255,255,.14);overflow:hidden;}' +
        '.ab-sync-fill{height:100%;width:0;border-radius:3px;background:var(--accent-audio,#b794f6);transition:width .25s linear;}' +
        '.ab-sync-fill.idle{width:38%;animation:abSyncSlide 1.2s ease-in-out infinite alternate;}' +
        '@keyframes abSyncSlide{from{transform:translateX(-100%)}to{transform:translateX(260%)}}' +
        '.ab-sync-sub{font-size:.6em;opacity:.55;}';
      document.head.appendChild(css);
    }
    let box = cueEl.querySelector('.ab-sync');
    if (!box) {
      cueEl.textContent = '';
      box = document.createElement('div');
      box.className = 'ab-sync';
      box.innerHTML = '<div class="ab-sync-label"></div><div class="ab-sync-track"><div class="ab-sync-fill"></div></div><div class="ab-sync-sub"></div>';
      cueEl.appendChild(box);
    }
    const label = window.i18n?.t?.('at.syncing', 'Syncing subtitles…') || 'Syncing subtitles…';
    box.querySelector('.ab-sync-label').textContent = label + (pct > 0 ? ' ' + pct + '%' : '');
    const fill = box.querySelector('.ab-sync-fill');
    if (pct > 0) { fill.classList.remove('idle'); fill.style.width = pct + '%'; }
    else { fill.classList.add('idle'); fill.style.width = ''; }
    box.querySelector('.ab-sync-sub').textContent = cov;
    _abSyncShown = true;
    // Position events stop while paused, so nothing else would take this
    // screen down once the subtitles arrive (it sat on "Syncing…" until play).
    if (!_abSyncTimer) {
      const tid = window._activeTitleId;
      _abSyncTimer = setInterval(() => {
        if (!_abSyncShown || window._activeTitleId !== tid || !document.body.classList.contains('mode-audio')) {
          clearInterval(_abSyncTimer); _abSyncTimer = null; return;
        }
        if (document.hidden) return;
        try { abUpdateCueDisplay(_abSyncPosMs); } catch (_) {}
      }, 1000);
    }
  }

  function abUpdateCueDisplay(positionMs) {
    if (!abCues.length) {
      console.log('[abUpdate] abCues empty; pos=' + positionMs);
      return;
    }
    // Drag-scrub in progress: the finger owns the cue display (abScrubPaintCue).
    if (window._readerScrubbing && !window._abScrubPainting) return;
    let idx = window.srtParser.findCueAtTime(abCues, positionMs);
    // READ mode: bind the NEXT line ~200 ms early. The 150 ms position poll +
    // bridge + paint meant every line bound 150-340 ms late (measured), so the
    // fill started a few characters down. Bound early, the indicator waits at
    // the top of the new line and the fill starts on the beat.
    if (!document.hidden && document.body.classList.contains('mode-read') && idx >= 0 && idx + 1 < abCues.length) {
      const nx = abCues[idx + 1];
      if (nx && positionMs + 200 >= nx.startMs) idx = idx + 1;
    }
    // Hold the swipe target until the playhead catches up (see _abSeekGuardUntil),
    // so a mid-playback swipe doesn't flicker between cues while the seek lands.
    if (_abSeekGuardUntil > 0) {
      if (Date.now() > _abSeekGuardUntil) _abSeekGuardUntil = 0;
      else return;
    }
    // Untranscribed region (auto-transcribed titles only): show the sync
    // indicator instead of a stale cue; re-render the real cue as soon as the
    // job covers the playhead (the _abSyncShown flag defeats the idx memo).
    // AUDIO MODE ONLY: in read mode this early-return would freeze the paged
    // reader's cue follow (it sits upstream of __onPagedCueUpdate) every time
    // the playhead touched uncovered audio — one of the "cursor stops
    // following" paths. The reader keeps its own frontier behavior.
    if (!document.hidden && document.body.classList.contains('mode-audio')) {
      let st = null;
      try { st = window.autoTranscribe?.syncState?.(positionMs); } catch (_) { st = null; }
      if (st) {
        const el = document.getElementById('audiobookCueText');
        _abSyncPosMs = positionMs;
        if (el) abRenderSyncIndicator(el, st);
        return;
      }
    } else {
      // READ mode (or screen off), playhead in UNTRANSCRIBED audio: findCueAtTime
      // answers the last cue ≤ position — the transcription FRONTIER — and the
      // paged reader dutifully followed it, yanking the view back to the
      // frontier text after every set-playhead into uncovered audio (Android
      // whisper needs seconds to catch up; user: "starts playing at 1.6k
      // chars"). No cue is right here: hold the reader where it is and let the
      // backfilled cues drive the follow once they land.
      // Only a GENUINE gap holds: past the last cue's end with no next cue in
      // sight. The transcriber's coverage has small seams between its 30 s
      // windows (last cue end → window end); holding there delayed every
      // line after a seam by 1.5-5 s (measured "kw bind lag").
      let st = null;
      try { st = window.autoTranscribe?.syncState?.(positionMs); } catch (_) { st = null; }
      if (st) {
        const cur = idx >= 0 ? abCues[idx] : null;
        const nx = idx >= 0 ? abCues[idx + 1] : abCues[0];
        const pastCur = !cur || positionMs > (cur.endMs || cur.startMs) + 800;
        const noNext = !nx || nx.startMs - positionMs > 4000;
        // A cue that ended long before the playhead is never "current" — after
        // a jump into untranscribed audio it is the old frontier, and painting
        // it yanked the reader back there (40 % → 18.7 %, 60 % → 51 %).
        const stale = !!cur && positionMs - (cur.endMs || cur.startMs) > 15000;
        if (pastCur && (noNext || stale)) { _abSyncShown = true; return; }
      }
    }
    if (idx === abCurrentCueIdx && !_abSyncShown) return;
    _abSyncShown = false;
    abCurrentCueIdx = idx;
    // SCREEN-OFF FAST PATH: while hidden, skip every in-app DOM write (the
    // per-character token spans were the heaviest per-cue work) and the
    // highlight sync — invisible until the screen comes back, when the
    // visibilitychange handler resets abCurrentCueIdx and the next position
    // event re-renders everything. The lock-screen artwork/metadata push and
    // the __onPagedCueUpdate hook (listening stats) below STILL run.
    const _hidden = !!document.hidden;
    const cueEl = _hidden ? null : document.getElementById('audiobookCueText');
    // Freshly transcribed stretch whose first line hasn't been spoken yet: the
    // "current" cue is the last one before the gap, possibly many minutes old.
    // Never present that as what is being said now.
    const _staleCue = idx >= 0 && positionMs - (abCues[idx].endMs || abCues[idx].startMs) > 15000 &&
      window.autoTranscribe?.isCoveredMs?.(positionMs) === true;
    if (cueEl) {
      if (idx >= 0 && !_staleCue) {
        renderAudiobookCueTokens(cueEl, abCues[idx].text, idx);
        // Karaoke: word-level sweep on the freshly rendered cue (no-op
        // without word timings). Video titles / YouTube Collections without
        // real timings get the synthesized per-character sweep (as scrub).
        try { window.wordHighlight?.setSpanCue(cueEl, _abKaraokeCue(abCues[idx])); } catch (_) {}
      } else {
        cueEl.textContent = '…';
      }
      try { window.kvDuoSplitOnCue?.(idx); } catch (_) {}
    }
    // PREVIOUS cue (visionOS video Titles — user request: "I often have to
    // pause, rewind etc. to catch something just said"). PAUSED 2026-08-30:
    // gaze-hover worked on both the current and previous panel in stereo/3D
    // mode, but a dictionary tap on the previous line always resolved to
    // the CURRENT line's word instead — root cause not yet found (native
    // tap-routing diagnostics added, then the user reported the diagnostic
    // toast never even fired, which rules out a simple JS mis-route and
    // needs a slower proper look). Disabled via this one flag rather than
    // ripping the feature out — the DOM element, positioning math, CSS, and
    // native RealityKit "subsPrev" attachment all stay in place and
    // harmlessly no-op while prevEl never gets any content (CSS :empty
    // hides it; the native attachment's own `!prevSubText.isEmpty` guard
    // disables it) — flip this back to true to resume debugging.
    const PREV_SUBTITLE_ENABLED = false;
    if (PREV_SUBTITLE_ENABLED && !_hidden && window.KADOKI_VISION_NATIVE && document.body.classList.contains('kadoki-video-title')) {
      const prevEl = document.getElementById('audiobookPrevCueText');
      if (prevEl) {
        if (idx > 0 && abCues[idx - 1]) {
          renderAudiobookCueTokens(prevEl, abCues[idx - 1].text, idx - 1);
        } else {
          prevEl.innerHTML = '';
          delete prevEl.dataset.cueIdx;
        }
      }
    }
    // Upcoming cue (grayed, plain text → not dict-tappable). Always kept in
    // sync here; CSS (body.pref-audio-nextsub-on) decides whether it shows.
    const nextEl = _hidden ? null : document.getElementById('audiobookNextCueText');
    if (nextEl) {
      const nx = (idx >= 0 && idx + 1 < abCues.length) ? abCues[idx + 1] : null;
      nextEl.textContent = (nx && nx.text) ? nx.text : '';
    }
    console.log('[abUpdate] cue=' + idx + ' pos=' + positionMs +
      ' mapsReady=' + !!abCueToChunk + ' chunks=' + chunks.length);

    // Reading-mode highlight sync: chunk active class + cue-precise CSS
    // highlight. Done FIRST (synchronously) so it stays reliable.
    //
    // When the PAGED reader is the active view, skip our own highlight
    // paint — both readers write to the same `cue-active` CSS highlight
    // key, so painting onto the (hidden) legacy chunks would overwrite
    // the paged reader's range and freeze its visible highlight mid-play.
    // Instead, hand the cue off to the paged reader via a global hook so
    // it can paint onto its own chunks. The legacy active-class tagging
    // still runs above so cross-mode sync (chunk→card lookups) stays
    // consistent.
    const pagedView = document.getElementById('readingPagedView');
    // The paged view is display:flex ALWAYS now; visibility is the show/hide
    // toggle. Must check BOTH or this reads "paged active" even in audio/card mode
    // (which left the audio subtitle's cue-active highlight painting green on iOS).
    const pagedActive = !!(pagedView && pagedView.style.display !== 'none' && pagedView.style.visibility !== 'hidden');
    if (!_hidden && abCueToChunk && idx >= 0) {
      let chunkIdx = abCueToChunk[idx];
      if (chunkIdx < 0) {
        let prevCue = -1, prevChunk = -1;
        for (let i = idx - 1; i >= 0; i--) {
          if (abCueToChunk[i] >= 0) { prevCue = i; prevChunk = abCueToChunk[i]; break; }
        }
        let nextCue = -1, nextChunk = -1;
        for (let i = idx + 1; i < abCueToChunk.length; i++) {
          if (abCueToChunk[i] >= 0) { nextCue = i; nextChunk = abCueToChunk[i]; break; }
        }
        if (prevChunk >= 0 && nextChunk >= 0 && nextCue > prevCue) {
          const ratio = (idx - prevCue) / (nextCue - prevCue);
          chunkIdx = Math.round(prevChunk + ratio * (nextChunk - prevChunk));
        } else if (prevChunk >= 0) chunkIdx = prevChunk;
        else if (nextChunk >= 0) chunkIdx = nextChunk;
      }
      if (chunkIdx >= 0 && chunkIdx !== lastMatchedIdx) {
        setActive(chunkIdx);
        if (typeof window.currentCardIndex === 'number') tagChunkWithCard(chunkIdx, window.currentCardIndex);
      }
      if (!pagedActive) {
        if (chunkIdx >= 0 && idx >= 0 && abCues[idx]) {
          setCueHighlight(chunkIdx, abCues[idx].text);
        } else {
          clearCueHighlight();
        }
      }
    }
    // Call __onPagedCueUpdate REGARDLESS of paged-reader visibility —
    // even when the paged reader view is hidden (audio mode, card mode),
    // the hook still needs to fire so the top-left progress strip
    // updates. The hook itself early-returns from the highlight-paint
    // path when viewEl is hidden; the progress update happens before
    // that return.
    if (typeof window.__onPagedCueUpdate === 'function') {
      // Pass positionMs so the hook can tell a CONTINUOUS listen from a
      // SEEK by comparing playhead advance to wall-clock (rate-aware),
      // instead of the old cue-start-time gap which dropped every cue
      // longer than 3 s and under-counted listening by ~half.
      try { window.__onPagedCueUpdate(idx, idx >= 0 ? abCues[idx] : null, positionMs); } catch (e) {}
    }

    // Lock screen + audio view image — fire-and-forget. Any latency on
    // the Preferences plugin (titleStore.list) is isolated from the
    // highlight path above.
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (bg && idx >= 0) {
      const cueText = abCues[idx].text;
      const meta = { title: abAudioName || 'Audiobook', subtitle: cueText };
      // Sentence in the lock-screen ARTWORK space, big + serif. Cue-gated by the
      // early-return at the top of this function, so it only renders when the
      // subtitle changes (not every 150ms tick).
      if (_subtitleArtEnabled()) {
        if (bg.setSubtitleArt) {
          // Preferred: NATIVE renders serif text over the dimmed cover — robust
          // in the background, tiny bridge payload (just the text). The cover
          // was handed to native via setMetadata's artwork at play-start.
          bg.setSubtitleArt({ text: cueText }).catch(() => {});
        } else {
          // Fallback (older native build): JS-canvas serif on black.
          const art = renderSubtitleArtwork(cueText);
          if (art) meta.artwork = art;
        }
      }
      bg.setMetadata(meta).catch(() => {});
    }
    if (!_hidden) updateAudiobookCardImage(idx);   // in-app image: invisible while hidden
  }

  // Image-resolution side-effect — runs async, isolated from cue sync.
  // Cover lookup memoized per title: this runs on EVERY cue change (~every
  // 3-5s for an entire listening session, screen-off included on Android),
  // and titleStore.list() is a Preferences-bridge read + JSON.parse of the
  // whole titles blob each call. The cover cannot change mid-title, so one
  // lookup per title is enough.
  let _abCoverCacheTitleId = null, _abCoverCacheSrc = '';
  // Title switch STARTED: swap to the incoming title's cover right away. The
  // lazy path below only runs on the new title's first cue render, so the
  // outgoing cover stayed up through the whole open (file rehydrate included).
  window._abPrimeCover = function (titleId, src) {
    const imgEl = document.getElementById('audiobookCardImage');
    if (src) { _abCoverCacheTitleId = titleId; _abCoverCacheSrc = src; }
    else { _abCoverCacheTitleId = null; _abCoverCacheSrc = ''; }
    if (!imgEl) return;
    try {
      if (src) { if (imgEl.src !== src) imgEl.src = src; imgEl.style.display = ''; }
      else { imgEl.removeAttribute('src'); imgEl.style.display = 'none'; }
    } catch (_) {}
  };
  async function updateAudiobookCardImage(idx) {
    const imgEl = document.getElementById('audiobookCardImage');
    if (!imgEl) return;
    // Mid-switch the OUTGOING title is still active (and may still be ticking
    // cues) — don't let it repaint its cover over the primed one.
    if (window._titleSwitchInFlight && _abCoverCacheTitleId !== window._activeTitleId) return;
    let src = '';
    // Title changed: drop the PREVIOUS title's cover right now — the lookup
    // below is async, and the old image sat on screen until it resolved
    // (the "flash of the last title's cover" on every switch).
    if (_abCoverCacheTitleId !== window._activeTitleId) {
      try { imgEl.removeAttribute('src'); imgEl.style.display = 'none'; } catch (_) {}
    }
    try {
      if (window._activeTitleId && window.titleStore?.list) {
        if (_abCoverCacheTitleId === window._activeTitleId) {
          src = _abCoverCacheSrc;
        } else {
          const titles = await window.titleStore.list();
          const tit = titles.find(t => t.id === window._activeTitleId);
          src = tit?.attachments?.cover?.dataUri || '';
          _abCoverCacheTitleId = window._activeTitleId;
          _abCoverCacheSrc = src;
        }
      }
    } catch (e) {}
    // YouTube Collection: the thumbnail of the video playing now.
    try { const ys = window.ytCollection?.coverAt?.(); if (ys) src = ys; } catch (_) {}
    if (!src && abCueToChunk && idx >= 0) {
      const chunkIdx = abCueToChunk[idx];
      if (chunkIdx >= 0 && Array.isArray(window.allNotes)) {
        const card = window.allNotes[chunkIdx];
        const m = card?.imageHtml?.match(/src="([^"]+)"/);
        if (m) src = m[1];
      }
    }
    if (src && imgEl.src !== src) imgEl.src = src;
    imgEl.style.display = src ? '' : 'none';
  }

  // Last time we persisted the audio playhead (throttle for the per-position
  // durability save below). Module-scoped so it throttles globally.
  let _abLastSaveAt = 0;
  // Last time the top-left progress strip was updated from a position event.
  // In READ mode the strip update scans every chunk via getBoundingClientRect
  // (a forced synchronous reflow); at the raw ~6.7Hz position cadence that was
  // a full-EPUB reflow 6-7x/sec for the whole whispersync listen. Throttle it.
  let _abStripUpdateAt = 0;

  // True when the audio engine's loaded context (cues + audio file) belongs to
  // the ACTIVE title. During a title switch there is a window where the old
  // title's audio still emits position events after #deckName/_activeTitleId
  // already flipped — attributing those writes to the new title was the
  // cross-title position/furthest pollution. When ownership is unclear we SKIP
  // the JS saves entirely: the native durable save + the url-matched restore
  // floors cover the gap, and a skipped save can never corrupt a key.
  function abEngineOwnsActiveDeck() {
    return !!abContextLoadedForDeck && abContextLoadedForDeck === currentDeckName();
  }
  // Exposed for Drive sync: true only when the audio engine is loaded for the
  // currently-shown title, so sync won't capture a previous title's playhead.
  window.abEngineOwnsActiveDeck = abEngineOwnsActiveDeck;

  // ───────────────────────── Chapter Repeat (audio mode) ─────────────────────
  // "Repeat-one" mode: while ON, when a chapter ends naturally it seeks back to
  // its start and plays once more (a Japanese TTS announces it), then flows into
  // the next chapter — which also repeats once (x1 per chapter, never infinite).
  // "次の章へ" during a repeat pass jumps to the next chapter's start. Chapters
  // come from the aiChunks map (cueStart/cueEnd cue-index ranges). Place-safe:
  // every seek mirrors jumpToChapter (captureCurrent first; furthest is forward-
  // only so a backward repeat seek can't lower it).
  let abRepeatOn = false;
  let abChapMap = null;          // array of chunks {idx,cueStart,cueEnd,label,...}
  let _abInRepeatPass = -1;      // chapter idx native reports it is repeating (-1 = none) — drives 次の章へ
  let _abRepeatWired = false;

  function abBg() { return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.BackgroundAudio) || null; }
  // Detection + the spoken announce + the seek-back now live in the NATIVE plugin
  // (BackgroundAudio.setChapterRepeat) so they work backgrounded / screen-off — iOS
  // suspends the WebView, so JS can't do it. Until that native build ships, the
  // toggle stays greyed (graceful no-op on an old build).
  function abNativeRepeatAvailable() { const bg = abBg(); return !!(bg && typeof bg.setChapterRepeat === 'function'); }

  function abHasChapters() {
    return !!(abChapMap && abChapMap.filter((c) => c && c.cueStart >= 0 && c.cueEnd >= c.cueStart).length >= 2);
  }

  // Map the chapter chunks → the boundary list native repeats over.
  function abBuildChapterBounds() {
    if (!abChapMap || !abCues.length) return [];
    const out = [];
    for (const ch of abChapMap) {
      if (!ch || ch.cueStart < 0 || ch.cueEnd < ch.cueStart) continue;
      const s = abCues[ch.cueStart], e = abCues[ch.cueEnd];
      if (!s || !e || !Number.isFinite(s.startMs) || !Number.isFinite(e.endMs)) continue;
      // Label uses the ORIGINAL chunk number; but the wire `idx` must be CONTIGUOUS
      // (out.length), because chunks with no cue alignment are skipped above — a gap
      // in the original idx would make iOS's idx-field adjacency (curIdx===prev+1)
      // silently skip the repeat across the gap (Android uses array position). Emitting
      // contiguous idx makes both engines agree; JS only uses the event idx as >=0/-1.
      const label = (ch.label && String(ch.label).trim()) ? String(ch.label).trim() : ('第' + ((ch.idx | 0) + 1) + '章');
      out.push({ idx: out.length, startMs: Math.max(0, Math.round(s.startMs)), endMs: Math.max(0, Math.round(e.endMs)), announce: label + ' を繰り返します' });
    }
    return out;
  }
  // Hand the on/off flag + boundaries to native. Gated on audio mode owning the
  // deck (native has no mode concept) — sending enabled:false on leave/read/card
  // preserves the audio-mode-only behavior.
  function abSendChapterRepeat() {
    const bg = abBg();
    if (!bg || typeof bg.setChapterRepeat !== 'function') return;
    try {
      if (!abEngineOwnsActiveDeck() || !document.body.classList.contains('mode-audio')) {
        bg.setChapterRepeat({ enabled: false, chapters: [] });
        return;
      }
      const chapters = abBuildChapterBounds();
      const enabled = !!(abRepeatOn && chapters.length >= 2);
      bg.setChapterRepeat({ enabled, chapters });
    } catch (_) {}
  }

  async function abLoadChapMap() {
    abChapMap = null;
    try {
      const tid = window._activeTitleId;
      if (tid && window.aiChunks && typeof window.aiChunks.getMap === 'function') {
        const m = await window.aiChunks.getMap(tid);
        if (m && Array.isArray(m.chunks)) abChapMap = m.chunks;
      }
    } catch (_) { abChapMap = null; }
    abReflectRepeatUI();
    abSendChapterRepeat();   // re-send whenever the map (re)loads — covers late cue-alignment
  }

  function abReflectRepeatUI() {
    const tgl = document.getElementById('abRepeatToggle');
    const nxt = document.getElementById('abNextChapterBtn');
    if (tgl) {
      const has = abHasChapters() && abNativeRepeatAvailable();
      tgl.classList.toggle('disabled', !has);
      tgl.classList.toggle('on', has && abRepeatOn);
      tgl.setAttribute('aria-checked', (has && abRepeatOn) ? 'true' : 'false');
      // The label can paint with a stale tint (green) on first show until the class
      // actually CHANGES — a manual toggle is what cleared it. Force a REAL repaint:
      // .kai-fr now has an actual (invisible) rule in theme.css, and the class must
      // be HELD across a frame — the old same-frame add/void/remove left the final
      // computed style unchanged, so engines skipped the raster and the hack was a
      // no-op (root cause is fixed at the source: no cue-active highlight is
      // registered on the hidden reader anymore; this is residual-ghost insurance).
      try {
        requestAnimationFrame(() => {
          try { tgl.classList.add('kai-fr'); } catch (_) {}
          requestAnimationFrame(() => { try { tgl.classList.remove('kai-fr'); } catch (_) {} });
        });
      } catch (_) {}
    }
    if (nxt) nxt.style.display = (_abInRepeatPass >= 0) ? 'inline-flex' : 'none';
  }

  function abToggleRepeat() {
    if (!abHasChapters() || !abNativeRepeatAvailable()) return;
    abRepeatOn = !abRepeatOn;
    try { localStorage.setItem('CHAPTER_REPEAT', abRepeatOn ? '1' : '0'); } catch (_) {}
    if (!abRepeatOn) _abInRepeatPass = -1;   // native cancels any in-flight announce + resumes via setChapterRepeat({enabled:false})
    abSendChapterRepeat();
    abReflectRepeatUI();
  }

  // 次の章へ — user-driven skip to the next chapter; native does the place-safe seek.
  function abReturnToNextChapter() {
    const bg = abBg();
    _abInRepeatPass = -1; abReflectRepeatUI();   // hide the button immediately
    try { window.bookmarks?.captureCurrent?.({ force: true }); } catch (_) {}   // user jump → recoverable in History
    try { bg && bg.skipToNextChapter && bg.skipToNextChapter(); } catch (_) {}
  }

  // Native 'chapterRepeat' event drives the 次の章へ button. Cross-platform shapes:
  //  • Android emits {idx>=0} while repeating, {idx:-1} when the pass ends/advances/skips.
  //  • iOS emits {idx>=0, repeating:true|false} on every transition (idx is always
  //    a real chapter; `repeating` says whether a pass is active).
  // So: a pass is ACTIVE when repeating===true, OR (no repeating flag, Android) idx>=0.
  function abOnChapterRepeatEvent(d) {
    const idx = (d && Number.isFinite(Number(d.idx))) ? Number(d.idx) : -1;
    const active = !!(d && (d.repeating === true || (d.repeating === undefined && idx >= 0)));
    _abInRepeatPass = active ? (idx >= 0 ? idx : 0) : -1;
    abReflectRepeatUI();
    if (active && !document.hidden) { try { window.bookmarks?.captureCurrent?.({ force: true }); } catch (_) {} }   // foreground place snapshot
  }

  function abWireRepeatUI() {
    const tgl = document.getElementById('abRepeatToggle');
    const nxt = document.getElementById('abNextChapterBtn');
    if (!tgl || !nxt) return;
    if (!_abRepeatWired) {
      _abRepeatWired = true;
      const stop = (e) => { e.stopPropagation(); };   // keep button taps off the audio swipe / chrome handlers
      ['touchstart', 'touchend'].forEach((ev) => { tgl.addEventListener(ev, stop, { passive: true }); nxt.addEventListener(ev, stop, { passive: true }); });
      tgl.addEventListener('click', (e) => { e.stopPropagation(); abToggleRepeat(); });
      nxt.addEventListener('click', (e) => { e.stopPropagation(); abReturnToNextChapter(); });
    }
    abReflectRepeatUI();
    abWireSummaryBtn();
    abWireOutputBtn();
  }

  // "音声出力" — the system AirPods / speaker sheet (iOS only; native has no
  // equivalent elsewhere, so the pill stays hidden there).
  window.audioOutputPickerAvailable = function () {
    try {
      return window.Capacitor?.getPlatform?.() === 'ios' && !window.KADOKI_VISION && !window.KADOKI_MAC &&
        !!window.Capacitor?.Plugins?.BackgroundAudio?.showRoutePicker;
    } catch (_) { return false; }
  };
  let _abOutputWired = false;
  function abWireOutputBtn() {
    const btn = document.getElementById('abOutputBtn');
    if (!btn || _abOutputWired) return;
    _abOutputWired = true;
    if (!window.audioOutputPickerAvailable()) return;   // stays display:none
    btn.style.display = '';
    const stop = (e) => { e.stopPropagation(); };
    ['touchstart', 'touchend'].forEach((ev) => btn.addEventListener(ev, stop, { passive: true }));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      try { abBg()?.showRoutePicker?.().catch(() => {}); } catch (_) {}
    });
  }

  // "章の要約" — jump to the current chapter's Timeline & Scenes summary
  // without leaving audio mode's place (openCurrentChapter is a self-
  // contained overlay; it doesn't touch playback or the audio position).
  let _abSummaryWired = false;
  function abWireSummaryBtn() {
    const btn = document.getElementById('abSummaryBtn');
    if (!btn || _abSummaryWired) return;
    _abSummaryWired = true;
    const stop = (e) => { e.stopPropagation(); };
    ['touchstart', 'touchend'].forEach((ev) => btn.addEventListener(ev, stop, { passive: true }));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      btn.classList.remove('has-new');   // don't wait for the next poll tick — opening it IS reading it
      try { window.aiTimeline && window.aiTimeline.openCurrentChapter && window.aiTimeline.openCurrentChapter(window._activeTitleId); } catch (_) {}
    });
  }

  // Badge (dot on abSummaryBtn) when the CURRENT chapter's AI summary is
  // available and hasn't been read yet.
  let _abSummaryPollTimer = null;
  async function abCheckSummaryStatus() {
    try {
      if (!document.body.classList.contains('mode-audio') || document.hidden) return;
      const tid = window._activeTitleId;
      const btn = document.getElementById('abSummaryBtn');
      if (!tid || !btn || !window.aiTimeline || typeof window.aiTimeline.currentChapterStatus !== 'function') return;
      const st = await window.aiTimeline.currentChapterStatus(tid);
      const show = !!(st && st.hasSummary && st.unread);
      btn.classList.toggle('has-new', show);
      // No toast (2026-10-25, user: "random toasts"): it re-announced the same
      // unread summary after every launch. The badge is the cue.
    } catch (_) {}
  }
  function abStartSummaryStatusPoll() {
    if (_abSummaryPollTimer) return;
    _abSummaryPollTimer = setInterval(abCheckSummaryStatus, 6000);
    abCheckSummaryStatus();
  }
  function abStopSummaryStatusPoll() {
    if (_abSummaryPollTimer) { clearInterval(_abSummaryPollTimer); _abSummaryPollTimer = null; }
    try { const btn = document.getElementById('abSummaryBtn'); if (btn) btn.classList.remove('has-new'); } catch (_) {}
  }

  async function abInitChapterRepeat() {
    try {
      abRepeatOn = false;
      try { abRepeatOn = (localStorage.getItem('CHAPTER_REPEAT') === '1'); } catch (_) {}
      _abInRepeatPass = -1;
      abWireRepeatUI();
      await abLoadChapMap();   // also abSendChapterRepeat() → hands the boundaries + flag to native
      // The chunk map / cue bounds can land seconds after audio mode opens (Haiku
      // refine, or cue-alignment on a ~60s poll). Re-check a few times (stopping
      // once chapters exist or audio mode closes) so the toggle un-greys on its own.
      if (!abHasChapters()) {
        (async () => {
          for (let i = 0; i < 8; i++) {
            await new Promise((r) => setTimeout(r, 2000));
            if (!window.audiobookActive || abHasChapters()) return;
            await abLoadChapMap().catch(() => {});
          }
        })();
      }
    } catch (_) {}
  }

  // The chapter map can change mid audio-session (章を再検出 / late cue-alignment /
  // the part-splitting re-segment), which fires kai:ai-data. Reload + re-send the
  // boundaries to native so repeat tracks the NEW chapters (otherwise native keeps
  // the stale table until the next audio-mode re-open). Debounced (re-detect emits
  // timeline + characters). Wired once.
  let _abMapReloadTimer = null;
  try {
    window.addEventListener('kai:ai-data', (e) => {
      try {
        const d = e && e.detail;
        if (d && d.titleId && d.titleId !== window._activeTitleId) return;
        if (!window.audiobookActive || !document.body.classList.contains('mode-audio')) return;
        if (typeof abEngineOwnsActiveDeck === 'function' && !abEngineOwnsActiveDeck()) return;
        if (_abMapReloadTimer) clearTimeout(_abMapReloadTimer);
        _abMapReloadTimer = setTimeout(() => { _abMapReloadTimer = null; abLoadChapMap().catch(() => {}); }, 600);
      } catch (_) {}
    });
  } catch (_) {}


  // ── Native-truth reconcile — fix for the BACKWARDS place-jump on resume ──
  // While the WebView is suspended (iOS background) or recreated (Android LMK),
  // native audio keeps advancing but our JS 'position' events stop arriving, so
  // abPositionRef AND the throttled save FREEZE at the value they had when we
  // went to the background. On return, a save / seek / mode-switch could then
  // snap back to that frozen value. These helpers make the live native playhead
  // the source of truth again. FORWARD-ONLY by construction, so they can never
  // themselves cause a regression.
  async function reconcileAudioFromNative() {
    try {
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      if (!bg || typeof bg.getState !== 'function') return;
      const s = await bg.getState();
      // Heal the play-state mirror FIRST, before any early return. A play
      // started from the LOCK SCREEN happens while the WebView is suspended:
      // the 'state'/'remoteCommand' events either replay stale (and the
      // remote-play replay is deliberately dropped) or are lost outright, so
      // window._bgPlaying stays false while audio is audibly playing. Every
      // downstream gate reads that mirror — the stats timer never starts
      // (audioTruthPoll only heals the OPPOSITE desync), the transport button
      // stays on PLAY, and card-mode entry skips its live-playhead adoption
      // (a place-jump). getState() is native truth; adopt it in BOTH
      // directions, and repaint the transport button to match.
      if (s && typeof s.playing === 'boolean' && s.playing !== !!window._bgPlaying) {
        window._bgPlaying = s.playing;
        try { window.debugLog?.('[ab] foreground state heal → playing=' + s.playing); } catch (_) {}
        const _ppBtn = document.getElementById('audiobookPlayPause');
        if (_ppBtn) _ppBtn.textContent = s.playing ? 'PAUSE' : 'PLAY';
      }
      if (!s || !s.ready || !(Number(s.positionMs) > 0)) return;
      // The native playhead IS the source of truth (we already gated on
      // ready && positionMs>0). Adopt it EXACTLY — in both directions — so the
      // value we persist below always matches where audio actually is. This
      // covers a deliberate BACKWARD lock-screen scrub made while the JS was
      // suspended (which our frozen abPositionRef never saw) as well as the
      // forward advance during a background listen. (Adopting forward-only here
      // would leave abPositionRef stale-high and then save that wrong value.)
      abPositionRef.ms = s.positionMs;
      if (Number(s.durationMs) > 0) abPositionRef.durMs = s.durationMs;
      // Native was playing through the background → the user kept listening;
      // refresh the smart-rewind clock so foregrounding doesn't rewind.
      if (s.playing) _lastListenWallMs = Date.now();
      // Refresh the CUE cursors too (abCurrentCueIdx, _lastAudioCueIdx, the
      // displayed subtitle). Adopting only the ms left them frozen at the
      // pre-background value while paused — a cue swipe or lock-screen ⏮⏭
      // right after foregrounding then navigated relative to a position from
      // hours ago. Ownership-gated: mapping another title's position against
      // the active title's cues would store a bogus cross-title cue index.
      if (abEngineOwnsActiveDeck()) { try { abUpdateCueDisplay(s.positionMs); } catch (_) {} }
      // Ownership gate: only persist when the engine's audio belongs to the
      // ACTIVE title (see abEngineOwnsActiveDeck) — else skip, never mis-key.
      const deck = abEngineOwnsActiveDeck() ? currentDeckName() : null;
      if (deck) {
        const ci = (abCueToChunk && abCurrentCueIdx >= 0) ? abCueToChunk[abCurrentCueIdx] : -1;
        _abLastSaveAt = Date.now();
        try { saveAudiobookLastPosition(deck, abPositionRef.ms, ci, _lastListenWallMs); } catch (_) {}
      }
      try {
        if (deck && window._activeTitleId && window.bookmarks?.updateFurthest) {
          if (!window._kaiPassageActive && !(window._positionSaveBlocked && window._positionSaveBlocked()))
            window.bookmarks.updateFurthest(window._activeTitleId, abPositionRef.ms);
        }
      } catch (_) {}
    } catch (_) {}
  }

  // Flush the LIVE playhead immediately (on background), bypassing the 30s
  // throttle, so a cold restore (process actually killed) loses as little as
  // possible. Saving the current live position is never a regression.
  function flushAudioPositionNow() {
    try {
      if (!(abPositionRef.ms > 0)) return;
      // Ownership gate — see abEngineOwnsActiveDeck. A flush during a title
      // switch used to write the OLD audio's playhead under the NEW deck key.
      if (!abEngineOwnsActiveDeck()) return;
      const deck = currentDeckName();
      if (!deck) return;
      const ci = (abCueToChunk && abCurrentCueIdx >= 0) ? abCueToChunk[abCurrentCueIdx] : -1;
      _abLastSaveAt = Date.now();
      saveAudiobookLastPosition(deck, abPositionRef.ms, ci, _lastListenWallMs);
    } catch (_) {}
  }
  // Exposed so Drive sync can flush the live playhead into the durable layer
  // before snapshotting (ownership-gated + forward-only inside).
  window.flushAudioPositionNow = flushAudioPositionNow;
  window.abReconcileFromNative = reconcileAudioFromNative;   // title switch: save the outgoing title's exact native place

  // Synthesized History entry for a recovered native/durable audio spot — makes
  // the pre-kill playhead visible in History even after process death (fix 3b).
  // pct stamped only when cheaply derivable from the loaded notes.
  function _abSynthHistoryEntry(titleId, ms, ts) {
    try {
      if (!titleId || !Number.isFinite(ms) || ms <= 0 || !window.bookmarks?.record) return;
      const bm = { mode: 'audio', ts: (Number.isFinite(ts) && ts > 0) ? ts : Date.now(),
                   titleId, titleName: '', location: { audioMs: Math.round(ms) }, audioMs: Math.round(ms) };
      const n = window.allNotes;
      const lastN = Array.isArray(n) && n.length ? n[n.length - 1] : null;
      if (lastN && lastN.isSrtCard && Number(lastN.audiobookEndMs) > 0) {
        bm.pct = Math.max(0, Math.min(100, Math.round((bm.audioMs / lastN.audiobookEndMs) * 100)));
      }
      window.bookmarks.record(bm);
    } catch (_) {}
  }

  // ── Boot seed: never-regress FURTHEST mark from the SERVICE's durable save ──
  // The service persists {url, ms} from its OWN process ~every 5s, so it holds
  // the true end-of-last-listen even when every JS-side save is stale (frozen
  // while backgrounded) or later overwritten (the cold-boot backward commit).
  // Seed the per-title furthest high-water from it once per JS boot: whatever
  // any later path does to the saves, the real spot stays recoverable via the
  // pinned Bookmarks entry. STRICTLY url-matched (_abSameAudioFile) so it can
  // never cross titles; updateFurthest itself never regresses. Invoked from
  // abAttachListenersOnce AND app.js autoRestoreFromTitles — first REAL attempt
  // (plugin + path resolved) wins the latch.
  let _abFurthestSeeded = false;
  async function abSeedFurthestFromNativeSave(titleArg) {
    if (_abFurthestSeeded) return;
    try {
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      if (!bg || typeof bg.getLastSavedPosition !== 'function') return;
      if (!window.bookmarks?.updateFurthest) return;
      const titleId = (titleArg && titleArg.id) || window._activeTitleId;
      if (!titleId) return;
      let path = abAudioPath;
      if (!path && (titleArg || window.titleStore)) {
        const t = titleArg || await window.titleStore.get(titleId);
        path = t?.attachments?.audiobook?.cachePath || null;
      }
      if (!path) return;
      if (_abFurthestSeeded) return;   // re-check: a concurrent invocation won during the awaits
      _abFurthestSeeded = true;   // real attempt from here — once per boot
      const ls = await bg.getLastSavedPosition();
      if (!(ls && ls.hasSaved && ls.url && Number(ls.positionMs) > 0)) return;
      if (!_abSameAudioFile(ls.url, path)) return;
      // Baseline for the History synth: the spot only needs surfacing when the
      // durable save is meaningfully ahead of everything JS would resume from.
      let base = 0;
      try { const f = window.bookmarks.getFurthest?.(titleId); if (f && Number.isFinite(f.ms)) base = f.ms; } catch (_) {}
      try {
        const deck = abOpenedDeckName || currentDeckName();
        if (deck) { const last = await getAudiobookLastPosition(deck); if (Number(last.ms) > base) base = last.ms; }
      } catch (_) {}
      window.bookmarks.updateFurthest(titleId, ls.positionMs, { flush: true });
      if (Number(ls.positionMs) > base + 60000) {
        _abSynthHistoryEntry(titleId, ls.positionMs, Number(ls.ts) > 0 ? Number(ls.ts) : 0);
      }
      try { window.debugLog?.('[ab] furthest seeded from native save: ' + ls.positionMs + 'ms (base=' + base + ')'); } catch (_) {}
    } catch (_) {}
  }
  window.abSeedFurthestFromNativeSave = abSeedFurthestFromNativeSave;

  // First-audio-touch recovery for the card-mode play paths (playCardFromStart /
  // playSrtCueFromMs). The tap is an EXPLICIT cue choice, so the play target is
  // never overridden — but BEFORE that play lets the service's durable save be
  // overwritten, make the old spot recoverable: a url-matched saved position
  // >60s ahead of the requested cue seeds FURTHEST (flushed) + a History entry.
  // Also latches the session-had-audio flag (the caller is about to issue a
  // transport call). Forward-only bookkeeping — never moves any position.
  window.abBeforeFirstCardPlay = async function (path, requestedMs) {
    const first = !_abSessionHadAudio && !_abUserNavigatedSinceBoot;
    _abSessionHadAudio = true;
    if (!first) return;
    try {
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      if (!bg || typeof bg.getLastSavedPosition !== 'function' || !path) return;
      const ls = await bg.getLastSavedPosition();
      if (!(ls && ls.hasSaved && ls.url && Number(ls.positionMs) > 0)) return;
      if (!_abSameAudioFile(ls.url, path)) return;
      const base = Number.isFinite(requestedMs) ? Math.max(0, requestedMs) : 0;
      if (!(Number(ls.positionMs) > base + 60000)) return;
      const titleId = window._activeTitleId;
      if (titleId && window.bookmarks?.updateFurthest) window.bookmarks.updateFurthest(titleId, ls.positionMs, { flush: true });
      _abSynthHistoryEntry(titleId, ls.positionMs, Number(ls.ts) > 0 ? Number(ls.ts) : 0);
      try { window.debugLog?.('[ab] first card play: preserved prior audio spot ' + ls.positionMs + 'ms (requested ' + base + ')'); } catch (_) {}
    } catch (_) {}
  };

  // ── Smart rewind helper ──
  // One-shot −30s before a paused→playing resume in audio mode when the user
  // hasn't listened for ≥10 min. `st` may be a pre-fetched getState() result.
  // Unknown last-listen time or already-playing audio → strictly a no-op. The
  // rewind is a real seek of the live playhead, so every existing persistence
  // path treats it like a user seek (kill right after = re-hear ≤30s, never a
  // forward place loss; AUDIO_FURTHEST_V1 is forward-only and unaffected).
  async function maybeSmartRewindBeforeResume(bg, st) {
    try {
      if (!bg) return;
      // Watch-adopted position: adopted while paused, but iOS may have released
      // the audio session then (the adoption's paused seek was skipped) — a
      // plain resume would continue at the STALE native playhead and the 30s
      // heartbeat would durably overwrite the adopted spot. Land the adopted
      // position first. One-shot; skipped if the user deliberately seeked after
      // the adoption (their scrub wins).
      try {
        const ad = window._abAdoptResumeMs;
        if (ad) {
          window._abAdoptResumeMs = null;
          const userSeekAfter = Number(window._audioStatsSeekTs) > ad.at;
          if (ad.titleId === window._activeTitleId && !userSeekAfter &&
              Date.now() - ad.at < 30 * 60000) {
            const cur = Number((st && st.positionMs) || 0);
            if (Math.abs(cur - ad.ms) > 2000) {
              _lastListenWallMs = Date.now();   // deliberate landing — no smart rewind on top
              await bg.seek({ ms: Math.max(0, Math.round(ad.ms)) });
              try { window.debugLog?.('[watch-adopt] resume override → ' + ad.ms + 'ms'); } catch (_) {}
              return;
            }
          }
        }
      } catch (_) {}
      if (!(_lastListenWallMs > 0)) {
        // Fresh boot: fall back to the durable per-deck last-listened stamp.
        const deck = abOpenedDeckName || currentDeckName();
        if (!deck) return;
        const ts = parseInt(await getPref(KEYS.AUDIO_LAST_TS_PREFIX + deck));
        if (!(Number.isFinite(ts) && ts > 0)) return;
        _lastListenWallMs = ts;
      }
      if (Date.now() - _lastListenWallMs < SMART_REWIND_IDLE_MS) return;
      const s = st || await bg.getState();
      if (!s || s.playing || !s.ready || !(Number(s.positionMs) > 0)) return;
      const target = Math.max(0, Math.round(s.positionMs) - SMART_REWIND_MS);
      _lastListenWallMs = Date.now();   // latch BEFORE the seek — never double-apply
      await bg.seek({ ms: target });
      console.log('[ab] smart rewind: idle ≥10min → resume at ' + target + 'ms (−30s)');
    } catch (_) {}
  }

  // Audio-mode time label + scrub painter — shared by the per-tick position
  // listener (visible only) and the foreground-return rebuild below. While
  // PAUSED no position events fire, so the rebuild must paint these directly
  // or they'd stay frozen at the screen-off values until the user pressed
  // play (review finding, screen-off slimming 2026-06-10).
  function _abPaintTimeLabelScrub() {
    const label = document.getElementById('audiobookTimeLabel');
    const _lt = `${abFmtMs(abPositionRef.ms)} / ${abFmtMs(abPositionRef.durMs)}`;
    if (label && label.textContent !== _lt) label.textContent = _lt;
    if (!abScrubbing) {
      const scrub = document.getElementById('audiobookScrub');
      if (scrub && abPositionRef.durMs > 0) {
        const _sv = String(Math.round((abPositionRef.ms / abPositionRef.durMs) * 1000));
        if (scrub.value !== _sv) scrub.value = _sv;
      }
    }
  }

  // Foreground/background hooks — attached once. visibilitychange is the
  // cross-platform signal (fires on iOS WKWebView AND Android WebView app
  // background/foreground). Reconcile is idempotent + forward-only, so
  // firing it from several events is harmless.
  let _abFgHooked = false;
  function abAttachForegroundHooksOnce() {
    if (_abFgHooked) return;
    _abFgHooked = true;
    try {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          // Rebuild everything the hidden fast-path skipped. Order matters:
          // set the force-flags FIRST, then reconcile (it adopts the live
          // native position and re-runs the cue display itself), then paint
          // the surfaces no position event will refresh while PAUSED — with
          // playback stopped there IS no "next event ≤150ms away" to self-
          // heal from, so the label/scrub/waveform must be painted here.
          abCurrentCueIdx = -2;
          try { window.__pagedForceCueRepaint?.(); } catch (_) {}
          Promise.resolve(reconcileAudioFromNative()).then(() => {
            try { abUpdateCueDisplay(abPositionRef.ms); } catch (_) {}
            if (document.body.classList.contains('mode-audio')) {
              try { _abPaintTimeLabelScrub(); } catch (_) {}
            }
            // NOTE: deliberately NO card re-sync here. A foreground return in
            // card mode with PAUSED audio must not move the card — the cue
            // cursor may be far BEHIND the card (silent read-ahead, paused
            // swipes), and snapping to it would be a durable backward place
            // jump. The flows where audio really advanced in the background
            // land in audio mode (hide-time auto-switch + the stats.js late
            // auto-switch) and re-sync on the audio→card restore instead;
            // cold boot reads the anchor the hidden walker persists.
          }).catch(() => {});
        } else {
          flushAudioPositionNow();
        }
      });
      window.addEventListener('pageshow', () => reconcileAudioFromNative());
      window.addEventListener('focus', () => reconcileAudioFromNative());
    } catch (_) {}
  }

  function abAttachListenersOnce() {
    abAttachForegroundHooksOnce();
    abSeedFurthestFromNativeSave();   // once-per-boot latch inside; forward-only
    if (abListenersAttached) return;
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (!bg) return;
    abListenersAttached = true;
    bg.addListener('position', (d) => {
      // Staleness guard: events emitted while the WebView was suspended queue
      // in the bridge and replay in a burst on foreground, each carrying an
      // OLD playhead. Adopting them would walk abPositionRef (and the 30s
      // durable save, the cue display, the smart-rewind clock) back through
      // stale history before catching up. Drop them; the live ~150ms poll —
      // plus reconcileAudioFromNative on the visibility flip — carries the
      // truth. Events without ts (older native build) pass through.
      const _evTs = Number(d?.ts);
      if (Number.isFinite(_evTs) && _evTs > 0 && Date.now() - _evTs > 3000) {
        // Still feed the smart-rewind clock from the stale stamp: the user WAS
        // listening at _evTs (the ms advanced), just not "now". Without this a
        // dropped backlog starves the clock and a paused post-call return
        // could spuriously rewind 30s on resume.
        if (Number(d.positionMs) > 0 && d.positionMs !== _abPrevEventMs) {
          _abPrevEventMs = d.positionMs;
          if (_evTs > _lastListenWallMs) _lastListenWallMs = _evTs;
        }
        return;
      }
      // Smart-rewind clock: a position event whose ms ADVANCED means the user
      // is actually listening right now (a paused poll repeats the same ms).
      if (Number(d.positionMs) > 0 && d.positionMs !== _abPrevEventMs) {
        _abPrevEventMs = d.positionMs;
        _lastListenWallMs = Date.now();
      }
      // Live playback observed this session → the cursors are no longer
      // boot-restore artifacts (disables the first-touch seek floor).
      if (d.playing) _abSessionHadAudio = true;
      abPositionRef.ms = d.positionMs || 0;
      abPositionRef.durMs = d.durationMs || 0;
      // Furthest-listened high-water mark (per active title) → feeds the
      // Bookmarks "Furthest listened" recovery entry. Advances only; the
      // bookmarks module throttles its own durable persistence.
      try {
        // Ownership gate: during a title switch, tail position events from the
        // OLD audio arrive after _activeTitleId flipped — they permanently
        // polluted the NEW title's never-regress furthest mark.
        if (abPositionRef.ms > 0 && abEngineOwnsActiveDeck() &&
            window._activeTitleId && window.bookmarks?.updateFurthest) {
          if (!window._kaiPassageActive && !(window._positionSaveBlocked && window._positionSaveBlocked()))
            window.bookmarks.updateFurthest(window._activeTitleId, abPositionRef.ms);
        }
      } catch (_) {}
      // Durability: persist the audio playhead every ~30s while it advances, so
      // a cold restore (Android LMK reaping the app mid-listen) loses at most
      // ~30s of position. Previously it was saved ONLY when leaving audio mode,
      // so being killed while listening resumed back at the entry/read spot.
      // The throttle starts at 0 so the FIRST position event after >30s saves
      // immediately (no 30s blind window at the start of playback).
      const _now = Date.now();
      if (abPositionRef.ms > 0 && _now - _abLastSaveAt > 30000) {
        _abLastSaveAt = _now;
        // Ownership gate — see abEngineOwnsActiveDeck.
        const _deck = abEngineOwnsActiveDeck() ? currentDeckName() : null;
        if (_deck) {
          const _ci = (abCueToChunk && abCurrentCueIdx >= 0) ? abCueToChunk[abCurrentCueIdx] : -1;
          try { saveAudiobookLastPosition(_deck, abPositionRef.ms, _ci, _lastListenWallMs); } catch (_) {}
        }
      }
      // The audiobook time label + scrub live on the (hidden) legacy audiobook
      // view — only worth writing when audio mode is actually showing. Equality-
      // guarded so an unchanged value isn't re-written every ~150ms tick. This
      // listener is attached once and never removed, so without the mode gate it
      // mutated hidden DOM ~6.7x/sec for the whole listen in card/read mode too.
      // SCREEN-OFF FAST PATH (battery): while the page is hidden (screen off /
      // app backgrounded) nobody can see the in-app DOM, so every per-tick
      // DOM write below is skipped. What MUST keep running while hidden:
      // position refs, the furthest mark, the 30s durable save (all above),
      // and abUpdateCueDisplay (it drives the lock-screen artwork/metadata —
      // the one surface the user CAN see — plus listening-stats crediting;
      // it gates its own DOM work on the same signal). The visibilitychange
      // handler forces a full re-render on return to foreground.
      const _inAudioMode = !document.hidden && document.body.classList.contains('mode-audio');
      if (_inAudioMode) _abPaintTimeLabelScrub();
      abUpdateCueDisplay(abPositionRef.ms);
      // (chapter-repeat detection now lives NATIVE in the BackgroundAudio engine so
      // it works backgrounded/screen-off; JS only reacts to its 'chapterRepeat' event.)
      // Drive the top-left progress strip from the audiobook position events too.
      // Throttled to ~3Hz: in READ mode this scans every chunk via
      // getBoundingClientRect (forced reflow) and at the raw ~6.7Hz cadence it
      // was a full-EPUB reflow 6-7x/sec the whole whispersync session. app.js's
      // own position-strip caller is already throttled to 300ms; match it.
      const _nowStrip = Date.now();
      // document.hidden: the strip isn't visible, and in READ mode this is a
      // full-book getBoundingClientRect scan — skip it entirely screen-off.
      if (!document.hidden && _nowStrip - _abStripUpdateAt >= 300) {
        _abStripUpdateAt = _nowStrip;
        try { window.pagedUpdateProgressForCue?.(window._lastAudioCueIdx ?? -1); } catch (_) {}
      }
    });
    bg.addListener('state', (d) => {
      const btn = document.getElementById('audiobookPlayPause');
      if (btn) btn.textContent = d.playing ? 'PAUSE' : 'PLAY';
      // History capture for a background listen ended by another app taking
      // audio focus / a lock-screen pause (fix 3a): a FRESH playing→false
      // transition while hidden and in an audio session records the end spot.
      // abPositionRef is current (position events flowed until the pause);
      // stale replayed bursts (iOS foreground) are dropped by the ts gate and
      // bookmarks' sameSpot dedup absorbs repeats.
      const _sts = Number(d?.ts);
      const _fresh = !(Number.isFinite(_sts) && _sts > 0 && Date.now() - _sts > 5000);
      const _wasPlaying = _abPrevStatePlaying;
      _abPrevStatePlaying = !!d.playing;
      if (_wasPlaying && !d.playing && _fresh && document.hidden &&
          (document.body.classList.contains('mode-audio') || window._autoAudioPrevMode)) {
        try { window.bookmarks?.captureCurrent?.({ mode: 'audio', force: true }); } catch (_) {}
      }
    });
    // Native chapter-repeat: idx>=0 while a chapter is in its repeat pass (reveal
    // 次の章へ), -1 when the pass ends/advances/skips (hide it).
    bg.addListener('chapterRepeat', (d) => { try { abOnChapterRepeatEvent(d); } catch (_) {} });
    bg.addListener('ended', () => {
      const btn = document.getElementById('audiobookPlayPause');
      if (btn) btn.textContent = 'PLAY';
    });
    bg.addListener('error', async (d) => {
      const msg = d?.message || 'unknown';
      // Capture BEFORE the 'state' playing=false event (queued right behind
      // this one) lands — it tells us whether to restart playback after the
      // self-heal or just refresh the file for the next manual play.
      const wasPlaying = !!window._bgPlaying;
      // A STALE error replayed from the suspended-bridge backlog (the playback
      // it killed died minutes ago, while backgrounded): refresh the cache
      // file quietly so the next play works, but never auto-restart audio —
      // abPositionRef is frozen at the suspend-time value in exactly this
      // case — and don't alert about ancient history on foreground.
      const _ets = Number(d?.ts);
      const stale = Number.isFinite(_ets) && _ets > 0 && (Date.now() - _ets > 30000);
      try { window.debugLog?.('[ab] native playback error' + (stale ? ' (stale)' : '') + ': ' + msg); } catch (_) {}
      let recovered = false;
      try { recovered = await abRecoverFromPlaybackError(wasPlaying && !stale); } catch (_) {}
      if (!recovered && !stale) alert('Audiobook playback error: ' + msg);
    });
  }

  // ── Playback-error self-heal (cache eviction) ──
  // Android may evict the materialized cache copy (deck_*.m4b) under storage
  // pressure while the app is backgrounded; ExoPlayer keeps playing from its
  // already-open fd until the first NEW file open (a seek / rebuild) throws
  // FileNotFound. Every replay path re-sends the same dead cachePath, so the
  // only in-session fix used to be an app restart (title re-open is what
  // re-materializes). Instead: re-materialize from the attachment's stored
  // URI — materializeToCache derives the path from the URI hash, so the SAME
  // path is recreated and every in-memory copy (card.audiobookPath,
  // abAudioPath, prefs) becomes valid again — then resume at the last known
  // playhead. One-shot latched so a genuinely unplayable file alerts instead
  // of looping. Returns true when playback was restarted (alert suppressed).
  // Same-file check for the durable-save floor below: prefix-insensitive
  // (cache dirs move), extension-insensitive (a cache re-materialized across
  // an app update can change extension), restricted to the title-unique
  // deck_<urihash> / synced_<localId>_<kind> stems so it can never cross
  // titles — same semantics as the _norm/_tail/_sameAudio trio
  // openAudiobookMode uses.
  function _abSameAudioFile(a, b) {
    const norm = (u) => {
      const s = String(u || '').replace(/^file:\/+/, '').replace(/^\/+/, '');
      try { return decodeURIComponent(s); } catch (_) { return s; }
    };
    const tail = (u) => {
      const s = norm(u);
      const t = s.slice(s.lastIndexOf('/') + 1);
      return (t.startsWith('deck_') || t.startsWith('synced_')) ? t.replace(/\.[^.\/]+$/, '') : '';
    };
    if (!a || !b) return false;
    if (norm(a) === norm(b)) return true;
    const ta = tail(a), tb = tail(b);
    return !!ta && ta === tb;
  }

  // Best known playhead for a COLD read-mode PLAY (native player not ready and
  // no cue context resolved). The old fallback of 0 restarted the book from
  // the beginning — a place-scare on every fresh open into READ mode. Resolves
  // max(candidate, JS saved position for the current deck, the service's
  // durable {url,ms} save) — the durable save url-matched via _abSameAudioFile
  // so it can never adopt a different title's position. Forward-only over the
  // candidate; returns the candidate itself when nothing better is known.
  window.abBestColdStartMs = async function (path, candidateMs) {
    let ms = Number.isFinite(candidateMs) ? Math.max(0, Math.round(candidateMs)) : 0;
    try {
      const deck = currentDeckName();
      if (deck) {
        const last = await getAudiobookLastPosition(deck);
        if (Number(last.ms) > ms) ms = Math.round(last.ms);
      }
    } catch (_) {}
    try {
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      const ls = await bg?.getLastSavedPosition?.();
      if (ls?.hasSaved && Number(ls.positionMs) > ms && _abSameAudioFile(ls.url, path)) {
        ms = Math.round(ls.positionMs);
      }
    } catch (_) {}
    return ms;
  };

  // Durable saved position for a title (watch sync push): { ms, ts } from the
  // per-deck prefs — the value the pause-flush wrote, with its REAL last-listen
  // timestamp (fresher-listen-wins on the watch depends on honest ts).
  window.abGetSavedPositionForTitle = async function (titleId) {
    try {
      const t = await window.titleStore?.get?.(titleId);
      const deck = t?.name;
      if (!deck) return null;
      const last = await getAudiobookLastPosition(deck);
      if (!(Number(last.ms) > 0)) return null;
      return { ms: Math.round(last.ms), ts: Number(last.ts) > 0 ? Math.round(last.ts) : 0 };
    } catch (_) { return null; }
  };

  // Adopt a position reported by ANOTHER DEVICE (Apple Watch) for a title.
  // Fresher-listen-wins: only when the external listen ts is NEWER than this
  // phone's last-listen stamp (respects a deliberate scrub-back on either
  // device — the user's latest listening spot is the truth), and never while
  // THIS phone is actively playing that title (live wins). The FURTHEST pin
  // is separate and forward-only, so even adopting a deliberate backward
  // watch position can never destroy the high-water (never-lose-place).
  window.abAdoptExternalPosition = async function (titleId, ms, ts) {
    try {
      // KADOKI_DEBUG: each rejection logs its reason — the "watch position not
      // picked up" class is otherwise invisible (guards fail silently).
      const dbg = (m) => { try { window.debugLog?.('[watch-adopt] ' + m); } catch (_) {} };
      if (!titleId || !Number.isFinite(ms) || ms <= 0 || !Number.isFinite(ts) || ts <= 0) { dbg('reject: bad args ms=' + ms + ' ts=' + ts); return; }
      const t = await window.titleStore?.get?.(titleId);
      const deck = t?.name;
      if (!deck) { dbg('reject: no title/deck for ' + titleId); return; }
      if (window._activeTitleId === titleId && window._bgPlaying) { dbg('reject: phone playing live'); return; }   // live local playback wins
      const curTs = parseInt(await getPref(KEYS.AUDIO_LAST_TS_PREFIX + deck));
      if (Number.isFinite(curTs) && curTs >= ts) { dbg('reject: local listen fresher by ' + Math.round((curTs - ts) / 1000) + 's'); return; }   // local listen is fresher
      await saveAudiobookLastPosition(deck, Math.round(ms), -1, Math.round(ts));
      // One-shot resume override for the active title: if the paused seek below
      // can't run (iOS releases the session on pause → st not ready), the next
      // resume must still land HERE, not at the stale native playhead.
      if (window._activeTitleId === titleId) {
        window._abAdoptResumeMs = { ms: Math.round(ms), at: Date.now(), titleId };
      }
      // LIVE view update: this title is on screen and PAUSED → show the
      // adopted spot immediately (cue text, time label, scrub) and seek the
      // paused native player so a later resume continues THERE instead of at
      // the pre-sync paused position. Playing is already excluded above.
      try {
        if (window._activeTitleId === titleId && abEngineOwnsActiveDeck() &&
            Math.abs((abPositionRef.ms || 0) - ms) > 2000) {
          const bg = window.Capacitor?.Plugins?.BackgroundAudio;
          let st = null;
          try { st = await bg?.getState?.(); } catch (_) {}
          if (st && st.ready && !st.playing) {
            try { await bg.seek({ ms: Math.round(ms) }); } catch (_) {}
          }
          abPositionRef.ms = Math.round(ms);
          try { abUpdateCueDisplay(ms); } catch (_) {}
          try { _abPaintTimeLabelScrub(); } catch (_) {}
        }
      } catch (_) {}
      try { window.debugLog?.('[watch] adopted external position ' + Math.round(ms) + 'ms for "' + deck + '"'); } catch (_) {}
    } catch (_) {}
  };

  let _abLastRecoverAt = 0;
  async function abRecoverFromPlaybackError(restart) {
    try {
      const now = Date.now();
      if (now - _abLastRecoverAt < 15000) return false;
      _abLastRecoverAt = now;
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      if (!bg || !window.titleStore || !window._activeTitleId) return false;
      const errTitleId = window._activeTitleId;
      const t = await window.titleStore.get(errTitleId);
      if (!t?.attachments?.audiobook?.uri) return false;   // no source URI → can't heal
      const fresh = (typeof window.rehydrateTitleCachePaths === 'function')
        ? (await window.rehydrateTitleCachePaths(t) || t) : t;
      const path = fresh?.attachments?.audiobook?.cachePath;
      if (!path) return false;
      if (!restart) return false;      // file refreshed; nothing to restart
      // Post-await revalidation: the re-materialize can take seconds (full
      // native copy of a large m4b). If the user switched titles meanwhile,
      // restarting the OLD audio would stomp the new title's playback.
      if (window._activeTitleId !== errTitleId) return false;
      // Ownership gate — same rule as every other cross-title position write
      // in this file: abPositionRef must belong to the ACTIVE title's audio,
      // or we'd pair this title's file with another book's position.
      if (!abEngineOwnsActiveDeck()) return false;
      const url = path.startsWith('file://') ? path : 'file://' + path;
      let startMs = Math.max(0, Math.round(abPositionRef.ms || 0));
      // Forward-only, url-matched floor against the service's durable save:
      // if the error landed while the WebView was suspended, abPositionRef
      // froze at the suspend-time value while the native 5s heartbeat kept
      // tracking the real playhead. Resuming at the frozen value would be a
      // backward place-jump that the heartbeat then durably commits —
      // destroying the only correct copy. (Same pattern as the cold-boot
      // floor in openAudiobookMode.)
      try {
        const ls = await bg.getLastSavedPosition?.();
        if (ls?.hasSaved && Number(ls.positionMs) > startMs && _abSameAudioFile(ls.url, url)) {
          startMs = Math.round(ls.positionMs);
        }
      } catch (_) {}
      await bg.play({ url, startMs, rate: window.audioPlaybackRate || 1 });
      try { window.debugLog?.('[ab] re-materialized audio after error; resumed at ' + startMs + 'ms'); } catch (_) {}
      return true;
    } catch (_) { return false; }
  }

  function abAttachScrubControl() {
    const scrub = document.getElementById('audiobookScrub');
    if (!scrub || scrub.dataset.wired === '1') return;
    scrub.dataset.wired = '1';
    scrub.addEventListener('touchstart', () => { abScrubbing = true; });
    scrub.addEventListener('mousedown', () => { abScrubbing = true; });
    scrub.addEventListener('change', async () => {
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      const v = parseInt(scrub.value);
      if (bg && abPositionRef.durMs > 0 && Number.isFinite(v)) {
        const targetMs = Math.round((v / 1000) * abPositionRef.durMs);
        window._audioStatsSeekTs = Date.now();   // scrubbed-over span wasn't heard — stats anchor, don't credit
        await bg.seek({ ms: targetMs });
      }
      abScrubbing = false;
    });
  }

  // Recompute the cue display/cursors from an absolute audio ms — used by the
  // background→audio auto-switch's return path to refresh cue cursors that
  // froze while the WebView was suspended (iOS) before switching back into
  // read/card.
  window.abResyncCueFromMs = (ms) => { try { abUpdateCueDisplay(ms); } catch (_) {} };

  // ── First-touch floors for the seekToCurrentPosition branch ──
  // (media-switch place-loss fix). On the FIRST audio touch since boot, the
  // card/read cursor feeding seekToCurrentPosition is a boot-restore artifact
  // — committing it would seek the real playhead backward by however far the
  // restore staled (hours, after a background listen + process death). Run the
  // SAME forward-only floor trio as the saved-position path — live getState,
  // cold getLastSavedPosition, furthest-listened — but with a 60s significance
  // gate (adopt only when the floor is > startMs + 60000), so a normal
  // in-session follow (cursor ≈ playhead) and a deliberate re-listen within a
  // minute are untouched. This is a SEPARATE replica of the trio: the
  // startMs==null block inside openAudiobookMode is preserved bit-identically
  // (its _floorRaised/_floored/_nativePlaying flags feed smart rewind +
  // resume-in-place and must not change). Fetches the per-deck AUDIO_LAST_TS
  // itself for the furthest ts guard. Forward-only, url-matched, never 0.
  async function abApplyNativeFloorsForSeek(startMs, deck) {
    let out = Math.max(0, Math.round(startMs));
    const gate = out + 60000;
    try {
      const _bg = window.Capacitor?.Plugins?.BackgroundAudio;
      // Same normalizer trio as the saved-position path (see the comments there).
      const _norm = (u) => {
        const s = String(u || '').replace(/^file:\/+/, '').replace(/^\/+/, '');
        try { return decodeURIComponent(s); } catch (_) { return s; }
      };
      const _tail = (u) => {
        const s = _norm(u);
        const t = s.slice(s.lastIndexOf('/') + 1);
        return (t.startsWith('deck_') || t.startsWith('synced_')) ? t.replace(/\.[^.\/]+$/, '') : '';
      };
      const _sameAudio = (a, b) => {
        if (!a || !b) return false;
        if (a === b) return true;
        const ta = _tail(a), tb = _tail(b);
        return !!ta && ta === tb;
      };
      const _mine = _norm(abAudioPath);
      if (!_bg || !_mine) return out;
      let _floored = false;
      let _floorTs = 0;
      // (1) Warm floor: live native playhead of the SAME audio.
      if (typeof _bg.getState === 'function') {
        for (let _try = 0; _try < 4; _try++) {
          let _s = null;
          try { _s = await _bg.getState(); } catch (_) {}
          if (!_s) break;
          const _matches = _s.url && _sameAudio(_norm(_s.url), _mine);
          if (_s.ready) {
            if (_matches && Number(_s.positionMs) > gate) { out = Math.round(_s.positionMs); _floored = true; }
            break;
          }
          if (!_matches) break;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      // (2) Cold floor: the service's durable {url, ms} save.
      if (!_floored && typeof _bg.getLastSavedPosition === 'function') {
        try {
          const _ls = await _bg.getLastSavedPosition();
          if (_ls && _ls.hasSaved && _ls.url && _sameAudio(_norm(_ls.url), _mine) && Number(_ls.positionMs) > gate) {
            out = Math.round(_ls.positionMs);
            _floored = true;
            if (Number(_ls.ts) > 0) _floorTs = Number(_ls.ts);
          }
        } catch (_) {}
      }
      // (3) Last resort: per-title furthest-listened high-water, only when more
      // recently stamped than the deck's last-listened ts (fetched here — the
      // seek branch never loaded it, unlike the saved-position path).
      if (!_floored) {
        try {
          const _tid = window._activeTitleId;
          const _f = (_tid && window.bookmarks && window.bookmarks.getFurthest) ? window.bookmarks.getFurthest(_tid) : null;
          let _lastTs = 0;
          if (deck) {
            const _tsRaw = parseInt(await getPref(KEYS.AUDIO_LAST_TS_PREFIX + deck));
            if (Number.isFinite(_tsRaw) && _tsRaw > 0) _lastTs = _tsRaw;
          }
          if (_f && Number.isFinite(_f.ms) && _f.ms > gate && (_f.ts || 0) > _lastTs) { out = Math.round(_f.ms); _floored = true; }
        } catch (_) {}
      }
      if (_floored) {
        // Recovered spot: pin it in FURTHEST (flushed) + surface it in History
        // (fix 3b) so the pre-kill playhead stays visible either way.
        try {
          const _tid = window._activeTitleId;
          if (_tid && window.bookmarks?.updateFurthest) window.bookmarks.updateFurthest(_tid, out, { flush: true });
          _abSynthHistoryEntry(_tid, out, _floorTs);
        } catch (_) {}
        try { window.debugLog?.('[ab] first-touch seek floor: ' + startMs + ' → ' + out + 'ms'); } catch (_) {}
      }
    } catch (_) {}
    return out;
  }

  window.openAudiobookMode = async function (opts) {
    opts = opts || {};
    // Show the audiobook view IMMEDIATELY (before any awaits) so the user
    // doesn't see card mode flashing through during async context loading.
    const view = document.getElementById('audiobookModeView');
    if (view) {
      view.style.display = 'flex';
      // Defense-in-depth for the green-label bleed: no cue highlight may be
      // registered across the audio view's first paint (::highlight paint
      // beats element !important rules). Registry-only — no position writes.
      try { clearCueHighlight(); CSS.highlights?.delete?.('cue-pending'); } catch (_) {}
      // Only show the "Loading audiobook…" placeholder when we actually have
      // to load. If the reader already pre-warmed the cue context for this
      // deck, skip the message — it'd flash visibly for ~0 ms.
      const deck = currentDeckName();
      const isPreWarmed = abContextLoadedForDeck === deck && abCues?.length;
      if (!isPreWarmed) {
        const cueEl = document.getElementById('audiobookCueText');
        if (cueEl) {
          // Three-dot pulsing spinner. Replaces the bare "Loading audiobook…"
          // text the user found dated. Self-contained CSS keyframes so we
          // don't pollute theme.css.
          cueEl.innerHTML = `
            <div style="display:flex;align-items:center;justify-content:center;gap:8px;padding:24px 0;">
              <span class="ab-loading-dot"></span>
              <span class="ab-loading-dot"></span>
              <span class="ab-loading-dot"></span>
            </div>
            <style>
              .ab-loading-dot {
                width: 10px; height: 10px; border-radius: 50%;
                background: var(--accent-audio, #b794f6);
                opacity: 0.35;
                animation: ab-loading-pulse 1.1s ease-in-out infinite;
              }
              .ab-loading-dot:nth-child(2) { animation-delay: 0.15s; }
              .ab-loading-dot:nth-child(3) { animation-delay: 0.3s; }
              @keyframes ab-loading-pulse {
                0%, 80%, 100% { opacity: 0.25; transform: scale(0.85); }
                40%           { opacity: 1;    transform: scale(1.1);  }
              }
            </style>
          `;
        }
      }
    }
    const _openTid = window._activeTitleId;
    const _superseded = () => window._activeTitleId !== _openTid;   // another title was opened meanwhile
    const ok = await abLoadContextForCurrentDeck();
    window.bootMark?.('context');
    if (!ok || _superseded()) return;
    if (!view) return;
    setPref(KEYS.AUDIOBOOK_OPEN, 'true');
    const titleEl = document.getElementById('audiobookTitle');
    if (titleEl) titleEl.textContent = abAudioName || 'Audiobook';
    abAttachListenersOnce();
    abAttachScrubControl();
    installAudiobookCueTapHandler();
    installAudiobookSwipeHandler();
    detectVisionDevice();
    setupAbTransportBar();
    abInitChapterRepeat();   // chapter-repeat toggle: load chapter map + restore toggle state + wire buttons
    abStartSummaryStatusPoll();   // new-chapter-summary badge + toast
    window.audiobookActive = true;
    // Capture the deck that owns this audio session — closeAudiobookMode must
    // save under THIS key even if #deckName has already flipped to a new title.
    const _openDeck = abContextLoadedForDeck || currentDeckName();
    // New title: the mirror still holds the OLD title's playhead. A switch that
    // cuts this open short would save it under the new name.
    if (_openDeck !== abOpenedDeckName) { abPositionRef.ms = 0; abPositionRef.durMs = 0; }
    abOpenedDeckName = _openDeck;
    // Continuity baseline for TIME crediting (playhead vs wall-clock), reset per
    // session so time isn't credited across the gap. The CHAR high-water
    // (_lastAudioCueIdxForStats) is deliberately NOT reset here — resetting it made
    // re-entering audio mode re-credit the whole already-heard span (~2x char
    // over-count). It stays monotonic per title; reset only on title switch
    // (resetCrossTitlePositionState).
    window._audioStatsLastWallMs = 0;
    window._audioStatsLastPosMs = -1;
    if (typeof window.stopCardAudio === 'function') window.stopCardAudio();
    const cueEl = document.getElementById('audiobookCueText');
    if (cueEl) cueEl.textContent = '…';
    // Decide startMs. Default: resume from last saved position for this deck.
    // If opts.seekToCurrentPosition (shell tab switch): derive from
    //   (a) SRT-card mode → current card's audiobookStartMs (most direct)
    //   (b) Read-mode chunk → chunkToCue[lastMatchedIdx] → cue.startMs
    const deck = currentDeckName();
    let startMs = null;   // null = no current position resolved yet (NOT 0 — 0 is a valid book-start)
    // One-shot explicit target (Bookmarks "Furthest listened" recovery). Highest
    // priority — overrides seek/resume logic so we land exactly here. Honored only
    // if freshly stamped (<15s), so a refused switch can't seek to a stale spot
    // on some later, unrelated audio entry. Always read+clear.
    const _pendFresh = Number.isFinite(window._pendingAudioStartMs) &&
                       Number.isFinite(window._pendingAudioStartAt) &&
                       (Date.now() - window._pendingAudioStartAt) < 15000;
    const pendingStartMs = _pendFresh ? window._pendingAudioStartMs : null;
    window._pendingAudioStartMs = null;
    window._pendingAudioStartAt = null;
    const card = Array.isArray(window.allNotes) ? window.allNotes[window.currentCardIndex] : null;
    if (pendingStartMs != null) {
      startMs = pendingStartMs;
    } else if (opts.seekToCurrentPosition) {
      if (card?.isSrtCard && Number.isFinite(card.audiobookStartMs)) {
        startMs = card.audiobookStartMs;
      } else {
        // Deck/EPUB: seek to the PAGED read cursor (the line the user actually
        // read), NOT the legacy lastMatchedIdx — which the active paged reader
        // never advances, so it was stale and audio resumed at the OLD spot
        // (the read→audio desync bug). null → fall through to the saved position
        // below; NEVER coerce to 0.
        const readMs = (typeof window._pagedReadCueStartMs === 'function') ? window._pagedReadCueStartMs() : null;
        if (Number.isFinite(readMs)) startMs = readMs;
      }
      // FIRST audio touch since boot with NO deliberate user navigation → the
      // cursor above is a boot-restore artifact, not a live in-session choice.
      // Apply the forward-only floor trio (>60s significance gate) so a stale
      // restore can't commit a large backward seek. An in-session card→audio
      // follow, a user-navigated re-listen, and the Bookmarks one-shot
      // (pendingStartMs) branch are all untouched.
      if (startMs != null && !_abSessionHadAudio && !_abUserNavigatedSinceBoot) {
        try { startMs = await abApplyNativeFloorsForSeek(startMs, deck); } catch (_) {}
      }
    }
    let _floorRaised = false;   // true ⇒ native getState() floored us (keeps smart-rewind's existing meaning)
    let _floored = false;       // true ⇒ ANY native floor (warm getState OR cold getLastSaved) raised startMs
    let _nativePlaying = false; // true ⇒ getState() saw this audio actively playing
    let _launchRewindMs = 0;    // rewind native applies if a launch restore starts playing
    let _fromSavedPos = false;  // true ⇒ startMs came from the saved-position fallback
    if (startMs == null) {
      _fromSavedPos = true;
      const last = await getAudiobookLastPosition(deck);
      startMs = last.ms || 0;
      // Never resume BEHIND where this SAME audio is already playing natively.
      // On a warm resume (iOS suspended the WebView / Android recreated it while
      // the audio service survived) the saved value is stale but native kept
      // advancing — the live playhead is the truth. url-matched (so we never adopt
      // a DIFFERENT title's position) and FORWARD-ONLY (only raises startMs).
      // This is the core backwards-jump fix; it touches ONLY the stale-saved
      // fallback path — never the Bookmarks one-shot or a deliberate
      // seekToCurrentPosition (which may legitimately go backward to re-listen).
      // Robust to: (a) the native bridge reporting not-ready for a tick right
      // after foreground (brief retry — without it the floor was skipped and we
      // seeked backward to the stale save); (b) url scheme/encoding differences
      // between the saved path and what native reports (normalized compare).
      try {
        const _bg = window.Capacitor?.Plugins?.BackgroundAudio;
        // Strip the scheme AND any leading slashes on BOTH sides, then decode.
        // Native reports file:///data/… while abAudioPath is the bare
        // /data/… — the old normalizer removed the slashes only on the
        // file:// side ("data/…" vs "/data/…"), so the compare NEVER matched
        // and both forward-only floors below were silently dead: every
        // restart/resume fell back to the stale JS save (the backward jump).
        const _norm = (u) => {
          const s = String(u || '').replace(/^file:\/+/, '').replace(/^\/+/, '');
          try { return decodeURIComponent(s); } catch (_) { return s; }
        };
        // Suffix fallback: the saved/native path can differ from the current
        // one by its PREFIX only — iOS rotates the app-container UUID on every
        // app update, and a re-materialized cache can live in a new directory.
        // The cache FILENAME (deck_<contenthash>.<ext>) is content-stable, so
        // a basename match identifies the same audio. Restricted to the
        // deck_ naming so two titles with a generic shared filename
        // (audiobook.m4b) can never cross-match positions.
        const _tail = (u) => {
          const s = _norm(u);
          const t = s.slice(s.lastIndexOf('/') + 1);
          // Match on the deck_<contenthash> / synced_<localId>_<kind>_<name> STEM,
          // ignoring the extension: a build that re-materialized the cache with a
          // different extension (deck_<hash>.apkg → .m4b) OR an iOS reinstall that
          // rotated the container UUID (synced_ files keep their name) must still
          // recognize the same audio. synced_<localId>_<kind> is title-unique, so no
          // cross-title position bleed.
          return (t.startsWith('deck_') || t.startsWith('synced_')) ? t.replace(/\.[^.\/]+$/, '') : '';
        };
        const _sameAudio = (a, b) => {
          if (!a || !b) return false;
          if (a === b) return true;
          const ta = _tail(a), tb = _tail(b);
          return !!ta && ta === tb;
        };
        const _mine = _norm(abAudioPath);
        if (_bg && typeof _bg.getState === 'function' && _mine) {
          for (let _try = 0; _try < 4; _try++) {
            let _s = null;
            try { _s = await _bg.getState(); } catch (_) {}
            if (!_s) break;                                   // no bridge state → nothing to floor
            if (_s.playing) _nativePlaying = true;
            const _matches = _s.url && _sameAudio(_norm(_s.url), _mine);
            if (_s.ready) {
              if (_matches && Number(_s.positionMs) > startMs) { startMs = _s.positionMs; _floorRaised = true; _floored = true; }
              break;                                          // ready → decision made (raise or not)
            }
            // Only WAIT when native is mid-spin-up of OUR audio (the case where a
            // retry pays off). A dead service (cold boot, killed) or a different
            // audio reports not-ready/other-url → break immediately, no wasted delay.
            if (!_matches) break;
            await new Promise((r) => setTimeout(r, 50));
          }
        }
        // COLD-BOOT floor: when the native service is DEAD (LMK reaped it / app
        // was killed mid-listen), getState above reports not-ready, so the live
        // playhead is gone — but the SERVICE durably saved {url, ms} ~every 5s
        // from its own process (getLastSavedPosition). Adopt it as the same
        // forward-only, url-matched floor so a cold restart resumes within ~5s of
        // the true spot instead of the up-to-30s-stale JS save. Still NEVER moves
        // backward and never crosses titles.
        if (!_floored && _bg && typeof _bg.getLastSavedPosition === 'function' && _mine) {
          try {
            const _ls = await _bg.getLastSavedPosition();
            const _lsMatch = !!(_ls && _ls.hasSaved && _ls.url && _sameAudio(_norm(_ls.url), _mine));
            try { window.debugLog?.('[ab] coldFloor saved=' + (_ls && _ls.hasSaved) + ' url=' + (_ls && _ls.url || '') + ' ms=' + (_ls && _ls.positionMs) + ' mine=' + _mine + ' match=' + _lsMatch); } catch (_) {}
            if (_lsMatch && Number(_ls.positionMs) > startMs) { startMs = _ls.positionMs; _floored = true; }   // NOT _floorRaised — keep smart-rewind's existing behavior for cold-saved positions
          } catch (_) {}
        }
        // LAST-RESORT floor: when NO native floor was available (service dead AND
        // its durable save missing or url-mismatched — e.g. across an app update
        // that re-pathed the cache, the very case the user hit), fall back to the
        // per-title "furthest listened" high-water. Two guards keep it from
        // overriding a deliberate scrub-BACK: (1) furthest must be MEANINGFULLY
        // ahead (>60s) — a throttle-window scrub-back leaves the resume only
        // seconds behind the furthest, so it won't trip; (2) furthest must be more
        // recently updated than the resume's last-listen ts — a scrub freshly
        // re-stamps the resume. Both together fire only when the resume genuinely
        // staled minutes behind a fresher furthest. Forward-only.
        if (!_floored) {
          try {
            const _tid = window._activeTitleId;
            const _f = (_tid && window.bookmarks && window.bookmarks.getFurthest) ? window.bookmarks.getFurthest(_tid) : null;
            const _fOk = !!(_f && Number.isFinite(_f.ms) && _f.ms > startMs + 60000 && (_f.ts || 0) > (last.ts || 0));
            try { window.debugLog?.('[ab] furthestFloor furthest=' + (_f && _f.ms) + '@' + (_f && _f.ts) + ' resume=' + startMs + '@' + (last.ts || 0) + ' apply=' + _fOk); } catch (_) {}
            if (_fOk) startMs = _f.ms;
          } catch (_) {}
        }
        try { window.debugLog?.('[ab] audio restore startMs=' + startMs + ' (savedJS=' + (last.ms || 0) + ' floorRaised=' + _floorRaised + ' nativePlaying=' + _nativePlaying + ')'); } catch (_) {}
      } catch (_) {}
    }
    // Smart rewind — saved-position entries only (cold boot / plain tab-in).
    // Never on an explicit target (Bookmarks one-shot, seekToCurrentPosition),
    // never on actively-playing audio, and not when the floor was raised on a
    // paused-warm native (_floorRaised) or on resumeOnly — those resume in
    // place below, where maybeSmartRewindBeforeResume applies the same rewind
    // to the LIVE position instead. Ordering matters: the floors above are
    // forward-only and would silently cancel a rewind applied before them.
    try {
      if (_fromSavedPos && !_floorRaised && !_nativePlaying && !opts.resumeOnly &&
          Number(startMs) > 0) {
        let _ts = _lastListenWallMs;
        if (!(_ts > 0)) {
          const _tsRaw = parseInt(await getPref(KEYS.AUDIO_LAST_TS_PREFIX + deck));
          if (Number.isFinite(_tsRaw) && _tsRaw > 0) _ts = _tsRaw;
        }
        // Unknown last-listen time → no rewind (safe default: don't move).
        if (_ts > 0 && Date.now() - _ts >= SMART_REWIND_IDLE_MS) {
          if (opts.launchRestore && window.Capacitor?.getPlatform?.() === 'ios') {
            // Native may load this PAUSED; rewinding then moved the place back
            // 30 s on every launch without a second heard. Native applies it
            // only if it really starts; otherwise the next play does.
            _launchRewindMs = Math.min(startMs, SMART_REWIND_MS);
          } else {
            startMs = Math.max(0, startMs - SMART_REWIND_MS);
            _lastListenWallMs = Date.now();   // latch — never double-apply
            console.log('[ab] smart rewind (entry): startMs → ' + startMs);
          }
        }
      }
    } catch (_) {}
    // Seed the live-position ref with the resolved start. abPositionRef is
    // otherwise written only by native position events / the foreground
    // reconcile, so an audio-mode exit BEFORE the first event used to persist
    // its initial 0 (or a previous title's leftover) via closeAudiobookMode —
    // wiping the real save.
    if (Number.isFinite(startMs)) abPositionRef.ms = Math.max(0, Math.round(startMs));
    console.log('[ab] openAudiobookMode seek=' + !!opts.seekToCurrentPosition +
      ' isSrt=' + !!card?.isSrtCard +
      ' cardStart=' + (card?.audiobookStartMs ?? 'n/a') +
      ' readCue=' + (window._pagedReadCueIdx ? window._pagedReadCueIdx() : 'n/a') +
      ' → startMs=' + startMs);
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (bg) {
      const url = abAudioPath.startsWith('file://') ? abAudioPath : 'file://' + abAudioPath;
      const rate = parseFloat(window.audioPlaybackRate) || 1.0;
      const adjStart = Math.max(0, Math.round(startMs) - (window.AUDIO_START_OFFSET_MS || 0));
      // Remember where this audiobook session started — used by the
      // mode-switch dialog (Forward to audiobook vs Stay) and later
      // by an AI summary feature that summarizes everything from
      // startMs → current bg position.
      window._audiobookSessionStartMs = adjStart;
      window._audiobookSessionStartedAt = Date.now();
      // resumeOnly path: user came back to audio after dismissing the
      // reentry dialog via tab tap (no position choice). Don't reset
      // startMs — just resume from wherever the BG plugin paused. If
      // BG has no current position (cold start), fall through to a
      // regular bg.play() so playback still happens.
      let didResume = false;
      if (opts.resumeOnly && pendingStartMs == null) {
        try {
          const s = await bg.getState();
          if (s && s.playing) {
            // Already playing (background→audio auto-switch, lock-screen play
            // follow-up): just attach the UI — no transport call. Re-issuing
            // resume() on playing audio caused an audible dip on iOS (its
            // resume always restarts the fade from volume 0).
            didResume = true;
          } else if (s && (s.ready || s.positionMs > 0)) {
            await maybeSmartRewindBeforeResume(bg, s);
            await bg.resume();
            didResume = true;
          }
        } catch (_) {}
        // Background→audio auto-switch: NEVER fall through to a cold
        // bg.play() restart — a getState hiccup while the app is backgrounding
        // would re-seek the LIVE playhead back to the saved position, and a
        // fresh play() during iOS backgrounding can fail outright and kill the
        // audio. Worst case of skipping: the UI attaches without a transport
        // call and the position events sync it within ~1s.
        if (!didResume && opts.autoSwitch) didResume = true;
      } else if (_floorRaised && pendingStartMs == null && !opts.seekToCurrentPosition &&
                 !(opts.launchRestore && window.Capacitor?.getPlatform?.() === 'ios')) {   // resume() would start a paused book; play() below takes it over as it is
        // Native is already playing THIS exact audio AHEAD of our saved spot (the
        // floor above raised startMs to it). Resume in place instead of re-issuing
        // play({startMs}) — which would re-seek the LIVE playhead back by
        // AUDIO_START_OFFSET_MS (150ms) and cause a decode hitch on every warm
        // re-entry. We already confirmed ready+matching-url+ahead, so this is
        // forward-safe. Skipped for an explicit target / deliberate seek.
        try {
          await maybeSmartRewindBeforeResume(bg);
          await bg.resume();
          didResume = true;
          // We resumed at native's actual position (≈ startMs), NOT adjStart — so
          // correct the session-start marker (it was set to adjStart=startMs-150
          // above, which only applies when we play({adjStart})).
          window._audiobookSessionStartMs = Math.max(0, Math.round(startMs));
        } catch (_) {}
      }
      if (!didResume) {
        // launchRestore: boot reopening the last title. Native decides whether to
        // start (it knows if a web-only reload interrupted playing vs paused, and
        // whether the app is foreground) — a paused book must never start itself.
        if (_superseded()) return;
        window.bootMark?.('play');
        const _started = await bg.play({ url, startMs: adjStart, rate, launchRestore: !!opts.launchRestore, launchRewindMs: _launchRewindMs })
          .catch((e) => { window.bootMark?.('error'); window.placeDiag?.note?.('play-failed', { msg: String(e?.message || e).slice(0, 80) }); throw e; });
        window.bootMark?.('playing');
        window._bootAudioReady?.();
        // PLACE-LOSS guard (2026-11-07): confirm native really landed where we
        // asked. A Duo fold switch once left the new title parked at the OLD
        // title's playhead and speed (a native engine hand-off paired the wrong
        // file with the outgoing player). If nobody has touched the transport
        // since, put it back; and re-assert this mode's speed.
        try { window.applyActivePlaybackRate?.(); } catch (_) {}
        const _gen = window._kTransportGen || 0, _tid = window._activeTitleId, _want = adjStart;
        const _armedAt = Date.now();
        const _landCheck = async (tag, due) => {
          try {
            // Timers freeze with the app: a check that runs late would undo
            // everything heard in between.
            if (Date.now() - _armedAt > due + 2000) return;
            if ((window._kTransportGen || 0) !== _gen || window._activeTitleId !== _tid) return;
            const s = await bg.getState();
            if (!s || !s.ready || !_abSameAudioFile(s.url, url)) return;
            const off = Number(s.positionMs) - _want;
            if (!Number.isFinite(off) || Math.abs(off) <= 60000) return;
            window.placeDiag?.note('landing-fix', { at: Math.round(s.positionMs), to: _want, tag });
            await bg.seek({ ms: _want });
            try { window.applyActivePlaybackRate?.(); } catch (_) {}
          } catch (_) {}
        };
        if (_started?.adopted) {
          // Native kept this very player through a page reload: its position is
          // the truth, not our saved one.
          if (Number(_started.positionMs) > 0) window._audiobookSessionStartMs = _started.positionMs;
          window.placeDiag?.note?.('adopted', { at: _started.positionMs, to: adjStart });
        } else {
          setTimeout(() => _landCheck('1.5s', 1500), 1500);
          setTimeout(() => _landCheck('5s', 5000), 5000);
        }
      }
      _abSessionHadAudio = true;   // transport issued — later mode switches are in-session, not boot restores
      // Lock-screen / Control Center metadata, now with cover art pulled from
      // the active title (data URI → native decodes to MPMediaItemArtwork).
      let coverArt = '';
      try {
        if (window.titleStore && window._activeTitleId) {
          const t = await window.titleStore.get(window._activeTitleId);
          coverArt = t?.attachments?.cover?.dataUri || '';
        }
      } catch (_) {}
      bg.setMetadata({ title: abAudioName || 'Audiobook', subtitle: '', artwork: coverArt }).catch(() => {});
      // Force an immediate cue update so the subtitle appears before the
      // first periodic position event arrives (saves user a play/pause toggle).
      const initialPoll = async (delay) => {
        try {
          const s = await bg.getState();
          if (s && (s.ready || s.positionMs > 0)) {
            // A paused launch restore sends no position events: take the
            // playhead and length from native, or the strip has no audio
            // position and shows the hidden reader's page ("58 / … · 0%").
            if (s.ready && s.positionMs > 0 && _abSameAudioFile(s.url, url) && abEngineOwnsActiveDeck()) {
              abPositionRef.ms = s.positionMs;
              if (Number(s.durationMs) > 0) abPositionRef.durMs = s.durationMs;
              if (document.body.classList.contains('mode-audio')) {
                try { _abPaintTimeLabelScrub(); } catch (_) {}
                try { window.pagedUpdateProgressForCue?.(window._lastAudioCueIdx ?? -1); } catch (_) {}
              }
            }
            // Reset abCurrentCueIdx so abUpdateCueDisplay forces a re-render.
            abCurrentCueIdx = -2;
            abUpdateCueDisplay(s.positionMs || startMs);
          }
        } catch (e) {}
      };
      setTimeout(() => initialPoll(300), 300);
      setTimeout(() => initialPoll(900), 900);
    }
  };

  window.closeAudiobookMode = async function (opts) {
    opts = opts || {};
    const view = document.getElementById('audiobookModeView');
    if (view) view.style.display = 'none';
    await setPref(KEYS.AUDIOBOOK_OPEN, 'false');
    // Pause + save position so re-entry into reading mode can show the dialog.
    // Continuous mode (opts.keepPlaying) leaves playback running so audio
    // flows uninterrupted as the user switches into card/read.
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (bg && !opts.keepPlaying) {
      try { await bg.pause(); } catch (e) {}
    }
    // Save under the deck that OWNED this audio session (captured at open):
    // on a title switch #deckName has already flipped when this runs, which
    // used to write title A's playhead under title B's key. And only persist
    // a real position — abPositionRef starts at {ms:0}, so an exit before the
    // first position event used to wipe the good save with 0 (its sibling
    // flushAudioPositionNow always had this guard; this path didn't).
    const deck = abOpenedDeckName || currentDeckName();
    if (deck && abPositionRef.ms > 0) {
      const chunkIdx = (abCueToChunk && abCurrentCueIdx >= 0) ? abCueToChunk[abCurrentCueIdx] : -1;
      await saveAudiobookLastPosition(deck, abPositionRef.ms, chunkIdx, _lastListenWallMs);
    }
    // Stop native chapter-repeat on leaving audio mode (even under keepPlaying, so
    // it never repeats while the user reads with audio continuing) — re-armed on the
    // next openAudiobookMode → abInitChapterRepeat. Native resumes if mid-announce.
    try { if (bg && bg.setChapterRepeat) bg.setChapterRepeat({ enabled: false, chapters: [] }); } catch (_) {}
    _abInRepeatPass = -1; try { abReflectRepeatUI(); } catch (_) {}
    try { abStopSummaryStatusPoll(); } catch (_) {}
    // Card mode can resume normal audio playback now.
    window.audiobookActive = false;
  };

  window.audiobookTogglePlay = async function () {
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (!bg) return;
    const s = await bg.getState();
    if (s.playing) await bg.pause();
    else if (s.ready || Number(s.positionMs) > 0) {
      await maybeSmartRewindBeforeResume(bg, s);
      await bg.resume();
    } else {
      // Service gone (paused notification dismissed → stopSelf, or the
      // process was recycled): resume() silently no-ops, leaving the PLAY
      // button dead. Re-enter through the full open path — saved position,
      // native floors, and smart rewind all apply.
      try { await window.openAudiobookMode(); } catch (_) {}
    }
  };

  window.audiobookSkip = async function (deltaMs) {
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (!bg) return;
    const s = await bg.getState();
    const target = Math.max(0, (s.positionMs || 0) + deltaMs);
    await bg.seek({ ms: target });
  };

  // -------- Audiobook → other-mode re-entry dialog --------
  //
  // Triggered when the user switches OUT of audio to card/read mode. If the
  // audiobook drifted far from the reading cursor (>2 chunks), ask whether to
  // keep the cursor, jump to where audio is, or jump + summarize.

  // Master playhead threshold: prompt only when positions differ by
  // at least 1 cue. Smaller drifts (audio just started, cursor is
  // already there) auto-resolve as "Stay" silently.
  const REENTRY_THRESHOLD_MS = 1500;
  let reentryPendingAudioChunk = -1;
  let _reentryResolve = null;

  // Format ms → "m:ss" for the modal position labels.
  function _fmtMmss(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, '0');
    if (h > 0) return h + ':' + String(m).padStart(2, '0') + ':' + s;
    return m + ':' + s;
  }

  // Returns a promise that resolves to 'cursor' | 'audio' | null.
  // The prompt fires on every audio → card/read switch when audio
  // and cursor have meaningfully diverged. Both positions are shown
  // on the buttons in the format appropriate to the destination
  // mode (card numbers for card mode, character positions for
  // read mode).
  window.maybeShowAudioReentryDialog = function (targetMode) {
    return new Promise((resolve) => {
      let audioChunk = -1, cursor = -1;
      let audioMs = abPositionRef.ms || 0;
      let cursorMs = 0;
      // SRT-cards titles take PRIORITY over the EPUB-chunks branch
      // (which runs only for deck-card titles that have a paired
      // EPUB but cards-via-deck not cards-via-SRT). For SRT-cards,
      // cue index = card index = chunk index in 1:1 alignment, but
      // the data we want to surface in the modal — and pass to
      // updateCardIndex on user choice — is the CUE INDEX. Going
      // through abCueToChunk would have remapped to chunk index
      // and then updateCardIndex(chunkIdx) would have planted the
      // user on the wrong card (the chunk-index ≠ cue-index for
      // many alignments).
      const isSrtCardsTitle = Array.isArray(window.allNotes) &&
                              window.allNotes[0]?.isSrtCard;
      if (isSrtCardsTitle && abCurrentCueIdx >= 0) {
        audioChunk = abCurrentCueIdx;
        // For SRT-cards titles: read currentCardIndex LIVE rather
        // than from a saved snapshot. With syncCardToCurrentCue no
        // longer running on audio→card (only on read→card),
        // currentCardIndex stays stable through audio playback and
        // is the same value the card-view bottom bar displays. Using
        // it here guarantees the dialog's "prior card N" line
        // matches the visible card-view exactly.
        cursor = (typeof window.currentCardIndex === 'number' && window.currentCardIndex >= 0)
          ? window.currentCardIndex
          : -1;
        if (cursor >= 0 && abCues[cursor]) cursorMs = abCues[cursor].startMs;
      } else if (abCueToChunk && abCurrentCueIdx >= 0) {
        // Deck-card titles with paired EPUB: cards come from the deck, but the
        // reader/audio cursor maps via cue↔chunk. Compare audio vs read as legacy
        // CHUNK indices (so reentryPendingAudioChunk downstream is unchanged), but
        // source the read cursor from the LIVE PAGED read cue (shell snapshot as
        // fallback) mapped through abCueToChunk — NOT the legacy lastMatchedIdx,
        // which the active paged reader never advances, so the old compare used a
        // stale read position and mis-fired (or skipped) the deck+EPUB prompt.
        audioChunk = abCueToChunk[abCurrentCueIdx];
        let readCue = (typeof window._pagedReadCueIdx === 'function') ? window._pagedReadCueIdx() : -1;
        if (!(Number.isFinite(readCue) && readCue >= 0) &&
            Number.isFinite(window._priorReaderCursorIdx) && window._priorReaderCursorIdx >= 0) {
          readCue = window._priorReaderCursorIdx;   // CUE index snapshot (set in shell.js on audio entry)
        }
        cursor = (readCue >= 0 && Number.isFinite(abCueToChunk[readCue])) ? abCueToChunk[readCue] : -1;
        if (readCue >= 0 && abCues[readCue]) cursorMs = abCues[readCue].startMs;
      }
      // No audio context at all (audio mode never opened, audiobook
      // not paired) → no prompt needed.
      if (audioChunk < 0 || cursor < 0) {
        window._audioPositionUnresolved = false;
        resolve(null); return;
      }
      // ONLY prompt when audio is AHEAD of the user's cursor. If
      // audio caught up or user moved, the divergence is resolved
      // implicitly — clear the unresolved flag so future mode
      // switches don't re-prompt.
      if (audioChunk <= cursor) {
        window._audioPositionUnresolved = false;
        resolve(null); return;
      }
      // Belt-and-suspenders: also require a meaningful time delta
      // so a "1 cue ahead" by 100 ms doesn't pop a dialog.
      const deltaMs = audioMs - cursorMs;
      if (deltaMs < REENTRY_THRESHOLD_MS) {
        window._audioPositionUnresolved = false;
        resolve(null); return;
      }
      // Mark divergence as unresolved so subsequent mode switches
      // re-show the dialog (in the appropriate target-mode flavor)
      // until the user explicitly picks one of the two positions.
      window._audioPositionUnresolved = true;
      reentryPendingAudioChunk = audioChunk;
      const modal = document.getElementById('audiobookReentryModal');
      const cursorPosEl = document.getElementById('reentryCursorPos');
      const audioPosEl  = document.getElementById('reentryAudioPos');
      const titleEl     = document.getElementById('reentryTitle');
      const stayLabelEl = document.getElementById('reentryStayBtnLabel');
      const jumpLabelEl = document.getElementById('reentryJumpBtnLabel');
      // Title + primary button text + title COLOR varies by
      // destination mode. Title color matches the mode's highlight
      // color (orange for card, green for read) so the dialog
      // immediately reads as "this is about your CARD/READ
      // position." For read mode we use the exact tinted-green
      // formula from the cue-active highlight in theme.css so the
      // visual match is precise, not "near".
      if (targetMode === 'card') {
        if (titleEl) {
          titleEl.textContent = 'Card Number';
          titleEl.style.color = 'var(--accent-card, #ff9550)';
          titleEl.style.letterSpacing = '0';
          titleEl.style.textTransform = 'none';
        }
        if (stayLabelEl) stayLabelEl.textContent = 'Return to prior card';
        if (jumpLabelEl) jumpLabelEl.textContent = 'Jump to audiobook card';
      } else if (targetMode === 'read') {
        if (titleEl) {
          titleEl.textContent = 'Reading Position';
          // Same tinted-green as ::highlight(cue-active) in theme.css.
          titleEl.style.color =
            'color-mix(in srgb, var(--accent-read, #4caf50) 70%, white 30%)';
          titleEl.style.letterSpacing = '0';
          titleEl.style.textTransform = 'none';
        }
        if (stayLabelEl) stayLabelEl.textContent = 'Return to prior reading position';
        if (jumpLabelEl) jumpLabelEl.textContent = 'Jump to audiobook position';
      } else {
        if (titleEl) {
          titleEl.textContent = 'Position';
          titleEl.style.color = '#00ffcc';
          titleEl.style.letterSpacing = '0';
          titleEl.style.textTransform = 'none';
        }
        if (stayLabelEl) stayLabelEl.textContent = 'Return to prior position';
        if (jumpLabelEl) jumpLabelEl.textContent = 'Keep audiobook position';
      }
      // Format per destination mode:
      //   card mode → "current card 532, audio card 598"
      //   read mode → "current character position 45,092, audio position 48,201"
      // Falls back to mm:ss when neither dataset is available (e.g.,
      // tap was on a freshly-loaded title before chunk metadata
      // settled).
      if (cursorPosEl && audioPosEl) {
        if (targetMode === 'card') {
          // The cursor field sits under the "Return to prior reading
          // position" button — label it "prior" so the data line
          // matches the button text. (Previously labeled "current"
          // which read as confusingly contradictory.)
          const curCardNum = (cursor + 1).toLocaleString();
          const audCardNum = (audioChunk + 1).toLocaleString();
          cursorPosEl.textContent = 'prior card ' + curCardNum;
          audioPosEl.textContent  = 'audio card ' + audCardNum;
        } else if (targetMode === 'read') {
          const charAt = (idx) => {
            if (!chunks[idx]) return null;
            // JP-only units so this matches the bottom-bar character position.
            const off = parseInt(chunks[idx].dataset.jpOff) || 0;
            const len = parseInt(chunks[idx].dataset.jpLen) || 0;
            return off + len;
          };
          const curChar = charAt(cursor);
          const audChar = charAt(audioChunk);
          if (Number.isFinite(curChar) && Number.isFinite(audChar)) {
            cursorPosEl.textContent = 'prior character position ' +
              curChar.toLocaleString();
            audioPosEl.textContent  = 'audio position ' +
              audChar.toLocaleString();
          } else {
            cursorPosEl.textContent = 'prior position @ ' + _fmtMmss(cursorMs);
            audioPosEl.textContent  = 'audio position @ ' + _fmtMmss(audioMs);
          }
        } else {
          cursorPosEl.textContent = 'prior position @ ' + _fmtMmss(cursorMs);
          audioPosEl.textContent  = 'audio position @ ' + _fmtMmss(audioMs);
        }
      }
      if (!modal) { resolve(null); return; }
      _reentryResolve = resolve;
      modal.style.display = 'flex';
    });
  };

  window.reentryChoose = function (choice, opts) {
    const modal = document.getElementById('audiobookReentryModal');
    if (modal) modal.style.display = 'none';
    const target = reentryPendingAudioChunk;
    // Tab-tap dismiss passes { unresolved: true } — modal hides and
    // promise resolves so shell's await can continue, BUT the
    // divergence stays "unresolved" so the dialog re-shows on the
    // next mode switch into card/read. Button clicks pass no opts
    // and fully resolve.
    const unresolved = !!opts?.unresolved;
    if (choice === 'audio') {
      const isSrtCardsMode = Array.isArray(window.allNotes) && window.allNotes[0]?.isSrtCard;
      if (isSrtCardsMode && typeof window.updateCardIndex === 'function' && target >= 0) {
        // In SRT-cards mode the chunk index IS the card index.
        window.updateCardIndex(target);
      } else if (target >= 0 && chunks[target]) {
        // EPUB chunk-based: highlight the matching chunk in reading mode.
        setActive(target);
      }
      // Stash the audio cue index so the paged reader's openView can
      // CENTER on the matching chunk once it's mounted. Without this
      // the user picks "Keep current audiobook position" and sees the
      // chunk highlighted but off-screen — autoScrollForRange
      // right-justifies the cue at the viewport edge, not the center.
      // pagedCenterOnCue in reading-mode-paged.js consumes this flag.
      try {
        if (Number.isFinite(abCurrentCueIdx) && abCurrentCueIdx >= 0) {
          window._reentryAudioJumpCueIdx = abCurrentCueIdx;
        }
      } catch (_) {}
    }
    if (choice === 'cursor') {
      // Capture the CURRENT read position as a one-shot "stay" anchor NOW,
      // while it is still valid: openReadingMode (which shell calls right after
      // this) runs loadAudiobookCues, which wipes the paged reader's
      // lastReadCueIdx to -1 BEFORE it paints. Without this, "stay" fell
      // through to the audio-ahead _lastAudioCueIdx and jumped mid-book.
      // Only ever store a validated read anchor (>=0); never 0/-1 as a guess.
      try {
        let stayCue = -1;
        if (typeof window._pagedReadCueIdx === 'function') {
          const c = window._pagedReadCueIdx();
          if (Number.isFinite(c) && c >= 0) stayCue = c;
        }
        if (stayCue < 0 && Array.isArray(window.allNotes) && window.allNotes[0]?.isSrtCard) {
          const ci = window.currentCardIndex;
          if (Number.isFinite(ci) && ci >= 0) stayCue = ci;
        }
        if (stayCue >= 0) window._reentryStayCueIdx = stayCue;
      } catch (_) {}
    }
    // 'cursor' → no-op (user wants to stay where reader currently is)
    // Resolve the unresolved-flag + clear prior snapshots ONLY when
    // the user explicitly picked a button (no `unresolved` flag).
    // Tab-tap dismiss leaves the flag set so the next mode switch
    // re-shows the dialog.
    if (!unresolved && (choice === 'cursor' || choice === 'audio')) {
      try {
        window._audioPositionUnresolved = false;
        window._priorCardIdx = null;
        window._priorCardIdxAtMs = 0;
        window._priorReaderCursorIdx = null;
        window._priorReaderCursorAtMs = 0;
      } catch (_) {}
    }
    const r = _reentryResolve;
    _reentryResolve = null;
    reentryPendingAudioChunk = -1;
    if (r) r(choice);
  };

  async function loadEpubFromUri(uri, name, cachePath) {
    const content = document.getElementById('readingModeContent');
    const title = document.getElementById('readingModeTitle');
    title.textContent = `Loading ${name}…`;
    content.innerHTML = `<p style="color:#888;text-align:center;margin-top:40vh;">Loading ${name}…</p>`;

    // Synced read sources arrive as a cache PATH (no security-scoped uri); native
    // imports as a uri to materialize. Prefer the uri; fall back to the cache copy.
    let path = null;
    if (uri) {
      try { path = (await window.Capacitor.Plugins.FileAccess.materializeToCache({ uri })).path; }
      catch (e) { if (cachePath) path = cachePath; else throw e; }
    } else if (cachePath) {
      path = cachePath;
    } else {
      throw new Error('no read source');
    }
    const response = await fetch(window.Capacitor.convertFileSrc(path));
    if (!response.ok) throw new Error(`fetch failed: ${response.status}`);
    const blob = await response.blob();

    const zip = await JSZip.loadAsync(blob);

    // UTF-8 BOM strip — iOS WebKit's XML parser fails on content before
    // <?xml (Blink tolerates it); JSZip keeps the BOM in decoded strings.
    const _deBom = (s) => (s ? s.replace(/^\uFEFF+/, '') : s);
    const containerXml = _deBom(await zip.file('META-INF/container.xml')?.async('string'));
    if (!containerXml) throw new Error('Not a valid EPUB (no META-INF/container.xml)');
    const opfPath = new DOMParser()
      .parseFromString(containerXml, 'application/xml')
      .querySelector('rootfile')?.getAttribute('full-path');
    if (!opfPath) throw new Error('No OPF rootfile in container.xml');

    const opfXml = _deBom(await zip.file(opfPath).async('string'));
    const opfDoc = new DOMParser().parseFromString(opfXml, 'application/xml');
    const opfDir = opfPath.includes('/') ? opfPath.replace(/[^/]+$/, '') : '';

    const manifest = {};
    opfDoc.querySelectorAll('manifest > item').forEach(item => {
      manifest[item.getAttribute('id')] = item.getAttribute('href');
    });
    const spineOrder = [...opfDoc.querySelectorAll('spine > itemref')]
      .map(ref => manifest[ref.getAttribute('idref')])
      .filter(Boolean);

    rlog(`EPUB has ${spineOrder.length} spine items`);

    const sections = [];
    for (const href of spineOrder) {
      const fullPath = (opfDir + href).replace(/^\//, '');
      const file = zip.file(fullPath);
      if (!file) continue;
      const html = await file.async('string');
      const doc = new DOMParser().parseFromString(html, 'text/html');
      doc.querySelectorAll('script, style, link').forEach(el => el.remove());
      doc.querySelectorAll('img, image').forEach(el => el.remove());
      const body = doc.body;
      if (body) sections.push(body.innerHTML);
    }

    content.innerHTML = sections.join('\n<hr style="border:0;border-top:1px solid #333;margin:32px 0;">\n');
    content.scrollTop = 0;
    title.textContent = name;
    currentEpubName = name;
    currentEpubUri = uri;
    window._legacyEpubTitleId = window._activeTitleId || null;   // whose text these chunks are
    rlog(`EPUB rendered: ${sections.length} sections`);

    chunks = chunkRenderedContent(content);
    computeChunkCharOffsets();
    lastMatchedIdx = -1;
    firstSyncForBook = true;
    rlog(`Indexed ${chunks.length} reading chunks (${totalBookJpChars.toLocaleString()} JP chars, ${totalBookChars.toLocaleString()} raw)`);
    refreshProgressBar();
    // Load SRT cues + build cue↔chunk maps so read-mode highlight follows
    // audio even when the user never opened the audio-mode view. Quiet:
    // no UI side-effects. Also attach the BG-audio position listener that
    // drives abUpdateCueDisplay (normally attached by openAudiobookMode).
    if (await ensureCueContextLoaded()) {
      let matched = 0;
      if (abCueToChunk) {
        for (let i = 0; i < abCueToChunk.length; i++) if (abCueToChunk[i] >= 0) matched++;
      }
      rlog(`Cue↔chunk ready: ${matched}/${abCues.length} cues mapped`);
      abAttachListenersOnce();
    }

    // Restore cursor if we have a saved one for this (deck, epub) pair.
    const deck = currentDeckName();
    if (deck) {
      const savedIdx = await getCursor(deck, name);
      if (savedIdx >= 0 && savedIdx < chunks.length) {
        setActive(savedIdx);
        firstSyncForBook = false;
        rlog(`Restored cursor to chunk ${savedIdx}`);
      }
      await savePairing(deck, name);
    }

    // If a card is already current, sync right away.
    if (window.currentCardIndex != null && Array.isArray(window.allNotes) && window.allNotes.length) {
      const card = window.allNotes[window.currentCardIndex];
      if (card?.expression) syncReadingToCard(card.expression);
    }
  }

  // Render empty-state UI in the reading view when no EPUB is paired with
  // the current deck (or no deck loaded). Also wipes any stale chunks from
  // a previously-loaded EPUB so the user doesn't see the wrong book.
  function renderReadingEmptyState(message) {
    const content = document.getElementById('readingModeContent');
    const title = document.getElementById('readingModeTitle');
    if (content) {
      content.innerHTML = `
        <div style="max-width:340px;margin:25vh auto 0 auto;text-align:center;font-family:var(--font-sans);padding:0 24px;">
          <div style="font-size:.7rem;letter-spacing:.18em;text-transform:uppercase;color:var(--accent-read,#4caf50);font-weight:700;margin-bottom:10px;">Reader</div>
          <div style="font-size:1rem;color:var(--text,#e8e8e8);line-height:1.5;margin-bottom:18px;">${message}</div>
          <div style="font-size:.85rem;color:var(--text-muted,#888);line-height:1.5;">Tap the <span style="color:var(--text,#e8e8e8);font-weight:600;">≡ menu</span> → <span style="color:var(--text,#e8e8e8);font-weight:600;">Open EPUB</span>.</div>
        </div>`;
    }
    if (title) title.textContent = 'No EPUB loaded';
    chunks = [];
    lastMatchedIdx = -1;
    currentEpubName = null;
    currentEpubUri = null;
    totalBookChars = 0;
    totalBookJpChars = 0;
  }

  // Background-prewarm hook called from app.js right after a title loads.
  // Parses the paired EPUB and builds chunks silently, so by the time the
  // user taps READ for the first time, restoreLastEpub is a no-op and
  // openReadingMode's cold path is essentially as fast as the warm path.
  let _prewarmInFlight = null;
  window.prewarmReader = async function () {
    if (_prewarmInFlight) return _prewarmInFlight;
    // Already loaded — but ONLY skip when it's the SAME book as the active
    // title. Opening a different title must reload; otherwise the previous
    // book lingers at its old scroll position and the new title appears to
    // "open in the middle" (the chunks-loaded guard was book-agnostic).
    if (chunks.length) {
      let targetUri = null;
      try {
        if (window.titleStore && window._activeTitleId) {
          const titles = await window.titleStore.list();
          const t = titles.find(x => x.id === window._activeTitleId);
          targetUri = t?.attachments?.epub?.uri || null;
        }
      } catch (e) {}
      // Compare by URI so two books that share a filename still reload.
      if (!targetUri || targetUri === currentEpubUri) return Promise.resolve(true);
    }
    _prewarmInFlight = (async () => {
      try {
        await restoreLastEpub();
        return true;
      } catch (e) {
        rlog('prewarm failed: ' + (e?.message || e));
        return false;
      } finally {
        _prewarmInFlight = null;
      }
    })();
    return _prewarmInFlight;
  };

  // Try the active title's EPUB attachment when the deck-pairing path fails
  // (deck-less titles, or first-launch where the legacy prefs haven't been
  // written yet). Returns true if a load was kicked off.
  async function tryLoadFromActiveTitle() {
    try {
      if (!window.titleStore || !window._activeTitleId) return false;
      const titles = await window.titleStore.list();
      const t = titles.find(x => x.id === window._activeTitleId);
      const ep = t?.attachments?.epub;
      if (!ep?.name || !(ep.uri || ep.cachePath)) return false;   // accept a synced cache copy, not just a uri
      rlog(`Active-title fallback: loading ${ep.name}`);
      await loadEpubFromUri(ep.uri || null, ep.name, ep.cachePath || null);
      return true;
    } catch (e) {
      rlog(`Active-title fallback failed: ${e.message}`);
      const content = document.getElementById('readingModeContent');
      if (content) content.innerHTML =
        `<p style="color:#f66;text-align:center;margin-top:40vh;padding:0 20px;">Could not open EPUB: ${e.message}</p>`;
      return true;
    }
  }

  async function restoreLastEpub() {
    const deck = currentDeckName();
    if (!deck) {
      if (await tryLoadFromActiveTitle()) return;
      renderReadingEmptyState('No deck loaded.');
      return;
    }
    const name = await getPairedEpub(deck);
    if (!name) {
      if (await tryLoadFromActiveTitle()) return;
      renderReadingEmptyState(`No EPUB paired with <b>${deck}</b>.`);
      return;
    }
    let uri = null;
    const lastName = await getPref(KEYS.EPUB_NAME);
    if (lastName === name) {
      uri = await getPref(KEYS.EPUB_URI);
    }
    if (!uri) {
      if (await tryLoadFromActiveTitle()) return;
      renderReadingEmptyState(`The paired EPUB (<b>${name}</b>) is no longer accessible.`);
      return;
    }
    try {
      await loadEpubFromUri(uri, name);
    } catch (e) {
      rlog(`Restore failed: ${e.message}`);
      const content = document.getElementById('readingModeContent');
      content.innerHTML = `<p style="color:#f66;text-align:center;margin-top:40vh;padding:0 20px;">Could not reopen ${name}: ${e.message}<br>Use MORE → Library to pick again.</p>`;
    }
  }

  // Wire a one-time scroll listener on the content area: any non-trivial
  // scroll counts as "actively reading" and starts/refreshes the read
  // timer. Casual background taps are intentionally NOT enough.
  // ALSO drives the scroll-based char counter (for no-audio reading).
  function installReadActivityHooks() {
    const content = document.getElementById('readingModeContent');
    if (!content || content.dataset.statsHooked === '1') return;
    content.dataset.statsHooked = '1';
    let lastScrollTop  = content.scrollTop;
    let lastScrollLeft = content.scrollLeft;
    const tickCharCounter = () => {
      // Vertical mode scrolls horizontally; pick the relevant axis.
      const isVertical = content.classList.contains('vertical');
      const cRect = content.getBoundingClientRect();
      // "Past the 60% reading line" = chunk has been read.
      //   horizontal: chunk.bottom <= viewport.top + 60% of height
      //               (chunk's bottom edge is above the reading line)
      //   vertical-rl: chunk.left >= viewport.left + 40% of width
      //               (chunk's left edge is in the right 60% of viewport,
      //               i.e., already past the leftward reading flow)
      let furthestPastIdx = -1;
      for (let i = 0; i < chunks.length; i++) {
        const ch = chunks[i];
        const r = ch.getBoundingClientRect();
        const past = isVertical
          ? r.left >= cRect.left + cRect.width * 0.4
          : r.bottom <= cRect.top + cRect.height * 0.6;
        if (past) {
          furthestPastIdx = i;
          if (!ch.dataset.counted) {
            // JP-only credit (cross-mode consistency — see setActive).
            const len = window.jpCharCount ? window.jpCharCount(textWithoutRuby(ch))
                                           : textWithoutRuby(ch).length;
            if (len > 0) {
              // Same gating as setActive — credit only when actually
              // in reader mode. Mark counted regardless so audio-mode
              // pre-passes don't get retroactively credited if the
              // user later scrolls past them in reader.
              if (document.body.classList.contains('mode-read')) {
                cumulativeChars += len;
              }
              ch.dataset.counted = '1';
            }
          }
        }
      }
      // Use the furthest-past chunk as the reading-position cursor for
      // progress / position-save purposes only — do NOT paint a visible
      // .active class during scroll. iOS WKWebView race conditions
      // between scroll events and class toggles produce a "green smear"
      // where every chunk swiped past stays green. The audio-driven
      // setActive() still paints a cursor when audio is playing; pure
      // scroll without audio just doesn't get a visible marker, which
      // is the right trade — readers don't want their text recolored
      // as they read.
      if (furthestPastIdx >= 0) {
        if (furthestPastIdx !== lastMatchedIdx) {
          // Belt-and-suspenders: still sweep stale .active classes so any
          // residue from a prior code path can't strand green text.
          clearActiveHighlight();
          clearCueHighlight();
          lastMatchedIdx = furthestPastIdx;
          publishChunkCueRange(furthestPastIdx);
        }
        try {
          const deck = currentDeckName();
          if (deck && currentEpubName && chunks[furthestPastIdx]) {
            const el = chunks[furthestPastIdx];
            const off = parseInt(el.dataset.jpOff) || 0;
            const len = parseInt(el.dataset.jpLen) || 0;
            localStorage.setItem('READING_POS_' + deck + '_' + currentEpubName,
                                 String(off + len));
          }
        } catch (e) {}
        refreshProgressBar();
      }
      setPref(KEYS.CHARS, Math.floor(cumulativeChars));
      // Refresh the live label if the stats panel is open.
      const label = document.getElementById('statsReadChars');
      if (label) label.textContent = cumulativeChars.toLocaleString();
    };
    let pending = false;
    content.addEventListener('scroll', () => {
      // In vertical-rl, content scrolls HORIZONTALLY — scrollTop is always 0.
      // Check both axes so the listener fires in either writing mode.
      const dx = Math.abs(content.scrollLeft - lastScrollLeft);
      const dy = Math.abs(content.scrollTop  - lastScrollTop);
      if (dx < 8 && dy < 8) return;
      lastScrollLeft = content.scrollLeft;
      lastScrollTop  = content.scrollTop;
      if (window.stats?.bumpRead) window.stats.bumpRead();
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => { pending = false; tickCharCounter(); });
    }, { passive: true });
    // Also run once immediately so the first chunk on screen gets counted
    // even before any scroll.
    requestAnimationFrame(tickCharCounter);
  }

  // Session-level "warm" flag. The first openReadingMode does the heavy
  // setup (font prefs, hooks, prefs reads). Subsequent calls within the
  // session skip all of it — chunks + DOM are already in memory, hooks
  // are already attached, prefs values are still valid. This keeps tab
  // switches into READ snappy (sub-100 ms) instead of paying ~500 ms of
  // sequential Capacitor Preferences round-trips every time.
  let readerWarmed = false;

  window.openReadingMode = async function () {
    rlog('Opening reading mode');
    const view = document.getElementById('readingModeView');
    view.style.display = 'flex';
    const content = document.getElementById('readingModeContent');
    // Always keep content visible — the previous opacity:0 → 1 transition
    // could strand the reader blank if any await in the cold path stalled
    // or threw silently. A brief flash of unsynced scroll is better than
    // a permanently blank screen.
    if (content) {
      content.style.opacity = '1';
      content.style.transition = '';
    }

    // Warm path: just sync the highlight + scroll position and return.
    if (readerWarmed) {
      setPref(KEYS.MODE_OPEN, 'true');
      startTimer();
      try { syncReaderToCurrentPosition(); } catch (e) {}
      return;
    }
    // Run every awaitable piece concurrently. Each Capacitor Preferences
    // call hops the bridge; running them sequentially burned ~500 ms.
    const deck = currentDeckName();
    const [, storedSec, storedChars, storedMode, pairedName] = await Promise.all([
      applyFontPrefs(),
      getPref(KEYS.TIME_SEC),
      getPref(KEYS.CHARS),
      getPref(KEYS.PROGRESS_MODE),
      deck ? getPairedEpub(deck) : Promise.resolve(null)
    ]);
    cumulativeSec = parseInt(storedSec) || 0;
    cumulativeChars = parseInt(storedChars) || 0;
    const m = parseInt(storedMode);
    if (Number.isFinite(m) && m >= 0 && m < 3) progressMode = m;
    const label = document.getElementById('readingTimerLabel');
    if (label) label.textContent = formatSec(cumulativeSec);

    installReadActivityHooks();
    installContentTapHandler();
    startInactivityWatcher();
    refreshPlayPauseButton();
    startPlayStatePoll();
    setPref(KEYS.MODE_OPEN, 'true');
    startTimer();
    // If app.js fired prewarmReader at title load and it's still parsing,
    // wait on the same promise instead of starting a duplicate load.
    if (_prewarmInFlight) {
      try { await _prewarmInFlight; } catch (e) { rlog(`prewarm wait failed: ${e.message}`); }
    } else if (pairedName !== currentEpubName) {
      await restoreLastEpub();
    }
    // Belt-and-suspenders: if after all that we STILL have no chunks
    // loaded, force a load from the active title's EPUB attachment.
    // Without this the reader could land on a permanently-blank screen
    // when the pairedName/currentEpubName/_prewarm dance silently no-ops.
    if (!chunks?.length) {
      rlog('cold path produced no chunks — forcing tryLoadFromActiveTitle');
      try { await tryLoadFromActiveTitle(); } catch (e) { rlog(`forced load failed: ${e.message}`); }
    }
    // Last-resort visible recovery: if we STILL have no chunks, render an
    // explicit "Reload EPUB" button so the user isn't staring at a blank
    // screen with no way to recover.
    if (!chunks?.length && content) {
      content.innerHTML = `
        <div style="max-width:380px;margin:30vh auto 0 auto;text-align:center;
                    font-family:var(--font-sans);padding:0 24px;">
          <div style="font-size:.7rem;letter-spacing:.18em;text-transform:uppercase;
                      color:var(--accent-read,#4caf50);font-weight:700;margin-bottom:10px;">Reader</div>
          <div style="font-size:1rem;color:var(--text,#e8e8e8);line-height:1.5;margin-bottom:18px;">
            Couldn't load the EPUB. The cache may be gone — re-pick the file.
          </div>
          <button onclick="window.pickReadingEpub && window.pickReadingEpub()"
                  style="background:transparent;color:var(--accent-read,#4caf50);
                         border:1px solid var(--accent-read,#4caf50);
                         padding:10px 18px;border-radius:8px;font-weight:700;
                         font-family:var(--font-sans);font-size:.95rem;">
            Pick EPUB
          </button>
        </div>`;
    }
    await syncReaderToCurrentPosition();
    readerWarmed = true;
  };

  // Title swap invalidates the warm flag — new title may have different
  // font/highlight prefs, and EPUB pairing has to be re-resolved.
  window.addEventListener('shell:title-change', () => { readerWarmed = false; });

  // Open-reader and tab-switch sync: locate the chunk that matches the
  // current playhead (audio cue → mapped chunk, else the current card's
  // expression text, else the last-matched cursor), highlight it, and
  // center it on screen — no smooth animation.
  async function syncReaderToCurrentPosition() {
    try {
      rlog(`syncReader start: chunks=${chunks?.length || 0} cues=${abCues?.length || 0} ` +
           `mapsReady=${!!abCueToChunk} cardIdx=${window.currentCardIndex} ` +
           `audioMs=${abPositionRef?.ms || 0} lastMatched=${lastMatchedIdx}`);
      if (!chunks?.length) return;
      let cueIdx = -1;
      let chunkIdx = -1;
      let how = '';

      // 1) Audio position → cue → chunk.
      if (abCues?.length && Number.isFinite(abPositionRef?.ms) && abPositionRef.ms > 0) {
        cueIdx = window.srtParser.findCueAtTime(abCues, abPositionRef.ms);
        if (cueIdx >= 0 && abCueToChunk && abCueToChunk[cueIdx] >= 0) {
          chunkIdx = abCueToChunk[cueIdx];
          how = 'audio-position';
        }
      }

      // 2) SRT-card titles: card index IS cue index. Use map directly with
      //    neighbor-walk fallback for unmapped cues.
      if (chunkIdx < 0 && Array.isArray(window.allNotes) &&
          window.allNotes[0]?.isSrtCard && abCueToChunk) {
        const ci = window.currentCardIndex;
        if (Number.isFinite(ci) && ci >= 0 && ci < abCueToChunk.length) {
          cueIdx = ci;
          chunkIdx = abCueToChunk[ci];
          how = 'srt-card-index';
          if (chunkIdx < 0) {
            let prev = -1, next = -1;
            for (let i = ci - 1; i >= 0; i--) if (abCueToChunk[i] >= 0) { prev = abCueToChunk[i]; break; }
            for (let i = ci + 1; i < abCueToChunk.length; i++) if (abCueToChunk[i] >= 0) { next = abCueToChunk[i]; break; }
            if (prev >= 0 && next >= 0) chunkIdx = Math.round((prev + next) / 2);
            else if (prev >= 0) chunkIdx = prev;
            else if (next >= 0) chunkIdx = next;
            if (chunkIdx >= 0) how = 'srt-card-neighbor';
          }
        }
      }

      // 3) Deck card → matched cue (via SRT text) → chunk. Walks abCues
      //    looking for one whose text contains the card's expression;
      //    then uses abCueToChunk for the chunk. More reliable than
      //    matching card.expression directly against chunks (cue text
      //    is closer to chunk text than card text is).
      if (chunkIdx < 0 && abCues?.length && abCueToChunk &&
          Array.isArray(window.allNotes)) {
        const card = window.allNotes[window.currentCardIndex];
        const cardText = card?.expression
          ? normalizeText(textWithoutRubyFromHtml(card.expression)) : '';
        if (cardText) {
          for (let i = 0; i < abCues.length; i++) {
            if (normalizeText(abCues[i].text).includes(cardText)) {
              if (abCueToChunk[i] >= 0) {
                cueIdx = i;
                chunkIdx = abCueToChunk[i];
                how = 'card-text→cue→chunk';
              }
              break;
            }
          }
        }
      }

      // 4) Direct chunk text match (existing path).
      if (chunkIdx < 0 && Array.isArray(window.allNotes)) {
        const card = window.allNotes[window.currentCardIndex];
        if (card?.expression) {
          const target = normalizeText(textWithoutRubyFromHtml(card.expression));
          if (target) {
            const idx = findContainsFrom(target, 0);
            if (idx >= 0) {
              chunkIdx = idx;
              how = 'card-text→chunk';
              if (abChunkToCue && abChunkToCue[idx] >= 0) cueIdx = abChunkToCue[idx];
            }
          }
        }
      }

      // 5) Last-matched cursor.
      if (chunkIdx < 0 && lastMatchedIdx >= 0) {
        chunkIdx = lastMatchedIdx;
        how = 'last-cursor';
      }

      if (chunkIdx < 0 || !chunks[chunkIdx]) {
        rlog(`syncReader → NO MATCH (chunks=${chunks?.length} cues=${abCues?.length} cardIdx=${window.currentCardIndex})`);
        return;
      }
      // Always try to derive cueIdx from the chunk if the path didn't set
      // one (path 5 in particular). Cue text gives a much more precise
      // Range search than card.expression, so the CSS Custom Highlight
      // lands reliably on warm reopens.
      if (cueIdx < 0 && abChunkToCue && abChunkToCue[chunkIdx] >= 0) {
        cueIdx = abChunkToCue[chunkIdx];
      }
      rlog(`syncReader → chunk ${chunkIdx} (cue ${cueIdx}) via ${how}`);

      setActive(chunkIdx, { instantScroll: true, center: true });

      let highlightText = '';
      if (cueIdx >= 0 && abCues?.[cueIdx]) highlightText = abCues[cueIdx].text;
      else if (Array.isArray(window.allNotes)) {
        const card = window.allNotes[window.currentCardIndex];
        if (card?.expression) highlightText = textWithoutRubyFromHtml(card.expression);
      }
      if (highlightText) setCueHighlight(chunkIdx, highlightText);
    } catch (e) {
      rlog('syncReader error: ' + (e?.message || e));
    }
  }
  window.syncReaderToCurrentPosition = syncReaderToCurrentPosition;

  // Hook from app.js whenever the user moves through cards. We keep
  // lastMatchedIdx in sync with the new card so the reader is always
  // ready to display the right chunk on a tab switch — even if audio
  // isn't playing and the syncReader heuristics can't otherwise nail
  // down the right chunk.
  window.notifyCardIndexChanged = function (cardIdx) {
    if (!chunks?.length || !Number.isFinite(cardIdx)) return;
    let chunkIdx = -1;
    // SRT-cards: map the card index → its anchor CUE index (combined cards hold
    // many cues), then index the cue→chunk map. Walk neighbors if unmapped.
    if (Array.isArray(window.allNotes) && window.allNotes[0]?.isSrtCard && abCueToChunk) {
      const cueIdx = (typeof window._srtCardToCueAnchor === 'function')
        ? window._srtCardToCueAnchor(cardIdx) : cardIdx;
      if (cueIdx >= 0 && cueIdx < abCueToChunk.length) {
        chunkIdx = abCueToChunk[cueIdx];
        if (chunkIdx < 0) {
          for (let i = cueIdx - 1; i >= 0; i--) if (abCueToChunk[i] >= 0) { chunkIdx = abCueToChunk[i]; break; }
          if (chunkIdx < 0) {
            for (let i = cueIdx + 1; i < abCueToChunk.length; i++) if (abCueToChunk[i] >= 0) { chunkIdx = abCueToChunk[i]; break; }
          }
        }
      }
    }
    // Deck-based card: search by card text.
    if (chunkIdx < 0 && Array.isArray(window.allNotes)) {
      const card = window.allNotes[cardIdx];
      if (card?.expression) {
        const target = normalizeText(textWithoutRubyFromHtml(card.expression));
        if (target) chunkIdx = findContainsFrom(target, 0);
      }
    }
    if (chunkIdx >= 0) {
      lastMatchedIdx = chunkIdx;
      // Mirror current position to localStorage so the library card
      // progress % updates as the user swipes through cards — same
      // metric setActive() writes when scrolling the reader.
      try {
        const el = chunks[chunkIdx];
        const deck = currentDeckName();
        if (el && deck && currentEpubName) {
          const off = parseInt(el.dataset.jpOff) || 0;
          const len = parseInt(el.dataset.jpLen) || 0;
          localStorage.setItem('READING_POS_' + deck + '_' + currentEpubName,
                               String(off + len));
        }
      } catch (e) {}
    }
  };

  window.closeReadingMode = async function () {
    rlog('Closing reading mode');
    await stopTimer();
    stopPlayStatePoll();
    stopInactivityWatcher();
    await setPref(KEYS.MODE_OPEN, 'false');
    document.getElementById('readingModeView').style.display = 'none';
  };

  window.pickReadingEpub = pickReadingEpub;
  window.syncReadingToCard = syncReadingToCard;

  window.openReadingSettings = async function () {
    const modal = document.getElementById('readingSettingsModal');
    modal.style.display = 'flex';
    const fontSelect = document.getElementById('readerFontSelect');
    const sizeSlider = document.getElementById('readerFontSizeSlider');
    const sizeLabel = document.getElementById('readerFontSizeLabel');
    const verticalToggle = document.getElementById('readerVerticalToggle');
    const autoToggle = document.getElementById('readerAutoAdvanceToggle');
    const hiInput = document.getElementById('readerHighlightColor');
    const savedFont = (await getPref(KEYS.FONT)) || 'serif';
    // Font size now comes from the appearance system (the paged reader
    // reads --font-size-read which appearance.js writes), not the
    // legacy KEYS.FONT_SIZE pref. Slider oninput writes back through
    // window.appearance.set('read', {fontSize: ...}).
    let savedSize = 1.875; // matches appearance.js DEFAULTS.read.fontSize
    try {
      const appearanceRead = window.appearance?.get?.('read');
      const remStr = appearanceRead?.fontSize || '';
      const parsed = parseFloat(remStr);
      if (Number.isFinite(parsed) && parsed > 0) savedSize = parsed;
    } catch (_) {}
    fontSelect.value = savedFont;
    if (fontSelect.value !== savedFont) {
      const opt = document.createElement('option');
      opt.value = savedFont;
      opt.textContent = savedFont;
      fontSelect.appendChild(opt);
      fontSelect.value = savedFont;
    }
    sizeSlider.value = savedSize;
    sizeLabel.textContent = savedSize.toFixed(2) + 'rem';
    if (verticalToggle) {
      verticalToggle.checked = (await getPref(KEYS.VERTICAL)) === 'true';
    }
    const speedSlider = document.getElementById('readerSpeedSlider');
    const speedLabel = document.getElementById('readerSpeedLabel');
    if (speedSlider) {
      // Reuse the main AUDIO_SPEED pref so deck-view + reading stay in sync.
      let saved = parseFloat(await (async () => {
        if (isCap() && window.Capacitor?.Plugins?.Preferences) {
          const r = await window.Capacitor.Plugins.Preferences.get({ key: 'AUDIO_SPEED' });
          return r.value;
        }
        return localStorage.getItem('AUDIO_SPEED');
      })());
      if (!Number.isFinite(saved) || saved <= 0) saved = 1;
      if (saved > 2) saved = 2; // slider max
      speedSlider.value = saved;
      if (speedLabel) speedLabel.textContent = saved.toFixed(2) + '×';
    }
    if (autoToggle) {
      const auto = await getPref(KEYS.AUTO_ADVANCE);
      autoToggle.checked = auto !== 'false';
    }
    // Audiobook + SRT pairing button labels — show paired filename if any.
    const deckNow = currentDeckName();
    const audioBtn = document.getElementById('readerPickAudiobookBtn');
    if (audioBtn) {
      const ab = deckNow ? await getAudiobookPairing(deckNow) : null;
      audioBtn.textContent = ab ? ab.name : 'Pick Audiobook';
    }
    const srtBtn = document.getElementById('readerPickSrtBtn');
    if (srtBtn) {
      const sr = deckNow ? await getSrtPairing(deckNow) : null;
      srtBtn.textContent = sr ? sr.name : 'Pick SRT';
    }
    if (hiInput) {
      const saved = (await getPref(KEYS.HIGHLIGHT)) || DEFAULT_HIGHLIGHT;
      hiInput.value = saved;
      // Wire preset swatches once.
      if (!modal.dataset.presetsWired) {
        modal.querySelectorAll('.hl-preset').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            const c = btn.getAttribute('data-color');
            hiInput.value = c;
            applyHighlightColor(c);
          });
        });
        hiInput.addEventListener('input', () => applyHighlightColor(hiInput.value));
        modal.dataset.presetsWired = '1';
      }
    }
  };

  // Live update from the slider oninput — applies immediately to current audio
  // but does NOT persist until Save is pressed.
  window.setReadingPlaybackRateLive = function (rate) {
    const label = document.getElementById('readerSpeedLabel');
    if (label) label.textContent = rate.toFixed(2) + '×';
    if (typeof window.setReadingPlaybackRate === 'function') {
      window.setReadingPlaybackRate(rate);
    }
  };

  window.closeReadingSettings = function () {
    document.getElementById('readingSettingsModal').style.display = 'none';
  };

  window.saveReadingSettings = async function () {
    const font = document.getElementById('readerFontSelect').value;
    const size = document.getElementById('readerFontSizeSlider').value;
    const verticalToggle = document.getElementById('readerVerticalToggle');
    const autoToggle = document.getElementById('readerAutoAdvanceToggle');
    const hiInput = document.getElementById('readerHighlightColor');
    const speedSlider = document.getElementById('readerSpeedSlider');
    const vertical = !!(verticalToggle && verticalToggle.checked);
    const auto = autoToggle ? !!autoToggle.checked : true;
    const hi = (hiInput && hiInput.value) || DEFAULT_HIGHLIGHT;
    await setPref(KEYS.FONT, font);
    await setPref(KEYS.FONT_SIZE, size);
    await setPref(KEYS.VERTICAL, vertical ? 'true' : 'false');
    await setPref(KEYS.AUTO_ADVANCE, auto ? 'true' : 'false');
    await setPref(KEYS.HIGHLIGHT, hi);
    if (speedSlider) {
      const r = parseFloat(speedSlider.value) || 1;
      await setPref('AUDIO_SPEED', String(r));
      if (typeof window.setReadingPlaybackRate === 'function') {
        window.setReadingPlaybackRate(r);
      }
    }
    document.documentElement.style.setProperty('--reader-font', font);
    document.documentElement.style.setProperty('--reader-font-size', size + 'rem');
    applyVertical(vertical);
    applyHighlightColor(hi);
    window.readingAutoAdvance = auto;
    if (lastMatchedIdx >= 0 && chunks[lastMatchedIdx]) {
      chunks[lastMatchedIdx].scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    window.closeReadingSettings();
  };

  applyFontPrefs();

  // Auto-restore reading mode if it was open when the app was last closed.
  // Wait briefly for the deck to be restored so syncReadingToCard has data.
  (async function maybeRestoreReadingMode() {
    try {
      const wasOpen = (await getPref(KEYS.MODE_OPEN)) === 'true';
      if (!wasOpen) return;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (Array.isArray(window.allNotes) && window.allNotes.length > 0) break;
        await new Promise(r => setTimeout(r, 200));
      }
      if (typeof window.openReadingMode === 'function') {
        rlog('Auto-restoring reading mode');
        window.openReadingMode();
      }
    } catch (e) {
      console.warn('Reading-mode restore failed:', e);
    }
  })();
})();
