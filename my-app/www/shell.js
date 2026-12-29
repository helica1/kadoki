// shell.js — Persistent app shell controller.
//
// Owns:
//   - mode tabs (Card / Read / Audio) routing into existing open*/close* APIs
//   - the unified session timer label in the header
//   - the timer menu (Hide / Reset / Stats)
//   - footer play button delegation
//   - chrome-hide on tap-on-content-margin
//
// Does NOT yet hide the legacy toolbars in the three modes — that's a
// follow-up cleanup once the shell is verified on device.

(function () {
  let currentMode = 'card';
  let timerPollHandle = null;
  let timerHidden = false;

  function el(id) { return document.getElementById(id); }

  // Light haptic tick for tactile UI (menu items, library swipe actions).
  // Fired on ACTIVATION (tap handlers), not touchstart, so scroll-starts
  // never tick. No-op when the plugin is missing (web/dev builds).
  window.kHaptic = function (style) {
    try { window.Capacitor?.Plugins?.Haptics?.impact({ style: style || 'LIGHT' }); } catch (_) {}
  };

  // Continuous mode (Preferences → Playback). When on, Card / Read / Audio
  // all track ONE playhead: audio never pauses on a mode switch and the
  // audio→card/read reentry dialog is suppressed — each mode just follows
  // the live audio position. Read synchronously (mode switches can run
  // before preferences.js has set the cached global) with a localStorage
  // fallback so the default is exactly today's behavior when unset.
  // Continuous mode is now the ONLY mode — always on. (Kept as a function so the
  // many existing call sites don't need to change; the non-continuous branches
  // they gate are now dead.)
  function isContinuousMode() { return true; }
  // Single writer for the flag — keeps localStorage, the cached global, and
  // the Preferences checkbox (if mounted) all in agreement, so the hamburger
  // quick-toggle and the Preferences checkbox never disagree.
  function setContinuousMode(on) {
    on = !!on;
    try { localStorage.setItem('CONTINUOUS_MODE_V1', on ? 'true' : 'false'); } catch (_) {}
    window._continuousMode = on;
    const cb = document.getElementById('continuousModeToggle');
    if (cb) cb.checked = on;
  }
  window.setContinuousMode = setContinuousMode;
  window.isContinuousMode = isContinuousMode;

  function fmtSec(total) {
    total = Math.floor(total);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    // Past an hour, drop seconds so the timer pill stays narrow (h:mm:ss
    // pushed the hamburger off-screen on small top bars).
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`;
  }

  // --------- Mode tab ----------

  function updateTabsUI(mode) {
    const tabs = document.querySelectorAll('#shellModeTabs .mode-tab');
    tabs.forEach(t => {
      if (t.dataset.mode === mode) t.dataset.active = '1';
      else delete t.dataset.active;
    });
    const play = el('shellPlayBtn');
    if (play) {
      play.classList.remove('mode-card', 'mode-read', 'mode-audio');
      play.classList.add('mode-' + mode);
    }
    // Body class so mode-specific chrome (e.g. card-mode bottom bar) can show.
    document.body.classList.remove('mode-card', 'mode-read', 'mode-audio');
    document.body.classList.add('mode-' + mode);
    // Broadcast so anything mode-color-aware (waveform, etc.) can repaint.
    try { window.dispatchEvent(new CustomEvent('shell:mode-change', { detail: { mode } })); } catch (e) {}
    // Persist so the next launch opens in the same mode.
    try { localStorage.setItem('LAST_MODE_V1', mode); } catch (e) {}
  }

  // ---------- Chrome hide-on-content-tap ----------

  let chromeHidden = false;
  function showChrome() {
    document.body.classList.remove('chrome-hidden');
    chromeHidden = false;
  }
  function hideChrome() {
    document.body.classList.add('chrome-hidden');
    chromeHidden = true;
  }
  function toggleChrome() {
    chromeHidden ? showChrome() : hideChrome();
  }
  window.shellToggleChrome = toggleChrome;
  window.shellShowChrome = showChrome;

  // Tap on a content area (anywhere outside the shell header + popups) toggles
  // chrome visibility. Skip if the tap was on an interactive element.
  //
  // IMPORTANT: use capture phase. Child elements (e.g. dict-frag spans in
  // subtitle text) call stopPropagation on touchend, so a bubble-phase
  // listener on document never sees those taps. Capture fires before child
  // bubble handlers, so it always sees the touch.
  function installChromeTapHandler() {
    let tStart = 0, x0 = 0, y0 = 0, moved = false, started = false;
    document.addEventListener('touchstart', (e) => {
      if (!e.touches?.[0]) return;
      started = true;
      tStart = Date.now();
      x0 = e.touches[0].clientX;
      y0 = e.touches[0].clientY;
      moved = false;
    }, { passive: true, capture: true });
    document.addEventListener('touchmove', (e) => {
      if (!e.touches?.[0]) return;
      if (Math.abs(e.touches[0].clientX - x0) > 10 || Math.abs(e.touches[0].clientY - y0) > 10) {
        moved = true;
      }
    }, { passive: true, capture: true });
    document.addEventListener('touchend', (e) => {
      if (!started) return;   // skip very first event if we haven't recorded a start
      if (moved) return;
      if (Date.now() - tStart > 350) return;
      // If a dict-popup outside-tap dismissed the popup in the same gesture,
      // the user's intent was "close the popup," not "toggle chrome." Skip.
      if (window._dictPopupDismissedTs && Date.now() - window._dictPopupDismissedTs < 500) return;
      const t = e.target;
      if (!t || !t.closest) return;
      // Skip shell + interactive + popups/modals.
      if (t.closest('#appHeader') ||
          t.closest('button, a, input, select, textarea, label[for]') ||
          t.closest('#dictPopup') ||
          t.closest('.shell-menu') ||
          t.closest('#preferencesModal') ||
          t.closest('#readingSettingsModal') ||
          t.closest('#readingStatsModal') ||
          t.closest('#audiobookReentryModal') ||
          // AI overlays: a tap inside them must NOT toggle the app chrome —
          // chrome-hidden flips a body class that relayouts the (hidden) paged
          // reader's huge vertical-rl canvas, which is multi-hundred-ms on
          // device. Every lookup/dismiss tap was paying that cost = the
          // "summary reading is laggy" bug.
          t.closest('#lookupNavBar') ||
          t.closest('#lookupNavShield') ||
          t.closest('#lookupLogOverlay') ||
          t.closest('.kai-modal') ||
          t.closest('#bookmarksOverlay') ||
          t.closest('#kchapterView') ||
          t.closest('#kcharsScreen') ||
          t.closest('#aiSummaryOverlay') ||
          t.closest('#kcharPopup') ||
          t.closest('#kperfOverlay')) return;
      if (t.closest('.reading-chunk')) return;
      if (t.closest('.dict-frag')) return;
      // Audio subtitle taps are dictionary lookups. The char spans are
      // pointer-events:none now (visionOS gaze-capsule fix), so the tap
      // target is the container/word wrapper and the .dict-frag check above
      // no longer catches them — without this, every lookup toggled chrome.
      if (t.closest('#audiobookCueText')) return;
      // Vision Pro, EVERY mode: no tap-anywhere chrome toggle at all — a
      // mis-aimed gaze pinch kept flipping the top bar. The transport
      // ornament's dedicated button owns show/hide there.
      if (window.KADOKI_VISION) return;
      // Reading mode owns its own content-area tap logic (chunks, margins,
      // bottom-bar toggle). Skip here so we don't double-fire. The paged
      // reader (and its Vision word-overlay layer) likewise.
      if (t.closest('#readingModeContent')) return;
      if (t.closest('#readingPagedView')) return;
      // Bottom progress bar + COPY pill have their own click handlers
      // (jump-to-position / copy-text). Don't steal those taps for chrome.
      if (t.closest('#progressBar') || t.closest('#cardCopyBtn')) return;
      // Otherwise: tap on empty content area → toggle chrome.
      toggleChrome();
    }, { passive: true, capture: true });
  }

  // macOS shell: mouse twin of the chrome tap handler (same skip-list), with
  // one addition — a click on EMPTY header area (between the controls) also
  // toggles, since desktop has no other gesture to hide the bar. The paged
  // reader is skipped: it owns its own click→chrome logic (setupMouse).
  function installChromeClickHandler() {
    if (!window.KADOKI_MAC) return;
    let x0 = 0, y0 = 0, t0 = 0;
    document.addEventListener('mousedown', (e) => {
      x0 = e.clientX; y0 = e.clientY; t0 = Date.now();
    }, { capture: true });
    document.addEventListener('click', (e) => {
      if (e.metaKey) return;
      if (Math.abs(e.clientX - x0) > 10 || Math.abs(e.clientY - y0) > 10) return;
      if (Date.now() - t0 > 350) return;
      if (window._dictPopupDismissedTs && Date.now() - window._dictPopupDismissedTs < 500) return;
      const t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('#appHeader')) {
        // Empty header area (not a control) → hide the chrome.
        if (t.closest('button, a, input, select, textarea, label')) return;
        toggleChrome();
        return;
      }
      if (t.closest('button, a, input, select, textarea, label[for]') ||
          t.closest('#dictPopup') ||
          t.closest('.shell-menu') ||
          t.closest('#preferencesModal') ||
          t.closest('#readingSettingsModal') ||
          t.closest('#readingStatsModal') ||
          t.closest('#audiobookReentryModal') ||
          t.closest('#lookupNavBar') ||
          t.closest('#lookupNavShield') ||
          t.closest('#lookupLogOverlay') ||
          t.closest('.kai-modal') ||
          t.closest('#bookmarksOverlay') ||
          t.closest('#kchapterView') ||
          t.closest('#kcharsScreen') ||
          t.closest('#aiSummaryOverlay') ||
          t.closest('#kcharPopup') ||
          t.closest('#kperfOverlay') ||
          t.closest('#libraryPage')) return;
      if (t.closest('.reading-chunk')) return;
      if (t.closest('.dict-frag')) return;
      if (t.closest('#audiobookCueText')) return;   // subtitle taps = lookups (frags are inert now)
      if (window.KADOKI_VISION && document.body.classList.contains('mode-audio')) return;
      if (t.closest('#readingModeContent')) return;
      if (t.closest('#readingPagedView')) return;
      if (t.closest('#progressBar') || t.closest('#cardCopyBtn')) return;
      // A click that's dismissing the open dict popup is not a chrome toggle.
      const _p = document.getElementById('dictPopup');
      if (_p && _p.style.display !== 'none') return;
      toggleChrome();
    }, { capture: true });
  }

  // Visual hint: tabs whose mode isn't "enabled" for the current title get a
  // data-empty="1" marker (theme.css fades them). Still tappable — the mode
  // view shows its own empty-state picker if attachments are missing.
  async function refreshTabAvailability() {
    const audioTab = document.querySelector('#shellModeTabs .mode-tab[data-mode="audio"]');
    const readTab  = document.querySelector('#shellModeTabs .mode-tab[data-mode="read"]');
    const cardTab  = document.querySelector('#shellModeTabs .mode-tab[data-mode="card"]');

    // Source of truth: the Title object's attachments. Falls back to the
    // legacy per-deck pref read only when no Title is active.
    let hasAudio = false, hasEpub = false, hasDeck = false, hasSrt = false, hasVideo = false;
    let source = 'none';
    let shown = null;   // the active title's tabs (titleStore.shownModes)
    const idsToCheck = [window._activeTitleId, window._editingTitleId].filter(Boolean);
    try {
      if (window.titleStore?.get) {
        for (const id of idsToCheck) {
          const t = await window.titleStore.get(id);
          if (!t) continue;
          if (!shown && id === window._activeTitleId && window.titleStore.shownModes) shown = window.titleStore.shownModes(t);
          if (t.attachments?.audiobook) hasAudio = true;
          if (t.attachments?.epub) hasEpub = true;
          if (t.attachments?.deck) hasDeck = true;
          if (t.attachments?.srt) hasSrt = true;
          try { const ab = t.attachments?.audiobook; if (ab && (ab.isVideo || /\.(mp4|m4v|mov|3gp|mkv)$/i.test(ab.name || ''))) hasVideo = true; } catch (_) {}
          source = 'title:' + id;
          if (hasAudio && hasEpub && hasDeck) break;
        }
      }
    } catch (e) {}

    // Legacy fallback: no Title resolved → consult per-deck prefs by
    // whatever name #deckName is showing.
    if (!hasAudio && !hasEpub) {
      const deckEl = el('deckName');
      const deck = (deckEl?.textContent || '')
        .replace(/\s*\((Tap to reopen|Auto-restoring\.\.\.)\)\s*$/i, '').trim();
      if (deck) {
        try {
          if (typeof window.getAudiobookPairingForDeck === 'function') {
            hasAudio = !!(await window.getAudiobookPairingForDeck(deck));
          }
          if (typeof window.getEpubPairingForDeck === 'function') {
            hasEpub = !!(await window.getEpubPairingForDeck(deck));
          }
          source = 'legacy:' + deck;
        } catch (e) {}
      }
    }

    // CARD mode is available when there's an Anki deck OR a synthetic
    // SRT-cards source (audiobook + SRT). When a Title resolved, trust its
    // attachments exclusively. Only when no Title is active (legacy / raw
    // deck) do we fall back to "are cards actually loaded in memory."
    const titleResolved = source.indexOf('title:') === 0;
    // Audio-only titles count as card-capable when on-device auto-
    // transcription is supported (auto-transcribe.js builds the cards).
    const autoSubs = !!(window.autoTranscribe && window.autoTranscribe.isSupportedSync && window.autoTranscribe.isSupportedSync());
    let hasCards = hasDeck || (hasAudio && (hasSrt || autoSubs));
    if (!titleResolved && !hasCards) {
      hasCards = !!(window.allNotes && window.allNotes.length > 0);
    }

    console.log('[shell] refreshTabAvailability source=' + source +
      ' hasAudio=' + hasAudio + ' hasEpub=' + hasEpub + ' hasCards=' + hasCards);
    // Title kind for the Card-tab chooser: a BOOK (epub/audio, not an Anki deck,
    // not a video) may route its Card tab to Vocabulary / Timeline / Library.
    window._activeTitleKind = hasDeck ? 'deck' : hasVideo ? 'video' : (hasEpub || hasAudio) ? 'book' : 'none';
    // stats.js: a book with an audiobook times READ mode by the playhead alone.
    window._activeTitleHasAudio = !!(titleResolved && hasAudio && !hasVideo && !hasDeck);
    setTimeout(updateCardTabLabel, 0);   // after the data-empty marks below
    const setEmpty = (tab, empty) => {
      if (!tab) return;
      if (empty) tab.dataset.empty = '1';
      else delete tab.dataset.empty;
    };
    setEmpty(audioTab, !hasAudio);
    setEmpty(readTab, !hasEpub);
    setEmpty(cardTab, !hasCards);
    // Only the title's own tabs (two at most by default; long-press the tabs
    // to choose). When the active title can't be resolved (launch, a title
    // still loading) the tabs stay as they are: resetting to all three here
    // undid the remembered tabs and showed CARD on a READ / AUDIO book.
    if (shown) {
      const setHidden = (tab, hidden) => {
        if (!tab) return;
        if (hidden) tab.dataset.hidden = '1';
        else delete tab.dataset.hidden;
      };
      setHidden(cardTab, !shown.includes('card'));
      setHidden(readTab, !shown.includes('read'));
      setHidden(audioTab, !shown.includes('audio'));
      setHidden(document.getElementById('kvVideoTab'), !shown.includes('audio'));
      // Remembered for the next launch (applied before the title has loaded).
      try { localStorage.setItem('SHOWN_TABS_V1', JSON.stringify(shown)); } catch (_) {}
    }

    // Play/pause button only makes sense when there's something to play — an
    // audiobook (read-along / audio mode) or cards (card audio). An EPUB-only
    // title has no transport at all, so hide the button entirely. (The timer
    // pill stays — it still tracks reading time.)
    const playBtn = document.getElementById('shellPlayBtn');
    if (playBtn) playBtn.style.display = (hasAudio || hasCards) ? '' : 'none';
  }

  // Launch: show the last title's tabs straight away, instead of all three
  // until the title has loaded (refreshTabAvailability then confirms them).
  try {
    const last = JSON.parse(localStorage.getItem('SHOWN_TABS_V1') || 'null');
    if (Array.isArray(last) && last.length) {
      for (const tab of document.querySelectorAll('#shellModeTabs .mode-tab[data-mode]')) {
        if (!last.includes(tab.dataset.mode)) tab.dataset.hidden = '1';
      }
    }
  } catch (_) {}

  // Long-press the mode tabs → choose which tabs this title shows (saved on
  // the title as `modes`; "Default" clears it back to titleStore.defaultModes).
  function wireTabChooser() {
    const bar = el('shellModeTabs');
    if (!bar || bar._kChooser) return;
    bar._kChooser = true;
    // Haptic at the threshold, sheet on release: opening under a finger that is
    // still down started a text selection in the sheet.
    bar.style.webkitUserSelect = 'none';
    bar.style.userSelect = 'none';
    let timer = 0, x0 = 0, y0 = 0, fired = false;
    const start = (x, y) => {
      clearTimeout(timer); fired = false; x0 = x; y0 = y;
      timer = setTimeout(() => { fired = true; try { window.kHaptic?.('MEDIUM'); } catch (_) {} }, 550);
    };
    const move = (x, y) => { if (Math.abs(x - x0) > 10 || Math.abs(y - y0) > 10) { clearTimeout(timer); fired = false; } };
    bar.addEventListener('touchstart', (e) => { const t = e.touches[0]; if (t) start(t.clientX, t.clientY); }, { passive: true });
    bar.addEventListener('touchmove', (e) => { const t = e.touches[0]; if (t) move(t.clientX, t.clientY); }, { passive: true });
    bar.addEventListener('touchend', (e) => {
      clearTimeout(timer);
      if (fired) { if (e.cancelable) e.preventDefault(); openTabChooser(); }
    }, { passive: false });
    bar.addEventListener('contextmenu', (e) => { e.preventDefault(); openTabChooser(); });
    // The long-press must not also switch modes on release.
    bar.addEventListener('click', (e) => { if (fired) { fired = false; e.stopPropagation(); e.preventDefault(); } }, true);
  }
  window.openTabChooser = () => openTabChooser();   // the native toolbar's long-press
  async function openTabChooser() {
    const id = window._activeTitleId;
    const ts = window.titleStore;
    if (!id || !ts || typeof window.libSheet !== 'function') return;
    const title = await ts.get(id);
    if (!title) return;
    const can = ts.enabledModes(title);
    const video = ts.isVideoTitle(title);
    const names = { card: tabText('nav.mode_card', 'CARD'), read: tabText('nav.mode_read', 'READ'), audio: video ? tabText('nav.mode_video', 'VIDEO') : tabText('nav.mode_audio', 'AUDIO') };
    const sh = window.libSheet(tabText('tabs.choose', 'Tabs for this title'));
    const render = async () => {
      const cur = await ts.get(id);
      const shown = ts.shownModes(cur);
      [...sh.box.querySelectorAll('.lib-sheet-opt')].forEach(b => b.remove());
      for (const m of ['card', 'read', 'audio']) {
        if (!can[m]) continue;
        const on = shown.includes(m);
        // The tab you are in stays: hiding it would mean switching modes under you.
        const here = document.body.classList.contains('mode-' + m);
        sh.box.appendChild(window.libOpt((on ? '✓ ' : '    ') + names[m], here ? tabText('tabs.current', 'current') : '', async () => {
          if (on && here) return;
          const next = on ? shown.filter(x => x !== m) : shown.concat(m);
          if (!next.length) return;   // at least one tab
          await ts.update(id, { modes: next });
          await refreshTabAvailability();
          render();
        }));
      }
      sh.box.appendChild(window.libOpt(tabText('tabs.default', 'Default'), ts.defaultModes(cur).filter(m => can[m]).map(m => names[m]).join(' · '), async () => {
        await ts.update(id, { modes: null });
        await refreshTabAvailability();
        render();
      }));
      const cancel = sh.box.querySelector('.lib-sheet-cancel');
      if (cancel) sh.box.appendChild(cancel);
    };
    await render();
    sh.finish();
  }
  function tabText(k, d) { return window.i18n ? window.i18n.t(k, d) : d; }

  // Authoritative "what mode is actually visible right now" — checks the DOM,
  // not just shell's internal state. Catches cases where reading or audiobook
  // was opened via a non-shell entry point (e.g., toolbar button).
  function inferActiveMode() {
    const ab = document.getElementById('audiobookModeView');
    if (ab && ab.style.display !== 'none') return 'audio';
    const rdPaged = document.getElementById('readingPagedView');
    // The paged view is display:flex always now; visibility is the show/hide toggle.
    if (rdPaged && rdPaged.style.display !== 'none' && rdPaged.style.visibility !== 'hidden') return 'read';
    const rd = document.getElementById('readingModeView');
    if (rd && rd.style.display !== 'none') return 'read';
    return 'card';
  }

  // True while a mode-switch is in flight. Tab taps that arrive during
  // this window are ignored so a double-tap can't race the first call
  // (which used to produce the "tap twice to switch" UX).
  let _switchInFlight = false;
  let _switchTid = null;   // title the running switch was started for
  // Generation counter so a tab tap during the audio-reentry dialog
  // can SUPERSEDE the prior switch's async block. Without this the
  // old block would resume after the dialog dismiss and override the
  // new tab's view flips — the user reported "tap audio while dialog
  // open shows read viewport instead of audio." Each setShellMode
  // bumps the counter; the async block captures the gen at start and
  // bails out if it no longer matches.
  let _switchGen = 0;

  // Short-circuit Read / Audio switches when the active title doesn't
  // have the corresponding attachment. Without this, tapping Read with
  // no EPUB opened the paged reader on an empty inner element (the
  // "blank reader" symptom) and tapping Audio with no audiobook
  // attached fired the "audiobook not paired" toast — both readable
  // as "the button is broken" rather than "this mode isn't available
  // for this title." Read tab availability comes from the data-empty
  // attribute that refreshTabAvailability already maintains.
  function _maybeRefuseSwitch(mode) {
    const tab = document.querySelector('#shellModeTabs .mode-tab[data-mode="' + mode + '"]');
    if (!tab || tab.dataset.empty !== '1') return false;
    if (mode === 'read') {
      try { window.showToast?.(window.i18n.t('menu.no_epub_attached', 'No EPUB attached to this title'), 2000); } catch (_) {}
      return true;
    }
    if (mode === 'audio') {
      try { window.showToast?.(window.i18n.t('menu.no_audiobook_attached', 'No audiobook attached to this title'), 2000); } catch (_) {}
      return true;
    }
    if (mode === 'card') {
      try { window.showToast?.(window.i18n.t('menu.no_cards', 'No cards in this title'), 2000); } catch (_) {}
      return true;
    }
    return false;
  }

  // ---------- Card tab for BOOK titles: press-and-hold chooser ----------
  // The user rarely uses card mode for books, so the tab can instead open
  // Vocabulary (Anki words → lookups → AI picks), Timeline & Scenes, or the
  // Library. Long-press the tab to choose; the choice persists (one setting
  // for all books). Decks and video keep card mode.
  const CARD_TAB_KEY = 'CARD_TAB_VIEW_V1';
  let _cardTabLongPressed = false;
  function cardTabView() {
    try { const v = localStorage.getItem(CARD_TAB_KEY); return (v === 'vocab' || v === 'timeline' || v === 'library') ? v : 'cards'; } catch (_) { return 'cards'; }
  }
  function cardTabIsBook() { return window._activeTitleKind === 'book'; }
  // Panes live BELOW the app header (z < 9000) so the mode tabs stay live:
  // tapping READ / AUDIO closes whatever pane is open and switches as usual.
  function closeCardTabPanes() {
    try { window.vocabView?.close?.(); } catch (_) {}
    try { if (document.getElementById('lookupNavBar')?.dataset.pane) window.lookupLog?.closeViewer?.(); } catch (_) {}
    try { document.querySelectorAll('#kchapterView').forEach((ov) => { if (typeof ov._kaiClose === 'function') ov._kaiClose(); else ov.remove(); }); } catch (_) {}
    // Library opened as a pane from the Card tab.
    try { const lp = document.getElementById('libraryPage'); if (lp && lp.classList.contains('library-pane') && lp.classList.contains('visible') && typeof closeLibrary === 'function') closeLibrary(); } catch (_) {}
    // Timeline & Scenes panel (ai-timeline openPanel; id reused from the bookmarks overlay).
    try { const tl = document.getElementById('bookmarksOverlay'); if (tl && tl.classList.contains('kai-ai-page')) { if (typeof tl._kaiDestroy === 'function') tl._kaiDestroy(); else tl.remove(); } } catch (_) {}
  }
  function markCardTabActive() {
    document.querySelectorAll('#shellModeTabs .mode-tab').forEach((t) => { if (t.dataset.mode === 'card') t.dataset.active = '1'; else delete t.dataset.active; });
  }
  function openCardTabView(v) {
    if (v === 'vocab') {
      closeCardTabPanes();
      try { window.vocabView?.open?.(); } catch (_) {}
      markCardTabActive();
      return;
    }
    if (v === 'timeline') {
      closeCardTabPanes();
      try {
        Promise.resolve(window.aiTimeline?.openPanel?.()).then(() => {
          // Dock the panel BELOW the header (z < 9000) so the mode tabs stay live.
          const ov = document.getElementById('bookmarksOverlay');
          if (ov && ov.classList.contains('kai-ai-page')) { ov.style.top = 'calc(env(safe-area-inset-top, 0px) + 48px)'; ov.style.zIndex = '8900'; ov.style.background = '#0b0b10'; ov.style.paddingTop = '6px'; }
          markCardTabActive();
        }).catch(() => {});
      } catch (_) {}
      return;
    }
    if (v === 'library')  { closeCardTabPanes(); try { if (typeof openLibrary === 'function') openLibrary({ pane: true }); } catch (_) {} markCardTabActive(); return; }
    if (typeof window.setShellMode === 'function') window.setShellMode('card');
  }
  (function installPaneCloseOnTabs() {
    const tabs = document.getElementById('shellModeTabs');
    if (!tabs) return;
    tabs.addEventListener('click', (e) => {
      const tab = e.target && e.target.closest ? e.target.closest('.mode-tab') : null;
      if (!tab || tab.dataset.mode === 'card') return;
      const tlOv = document.getElementById('bookmarksOverlay');
      const lp = document.getElementById('libraryPage');
      const hadPane = !!(document.getElementById('vocabPane') || document.getElementById('lookupNavBar')?.dataset.pane || document.getElementById('kchapterView') || (tlOv && tlOv.classList.contains('kai-ai-page')) || (lp && lp.classList.contains('library-pane') && lp.classList.contains('visible')));
      if (!hadPane) return;
      closeCardTabPanes();
      // Same-mode tap (the underlying mode already IS this tab): setShellMode
      // no-ops, so restore the tab highlight here.
      try { updateTabsUI(inferActiveMode()); } catch (_) {}
    }, true);
  })();
  window.onCardTabTap = function () {
    if (_cardTabLongPressed) { _cardTabLongPressed = false; return; }
    openCardTabView(cardTabIsBook() ? cardTabView() : 'cards');
  };
  function updateCardTabLabel() {
    const tab = document.querySelector('#shellModeTabs .mode-tab[data-mode="card"]');
    if (!tab) return;
    const v = cardTabIsBook() ? cardTabView() : 'cards';
    const T = (k, fb) => (window.i18n && window.i18n.t) ? window.i18n.t(k, fb) : fb;
    const labels = { cards: T('nav.mode_card', 'CARD'), vocab: T('ct.tab_vocab', 'VOCAB'), timeline: T('ct.tab_timeline', 'TIMELINE'), library: T('ct.tab_library', 'LIBRARY') };
    tab.textContent = labels[v] || labels.cards;
    if (v !== 'cards') delete tab.dataset.empty;   // the chosen view is always available
  }
  function openCardTabChooser() {
    const T = (k, fb) => (window.i18n && window.i18n.t) ? window.i18n.t(k, fb) : fb;
    const prev = document.getElementById('cardTabChooser'); if (prev) prev.remove();
    const cur = cardTabView();
    const ov = document.createElement('div');
    ov.id = 'cardTabChooser'; ov.className = 'kai-modal';
    ov.style.cssText = 'position:fixed;inset:0;z-index:99990;background:rgba(0,0,0,.5);display:flex;align-items:flex-end;justify-content:center;';
    const sheet = document.createElement('div');
    sheet.style.cssText = 'width:min(100%,520px);background:#141419;border:1px solid #2a2a33;border-bottom:0;border-radius:16px 16px 0 0;padding:14px 12px calc(env(safe-area-inset-bottom,0px) + 14px);display:flex;flex-direction:column;gap:8px;';
    const head = document.createElement('div');
    head.style.cssText = 'color:#9a9aa6;font-size:.76rem;letter-spacing:.06em;text-transform:uppercase;padding:0 6px 6px;';
    head.textContent = T('ct.title', 'This tab opens');
    sheet.appendChild(head);
    const opts = [
      ['cards',    T('ct.cards', 'Cards'),               T('ct.cards_sub', 'One card per subtitle line')],
      ['vocab',    T('ct.vocab', 'Vocabulary'),          T('ct.vocab_sub', 'Anki words, lookups and AI picks for this title')],
      ['timeline', T('ct.timeline', 'Timeline & Scenes'), T('ct.timeline_sub', 'Chapter summaries, characters, scenes')],
      ['library',  T('ct.library', 'Library'),           T('ct.library_sub', 'Switch titles')],
    ];
    for (const [v, label, sub] of opts) {
      const b = document.createElement('button');
      const on = v === cur;
      b.style.cssText = 'text-align:left;background:' + (on ? '#1d1830' : '#1a1a22') + ';border:1px solid ' + (on ? '#5a4a8a' : '#2a2a33') + ';border-radius:12px;padding:12px 14px;color:#eee;cursor:pointer;display:flex;align-items:center;gap:12px;';
      b.innerHTML = '<span style="flex:1;min-width:0;"><span style="display:block;font-weight:700;font-size:.98rem;"></span><span style="display:block;color:#8a8a96;font-size:.78rem;margin-top:2px;"></span></span><span style="flex:none;color:#cbbfee;font-size:1rem;">' + (on ? '✓' : '') + '</span>';
      b.querySelector('span > span').textContent = label;
      b.querySelectorAll('span > span')[1].textContent = sub;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        try { localStorage.setItem(CARD_TAB_KEY, v); } catch (_) {}
        try { window.kHaptic?.(); } catch (_) {}
        ov.remove();
        updateCardTabLabel();
        openCardTabView(v);
      });
      sheet.appendChild(b);
    }
    const hint = document.createElement('div');
    hint.style.cssText = 'color:#6a6a76;font-size:.72rem;text-align:center;padding-top:4px;';
    hint.textContent = T('ct.hint', 'Press and hold the tab to change this');
    sheet.appendChild(hint);
    ov.addEventListener('click', (e) => { if (e.target === ov) ov.remove(); });
    ov.appendChild(sheet);
    document.body.appendChild(ov);
  }
  (function installCardTabLongPress() {
    const tab = document.querySelector('#shellModeTabs .mode-tab[data-mode="card"]');
    if (!tab) return;
    let timer = null, x0 = 0, y0 = 0;
    const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
    tab.addEventListener('touchstart', (e) => {
      const t = e.touches[0]; if (!t) return;
      x0 = t.clientX; y0 = t.clientY;
      cancel();
      timer = setTimeout(() => {
        timer = null;
        if (!cardTabIsBook()) return;
        _cardTabLongPressed = true;
        try { window.kHaptic?.('MEDIUM'); } catch (_) {}
        openCardTabChooser();
      }, 500);
    }, { passive: true });
    tab.addEventListener('touchmove', (e) => {
      const t = e.touches[0];
      if (t && (Math.abs(t.clientX - x0) > 10 || Math.abs(t.clientY - y0) > 10)) cancel();
    }, { passive: true });
    tab.addEventListener('touchend', cancel, { passive: true });
    tab.addEventListener('touchcancel', cancel, { passive: true });
    tab.addEventListener('contextmenu', (e) => e.preventDefault());
    tab.style.webkitTouchCallout = 'none'; tab.style.webkitUserSelect = 'none'; tab.style.userSelect = 'none';
  })();

  window.setShellMode = function (mode, opts) {
    // Block USER switches into modes whose backing content isn't loaded.
    // Programmatic callers that just loaded the right content pass
    // {force:true} to skip the gate — at that instant the data-empty
    // attribute still reflects the PREVIOUS title (refreshTabAvailability
    // is async), so without the bypass the switch would wrongly refuse.
    const force = !!(opts && opts.force);
    if (!force && (mode === 'read' || mode === 'audio' || mode === 'card') &&
        _maybeRefuseSwitch(mode)) return;
    // If the audio→other reentry modal is up, treat a tab tap as
    // "dismiss without changing position" AND supersede the prior
    // switch's async block (its closeAudio/openRead steps would
    // otherwise undo this new switch). Also set a flag so the NEXT
    // openAudiobookMode (if user is heading back to audio) RESUMES
    // playback from where it was paused rather than restarting from
    // the card/cursor position — user explicitly didn't choose a
    // position, so audio should continue where it left off.
    const reentry = document.getElementById('audiobookReentryModal');
    if (reentry && reentry.style.display === 'flex' &&
        typeof window.reentryChoose === 'function') {
      _switchGen++;  // invalidate the prior switch's async tail
      // Pass unresolved:true so the divergence flag stays set —
      // the next mode switch into card/read re-shows the dialog in
      // the appropriate target-mode flavor (Card Number vs Reading
      // Position) until the user explicitly picks a button.
      try { window.reentryChoose('cursor', { unresolved: true }); } catch (_) {}
      _switchInFlight = false;
      window._reentryDismissedByTab = true;
    }
    if (_switchInFlight) {
      if (!(opts && opts.titleOpen) || _switchTid === (window._activeTitleId || null)) return;
      // A title open always wins: dropping it left the previous title's mode
      // (and audio) running under the new one.
      _switchGen++;
      _switchInFlight = false;
    }
    currentMode = inferActiveMode();
    if (mode === currentMode) {
      // Same mode — normally a no-op. BUT a TITLE OPEN can swap the underlying
      // content while the mode stays the same: opening title B while already
      // in read mode on title A would otherwise keep showing A's EPUB (the
      // open function never re-runs). Re-invoke just the target mode's
      // open/load so it picks up the new active title. No close/visibility
      // flip — the view is already correct, only its content is stale. Card
      // content is loaded by the caller (loadDeckFromLibrary /
      // loadTitleAsSrtCards), so only read/audio need this.
      if (opts && opts.titleOpen) {
        if (mode === 'read' && typeof window.openReadingMode === 'function') {
          try { window.openReadingMode(); } catch (e) {}
        } else if (mode === 'audio' && typeof window.openAudiobookMode === 'function') {
          try { window.openAudiobookMode(); } catch (e) {}
        } else if (mode === 'card' && typeof window.ensureCardRenderedForActiveTitle === 'function') {
          // Card content is normally rendered by the loader, but force a flush in
          // case the prior title's card is still showing (stale-card-on-switch fix).
          try { window.ensureCardRenderedForActiveTitle(); } catch (e) {}
        }
      }
      return;
    }
    _switchInFlight = true;
    _switchTid = window._activeTitleId || null;
    _switchGen++;
    const myGen = _switchGen;

    // History: record the spot you're LEAVING (any mode → any mode: read, card,
    // OR audio) so you can jump back via the History menu / after the playhead
    // runs ahead. Capture NOW (before the view teardown below, while the outgoing
    // view is still laid out); skip title-opens/restores (no prior in-session
    // spot). Throttled + dedup'd inside captureCurrent.
    if (currentMode && currentMode !== mode && !(opts && opts.titleOpen) &&
        window.bookmarks && window.bookmarks.captureCurrent) {
      try { window.bookmarks.captureCurrent({ mode: currentMode }); } catch (_) {}
    }

    // Leaving READ: flush the read place NOW, while the reader is still the
    // visible view. The paged reader's own leave-flush (shell:mode-change
    // listener) and background-flush (visibilitychange) both gate on the view
    // being visible — and the flip below hides it before either runs, so
    // without this call the last page-turn/cue was silently dropped on every
    // read→card/audio switch and on the background→audio auto-switch.
    if (currentMode === 'read' && mode !== 'read') {
      try { window.flushReadPosition?.(); } catch (_) {}
    }

    // === SYNCHRONOUS visibility flip ===
    // Flip views + tab UI THIS frame, before any await. That makes tab
    // taps feel instant: the user sees the new tab go active and the
    // new view appear immediately, even if mode-open setup hasn't
    // finished yet. The async setup runs in the background.
    //
    // CRITICAL: for read mode, show the PAGED reader view, not the
    // legacy #readingModeView. The legacy reader is deprecated but its
    // DOM element still exists. Previously this code unhid it briefly
    // before openReadingMode (paged) hid it again — visible behind the
    // audio→read modal as a "faint legacy reader" the user reported.
    // Hide the legacy view defensively each switch.
    const legacyReaderView = document.getElementById('readingModeView');
    if (legacyReaderView) legacyReaderView.style.display = 'none';
    if (mode === 'read') {
      // Cover the reader BEFORE revealing it so the entry load + scroll-to-
      // position happen behind an opaque panel — no visible scroll on entry.
      try { window.showReaderCover && window.showReaderCover(); } catch (_) {}
      const pv = document.getElementById('readingPagedView');
      // Reveal via visibility (display stays flex) so the vertical-rl layout is
      // NOT re-run on every read-entry — the Android mode-switch "settling" lag.
      if (pv) { pv.style.display = 'flex'; pv.style.visibility = 'visible'; pv.style.pointerEvents = 'auto'; }
    } else if (mode === 'audio') {
      const av = document.getElementById('audiobookModeView');
      if (av) av.style.display = 'flex';
    }
    if (currentMode === 'audio') {
      const av = document.getElementById('audiobookModeView');
      if (av && mode !== 'audio') av.style.display = 'none';
    } else if (currentMode === 'read') {
      const pv = document.getElementById('readingPagedView');
      // Hide via visibility (KEEP layout) so returning to read is a reveal, not a
      // full vertical-rl re-layout.
      if (pv && mode !== 'read') { pv.style.visibility = 'hidden'; pv.style.pointerEvents = 'none'; }
    }
    const prevMode = currentMode;
    currentMode = mode;
    updateTabsUI(mode);
    // Remember this mode PER-TITLE so opening the title (or restoring it on
    // launch) reopens in the mode the user last left it in. Only on a real
    // switch (we're past the same-mode early return above), never on refresh
    // ticks. localStorage LAST_MODE_V1 (in updateTabsUI) stays as the global
    // fallback for the very first launch before any title has a stored mode.
    try {
      // autoSwitch (background→audio handoff): keep the DURABLE per-title mode
      // at the user's real read/card mode, so a process death while
      // backgrounded restores them where they actually were — the auto-switch
      // is a transient playback arrangement, not a user choice.
      if (!(opts && opts.autoSwitch) && window._activeTitleId && window.titleStore?.setMode) {
        window.titleStore.setMode(window._activeTitleId, mode);
      }
    } catch (_) {}

    // Save the reader cursor BEFORE audio mode takes over and starts
    // auto-scrolling the reader along with playback. The audio→read
    // reentry modal uses this saved value as the "prior reading
    // position" so the two displayed positions actually differ —
    // without this capture, both ended up identical because
    // lastMatchedIdx had advanced with audio-driven setActive calls.
    //
    // Capture on ANY transition INTO audio so the next return-from-audio has a
    // meaningful prior read position. Snapshot the PAGED read CUE cursor (the
    // line the user actually read) — NOT the legacy lastMatchedIdx, which the
    // active paged reader never advances (it was stale, so "return to prior
    // reading position" landed at an old spot). The reentry dialog reads the
    // live paged cursor first and uses this as the fallback; both are CUE indices.
    if (mode === 'audio' && prevMode !== 'audio') {
      try {
        const rc = (typeof window._pagedReadCueIdx === 'function') ? window._pagedReadCueIdx() : -1;
        if (Number.isFinite(rc) && rc >= 0) {
          window._priorReaderCursorIdx = rc;
          window._priorReaderCursorAtMs = Date.now();
        }
        // Card-mode snapshot for SRT-cards titles where the modal
        // shows card numbers instead of character positions.
        const ci = window.currentCardIndex;
        if (Number.isFinite(ci) && ci >= 0) {
          window._priorCardIdx = ci;
          window._priorCardIdxAtMs = Date.now();
          console.log('[shell] saved _priorCardIdx=' + ci + ' (display ' + (ci+1) + ')' +
                      ' from prevMode=' + prevMode);
        }
      } catch (_) {}
    }

    // === ASYNCHRONOUS setup (background) ===
    // Run open/close + position sync without blocking the switch. Errors
    // here only affect mode-specific behavior, not the visible state.
    //
    // Generation check after each await: if a tab tap during the
    // reentry dialog superseded this switch, _switchGen has advanced
    // past myGen and we bail out — the new switch's async block owns
    // the view-flip + position-sync from this point on.
    (async () => {
      try {
        // Reentry dialog appears ONLY on audio→card/read AND only
        // when audio is AHEAD of the card/reader cursor. Rationale
        // (per user clarification):
        //   - card and read share one logical cursor — they're
        //     always in sync. Transitioning between them never
        //     needs a "where to go" dialog.
        //   - audio is a separate, optional cursor that can run
        //     ahead of the user's position. The user might let
        //     audio play past where they read; coming back to
        //     read/card, they want to know "audio went further,
        //     do you want to follow?"
        //   - audio behind (user seeked back to review): no dialog.
        //     The user explicitly didn't want to be there; don't
        //     pester them about it.
        // Trigger the reentry dialog when:
        //   - Coming from audio mode (classic case), OR
        //   - The unresolved-divergence flag is set because the user
        //     dismissed a prior dialog via tab tap without picking
        //     a button. The flag persists across mode switches
        //     until they explicitly choose; the dialog re-appears
        //     in the target mode's flavor each time.
        // Suppress on a TITLE OPEN / launch-restore (opts.titleOpen): a fresh
        // title has no audio↔cursor divergence, so the "prior card N vs new
        // card M" dialog must never appear there — it was comparing the
        // previous title's stale position. The dialog is only for in-session
        // audio→card/read transitions.
        // Continuous mode: all three views track ONE playhead and audio
        // never pauses on a switch — so the reentry dialog is suppressed and
        // each target mode simply follows the live audio position. Mirror the
        // playing state into audioAutoAdvance so CARD mode advances with the
        // playhead (read mode already follows via the position listener).
        const continuous = isContinuousMode();
        if (continuous && window._bgPlaying) window.audioAutoAdvance = true;
        const triggerDialog = !continuous &&
                              !(opts && opts.titleOpen) &&
                              (mode === 'card' || mode === 'read') &&
                              (prevMode === 'audio' || window._audioPositionUnresolved);
        if (triggerDialog) {
          try {
            const bg = window.Capacitor?.Plugins?.BackgroundAudio;
            if (bg?.pause && window._bgPlaying) await bg.pause();
          } catch (_) {}
          if (typeof window.maybeShowAudioReentryDialog === 'function') {
            try { await window.maybeShowAudioReentryDialog(mode); } catch (e) {}
          }
          if (myGen !== _switchGen) return;
        }
        if (prevMode === 'audio' && typeof window.closeAudiobookMode === 'function') {
          await window.closeAudiobookMode({ keepPlaying: continuous });
          if (myGen !== _switchGen) return;
        } else if (prevMode === 'read' && typeof window.closeReadingMode === 'function') {
          await window.closeReadingMode();
          if (myGen !== _switchGen) return;
        }
        if (mode === 'audio' && typeof window.openAudiobookMode === 'function') {
          // resumeOnly: continue from wherever the BG plugin is paused/playing
          // instead of seeking back to the card/cursor position. True when (a)
          // the prior reentry dialog was dismissed by a tab tap (one-shot flag),
          // OR (b) the CALLER asked for it explicitly via opts.resumeOnly — the
          // lock-screen "play" path needs this so it attaches to the audio the
          // native side ALREADY resumed instead of restarting it (double-play).
          // Continuous mode with audio already playing also resumes in place
          // so entering audio never rewinds the playhead to the cue's start.
          const resumeOnly = !!window._reentryDismissedByTab || !!(opts && opts.resumeOnly) ||
                             (continuous && !!window._bgPlaying && !(opts && opts.launchRestore));   // a restore always goes through native's play(), which may take over the live player
          // On a COLD RESTORE / title-open (opts.titleOpen), the prior mode is
          // just the boot default ('card'), so seekToCurrentPosition would seek
          // to the READ cursor and rewind the audiobook back to your reading
          // spot — losing where you were actually listening. A restore must
          // instead resume the SAVED audio playhead (startMs falls through to
          // getAudiobookLastPosition when seekToCurrentPosition is false).
          const isRestore = !!(opts && opts.titleOpen);
          await window.openAudiobookMode({
            seekToCurrentPosition: (prevMode === 'card' || prevMode === 'read') && !resumeOnly && !isRestore,
            resumeOnly,
            // background→audio handoff: openAudiobookMode must not issue any
            // transport call that could disturb the already-playing audio.
            autoSwitch: !!(opts && opts.autoSwitch),
            // Boot restore only (not a library title tap): native may load paused.
            launchRestore: !!(opts && opts.launchRestore)
          });
          window._reentryDismissedByTab = false;
        } else if (mode === 'read' && typeof window.openReadingMode === 'function') {
          // Continuous mode: open the reader on the LIVE native playhead so it
          // is already aligned with the narration (the position listener keeps
          // it synced from there). The time, not _lastAudioCueIdx: that shared
          // cursor is overwritten by card renders and reader scrolling without
          // moving the audio, and once sent an audio→read switch to a stale
          // mid-book card while the book was playing near its end. The reader
          // turns the time into a cue against its own cue list.
          if (continuous && prevMode === 'audio' && !window._positionSaveBlocked?.()) {
            try {
              const bg = window.Capacitor?.Plugins?.BackgroundAudio;
              const s = bg?.getState ? await bg.getState() : null;
              const ms = Number(s?.positionMs);
              if (s && (s.playing || s.ready) && Number.isFinite(ms) && ms > 0) window._reentryAudioJumpMs = ms;
            } catch (_) {}
          }
          // CARD → READ: signal the reader to land the green EXACTLY on the card's
          // line. centerOnActiveCard resolves the card's chunk for BOTH SRT-cards
          // (cue-map) AND deck-cards (text search); without this signal,
          // ensureGreenOnEnter(bmCue = the sparse-collapsed BOOKMARK cue, 1-2 lines
          // off the card) runs after it and overwrites + fights it (the card↔read
          // drift + oscillation). NOT set on titleOpen (handled above, untouched),
          // so a plain title-open still lands on the M1 bookmark.
          // NOT on a title-open/boot restore: prevMode is just the boot default
          // ('card') there, and currentCardIndex may still be the PREVIOUS
          // title's — this signal would bypass the M1 bookmark restore.
          if (prevMode === 'card' && !(opts && opts.titleOpen) &&
              Number.isFinite(window.currentCardIndex) && window.currentCardIndex >= 0) {
            window._reentryCardCueIdx = window.currentCardIndex;
          }
          await window.openReadingMode();
        } else if (mode === 'card' && !(opts && opts.titleOpen) && (prevMode === 'read' ||
                   (continuous && prevMode === 'audio'))) {
          // read → card: re-sync the card index to the reader cursor
          // (read and card share the same logical position). For
          // audio → card we normally DON'T sync — the reentry dialog
          // handles "follow audio" vs "stay". In CONTINUOUS mode there
          // is no dialog, so audio → card snaps the card to the live
          // playhead instead (syncCardToCurrentCue reads abCurrentCueIdx).
          // NOT on a titleOpen: prevMode is meaningless there and the engine
          // cue cursor may still be the PREVIOUS title's — the title's own
          // restore (autoRestoreFromTitles) owns the card index.
          if (typeof window.syncCardToCurrentCue === 'function') window.syncCardToCurrentCue(prevMode);
        }
        // Entering card mode: guarantee the card view reflects the ACTIVE title.
        // syncCardToCurrentCue / the reentry dialog only re-render when the card
        // INDEX changes, so a title switch where the new index coincides with the
        // old one would otherwise leave the previous book's card on screen.
        if (mode === 'card' && typeof window.ensureCardRenderedForActiveTitle === 'function') {
          try { window.ensureCardRenderedForActiveTitle(); } catch (e) {}
        }
      } finally {
        if (myGen === _switchGen) _switchInFlight = false;
      }
    })();
  };

  // --------- Timer (reads state from reading-mode.js via window.getReadingTimerState) ----------

  function pullTimerState() {
    if (typeof window.getReadingTimerState !== 'function') return null;
    try { return window.getReadingTimerState(); } catch (e) { return null; }
  }

  function refreshTimerLabel() {
    const lbl = el('shellTimerLabel');
    if (!lbl) return;
    const state = pullTimerState();
    if (!state) { lbl.textContent = '0:00'; lbl.classList.add('paused'); return; }
    lbl.textContent = fmtSec(state.totalSec);
    lbl.classList.toggle('paused', !state.running);
  }

  function startTimerPoll() {
    if (timerPollHandle) return;
    refreshTimerLabel();
    // document.hidden gate (here and on the other shell tickers below): these
    // intervals only repaint chrome nobody can see while the screen is off /
    // app is backgrounded — yet they kept waking the JS thread for the whole
    // background listen (battery audit 2026-06-10). Each self-heals on its
    // first foreground tick.
    timerPollHandle = setInterval(() => { if (!document.hidden) refreshTimerLabel(); }, 1000);
  }

  // Tap the timer pill = pause / unpause the current mode's timer. Debounced
  // because the pill has BOTH an inline onclick and a JS-attached click
  // listener (Android WebView reliability) — without the guard a single tap
  // would toggle twice and cancel out.
  let _shellTimerFiring = false;
  window.shellToggleTimer = function (ev) {
    try { ev?.stopPropagation?.(); } catch (_) {}
    if (_shellTimerFiring) return;
    _shellTimerFiring = true;
    setTimeout(() => { _shellTimerFiring = false; }, 300);
    if (typeof window.toggleReadingTimer === 'function') window.toggleReadingTimer();
    refreshTimerLabel();
  };

  // --------- Timer menu (legacy; tap now toggles, Stats moved to ⋯) ----------

  function dismissShellMenu() {
    const m = document.getElementById('shellFloatingMenu');
    if (m) m.remove();
  }

  window.openShellTimerMenu = function (ev) {
    ev?.stopPropagation();
    dismissShellMenu();
    const menu = document.createElement('div');
    menu.id = 'shellFloatingMenu';
    menu.className = 'shell-menu';

    // Scroll-drag guard: the menu can overflow and scroll (landscape), and
    // items fire on raw touchend — don't fire when the touch was a scroll.
    let _menuTouchY0 = 0, _menuScrolled = false;
    menu.addEventListener('touchstart', (e) => {
      _menuTouchY0 = e.touches?.[0]?.clientY ?? 0; _menuScrolled = false;
    }, { passive: true });
    menu.addEventListener('touchmove', (e) => {
      const y = e.touches?.[0]?.clientY;
      if (y != null && Math.abs(y - _menuTouchY0) > 10) _menuScrolled = true;
    }, { passive: true });

    const mkItem = (label, fn) => {
      const b = document.createElement('button');
      b.className = 'menu-item';
      b.textContent = label;
      // Fire on BOTH touchend (with preventDefault to suppress the synthetic
      // click) AND click (desktop / fallback). On Android WebView the
      // synthetic click after touchend sometimes never arrives — explicit
      // touchend ensures the action runs.
      let firing = false;
      const fire = (e) => {
        if (e.type === 'touchend' && _menuScrolled) return;   // was a scroll, not a tap
        if (firing) return;
        firing = true;
        try { e.stopPropagation(); } catch (_) {}
        try { if (e.cancelable) e.preventDefault(); } catch (_) {}
        try { window.kHaptic(); } catch (_) {}
        console.log('[shell-menu] item:', label);
        dismissShellMenu();
        try { fn(); } catch (err) { console.warn('menu action:', err); }
        setTimeout(() => { firing = false; }, 600);
      };
      b.addEventListener('click', fire);
      b.addEventListener('touchend', fire, { passive: false });
      return b;
    };

    const state = pullTimerState();
    const running = state && state.running;
    // Trimmed: removed Hide/Show timer (no way to recover once hidden was
    // confusing) and Reset timer (moved into the Stats popup so it can't
    // be tapped by mistake).
    const mkDivider = () => {
      const d = document.createElement('div');
      d.className = 'menu-divider';
      d.style.cssText = 'height:1px;background:#2a2a2a;margin:6px 8px;pointer-events:none;';
      return d;
    };
    menu.appendChild(mkItem(running ? window.i18n.t('menu.pause_timer', 'Pause Timer') : window.i18n.t('menu.start_timer', 'Start Timer'), () => {
      if (typeof window.toggleReadingTimer === 'function') window.toggleReadingTimer();
      refreshTimerLabel();
    }));
    menu.appendChild(mkDivider());
    menu.appendChild(mkItem(window.i18n.t('menu.stats', 'Stats…'), () => {
      if (typeof window.openReadingStats === 'function') window.openReadingStats();
    }));

    document.body.appendChild(menu);
    // Position near the trigger.
    const trigger = ev?.currentTarget || el('shellTimerMenuBtn');
    const tr = trigger?.getBoundingClientRect?.();
    const rect = menu.getBoundingClientRect();
    let left = tr ? tr.right - rect.width : window.innerWidth - rect.width - 8;
    let top  = tr ? tr.bottom + 4 : 56;
    left = Math.max(8, Math.min(left, window.innerWidth - rect.width - 8));
    top  = Math.max(56, Math.min(top, window.innerHeight - rect.height - 8));
    menu.style.left = left + 'px';
    menu.style.top  = top + 'px';

    setTimeout(() => {
      const dismiss = (e) => {
        // Self-clean when OUR menu is already gone (closed by an item fire or
        // a programmatic dismiss): without this the stale listener closes the
        // NEXT menu on its first touch — even touches INSIDE it — which made
        // the menu impossible to scroll.
        if (!menu.isConnected) {
          document.removeEventListener('touchstart', dismiss, true);
          document.removeEventListener('mousedown', dismiss, true);
          return;
        }
        if (menu.contains(e.target)) return;
        dismissShellMenu();
        document.removeEventListener('touchstart', dismiss, true);
        document.removeEventListener('mousedown', dismiss, true);
      };
      document.addEventListener('touchstart', dismiss, true);
      document.addEventListener('mousedown', dismiss, true);
    }, 0);
  };

  // --------- Play button ----------
  //
  // Two click handlers (inline onclick + JS-attached) BOTH fire on the same
  // tap → toggle then untoggle → looks like nothing happened. Debounce.
  let _shellPlayFiring = false;
  // Optimistic-state pin. When the user taps PLAY/PAUSE we predict
  // the post-toggle state and flip the label immediately. But audio
  // start-up (especially the FIRST play, before the source is loaded)
  // can take 200-800 ms, during which refreshShellPlayLabel reads
  // the "still not playing" actual state and would revert the label
  // — producing the PLAY → PAUSE → PLAY → PAUSE flicker on first
  // press. While `_shellPlayOptimistic.until` hasn't expired we hold
  // the predicted state and ignore disagreeing refreshes. Once the
  // actual state matches the prediction (audio finally started), we
  // clear the pin so subsequent refreshes flow normally.
  let _shellPlayOptimistic = null;
  // 2 s should cover even slow first-play audio prepare. After that
  // the actual state takes over so a genuinely-failed play eventually
  // reverts.
  const SHELL_PLAY_OPTIMISTIC_MS = 2000;

  // -------- Two-finger horizontal swipe → cycle modes (card → read → audio) --
  // Circular both directions; coarser threshold than one-finger gestures since
  // two-finger swipes are less precise. Fires once per gesture (latched).
  (function installTwoFingerModeSwitch() {
    const ORDER = ['card', 'read', 'audio'];
    const curMode = () => document.body.classList.contains('mode-audio') ? 'audio'
                        : document.body.classList.contains('mode-read')  ? 'read' : 'card';
    const cycle = (dir) => {
      const i = ORDER.indexOf(curMode());
      const next = ORDER[(i + dir + ORDER.length) % ORDER.length];
      if (typeof window.setShellMode === 'function') { try { window.setShellMode(next); } catch (_) {} }
    };
    let sx = 0, sy = 0, active = false, fired = false;
    const cx = (t) => (t[0].clientX + t[1].clientX) / 2;
    const cy = (t) => (t[0].clientY + t[1].clientY) / 2;
    document.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) { active = true; fired = false; sx = cx(e.touches); sy = cy(e.touches); }
      else if (e.touches.length > 2) { active = false; }
    }, { passive: true, capture: true });
    document.addEventListener('touchmove', (e) => {
      if (!active || fired || e.touches.length !== 2) return;
      const dx = cx(e.touches) - sx, dy = cy(e.touches) - sy;
      if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        fired = true;
        cycle(dx < 0 ? 1 : -1);   // swipe LEFT → next mode, RIGHT → previous
      }
    }, { passive: true, capture: true });
    document.addEventListener('touchend', (e) => { if (e.touches.length < 2) active = false; }, { passive: true, capture: true });
  })();

  window.shellTogglePlay = function () {
    if (_shellPlayFiring) return;
    _shellPlayFiring = true;
    setTimeout(() => { _shellPlayFiring = false; }, 300);

    // Optimistic label flip: compute the predicted post-toggle state
    // and update the button NOW, before firing the async toggle. The
    // 800 ms refresh interval and the bg state listener correct it
    // back if the actual playback disagrees (e.g., play failed
    // silently). Without this the label lagged the action by ~50 ms
    // because refreshShellPlayLabel waits on bg.getState() / the
    // listener to roundtrip — the audio itself responds instantly,
    // but the user perceived "press → wait → label updates" as the
    // play button being laggy.
    const btn = el('shellPlayBtn');

    if (currentMode === 'audio') {
      // From the live state (kept by the native 'state' event), not the
      // label's 800 ms copy: after a swipe-to-play the copy still said
      // paused, so a tap predicted PLAY while the toggle actually paused.
      const pinned = _shellPlayOptimistic && Date.now() <= _shellPlayOptimistic.until;
      const willPlay = !(pinned ? _shellPlayOptimistic.playing : !!window._bgPlaying);
      window._lastBgPlaying = willPlay;
      _shellPlayOptimistic = { playing: willPlay, until: Date.now() + SHELL_PLAY_OPTIMISTIC_MS };
      if (btn) setPlayBtnState(btn, willPlay);
      // Freeze/resume the waveform cursor SYNCHRONOUSLY (like swipe-down) so it
      // doesn't lag waiting on the native 'state' round-trip.
      try { window.waveform?.setPlaying?.(willPlay); } catch (_) {}
      if (typeof window.audiobookTogglePlay === 'function') window.audiobookTogglePlay();
      return;
    }
    // Card + Read modes: PLAY = "play and auto-advance through cards".
    // PAUSE = stop continuous play AND disable auto-advance.
    const wasPlaying = typeof window.isReadingPlaying === 'function' && window.isReadingPlaying();
    const willPlay = !wasPlaying;
    _shellPlayOptimistic = { playing: willPlay, until: Date.now() + SHELL_PLAY_OPTIMISTIC_MS };
    if (btn) setPlayBtnState(btn, willPlay);
    // Freeze/resume the waveform cursor SYNCHRONOUSLY (matches swipe-down) so the
    // card-mode playhead reacts instantly instead of lagging on the native
    // 'state' round-trip.
    try { window.waveform?.setPlaying?.(willPlay); } catch (_) {}
    window.audioAutoAdvance = willPlay;
    if (typeof window.toggleReadingPlayback === 'function') window.toggleReadingPlayback();
  };

  function setPlayBtnState(btn, playing) {
    const playSvg = btn.querySelector('svg[data-role="play"]');
    const pauseSvg = btn.querySelector('svg[data-role="pause"]');
    if (!playSvg || !pauseSvg) { btn.textContent = playing ? 'PAUSE' : 'PLAY'; return; }
    playSvg.style.display  = playing ? 'none' : 'block';
    pauseSvg.style.display = playing ? 'block' : 'none';
  }

  // Helper: decide whether to honor an actual-state report given the
  // current optimistic pin. Returns true if the caller should apply
  // the actual state; false if the pin is still active and disagrees
  // (caller should leave the label alone).
  function _shouldApplyActualState(actualPlaying) {
    if (!_shellPlayOptimistic) return true;
    if (Date.now() > _shellPlayOptimistic.until) {
      _shellPlayOptimistic = null; // grace expired
      return true;
    }
    if (actualPlaying === _shellPlayOptimistic.playing) {
      // Actual state caught up — clear pin and let normal flow resume.
      _shellPlayOptimistic = null;
      return true;
    }
    // Within grace window and actual disagrees with prediction —
    // keep the optimistic label.
    return false;
  }

  function refreshShellPlayLabel() {
    const btn = el('shellPlayBtn');
    if (!btn) return;
    if (currentMode === 'audio') {
      // Read the cached play state kept fresh by the bg 'state' event listener
      // (app.js:3994 sets window._bgPlaying on every play/pause) instead of a
      // bg.getState() native bridge round-trip every 800ms while in audio mode
      // (incl. while paused/idle) — the event is authoritative, the poll was
      // redundant native IPC.
      const actual = !!window._bgPlaying;
      if (!_shouldApplyActualState(actual)) return;
      if (window._lastBgPlaying !== actual) {
        window._lastBgPlaying = actual;
        setPlayBtnState(btn, actual);
      }
      return;
    }
    const playing = typeof window.isReadingPlaying === 'function' && window.isReadingPlaying();
    if (!_shouldApplyActualState(playing)) return;
    setPlayBtnState(btn, playing);
  }

  // --------- MORE menu (preferences, library, etc.) ----------

  // Small chooser popup for grouped menu rows (Print group, Sync group).
  // kai-modal class = the generic modal marker: blocks background swipe
  // gestures (app.js inModal) and hides the visionOS video plane while open.
  function openShellSubMenu(title, items) {
    try { document.getElementById('shellSubMenu')?.remove(); } catch (_) {}
    if (!items || !items.length) return;
    const ov = document.createElement('div');
    ov.id = 'shellSubMenu';
    ov.className = 'kai-modal';
    ov.style.cssText = 'position:fixed;inset:0;z-index:10050;background:rgba(0,0,0,.45);' +
      'display:flex;align-items:center;justify-content:center;';
    const card = document.createElement('div');
    card.style.cssText = 'min-width:250px;max-width:86vw;background:#181818;border:1px solid #2e2e2e;' +
      'border-radius:16px;padding:10px 8px 8px;box-shadow:0 18px 50px rgba(0,0,0,.55);';
    const head = document.createElement('div');
    head.textContent = title || '';
    head.style.cssText = 'font-size:.78rem;letter-spacing:.08em;color:#888;padding:2px 12px 8px;';
    card.appendChild(head);
    for (const it of items) {
      const b = document.createElement('button');
      b.className = 'menu-item';
      b.textContent = it.label;
      b.style.cssText = 'display:block;width:100%;text-align:left;';
      b.addEventListener('click', (e) => {
        try { e.stopPropagation(); } catch (_) {}
        try { window.kHaptic(); } catch (_) {}
        ov.remove();
        try { it.fn(); } catch (err) { console.warn('submenu action:', err); }
      });
      card.appendChild(b);
    }
    ov.addEventListener('click', (e) => { if (e.target === ov) ov.remove(); });
    ov.appendChild(card);
    document.body.appendChild(ov);
  }

  // The hamburger menu's rows, in order. { divider } separates groups; a row
  // has either fn (run on tap) or children (a submenu of { id, label, fn }).
  // icon is an SF Symbol name for the native iOS menu, and top rows go in its
  // compact icon row at the top. Built fresh on every
  // open: rows depend on the active title, the AI setup and pending prints.
  function shellMenuEntries() {
    const t = (k, d) => window.i18n.t(k, d);
    const out = [];
    const div = () => { if (out.length && !out[out.length - 1].divider) out.push({ divider: true }); };
    out.push({ id: 'library', label: t('menu.library', 'Library…'), icon: 'books.vertical', top: true,
      fn: () => { if (typeof openLibrary === 'function') openLibrary(); } });
    // Episode/subtitle browser (iPhone/iPad video Titles only — Vision has
    // its own ornament button; only shown when a video Title is loaded).
    if (window.kadokiVideoMode?.isVideoTitle?.()) {
      const coll = !!window.kadokiVideoMode.isCollection?.();
      out.push({ id: 'episodes', label: coll ? t('menu.parts', 'Parts…') : t('menu.episodes', 'Episodes…'), icon: coll ? 'list.number' : 'film.stack',
        fn: () => { try { window.kadokiVideoMode.openBrowser(); } catch (_) {} } });
    }
    div();
    const aiOn = !!(window.ai && window.ai.isEnabled && window.ai.isEnabled());
    // AI configured → the AI surfaces glow.
    out.push({ id: 'timeline', label: t('menu.timeline_scenes', 'Timeline & Scenes…'), icon: 'sparkles',
      glow: aiOn, procRow: true, countKey: 'timeline',
      fn: () => { if (window.bookmarks?.openMenu) window.bookmarks.openMenu(); } });
    // "Characters…" removed from the menu (2026-08-30, user request): the
    // Characters screen stays reachable from the Timeline panel and from the
    // character links inside chapter summaries — one AI row here is enough.
    // History: the 3 most recent reading sessions (read / audio / card), each
    // tappable to jump back to that place.
    if (window.bookmarks && window.bookmarks.openHistory) {
      out.push({ id: 'history', label: t('menu.history', 'History…'), icon: 'clock.arrow.circlepath',
        fn: () => { try { window.bookmarks.openHistory(); } catch (_) {} } });
    }
    // Dictionary lookup history — words looked up, with context, → Anki.
    if (window.lookupLog && window.lookupLog.openScreen) {
      out.push({ id: 'lookup_history', label: t('menu.lookup_history', 'Lookup history…'), icon: 'character.book.closed',
        fn: () => { try { window.lookupLog.openScreen(); } catch (_) {} } });
    }
    // Vocab SRS (in-app review of the AI 語彙 picks) — due count added live.
    if (window.vocabSrs && window.vocabSrs.openHub) {
      out.push({ id: 'srs', label: t('menu.srs', 'SRS…'), icon: 'rectangle.stack',
        fn: () => { try { window.vocabSrs.openHub(); } catch (_) {} } });
    }
    out.push({ id: 'stats', label: t('menu.stats', 'Stats…'), icon: 'chart.bar', top: true,
      fn: () => { if (typeof window.openReadingStats === 'function') window.openReadingStats(); } });
    div();
    if (window.wifiTransferAvailable && window.wifiTransferAvailable()) {
      out.push({ id: 'wifi_transfer', label: t('menu.wifi_transfer', 'Wi-Fi Transfer…'), icon: 'wifi',
        fn: () => { try { window.wifiTransfer.open(); } catch (_) {} } });
    }
    out.push({ id: 'speed', label: t('menu.playback_speed', 'Playback Speed…'), icon: 'gauge.with.dots.needle.67percent',
      fn: () => { if (typeof window.openPlaybackSpeedDialog === 'function') window.openPlaybackSpeedDialog(); } });
    // Audio output (iOS): the system AirPods / speaker sheet, for when the
    // AirPods stayed connected to another device.
    if (window.audioOutputPickerAvailable && window.audioOutputPickerAvailable()) {
      out.push({ id: 'audio_output', label: t('menu.audio_output', 'Audio output…'), icon: 'airplayaudio',
        fn: () => { try { window.Capacitor.Plugins.BackgroundAudio.showRoutePicker().catch(() => {}); } catch (_) {} } });
    }
    div();
    // Print group: one row. With a pending printed-reading log the row opens
    // a small chooser (Print again / Log the reading); otherwise straight to
    // the print dialog.
    const openPrint = () => { if (typeof window.openPrintDialog === 'function') window.openPrintDialog(); };
    const pending = (typeof window.hasPendingPrintedReading === 'function' && window.hasPendingPrintedReading());
    out.push(pending
      ? { id: 'print', label: t('menu.print', 'Print…'), icon: 'printer', children: [
          { id: 'print_new', label: t('menu.print_new', 'New print…'), icon: 'printer', fn: openPrint },
          { id: 'print_log', label: t('menu.log_printed_reading', 'Log printed reading…'), icon: 'square.and.pencil',
            fn: () => { if (typeof window.openLogPrintedReadingDialog === 'function') window.openLogPrintedReadingDialog(); } },
        ] }
      : { id: 'print', label: t('menu.print', 'Print…'), icon: 'printer', fn: openPrint });
    // Sync group: ONE row for all cross-device sync (2026-08-30, user
    // request) — the LAN handoff poke plus the three Drive actions live in a
    // submenu instead of four separate menu rows.
    if (window.kadokiHandoff || window.driveSyncUI) {
      const items = [];
      if (window.kadokiHandoff) {
        items.push({ id: 'sync_nearby', label: t('menu.handoff', 'Sync nearby device'), icon: 'iphone.radiowaves.left.and.right',
          fn: () => { try { window.kadokiHandoff.syncNow(false); } catch (_) {} } });
      }
      if (window.driveSyncUI) {
        if (window._activeTitleId && window.driveSyncUI.syncUp) {
          items.push({ id: 'sync_up', label: t('menu.sync_up', 'Sync ↑  (push this title)'), icon: 'arrow.up.circle',
            fn: () => { try { window.driveSyncUI.syncUp(); } catch (_) {} } });
        }
        if (window.driveSyncUI.syncDown) {
          items.push({ id: 'sync_down', label: t('menu.sync_down', 'Sync ↓  (get latest)'), icon: 'arrow.down.circle',
            fn: () => { try { window.driveSyncUI.syncDown(); } catch (_) {} } });
        }
        if (window.driveSyncUI.browseDrive) {
          items.push({ id: 'browse_drive', label: t('menu.browse_drive', 'Browse Drive…'), icon: 'folder',
            fn: () => { try { window.driveSyncUI.browseDrive(); } catch (_) {} } });
        }
      }
      out.push({ id: 'sync', label: t('menu.sync_group', 'Sync…'), icon: 'arrow.triangle.2.circlepath', children: items });
    }
    out.push({ id: 'preferences', label: t('menu.preferences', 'Preferences…'), icon: 'gearshape', top: true,
      fn: () => { if (typeof openPreferences === 'function') openPreferences(); } });
    return out;
  }
  window.shellMenuEntries = shellMenuEntries;
  window.aiUnseenForActiveTitle = () => aiUnseenForActiveTitle();

  window.openShellMoreMenu = function (ev) {
    ev?.stopPropagation();
    dismissShellMenu();
    // Video Titles: freeze on the current frame while the menu is up rather
    // than keep playing unseen behind it. Pause only (never auto-resume on
    // close) — the user picks the moment to continue.
    try {
      if (window.kadokiVideoMode?.isVideoTitle?.()) {
        const bg = window.Capacitor?.Plugins?.BackgroundAudio;
        bg?.getState?.().then((s) => { if (s?.playing) bg.pause({ fadeMs: 80 }); }).catch(() => {});
      }
    } catch (_) {}
    const menu = document.createElement('div');
    menu.id = 'shellFloatingMenu';
    menu.className = 'shell-menu';
    // Items live in an inner scroller: iOS WKWebView does not reliably
    // touch-scroll a dynamically-appended position:fixed element itself.
    const list = document.createElement('div');
    list.className = 'shell-menu-scroll';
    menu.appendChild(list);

    // Scroll-drag guard: the menu can overflow and scroll (landscape), and
    // items fire on raw touchend — don't fire when the touch was a scroll.
    let _menuTouchY0 = 0, _menuScrolled = false;
    menu.addEventListener('touchstart', (e) => {
      _menuTouchY0 = e.touches?.[0]?.clientY ?? 0; _menuScrolled = false;
    }, { passive: true });
    menu.addEventListener('touchmove', (e) => {
      const y = e.touches?.[0]?.clientY;
      if (y != null && Math.abs(y - _menuTouchY0) > 10) _menuScrolled = true;
    }, { passive: true });

    const mkItem = (label, fn) => {
      const b = document.createElement('button');
      b.className = 'menu-item';
      b.textContent = label;
      let firing = false;
      const fire = (e) => {
        if (e.type === 'touchend' && _menuScrolled) return;   // was a scroll, not a tap
        if (firing) return;
        firing = true;
        try { e.stopPropagation(); } catch (_) {}
        try { if (e.cancelable) e.preventDefault(); } catch (_) {}
        try { window.kHaptic(); } catch (_) {}
        console.log('[shell-menu] item:', label);
        dismissShellMenu();
        try { fn(); } catch (err) { console.warn('menu action:', err); }
        setTimeout(() => { firing = false; }, 600);
      };
      b.addEventListener('click', fire);
      b.addEventListener('touchend', fire, { passive: false });
      return b;
    };

    // Visual separator between menu groups — keeps the items
    // physically separated so they're easier to pick on a small
    // touch target.
    const mkDivider = () => {
      const d = document.createElement('div');
      d.className = 'menu-divider';
      d.style.cssText = 'height:1px;background:#2a2a2a;margin:6px 8px;pointer-events:none;';
      return d;
    };

    // Rows come from shellMenuEntries(), the same list the native iOS menu
    // (native-menu.js) renders, so the two can't drift apart.
    for (const it of shellMenuEntries()) {
      if (it.divider) { list.appendChild(mkDivider()); continue; }
      const fn = it.children
        ? () => openShellSubMenu(it.label, it.children.map(c => ({ label: c.label, fn: c.fn })))
        : it.fn;
      const row = mkItem(it.label, fn);
      if (it.glow) row.classList.add('kai-glow-text');
      if (it.procRow) row.dataset.kaiProcRow = '1';
      if (it.countKey) row.dataset.kaiCountKey = it.countKey;
      if (it.id === 'srs') {
        (async () => {
          try {
            const c = await window.vocabSrs.counts();
            if (c && c.due > 0) {
              row.textContent = it.label + '  (' + c.due + ')';
              row.classList.add('kai-glow-text');
            }
          } catch (_) {}
        })();
      }
      list.appendChild(row);
    }

    document.body.appendChild(menu);
    updateShellProcSpinners();   // chapter processing in flight → spinner on both AI rows
    updateShellAiCountBadges();  // unseen "(N)" badges on the Timeline / Characters rows
    const trigger = ev?.currentTarget || el('shellMoreBtn');
    const tr = trigger?.getBoundingClientRect?.();
    const rect = menu.getBoundingClientRect();
    let left = tr ? tr.right - rect.width : window.innerWidth - rect.width - 8;
    let top  = tr ? tr.bottom + 4 : 56;
    left = Math.max(8, Math.min(left, window.innerWidth - rect.width - 8));
    top  = Math.max(56, Math.min(top, window.innerHeight - rect.height - 8));
    menu.style.left = left + 'px';
    menu.style.top  = top + 'px';

    setTimeout(() => {
      const dismiss = (e) => {
        // Self-clean when OUR menu is already gone (closed by an item fire or
        // a programmatic dismiss): without this the stale listener closes the
        // NEXT menu on its first touch — even touches INSIDE it — which made
        // the menu impossible to scroll.
        if (!menu.isConnected) {
          document.removeEventListener('touchstart', dismiss, true);
          document.removeEventListener('mousedown', dismiss, true);
          return;
        }
        if (menu.contains(e.target)) return;
        dismissShellMenu();
        document.removeEventListener('touchstart', dismiss, true);
        document.removeEventListener('mousedown', dismiss, true);
      };
      document.addEventListener('touchstart', dismiss, true);
      document.addEventListener('mousedown', dismiss, true);
    }, 0);
  };

  // --------- AI red dots (unseen timeline/characters data) ----------
  // ai.js bumps AISEEN_V1 revs and fires 'kai:ai-data'; the dots show on the
  // hamburger button (anything unseen for the ACTIVE title) and on the two
  // menu rows. Opening a surface marks it seen, which fires the same event.

  let _kaiDotStyleInjected = false;
  function ensureKaiDotStyle() {
    if (_kaiDotStyleInjected) return;
    _kaiDotStyleInjected = true;
    try {
      const st = document.createElement('style');
      st.textContent =
        '.kai-reddot{display:inline-block;width:8px;height:8px;border-radius:50%;' +
        'background:#e0524d;box-shadow:0 0 6px rgba(224,82,77,.8);' +
        'margin-left:8px;vertical-align:middle;pointer-events:none;}' +
        '.kai-reddot-btn{position:absolute;top:4px;right:4px;width:8px;height:8px;' +
        'border-radius:50%;background:#e0524d;box-shadow:0 0 6px rgba(224,82,77,.8);' +
        'pointer-events:none;z-index:2;}';
      document.head.appendChild(st);
    } catch (_) {}
  }
  function mkAiDot(cls) {
    const d = document.createElement('span');
    d.className = cls;
    return d;
  }
  let _kaiCountStyleInjected = false;
  function ensureKaiCountStyle() {
    if (_kaiCountStyleInjected) return;
    _kaiCountStyleInjected = true;
    try {
      const st = document.createElement('style');
      st.textContent =
        '@keyframes kaiCountPulse{0%,100%{opacity:.55;text-shadow:0 0 3px rgba(183,148,246,.5);}' +
        '50%{opacity:1;text-shadow:0 0 9px rgba(183,148,246,.95);}}' +
        '.kai-count{margin-left:7px;color:#c9b8ff;font-weight:700;font-size:.92em;' +
        'animation:kaiCountPulse 1.5s ease-in-out infinite;pointer-events:none;}';
      document.head.appendChild(st);
    } catch (_) {}
  }
  function mkCountBadge(n) {
    const s = document.createElement('span');
    s.className = 'kai-count';
    s.textContent = '(' + n + ')';
    return s;
  }
  // Animated glow on the hamburger button = this book is AI-activated (new
  // chapters will be processed). Subtle, infinite pulse.
  let _kaiActiveGlowStyle = false;
  function ensureActiveGlowStyle() {
    if (_kaiActiveGlowStyle) return;
    _kaiActiveGlowStyle = true;
    try {
      const st = document.createElement('style');
      st.textContent =
        '@keyframes kaiBtnGlow{0%,100%{box-shadow:0 0 4px rgba(160,130,255,.35),0 0 9px rgba(160,130,255,.12);}' +
        '50%{box-shadow:0 0 9px rgba(160,130,255,.7),0 0 18px rgba(160,130,255,.32);}}' +
        '.kai-active-btn{animation:kaiBtnGlow 2.6s ease-in-out infinite;border-radius:10px;}';
      document.head.appendChild(st);
    } catch (_) {}
  }
  function updateShellActiveGlow() {
    try {
      const btn = el('shellMoreBtn');
      if (!btn) return;
      // Glow removed (user request): the kaiBtnGlow box-shadow on the far-right
      // hamburger was clipped by the right screen edge. The red-dot "new AI data"
      // indicator (updateShellAiDot / .kai-reddot-btn) still signals activity.
      btn.classList.remove('kai-active-btn');
    } catch (_) {}
  }
  async function aiUnseenForActiveTitle() {
    try {
      const id = window._activeTitleId;
      if (!id || !window.ai || !window.ai.unseen ||
          !(window.ai.isEnabled && window.ai.isEnabled())) {
        return { timeline: false, characters: false };
      }
      return await window.ai.unseen(id);
    } catch (_) { return { timeline: false, characters: false }; }
  }
  async function updateShellAiDot() {
    try {
      const btn = el('shellMoreBtn');
      if (!btn) return;
      const u = await aiUnseenForActiveTitle();
      const want = !!(u.timeline || u.characters);
      const dot = btn.querySelector('.kai-reddot-btn');
      if (want && !dot) {
        ensureKaiDotStyle();
        if (!btn.style.position) btn.style.position = 'relative';
        btn.appendChild(mkAiDot('kai-reddot-btn'));
      } else if (!want && dot) {
        dot.remove();
      }
    } catch (_) {}
  }
  // Live-update the per-row "(N)" unseen badges on the Timeline & Characters
  // menu items. Same source of truth as the hamburger dot (aiUnseenForActive
  // Title → AISEEN_V1 counts). Idempotent and in-place: it updates/adds/removes
  // the existing .kai-count span per row instead of rebuilding the menu, so an
  // open menu stays consistent when a new chapter is summarized. Cheap no-op
  // when the menu is closed; never throws.
  async function updateShellAiCountBadges() {
    try {
      if (!document.getElementById('shellFloatingMenu')) return;  // menu closed → skip the lookup
      const u = await aiUnseenForActiveTitle();
      // The await may have spanned a dismiss/reopen — re-query the live menu.
      const menu = document.getElementById('shellFloatingMenu');
      if (!menu) return;
      const rows = menu.querySelectorAll('.menu-item[data-kai-count-key]');
      if (!rows.length) return;
      ensureKaiCountStyle();
      rows.forEach((row) => {
        const key = row.dataset.kaiCountKey;          // 'timeline' | 'characters'
        const n = Number(u && u[key]) || 0;           // tolerate number, boolean false, or undefined
        const badge = row.querySelector('.kai-count');
        if (n > 0) {
          if (badge) badge.textContent = '(' + n + ')';
          else row.appendChild(mkCountBadge(n));
        } else if (badge) {
          badge.remove();
        }
      });
    } catch (_) {}
  }
  try {
    window.addEventListener('kai:ai-data', () => { updateShellAiDot(); updateShellAiCountBadges(); });
    window.addEventListener('kai:ai-activated', () => { updateShellActiveGlow(); });
  } catch (_) {}

  // --------- AI processing spinners (menu rows) ----------
  // ai-processor.js broadcasts 'kai:proc-status' (mirrored on
  // window._kaiProcStatus) around each chapter call; while busy for the
  // active title, the two AI menu rows carry a small rotating ring.

  function ensureKaiSpinStyle() {
    if (document.getElementById('kaiSpinStyle')) return;
    try {
      const st = document.createElement('style');
      st.id = 'kaiSpinStyle';
      st.textContent =
        '@keyframes kai-spin{to{transform:rotate(360deg);}}' +
        '.kai-spin{display:inline-block;width:.85em;height:.85em;border:2px solid #555;' +
        'border-top-color:#b794f6;border-radius:50%;animation:kai-spin .8s linear infinite;' +
        'vertical-align:-2px;margin-left:6px;}';
      document.head.appendChild(st);
    } catch (_) {}
  }
  function updateShellProcSpinners() {
    try {
      const st = window._kaiProcStatus;
      const want = !!(st && st.busy && st.titleId && st.titleId === window._activeTitleId);
      const rows = document.querySelectorAll('#shellFloatingMenu .menu-item[data-kai-proc-row]');
      rows.forEach((row) => {
        const sp = row.querySelector('.kai-spin');
        if (want && !sp) {
          ensureKaiSpinStyle();
          const s = document.createElement('span');
          s.className = 'kai-spin';
          row.appendChild(s);
        } else if (!want && sp) {
          sp.remove();
        }
      });
    } catch (_) {}
  }
  try {
    window.addEventListener('kai:proc-status', () => { updateShellProcSpinners(); });
  } catch (_) {}

  // --------- Init ----------

  function resyncTabsFromDom() {
    const real = inferActiveMode();
    if (real !== currentMode) {
      currentMode = real;
      updateTabsUI(currentMode);
    }
  }

  // Defensive: attach explicit click listeners to shell buttons in addition
  // to the inline onclick attributes. Some Capacitor WebView setups have been
  // observed eating inline onclick events; the explicit listener path is
  // robust to that.
  function attachShellButtonListeners() {
    const wire = (id, handlerName) => {
      const btn = document.getElementById(id);
      if (!btn) { console.log('[shell] missing button:', id); return; }
      btn.addEventListener('click', (e) => {
        console.log('[shell] click:', id);
        try {
          const fn = window[handlerName];
          if (typeof fn === 'function') fn(e);
          else console.warn('[shell] handler missing:', handlerName);
        } catch (err) { console.warn('[shell] handler error:', err); }
      });
    };
    wire('shellTimerLabel', 'shellToggleTimer');
    wire('shellPlayBtn',    'shellTogglePlay');
    wire('shellMoreBtn',    'openShellMoreMenu');
    wireTabChooser();
  }

  function init() {
    console.log('[shell] init');
    // Platform class on <body> so CSS can scope tweaks per-OS. Used by the
    // narrow-header button sizing, which is Android-only (iOS is left as-is).
    try {
      document.body.classList.add('platform-' + (window.Capacitor?.getPlatform?.() || 'web'));
    } catch (_) {}
    installChromeTapHandler();
    installChromeClickHandler();
    attachShellButtonListeners();
    startTimerPoll();
    setInterval(() => { if (!document.hidden) refreshShellPlayLabel(); }, 800);
    // Follow play / pause from anywhere (swipe, lock screen, headphones) at
    // once instead of on the next 800 ms poll.
    try {
      window.Capacitor?.Plugins?.BackgroundAudio?.addListener?.('state', () => {
        setTimeout(() => { if (!document.hidden) refreshShellPlayLabel(); }, 0);
      });
    } catch (_) {}
    setInterval(() => { if (!document.hidden) resyncTabsFromDom(); }, 800);
    refreshTabAvailability();
    setInterval(() => { if (!document.hidden) refreshTabAvailability(); }, 3000);
    updateTabsUI(currentMode);
    setInterval(() => {
      if (!document.hidden && typeof window.updateProgressBar === 'function') window.updateProgressBar();
    }, 500);
    // Ensure the top-left progress strip exists from app boot — needed
    // for Anki-only titles where the reader never opens, so the strip's
    // lazy creation inside openView() never fired and the card counter
    // simply didn't render. Retry briefly in case the paged-reader IIFE
    // hasn't installed the hook yet.
    const tryStrip = () => {
      if (typeof window.pagedEnsureProgressStrip === 'function') {
        window.pagedEnsureProgressStrip();
        // Keep the card counter live as the user swipes through cards.
        setInterval(() => {
          if (!document.hidden && document.body.classList.contains('mode-card')) {
            window.pagedEnsureProgressStrip();
          }
        }, 500);
        return true;
      }
      return false;
    };
    if (!tryStrip()) {
      setTimeout(tryStrip, 100);
      setTimeout(tryStrip, 500);
      setTimeout(tryStrip, 1500);
    }

    // ----- Card-mode cover-image background + active-title watcher -----
    // The watcher does two things on every detected title change:
    //   1) Re-fires the silent reader prewarm so a fresh title's EPUB
    //      gets laid out before the user switches to read (matches
    //      "play a card through then switch" reliability).
    //   2) Repaints the card-mode background with the new title's
    //      cover image at low opacity — purely decorative, lives
    //      behind cardContainer.
    function ensureCardBackground() {
      let bg = document.getElementById('cardBackgroundImage');
      if (bg) return bg;
      bg = document.createElement('div');
      bg.id = 'cardBackgroundImage';
      bg.style.cssText =
        'position:fixed;top:0;left:0;right:0;bottom:0;' +
        'background-size:cover;background-position:center;background-repeat:no-repeat;' +
        // Slight blur softens the cover so it reads as ambient texture
        // rather than a competing focal element. `scale(1.05)` masks the
        // hard edges that filter:blur leaves at the viewport rim.
        'filter:blur(6px);-webkit-filter:blur(6px);transform:scale(1.05);' +
        // z-index 0 lets cardContainer (no z-index, painted later in
        // source order) appear ABOVE the background without explicit
        // z-index gymnastics on every card element.
        'opacity:0;z-index:0;pointer-events:none;' +
        'transition:opacity .25s ease, background-image .25s ease;';
      // First child of body so source order puts it behind everything.
      document.body.insertBefore(bg, document.body.firstChild);
      return bg;
    }
    // Pull the current card's image data URI (Anki deck-only mode has
    // no Title cover, but each card usually carries its own image —
    // expanding that as a faded background gives users the same
    // ambient effect for plain decks). Cheap: a regex against the
    // card.imageHtml field that displayCard already populates.
    function currentCardImageDataUri() {
      try {
        const card = window.allNotes?.[window.currentCardIndex ?? 0];
        if (!card?.imageHtml) return null;
        const m = card.imageHtml.match(/src="([^"]+)"/);
        return m ? m[1] : null;
      } catch (_) { return null; }
    }

    async function paintCardBackground() {
      const bg = ensureCardBackground();
      const isCard = document.body.classList.contains('mode-card');
      if (!isCard) { bg.style.opacity = '0'; return; }

      // Priority 1 — active Title's cover image (works for any Title
      // with a saved cover attachment).
      let dataUri = null;
      let cacheKey = '';
      // Mid-switch the outgoing title is still active; primeCardBackground
      // already painted the incoming cover, so leave it alone.
      if (window._titleSwitchInFlight) return;
      const id = window._activeTitleId;
      if (id && window.titleStore?.list) {
        try {
          const titles = await window.titleStore.list();
          if (window._titleSwitchInFlight || id !== window._activeTitleId) return;   // switched while reading
          const t = titles.find(x => x.id === id);
          if (t?.attachments?.cover?.dataUri) {
            dataUri = t.attachments.cover.dataUri;
            cacheKey = 'title:' + id;
          }
        } catch (_) {}
      }
      // Priority 2 — Anki-deck-only mode: use the CURRENT card's
      // image. Key on the card index so swiping advances the
      // background to match.
      if (!dataUri) {
        const cardImg = currentCardImageDataUri();
        if (cardImg) {
          dataUri = cardImg;
          cacheKey = 'card:' + (window.currentCardIndex ?? 0);
        }
      }

      if (dataUri) {
        if (bg.dataset.cacheKey !== cacheKey) {
          bg.style.backgroundImage = 'url("' + dataUri + '")';
          bg.dataset.cacheKey = cacheKey;
        }
        bg.style.opacity = '0.10';
      } else {
        bg.style.opacity = '0';
        bg.style.backgroundImage = '';
        delete bg.dataset.cacheKey;
      }
    }
    // Title switch STARTED: swap the background to the incoming title's
    // cover now instead of waiting for the watcher poll + async lookup.
    window._shellPrimeCardBg = function (titleId, src) {
      const bg = ensureCardBackground();
      if (src) {
        bg.style.backgroundImage = 'url("' + src + '")';
        bg.dataset.cacheKey = 'title:' + titleId;
      } else {
        bg.style.backgroundImage = '';
        delete bg.dataset.cacheKey;
      }
    };
    // Active-title watcher. Poll-based because there's no central
    // assignment event; whatever sets window._activeTitleId can be in
    // app.js, library, autoRestoreFromTitles, etc.
    let _lastSeenTitleId = window._activeTitleId || null;
    function checkTitleChange() {
      const cur = window._activeTitleId || null;
      if (cur !== _lastSeenTitleId) {
        _lastSeenTitleId = cur;
        // Re-arm the paged-reader prewarm. Clearing _pagedPrewarmDone
        // lets the next pagedPrewarm() call actually run.
        window._pagedPrewarmDone = false;
        if (typeof window.pagedPrewarm === 'function') {
          // Small delay so attachment writes from the title-load path
          // (titleStore.attach etc.) settle before tryLoadFromActiveTitle.
          setTimeout(() => window.pagedPrewarm(), 250);
        }
        paintCardBackground();
        updateShellAiDot();
        updateShellActiveGlow();
      }
    }
    // Initial paint + watcher tick. 500 ms is fine — title changes are
    // user-driven (library tap) so there's no race-sensitive deadline.
    paintCardBackground();
    // Boot-time dot check. Wait for ai.js's async pref load when possible —
    // isEnabled() reads flags that load after this init runs, so an immediate
    // call would skip unseen data carried over from a previous session.
    try {
      const aiReady = window.ai && window.ai.ready;
      if (aiReady && typeof aiReady.then === 'function') {
        aiReady.then(() => { updateShellAiDot(); updateShellActiveGlow(); },
                     () => { updateShellAiDot(); updateShellActiveGlow(); });
      } else {
        updateShellAiDot();
        updateShellActiveGlow();
      }
    } catch (_) {}
    setInterval(() => {
      if (document.hidden) return;
      checkTitleChange();
      paintCardBackground();
    }, 500);
    // Repaint on mode-change too so the background appears/disappears
    // immediately when the user switches in/out of card mode.
    window.addEventListener('shell:mode-change', () => paintCardBackground());
    // Restore the last mode the user was in. Wait briefly so the active
    // title finishes loading (otherwise we'd try to enter read/audio
    // before chunks / cues are ready and bounce back to card).
    // Restore the last mode the user was in — DETERMINISTICALLY, but only once
    // the boot content has SETTLED. app.js init sets _bootContentReady AFTER
    // auto-restore + the deck/card render. Firing earlier (on _activeTitleId
    // alone) switched into read before the card painted, and the deck-default
    // render + the 800ms DOM-resync then flipped us back to card. Settle first,
    // then switch once, so it sticks — on slow LMK boots too (no fixed timer).
    let _modeRestoreTries = 0, _modeRestoreDone = false;
    async function restoreActiveTitleMode() {
      if (_modeRestoreDone) return;
      if (!window._bootContentReady) {
        if (_modeRestoreTries++ < 120) setTimeout(restoreActiveTitleMode, 150);
        return;
      }
      _modeRestoreDone = true;
      if (!window._activeTitleId) {
        // Settled, no title → Library; leave mode as-is and lift the boot cover.
        try { window.revealApp && window.revealApp(); } catch (_) {}
        return;
      }
      // Reopen the restored title in the mode it was last viewed in. Prefer the
      // PER-TITLE lastMode (clamped to the modes this title enables); fall back
      // to the global LAST_MODE_V1, then the title's natural first-enabled mode.
      // Force the switch — without {force} the tab gate (data-empty still
      // reflecting the just-loaded title) would refuse and we'd stay in card.
      // Only among the title's SHOWN tabs (titleStore.shownModes), as a title
      // open does: a hidden last mode (an old CARD session on a book that now
      // shows READ / AUDIO) must not come back at launch — its stale card
      // cursor fed a mode switch a mid-book cue.
      let targetMode = null, enabled = null;
      try {
        if (window.titleStore?.list) {
          const titles = await window.titleStore.list();
          const t = titles.find(x => x.id === window._activeTitleId);
          enabled = (t && window.titleStore.enabledModes)
            ? window.titleStore.enabledModes(t) : null;
          if (t && enabled && window.titleStore.shownModes) {
            const shown = window.titleStore.shownModes(t);
            enabled = { card: shown.includes('card'), read: shown.includes('read'), audio: shown.includes('audio') };
          }
          if (t?.lastMode && (!enabled || enabled[t.lastMode])) targetMode = t.lastMode;
        }
      } catch (e) {}
      if (!targetMode) {
        let g = null; try { g = localStorage.getItem('LAST_MODE_V1'); } catch (e) {}
        if (g && enabled && enabled[g]) targetMode = g;
      }
      if (!targetMode && enabled) {
        targetMode = enabled.read ? 'read' : enabled.card ? 'card' : enabled.audio ? 'audio' : null;
      }
      window.bootMark?.('mode');
      if (targetMode && targetMode !== currentMode &&
          typeof window.setShellMode === 'function') {
        window.setShellMode(targetMode, { force: true, titleOpen: true, launchRestore: true });
      }
      // Lift the boot cover once the restored mode has settled. READ lifts
      // itself when the reader entry finishes (revealApp is wired into
      // hideReaderCover). For card/audio — or when targetMode couldn't be
      // resolved — the content is already painted, so reveal after the next
      // paint so the user never stays stuck behind the spinner.
      if (targetMode !== 'read') {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          try { window.revealApp && window.revealApp(); } catch (_) {}
        }));
      }
    }
    // The event starts it at once; the poll above is the fallback.
    window.addEventListener('kai:boot-content', () => {
      setTimeout(restoreActiveTitleMode, 0);
      try { refreshTabAvailability(); } catch (_) {}   // or the tabs ignore taps until the next poll
    }, { once: true });
    restoreActiveTitleMode();
  }

  // Expose so title-load paths can force an immediate refresh.
  window.refreshTabAvailability = refreshTabAvailability;

  if (document.readyState !== 'loading') init();
  else document.addEventListener('DOMContentLoaded', init);
})();
