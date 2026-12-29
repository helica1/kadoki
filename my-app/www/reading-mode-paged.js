// reading-mode-paged.js — vertical-rl Japanese EPUB reader.
//
// Architecture: TTU continuous-vertical pattern. CSS multi-column under
// writing-mode: vertical-rl was removed from the CSS spec (moved to
// css-fragmentation, never implemented in WebKit) so paginating vertical
// text via columns is impossible. The working pattern, used by TTU,
// jidoujisho, and immersion_reader, is:
//
//   - One tall `writing-mode: vertical-rl` div for content
//   - Native horizontal scroll on the container (overflow-x: scroll)
//   - scroll-snap-type: x mandatory + scroll-snap-align: start on chunks
//     gives "page" feel without manual pagination
//   - "Next page" = container.scrollBy({left: -clientWidth}) (negative
//     for vertical-rl with default direction: ltr in WebKit; works on
//     iOS today)
//   - Position tracked by scrollLeft, persisted per book
//
// Side benefits:
//   - Native scroll = native momentum + rubber-band + WKWebView's own
//     handling. We never transform/translate content ourselves, so we
//     can't trigger the backing-store corruption that broke the legacy
//     reader.
//   - Free-scroll feels good for skimming; snap pulls back to a
//     paragraph boundary when finger releases.
//
// References researched 2026-05-28:
//   ttu-ttu/ebook-reader book-reader-continuous component;
//   webkit.org/b/65917, /b/116413, /b/135275;
//   Yuedu reader's WebView→CoreText migration writeup.

(function () {
  'use strict';

  const PREF = (window.Capacitor?.Plugins?.Preferences) || null;
  const KEY_LAST_NAME = 'PAGED_LAST_EPUB_NAME';
  const KEY_LAST_SCROLL_PREFIX = 'PAGED_LAST_SCROLL_';
  const KEY_USE_PAGED = 'READER_USE_PAGED';

  let viewEl = null;
  let scrollEl = null;       // #readingPagedContent — the horizontal scroll container
  let innerEl = null;        // #readingPagedInner   — the vertical-rl content
  let currentName = '';
  let cw = 0;                // cached clientWidth of scrollEl
  let sw = 0;                // cached scrollWidth of innerEl
  let chunks = [];           // .reading-chunk elements for dict / cue-sync
  let suppressScrollSave = false;
  // Audio sync state.
  let pagedCues = [];        // SRT cues for the active book's audiobook
  let pagedAudioPath = null;
  let pagedCueToChunk = null;// cue index → paged chunk index
  let pagedChunkToCue = null;// paged chunk index → first cue index (for read-position tracking)
  let lastReadCueIdx = -1;   // current reading location as a cue (reset per book in loadAudiobookCues)
  let savedReadScrollLeft = null; // cached saved scrollLeft for the current book (sync restore)
  // True when the current pagedCueToChunk came from the preprocessing
  // module (cue-alignment.js). When true, an unmatched cue (idx -1)
  // is treated as "no painting, no scrolling" instead of falling back
  // to findChunkForText — see __onPagedCueUpdate below for why that
  // matters. False = legacy srtParser.buildCueChunkMaps was used, so
  // the conservative fallback chain stays active for safety.
  let pagedCueMapFromAlignment = false;
  // True once the initial alignment-based scroll-to-first-match has
  // happened for the active book. Prevents repeated overrides if the
  // alignment is rebuilt mid-session (e.g., audio/srt repaired).
  let pagedInitialScrollDone = false;
  let lastHighlightedCue = -1;
  // Index in chunks[] of the chunk currently painted green — the anchor for
  // bounded local searches when a cue isn't in the alignment map, so the
  // highlight keeps following the subtitle locally instead of skipping lines.
  let lastHighlightedChunkIdx = -1;
  let bgListenerHandle = null;
  // Shared Highlight instance for the 'cue-active' key. Reused across
  // every paint so WebKit's invalidator sees a single object whose
  // range set changes, instead of a fresh Highlight per cue (which left
  // ghost paints in iOS WKWebView during scroll animations).
  let activeCueHighlight = null;
  let selectionHighlight = null;  // shared Highlight for 'reader-selection'
  let selectedCue = null;          // { cue, idx, chunk } when a swipe-up selected a sentence
  let progressEl = null;
  let totalChars = 0;     // RAW char total — flat-text coordinate (cue align / highlight)
  let totalJpChars = 0;   // Japanese-only total (ttu standard) — what we DISPLAY
  // Auto-scroll grace period: don't yank the view back if the user
  // manually scrolled within the last 5 seconds.
  let lastUserScrollTime = 0;
  // Monotonic scroll id: each scrollChunkNearRightWithContext bumps it; a pending
  // 600ms verifier re-forces scrollLeft ONLY if it's still the newest scroll, so
  // two scrolls within 600ms can't ping-pong (the card<->read oscillation).
  let _scrollSeq = 0;
  let lastProgrammaticScrollTime = 0;

  async function setPref(k, v) {
    if (PREF) try { await PREF.set({ key: k, value: String(v) }); } catch (e) {}
  }
  async function getPref(k) {
    if (PREF) try { const r = await PREF.get({ key: k }); return r.value; } catch (e) {}
    return null;
  }
  const log = (...a) => console.log('[paged]', ...a);

  function ensureStylesheet() {
    if (document.getElementById('readingPagedStyles')) return;
    const s = document.createElement('style');
    s.id = 'readingPagedStyles';
    s.textContent = `
      #readingPagedContent {
        position: relative;
        width: 100vw !important;
        height: 100% !important;
        overflow-x: auto !important;
        overflow-y: hidden !important;
        -webkit-overflow-scrolling: touch;
        background: #000;
        direction: rtl;
        /* Flex layout so innerEl stretches to full height — without this,
           display: inline-block aligns to baseline (effectively bottom)
           and short text appears bottom-aligned within the column. */
        display: flex !important;
        flex-direction: row !important;
        align-items: stretch !important;
      }
      #readingPagedToolbar, #readingPagedBottomBar {
        direction: ltr;
      }
      #readingPagedContent::-webkit-scrollbar { display: none; }
      /* Tiny progress label that sits in the top safe-area strip, to
         the LEFT of the Dynamic Island. Vertically centered in the band
         between the top of the display and the appHeader (which starts
         at env(safe-area-inset-top)), so the rounded display corner
         doesn't clip it. */
      #readingPagedProgress {
        position: fixed;
        top: calc(env(safe-area-inset-top, 0px) / 2);
        transform: translateY(-50%);
        left: calc(env(safe-area-inset-left, 0px) + 12px);
        padding: 10px 12px;
        font: 10px/1 var(--font-sans, system-ui);
        color: #aaa;
        letter-spacing: .03em;
        background: transparent;
        z-index: 9001;
        cursor: pointer;
        user-select: none;
        -webkit-user-select: none;
        direction: ltr;
        white-space: nowrap;
        transition: opacity .18s ease;
      }
      #readingPagedProgress:active { opacity: .55; }
      body.chrome-hidden #readingPagedProgress {
        opacity: 0;
        pointer-events: none;
      }
      /* Playback-speed −/+ control — READ MODE ONLY. Mirrors the progress
         strip on the other side of the Dynamic Island: same safe-area band,
         right-aligned. Top offset is computed directly (no translateY) —
         see #pagedPlayheadBtn's note about fixed-element hit-testing on
         iOS WKWebView. Hidden wherever that band doesn't exist (landscape /
         wide layouts swap the strip inline; no-notch devices get
         data-no-band from ensureSpeedCtl's probe). */
      #pagedSpeedCtl {
        position: fixed;
        top: calc(env(safe-area-inset-top, 0px) / 2 - 17px);
        right: calc(env(safe-area-inset-right, 0px) + 18px);
        height: 34px;
        display: inline-flex;
        align-items: stretch;
        padding: 0;
        margin: 0;
        /* Borderless — bare glyphs in the band, like the counter opposite.
           (Pill variant: 1px accent border + rgba(13,13,13,.92) fill.) */
        border: 0;
        border-radius: 999px;
        background: transparent;
        z-index: 9001;
        direction: ltr;
        user-select: none;
        -webkit-user-select: none;
        -webkit-tap-highlight-color: transparent;
        overflow: hidden;
        transition: opacity .18s ease;
      }
      #pagedSpeedCtl button {
        appearance: none;
        -webkit-appearance: none;
        background: transparent;
        border: 0;
        margin: 0;
        padding: 0 12px;
        min-width: 40px;
        color: var(--accent-read, #4caf50);
        font: 600 21px/1 var(--font-sans, system-ui);
        cursor: pointer;
        touch-action: manipulation;
        -webkit-tap-highlight-color: transparent;
      }
      #pagedSpeedCtl button:active { opacity: .5; }
      #pagedSpeedCtl .ps-val {
        display: inline-flex;
        align-items: center;
        padding: 0 3px;
        min-width: 36px;
        justify-content: center;
        color: #ddd;
        font: 600 10.5px/1 var(--font-sans, system-ui);
        font-variant-numeric: tabular-nums;
        letter-spacing: .03em;
        cursor: pointer;
      }
      #pagedSpeedCtl .ps-val:active { opacity: .5; }
      body.chrome-hidden #pagedSpeedCtl,
      body:not(.mode-read) #pagedSpeedCtl,
      #pagedSpeedCtl[data-no-band="1"] {
        opacity: 0;
        pointer-events: none;
      }
      /* Vertical speed drag: show the readout even with the chrome hidden. */
      body.kadoki-speed-adjust.mode-read #pagedSpeedCtl {
        opacity: 1 !important;
        transform: scale(1.25);
        transition: transform .12s ease, opacity .18s ease;
      }
      /* On-device transcription progress (auto-subtitled titles): shown while
         the playhead waits on the transcriber, e.g. right after opening a new
         title or after a set-playhead into untranscribed audio. */
      #pagedSyncPill {
        position: fixed;
        left: 50%;
        bottom: calc(env(safe-area-inset-bottom, 0px) + 14px);
        transform: translateX(-50%);
        display: none;
        flex-direction: column;
        align-items: center;
        gap: 5px;
        padding: 7px 14px 8px;
        border-radius: 999px;
        background: rgba(13, 13, 13, .88);
        border: 1px solid rgba(255, 255, 255, .10);
        color: #ddd;
        font-size: .74rem;
        letter-spacing: .01em;
        z-index: 9001;
        direction: ltr;
        pointer-events: none;
        max-width: 86vw;
        white-space: nowrap;
      }
      #pagedSyncPill.on { display: inline-flex; }
      #pagedSyncPill .psy-track { width: 150px; height: 3px; border-radius: 2px; background: rgba(255,255,255,.14); overflow: hidden; }
      #pagedSyncPill .psy-fill { height: 100%; width: 0; border-radius: 2px; background: var(--accent-audio, #b794f6); transition: width .3s linear; }
      #pagedSyncPill .psy-fill.idle { width: 38%; animation: pagedSyncSlide 1.2s ease-in-out infinite alternate; }
      @keyframes pagedSyncSlide { from { transform: translateX(-100%); } to { transform: translateX(260%); } }
      /* LANDSCAPE only: the status-bar strip the pill lives in doesn't exist,
         so it moves into the header band, just left of the play button.
         Portrait is untouched. */
      @media (orientation: landscape) {
        #pagedSpeedCtl {
          top: calc(env(safe-area-inset-top, 0px) + 9px);
          right: calc(env(safe-area-inset-right, 0px) + 100px);
          height: 30px;
        }
      }
      @media (min-width: 1100px) {
        #pagedSpeedCtl { display: none !important; }
      }
      /* Wide layouts — landscape, OR a wide foldable/tablet (≥600px) in any
         orientation: the standalone top-left strip wastes the extra horizontal
         room (and in landscape gets cut off by the rotated Dynamic Island), so
         swap to the inline copy injected inside #appHeader between the mode
         tabs and the timer. Mirrors the iPhone landscape position. Narrow
         phones keep the top-left strip. */
      #readingPagedProgressInline { display: none; }
      @media (orientation: landscape), (min-width: 600px) {
        #readingPagedProgress { display: none !important; }
        #readingPagedProgressInline { display: inline-block !important; }
      }
      /* iPhone Duo cover screen: no status-bar band (iOS reports its corner
         camera as a right inset, top 0), so the strip label would sit half
         off the top edge, and the header is too narrow for the inline copy.
         It moves to the home-indicator band at the bottom-left instead —
         the same kind of unused strip, so it costs no space. Inset clear of
         the rounded corner. Class set by _duoBandCheck, Duo only. */
      html.kadoki-duo-noband #readingPagedProgress {
        top: auto !important;
        bottom: calc(env(safe-area-inset-bottom, 0px) / 2);
        transform: translateY(50%);
        left: calc(env(safe-area-inset-left, 0px) + 26px);
      }
      /* ---- iPhone Duo read mode, both screens: full-height text under glass bars ----
         The page runs edge to edge, top to bottom. The shell header and a
         bottom bar float over it as frosted glass, so the text shows through
         them blurred, and they slide away with the rest of the chrome on a tap.
         Nothing reflows when they show or hide. The bottom bar holds the position
         marker (tap = enter a position) and the speed control, which keeps
         the speed control off the header's play button. */
      html.kadoki-duo body.mode-read #readingPagedView { top: 0 !important; }
      /* The glass is a ::before layer, not the bar itself, so it can reach a
         little past the bar and FADE out (mask) toward the text: no hard line
         where the tint and blur begin. Top-lit gradient + a faint highlight
         along the outer edge give it a slight 3D sheen. */
      html.kadoki-duo body.mode-read #appHeader,
      html.kadoki-duo #kadokiDuoBottomBar {
        background: transparent !important;
        border: 0 !important;
        box-shadow: none !important;
        -webkit-backdrop-filter: none;
        backdrop-filter: none;
      }
      html.kadoki-duo body.mode-read #appHeader::before,
      html.kadoki-duo #kadokiDuoBottomBar::before {
        content: '';
        position: absolute;
        left: 0; right: 0;
        z-index: -1;
        pointer-events: none;
        -webkit-backdrop-filter: blur(1px) saturate(140%);
        backdrop-filter: blur(1px) saturate(140%);
      }
      html.kadoki-duo body.mode-read #appHeader::before {
        top: 0; bottom: -26px;
        background: linear-gradient(180deg,
          rgba(46, 46, 56, 0.74) 0%,
          rgba(22, 22, 28, 0.66) 45%,
          rgba(10, 10, 12, 0.58) calc(100% - 26px),
          rgba(16, 16, 20, 0.0) 100%);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.09);
        -webkit-mask-image: linear-gradient(to bottom, #000 0, #000 calc(100% - 34px), transparent 100%);
        mask-image: linear-gradient(to bottom, #000 0, #000 calc(100% - 34px), transparent 100%);
      }
      html.kadoki-duo #kadokiDuoBottomBar::before {
        top: -26px; bottom: 0;
        background: linear-gradient(180deg,
          rgba(16, 16, 20, 0.0) 0%,
          rgba(26, 26, 32, 0.64) 26px,
          rgba(15, 15, 19, 0.70) 60%,
          rgba(8, 8, 10, 0.76) 100%);
        -webkit-mask-image: linear-gradient(to top, #000 0, #000 calc(100% - 34px), transparent 100%);
        mask-image: linear-gradient(to top, #000 0, #000 calc(100% - 34px), transparent 100%);
      }
      /* The text runs all the way under both bars (no top/bottom page
         margin) so the glass has something to show through. */
      html.kadoki-duo body.mode-read #readingPagedContent { padding-top: 0 !important; padding-bottom: 0 !important; }
      html.kadoki-duo body.mode-read #readingPagedInner { padding-top: 6px !important; padding-bottom: 6px !important; }
      /* Bottom bar: narrow screens only (the cover screen). Thin — the marker
         and speed control sit just above the home indicator, inside the band
         iOS reserves anyway. Unfolded, everything fits in the top bar. */
      #kadokiDuoBottomBar {
        display: none;
        position: fixed;
        left: 0; right: 0; bottom: 0;
        height: max(calc(env(safe-area-inset-bottom, 0px) + 10px), 30px);
        z-index: 8990;
        border-top: 0.5px solid rgba(255, 255, 255, 0.10);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
        transition: transform .22s ease, opacity .18s ease;
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
      }
      body.chrome-hidden #kadokiDuoBottomBar {
        transform: translateY(110%);
        opacity: 0;
        pointer-events: none;
      }
      @media (max-width: 799px) {
        html.kadoki-duo body.mode-read #kadokiDuoBottomBar { display: block; }
        html.kadoki-duo body.mode-read #readingPagedProgress {
          display: block !important;
          top: auto !important;
          bottom: max(calc(env(safe-area-inset-bottom, 0px) * 0.5 + 7px), 15px) !important;
          transform: translateY(50%) !important;
          left: calc(env(safe-area-inset-left, 0px) + 16px) !important;
          padding: 6px 10px !important;
          font-size: 13px !important;
          color: #d6d6de;
        }
        html.kadoki-duo body.mode-read #readingPagedProgressInline { display: none !important; }
        html.kadoki-duo body.mode-read #pagedSpeedCtl {
          top: auto !important;
          bottom: max(calc(env(safe-area-inset-bottom, 0px) * 0.5 - 5px), 3px) !important;
          right: 16px !important;
          height: 24px !important;
        }
        html.kadoki-duo body.mode-read #pagedSpeedCtl button { font-size: 18px; min-width: 34px; }
        html.kadoki-duo body.mode-read:not(.chrome-hidden) #pagedSpeedCtl[data-no-band="1"] {
          opacity: 1;
          pointer-events: auto;
        }
      }
      /* Unfolded: the speed control lives INSIDE the header row, just left
         of the play button (moved there by _duoPlaceSpeedCtl). */
      /* Duo corners are big (~55-59pt radius) and the header sits right at
         the top edge (no top inset), so the curve clipped the mode tabs at
         the default 12px. Every mode, both screens. */
      html.kadoki-duo #appHeader { padding-left: 30px !important; }
      html.kadoki-duo body.mode-read #readingPagedProgressInline { font-size: 13px !important; }
      html.kadoki-duo body.mode-read #pagedSpeedCtl .ps-val { font-size: 13px; min-width: 42px; }
      html.kadoki-duo #appHeader #pagedSpeedCtl {
        position: static !important;
        top: auto !important; right: auto !important; bottom: auto !important;
        height: 30px !important;
        align-self: center;
        flex: none;
      }
      html.kadoki-duo body:not(.mode-read) #appHeader #pagedSpeedCtl { display: none !important; }
      html.kadoki-duo body.mode-read #appHeader #pagedSpeedCtl[data-no-band="1"] {
        opacity: 1;
        pointer-events: auto;
      }
      body.chrome-hidden #readingPagedProgressInline {
        opacity: 0;
        pointer-events: none;
      }
      #readingPagedInner {
        writing-mode: vertical-rl !important;
        -webkit-writing-mode: vertical-rl !important;
        text-orientation: mixed !important;
        -webkit-text-orientation: mixed !important;
        /* CRITICAL: force direction: ltr on innerEl. The scroll container
           uses direction: rtl to flip the scroll axis (so swipe-LEFT
           advances forward in vertical-rl). But the direction property
           is inherited, and on a vertical-rl element direction:rtl
           REVERSES the inline axis from top-to-bottom to bottom-to-top.
           That made
           text read upward from the bottom of each column — exactly the
           "bottom-justified, period at top of next column" pattern the
           user has been seeing. Forcing direction:ltr here resets the
           inline axis to normal top-to-bottom inside vertical-rl. */
        direction: ltr !important;
        flex: 0 0 auto !important;
        display: block !important;
        color: #e8e8e8;
        /* Prefer the appearance-system var (--font-size-read) so the
           preferences slider takes effect; fall back to the older
           --reader-font-size var which earlier builds set, then to a
           literal default. */
        font-size: var(--font-size-read, var(--reader-font-size, 1.5rem));
        line-height: 1.8;
        padding: 16px 24px;
        box-sizing: border-box;
        vertical-align: top !important;
      }
      /* THE REAL FIX for "punctuation at top of line" — Japanese
         kinsoku-shori rules. Without line-break:strict, WebKit lets
         periods hang at the start of a new vertical line, leaving
         empty space at the bottom of the previous line. That is what
         the screenshots showed: period at top of column, empty space
         below the previous column. line-break:strict forces 、 。 「 」
         to stay at line-end instead of wrapping to line-start.
         Plus font + vertical glyph setup so 「 」 use proper vertical
         glyph variants from Hiragino (built into iOS). */
      #readingPagedInner,
      #readingPagedInner * {
        /* Honour the appearance font picker (--font-family-read, incl. imported
           custom fonts); fall back to the vertical-capable Hiragino mincho
           stack when unset. This rule's !important also overrides the EPUB's
           own fonts so the reader font wins. */
        font-family: var(--font-family-read, "Hiragino Mincho ProN", "Hiragino Mincho Pro",
                     "YuMincho", "Yu Mincho", serif) !important;
        font-feature-settings: "vert" 1, "vrt2" 1, "vkrn" 1 !important;
        -webkit-font-feature-settings: "vert" 1, "vrt2" 1, "vkrn" 1 !important;
        text-orientation: mixed !important;
        -webkit-text-orientation: mixed !important;
        text-combine-upright: none !important;
        /* THE FIX for "bottom-aligned justification": kill text-align
           justify on every descendant. EPUB stylesheets routinely set
           text-align: justify on p elements — in vertical-rl that
           spreads characters along the column HEIGHT, producing the
           gaps we saw (text at top, gap in middle, more text at bottom,
           looked like the column was bottom-aligned). Force start
           everywhere AND override the last-line behavior too. */
        text-align: start !important;
        text-align-last: start !important;
        text-justify: none !important;
        vertical-align: top !important;
        line-break: strict !important;
        -webkit-line-break: strict !important;
        word-break: normal !important;
        overflow-wrap: normal !important;
        hanging-punctuation: allow-end last !important;
        /* Zero ALL margins and paddings on descendants. EPUB stylesheets
           commonly set padding-top / margin-top on paragraphs, which in
           vertical-rl translates to space AT THE TOP of each column —
           producing the descending-text-start the user saw across
           columns (col 1 top, col 2 a bit lower, col 6 way lower). Kill
           both physical and logical padding/margin properties. */
        margin: 0 !important;
        padding: 0 !important;
        margin-block-start: 0 !important;
        margin-block-end: 0 !important;
        margin-inline-start: 0 !important;
        margin-inline-end: 0 !important;
        padding-block-start: 0 !important;
        padding-block-end: 0 !important;
        padding-inline-start: 0 !important;
        padding-inline-end: 0 !important;
        text-indent: 0 !important;
        column-count: auto !important;
        column-width: auto !important;
        columns: auto !important;
      }
      /* Ruby internals: re-assert sane ruby layout AFTER the universal hammer
         above, which forces text-align:start / vertical-align:top on EVERY
         descendant — including <ruby>/<rb>/<rt>. Desktop WebKit/Blink ignore
         those on ruby internal boxes (verified by geometry probe 2026-06-09),
         but device WebKit honors more of the cascade inside <ruby>: furigana
         bunched toward the word start instead of centered, annotation lane
         collapsing onto the base glyphs, ruby words displaced sideways out of
         the column (the iPad "alignment off" screenshots). These are no-ops
         where the engine already does the right thing. Wins over the
         universal rule: a type selector beats * at equal !important level
         ((0,1,0,1) vs (0,1,0,0)). */
      #readingPagedInner ruby,
      #readingPagedInner rb,
      #readingPagedInner rt {
        text-align: center !important;
        text-align-last: auto !important;
        vertical-align: baseline !important;
        ruby-align: space-around;
      }
      /* Guard against EPUB inline styles on rt (stylesheets are stripped but
         style="" attributes survive); 0.5em is the UA default we rely on for
         the furigana-lane measurements. */
      #readingPagedInner rt {
        font-size: 0.5em !important;
      }
      /* EPUB images flow as thick "lines" in vertical-rl. Cap by the
         VIEWPORT, not the containing block — max-width:100% was useless here
         (the containing block is the whole multi-page-wide inner element). */
      #readingPagedInner img,
      #readingPagedInner svg {
        /* min(100%, 88vh): belt-and-suspenders — if innerEl's height ever
           resolves as indefinite (% would then NOT clamp), the vh cap still
           keeps a tall illustration inside the viewport so it can't warp the
           column geometry the snap/mask math depends on. */
        max-height: min(100%, 88vh) !important;
        max-width: 85vw !important;
        width: auto !important;
        height: auto !important;
        break-inside: avoid;
      }
      #readingPagedInner figure,
      #readingPagedInner table {
        max-width: 85vw !important;
        max-height: min(100%, 88vh) !important;
        break-inside: avoid;
      }
      /* Opt-in (Preferences → read → "Invert B&W images"): flip near-
         monochrome images (line art, scanned text pages) to white-on-black
         for the dark theme. Only images CLASSIFIED b&w invert (.kadoki-bw,
         tagged at decode time by _tagBwImage) — color covers/illustrations
         keep their colors. */
      body.pref-read-invertbw-on #readingPagedInner img.kadoki-bw {
        filter: invert(1);
      }
      /* Inline glyph images (gaiji): one character's footprint. height = the
         inline advance in vertical-rl (one glyph), width = line thickness. */
      #readingPagedInner img.kadoki-gaiji {
        height: 1em !important;
        width: auto !important;
        max-width: 1.2em !important;
        max-height: 1em !important;
        vertical-align: baseline !important;
        break-inside: auto !important;
      }
      /* Highlight for dict lookup — same key as the legacy reader so the
         popup-close handler clears it via window._clearReaderDictHighlight.
         Uses the user's READ-mode accent color (set via Preferences →
         Mode colors). Heavy translucent fill + thick wavy underline so
         it remains conspicuous even when sitting on top of cue-active
         text. ::highlight() only supports background-color + text-
         decoration; no borders, no box-shadow. Text color intentionally
         NOT set so the underlying cue-active / normal text color stays. */
      /* Cue selected by user swipe-up — clean mode-color tinted text,
         NO background fill. Wins over cue-active because it's set after
         cue-active in the stylesheet. */
      ::highlight(reader-selection) {
        color: var(--accent-read, #4caf50);
      }
      /* Floating action menu that appears next to the selected cue. */
      #pagedSelectionMenu {
        position: fixed;
        z-index: 9100;
        display: flex;
        gap: 6px;
        padding: 6px;
        background: rgba(20, 22, 26, .96);
        border: 1px solid #2a2f36;
        border-radius: 10px;
        box-shadow: 0 6px 22px rgba(0,0,0,.55);
        font: 12px var(--font-sans, system-ui);
      }
      #pagedSelectionMenu button {
        background: transparent;
        color: #ddd;
        border: 1px solid transparent;
        border-radius: 6px;
        padding: 6px 10px;
        font: 600 11px var(--font-sans, system-ui);
        letter-spacing: .04em;
        cursor: pointer;
        white-space: nowrap;
      }
      #pagedSelectionMenu button:active { background: rgba(255,255,255,.07); }
      /* Play-from-here button — positioned ABOVE the shell's play/pause
         icon, in the safe-area band right of the Dynamic Island. Top
         offset is computed directly (no transform) because translateY
         on iOS WKWebView can shift the hit-test region away from the
         visual region for fixed elements. Horizontal left is set
         imperatively in positionPlayheadBtn to track #shellPlayBtn. */
      #pagedPlayheadBtn {
        position: fixed !important;
        top: calc(env(safe-area-inset-top, 0px) / 2 - 20px);
        width: 40px !important;
        height: 40px !important;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 0 !important;
        margin: 0 !important;
        color: var(--accent-read, #4caf50);
        background: rgba(13, 13, 13, 0.94);
        border: 1px solid var(--accent-read, #4caf50);
        border-radius: 999px;
        z-index: 99999 !important;
        cursor: pointer;
        user-select: none;
        -webkit-user-select: none;
        pointer-events: auto !important;
        touch-action: manipulation;
        -webkit-tap-highlight-color: transparent;
        transition: opacity .18s ease;
      }
      #pagedPlayheadBtn:active { opacity: .55; }
      #pagedPlayheadBtn svg { width: 20px; height: 20px; display: block; pointer-events: none; }
      body.chrome-hidden #pagedPlayheadBtn,
      body:not(.mode-read) #pagedPlayheadBtn {
        opacity: 0;
        pointer-events: none;
      }
      ::highlight(reader-dict-lookup) {
        background: color-mix(in srgb, var(--accent-read, #4caf50) 60%, transparent);
        /* NO underline: the wavy decoration rendered as a squiggle to the LEFT
           of the column in vertical-rl (and Chromium dragged it across the
           furigana line too) — theme.css already dropped it for the same
           reason; this injected copy was overriding that. The 60% fill alone
           marks the word. */
        text-decoration-skip-ink: none;
      }
    `;
    document.head.appendChild(s);
  }

  // The reader view stays display:flex once created; show/hide toggles VISIBILITY
  // + pointerEvents, NOT display — so the heavy vertical-rl layout (thousands of
  // chunks over a huge canvas) is computed ONCE and never re-run on a mode switch.
  // display:none was discarding the layout and re-running it on every read-entry —
  // the Android "settling" lag (iOS renders horizontal, so it was cheap there).
  // "Hidden" = no view yet, or visibility:hidden (display:none kept for back-compat).
  // ── transcription progress pill (read mode) ──
  let _syncPillEl = null;
  function _syncPillTick() {
    try {
      let st = null;
      const show = !_readerHidden() && !document.hidden && document.body.classList.contains('mode-read');
      if (show) { try { st = window.autoTranscribe?.progressState?.(); } catch (_) { st = null; } }
      if (!st) { if (_syncPillEl) _syncPillEl.classList.remove('on'); return; }
      if (!_syncPillEl) {
        _syncPillEl = document.createElement('div');
        _syncPillEl.id = 'pagedSyncPill';
        _syncPillEl.innerHTML = '<span class="psy-label"></span><div class="psy-track"><div class="psy-fill"></div></div>';
        document.body.appendChild(_syncPillEl);
      }
      const pct = Math.round((st.progress || 0) * 100);
      const t = (k, d) => (window.i18n?.t?.(k, d) || d);
      let label = t('at.generating', 'Generating subtitles on device…');
      if (pct > 0) label += ' ' + pct + '%';
      // A long book sits at "0%" overall for a while: show what is ready
      // ahead of the listener instead, once there is some.
      const aheadMin = Math.floor((st.aheadMs || 0) / 60000);
      if (aheadMin >= 1) label += ' · ' + window.i18n.fmt('at.ready_ahead', { n: aheadMin });
      else if (st.coveragePct >= 0) label += ' · ' + t('at.overall', 'overall') + ' ' + st.coveragePct + '%';
      _syncPillEl.querySelector('.psy-label').textContent = label;
      const fill = _syncPillEl.querySelector('.psy-fill');
      if (pct > 0) { fill.classList.remove('idle'); fill.style.width = pct + '%'; }
      else { fill.classList.add('idle'); fill.style.width = ''; }
      _syncPillEl.classList.add('on');
    } catch (_) {}
  }
  setInterval(_syncPillTick, 900);

  // Audio duration pre-warm: the uncovered-region estimate (set-playhead /
  // PLAY past the transcription frontier) needs the full duration, which
  // used to arrive only once the player had loaded the file — a fresh title
  // opened straight into read mode had none. Ask native for it right away.
  function _probeDurLater(path) {
    try {
      if (_knownDurMs([]) > 60000) return;
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      if (!bg || typeof bg.probeDuration !== 'function' || !path) return;
      const tid = window._activeTitleId;
      bg.probeDuration({ path }).then((r) => {
        const ms = Math.floor(Number(r && r.durationMs) || 0);
        if (ms > 60000 && tid && tid === window._activeTitleId) { window._abKnownDur = { tid, ms }; _rememberDurMs(ms); }
      }).catch(() => {});
    } catch (_) {}
  }

  // Audio time (ms) of the page on screen, for the transcriber's first job:
  // alignment map / aligner extrapolation / char-fraction × duration.
  window._pagedReadPosHintMs = function () {
    try {
      const ch = _visibleEdgeChunk();
      if (!ch) return null;
      const cues = pagedCues?.length ? pagedCues : (window.__abCues || []);
      const i = chunks.indexOf(ch);
      if (pagedChunkToCue && pagedChunkToCue[i] >= 0 && cues[pagedChunkToCue[i]]) return cues[pagedChunkToCue[i]].startMs;
      const e = _estAudioMsFor(ch, cues);
      return (e && Number.isFinite(e.est)) ? e.est : null;
    } catch (_) { return null; }
  };
  let _hintTimer = null;
  function _scheduleReadHint() {
    if (_hintTimer) clearTimeout(_hintTimer);
    _hintTimer = setTimeout(() => {
      _hintTimer = null;
      try {
        const tid = window._activeTitleId;
        if (!tid || !window.autoTranscribe?.isActiveFor?.(tid) || !window.autoTranscribe.hintPosition) return;
        const h = window._pagedReadPosHintMs();
        if (Number.isFinite(h) && h > 0) window.autoTranscribe.hintPosition(h);
      } catch (_) {}
    }, 2500);
  }

  function _readerHidden() {
    return !viewEl || viewEl.style.visibility === 'hidden' || viewEl.style.display === 'none';
  }

  function ensureView() {
    if (viewEl) return viewEl;
    ensureStylesheet();
    viewEl = document.createElement('div');
    viewEl.id = 'readingPagedView';
    Object.assign(viewEl.style, {
      // Created hidden + non-interactive, but display:flex so layout computes once.
      display: 'flex',
      visibility: 'hidden',
      pointerEvents: 'none',
      position: 'fixed',
      // Top inset = safe-area + 48px clears the shell header (which is
      // fixed at top: safe-area, height: 48px, z-index 9000). With this,
      // mode tabs and shell controls are visible AND tappable above the
      // paged reader, restoring mode switching.
      top: 'calc(env(safe-area-inset-top, 0px) + 48px)',
      left: '0', right: '0', bottom: '0',
      background: '#000', zIndex: '2800', flexDirection: 'column',
      transition: 'transform .22s ease, opacity .18s ease'
    });
    // No custom top/bottom bars — shell header above (mode tabs, timer,
    // play, menu) is the only chrome. Tap empty space toggles it.
    viewEl.innerHTML = `
      <div id="readingPagedContent" style="
        flex:1;
        padding: 16px 0;
        box-sizing: border-box;
      ">
        <div id="readingPagedInner">
          <div style="font-size:.9rem;color:#888;text-align:center;margin-top:30vh;">
            Loading…
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(viewEl);

    scrollEl = viewEl.querySelector('#readingPagedContent');
    innerEl  = viewEl.querySelector('#readingPagedInner');
    ensureProgressStrip();
    // ensurePlayheadBtn() removed 2026-05-29 — replaced by the dict
    // popup's "Set playhead" section.

    setupTouch();
    setupMouse();   // macOS shell only (no-op elsewhere)
    setupScrollTracking();
    setupResize();
    // Floating playhead button removed 2026-05-29 — its functionality
    // now lives in the dict popup's "Set playhead" section in reader
    // mode (see setupPlayheadHandler in enhanced-dictionary.js).
    // Tearing down any prior instance in case a hot-reload leaves one
    // behind in the DOM.
    document.getElementById('pagedPlayheadBtn')?.remove();
    return viewEl;
  }

  // Page navigation. With `direction: rtl` on the scroll container,
  // scrollLeft = 0 at the rightmost edge (= start of vertical-rl
  // content). scrollBy({left: +cw}) advances forward (view moves left
  // through content).
  //
  //   dir = +1  → next page (forward in book)  → scrollBy({left: +cw})
  //   dir = -1  → prev page (back in book)     → scrollBy({left: -cw})
  function pageNav(dir) {
    if (!scrollEl) return;
    cw = scrollEl.clientWidth;
    scrollEl.scrollBy({ left: dir * cw, behavior: 'smooth' });
  }

  // Tap empty space toggles the shell header (mode tabs / timer / play
  // / menu). The paged reader has no chrome of its own anymore — delegate to
  // shell.js's toggleChrome so its `chromeHidden` module var stays in sync.
  // (Bug fixed 2026-08-30: this used to toggle the class directly, which
  // desynced shell.js's own tracked state — the NEXT tap anywhere else, e.g.
  // over a video, would then re-apply the SAME state instead of flipping it,
  // making the header look stuck / unresponsive to the first tap.)
  function toggleChrome() {
    if (typeof window.shellToggleChrome === 'function') window.shellToggleChrome();
    else document.body.classList.toggle('chrome-hidden');
  }

  // Is the tap point ON actual chunk text (vs empty margin / between
  // chunks)? Uses elementFromPoint to find what's directly under finger.
  // Returns the chunk if the tap hit chunk text, otherwise null.
  function chunkAtTapPoint(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el) return null;
    // Walk up looking for .reading-chunk; if we hit innerEl first, not on a chunk.
    let cur = el;
    while (cur && cur !== innerEl && cur !== document.body) {
      if (cur.classList?.contains('reading-chunk')) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  function setupTouch() {
    let sx = 0, sy = 0, tStart = 0;
    let dismissedPopupOnStart = false;
    let dismissedSelectionOnStart = false;
    // iOS WKWebView with `-webkit-overflow-scrolling: touch` on a
    // horizontal-scroll container consumes vertical drag gestures —
    // the native scroll engine takes the touch and touchend never
    // fires for the gesture (only touchstart + bouncy touchmoves).
    // So we can't detect down-swipes in touchend; we have to spot
    // them mid-gesture in touchmove and act immediately. swipeFired
    // is a per-gesture latch so a single down-swipe doesn't fire
    // togglePlayPause N times across consecutive touchmove events.
    let swipeFired = false;
    // SLOW vertical drag = playback speed (up faster, down slower). A QUICK
    // down-flick stays the play/pause toggle; the two are told apart by how
    // long the finger took to cross the threshold.
    // Told apart by SPEED, not duration: a flick covers ground fast, a speed
    // drag crawls. (An elapsed-time gate didn't work — iOS stops delivering
    // touchmove on this horizontally-scrollable container once a vertical
    // gesture is a few hundred ms old, so the slow drag never reached it.)
    // Three outcomes for a vertical gesture, in order of certainty:
    //   • fast flick (>= SPEED_FLICK_V)      → play/pause, fires mid-gesture
    //   • slow AND sustained                 → speed drag
    //   • anything else                      → play/pause, resolved on release
    // The middle case needs both a distance and a DWELL: an ordinary swipe is
    // over in ~150 ms, so requiring the finger to still be travelling slowly
    // after SPEED_DWELL_MS keeps normal swipes out of the speed drag.
    const SPEED_FLICK_V = 0.55;   // px/ms — at or above this it's unmistakably a flick
    const SPEED_DWELL_MS = 200;   // finger must still be down and slow after this
    const SPEED_MIN_PX = 24;      // committed vertical travel before the drag is ours
    const SPEED_PX_PER_X = 320;   // px of travel for 1.00× of change
    const SPEED_MIN = 1.0, SPEED_MAX = 2.0;
    let speedMode = false, speedBase = 1, speedAnchorY = 0, speedLastApply = 0, speedTarget = 1;
    let speedIdleTimer = null, moveN = 0;
    function _speedShow(on) { try { document.body.classList.toggle('kadoki-speed-adjust', !!on); } catch (_) {} }
    scrollEl.addEventListener('touchstart', (e) => {
      if (!e.touches?.[0]) return;
      sx = e.touches[0].clientX; sy = e.touches[0].clientY;
      tStart = Date.now();
      dismissedPopupOnStart = false;
      dismissedSelectionOnStart = false;
      swipeFired = false;
      moveN = 0;
      const popup = document.getElementById('dictPopup');
      if (popup && popup.style.display !== 'none' && !popup.contains(e.target)) {
        // Route through enhanced-dictionary's hidePopup so its
        // maybeResumeAfterLookup() hook fires — dismissing the popup
        // by setting display:none directly skipped the resume-audio
        // side-effect. Falls back to the inline nuke if the global
        // helper isn't present (shouldn't happen, but safe).
        try {
          if (typeof window.hideDictPopup === 'function') {
            window.hideDictPopup();
          } else {
            popup.style.display = 'none';
            popup.innerHTML = '';
            try { window._clearReaderDictHighlight?.(); } catch (er) {}
          }
        } catch (er) {
          popup.style.display = 'none';
          popup.innerHTML = '';
        }
        dismissedPopupOnStart = true;
      }
      // If a sentence is selected and this tap is OUTSIDE the menu, clear
      // the selection (and don't also fire a lookup).
      const menu = document.getElementById('pagedSelectionMenu');
      if (selectedCue && (!menu || !menu.contains(e.target))) {
        clearSelection();
        dismissedSelectionOnStart = true;
      }
      // Long-press / swipe-up gestures removed — they conflicted with
      // iOS system text selection (long-press is the OS handle for
      // copy/translate) and with card-mode's up-swipe-to-Anki. The
      // playhead-from-here button in the shell header is now the
      // dedicated way to set the play position from the reader view.
    }, { passive: true });
    // Mid-gesture down-swipe detection. On Android this fires
    // reliably; on iOS WKWebView the legacy scroll engine consumes
    // touchmove on horizontally-scrollable containers before JS
    // sees it (confirmed 2026-05-29 — touch-action: pan-x,
    // removing -webkit-overflow-scrolling: touch, and a document
    // capture-phase fallback all failed to engage). Leaving the
    // detection in place for Android + future iOS WebKit
    // improvements; iOS users use the header PLAY button.
    scrollEl.addEventListener('touchmove', (e) => {
      // `swipeFired` latches a one-shot gesture (the play/pause flick) so it
      // can't repeat — but a speed drag is CONTINUOUS and sets the same latch
      // to suppress the tap path, so it has to be let through here or the
      // drag never sees another move event.
      if ((swipeFired && !speedMode) || physDragging) return;
      const t = e.touches?.[0];
      if (!t) return;
      const dxRaw = t.clientX - sx, dyRaw = t.clientY - sy;
      const adx = Math.abs(dxRaw), ady = Math.abs(dyRaw);
      const elapsed = Date.now() - tStart;
      const vertical = ady > adx * 1.5 && adx < 50;
      const inShade = !!window._inSystemGestureZone?.(sy);
      const vel = ady / Math.max(1, elapsed);        // px/ms since finger-down
      // CLAIM the gesture. Without this iOS hands a sustained vertical drag on
      // this (horizontally scrolling) container to the native scroll engine
      // and simply stops delivering touchmove — measured on device: events die
      // after ~20 px, which is why the speed drag latched (haptic fired) and
      // then never moved. preventDefault needs the listener to be non-passive.
      if (vertical && ady > 8 && !inShade && (window._pagedAudioPath || window._bgPlaying)) {
        try { if (e.cancelable) e.preventDefault(); } catch (_) {}
      }
      if (moveN < 8) {
        moveN++;
        try { window._diag?.('[paged-diag] gesture move#' + moveN + ' dx=' + Math.round(dxRaw) + ' dy=' + Math.round(dyRaw) + ' t=' + elapsed + 'ms v=' + vel.toFixed(2) + ' vert=' + vertical + ' audio=' + !!(window._pagedAudioPath || window._bgPlaying)); } catch (_) {}
      }
      // --- speed drag ---
      // Once it has started the gesture is ONLY speed: up/down changes the
      // rate, sideways movement is ignored (no page pull, no cue swipe).
      if (speedMode) {
        try { if (e.cancelable) e.preventDefault(); } catch (_) {}
        const want = Math.max(SPEED_MIN, Math.min(SPEED_MAX,
          Math.round((speedBase + (speedAnchorY - t.clientY) / SPEED_PX_PER_X) * 100) / 100));
        if (want !== speedTarget) {
          speedTarget = want;
          try { window.kadokiSpeedHud?.show(want); } catch (_) {}
          const now = Date.now();
          if (now - speedLastApply > 90) {   // live feedback, throttled off the bridge
            speedLastApply = now;
            try { window.setActivePlaybackRate?.(want, true); } catch (_) {}
          }
        }
        // Backstop: iOS can stop delivering events for a gesture it claimed,
        // and then touchend never arrives — commit on a lull instead.
        // Backstop: if the gesture is ever claimed anyway, touchend may never
        // arrive — persist after a lull, but STAY in the drag so a finger held
        // still and then moved again doesn't re-anchor and jump.
        if (speedIdleTimer) clearTimeout(speedIdleTimer);
        speedIdleTimer = setTimeout(() => { speedIdleTimer = null; _commitSpeed(); }, 900);
        return;
      }
      if (!speedMode && vertical && ady > SPEED_MIN_PX && elapsed > SPEED_DWELL_MS && vel < SPEED_FLICK_V && !inShade &&
          (window._pagedAudioPath || window._bgPlaying)) {
        speedMode = true;
        window._kSpeedDragActive = true;  // the physics page drag stands down
        swipeFired = true;              // this gesture is ours; no toggle, no tap
        speedBase = (typeof window.effectivePlaybackRate === 'function')
          ? window.effectivePlaybackRate() : (window.audioPlaybackRate || 1);
        speedBase = Math.max(SPEED_MIN, Math.min(SPEED_MAX, speedBase));
        speedTarget = speedBase;
        speedAnchorY = t.clientY;       // anchor HERE so the rate doesn't jump
        _speedShow(true);
        try { window.kadokiSpeedHud?.show(speedBase); } catch (_) {}
        try { window.kHaptic?.(); } catch (_) {}
        log('[speed] drag begin at ' + speedBase.toFixed(2) + '×');
        try { window._diag?.('[paged-diag] speed drag begin ' + speedBase.toFixed(2) + '×'); } catch (_) {}
        return;
      }
      // Only an unmistakable FLICK fires mid-gesture; a slower swipe is still
      // undecided here (it may yet become a speed drag) and is resolved on
      // release instead. Down-swipes that began in the OS shade zone are
      // ignored so pulling the shade down doesn't toggle playback.
      if (dyRaw > 30 && vertical && vel >= SPEED_FLICK_V && !inShade) {
        swipeFired = true;
        log('[swipe] down dy=' + Math.round(dyRaw) + ' dx=' + Math.round(dxRaw) + ' v=' + vel.toFixed(2));
        try { handleSwipeDown(); } catch (err) { log('[swipe] handler error:', err?.message); }
      }
    }, { passive: false });
    // Commit the speed drag (and keep the readout up briefly so the user sees
    // where it landed).
    const _commitSpeed = () => {
      try { window.setActivePlaybackRate?.(speedTarget, false); } catch (_) {}
    };
    const _endSpeedDrag = () => {
      if (speedIdleTimer) { clearTimeout(speedIdleTimer); speedIdleTimer = null; }
      window._kSpeedDragActive = false;
      if (!speedMode) return;
      speedMode = false;
      log('[speed] drag end at ' + speedTarget.toFixed(2) + '×');
      try { window._diag?.('[paged-diag] speed drag end ' + speedTarget.toFixed(2) + '×'); } catch (_) {}
      _commitSpeed();
      try { window.kHaptic?.(); } catch (_) {}
      setTimeout(() => _speedShow(false), 900);
      try { window.kadokiSpeedHud?.hide(900); } catch (_) {}
    };
    scrollEl.addEventListener('touchend', _endSpeedDrag, { passive: true });
    scrollEl.addEventListener('touchcancel', _endSpeedDrag, { passive: true });

    scrollEl.addEventListener('touchend', (e) => {
      if (swipeFired || physDragging) return; // swipe / physics drag owns the gesture
      const t = e.changedTouches?.[0];
      if (!t) return;
      const dxRaw = t.clientX - sx, dyRaw = t.clientY - sy;
      const adx = Math.abs(dxRaw), ady = Math.abs(dyRaw);
      const elapsed = Date.now() - tStart;
      // A down-swipe that wasn't fast enough to fire mid-gesture, and never
      // became a speed drag, resolves here on release.
      if (dyRaw > 30 && ady > adx * 1.5 && adx < 50 && !window._inSystemGestureZone?.(sy)) {
        swipeFired = true;
        log('[swipe] down (on release) dy=' + Math.round(dyRaw) + ' t=' + elapsed + 'ms');
        try { handleSwipeDown(); } catch (err) { log('[swipe] handler error:', err?.message); }
        return;
      }
      // Treat any motion as scroll/abort the tap path below.
      if (ady > 14 || adx > 14) return;
      if (elapsed > 400) return;
      // Tap path. Check the caret at the tap point to know if we hit
      // actual text. elementFromPoint returns the chunk container even
      // for whitespace between glyphs, which produced the "dictionary
      // looks up a blank result" bug. Use caretRangeFromPoint and
      // inspect the character actually under the finger.
      if (dismissedPopupOnStart || dismissedSelectionOnStart) {
        if (dismissedPopupOnStart) window._dictPopupDismissedTs = Date.now();
        return; // dismiss-only tap; no chrome toggle, no lookup
      }
      // Vision word overlays sit ABOVE the text: caretRangeFromPoint can't
      // see through them, so hitTextChar came back false and the tap fell
      // into toggleChrome. The overlay's own click handler does the
      // (word-quantized) lookup — this path just steps aside.
      const _el0 = document.elementFromPoint(t.clientX, t.clientY);
      if (_el0 && _el0.closest && _el0.closest('#kvReadHits')) return;
      if (hitTextChar(t.clientX, t.clientY)) {
        lookupAt(t.clientX, t.clientY);
      } else if (!window.KADOKI_VISION) {
        // Vision: NO tap-empty-space chrome toggle — the transport ornament
        // has a dedicated top-bar button; mis-aimed gaze pinches kept
        // flipping the bar.
        toggleChrome();
      }
    }, { passive: true });
  }

  // macOS shell: a mouse click acts like a tap (dictionary lookup / chrome
  // toggle), mirroring setupTouch's tap gate. Holding CMD hands the gesture
  // to the browser for native text selection (see the kadoki-mac-select
  // body class toggled at boot below).
  function setupMouse() {
    if (!window.KADOKI_MAC) return;
    let mx = 0, my = 0, mStart = 0;
    let dismissedOnDown = false;
    scrollEl.addEventListener('mousedown', (e) => {
      mx = e.clientX; my = e.clientY;
      mStart = Date.now();
      dismissedOnDown = false;
      if (e.metaKey) return;
      const popup = document.getElementById('dictPopup');
      if (popup && popup.style.display !== 'none' && !popup.contains(e.target)) {
        try {
          if (typeof window.hideDictPopup === 'function') window.hideDictPopup();
          else { popup.style.display = 'none'; popup.innerHTML = ''; }
        } catch (er) { popup.style.display = 'none'; popup.innerHTML = ''; }
        dismissedOnDown = true;
      }
      const menu = document.getElementById('pagedSelectionMenu');
      if (selectedCue && (!menu || !menu.contains(e.target))) {
        clearSelection();
        dismissedOnDown = true;
      }
    });
    scrollEl.addEventListener('click', (e) => {
      if (e.metaKey) return;               // CMD-click = selection, never lookup
      if (physDragging) return;
      if (Math.abs(e.clientX - mx) > 14 || Math.abs(e.clientY - my) > 14) return;
      if (Date.now() - mStart > 400) return;
      if (dismissedOnDown) {
        window._dictPopupDismissedTs = Date.now();
        return; // dismiss-only click; no chrome toggle, no lookup
      }
      if (hitTextChar(e.clientX, e.clientY)) {
        lookupAt(e.clientX, e.clientY);
      } else {
        toggleChrome();
      }
    });
  }

  // macOS boot shim for the reader: clicks are lookups, so suppress the text
  // caret/I-beam unless CMD is held (which flips native selection back on).
  // iOS/Android are untouched — their long-press copy/translate depends on
  // the reader staying selectable.
  if (window.KADOKI_MAC) {
    const installMacSelectMode = () => {
      try {
        document.body.classList.add('kadoki-mac');
        const st = document.createElement('style');
        st.textContent =
          'body.kadoki-mac:not(.kadoki-mac-select) #readingPagedInner,' +
          'body.kadoki-mac:not(.kadoki-mac-select) #readingPagedInner * {' +
          ' -webkit-user-select: none; user-select: none; cursor: pointer; }';
        document.head.appendChild(st);
        const setSel = (on) => { try { document.body.classList.toggle('kadoki-mac-select', !!on); } catch (_) {} };
        document.addEventListener('keydown', (e) => { if (e.key === 'Meta') setSel(true); });
        document.addEventListener('keyup', (e) => { if (e.key === 'Meta') setSel(false); });
        window.addEventListener('blur', () => setSel(false));
        // With the chrome hidden, the reserved strip above the reader (where
        // the header normally sits) belongs to no element but <body> — clicks
        // there should toggle the chrome just like empty text area does.
        document.addEventListener('click', (e) => {
          if (!document.body.classList.contains('mode-read')) return;
          if (e.target !== document.body && e.target !== document.documentElement) return;
          try { toggleChrome(); } catch (_) {}
        });
      } catch (_) {}
    };
    if (document.body) installMacSelectMode();
    else document.addEventListener('DOMContentLoaded', installMacSelectMode);
  }

  // True when the caret at (x,y) lands on a non-whitespace/non-punctuation
  // character inside a reading chunk. Used to reject empty-space taps
  // before they trigger a dict lookup of "" or " " or "「".
  function hitTextChar(x, y) {
    let caret = document.caretRangeFromPoint?.(x, y) ||
                document.caretPositionFromPoint?.(x, y);
    if (!caret) return false;
    const node = caret.startContainer || caret.offsetNode;
    const off  = (caret.startContainer ? caret.startOffset : caret.offset) | 0;
    if (!node || node.nodeType !== 3) {
      // Element caret — WebKit resolves taps exactly on a <ruby> boundary to
      // the element, not a text node. If the point is on a ruby, it IS a text
      // tap (lookupAt's geometry resolver will find the char).
      try {
        const el = document.elementFromPoint(x, y);
        return !!(el && innerEl.contains(el) && el.closest && el.closest('ruby'));
      } catch (_) { return false; }
    }
    if (!innerEl.contains(node)) return false;
    // Confirm we're inside a chunk (rejects taps that fall on the
    // padding region between chunks).
    let cur = node.parentNode, inChunk = false;
    while (cur && cur !== innerEl) {
      if (cur.classList?.contains('reading-chunk')) { inChunk = true; break; }
      cur = cur.parentNode;
    }
    if (!inChunk) return false;
    // Check the character AT the caret position (or just before, for
    // end-of-text-node caret positions).
    const txt = node.nodeValue || '';
    let ch = txt[off] || txt[off - 1] || '';
    // Whitespace, full-width space, punctuation, brackets → not text.
    if (!ch || /[\s　「」『』、。・…！？!?,.;:""'']/u.test(ch)) return false;
    // The caret snaps to the NEAREST text position however far away it is: a
    // tap in the empty space after a short paragraph-end column resolved to
    // text several lines off and looked that word up (worst in generated
    // books — long paragraphs, one big blank after each). Require the
    // character to sit under or right beside the finger.
    return _charNearPoint(node, off, x, y);
  }
  function _charNearPoint(node, off, x, y) {
    try {
      const len = (node.nodeValue || '').length;
      // Ruby base text: Range rects report the annotation lane; use the element.
      const rubyEl = node.parentElement && node.parentElement.closest && node.parentElement.closest('ruby');
      const rects = [];
      if (rubyEl) rects.push(rubyEl.getBoundingClientRect());
      else {
        const r = document.createRange();
        for (const o of [off, off - 1]) {
          if (o < 0 || o >= len) continue;
          r.setStart(node, o); r.setEnd(node, o + 1);
          for (const rc of r.getClientRects()) rects.push(rc);
        }
      }
      if (!rects.length) return true;   // no geometry to judge by → keep the old behaviour
      for (const rc of rects) {
        if (!(rc.width > 0.5 && rc.height > 0.5)) continue;
        const glyph = rubyEl ? Math.min(rc.width, rc.height) : Math.max(rc.width, rc.height);
        const dx = Math.max(rc.left - x, 0, x - rc.right);
        const dy = Math.max(rc.top - y, 0, y - rc.bottom);
        if (Math.hypot(dx, dy) <= Math.max(6, glyph * 0.6)) return true;
      }
      return false;
    } catch (_) { return true; }
  }

  // ---------- Swipe gestures ----------

  function handleSwipeUp(x, y) {
    log(`handleSwipeUp: cues=${pagedCues?.length || 0} mapsReady=${!!pagedCueToChunk}`);
    // Select the cue under the swipe origin.
    const caret = document.caretRangeFromPoint?.(x, y) ||
                  document.caretPositionFromPoint?.(x, y);
    if (!caret) { log('handleSwipeUp: no caret'); return; }
    const node = caret.startContainer || caret.offsetNode;
    if (!node || !innerEl.contains(node)) { log('handleSwipeUp: node not in innerEl'); return; }
    let cur = node.parentNode, chunk = null;
    while (cur && cur !== innerEl) {
      if (cur.classList?.contains('reading-chunk')) { chunk = cur; break; }
      cur = cur.parentNode;
    }
    if (!chunk) return;
    const offset = (caret.startContainer ? caret.startOffset : caret.offset) | 0;
    // Build flatText + charIndex for findCueForTap.
    const tns = [];
    let flat = '';
    const walker = document.createTreeWalker(chunk, NodeFilter.SHOW_TEXT, null);
    let n;
    while ((n = walker.nextNode())) { tns.push(n); flat += n.nodeValue; }
    let acc = 0, charIndex = -1;
    for (const tn of tns) {
      if (tn === node) { charIndex = acc + offset; break; }
      acc += tn.nodeValue.length;
    }
    if (charIndex < 0) charIndex = 0;
    const found = findCueForTap(chunk, flat, charIndex);
    if (!found?.cue) {
      log('handleSwipeUp: no cue at swipe point');
      return;
    }
    selectCue(found.cue, found.idx, chunk);
  }

  function handleSwipeDown() {
    if (selectedCue) {
      playFromSelection();
      return;
    }
    // Match the shell PLAY button exactly. shellTogglePlay → in read
    // mode → toggleReadingPlayback, which has the full fallback chain
    // for audiobook source + startMs + state-based pause/resume/play.
    // Don't duplicate that logic here — any drift between the two
    // paths becomes "play button works but down-swipe doesn't".
    if (typeof window.shellTogglePlay === 'function') {
      try { window.shellTogglePlay(); return; } catch (_) {}
    }
    if (typeof window.toggleReadingPlayback === 'function') {
      try { window.toggleReadingPlayback(); return; } catch (_) {}
    }
    // Last-resort local fallback in case the shell helpers aren't
    // loaded for some reason.
    togglePlayPause();
  }

  // ---------- Selection state + visual ----------

  function selectCue(cue, idx, chunk) {
    selectedCue = { cue, idx, chunk };
    // Paint the cue's text in mode-color (no bg) via a separate highlight
    // key from cue-active.
    paintSelectionHighlight(chunk, cue.text);
    showSelectionMenu();
    // Stash the lookupContext so the global "+ Anki" path picks up the
    // cue when the user taps the menu's Anki button (and so the down-
    // swipe play-from-selection knows the cue).
    try {
      window.lookupContext = {
        source: 'paged-reader',
        sentence: String(cue.text || '').trim(),
        card: null,
        cueAudioPath: pagedAudioPath || null,
        cueStartMs:   Number.isFinite(cue.startMs) ? cue.startMs : null,
        cueEndMs:     Number.isFinite(cue.endMs)   ? cue.endMs   : null,
        cueIndex:     idx
      };
    } catch (e) {}
  }

  function paintSelectionHighlight(chunk, text) {
    if (!window.CSS?.highlights || typeof Highlight === 'undefined') return;
    // Reuse setCueRangeHighlight's text-walk by inlining a similar mapping.
    const textNodes = [];
    let flat = '';
    const walker = document.createTreeWalker(chunk, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        let p = n.parentNode;
        while (p && p !== chunk) {
          if (p.tagName === 'RT' || p.tagName === 'RP') return NodeFilter.FILTER_REJECT;
          p = p.parentNode;
        }
        return n.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    let n;
    while ((n = walker.nextNode())) { textNodes.push(n); flat += n.nodeValue; }
    if (!flat) return;
    const normCue = normalizeJP(text);
    if (!normCue) return;
    const normFlat = normalizeJP(flat);
    const normStart = normFlat.indexOf(normCue);
    if (normStart < 0) return;
    const normEnd = normStart + normCue.length;
    const STRIP = /[\s　「」『』、。・…！？!?,.;:""'']/;
    let rawStart = -1, rawEnd = flat.length, np = 0;
    for (let i = 0; i < flat.length; i++) {
      if (rawStart < 0 && np >= normStart && !STRIP.test(flat[i])) rawStart = i;
      if (np >= normEnd) { rawEnd = i; break; }
      if (!STRIP.test(flat[i])) np++;
    }
    if (rawStart < 0) return;
    while (rawEnd < flat.length && STRIP.test(flat[rawEnd])) rawEnd++;
    let acc = 0, sNode = null, sOff = 0, eNode = null, eOff = 0;
    for (const tn of textNodes) {
      const next = acc + tn.nodeValue.length;
      if (sNode === null && rawStart < next) { sNode = tn; sOff = rawStart - acc; }
      if (rawEnd <= next) { eNode = tn; eOff = rawEnd - acc; break; }
      acc = next;
    }
    if (!sNode) return;
    if (!eNode) { eNode = textNodes[textNodes.length - 1]; eOff = eNode.nodeValue.length; }
    try {
      const r = new Range();
      r.setStart(sNode, sOff);
      r.setEnd(eNode, Math.min(eOff, eNode.nodeValue.length));
      if (!selectionHighlight) selectionHighlight = new Highlight();
      selectionHighlight.clear();
      selectionHighlight.add(r);
      CSS.highlights.set('reader-selection', selectionHighlight);
      if (scrollEl) void scrollEl.offsetWidth;
    } catch (e) {}
  }

  function clearSelection() {
    selectedCue = null;
    try { selectionHighlight?.clear?.(); } catch (_) {}
    try { CSS.highlights?.delete?.('reader-selection'); } catch (_) {}
    hideSelectionMenu();
  }

  // ---------- Selection menu (COPY / Anki / Play) ----------

  function showSelectionMenu() {
    if (!selectedCue) return;
    let menu = document.getElementById('pagedSelectionMenu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'pagedSelectionMenu';
      // ANKI button intentionally removed — the dict popup's "+ Anki"
      // is the only correct path because that's where the waveform-
      // editor → slice → send pipeline lives. Tap a word in the
      // selected cue → dict popup → + Anki, and you get the same
      // sentence + audio range as a Card-mode send.
      menu.innerHTML = `
        <button data-action="copy">COPY</button>
        <button data-action="play">▶ PLAY</button>
      `;
      document.body.appendChild(menu);
      menu.addEventListener('click', onSelectionMenuClick);
      menu.addEventListener('touchend', onSelectionMenuClick, { passive: false });
    }
    // Position near the selected text — use the highlight's bbox.
    const hl = window.CSS?.highlights?.get?.('reader-selection');
    let rect = null;
    if (hl) for (const r of hl) { rect = r.getBoundingClientRect(); break; }
    const vw = window.innerWidth, vh = window.innerHeight;
    menu.style.display = 'flex';
    const mw = menu.offsetWidth || 220, mh = menu.offsetHeight || 36;
    let left, top;
    if (rect && rect.width) {
      // Center horizontally on the rect; place above unless no room.
      left = Math.max(8, Math.min(vw - mw - 8, rect.left + rect.width / 2 - mw / 2));
      top = (rect.top - mh - 8 >= 8) ? rect.top - mh - 8 : Math.min(vh - mh - 8, rect.bottom + 8);
    } else {
      left = (vw - mw) / 2;
      top = vh - mh - 32;
    }
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  function hideSelectionMenu() {
    const menu = document.getElementById('pagedSelectionMenu');
    if (menu) menu.style.display = 'none';
  }

  let _menuFiring = false;
  function onSelectionMenuClick(e) {
    if (_menuFiring) return;
    const btn = e.target.closest('button');
    if (!btn) return;
    _menuFiring = true;
    try { if (e.cancelable) e.preventDefault(); } catch (_) {}
    e.stopPropagation();
    const action = btn.dataset.action;
    const cue = selectedCue?.cue;
    setTimeout(() => { _menuFiring = false; }, 400);
    if (!cue) return;
    if (action === 'copy') {
      try { navigator.clipboard?.writeText?.(cue.text || ''); } catch (_) {}
    } else if (action === 'anki') {
      sendSelectionToAnki();
    } else if (action === 'play') {
      playFromSelection();
    }
  }

  async function sendSelectionToAnki() {
    if (!selectedCue || typeof window.sendToAnki !== 'function') return;
    const cue = selectedCue.cue;
    let imageData = '';
    try {
      if (window._activeTitleId && window.titleStore?.list) {
        const titles = await window.titleStore.list();
        const t = titles.find(x => x.id === window._activeTitleId);
        if (t?.attachments?.cover?.dataUri) imageData = t.attachments.cover.dataUri;
      }
    } catch (_) {}
    await window.sendToAnki({ expression: cue.text || '', imageData });
  }

  // ---------- Play from selection ----------

  async function getCurrentPlayMs() {
    try {
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      const s = await bg?.getState?.();
      return Number.isFinite(s?.positionMs) ? s.positionMs : null;
    } catch (_) { return null; }
  }

  async function playFromSelection() {
    if (!selectedCue) return;
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (!bg) return;
    const cue = selectedCue.cue;
    if (!Number.isFinite(cue?.startMs)) return;
    try { await bg.seek({ ms: Math.round(cue.startMs) }); } catch (_) {}
    try { await bg.play?.(); } catch (_) {}
    // Selection is consumed.
    clearSelection();
  }

  // Last-resort local fallback used by handleSwipeDown if the shell
  // helpers (window.shellTogglePlay / window.toggleReadingPlayback)
  // somehow aren't loaded. The shell path is the canonical one — it
  // knows about audiobook source resolution, cue startMs, and the
  // pause/resume/fresh-play branching that the PLAY button uses.
  async function togglePlayPause() {
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (!bg) return;
    try {
      const s = await bg.getState?.();
      if (s?.playing) await bg.pause?.();
      else await bg.play?.();
    } catch (_) {}
  }

  async function sendChunkToAnki(chunk) {
    if (!chunk || typeof window.sendToAnki !== 'function') return;
    const sentence = chunk.textContent.trim();
    if (!sentence) return;
    // Cover image: pull from the active title if available.
    let imageData = null;
    try {
      if (window._activeTitleId && window.titleStore?.list) {
        const titles = await window.titleStore.list();
        const t = titles.find(x => x.id === window._activeTitleId);
        if (t?.attachments?.cover?.dataUri) imageData = t.attachments.cover.dataUri;
      }
    } catch (e) {}
    window.lookupContext = {
      source: 'paged-reader',
      sentence,
      card: null,
      cueAudioPath: null,
      cueStartMs: null,
      cueEndMs: null
    };
    await window.sendToAnki({ expression: sentence, imageData });
  }

  // Find the SRT cue whose text covers the tapped charIndex inside `chunk`.
  // Locates each candidate cue's normalized text inside the chunk's
  // normalized text, picks the one whose range contains the tap. If no
  // cue maps to this chunk, returns null.
  // Expected audio ms for a position inside a chunk, from the aligner's
  // inverse anchor mapping. Null when no live aligner (normal SRT titles —
  // their cue↔chunk maps make text-scan collisions moot). Used to reject
  // tap→cue candidates whose TIME is nowhere near the tapped BOOK position:
  // with thousands of short phrase cues, identical text elsewhere in the
  // book used to win the text scan and seek the audio to a random spot.
  const TAP_TIME_BOUND_MS = 180000;
  function expectedMsAtChunkPos(chunk, charIndex) {
    try {
      if (!window.autoAlign?.msForProgress || !chunks.length) return null;
      const lastC = chunks[chunks.length - 1];
      const total = parseInt(lastC.dataset.charOffset || '0', 10) +
                    parseInt(lastC.dataset.charLen || '0', 10);
      if (!(total > 0)) return null;
      const off = parseInt(chunk.dataset.charOffset || '0', 10) + Math.max(0, charIndex | 0);
      return window.autoAlign.msForProgress(Math.max(0, Math.min(1, off / total)));
    } catch (_) { return null; }
  }

  // Sync estimate of the audio time at a chunk (book char fraction × known
  // duration) + whether that position lies beyond the cue list's coverage.
  // Duration comes from the title-stamped _abKnownDur cache (audio engine /
  // transcriber) — NEVER from async getters (a Promise compared to a number
  // silently disabled an earlier version of this guard).
  // Known audio duration for the active title (ms), 0 if unknown. Sources, in
  // order: the live title-stamped value; the per-title value persisted the
  // last time the engine reported one (a cold boot before any play has no
  // live duration — that gap silently disabled the uncovered-region logic
  // below and every "play here" past the transcription frontier resolved to
  // the LAST transcribed cue instead: the 2026-09-08 "always lands at 62k"
  // place-loss); finally an aligner-derived estimate (frontier ms ÷ the
  // book fraction the frontier maps to).
  function _knownDurMs(cues) {
    try {
      const tid = window._activeTitleId;
      const kd = window._abKnownDur;
      if (kd && kd.tid === tid && kd.ms > 0) return kd.ms;
      if (tid) {
        const v = parseInt(localStorage.getItem('KADOKI_ABDUR_' + tid) || '0', 10);
        if (v > 60000) return v;
      }
      const lastEnd = (cues && cues.length) ? (cues[cues.length - 1].endMs || cues[cues.length - 1].startMs || 0) : 0;
      if (lastEnd > 60000 && window.autoAlign?.progressAt) {
        const fr = window.autoAlign.progressAt(lastEnd);
        if (Number.isFinite(fr) && fr > 0.05) return Math.round(lastEnd / fr);
      }
    } catch (_) {}
    return 0;
  }
  function _rememberDurMs(ms) {
    try { if (ms > 60000 && window._activeTitleId) localStorage.setItem('KADOKI_ABDUR_' + window._activeTitleId, String(Math.floor(ms))); } catch (_) {}
  }
  // Position estimate for a chunk + whether it lies BEYOND the cue coverage
  // (partially transcribed book). `est` prefers the aligner's anchor-
  // extrapolated time (msForProgress) over the plain char-fraction × duration.
  function _estAudioMsFor(chunk, cues) {
    try {
      if (!chunks?.length || !chunk) return null;
      const durMs = _knownDurMs(cues);
      const lastC = chunks[chunks.length - 1];
      let total = (parseInt(lastC.dataset.charOffset || '0', 10) || 0) +
                  (parseInt(lastC.dataset.charLen || '0', 10) || 0);
      // Truncated/corrupt render: the aligner's independently-loaded book
      // text is the honest total (same raw-char space as charOffset).
      try { total = Math.max(total, window.autoAlign?.textLen?.() || 0); } catch (_) {}
      const off = parseInt(chunk?.dataset?.charOffset || '-1', 10);
      if (!(total > 0) || off < 0) return null;
      const frac = off / total;
      // Generated book with an exact map: the chunk's first placed cue (or the
      // nearest placed one before it) IS its audio time.
      const sm = _synthMap();
      if (sm && sm.cues === cues) {
        for (let k = chunks.indexOf(chunk); k >= 0; k--) {
          const i = sm.k2c[k];
          if (i >= 0 && Number.isFinite(cues[i]?.startMs)) {
            return { est: cues[i].startMs, durMs, lastEnd: cues[cues.length - 1].endMs || cues[i].startMs, uncovered: false };
          }
        }
      }
      let est = null;
      try { const m = window.autoAlign?.msForProgress?.(frac); if (Number.isFinite(m) && m >= 0) est = m; } catch (_) {}
      // GENERATED book: its text is the cue text in order, covering only the
      // transcribed part of the audio — book fraction x full duration lands
      // hours ahead (place loss 2026-10-13: 88% of a 1h53 book → 6h14 of 7h).
      // Walk the cues' own text lengths to the chunk's offset instead.
      if (est == null && window._synthBookLoadedCues > 0 && cues && cues.length) {
        let acc = 0, k = 0;
        while (k < cues.length - 1 && acc + (cues[k].text || '').length <= off) { acc += (cues[k].text || '').length; k++; }
        const ms = cues[k].startMs;
        if (Number.isFinite(ms)) return { est: ms, durMs, lastEnd: cues[cues.length - 1].endMs || ms, uncovered: false };
      }
      if (est == null) { if (!(durMs > 60000)) return null; est = frac * durMs; }
      if (durMs > 60000) est = Math.min(est, durMs);
      const lastEnd = (cues && cues.length) ? (cues[cues.length - 1].endMs || cues[cues.length - 1].startMs || 0) : 0;
      const fullyCovered = durMs > 60000 && lastEnd >= durMs * 0.92;
      // Auto-transcribed title: its real coverage map knows the holes (a jump
      // ahead leaves untranscribed audio BEHIND the newest cues too).
      let cov = null;
      try { cov = window.autoTranscribe?.isCoveredMs?.(est); } catch (_) {}
      return {
        est, durMs, lastEnd, off,
        uncovered: cov === false ? true : (!fullyCovered && est > lastEnd + 45000),
      };
    } catch (_) { return null; }
  }

  function findCueForTap(chunk, flatText, charIndex) {
    // Auto-transcribed titles have no pagedCues (no SRT yet) — fall back to
    // the legacy engine's live cue list, same as findNearestChunkCue.
    const cues = pagedCues?.length ? pagedCues : (window.__abCues || []);
    if (!cues.length || !chunks?.length) return null;
    // UNCOVERED region: every cue lives elsewhere in the book, so ANY text
    // match here is a coincidence (short/repeated phrase) — and a "found"
    // cue doesn't just mis-seek, it PAINTS and AUTO-SCROLLS the reader to
    // the wrong region (user: tapped at char 82k, got yanked to 11k). No
    // cue match may even be attempted; the fraction fallback owns this.
    const _est0 = _estAudioMsFor(chunk, cues);
    if (_est0 && _est0.uncovered) {
      log('findCueForTap: UNCOVERED (est ' + Math.round(_est0.est / 1000) + 's > coverage ' +
          Math.round(_est0.lastEnd / 1000) + 's) — skipping cue match');
      return null;
    }
    // Time bound (fallback mode only): the map-less text scan needs it.
    const expMs = pagedCues?.length ? null : expectedMsAtChunkPos(chunk, charIndex);
    const chunkIdx = chunks.indexOf(chunk);
    if (chunkIdx < 0) return null;
    // Build the normalized version of the chunk text + a raw-to-norm
    // position map. We need to translate the raw `charIndex` into a
    // normalized index so we can compare against normalized cue text.
    const STRIP = /[\s　「」『』、。・…！？!?,.;:""'']/;
    let normIdx = 0;
    for (let i = 0; i < charIndex && i < flatText.length; i++) {
      if (!STRIP.test(flatText[i])) normIdx++;
    }
    const normFlat = normalizeJP(flatText);
    // Look at every cue mapped to this chunk; if no map, fall back to
    // scanning all cues for ones whose normalized text appears in the
    // chunk (slower but works without prebuilt map).
    const candidateIdxs = [];
    const sm = _synthMap();
    if (sm && sm.cues === cues && sm.k2c[chunkIdx] >= 0) {   // generated book: exact
      for (let i = sm.k2c[chunkIdx]; i < sm.n && (sm.c2c[i] === chunkIdx || sm.c2c[i] < 0); i++) {
        if (sm.c2c[i] === chunkIdx) candidateIdxs.push(i);
      }
    }
    if (!candidateIdxs.length && pagedCueToChunk && pagedCues?.length) {   // map indexes pagedCues only
      for (let i = 0; i < pagedCueToChunk.length; i++) {
        if (pagedCueToChunk[i] === chunkIdx) candidateIdxs.push(i);
      }
    }
    if (!candidateIdxs.length) {
      // No per-chunk map (auto-transcribed titles). NEVER scan every cue
      // unbounded: a short repeated phrase matched a cue anywhere in the
      // book and "Set playhead here" started audio from a random spot.
      // Bound candidates around the tapped chunk's position in the book
      // (char fraction → cue fraction, ±12%); the aligner time bound below
      // tightens further when available. A second pass over the full list
      // is allowed only for LONG cue texts (≥12 normalized chars — long
      // enough to be effectively unique in one book).
      const frac = chunks.length > 1 ? chunkIdx / (chunks.length - 1) : 0;
      const center = Math.round(frac * (cues.length - 1));
      const span = Math.max(20, Math.round(cues.length * 0.12));
      const lo2 = Math.max(0, center - span), hi2 = Math.min(cues.length - 1, center + span);
      for (let i = lo2; i <= hi2; i++) candidateIdxs.push(i);
      for (let i = 0; i < cues.length; i++) {
        if (i >= lo2 && i <= hi2) continue;
        if (normalizeJP(cues[i]?.text || '').length >= 12) candidateIdxs.push(i);
      }
    }
    // Strict containment first — over ALL candidates (the old early return on
    // the first hit in ascending index order picked the EARLIEST cue whenever
    // the tapped phrase recurs in the book). Longest cue text wins; ties break
    // toward the chunk's expected cue index.
    const expIdx = _expectedCueForChunk(chunkIdx);
    const idxDist = (i) => (expIdx >= 0 ? Math.abs(i - expIdx) : 0);
    let best = null, bestDist = Infinity, bestD = Infinity;
    let contain = null, containLen = -1, containD = Infinity;
    for (const ci of candidateIdxs) {
      const cue = cues[ci];
      if (expMs != null && Number.isFinite(cue?.startMs) &&
          Math.abs(cue.startMs - expMs) > TAP_TIME_BOUND_MS) continue;
      const normCue = normalizeJP(cue?.text || '');
      if (!normCue) continue;
      // Walk every occurrence: the tapped one may not be the first.
      let start = normFlat.indexOf(normCue);
      while (start >= 0) {
        const end = start + normCue.length;
        if (normIdx >= start && normIdx < end) {
          const d = idxDist(ci);
          if (normCue.length > containLen || (normCue.length === containLen && d < containD)) {
            contain = { cue, idx: ci, normStart: start, normEnd: end };
            containLen = normCue.length; containD = d;
          }
        } else {
          // Track nearest by distance for tight-window fallback.
          const dist = Math.min(Math.abs(normIdx - start), Math.abs(normIdx - end - 1));
          const d = idxDist(ci);
          if (dist < bestDist || (dist === bestDist && d < bestD)) {
            best = { cue, idx: ci, normStart: start, normEnd: end };
            bestDist = dist; bestD = d;
          }
        }
        start = normFlat.indexOf(normCue, start + 1);
      }
    }
    if (contain) return contain;
    // Tight fallback: tap landed on punctuation/whitespace between cues.
    // Within 6 normalized chars of a cue boundary → use it. Beyond that,
    // give up — but caller will still get a one-sentence fallback (not
    // the whole chunk) via bindCueLookupContext.
    if (best && bestDist <= 6) return best;
    return null;
  }

  // Extract just the sentence around `charIndex` from `flatText`. Used as
  // a last-ditch fallback when no cue can be matched: we'd rather send
  // Anki one sentence than the whole multi-paragraph chunk.
  function extractSentenceAround(text, idx) {
    if (!text) return '';
    const punct = /[。！？!?\n]/;
    let start = 0, end = text.length;
    for (let i = Math.min(idx, text.length) - 1; i >= 0; i--) {
      if (punct.test(text[i])) { start = i + 1; break; }
    }
    for (let i = Math.max(idx, 0); i < text.length; i++) {
      if (punct.test(text[i])) { end = i + 1; break; }
    }
    return text.slice(start, end).trim();
  }

  function bindCueLookupContext(chunk, flatText, charIndex) {
    try {
      let found = findCueForTap(chunk, flatText, charIndex);
      // A found cue must roughly AGREE with where this text sits in the book:
      // a match whose audio time is >max(10min, 15% of the book) away from
      // the position estimate is a coincidental text hit, and following it
      // paints/scrolls/plays the wrong region. Estimate wins.
      if (found?.cue && Number.isFinite(found.cue.startMs)) {
        const e2 = _estAudioMsFor(chunk, pagedCues?.length ? pagedCues : (window.__abCues || []));
        if (e2 && Math.abs(found.cue.startMs - e2.est) > Math.max(600000, e2.durMs * 0.15)) {
          log('bindCueLookupContext: cue#' + found.idx + ' at ' + Math.round(found.cue.startMs / 1000) +
              's contradicts position estimate ' + Math.round(e2.est / 1000) + 's — dropping match');
          found = null;
        }
      }
      if (found?.cue) {
        const cueText = String(found.cue.text || '').trim();
        window.lookupContext = {
          source: 'paged-reader',
          sentence: cueText,
          card: null,
          cueAudioPath: pagedAudioPath || window.__abAudioPath || null,
          cueStartMs:   Number.isFinite(found.cue.startMs) ? found.cue.startMs : null,
          cueEndMs:     Number.isFinite(found.cue.endMs)   ? found.cue.endMs   : null,
          cueIndex:     found.idx,
          cues:         null
        };
        log(`bindCueLookupContext: cue#${found.idx} "${cueText.slice(0,30)}…"`);
      } else {
        // No cue match by text containment. TEXT comes from sentence-
        // around-tap so we don't glob a chunk. AUDIO comes from the
        // nearest chunk-mapped cue so Anki still gets audio that lines
        // up with what's visible. Without this, the global fallback
        // (_currentReadingCueStartMs from the PLAYING cue) wins, giving
        // the "Anki audio is from where the audiobook was last playing,
        // not the tapped sentence" bug.
        const sentence = extractSentenceAround(flatText, charIndex) ||
                         (chunk?.textContent || '').slice(0, 200).trim();
        const nearest = findNearestChunkCue(chunk, flatText, charIndex);
      try { window._diag?.('[paged-diag] bindCueLookupContext chunk#' + chunks.indexOf(chunk) + ' tap=' + charIndex + ' → ' + JSON.stringify(nearest) + ' mapped=' + (pagedChunkToCue ? pagedChunkToCue[chunks.indexOf(chunk)] : 'nomap')); } catch (_) {}
        let bookFrac = null;
        try {
          const lastC = chunks[chunks.length - 1];
          const total = (parseInt(lastC.dataset.charOffset || '0', 10) || 0) +
                        (parseInt(lastC.dataset.charLen || '0', 10) || 0);
          const off = parseInt(chunk?.dataset?.charOffset || '-1', 10);
          // The rendered chunk list can be TRUNCATED/CORRUPT (incident: the
          // last chunk claimed ~84k of a ~114k book, so char 82k computed as
          // "98%" and every estimate seeked near the audio's end). The
          // aligner's book text is loaded from the EPUB source independently
          // of the render — when it says the book is longer, IT is the
          // denominator. Same raw-char coordinate space as charOffset.
          let fullLen = 0;
          try { fullLen = window.autoAlign?.textLen?.() || 0; } catch (_) {}
          const denom = Math.max(total, fullLen);
          if (denom > 0 && off >= 0) bookFrac = off / denom;
        } catch (_) {}
        window.lookupContext = {
          source: 'paged-reader',
          sentence,
          card: null,
          // Audio path is NOT gated on a cue match: the fraction fallback in
          // the Set-playhead button needs it even when no cue was found.
          cueAudioPath: pagedAudioPath || window.__abAudioPath || null,
          cueStartMs:   nearest?.startMs ?? null,
          cueEndMs:     nearest?.endMs   ?? null,
          cueEstimated: !!nearest?.est,
          // Uncovered-region estimate → "Set playhead" syncs before playing.
          syncHint: nearest?.est ? (window._syncHint || null) : null,
          bookFrac
        };
        log(`bindCueLookupContext: no cue — sentence-fallback "${sentence.slice(0,30)}…"` +
            (nearest ? ` audio=cue${nearest.idx}` : ' audio=NONE'));
      }
    } catch (e) { log('bindCueLookupContext error:', e.message); }
  }

  // Best-effort cue for a chunk. NEVER returns null when we can reach
  // ANY cue source — the waveform editor must open so the user can
  // fine-tune. Strategy chain (BUILD MARKER: v4):
  //   1. text search: any cue whose normalized text appears in chunk
  //   2. pagedCueToChunk distance (when chunk is in chunks array)
  //   3. proportional by chunk index in chunks
  //   4. currently-playing cue (when audio is following)
  //   5. first cue with finite times (last resort)
  // Expected cue index for a chunk, WITHOUT text matching: the alignment
  // map when this chunk is mapped, interpolation between the nearest mapped
  // neighbours when it isn't, the aligner's time estimate for map-less auto
  // titles, proportional position as the last resort. Used to BOUND and
  // TIE-BREAK text-search candidates: identical cue text recurs in a novel
  // (a title phrase like ハサミ男, stock lines, names), and "first cue whose
  // text appears in this chunk" silently picked the EARLIEST occurrence —
  // the "set playhead landed a couple pages back" / "started from the
  // beginning" place-loss.
  function _expectedCueForChunk(chunkIdx) {
    try {
      const cues = pagedCues?.length ? pagedCues : (window.__abCues || []);
      if (!cues.length || !chunks?.length || !(chunkIdx >= 0)) return -1;
      const sm = _synthMap();
      const k2c = (sm && sm.cues === cues) ? sm.k2c
        : ((pagedChunkToCue && pagedChunkToCue.length === chunks.length) ? pagedChunkToCue : null);
      if (k2c) {
        if (k2c[chunkIdx] >= 0) return k2c[chunkIdx];
        let lo = -1, hi = -1;
        for (let i = chunkIdx - 1; i >= 0; i--) if (k2c[i] >= 0) { lo = i; break; }
        for (let i = chunkIdx + 1; i < chunks.length; i++) if (k2c[i] >= 0) { hi = i; break; }
        if (lo >= 0 && hi >= 0) {
          const a = k2c[lo], b = k2c[hi];
          return Math.round(a + (b - a) * (chunkIdx - lo) / Math.max(1, hi - lo));
        }
        if (lo >= 0) return k2c[lo];
        if (hi >= 0) return k2c[hi];
      }
      const expMs = expectedMsAtChunkPos(chunks[chunkIdx], 0);
      const lastEnd = cues.length ? (cues[cues.length - 1].endMs || cues[cues.length - 1].startMs || 0) : 0;
      if (expMs != null) {
        if (expMs > lastEnd + 45000) return -1;   // beyond coverage: no cue is "expected" there
        let lo = 0, hi = cues.length - 1, k = 0;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if ((cues[mid]?.startMs ?? Infinity) <= expMs) { k = mid; lo = mid + 1; } else hi = mid - 1;
        }
        return k;
      }
      // Proportional guess — only meaningful when the cues cover the book.
      const durMs = _knownDurMs(cues);
      if (durMs > 60000 && lastEnd < durMs * 0.92) return -1;
      return Math.round(chunkIdx / Math.max(1, chunks.length - 1) * (cues.length - 1));
    } catch (_) { return -1; }
  }
  // Candidate window around an expected cue index (±4% of the list, floor 30).
  function _cueWindow(expIdx, n) {
    if (!(expIdx >= 0)) return null;
    const span = Math.max(30, Math.round(n * 0.04));
    return { lo: Math.max(0, expIdx - span), hi: Math.min(n - 1, expIdx + span), span };
  }

  function findNearestChunkCue(chunk, flatText, charIndex) {
    const _res = _findNearestChunkCueImpl(chunk, flatText, charIndex);
    try { window._diag?.('[paged-diag] findNearestChunkCue chunk#' + (chunk ? chunks.indexOf(chunk) : -1) + ' tap=' + charIndex + ' expected#' + _expectedCueForChunk(chunk ? chunks.indexOf(chunk) : -1) + ' → ' + JSON.stringify(_res)); } catch (_) {}
    return _res;
  }
  function _findNearestChunkCueImpl(chunk, flatText, charIndex) {
    // Source of truth for cues: our own pagedCues, OR — when our load
    // failed silently — the legacy reader's abCues exposed via window.
    const cues = (pagedCues?.length ? pagedCues : (window.__abCues || []));
    const cuesSource = (pagedCues?.length ? 'paged' : (cues.length ? 'legacy' : 'none'));
    const hasTap = Number.isFinite(charIndex) && typeof flatText === 'string';
    log('findNearestChunkCue v6 entered: pagedCues=' + (pagedCues?.length||0) +
        ' abCues=' + (window.__abCues?.length||0) +
        ' chunks=' + (chunks?.length||0) +
        ' source=' + cuesSource +
        ' charIndex=' + (hasTap ? charIndex : 'n/a'));
    if (!cues.length) { log('findNearestChunkCue: NO cues from any source'); return null; }
    // Time bound (legacy/map-less source only): reject text-scan candidates
    // whose audio TIME is nowhere near the tapped BOOK position — identical
    // phrase text elsewhere in the book used to win and seek randomly.
    const expMs = (cuesSource === 'legacy')
      ? expectedMsAtChunkPos(chunk, hasTap ? charIndex : 0) : null;

    // --- Strategy 0: UNCOVERED region of a partially-transcribed book ---
    // MUST RUN FIRST: when the position lies beyond the cue list's coverage,
    // NO cue-based strategy can be right — the text search false-positives
    // on repeated phrases, and every "nearest cue by time" clamps to the
    // LAST transcribed cue (the frontier). Estimate the audio time from the
    // book position instead; seeking there makes the transcriber restart at
    // that spot and backfill, so real cues follow shortly.
    {
      const e0 = _estAudioMsFor(chunk, cues);
      if (e0 && e0.uncovered) {
        log('findNearestChunkCue: UNCOVERED — estimate ' + Math.round(e0.est / 1000) + 's (coverage ends ' + Math.round(e0.lastEnd / 1000) + 's)');
        const startMs = Math.max(0, Math.round(e0.est) - 4000);
        // Lets the player refine this estimate by a seek sync
        // (autoTranscribe.refineStart) before it starts playing.
        window._syncHint = { est: e0.est, startMs, raw: e0.off + Math.max(0, charIndex | 0), at: Date.now() };
        return { idx: -1, startMs, endMs: null, est: true };
      }
    }

    // --- Strategy 1: best cue whose text appears in this chunk ---
    // v7: position-aware. (a) A MAPPED chunk with no tap answers straight
    // from the alignment map — its first cue IS the start of the visible
    // column, no text search needed. (b) Text-search candidates are bounded
    // to a window around the chunk's EXPECTED cue index (long cue texts,
    // ≥12 chars, are allowed from anywhere — effectively unique), and every
    // tie (same length, same distance, same in-chunk position) breaks toward
    // the expected index. v6 returned the FIRST cue in list order whose
    // text occurred in the chunk, so any phrase that recurs in the book
    // resolved to its EARLIEST occurrence.
    //   With a tap: among occurrences CONTAINING the tap prefer the LONGEST
    //   cue text (most specific), then the nearest expected index; else the
    //   occurrence nearest the tap.
    //   Without a tap (set playhead from view): the occurrence EARLIEST in
    //   the chunk (the top of the visible column), then longest, then
    //   nearest expected index.
    // Ruby-stripped: textContent interleaves furigana readings, which both
    // hid cue occurrences AND disagreed with tapNormIdx's flatText coords.
    const chunkIdx0 = (chunk && chunks) ? chunks.indexOf(chunk) : -1;
    const expIdx = _expectedCueForChunk(chunkIdx0);
    if (!hasTap && cuesSource === 'paged' && chunkIdx0 >= 0 && pagedChunkToCue &&
        pagedChunkToCue[chunkIdx0] >= 0) {
      const mi = pagedChunkToCue[chunkIdx0], mc = cues[mi];
      if (mc && Number.isFinite(mc.startMs) && Number.isFinite(mc.endMs)) {
        log('findNearestChunkCue: mapped chunk → cue#' + mi + ' (no tap, alignment map)');
        return { idx: mi, startMs: mc.startMs, endMs: mc.endMs };
      }
    }
    const normChunk = chunk ? chunkNormNoRuby(chunk) : '';
    if (normChunk) {
      let tapNormIdx = -1;
      if (hasTap) {
        const STRIP = /[\s　「」『』、。・…！？!?,.;:""'']/;
        tapNormIdx = 0;
        for (let i = 0; i < charIndex && i < flatText.length; i++) {
          if (!STRIP.test(flatText[i])) tapNormIdx++;
        }
      }
      const win = _cueWindow(expIdx, cues.length);
      const idxDist = (i) => (expIdx >= 0 ? Math.abs(i - expIdx) : 0);
      // Cues mapped to THIS chunk (paged source) are always candidates.
      const mappedHere = new Set();
      if (cuesSource === 'paged' && pagedCueToChunk && chunkIdx0 >= 0) {
        for (let i = 0; i < pagedCueToChunk.length; i++) if (pagedCueToChunk[i] === chunkIdx0) mappedHere.add(i);
      }
      let bestContain = null, bestNearby = null, bestFirst = null;
      let matchCount = 0;
      for (let i = 0; i < cues.length; i++) {
        const c = cues[i];
        if (!Number.isFinite(c?.startMs) || !Number.isFinite(c?.endMs)) continue;
        if (expMs != null && Math.abs(c.startMs - expMs) > TAP_TIME_BOUND_MS) continue;
        const norm = normalizeJP(c?.text || '');
        if (!norm || norm.length < 3) continue;
        if (win && !mappedHere.has(i) && (i < win.lo || i > win.hi) && norm.length < 12) continue;
        // Walk all occurrences of this cue's text in the chunk.
        let from = 0;
        while (from <= normChunk.length) {
          const pos = normChunk.indexOf(norm, from);
          if (pos < 0) break;
          matchCount++;
          const cand = { idx: i, startMs: c.startMs, endMs: c.endMs, normLen: norm.length, pos, d: idxDist(i) };
          if (!hasTap) {
            // Earliest in the chunk, then longest, then nearest expected.
            if (!bestFirst || pos < bestFirst.pos ||
                (pos === bestFirst.pos && (norm.length > bestFirst.normLen ||
                 (norm.length === bestFirst.normLen && cand.d < bestFirst.d)))) bestFirst = cand;
          } else {
            const end = pos + norm.length;
            if (tapNormIdx >= pos && tapNormIdx < end) {
              if (!bestContain || norm.length > bestContain.normLen ||
                  (norm.length === bestContain.normLen && cand.d < bestContain.d)) bestContain = cand;
            } else {
              const dist = Math.min(Math.abs(tapNormIdx - pos), Math.abs(tapNormIdx - end));
              cand.dist = dist;
              if (!bestNearby || dist < bestNearby.dist ||
                  (dist === bestNearby.dist && cand.d < bestNearby.d)) bestNearby = cand;
            }
          }
          from = pos + 1; // next occurrence
        }
      }
      const winner = hasTap ? (bestContain || bestNearby) : bestFirst;
      if (winner) {
        const kind = !hasTap ? ('first-in-chunk pos=' + winner.pos)
          : bestContain ? ('contains, len=' + winner.normLen) : ('nearby, dist=' + winner.dist);
        log('findNearestChunkCue: text-match cue#' + winner.idx + ' (best of ' + matchCount +
            ' candidates, ' + kind + ', expected#' + expIdx + (win ? ' ±' + win.span : '') + ')');
        return { idx: winner.idx, startMs: winner.startMs, endMs: winner.endMs };
      }
    }

    // --- Strategy 2: pagedCueToChunk distance (only valid when paged source) ---
    const targetIdx = (chunk && chunks) ? chunks.indexOf(chunk) : -1;
    if (cuesSource === 'paged' && targetIdx >= 0 && pagedCueToChunk) {
      let best = null, bestDist = Infinity;
      for (let i = 0; i < pagedCueToChunk.length; i++) {
        const ci = pagedCueToChunk[i];
        if (ci == null || ci < 0) continue;
        const c = cues[i];
        if (!Number.isFinite(c?.startMs) || !Number.isFinite(c?.endMs)) continue;
        const dist = Math.abs(ci - targetIdx);
        if (dist < bestDist) {
          best = { idx: i, startMs: c.startMs, endMs: c.endMs };
          bestDist = dist;
          if (dist === 0) break;
        }
      }
      if (best) { log('findNearestChunkCue: cueToChunk cue#' + best.idx + ' dist=' + bestDist); return best; }
    }

    // --- Strategy 2.5: aligner time estimate (map-less auto titles) ---
    // Better than proportional: the anchor mapping accounts for frontmatter
    // and narration-speed drift. Nearest cue by startMs to the expected ms.
    // Beyond the last cue → that is the uncovered case again (strategy 0
    // lacked a duration/aligner answer): return the estimate, never the
    // frontier cue.
    if (expMs != null) {
      const lastEndX = cues.length ? (cues[cues.length - 1].endMs || cues[cues.length - 1].startMs || 0) : 0;
      if (expMs > lastEndX + 45000) {
        log('findNearestChunkCue: aligner estimate ' + Math.round(expMs / 1000) + 's beyond coverage ' + Math.round(lastEndX / 1000) + 's — estimate');
        return { idx: -1, startMs: Math.max(0, Math.round(expMs) - 4000), endMs: null, est: true };
      }
      let lo = 0, hi = cues.length - 1, k = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if ((cues[mid]?.startMs ?? Infinity) <= expMs) { k = mid; lo = mid + 1; } else hi = mid - 1;
      }
      for (const idx of [k, k + 1, k - 1]) {
        const c = cues[idx];
        if (c && Number.isFinite(c.startMs) && Number.isFinite(c.endMs)) {
          log('findNearestChunkCue: aligner-estimate cue#' + idx);
          return { idx, startMs: c.startMs, endMs: c.endMs };
        }
      }
    }

    // --- Strategy 3: proportional ---
    if (targetIdx >= 0 && chunks?.length) {
      const ratio = targetIdx / Math.max(1, chunks.length);
      const guessIdx = Math.min(cues.length - 1, Math.max(0, Math.round(ratio * cues.length)));
      for (let off = 0; off < cues.length; off++) {
        for (const sign of [1, -1]) {
          const idx = guessIdx + sign * off;
          if (idx < 0 || idx >= cues.length) continue;
          const c = cues[idx];
          if (Number.isFinite(c?.startMs) && Number.isFinite(c?.endMs)) {
            log('findNearestChunkCue: proportional cue#' + idx);
            return { idx, startMs: c.startMs, endMs: c.endMs };
          }
        }
      }
    }

    // --- Strategy 4: currently-playing cue ---
    const playStart = window._currentReadingCueStartMs;
    if (Number.isFinite(playStart)) {
      for (let i = 0; i < cues.length; i++) {
        const c = cues[i];
        if (Number.isFinite(c?.startMs) && Number.isFinite(c?.endMs) &&
            playStart >= c.startMs && playStart < c.endMs) {
          log('findNearestChunkCue: playing cue#' + i);
          return { idx: i, startMs: c.startMs, endMs: c.endMs };
        }
      }
    }

    // --- Strategy 5: first cue with finite times ---
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      if (Number.isFinite(c?.startMs) && Number.isFinite(c?.endMs)) {
        log('findNearestChunkCue: first-cue fallback cue#' + i);
        return { idx: i, startMs: c.startMs, endMs: c.endMs };
      }
    }
    log('findNearestChunkCue: ALL strategies failed (no finite cues at all)');
    return null;
  }

  // Normalize Japanese text for fuzzy matching: NFKC + strip whitespace +
  // strip punctuation. Used to find the chunk containing a card's text.
  function normalizeJP(s) {
    if (!s) return '';
    return s.normalize('NFKC')
      .replace(/[\s　「」『』、。・…！？!?,.;:""'']/g, '');
  }

  // Normalized RUBY-STRIPPED chunk text, lazily cached on the element.
  // chunk.textContent interleaves furigana readings with the base text
  // (<ruby>漢字<rt>かんじ</rt></ruby> → "漢字かんじ"), so matching cue text
  // against textContent silently fails for ANY cue overlapping a ruby run —
  // furigana sentences never resolved a chunk (no highlight at all), and the
  // old global fallback then matched a ruby-free identical string elsewhere
  // (the mid-book teleport). Search text must be base-only.
  function chunkNormNoRuby(c) {
    if (c.dataset.nrNorm != null) return c.dataset.nrNorm;
    let acc = '';
    const w = document.createTreeWalker(c, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        let p = n.parentNode;
        while (p && p !== c) {
          if (p.tagName === 'RT' || p.tagName === 'RP') return NodeFilter.FILTER_REJECT;
          p = p.parentNode;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let n;
    while ((n = w.nextNode())) acc += n.nodeValue || '';
    const v = normalizeJP(acc);
    c.dataset.nrNorm = v;
    return v;
  }

  // Find the first chunk whose normalized (ruby-stripped) text CONTAINS the
  // normalized target. Returns the chunk DOM node or null.
  function findChunkForText(target) {
    const t = normalizeJP(target);
    if (!t) return null;
    for (const c of chunks) {
      if (chunkNormNoRuby(c).includes(t)) return c;
    }
    return null;
  }

  // Bounded local search: find the cue text within ±radius chunks of an
  // anchor, preferring the chunk closest to the anchor (forward ties win,
  // since cues advance forward). This avoids findChunkForText's book-wide
  // first-match far-jumps while still tracking the line locally — the fix
  // for the "highlight skips a line or two" symptom on unmatched cues.
  function findChunkForTextNear(target, anchorIdx, radius) {
    const t = normalizeJP(target);
    if (!t || !chunks.length) return null;
    if (!Number.isFinite(anchorIdx) || anchorIdx < 0) anchorIdx = 0;
    const lo = Math.max(0, anchorIdx - radius);
    const hi = Math.min(chunks.length - 1, anchorIdx + radius);
    let best = null, bestDist = Infinity;
    for (let i = lo; i <= hi; i++) {
      if (chunkNormNoRuby(chunks[i]).includes(t)) {
        const d = (i >= anchorIdx) ? (i - anchorIdx) : (anchorIdx - i) + 0.5;
        if (d < bestDist) { bestDist = d; best = chunks[i]; }
      }
    }
    if (best) { _lastNearWasFuzzy = false; return best; }
    // FUZZY fallback (small windows only — the follow's ±8 search): exact
    // substring match fails whenever the ASR cue text diverges from the book
    // by a few characters, and each such cue used to freeze the follow for
    // its whole duration ("stops for 1-2 subtitles, then jumps"). A 6-gram
    // vote survives scattered divergence: the chunk containing the most
    // exact 6-char runs of the cue wins, needing ≥25% of grams so a stray
    // shared phrase can't hijack it. Same technique as the quote-clip
    // resolver (ai-chunks gramVote).
    // NEVER fuzzy-match from an unknown anchor: anchorIdx clamps to 0 above,
    // and a loose gram vote over chunks 0..8 is how a mid-book cue teleported
    // the follow (and every place store downstream) to the START of the book.
    if (radius <= 24 && t.length >= 8 && Number.isFinite(anchorIdx) && anchorIdx > 0) {
      const G = 6, STEP = 3;
      const grams = [];
      for (let o = 0; o + G <= t.length; o += STEP) grams.push(t.substr(o, G));
      const need = Math.max(2, Math.ceil(grams.length * 0.25));
      let bestC = null, bestScore = 0, bestD = Infinity;
      for (let i = lo; i <= hi; i++) {
        const nrm = chunkNormNoRuby(chunks[i]);
        if (!nrm || nrm.length < G) continue;
        let score = 0;
        for (const g of grams) if (nrm.includes(g)) score++;
        if (score < need) continue;
        const d = (i >= anchorIdx) ? (i - anchorIdx) : (anchorIdx - i) + 0.5;
        if (score > bestScore || (score === bestScore && d < bestD)) { bestScore = score; bestD = d; bestC = chunks[i]; }
      }
      if (bestC) { _lastNearWasFuzzy = true; return bestC; }
    }
    return null;
  }
  let _lastNearWasFuzzy = false;   // how findChunkForTextNear got its last answer

  // Expected chunk index for a cue, derived from the auto-transcription
  // aligner's anchor lattice (audio ms → book char fraction; frontmatter the
  // narrator skips is accounted for because anchors interpolate between
  // ACTUAL matched positions, not uniform progress). -1 when unavailable
  // (no live aligner — e.g. a normal SRT title, where the alignment map
  // already resolves cues and this estimate is never needed).
  function expectedChunkForCue(cueIdx) {
    try {
      if (!chunks.length || !window.autoAlign?.progressAt) return -1;
      const cue = (Array.isArray(pagedCues) && pagedCues[cueIdx]) ||
                  (window.__abCues && window.__abCues[cueIdx]) || null;
      if (!cue || !Number.isFinite(cue.startMs)) return -1;
      const ratio = window.autoAlign.progressAt(cue.startMs);
      if (!(ratio >= 0)) return -1;
      const lastC = chunks[chunks.length - 1];
      const total = parseInt(lastC.dataset.charOffset || '0', 10) +
                    parseInt(lastC.dataset.charLen || '0', 10);
      if (!(total > 0)) return -1;
      const target = ratio * total;
      let lo = 0, hi = chunks.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (parseInt(chunks[mid].dataset.charOffset || '0', 10) <= target) lo = mid; else hi = mid - 1;
      }
      return lo;
    } catch (_) { return -1; }
  }

  // ── GENERATED-BOOK CUE MAP ─────────────────────────────────────────────────
  // A generated book (attachments.epub.auto) IS its cue text, concatenated in
  // order, so cue→chunk is known exactly — a sequential walk, no searching.
  // Without it these books ran on text-search heuristics alone (no SRT ⇒ no
  // alignment map until the transcription finalizes, which a single uncovered
  // gap postpones indefinitely): the follow stalled or skipped, taps seeked to
  // the wrong cue. Built against the list the follow indexes (pagedCues once a
  // final SRT exists, else the live __abCues) and rebuilt when that list or the
  // render changes — the live list grows and re-splits while transcribing.
  // Cues the walk can't place (past the book's end, or rewritten since the
  // build) stay -1 and fall through to the normal resolver.
  let _sm = null;   // { cues, n, lastStart, chunks, c2c, k2c }
  function _synthMap() {
    try {
      if (!(window._synthBookLoadedCues > 0) || !chunks.length) return null;
      if (currentTitleId && window._activeTitleId && currentTitleId !== window._activeTitleId) return null;
      const cues = pagedCues?.length ? pagedCues : (window.__abCues || []);
      if (!cues.length) return null;
      const lastStart = cues[cues.length - 1]?.startMs;
      if (_sm && _sm.cues === cues && _sm.n === cues.length && _sm.chunks === chunks && _sm.lastStart === lastStart) return _sm;
      const offs = new Array(chunks.length);
      let flat = '';
      for (let i = 0; i < chunks.length; i++) { offs[i] = flat.length; flat += chunkNormNoRuby(chunks[i]); }
      const c2c = new Int32Array(cues.length).fill(-1);
      const k2c = new Int32Array(chunks.length).fill(-1);
      const WIN = 2000;
      let cur = 0, ci = 0, placed = 0;
      for (let i = 0; i < cues.length; i++) {
        const t = normalizeJP(cues[i]?.text || '');
        if (!t) continue;
        const win = flat.slice(cur, cur + WIN + t.length);
        let p = win.indexOf(t), len = t.length;
        if (p >= 0 && t.length < 4 && p > 40) p = -1;     // a 2-3 char cue must sit right at the cursor
        if (p < 0 && t.length >= 8) {
          // Text rewritten since the build (word-timing re-transcription):
          // place by its head, or by its tail.
          for (const L of [12, 8]) {
            if (t.length < L) continue;
            const h = win.indexOf(t.slice(0, L));
            if (h >= 0) { p = h; break; }
            const e = win.indexOf(t.slice(-L));
            if (e >= 0) { p = Math.max(0, e + L - t.length); len = e + L - p; break; }
          }
        }
        if (p < 0) continue;
        const at = cur + p;
        while (ci + 1 < chunks.length && offs[ci + 1] <= at) ci++;
        c2c[i] = ci;
        if (k2c[ci] < 0) k2c[ci] = i;
        cur = at + Math.min(len, t.length);
        placed++;
      }
      _sm = { cues, n: cues.length, lastStart, chunks, c2c, k2c };
      log('synth cue map: ' + placed + '/' + cues.length + ' cues placed over ' + chunks.length + ' chunks');
      return _sm;
    } catch (e) { log('synth cue map failed: ' + (e?.message || e)); return null; }
  }
  // Chunk for cue `idx`, only when the map's list holds that exact cue text.
  function _synthChunkFor(idx, cueText) {
    const sm = _synthMap();
    if (!sm || !(idx >= 0) || idx >= sm.n || sm.c2c[idx] < 0) return null;
    if (cueText != null && (sm.cues[idx]?.text || '') !== cueText) return null;
    return chunks[sm.c2c[idx]] || null;
  }

  // ── SEQUENTIAL FOLLOW CURSOR (engine 'cursor', default; revert via
  // Appearance → Read → Follow engine → Classic) ──────────────────────────
  // Cues and book are the same sequential text, so once the follow is locked
  // the next cue MUST begin (nearly) where the last one ended — searching is
  // only needed to (re)acquire the lock. The cursor tracks the norm-space
  // position where the last cue ENDED; each next cue head-matches within a
  // small forward window at the cursor (near-infallible), and an ASR-fallback
  // cue whose text isn't in the book ADVANCES the cursor by its own length
  // (interpolation — the lock can't rot) while its visuals fall through to
  // the bridge. The alignment map stays ground truth when it has an entry;
  // seeks/jumps or >3 consecutive misses drop the lock for re-acquisition.
  let _fc = null;            // { ci, off } — chunk idx + offset in chunkNormNoRuby space
  let _fcCueIdx = -1;
  let _fcMisses = 0;
  let _fcLastChunk = null;   // chunk answered for _fcCueIdx (idempotent repeats)
  let _fcChunksRef = null;   // lock is valid only for this chunks array identity
  const _fcOnCache = { v: true, t: 0 };
  function _fcEngineOn() {
    const now = Date.now();
    if (now - _fcOnCache.t > 1000) {
      _fcOnCache.t = now;
      try { _fcOnCache.v = (window.appearance?.get?.('read')?.followEngine || 'cursor') !== 'classic'; }
      catch (_) { _fcOnCache.v = true; }
    }
    return _fcOnCache.v;
  }
  function _fcReset() { _fc = null; _fcCueIdx = -1; _fcMisses = 0; _fcLastChunk = null; }
  window.__fcResetFollowCursor = _fcReset;
  function _fcValid() { return !!(_fc && _fcChunksRef === chunks && chunks[_fc.ci]); }
  // (Re)lock from a chunk the cue was resolved to by the map or a search.
  function _fcSyncFrom(idx, cueText, chunk) {
    try {
      if (!_fcEngineOn() || !chunk) return;
      const ci = chunks.indexOf(chunk);
      if (ci < 0) return;
      const nrm = chunkNormNoRuby(chunk);
      const t = normalizeJP(cueText);
      let end = -1;
      if (t && nrm) {
        const k = nrm.indexOf(t);
        if (k >= 0) end = k + t.length;
        else for (const L of [10, 8, 6, 4]) {
          if (t.length < L) continue;
          const kk = nrm.lastIndexOf(t.slice(-L));
          if (kk >= 0) { end = kk + L; break; }
        }
      }
      _fc = { ci, off: end >= 0 ? end : 0 };
      _fcChunksRef = chunks;
      _fcCueIdx = idx; _fcMisses = 0; _fcLastChunk = chunk;
    } catch (_) {}
  }
  function _fcWindow() {
    const parts = [];
    let total = 0;
    for (let ci = _fc.ci; ci < chunks.length && parts.length < 5 && total < 1600; ci++) {
      const nrm = chunkNormNoRuby(chunks[ci]);
      const st = (ci === _fc.ci) ? Math.min(_fc.off, nrm.length) : 0;
      const text = nrm.slice(st);
      if (text) { parts.push({ ci, st, text, w0: total }); total += text.length; }
    }
    return parts;
  }
  const _fcPosToChunk = (parts, w) => {
    for (let i = parts.length - 1; i >= 0; i--) if (w >= parts[i].w0) return { ci: parts[i].ci, off: parts[i].st + (w - parts[i].w0) };
    return parts.length ? { ci: parts[0].ci, off: parts[0].st } : null;
  };
  function _fcAdvance(idx, cueText) {
    try {
      if (!_fcEngineOn() || !_fcValid()) return null;
      if (idx === _fcCueIdx) return _fcLastChunk;                      // repaint / retry of the same cue
      if (idx < _fcCueIdx || idx > _fcCueIdx + 4) { _fcReset(); return null; }  // seek/jump → re-acquire
      const t = normalizeJP(cueText);
      if (!t || t.length < 3) return null;
      const parts = _fcWindow();
      if (!parts.length) { _fcReset(); return null; }
      const win = parts.map(p => p.text).join('');
      let k = -1;
      for (const L of [10, 8, 6, 5, 4]) {
        if (t.length < L) continue;
        const kk = win.indexOf(t.slice(0, L));
        if (kk >= 0 && kk <= 250) { k = kk; break; }   // ≤250 slack: headings/gaps the cues skip
      }
      if (k >= 0) {
        let e = -1;
        for (const L of [10, 8, 6, 4]) {
          if (t.length < L) continue;
          const kk = win.indexOf(t.slice(-L), k + Math.max(1, Math.floor(t.length * 0.5)));
          if (kk >= 0 && kk + L <= k + t.length + 60) { e = kk + L; break; }
        }
        if (e < 0) e = Math.min(win.length, k + t.length);
        const startPos = _fcPosToChunk(parts, k);
        const endPos = _fcPosToChunk(parts, Math.max(k, e - 1));
        if (!startPos || !endPos) return null;
        _fc = { ci: endPos.ci, off: endPos.off + 1 };
        _fcChunksRef = chunks;
        _fcCueIdx = idx; _fcMisses = 0; _fcLastChunk = chunks[startPos.ci];
        return _fcLastChunk;
      }
      // MISS: the cue's text isn't in the book (unaligned ASR). Keep the lock
      // — advance by the cue's own length so the NEXT cue still starts right —
      // but answer null so the visual path bridges to a trusted neighbor.
      _fcMisses++;
      if (_fcMisses > 3) { _fcReset(); return null; }
      const adv = _fcPosToChunk(parts, Math.min(Math.max(0, win.length - 1), t.length));
      if (adv) { _fc = { ci: adv.ci, off: adv.off }; _fcChunksRef = chunks; _fcCueIdx = idx; _fcLastChunk = null; }
      return null;
    } catch (_) { return null; }
  }

  // Resolve the chunk for a cue: alignment map → bounded local search around
  // the current green chunk → BOUNDED search around the aligner's expected
  // position → (only if allowGlobal, and only with no position estimate) a
  // book-wide search. A book-wide first match on a short phrase cue used to
  // teleport the highlight to an identical string mid-book; with an estimate
  // available, a miss inside the bounded window now paints NOTHING instead
  // (the next matched cue recovers) — wrong-spot is worse than no-paint.
  // PLACE-INVARIANT TRUST GATE (incident 2026-08-26): whatever chunk the
  // follow paints feeds the place stores (History's lastHighlightedChunkIdx,
  // the MONOTONIC stats read frontier, the scroll save, the settle bookmark —
  // and via Drive sync's max-merge a bad forward value becomes permanent).
  // The resolver therefore reports HOW it found the chunk, and untrusted
  // answers (fuzzy gram vote, global text search) may paint but must never
  // persist place — and are rejected outright when they'd teleport the
  // follow far from the last trusted spot during sequential listening.
  let _lastResolveTrusted = false;                 // how resolveCueChunk got its last answer
  let _lastTrustedCi = -1, _lastTrustedCueIdx = -1;
  // Where each line already followed was placed (trusted resolutions only).
  // Going BACK over heard text — a backward scrub, a back swipe — reuses
  // these exact spots: the sequential cursor only runs forward, and the
  // text-search fallbacks can match a short line pages away.
  let _heard = new Map(), _heardRef = null;
  function _heardMap() {
    if (_heardRef !== chunks) { _heard = new Map(); _heardRef = chunks; }
    return _heard;
  }
  function _heardChunk(cueIdx) {
    const c = _heardMap().get(cueIdx);
    return (c && c.isConnected) ? c : null;
  }
  function _noteTrusted(chunk, cueIdx) {
    _lastResolveTrusted = true;
    const ci = chunks.indexOf(chunk);
    if (ci >= 0) { _lastTrustedCi = ci; _lastTrustedCueIdx = cueIdx; }
    if (ci >= 0 && cueIdx >= 0) {
      const m = _heardMap();
      m.delete(cueIdx); m.set(cueIdx, chunk);
      if (m.size > 5000) m.delete(m.keys().next().value);
    }
  }
  function _rejectTeleport(chunk, cueIdx) {
    if (_lastTrustedCi < 0) return false;
    const ci = chunks.indexOf(chunk);
    if (ci < 0) return true;
    // Sequential listening (small cue delta) cannot legitimately move the
    // follow dozens of chunks — that shape is a mismatch, not a seek.
    return Math.abs(cueIdx - _lastTrustedCueIdx) <= 6 && Math.abs(ci - _lastTrustedCi) > 30;
  }
  function resolveCueChunk(cueIdx, cueText, allowGlobal) {
    _lastResolveTrusted = false;
    const sc = _synthChunkFor(cueIdx, cueText);
    if (sc) { _noteTrusted(sc, cueIdx); _fcSyncFrom(cueIdx, cueText, sc); return sc; }
    if (pagedCueToChunk && cueIdx >= 0 && cueIdx < pagedCueToChunk.length &&
        pagedCueToChunk[cueIdx] >= 0) {
      const c = chunks[pagedCueToChunk[cueIdx]];
      if (c) { _noteTrusted(c, cueIdx); _fcSyncFrom(cueIdx, cueText, c); return c; }
    }
    // Sequential cursor: the next cue starts where the last one ended.
    // Head-matched from a trusted lock in a tiny window → trusted.
    const cc = _fcAdvance(cueIdx, cueText);
    if (cc) { _noteTrusted(cc, cueIdx); return cc; }
    const heard = _heardChunk(cueIdx);
    if (heard) { _noteTrusted(heard, cueIdx); _fcSyncFrom(cueIdx, cueText, heard); return heard; }
    const near = findChunkForTextNear(cueText, lastHighlightedChunkIdx, 8);
    if (near) {
      if (_lastNearWasFuzzy) {
        // A scrub never moves the page on a guess (it read as the reader
        // flying pages back mid-drag); the bridge keeps the last good paint.
        if (_scrubPainting) return null;
        if (_rejectTeleport(near, cueIdx)) return null;
        _fcSyncFrom(cueIdx, cueText, near);
        return near;                               // paint-only: _lastResolveTrusted stays false
      }
      _noteTrusted(near, cueIdx); _fcSyncFrom(cueIdx, cueText, near); return near;
    }
    // Wide searches below are for live audio re-acquiring after a jump; under
    // the finger they only risk a far, wrong page.
    if (_scrubPainting) return null;
    const expIdx = expectedChunkForCue(cueIdx);
    if (expIdx >= 0) {
      // ~2% of the book each side, floor 20 / cap 200 chunks.
      const radius = Math.min(200, Math.max(20, Math.round(chunks.length * 0.02)));
      const far = findChunkForTextNear(cueText, expIdx, radius);
      if (far) {
        if (_rejectTeleport(far, cueIdx)) return null;
        if (!_lastNearWasFuzzy) _noteTrusted(far, cueIdx);
        _fcSyncFrom(cueIdx, cueText, far);
      }
      return far;
    }
    const glob = allowGlobal ? findChunkForText(cueText) : null;
    if (glob) {
      if (_rejectTeleport(glob, cueIdx)) return null;
      _fcSyncFrom(cueIdx, cueText, glob);          // legacy path — paint-only, never trusted
    }
    return glob;
  }

  // Nearest cue index to `target` whose alignment entry is MATCHED (has a
  // real chunk), so setCueRangeHighlight can paint its exact text green.
  // Searches outward by index, biased BACKWARD first — in vertical-rl older
  // text sits to the right, so landing on a matched line at-or-before the
  // intended cue keeps unread content to the left and never reveals
  // upcoming text as "already here". Returns -1 if no cue is matched at all.
  function nearestMatchedCue(target) {
    if (!pagedCueToChunk || !pagedCueToChunk.length) return -1;
    const n = pagedCueToChunk.length;
    if (!Number.isFinite(target)) target = 0;
    target = Math.max(0, Math.min(n - 1, target));
    if (pagedCueToChunk[target] >= 0) return target;
    for (let d = 1; d < n; d++) {
      const lo = target - d, hi = target + d;
      if (lo >= 0 && pagedCueToChunk[lo] >= 0) return lo;
      if (hi < n && pagedCueToChunk[hi] >= 0) return hi;
    }
    return -1;
  }

  // GUARANTEE a green, right-justified highlight whenever the user enters /
  // switches into the reader. The user's hard requirement: NEVER a blank
  // viewport and NEVER white text with nothing colored — there must always
  // be a green line near the right edge with 2-3 lines of prior context.
  //
  // Intended "current" cue priority: explicit reentry jump → post-sync canonical
  // cue (one-shot _syncAlignCue, set by Drive sync) → _lastAudioCueIdx (audio
  // playhead) → last-read cue → active card's cue → first cue. We then snap to
  // the nearest MATCHED cue (so the exact text
  // paints green even if the intended cue happens to be alignment-unmatched)
  // and scroll it near-right-with-context. Falls back to a book-wide text
  // resolve if the alignment map is empty (legacy matcher), so SOMETHING
  // always shows. Returns true if a highlight was painted.
  // Set while an audio → read entry is placing the reader (see
  // _revealReaderSettledStill).
  let _entryFromAudio = false;
  function ensureGreenOnEnter(preferredCueIdx) {
    try {
      // Only act while the paged reader is actually the visible view. openView
      // schedules this on untracked 60ms/260ms timeouts; a fast READ→AUDIO
      // switch could otherwise let a leftover pass run against the hidden view
      // and clobber the shared _lastAudioCueIdx (corrupting lock-screen
      // cue-jump's relative base). Mirrors pagedCenterOnCue's guard.
      if (_readerHidden()) return false;
      const cues = (pagedCues?.length ? pagedCues : (window.__abCues || []));
      if (!cues.length || !chunks.length) return false;
      // 1. choose the intended current cue
      let want = (Number.isFinite(preferredCueIdx) && preferredCueIdx >= 0) ? preferredCueIdx : -1;
      // Post-SYNC alignment: a just-completed Drive sync set a canonical cue (the
      // card cue, which all modes keep fresh) for THIS title — prefer it over the
      // separately-synced read bookmark (lastReadCueIdx), which is stale if the
      // source device wasn't in read mode. One-shot + 15s fresh window +
      // title-scoped (mirrors _pendingAudioStartMs); cleared on use. An explicit
      // preferredCueIdx still wins (set above). Forward-only landing is preserved
      // by the backward-snap-to-matched-cue below; the no-cue-0 guard still holds.
      if (want < 0 && Number.isFinite(window._syncAlignCue) && window._syncAlignCue >= 0 &&
          window._syncAlignTitleId === window._activeTitleId &&
          Number.isFinite(window._syncAlignAt) && (Date.now() - window._syncAlignAt) < 15000) {
        want = window._syncAlignCue;
        window._syncAlignCue = null; window._syncAlignTitleId = null; window._syncAlignAt = null;
      }
      // Title-scope the shared cursor (mirror the _syncAlignCue guard above): a
      // stale cue from a DIFFERENT title must never be adopted as this title's
      // restore point. On mismatch we fall through to this title's own lastReadCueIdx
      // / paged bookmark — never 0, never the other title's spot.
      if (want < 0 && Number.isFinite(window._lastAudioCueIdx) && window._lastAudioCueIdx >= 0 &&
          window._lastAudioCueTitleId === window._activeTitleId) {
        want = window._lastAudioCueIdx;
      }
      if (want < 0 && Number.isFinite(lastReadCueIdx) && lastReadCueIdx >= 0) {
        want = lastReadCueIdx;
      }
      if (want < 0) {
        const ci = window.currentCardIndex;
        if (Number.isFinite(ci) && ci >= 0 && cues[ci]?.text &&
            window.allNotes?.[ci]?.expression === cues[ci].text) want = ci;
      }
      // NEVER fall back to cue 0 here. That was the worst place-loss bug:
      // on a cold/post-wipe enter with no resolvable cursor it painted cue 0,
      // scrolled to the book START, and clobbered the shared playhead to 0 —
      // discarding the scroll position loadEpub/centerOnActiveCard restored.
      // Instead, paint nothing and leave the user exactly where they are. (The
      // retry loop in runReaderEnterSetup just no-ops; the next user scroll
      // sets lastReadCueIdx via _creditReadCharsFromVisible, so a later enter
      // paints correctly.)
      if (want < 0) return false;
      // 2. Snap to the nearest MATCHED cue so exact green text paints even when
      //    the intended cue is alignment-unmatched. Bias STRICTLY BACKWARD: on
      //    reopen we must never paint the line AHEAD of where the user stopped
      //    (skipping a subtitle is a small place-loss; re-reading one is safe).
      //    Prefer the matched cue at-or-before `want`; only if NONE exists
      //    behind do we fall back to the symmetric search, purely so the
      //    viewport is never left blank. (want is >=0 here — guarded above.)
      let matchCue = -1;
      // Generated book: exact map — same backward bias, short reach.
      let chunk = null;
      const sm = _synthMap();
      if (sm && sm.cues === cues) {
        for (let i = Math.min(want, sm.n - 1); i >= 0 && i >= want - 20; i--) {
          if (sm.c2c[i] >= 0) { matchCue = i; chunk = chunks[sm.c2c[i]] || null; break; }
        }
        if (!chunk) matchCue = -1;
      }
      if (!chunk && pagedCueToChunk && pagedCueToChunk.length) {
        for (let i = Math.min(want, pagedCueToChunk.length - 1); i >= 0; i--) {
          if (pagedCueToChunk[i] >= 0) { matchCue = i; break; }
        }
      }
      if (!chunk && matchCue < 0) matchCue = nearestMatchedCue(want);
      if (!chunk && matchCue >= 0) chunk = chunks[pagedCueToChunk[matchCue]] || null;
      let paintText = (matchCue >= 0) ? cues[matchCue].text : (cues[want]?.text || '');
      // 3. absolute fallback — no matched cue (alignment empty / legacy map):
      //    resolve via book-wide text search so the viewport is never blank.
      if (!chunk) {
        chunk = resolveCueChunk(want, cues[want]?.text || '', true);
        paintText = cues[want]?.text || '';
      }
      if (!chunk) { log('ensureGreenOnEnter: no chunk for want=' + want); return false; }
      // Paint. setCueRangeHighlight now spans paragraph boundaries, so a
      // matched cue should always paint; but if it still comes back falsy
      // (e.g. the nearest matched cue's text genuinely isn't locatable),
      // try a book-wide resolve of the INTENDED cue before giving up, so we
      // never leave the viewport uncolored.
      // Word-timed cue → entry shows the karaoke GLOW parked on the line, not
      // the static block green (the user's "old static highlighting" on mode
      // re-entry). setCueRangeHighlight still resolves the range for the
      // scroll; the glow is the cursor.
      // (2026-09-10) Karaoke for EVERY cue: w-less cues get synthetic per-char
      // timing inside readerCuePainted, so the static green block never shows
      // (it used to flash before the word times arrived, e.g. SRT titles
      // being word-timed live).
      const _kw = (c) => !!(c && window.wordHighlight);
      let paintCue = (matchCue >= 0) ? cues[matchCue] : (cues[want] || null);
      let r = setCueRangeHighlight(chunk, paintText, _kw(paintCue));
      if (!r) {
        const alt = resolveCueChunk(want, cues[want]?.text || '', true);
        if (alt && alt !== chunk) {
          const r2 = setCueRangeHighlight(alt, cues[want]?.text || '', _kw(cues[want]));
          if (r2) { chunk = alt; r = r2; paintCue = cues[want] || null; }
        }
      }
      if (!r) { log('ensureGreenOnEnter: paint failed want=' + want); return false; }
      if (_kw(paintCue)) {
        let ok = false;
        try { ok = !!window.wordHighlight.readerCuePainted(r, paintCue); } catch (_) {}
        // Glow didn't bind → repaint the block highlight (never NO indicator).
        if (!ok) log('ensureGreenOnEnter: karaoke bind failed (no block fallback)');
      }
      lastHighlightedCue = -1;             // let the next live audio-follow paint fire
      window._lastAudioCueIdx = want; window._lastAudioCueTitleId = window._activeTitleId;      // keep the shared cursor at the intended cue (title-stamped)
      // The reader deliberately LANDED here — make the read cursor agree, the
      // same rule centerOnActiveCard applies on a card→read entry. Without
      // this, an audio→read entry that follows the playhead paints the green
      // line at the audio cue while lastReadCueIdx silently keeps the
      // PREVIOUS read session's spot; a quick read→card switch then syncs the
      // card from that stale cursor (syncCardToCurrentCue prefers the read
      // cursor when paused) and jumps the card far from where the user was —
      // the "switch to card jumped to the middle of the book" place-loss.
      lastReadCueIdx = want;
      lastProgrammaticScrollTime = Date.now();
      try { scrollChunkNearRightWithContext(chunk, 3, { allowFarJump: true }); } catch (_) {}
      log('[scroll-trace] ensureGreenOnEnter want=' + want + ' matchCue=' + matchCue + ' painted=' + !!r);
      return !!r;
    } catch (e) { log('ensureGreenOnEnter err: ' + e.message); return false; }
  }
  window.pagedEnsureGreenOnEnter = ensureGreenOnEnter;
  // Expose the paged reader's live read cursor so the reentry dialog can
  // capture a "stay at read position" anchor BEFORE loadAudiobookCues wipes it.
  window._pagedReadCueIdx = function () { return lastReadCueIdx; };
  // Resolve the read cursor's audio START TIME (ms) from the PAGED cue array, so
  // audio-mode entry and read-mode PLAY seek to the line the user actually read
  // — WITHOUT indexing the paged cursor into the legacy abCues array (which can
  // be a different indexing). Returns null when there is no valid read cue, so
  // callers fall back to the saved position and NEVER coerce to book start.
  window._pagedReadCueStartMs = function () {
    try {
      // lastReadCueIdx is ALWAYS a pagedCues index — never index it into a
      // different array. When pagedCues is transiently empty (mid-reload), return
      // null so callers fall back to the saved audio position (invariant-safe).
      const rc = lastReadCueIdx;
      if (pagedCues?.length && rc >= 0 && rc < pagedCues.length && Number.isFinite(pagedCues[rc]?.startMs)) {
        return pagedCues[rc].startMs;
      }
    } catch (_) {}
    return null;
  };

  // Scroll the chunk into view. In vertical-rl, that means aligning the
  // chunk's right edge with the viewport's right edge (where new content
  // appears in our scroll model). scrollIntoView({block: 'start'}) honors
  // writing-mode-aware logical axes in modern WebKit.
  function scrollChunkIntoView(chunk) {
    if (!chunk) return;
    try {
      chunk.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'nearest' });
    } catch (e) {
      // Fallback for older WebKit: compute scrollLeft manually.
      const cr = chunk.getBoundingClientRect();
      const sr = scrollEl.getBoundingClientRect();
      const delta = cr.right - sr.right;
      scrollEl.scrollBy({ left: delta, behavior: 'smooth' });
    }
  }

  // Center the view on the active card AND highlight that card's exact
  // text within the matched chunk. Uses the same CSS Custom Highlight
  // key (cue-active) the legacy reader uses, so the existing
  // ::highlight(cue-active) rule in theme.css recolors the text green
  // without us writing any extra CSS.
  // Re-apply the saved per-book scroll position for EPUB-only titles (no card
  // to anchor to). Fire-and-forget; skips while the user is actively scrolling
  // so it never yanks them mid-read.
  // SYNCHRONOUS (uses the value cached by loadEpub, not an async getPref) so it
  // can't lose a race with the prewarm's own scroll save.
  function restoreReadScrollIfNoCard() {
    if (!scrollEl) return;
    if (Array.isArray(window.allNotes) && window.allNotes.length > 0) return; // has cards → centerOnActiveCard handles it
    if (Date.now() - lastUserScrollTime < 5000) return; // actively reading — don't yank
    // EPUB-only reopen: prefer the bookmark LINE (engine-agnostic, line-exact);
    // fall back to the saved raw scrollLeft only when there's no bookmark.
    if (_bookmarkChunkIdx >= 0 && _bookmarkChunkIdx < chunks.length &&
        (chunks[_bookmarkChunkIdx].getBoundingClientRect().width || 0) > 0) {
      // Only take the line-exact path when the chunk is actually laid out;
      // otherwise the relative scroll silently no-ops — fall THROUGH to the raw
      // savedReadScrollLeft fallback below instead of returning to a dead no-op.
      suppressScrollSave = true;
      lastProgrammaticScrollTime = Date.now();
      try { scrollChunkNearRightWithContext(chunks[_bookmarkChunkIdx], 3, { allowFarJump: true }); } catch (_) {}
      setTimeout(() => { suppressScrollSave = false; }, 200);
      log('restoreReadScrollIfNoCard → bookmark chunk ' + _bookmarkChunkIdx);
      return;
    }
    const sl = savedReadScrollLeft;
    if (Number.isFinite(sl) && Math.abs(sl) > 1 && Math.abs(scrollEl.scrollLeft - sl) > 2) {
      suppressScrollSave = true;
      lastProgrammaticScrollTime = Date.now(); // don't let this restore count as reading
      scrollEl.scrollTo({ left: sl, behavior: 'instant' });
      setTimeout(() => { suppressScrollSave = false; }, 200);
      log('restoreReadScrollIfNoCard → ' + sl);
    }
  }

  function centerOnActiveCard() {
    try {
      const idx = window.currentCardIndex;
      const card = (Number.isFinite(idx) && Array.isArray(window.allNotes)) ? window.allNotes[idx] : null;
      if (!card?.expression) {
        // EPUB-only (or no active card): there's no card to anchor to, so
        // instead of leaving the reader at the start, re-apply the user's
        // saved scroll position. loadEpub's initial scrollTo runs before
        // vertical-rl layout settles and snaps back to 0; this restores it.
        clearCueHighlight();
        restoreReadScrollIfNoCard();
        return;
      }
      // Resolve the (chunk, cueText) for the active card. The alignment
      // map (cue→chunk) is the reliable path when available — short
      // common card text like "うん" would false-match the wrong chunk
      // via findChunkForText (which returns the FIRST chunk whose
      // normalized text contains the target). When the active card IS
      // a cue (SRT-only titles, currentCardIndex IS the cue index),
      // the map lands exactly. For deck-derived cards whose expression
      // isn't a cue, fall back to text search.
      let chunk = null;
      let highlightText = card.expression;
      // SRT-cards titles: the active card IS a cue (card index === cue index).
      // Use the robust resolver (map → bounded local → book-wide) so short
      // common text doesn't false-match a far chunk and the highlight is
      // always placed.
      // Combined/grouper cards carry cueIndices; resolve via the card's FIRST
      // (anchor) cue rather than indexing pagedCues by the card index (which is
      // wrong once a card holds many cues, and card.expression is joined text).
      const _hasCueArr = Array.isArray(card.cueIndices) && card.cueIndices.length;
      const _aCueIdx = _hasCueArr ? card.cueIndices[0] : idx;
      if (pagedCues[_aCueIdx]?.text && (_hasCueArr || pagedCues[_aCueIdx].text === card.expression)) {
        chunk = resolveCueChunk(_aCueIdx, pagedCues[_aCueIdx].text, true);
        if (chunk) {
          highlightText = pagedCues[_aCueIdx].text;
          // The user navigated HERE in card mode — make the read cursor agree
          // BEFORE the programmatic centering scroll below fires the 400ms
          // debounced save. Without this, that save persisted the PREVIOUS
          // read session's lastReadCueIdx, silently regressing the title's
          // card index below the card the user is looking at.
          lastReadCueIdx = _aCueIdx;
        }
      }
      // Deck-derived card whose expression isn't a cue → search near the
      // current position first, then book-wide.
      if (!chunk) {
        chunk = findChunkForTextNear(card.expression, lastHighlightedChunkIdx, 12) ||
                findChunkForText(card.expression);
      }
      if (!chunk) {
        log(`centerOnActiveCard: no chunk match for "${card.expression.slice(0, 20)}..."`);
        clearCueHighlight();
        return;
      }
      log(`centerOnActiveCard: card ${idx}, chunk found, highlighting`);
      // Paint the highlight FIRST so the user sees the new active sentence
      // immediately, even before any scroll animation completes.
      // NEVER while the reader is hidden (prewarm/boot in card/audio mode):
      // a cue-active registration on non-rendered text is exactly the stale
      // highlight that bled onto the audio view's Repeat Chapter label on
      // first open (::highlight paint ignores element !important rules, so
      // theme.css can't defend against it). Visible-reader entry repaints via
      // runReaderEnterSetup/ensureGreenOnEnter, so nothing is lost.
      if (!_readerHidden()) {
        // Word-timed cue → park the karaoke glow instead of the static block
        // highlight (same entry treatment as ensureGreenOnEnter).
        // Deck-derived text that is not a cue still gets the indicator, parked
        // via synthetic timing (it used to fall back to the block green).
        const _cCue = (pagedCues[_aCueIdx] && highlightText === pagedCues[_aCueIdx].text)
          ? pagedCues[_aCueIdx]
          : { text: highlightText, startMs: card.audiobookStartMs || 0, endMs: card.audiobookEndMs || 0 };
        const _cKw = !!(_cCue && window.wordHighlight);
        const _r = setCueRangeHighlight(chunk, highlightText, _cKw);
        if (_cKw && _r) {
          let _ok = false;
          try { _ok = !!window.wordHighlight.readerCuePainted(_r, _cCue); } catch (_) {}
          if (!_ok) log('scroll-follow paint: karaoke bind failed (no block fallback)');
        }
      }
      // Then scroll if any part of the highlight overflows the viewport,
      // respecting the user-scroll grace period (5 s = "they're reading
      // independently, don't yank back"). openView resets
      // lastUserScrollTime so the initial enter always centers correctly.
      if (Date.now() - lastUserScrollTime < 5000) return;
      // Use the near-right-with-context positioning so the user
      // always opens the reader oriented: active chunk near the
      // right edge, ~3 lines of previously-read text visible.
      // Replaces the old "autoScrollForRange or scrollChunkIntoView
      // fallback" pair — those produced the "highlight slightly
      // off-screen" cases the user reported.
      log('[scroll-trace] centerOnActiveCard → scrollChunkNearRightWithContext');
      // Tag the scroll programmatic + suppress the debounced save while it
      // animates (mirrors restoreReadScrollIfNoCard): this centering must
      // never count as user reading nor persist a position by itself.
      suppressScrollSave = true;
      lastProgrammaticScrollTime = Date.now();
      setTimeout(() => { suppressScrollSave = false; }, 200);
      scrollChunkNearRightWithContext(chunk, 3, { allowFarJump: true });
    } catch (e) { log('centerOnActiveCard error:', e.message); }
  }

  // ===================== PAGED SCROLL PHYSICS (experimental) =====================
  // Gives the free-scroll reader a "paged" feel. A slow horizontal drag rubber-
  // bands (resistance grows the further you pull) and SNAPS BACK to where you
  // started on release — so you can peek around the current spot/playhead
  // without losing it. If the same gesture goes sideways THEN UP, the rubber
  // band UNLOCKS and you can browse freely (no snap-back). A quick horizontal
  // swipe turns one page. We drive scrollLeft directly (touch-action:none takes
  // touch off the native scroller); programmatic scrolls (cue-follow, restore)
  // still work because scrollLeft is unchanged as the source of truth.
  // Kill switch: localStorage.PAGED_PHYSICS = '0'. All feel constants are here.
  const PHYS = {
    COMMIT_PX: 10,   // finger travel before a drag is "ours" (below = tap, handled elsewhere)
    RUBBER_C: 0.55,  // rubber-band stiffness (lower = stiffer / more pushback)
    PEEK_FRAC: 0.85, // max peek distance as a fraction of viewport width (asymptote)
    FLING_V: 0.45,   // px/ms swipe velocity that turns a page
    SNAP_MS: 340,    // snap-back animation duration
    TURN_MS: 300,    // page-turn animation duration
    DIR: 1,          // flip to -1 if drag/turn direction feels reversed on device
  };
  // Column width in vertical-rl = the line-height (horizontal extent of one
  // vertical text line). Used to advance pages by WHOLE columns so no line is
  // partially rendered at a page boundary. Falls back when line-height is
  // 'normal'. Measured off a real chunk (chunks may override innerEl's line-height).
  // The reference must be a BODY-TEXT chunk. chunks[0] is often not one: a
  // generated book opens with a 0.72em notice paragraph, a real EPUB with a
  // heading — both have a different line pitch, which put every edge mask,
  // page turn and follow scroll on the wrong column grid (half-cut lines at
  // both edges). Pick the chunk whose line-height is the most common in a
  // sample spread over the book; re-picked whenever the chunk list changes.
  let _colRefEl = null, _colRefFor = null;
  function _colRef() {
    if (!chunks || !chunks.length) return innerEl;
    if (_colRefFor === chunks && _colRefEl && _colRefEl.isConnected) return _colRefEl;
    const votes = new Map();
    const n = chunks.length, step = Math.max(1, Math.floor(n / 24));
    let best = chunks[0], bestN = 0;
    for (let i = 0; i < n; i += step) {
      const lh = Math.round(parseFloat(getComputedStyle(chunks[i]).lineHeight) * 10);
      if (!(lh > 0)) continue;
      const v = votes.get(lh) || { c: 0, el: chunks[i] };
      v.c++; votes.set(lh, v);
      if (v.c > bestN) { bestN = v.c; best = v.el; }
    }
    _colRefEl = best; _colRefFor = chunks;
    return best;
  }
  function _columnWidth() {
    try {
      const el = _colRef() || innerEl;
      const cs = getComputedStyle(el);
      let lh = parseFloat(cs.lineHeight);
      if (!Number.isFinite(lh) || lh <= 0) lh = (parseFloat(cs.fontSize) || 18) * 1.7;
      return Math.max(12, lh);
    } catch (_) { return 36; }
  }
  let physDragging = false; // true while OUR drag owns the gesture (existing tap/swipe handlers bail)
  let _physAnim = null;
  let _edgeMaskL = null, _edgeMaskR = null; // black strips hiding partial columns at the two edges
  let _maskLW = 0, _maskRW = 0;             // their current widths (px) — autoscroll excludes them from "visible"
  let _edgeMaskRafPending = false;
  function _physEnabled() {
    try { return localStorage.getItem('PAGED_PHYSICS') !== '0'; } catch (_) { return true; }
  }
  function _cancelPhysAnim() { if (_physAnim) { cancelAnimationFrame(_physAnim); _physAnim = null; } }
  // iOS-style rubber band: displacement asymptotes to PEEK_FRAC*dim as the raw
  // finger delta grows, so the further you pull the more it resists.
  function _rubber(d, dim) {
    const max = PHYS.PEEK_FRAC * dim;
    const s = d < 0 ? -1 : 1;
    const a = Math.abs(d);
    return s * (1 - 1 / (a * PHYS.RUBBER_C / max + 1)) * max;
  }
  function _physAnimateTo(target, ms, onDone) {
    _cancelPhysAnim();
    const from = scrollEl.scrollLeft;
    const delta = target - from;
    if (Math.abs(delta) < 0.5) { if (onDone) onDone(); return; }
    const t0 = performance.now();
    const ease = (p) => 1 - Math.pow(1 - p, 3); // ease-out cubic
    let lastWritten = null; // value WE last set (read back, so bound-clamping isn't mistaken for an external write)
    let prevWritten = from; // value we set the frame BEFORE (sizes the per-frame tolerance)
    const step = (now) => {
      // ABORT only if a DIFFERENT writer moved the scroll between frames (a
      // restore, the 600ms re-force verifier, a cue jump): this loop writes
      // ABSOLUTE positions from a `from` captured at start, so reasserting its
      // stale trajectory would erase the other writer's position — the
      // place-keeping bug class. onDone is intentionally skipped (the new owner
      // finishes its own work).
      //
      // The tolerance SCALES with our own last per-frame motion. iOS composites
      // scrolling on a separate thread, so during a fast page-turn animation
      // scrollLeft reads back up to ~one frame of motion BEHIND what we just
      // wrote (AI-loop main-thread jank widens the lag). The old flat 2px guard
      // mistook that lag for an external write and aborted ~1 column in — the
      // "swipe only turns 1-2 lines" bug, even though the turn computed 8
      // columns. A genuine external write lands FAR off our smooth trajectory,
      // well past 2× a frame step, so it's still caught.
      if (lastWritten !== null) {
        const ownStep = Math.abs(lastWritten - prevWritten);
        // Floor of 30px (well under one column, W≈50, so a real external jump —
        // restore / cue-jump, always ≥1 column — is still caught): on the START
        // and END frames our own motion is ~0, so the per-step term collapses
        // and only the floor matters. There the iOS compositor is still settling
        // the rubber-band drag from the finger lift and reads back ~9-15px off
        // (measured) — a flat 8px floor mistook that for an external write and
        // aborted ~1 column in (the residual "swipe goes 1-2 columns").
        const tol = Math.max(30, ownStep * 2 + 8);
        const dev = Math.abs(scrollEl.scrollLeft - lastWritten);
        if (dev > tol) {
          try { if (window.kperf) window.kperf.mark('physAbort dev=' + Math.round(dev) + ' tol=' + Math.round(tol) + ' step=' + Math.round(ownStep), 1); } catch (_) {}
          _physAnim = null;
          return;
        }
      }
      const p = Math.min(1, (now - t0) / ms);
      lastProgrammaticScrollTime = Date.now();
      scrollEl.scrollLeft = from + delta * ease(p); // browser clamps to scroll bounds
      prevWritten = (lastWritten === null) ? from : lastWritten;
      lastWritten = scrollEl.scrollLeft;
      if (p < 1) _physAnim = requestAnimationFrame(step);
      else { _physAnim = null; if (onDone) onDone(); }
    };
    _physAnim = requestAnimationFrame(step);
  }
  // Settle the reading (right) edge exactly onto a column boundary so no
  // vertical line is ever partially rendered. NOTE: no longer wired to the
  // page-turn — _predictLandingTarget folds this exact correction into the
  // turn's animation target instead (the post-hoc instant scrollBy here was
  // the post-swipe jerk). Kept as the reference implementation of the
  // fold/cluster math and as a manual realignment helper.
  // This is the SAME alignment
  // autoScrollForRange uses for cues — align a line-box right edge to
  // (sr.right - pad), where `pad` reserves room for the furigana that sits to
  // the right of the base column — but applied to the NEAREST column on any
  // settle (swipe page-turn, snap-back, post-autoscroll). Two robustness
  // choices matter for cross-platform correctness:
  //   • INSTANT scrollBy (no behavior:'smooth') — WKWebView's smooth-scroll
  //     easing lands a few px off the boundary, which is exactly why iOS
  //     autoscroll looked un-clean while Android's did; an instant scrollBy
  //     lands precisely on both.
  //   • the MEDIAN residual over every visible column (the grid is one
  //     continuous pitch since the CSS zeroes all chunk margins/padding) — so
  //     a stray glyph rect can't skew the alignment.
  // THE one furigana gutter, used by EVERY right-edge aligner (column snap,
  // cue autoscroll, chunk positioning): at least the rt extent (~0.55em of
  // the reader font). The aligners used to carry different pads (16px / 24px
  // / 5%), so some rest positions reserved less room than the furigana
  // needed and the rt fell beyond the SCROLLPORT — where no edge-mask logic
  // can ever reveal it.
  function _furiGutter(srWidth) {
    let fs = 24;
    try { fs = parseFloat(getComputedStyle(innerEl).fontSize) || 24; } catch (_) {}
    return Math.max(Math.min(24, srWidth * 0.05), fs * 0.55);
  }
  // How far the furigana of lines whose base glyphs sit AT-OR-LEFT-OF `edgeX`
  // pokes past edgeX (px, 0 if none). MEASURE THE <rt> ELEMENTS, NOT <ruby>:
  // in BOTH engines the rt annotation box lies entirely OUTSIDE the ruby
  // element's bounding rect (geometry probe 2026-06-09, WebKit & Blink) —
  // every earlier ruby-rect based check here was blind to the furigana,
  // which is why right-edge furigana kept getting cut off / masked on both
  // platforms. The same probe shows the ruby rect spans EXACTLY the base
  // glyph column, which the admit test below leans on:
  //   admit a ruby only when its base column ENDS at/left of edgeX
  //   (br.right <= edgeX + 2) — i.e. the base glyphs themselves are fully on
  //   the visible side. The earlier "base STARTS left of edgeX" test also
  //   admitted the masked previous-page column at the reading edge (its base
  //   starts a few px inside the viewport but lives under the mask), so its
  //   furigana — a full column off-screen — was counted as "overhang", and
  //   the page-turn prediction landed every fling ~1em short of the grid.
  //   The base-END test keeps that hidden column out while still admitting
  //   the left-mask case (the next page's first line, whose base ends under
  //   the mask, left of the mask edge). Fragmented rubies (base split across
  //   a column break) have a multi-column union rect and get excluded by the
  //   same test — a missed reveal at worst, never a wrong one.
  // `shift` subtracts a predicted scroll delta so the page-turn physics can
  // evaluate the LANDING position before animating (screenX_at_landing =
  // rect.x - shift); callers measuring the current position pass 0.
  function _rtOverhangPast(edgeX, chunkList, shift = 0) {
    let need = 0, scanned = 0;
    let fs = 24;
    try { fs = parseFloat(getComputedStyle(innerEl).fontSize) || 24; } catch (_) {}
    const maxBaseW = fs * 1.9;   // one base column ≈ fs wide; wider = fragmented across a column break
    for (const ch of chunkList) {
      let rubies; try { rubies = ch.querySelectorAll('ruby'); } catch (_) { continue; }
      for (const rb of rubies) {
        if (++scanned > 600) return need;  // hard cap: degenerate chunking can't melt a scroll frame
        let br; try { br = rb.getBoundingClientRect(); } catch (_) { continue; }
        if (!br.width || br.right - shift > edgeX + 2) continue; // base glyphs not fully on the visible side
        // A ruby whose base wraps across a column break reports a multi-
        // column UNION rect — its rt rects can't be attributed to one column,
        // so skip it (a missed reveal at worst, never a wrong one).
        if (br.width > maxBaseW) continue;
        let rts; try { rts = rb.querySelectorAll('rt'); } catch (_) { continue; }
        for (const rt of rts) {
          let rr; try { rr = rt.getBoundingClientRect(); } catch (_) { continue; }
          if (!rr.width) continue;
          const right = rr.right - shift;
          if (right > edgeX + 1) need = Math.max(need, right - edgeX);
        }
      }
    }
    return need;
  }
  function _snapToColumn() {
    if (!scrollEl || physDragging || !_physEnabled()) return;
    if (!document.body.classList.contains('mode-read')) return;
    const sr = scrollEl.getBoundingClientRect();
    if (sr.width < 40) return;
    const W = _columnWidth();
    const pad = _furiGutter(sr.width);
    const targetX = sr.right - pad;            // reading edge, furigana room reserved
    const list = (chunks && chunks.length) ? chunks : (innerEl ? [innerEl] : []);
    // A chunk's bounding-box RIGHT edge IS a true column boundary — furigana
    // included (it's the element's full extent) and free of the per-glyph
    // noise that getClientRects gives (ruby annotations emit their own rects
    // offset from the base column, which skewed the old median by ~a column).
    //
    // PHASE: text chunks between two images share one continuous grid of
    // pitch W, but an inline IMAGE has arbitrary width, so chunks AFTER an
    // image are phase-shifted (imageWidth mod W) relative to chunks before
    // it. The old global median could then FLIP between the two phase
    // clusters on a settle and fold the page by up to ~a full column —
    // swallowing an unread line (the "lines get skipped on swipe" bug that
    // appeared when EPUB images started rendering). Anchor the settle to the
    // phase of the chunk nearest the READING edge — the line the user is
    // about to read can then never be folded past — and use the median only
    // over chunks IN THAT SAME PHASE (keeps the original stray-rect
    // robustness without mixing clusters).
    const res = [];
    let edgeD = null, edgeDist = Infinity;
    for (const ch of list) {
      let cb; try { cb = ch.getBoundingClientRect(); } catch (_) { continue; }
      if (cb.width < 1 || cb.height < 1) continue;
      if (cb.right < sr.left - W || cb.left > sr.right + W) continue; // not near viewport
      let d = cb.right - targetX;               // residual to this chunk's leading column edge
      d -= W * Math.round(d / W);               // fold to nearest boundary, [-W/2, W/2]
      res.push(d);
      const dist = Math.abs(cb.right - targetX);
      if (dist < edgeDist) { edgeDist = dist; edgeD = d; }
    }
    if (!res.length) return;
    let cluster = res;
    if (edgeD !== null) {
      // Same-phase = folded residual within W/4 of the edge chunk's (allowing
      // the wrap-around at ±W/2).
      cluster = res.filter(d => {
        const dd = Math.abs(d - edgeD);
        return dd <= W / 4 || Math.abs(dd - W) <= W / 4;
      });
      if (!cluster.length) cluster = [edgeD];
    }
    cluster.sort((a, b) => a - b);
    const off = cluster[Math.floor(cluster.length / 2)]; // median within the reading-edge phase
    if (Math.abs(off) < 4) return;               // already on a boundary (autoscroll's own tolerance)
    lastProgrammaticScrollTime = Date.now();
    scrollEl.scrollBy({ left: off });            // same sign convention as autoScrollForRange
  }
  // Landing-spot prediction for the physics page-turn: evaluate, at the
  // TARGET scroll position, the same two corrections that used to run as
  // post-turn fixups (the column-phase settle from _snapToColumn, then the
  // furigana-overhang nudge), and fold them INTO the animation target — one
  // smooth motion, nothing moves after it stops. The post-hoc versions were
  // the "jitter after page swipes": a 300ms ease finished, then an instant
  // scrollBy yanked the page a few px (and 450ms later the nudge could yank
  // it again). Layout is static during scrolling, so rects measured NOW are
  // exact at the landing after subtracting the scroll delta — the prediction
  // sees the post-image phase shift, the landing edge line's furigana, all
  // of it, before a single frame is animated.
  function _predictLandingTarget(baseTarget) {
    const sr = scrollEl.getBoundingClientRect();
    if (sr.width < 40) return baseTarget;
    const W = _columnWidth();
    const pad = _furiGutter(sr.width);
    const targetX = sr.right - pad;
    const shift = baseTarget - scrollEl.scrollLeft;  // screenX_at_landing = rect.x - shift
    const list = (chunks && chunks.length) ? chunks : (innerEl ? [innerEl] : []);
    // Column-phase residual at the landing — same fold/cluster median as
    // _snapToColumn, on shifted rects (see that function for the why).
    const res = [];
    let edgeD = null, edgeDist = Infinity;
    const nearRight = [];
    for (const ch of list) {
      let cb; try { cb = ch.getBoundingClientRect(); } catch (_) { continue; }
      if (cb.width < 1 || cb.height < 1) continue;
      const right = cb.right - shift, left = cb.left - shift;
      if (right < sr.left - W || left > sr.right + W) continue;
      if (right > sr.right - W * 1.6) nearRight.push(ch);
      let d = right - targetX;
      d -= W * Math.round(d / W);
      res.push(d);
      const dist = Math.abs(right - targetX);
      if (dist < edgeDist) { edgeDist = dist; edgeD = d; }
    }
    let off = 0;
    if (res.length && edgeD !== null) {
      let cluster = res.filter(d => {
        const dd = Math.abs(d - edgeD);
        return dd <= W / 4 || Math.abs(dd - W) <= W / 4;
      });
      if (!cluster.length) cluster = [edgeD];
      cluster.sort((a, b) => a - b);
      off = cluster[Math.floor(cluster.length / 2)];
      if (Math.abs(off) < 2) off = 0;   // already on-grid: don't churn subpixels
    }
    // Furigana overhang at the phase-corrected landing: if the landing edge
    // line's rt would stick past the scrollport, advance just enough to show
    // it (same measurement the settle-nudge uses, evaluated pre-flight).
    const over = _rtOverhangPast(sr.right, nearRight, shift + off);
    if (over > 1) off += Math.min(over + 2, W);
    return baseTarget + off;
  }
  function _ensureEdgeMasks() {
    const mk = (id) => {
      const d = document.createElement('div');
      d.id = id;
      d.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;background:#000;z-index:2700;pointer-events:none;';
      (viewEl || document.body).appendChild(d);
      return d;
    };
    if (!_edgeMaskL || !_edgeMaskL.isConnected) _edgeMaskL = mk('pagedEdgeMaskL');
    if (!_edgeMaskR || !_edgeMaskR.isConnected) _edgeMaskR = mk('pagedEdgeMaskR');
  }
  // Hide the PARTIAL column at BOTH edges so no vertical line is ever shown
  // half-rendered (furigana included). The far (left / unread) edge gets the
  // large `viewport mod columnWidth` leftover; the reading (right) edge gets the
  // thin sliver of the PREVIOUS column that peeks past the reading column — the
  // "few pixels on the right" on iPhone, and the ~1px that appears after a font
  // change on Android. Both strips match the reader background so they read as
  // page margins. Display-only: it never scrolls, so it can't disturb autoscroll
  // or jiggle, and `_columnWidth()` is recomputed each call so font changes
  // (which change the column pitch) are tracked immediately.
  function _updateEdgeMask() {
    if (!scrollEl) return;
    _ensureEdgeMasks();
    const on = _physEnabled() && document.body.classList.contains('mode-read') &&
               !_readerHidden();
    if (!on) { _edgeMaskL.style.width = '0'; _edgeMaskR.style.width = '0'; _maskLW = 0; _maskRW = 0; return; }
    const sr = scrollEl.getBoundingClientRect();
    if (sr.width < 40) { _edgeMaskL.style.width = '0'; _edgeMaskR.style.width = '0'; _maskLW = 0; _maskRW = 0; return; }
    const W = _columnWidth();
    const list = (chunks && chunks.length) ? chunks : (innerEl ? [innerEl] : []);
    const lefts = [], rights = [];
    const edgeChunks = [];   // chunks near the reading (right) edge — see furigana allowance below
    const leftEdgeChunks = []; // chunks near the far (left) edge — for the left-mask rt extension
    // PHASE anchors: inline images have arbitrary width, so chunks before and
    // after one sit on DIFFERENT column grids (phase-shifted by imageWidth
    // mod W). A global median over mixed phases could pick the WRONG side and
    // size a mask a near-full column off — which showed half-rendered glyphs
    // at the left edge near images. Anchor each mask to the phase of the
    // chunk actually AT its edge, and take the median only within that phase.
    let lAnchor = null, lBest = Infinity, rAnchor = null, rBest = Infinity;
    for (const _v of (list === chunks ? _chunkRectsNearX(sr, W).list : list.map((ch) => { let r = null; try { r = ch.getBoundingClientRect(); } catch (_) {} return r ? { ch, r } : null; }).filter(Boolean))) {
      const ch = _v.ch, cb = _v.r;
      if (cb.width < 1 || cb.height < 1) continue;
      if (cb.right < sr.left - W || cb.left > sr.right + W) continue;
      if (cb.right > sr.right - W * 1.6) edgeChunks.push(ch);
      if (cb.left < sr.left + W * 1.6) leftEdgeChunks.push(ch);
      // cb.right is a true column boundary; the grid has uniform pitch W.
      // Left: from sr.left to the leftmost grid boundary still >= sr.left.
      const lv = cb.right + Math.ceil((sr.left - cb.right) / W) * W - sr.left;     // in [0, W)
      // Right: from the rightmost grid boundary still <= sr.right to sr.right.
      const rv = sr.right - (cb.right + Math.floor((sr.right - cb.right) / W) * W); // in [0, W)
      lefts.push(lv); rights.push(rv);
      const dL = (cb.left <= sr.left && cb.right >= sr.left) ? 0
               : Math.min(Math.abs(cb.left - sr.left), Math.abs(cb.right - sr.left));
      if (dL < lBest) { lBest = dL; lAnchor = lv; }
      const dR = (cb.left <= sr.right && cb.right >= sr.right) ? 0
               : Math.min(Math.abs(cb.left - sr.right), Math.abs(cb.right - sr.right));
      if (dR < rBest) { rBest = dR; rAnchor = rv; }
    }
    let bg = '#000';
    try {
      bg = getComputedStyle(scrollEl).backgroundColor;
      if (!bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') bg = getComputedStyle(document.body).backgroundColor || '#000';
    } catch (_) {}
    // Median within the edge-anchored phase cluster (W-wraparound aware).
    const med = (a, anchor) => {
      if (!a.length) return 0;
      let c = a;
      if (anchor !== null) {
        c = a.filter(v => {
          const d = Math.abs(v - anchor);
          return d <= W / 4 || Math.abs(d - W) <= W / 4;
        });
        if (!c.length) c = [anchor];
      }
      c.sort((x, y) => x - y);
      return c[Math.floor(c.length / 2)];
    };
    // A leftover under the old 1.5px floor was treated as nothing — but a
    // 1px sliver of a vertical line IS a visible fragment. Cover anything
    // real, and round up by a pixel so sub-pixel layout can't leak one back.
    const effW = (raw) => (raw > 0.4 ? Math.min(Math.ceil(raw) + 1, W) : 0);
    _maskLW = effW(med(lefts, lAnchor));
    _maskRW = effW(med(rights, rAnchor));
    // Furigana allowance (right/reading edge only), applied CONDITIONALLY and
    // MEASURED: a line's <rt> renders to the RIGHT of its base column — past
    // the boundary where this mask begins — so the mask painted over the
    // furigana of whichever line sat at the reading edge. This bites at BOTH
    // kinds of rest position: after a page-turn settle (_snapToColumn parks
    // the boundary `pad` inside the viewport precisely to make furigana room,
    // and the mask residual then equals that pad — covering the very gutter
    // the snap reserved) AND at free-scroll stops (boundary anywhere). A
    // fixed shrink was tried first and was not enough (rt extent varies with
    // font size/family). So: find every <ruby> that STARTS in the visible
    // area but EXTENDS under the mask's left edge (= the edge line's
    // overhanging furigana; a ruby fully under the mask belongs to the hidden
    // partial column and must stay hidden), MEASURE the deepest overhang, and
    // pull the mask back exactly that far (+2px). Furigana-free edge lines
    // keep the strict edge so no viewable width is wasted. Recomputed every
    // scroll frame, so it tracks the hybrid free-scroll/paginated motion.
    // (When a free-scroll stop puts the boundary within ~an rt-height of the
    // viewport edge, the rt is beyond the SCROLLPORT itself — no mask can
    // reveal it; the snap gutter makes that rare at settled positions.)
    // CRITICAL: the allowance shrinks only the PAINTED overlay width
    // (_maskRPaint), never _maskRW itself — the physics page-turn derives its
    // whole-column count from `dim − (_maskLW + _maskRW)` (anchorMaskTotal),
    // and shrinking the logical width broke that identity by up to 0.6 W, so
    // round() counted one extra column and every turn past a furigana edge
    // line SWALLOWED an unread line. Paint and arithmetic are now separate.
    // Furigana refinements run only with real chunking: under the [innerEl]
    // fallback the "edge chunk" is the whole book and the per-frame ruby scan
    // would walk every ruby in it (this runs once per scroll frame).
    const _realChunks = !!(chunks && chunks.length);
    let _maskRPaint = _maskRW;
    if (_maskRW > 0 && edgeChunks.length && _realChunks) {
      const need = _rtOverhangPast(sr.right - _maskRW, edgeChunks);
      if (need > 0) _maskRPaint = Math.max(0, _maskRW - Math.min(need + 2, W * 0.6));
    }
    // LEFT mask, mirrored problem, opposite remedy: the hidden partial column
    // under the left mask is the NEXT page's first line, and its furigana
    // pokes RIGHT of the mask's edge (rt sits to the right of its base
    // column) — the stray "leading-edge furigana from the next page" sliver.
    // EXTEND the painted strip to cover the deepest such rt. Safe to widen:
    // the region just right of the boundary is the inter-column gap where
    // that same rt lives — the last visible line's own base glyphs start
    // beyond it. Like the right side, only the PAINTED width grows; the
    // logical _maskLW stays on the column boundary for the page-step math.
    let _maskLPaint = _maskLW;
    if (leftEdgeChunks.length && _realChunks) {
      const needL = _rtOverhangPast(sr.left + _maskLW, leftEdgeChunks);
      // Cap at 0.35W: a genuine rt sliver is at most the annotation lane
      // (~0.33W at line-height 1.8); a bigger "need" is a mismeasure
      // (fragmented ruby etc.) and widening further would start covering the
      // newest visible line's glyphs.
      if (needL > 0) _maskLPaint = _maskLW + Math.min(needL + 2, W * 0.35);
    }
    const apply = (m, w, side) => {
      if (!(w > 0)) { m.style.width = '0'; return; }
      m.style.background = bg;
      m.style.top = sr.top + 'px';
      m.style.height = (sr.bottom - sr.top) + 'px';
      m.style.width = w + 'px';
      m.style.left = (side === 'right' ? (sr.right - w) : sr.left) + 'px';
    };
    apply(_edgeMaskL, _maskLPaint, 'left');
    apply(_edgeMaskR, _maskRPaint, 'right');
  }
  function _scheduleEdgeMask() {
    if (_edgeMaskRafPending) return;
    _edgeMaskRafPending = true;
    requestAnimationFrame(() => { _edgeMaskRafPending = false; try { _updateEdgeMask(); } catch (_) {} });
  }
  // Furigana settle-nudge (free-scroll rest positions): if a line that STARTS
  // inside the viewport has its <rt> extending past the scrollport's right
  // edge, scroll just enough to bring the furigana back in. Distinct from the
  // edge MASK fix: the mask can only un-cover pixels that exist — furigana
  // beyond the scrollport isn't rendered at all. Conservative: smallest
  // sufficient nudge (capped at one column), user scrolls only, never while
  // the physics drag/animation or a recent programmatic scroll owns motion.
  let _furiNudgeTimer = null;
  let _furiNudgeLastAt = 0;
  function _maybeFuriganaNudge() {
    try {
      if (!scrollEl || !innerEl || !_physEnabled()) return;
      if (physDragging || _physAnim) return;
      if (suppressScrollSave) return;   // a restore owns the position right now
      if (!document.body.classList.contains('mode-read') || _readerHidden()) return;
      // Never move the page while the dict popup is open: on iOS the word
      // highlight is overlay divs that clear on the first scroll, so a nudge
      // here would erase the highlight under the user's eyes mid-lookup.
      const _pp = document.getElementById('dictPopup');
      if (_pp && _pp.style.display !== 'none') return;
      // QUIET WINDOW: 900ms of programmatic silence before the backstop may
      // move anything — longer than every staged programmatic write
      // (scrollChunkNearRightWithContext's 600ms re-force verifier was the
      // killer: a 400ms window let the nudge animate absolute positions
      // INTERLEAVED with the verifier's write). When blocked, RE-ARM once —
      // the blocking write may not produce another scroll event (no-op
      // re-force), and the timer must not depend on one.
      if (Date.now() - lastProgrammaticScrollTime < 900) {
        if (_furiNudgeTimer) clearTimeout(_furiNudgeTimer);
        _furiNudgeTimer = setTimeout(_maybeFuriganaNudge, 700);
        return;
      }
      const sr = scrollEl.getBoundingClientRect();
      if (sr.width < 40) return;
      const W = _columnWidth();
      const near = [];
      for (const v of _chunkRectsNearX(sr, W).list) {
        const cb = v.r;
        if (cb.width < 1 || cb.right < sr.right - W * 1.6 || cb.left > sr.right + W) continue;
        near.push(v.ch);
      }
      const over = _rtOverhangPast(sr.right, near);
      let fs = 24;
      try { fs = parseFloat(getComputedStyle(innerEl).fontSize) || 24; } catch (_) {}
      // Guards against a backward RATCHET: each nudge shifts content left, so
      // from a badly misaligned rest the PREVIOUS line's base can slide into
      // the visibility predicate and re-trigger the nudge — repeating every
      // settle-debounce, a slow backward creep (place-keeping violation).
      //   • over ≤ 1em: a real edge-line overhang is at most the furigana
      //     lane (~0.55em) + inter-column gap; anything bigger means the PAGE
      //     is misaligned, which is the snap/mask's job, not the nudge's.
      //   • one nudge per rest position (1.5s latch): the correction either
      //     worked or it won't — never iterate.
      if (over > 1 && over <= fs && Date.now() - _furiNudgeLastAt > 1500) {
        // SMOOTH correction (not an instant scrollBy): this is the backstop
        // that fires at a settled rest position, so any motion here is in
        // the user's face — the instant jump was the "jerky movement after
        // the swipe" complaint. The physics easing makes it a short glide;
        // the primary path (the page-turn pre-computing this overhang into
        // its landing target) means it should rarely fire at all.
        _furiNudgeLastAt = Date.now();
        lastProgrammaticScrollTime = Date.now();
        _physAnimateTo(scrollEl.scrollLeft + Math.min(over + 2, W), 180);
        log('[furi-nudge] +' + Math.round(over + 2) + 'px to clear edge furigana');
      }
    } catch (_) {}
  }
  // True when a top-2/3 horizontal swipe should navigate SUBTITLES instead of
  // turning the page: an audiobook+SRT title (cues exist) with a known current
  // cue. Pure EPUB-only books (no cues) keep the whole-page page-turn unchanged.
  function _readerCueSwipeAvailable() {
    const cues = (pagedCues?.length ? pagedCues : (window.__abCues || []));
    if (!cues.length) return false;
    const cur = (Number.isFinite(window._lastAudioCueIdx) && window._lastAudioCueIdx >= 0)
      ? window._lastAudioCueIdx
      : (Number.isFinite(lastReadCueIdx) ? lastReadCueIdx : -1);
    return cur >= 0;
  }

  // Read-mode "transport" swipe: a horizontal swipe in the TOP 2/3 of the reader
  // navigates by ONE SUBTITLE (like card / audio mode) instead of turning the
  // page. Seeks the audiobook to the prev/next cue with the same brief audio
  // fade, and moves the reader (paint + smooth scroll) to follow — so it works
  // whether audio is playing or paused. Base = the active (highlighted) cue =
  // the audio playhead, like the other modes' transport; falls back to the read
  // cursor if the playhead is unknown. dir: +1 next subtitle, -1 previous.
  function readerCueSwipe(dir, seekImpl) {
    try {
      // "Reverse horizontal swipe direction" pref: flip here (single entry) so
      // every call site gets the flipped mapping. Page-turn physics untouched.
      if (window._hSwipeReversed && window._hSwipeReversed()) dir = -dir;
      const cues = (pagedCues?.length ? pagedCues : (window.__abCues || []));
      if (!cues.length) return;
      let cur = window._lastAudioCueIdx;
      if (!Number.isFinite(cur) || cur < 0) cur = Number.isFinite(lastReadCueIdx) ? lastReadCueIdx : -1;
      if (!Number.isFinite(cur) || cur < 0) return;
      const target = Math.max(0, Math.min(cues.length - 1, cur + dir));
      if (target === cur) return;   // already at the first / last cue
      try { window.abMarkUserNav?.(); } catch (_) {}   // deliberate cue choice — disables the first-touch audio floor
      const cue = cues[target];
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      if (bg && cue && Number.isFinite(cue.startMs)) {
        window._audioStatsSeekTs = Date.now();   // swiped-over span wasn't heard — stats anchor, don't credit
        const ms = Math.max(0, Math.round(cue.startMs) - (window.AUDIO_START_OFFSET_MS || 0));
        if (typeof seekImpl === 'function') { try { seekImpl(ms, dir); } catch (_) {} }
        else { try { bg.seek({ ms, fadeMs: 40, rampFrom: dir < 0 ? 1 : 0 }); } catch (_) {} }   // brief fade; back = re-listen at 1× then ramp up
      }
      window._lastAudioCueIdx = target; window._lastAudioCueTitleId = window._activeTitleId;
      // Advance the module read cursor too: the programmatic follow-scroll
      // below schedules the 400ms debounced save, which persists
      // lastReadCueIdx — leaving it at the pre-swipe value silently REVERTED
      // the persistReadCue(target) on the next line.
      lastReadCueIdx = target;
      if (typeof window.persistReadCue === 'function') { try { window.persistReadCue(target); } catch (_) {} }
      // The seek lands at (target.start − AUDIO_START_OFFSET_MS), i.e. a beat
      // BEFORE the target cue, so the first position event would make the live
      // audio-follow briefly paint the PREVIOUS cue green before playback crosses
      // in. Arm a guard so the live-follow holds the swiped-to highlight until the
      // playhead actually reaches the target (mirrors the card-mode post-swipe
      // guard). ensureGreenOnEnter below paints the target by INDEX (not guarded).
      window._readerCueHlGuardTarget = target;
      window._readerCueHlGuardUntil  = Date.now() + 1500;
      try { ensureGreenOnEnter(target); } catch (_) {}       // move the reader to follow (paint + scroll)
    } catch (e) { log('readerCueSwipe err: ' + (e?.message || e)); }
  }

  // True while a read-mode subtitle swipe is holding the highlight: the playhead
  // hasn't yet reached the swiped-to cue, so a position-derived paint of an
  // ===================== DRAG SCRUB (read mode) ==============================
  // A horizontal DRAG in the subtitle zone (top 2/3) scrubs the audiobook:
  // the finger drives the playhead (screen width = SPAN_MS of audio), the
  // karaoke indicator follows the finger with no audio round trip (the
  // finger IS the clock — wordHighlight.scrubTo), cue paints + page turns go
  // through the normal follow path (__onPagedCueUpdate), and the native
  // TURNTABLE engine (BackgroundAudioPlugin.swift KadokiScrubEngine) voices
  // the finger: it chases the target position with platter inertia and
  // resamples continuously, so speed/direction are smooth, reverse works and
  // a resting finger is silent. A quick FLICK (< FLICK_MS) is still the one-subtitle
  // step. Release seeks the real playhead there and resumes only if audio
  // was playing before the drag. Nothing is persisted until release.
  // Pref: Appearance → Read → Scrub gesture: audio (default) / visual / off.
  // SPAN_MS: audio covered by ONE SCREEN WIDTH of drag — SMALLER = less
  // sensitive (20 s was "a little too fast", 30/60 s were mistakes in the
  // wrong direction). AUDIO_MIN_GAP_MS: max rate of target updates to native
  // (touch events arrive at 60-120 Hz; the engine chases the latest target).
  // CURVE: gentle acceleration — the rate per point grows linearly with the
  // distance already travelled, so a short rub is fine-grained and a long
  // drag reaches (1 + CURVE)× the base rate at a full screen width.
  const SCRUB = { START_PX: 14, SPAN_MS: 4500, CURVE: 1.5, FLICK_MS: 220, AUDIO_MIN_GAP_MS: 8, AUDIO_MIN_DELTA_MS: 4 };   // 4500: doubled 2026-09-10 (user); the scrub audio is pitched down 2 octaves natively so the faster travel doesn't squeal
  let _scrubS = null;
  let _scrubPainting = false;   // true only while the scrub itself calls __onPagedCueUpdate
  function _scrubMode() {
    try {
      const v = window.appearance?.get?.('read')?.scrubGesture;
      return (v === 'off' || v === 'visual') ? v : 'audio';
    } catch (_) { return 'audio'; }
  }
  function _scrubCues() {
    // The reader's cue list only if it belongs to the ACTIVE title (audio-mode
    // scrubs can run before the reader has loaded this title).
    const own = pagedCues?.length && window._pagedCuesTitleId === window._activeTitleId;
    return own ? pagedCues : (window.__abCues || []);
  }
  function _nearestCueBefore(cues, t) {
    let lo = 0, hi = cues.length - 1, k = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if ((cues[mid]?.startMs ?? Infinity) <= t) { k = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return k;
  }
  function _cueAtScrubTime(cues, t) {
    let idx = -1;
    try { if (window.srtParser?.findCueAtTime) idx = window.srtParser.findCueAtTime(cues, t); } catch (_) {}
    if (!(idx >= 0)) idx = _nearestCueBefore(cues, t);
    return idx;
  }
  // Anchor = the live playhead at the moment the drag commits. Native truth
  // fetched at touchstart (touchState) wins; the karaoke clock is the
  // fallback while playing; then the position mirror; then the cue start.
  // PLACE-LOSS guard (2026-11-07): every source must belong to the ACTIVE
  // title. Right after a title switch native isn't ready yet and the mirrors
  // still hold the previous title's playhead — anchoring there and landing the
  // scrub parked the new title hours off. No trustworthy anchor → no scrub.
  const _base = (p) => { try { return decodeURIComponent(String(p || '').split('/').pop()); } catch (_) { return String(p || '').split('/').pop(); } };
  function _activeAudioBase() {
    let p = window._pagedAudioPath || window._audiobookSrcPath || '';
    if (!p) { try { const v = window.__abAudioPath; p = (typeof v === 'function' ? v() : v) || ''; } catch (_) {} }
    return _base(p);
  }
  function _scrubAnchorMs(touchState) {
    let ms = -1;
    if (Date.now() < (window._kFoldGuardUntil || 0)) return -1;   // Duo mid-fold: fingers on glass, not a scrub
    if (touchState && touchState.ready && touchState.url) {
      const want = _activeAudioBase();
      if (want && _base(touchState.url) !== want) return -1;      // native holds another title's file
    }
    if (touchState && touchState.ready && Number.isFinite(touchState.positionMs) && touchState.positionMs >= 0) ms = touchState.positionMs;
    const mirrorOurs = window._lastBgPosTitle && window._lastBgPosTitle === window._activeTitleId;
    if (ms < 0 && !mirrorOurs) return -1;                         // only stale mirrors left
    if (ms < 0) { try { const n = window.wordHighlight?.nowMs?.(); if (Number.isFinite(n) && n >= 0) ms = n; } catch (_) {} }
    if (ms < 0 && Number.isFinite(window._lastBgPosMs) && window._lastBgPosMs >= 0) ms = window._lastBgPosMs;
    if (ms < 0) {
      const cues = _scrubCues();
      let ci = window._lastAudioCueIdx;
      if (!(Number.isFinite(ci) && ci >= 0)) ci = lastReadCueIdx;
      if (ci >= 0 && cues[ci] && Number.isFinite(cues[ci].startMs)) ms = cues[ci].startMs;
    }
    return ms;
  }
  // hooks (optional): a non-reader surface (audio/video mode) supplies its
  // own cue painter + landing handler; the reader defaults stay otherwise.
  //   hooks.paint(idx, cue, t)  — show cue idx for scrub time t
  //   hooks.land(idx, t)        — finger released at t (cue idx)
  //   hooks.cancel()            — flick turned into a one-cue step
  function scrubBegin(touchState, dim, commitT, hooks) {
    try { window.speedDrift?.reset('scrub'); } catch (_) {}
    const cues = _scrubCues();
    if (!cues.length) return null;
    const anchor = _scrubAnchorMs(touchState);
    if (!(anchor >= 0)) return null;
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    let dur = (touchState && touchState.durationMs > 0) ? touchState.durationMs : 0;
    if (!(dur > 0)) {
      const kd = window._abKnownDur;
      if (kd && kd.tid === window._activeTitleId && kd.ms > 0) dur = kd.ms;
    }
    if (!(dur > 0)) { const l = cues[cues.length - 1]; dur = (l.endMs || l.startMs || 0) + 5000; }
    const mode = _scrubMode();
    const s = {
      anchor, ms: anchor, dur, dim: dim || 360, t0: commitT || Date.now(),
      wasPlaying: !!(touchState && typeof touchState.playing === 'boolean' ? touchState.playing : window._bgPlaying),
      mode, native: !!(bg && typeof bg.scrub === 'function' && typeof bg.scrubEnd === 'function'),
      // Android has no turntable engine yet — its scrub() plays a short
      // grain per call, so targets go out on the old grain cadence there.
      grains: (window.Capacitor?.getPlatform?.() === 'android'),
      bg, lastIdx: -1, grainAt: 0, grainMs: -1, hooks: hooks || null,
      spanMs: (hooks && hooks.spanMs > 0) ? hooks.spanMs : SCRUB.SPAN_MS,
      prevAudioIdx: window._lastAudioCueIdx, prevReadIdx: lastReadCueIdx, prevHl: lastHighlightedCue,
    };
    window._readerScrubbing = true;
    window._audioStatsSeekTs = Date.now();    // scrubbed-over spans are not "heard"
    try { window.abMarkUserNav?.(); } catch (_) {}
    window._readerCueHlGuardUntil = 0;         // no post-swipe hold: the finger decides
    if (!hooks) lastUserScrollTime = 0;        // the scrub owns the page; let the follow-scroll move it
    if (mode === 'audio' && s.native) {
      try {
        bg.scrubBegin({ ms: Math.round(anchor) }).then((r) => {
          if (r && typeof r.wasPlaying === 'boolean') s.wasPlaying = r.wasPlaying;
          if (r && r.engine === false) log('scrub: native engine unavailable (visual only)');
          if (r && r.engine === true) s.grains = false;   // Android: turntable engine present → touch-rate targets
        }).catch(() => {});
      } catch (_) {}
    }
    _scrubS = s;
    log('scrub: begin anchor=' + Math.round(anchor) + 'ms mode=' + mode + ' native=' + s.native + ' playing=' + s.wasPlaying);
    scrubMove(0);
    return s;
  }
  function scrubMove(dx) {
    const s = _scrubS; if (!s) return;
    let dir = -1;                               // swipe LEFT = forward (page-turn / cue-swipe convention)
    try { if (window._hSwipeReversed && window._hSwipeReversed()) dir = 1; } catch (_) {}
    const dim = Math.max(120, s.dim);
    const gain = (s.spanMs || SCRUB.SPAN_MS) / dim;
    const curve = 1 + SCRUB.CURVE * Math.min(2, Math.abs(dx) / dim);   // capped 2 screens out
    let t = s.anchor + dir * dx * gain * curve;
    t = Math.max(0, Math.min(s.dur, t));
    s.ms = t; s.lastDx = dx;
    const cues = _scrubCues();
    const idx = _cueAtScrubTime(cues, t);
    const now0 = Date.now();
    // Repaint on a cue change, and RETRY (≤ every 150 ms) while a word-timed
    // cue has no bound indicator — a failed/late paint used to leave the
    // pointer frozen for the rest of that cue while the audio kept moving.
    const cueHasW = !!(idx >= 0 && Array.isArray(cues[idx]?.w) && cues[idx].w.length);
    const unbound = cueHasW && window.wordHighlight?.hasReader && !window.wordHighlight.hasReader();
    if (idx >= 0 && (idx !== s.lastIdx || (unbound && now0 - (s.paintAt || 0) > 150))) {
      s.lastIdx = idx; s.paintAt = now0;
      if (s.hooks && typeof s.hooks.paint === 'function') {
        window._abScrubPainting = true;
        try { s.hooks.paint(idx, cues[idx], t); } catch (_) {}
        window._abScrubPainting = false;
      } else {
        lastHighlightedCue = -1;
        _scrubPainting = true;
        try { window.__onPagedCueUpdate?.(idx, cues[idx], t); } catch (_) {}
        _scrubPainting = false;
      }
    }
    try { window.wordHighlight?.scrubTo?.(t); } catch (_) {}
    if (s.mode === 'audio' && s.native) {
      const now = Date.now();
      {
        if (!s.audioOn) {
          // First audible update: land the read head ON the finger (no chase
          // from the anchor), then chase from there.
          s.audioOn = true; s.grainAt = now; s.grainMs = t;
          try { s.bg.scrub({ ms: Math.round(t), snap: true }); } catch (_) {}
        } else if (s.grains) {
          if (now - s.grainAt >= 90 && Math.abs(t - s.grainMs) >= 30) {
            s.grainAt = now; s.grainMs = t;
            try { s.bg.scrub({ ms: Math.round(t), grainMs: 120 }); } catch (_) {}
          }
        } else if (now - s.grainAt >= SCRUB.AUDIO_MIN_GAP_MS && Math.abs(t - s.grainMs) >= SCRUB.AUDIO_MIN_DELTA_MS) {
          s.grainAt = now; s.grainMs = t;
          try { s.bg.scrub({ ms: Math.round(t) }); } catch (_) {}
        }
      }
    }
  }
  // Land the playhead at `ms` (default: where the finger left it) and resume
  // iff audio was playing before the drag. `cancel` = a flick that turned
  // out to be a one-subtitle step: land back on the anchor, no cursor writes.
  // Returns a one-shot "land here" function for a flick: the caller
  // (readerCueSwipe) seeks with it so the neighbouring cue is reached in ONE
  // native transition instead of scrub-end-at-anchor THEN seek.
  function scrubEnd(cancel) {
    const s = _scrubS; if (!s) return null;
    _scrubS = null;
    window._readerScrubbing = false;
    const t = Math.round(cancel ? s.anchor : s.ms);
    const bg = s.bg;
    // dir: +1 = a forward flick (no ramp — skipping ahead should not slow
    // down); anything else = re-hearing → resume at 1× and ease back up.
    const landVia = (ms, dir) => {
      const rampFrom = (dir > 0) ? 0 : 1;
      if (s.mode === 'audio' && s.native) {
        try { bg.scrubEnd({ ms, resume: s.wasPlaying, rampFrom }).catch(() => {}); } catch (_) {}
      } else if (bg) {
        try { bg.seek({ ms, fadeMs: s.wasPlaying ? 40 : 0, rampFrom }); } catch (_) {}
      }
      try { window.wordHighlight?.scrubEnd?.(ms, s.wasPlaying); } catch (_) {}
      // Safety net (Android grain path reported "playback stops" after a
      // scrub): if audio should be running but native says it isn't half a
      // second later, resume it. Harmless on iOS (state is already playing).
      if (s.wasPlaying && bg && typeof bg.getState === 'function') {
        setTimeout(async () => {
          try {
            if (_scrubS) return;   // a new scrub began — it owns the transport
            const st = await bg.getState();
            if (st && st.ready && !st.playing) {
              try { window.debugLog?.('[scrub] resume safety net fired'); } catch (_) {}
              try { window._diag?.('[paged-diag] scrub resume safety net fired'); } catch (_) {}
              await bg.resume({ fadeMs: 60 });
            }
          } catch (_) {}
        }, 500);
      }
    };
    window._audioStatsSeekTs = Date.now();
    log('scrub: end at ' + t + 'ms (' + (cancel ? 'cancel' : 'land') + ') resume=' + s.wasPlaying);
    if (cancel) {
      // The visual scrub's paints moved the shared cursors with the finger;
      // put them back so the follow-up one-cue step starts from the anchor.
      window._lastAudioCueIdx = s.prevAudioIdx;
      if (s.hooks) { try { s.hooks.cancel?.(); } catch (_) {} }
      else { lastReadCueIdx = s.prevReadIdx; lastHighlightedCue = -1; }
      return landVia;
    }
    landVia(t);
    const cues = _scrubCues();
    const idx = _cueAtScrubTime(cues, t);
    if (s.hooks) {
      window._lastAudioCueIdx = idx; window._lastAudioCueTitleId = window._activeTitleId;
      try { s.hooks.land?.(idx, t); } catch (_) {}
      return;
    }
    if (idx >= 0) {
      window._lastAudioCueIdx = idx; window._lastAudioCueTitleId = window._activeTitleId;
      lastReadCueIdx = idx;
      if (typeof window.persistReadCue === 'function') { try { window.persistReadCue(idx); } catch (_) {} }
      lastHighlightedCue = -1;
      try { window._resetAbCueGate?.(); } catch (_) {}
    }
  }
  window._pagedScrubActive = () => !!_scrubS;
  // Generic drag-scrub for other surfaces (audio / video mode): same engine,
  // same gain curve, same landing + ramp — the surface supplies the painter.
  window.kadokiScrub = {
    begin: (o) => scrubBegin(o && o.touchState, o && o.dim, o && o.commitT, o && o.hooks),
    move: (dx) => scrubMove(dx),
    end: (cancel) => scrubEnd(!!cancel),
    active: () => !!_scrubS,
    mode: () => _scrubMode(),
  };

  // EARLIER cue should be suppressed (else the previous cue flashes green).
  // Releases as soon as the playhead reaches the target, or after a failsafe.
  function _readerCueHlGuarded(idx) {
    const until = window._readerCueHlGuardUntil || 0;
    if (!until || Date.now() > until) { window._readerCueHlGuardUntil = 0; return false; }
    const target = window._readerCueHlGuardTarget;
    if (!Number.isFinite(target)) return false;
    if (idx >= target) { window._readerCueHlGuardUntil = 0; return false; }  // playhead arrived → release
    return true;                                                            // still in the lead-in → hold
  }

  function installPagedPhysics() {
    if (!scrollEl || scrollEl._physWired || !_physEnabled()) return;
    scrollEl._physWired = true;
    scrollEl.style.touchAction = 'none'; // take touch off the native scroller
    let sx = 0, sy = 0, anchor = 0;
    let committed = false;
    let cueMode = false, cueDx = 0;   // top-2/3 horizontal swipe = subtitle nav (enriched titles)
    let touchState = null, scrubTried = false, commitT = 0;   // drag-scrub: native playhead snapshot + gate
    let lastX = 0, lastT = 0, vel = 0, peakVel = 0;
    let samples = [];        // recent {x,t} for a windowed release-velocity estimate
    let commitYFrac = -1;    // fractional Y of the gesture in the reader (diagnostic: <0.67 = cueMode zone)
    let anchorMaskTotal = 0; // mask widths at the page we're turning FROM (for the page step)
    scrollEl.addEventListener('touchstart', (e) => {
      const t = e.touches?.[0]; if (!t) return;
      _cancelPhysAnim();
      sx = t.clientX; sy = t.clientY; anchor = scrollEl.scrollLeft;
      committed = false; physDragging = false; cueMode = false; cueDx = 0;
      touchState = null; scrubTried = false; commitT = 0;
      // Drag-scrub anchor: snapshot native truth at finger-down so a scrub
      // that commits ~50-100 ms later already knows the exact playhead.
      if (_scrubMode() !== 'off') {
        try {
          const bgp = window.Capacitor?.Plugins?.BackgroundAudio;
          if (bgp?.getState && _readerCueSwipeAvailable()) {
            bgp.getState().then((st) => { touchState = st; }).catch(() => {});
            // Warm the turntable engine now (decode + start, silent) so a drag
            // that commits ~50-100 ms later is audible on its first pixel.
            if (_scrubMode() === 'audio' && window._bgPlaying && typeof bgp.scrubPrime === 'function') {
              let guess = -1;
              try { const n = window.wordHighlight?.nowMs?.(); if (Number.isFinite(n) && n >= 0) guess = n; } catch (_) {}
              if (guess < 0 && Number.isFinite(window._lastBgPosMs) && window._lastBgPosTitle === window._activeTitleId) guess = window._lastBgPosMs;
              const args = guess >= 0 ? { ms: Math.round(guess) } : {};
              bgp.scrubPrime(args).catch(() => {});
            }
          }
        } catch (_) {}
      }
      // Captured NOW (page settled at the anchor) — during the drag the masks
      // update to the peeked position, which would skew the page step.
      anchorMaskTotal = (_maskLW || 0) + (_maskRW || 0);
      lastX = t.clientX; lastT = Date.now(); vel = 0; peakVel = 0;
      samples = [{ x: t.clientX, t: lastT }];
    }, { passive: true });
    scrollEl.addEventListener('touchmove', (e) => {
      const t = e.touches?.[0]; if (!t) return;
      const dx = t.clientX - sx, dy = t.clientY - sy;
      const adx = Math.abs(dx), ady = Math.abs(dy);
      if (window._kSpeedDragActive && !committed) return;   // a speed drag owns this gesture
      if (!committed) {
        if (adx > PHYS.COMMIT_PX && adx > ady) {
          committed = true; physDragging = true;
          // ZONE SPLIT: a horizontal swipe that STARTS in the top 2/3 of the
          // reader navigates SUBTITLES (one cue, like card/audio mode) instead of
          // turning the page — but ONLY for enriched (audiobook+SRT) titles that
          // have cues. EPUB-only books (no cues) keep the whole-page page-turn.
          // The bottom 1/3 always turns the page.
          const _rect = scrollEl.getBoundingClientRect();
          const _localY = sy - _rect.top;
          commitYFrac = _rect.height > 0 ? (_localY / _rect.height) : -1;
          commitT = Date.now();
          // ZONE (2026-09-08): while the PLAYHEAD IS RUNNING the WHOLE screen is
          // the subtitle swipe / scrub zone; paused → the whole screen turns
          // pages as normal. (Was: top 2/3 = cues, bottom 1/3 = page.)
          cueMode = !!window._bgPlaying && _readerCueSwipeAvailable();
          void _localY;
          // A committed horizontal PAGE drag is the user actively reading — start
          // (or keep alive) the read timer even for a slight jiggle that springs
          // back (NOT for a cue-nav swipe, which isn't a page move). The native
          // 'scroll' listener can't catch this: the physics drag tags its own
          // scrollLeft writes as programmatic (lastProgrammaticScrollTime), which
          // suppresses its bumpRead.
          if (!cueMode) { try { if (document.body.classList.contains('mode-read')) window.stats?.bumpRead?.(); } catch (_) {} }
        }
        else return; // vertical-first or still a tap → leave it to the other handlers
      }
      if (cueMode) {
        // Don't rubber-band/peek the page; block native scroll and remember the
        // direction. Past START_PX the drag becomes a SCRUB (finger = playhead);
        // a quick flick still resolves as the discrete one-cue step on release.
        if (e.cancelable) e.preventDefault();
        cueDx = dx;
        if (!_scrubS && !scrubTried && Math.abs(dx) >= SCRUB.START_PX && _scrubMode() !== 'off') {
          scrubTried = true;
          try { scrubBegin(touchState, scrollEl.clientWidth || cw || 360, commitT); } catch (err) { log('scrub begin err: ' + (err?.message || err)); }
        }
        if (_scrubS) { try { scrubMove(dx); } catch (_) {} }
        return;
      }
      if (e.cancelable) e.preventDefault();
      const now = Date.now();
      vel = (t.clientX - lastX) / Math.max(1, now - lastT);
      if (Math.abs(vel) > Math.abs(peakVel)) peakVel = vel;   // diagnostic only — NOT the fling gate
      lastX = t.clientX; lastT = now;
      // Sample history for a WINDOWED release-velocity estimate at lift-off (see
      // onEnd). Per-sample PEAK velocity is too noisy to gate the fling: when
      // two touch events land <1ms apart the dt clamp manufactures a huge spike
      // (logs showed pv=26+), so even a slow drag tripped it and turned a page.
      // Averaging displacement over the last ~70ms cancels that noise and still
      // reads a decelerating flick as fast.
      samples.push({ x: t.clientX, t: now });
      if (samples.length > 24) samples.shift();
      const dim = scrollEl.clientWidth || cw || 360;
      // Rubber-band the drag (resistance grows with distance); a slow drag is
      // always a "peek" — release snaps back to the column-aligned page.
      const disp = _rubber(dx, dim);
      lastUserScrollTime = Date.now();
      lastProgrammaticScrollTime = Date.now();
      scrollEl.scrollLeft = anchor - PHYS.DIR * disp;
    }, { passive: false });
    const onEnd = () => {
      if (!committed) { physDragging = false; return; }
      if (cueMode) {
        // Discrete subtitle swipe: navigate one cue by direction (swipe-left =
        // forward = next subtitle, matching the page-turn + card mode). A small
        // committed jiggle below the gesture threshold is a no-op.
        let _cueFired = Math.abs(cueDx) > 30;
        if (_scrubS) {
          // A drag that stayed under FLICK_MS is a flick → one-cue step (cancel
          // the scrub back to its anchor first); anything longer lands where the
          // finger let go.
          const quick = (Date.now() - (_scrubS.t0 || 0)) < SCRUB.FLICK_MS && _cueFired;
          if (quick) {
            const land = scrubEnd(true);                 // one transition: straight to the neighbour cue
            readerCueSwipe(cueDx < 0 ? 1 : -1, land || undefined);
            _cueFired = false;
          } else { scrubEnd(false); _cueFired = false; }
        }
        if (_cueFired) readerCueSwipe(cueDx < 0 ? 1 : -1);
        // Diagnostic (Perf log): a swipe that the user expected to turn a page but
        // landed in the top-2/3 subtitle zone shows up here (yf < 0.67) instead of
        // as a 'pageturn' — pinpoints the "1-2 line" cases without guessing.
        try { if (window.kperf) window.kperf.mark('cueSwipe ' + (_cueFired ? 'NAV' : 'noop') + ' yf=' + commitYFrac.toFixed(2) + ' dx=' + Math.round(cueDx), 1); } catch (_) {}
        cueMode = false; cueDx = 0;
        setTimeout(() => { physDragging = false; }, 60);
        return;
      }
      const W = _columnWidth();
      const dim = scrollEl.clientWidth || cw || 360;
      // Advance by the columns actually VISIBLE BETWEEN the edge masks. Plain
      // floor(dim/W) counts the masked partial columns too, so when the two
      // partials sum to ≥ one column the page-turn jumps a column too far and
      // EATS the blacked-out line (manual reading / EPUB-only, where there's no
      // autoscroll to re-justify it). dim − anchorMaskTotal == N_visible × W, so
      // round() recovers the exact visible-column count. Masks off → plain fit.
      const nominalCols = Math.max(1, Math.floor(dim / W));
      let cols = anchorMaskTotal > 0.5
        ? Math.max(1, Math.round((dim - anchorMaskTotal) / W))
        : nominalCols;
      // Safety: a stale/oversized edge-mask total (e.g. captured before a prior
      // rapid swipe settled) can collapse cols to ~1 → a "page turn" of one
      // line. A real page is never less than ~70% of the screen's columns.
      if (cols < nominalCols * 0.7) cols = nominalCols;
      // WINDOWED release velocity: displacement over the last ~70ms of the
      // gesture (noise-robust, unlike the per-sample peak). A genuine flick —
      // even one that decelerates before lift — stays fast over the window; a
      // slow drag, or a drag that pauses before lifting, reads slow → springs
      // back (the "slow drag scrolls then snaps back" behaviour).
      let releaseVel = 0;
      const _ns = samples.length;
      if (_ns >= 2) {
        const _new = samples[_ns - 1];
        let _old = samples[0];
        for (let i = _ns - 2; i >= 0; i--) {
          _old = samples[i];
          if (_new.t - samples[i].t >= 70) break;
        }
        const _dtw = _new.t - _old.t;
        if (_dtw > 0) releaseVel = (_new.x - _old.x) / _dtw;
      }
      // Diagnostic (Perf log): the page-step decision values, so a remaining
      // short-turn or mis-gated drag can be pinpointed without guessing.
      try {
        if (window.kperf) window.kperf.mark(
          'pageturn ' + (Math.abs(releaseVel) > PHYS.FLING_V ? 'TURN' : 'spring') +
          ' cols=' + cols + '/' + nominalCols + ' rv=' + releaseVel.toFixed(2) + ' pv=' + peakVel.toFixed(2) +
          ' yf=' + commitYFrac.toFixed(2) +
          ' mask=' + Math.round(anchorMaskTotal) + ' W=' + Math.round(W) + ' dim=' + Math.round(dim), 1);
      } catch (_) {}
      // Gate the page-turn on the windowed RELEASE velocity: a genuine swipe
      // turns the page, a slow drag (low release velocity) springs back. The
      // landing math below is unchanged (furigana guard intact).
      if (Math.abs(releaseVel) > PHYS.FLING_V) {
        // Quick swipe → advance one page of WHOLE columns. The landing spot
        // is PRE-COMPUTED: column-phase correction (inline images shift the
        // grid) and the landing line's furigana overhang are folded into the
        // animation target, so the page settles in ONE smooth motion. The
        // old shape — animate, then _snapToColumn's instant scrollBy, then
        // possibly the furigana nudge — was the "jerky movement after the
        // page swipe".
        const sign = releaseVel < 0 ? -1 : 1;
        const baseTarget = anchor - PHYS.DIR * sign * cols * W;
        let landing = baseTarget;
        try { landing = _predictLandingTarget(baseTarget); } catch (_) {}
        // Sanity clamps: the corrected landing must be a real number AND
        // still advance in the fling's direction by a meaningful fraction of
        // the page step — at cols==1 (huge font / narrow viewport) a phase +
        // overhang correction could otherwise eat most of the single-column
        // step. Falling back to the uncorrected target just means the masks
        // / backstop handle the edges like they did before prediction.
        const _step = baseTarget - anchor;
        if (!Number.isFinite(landing) ||
            (landing - anchor) * Math.sign(_step) < Math.abs(_step) * 0.4) {
          landing = baseTarget;
        }
        try { window.abMarkUserNav?.(); } catch (_) {}   // deliberate page turn (first-touch audio floor gate)
        _physAnimateTo(landing, PHYS.TURN_MS, () => { _scheduleEdgeMask(); _creditReadCharsFromVisible(); _creditReadFrontier(); _armBookmarkTimer(); });
      } else {
        // Slow drag → spring back to where you started.
        _physAnimateTo(anchor, PHYS.SNAP_MS, () => { _scheduleEdgeMask(); _creditReadCharsFromVisible(); _creditReadFrontier(); _armBookmarkTimer(); });
      }
      // Keep physDragging true through the settle so the tap handler doesn't
      // fire a dict lookup; clear shortly after.
      setTimeout(() => { physDragging = false; }, 60);
    };
    scrollEl.addEventListener('touchend', onEnd, { passive: true });
    scrollEl.addEventListener('touchcancel', onEnd, { passive: true });
  }

  // Credit read-mode char progress + advance the read cursor (lastReadCueIdx)
  // from the leftmost visible chunk. Safe to call repeatedly and from anywhere:
  // noteReadPosition is a monotonic max (backward scroll = no-op) and this does
  // NO scroll / seek / DOM move, so it can never relocate the user. The physics
  // page-turn settle calls this directly because, under the physics engine,
  // every scrollLeft write is tagged programmatic (lastProgrammaticScrollTime),
  // so the gated scroll-listener path below NEVER runs while paging — which is
  // why the read char counter sat at 0 and lastReadCueIdx never advanced.
  // ---- visible-chunk geometry cache (heat fix, 2026-09-12) ----
  //
  // Every "which chunks are on screen" scan used to call
  // getBoundingClientRect() on EVERY chunk: 4,625 layout probes per scan on a
  // full novel, and the scans run on each scroll frame (progress strip, read
  // cursor, frontier, PLAY resolver). Measured on device at 1,400-1,700
  // layout calls/second with JS itself under 1% CPU — the cost was all inside
  // WebKit's layout engine, which is exactly the kind of work that heats a
  // phone without showing up as script time.
  //
  // offsetLeft/Top/Width/Height are layout-relative and constant until the
  // next re-layout, so they're read ONCE per layout generation into plain
  // arrays. A single anchor measurement then maps them into viewport space
  // (the page-turn transform is a pure translate — the scale check below
  // falls back to real measurement if that ever stops being true).
  let _geoL = null, _geoT = null, _geoW = null, _geoH = null;
  let _geoGen = -1, _geoN = 0, _layoutGen = 0, _geoVerifyAt = 0;
  function _invalidateChunkGeo() { _layoutGen++; }
  window._pagedInvalidateGeo = _invalidateChunkGeo;
  function _buildChunkGeo() {
    const n = chunks ? chunks.length : 0;
    if (!n) { _geoL = null; _geoN = 0; return false; }
    const L = new Float64Array(n), T = new Float64Array(n), W = new Float64Array(n), H = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const c = chunks[i];
      L[i] = c.offsetLeft; T[i] = c.offsetTop; W[i] = c.offsetWidth; H[i] = c.offsetHeight;
    }
    _geoL = L; _geoT = T; _geoW = W; _geoH = H; _geoN = n; _geoGen = _layoutGen;
    return true;
  }
  // {dx, dy} mapping offset-space → viewport, or null when the cache can't be
  // trusted (nothing measurable, or a scaled transform in flight).
  function _geoMap(sr) {
    if (!chunks || !chunks.length) return null;
    if (_geoGen !== _layoutGen || _geoN !== chunks.length || !_geoL) { if (!_buildChunkGeo()) return null; }
    let anchor = -1;
    for (let i = 0; i < _geoN; i++) { if (_geoW[i] > 0 && _geoH[i] > 0) { anchor = i; break; } }
    if (anchor < 0) return null;
    const ar = chunks[anchor].getBoundingClientRect();
    if (!ar.width || !ar.height) return null;
    if (Math.abs(ar.width - _geoW[anchor]) > Math.max(1, _geoW[anchor] * 0.02)) return null;   // scaled → measure for real
    const dx = ar.left - _geoL[anchor], dy = ar.top - _geoT[anchor];
    // Self-heal a missed invalidation: once a second, check a FAR chunk's
    // predicted box against its real one and rebuild if the layout moved.
    const now = performance.now();
    if (now - _geoVerifyAt > 1000) {
      _geoVerifyAt = now;
      let far = -1;
      for (let i = _geoN - 1; i > anchor; i--) { if (_geoW[i] > 0 && _geoH[i] > 0) { far = i; break; } }
      if (far > 0) {
        const fr = chunks[far].getBoundingClientRect();
        if (Math.abs((_geoL[far] + dx) - fr.left) > 1.5 || Math.abs((_geoT[far] + dy) - fr.top) > 1.5) {
          _invalidateChunkGeo();
          if (!_buildChunkGeo()) return null;
          const ar2 = chunks[anchor].getBoundingClientRect();
          if (!ar2.width) return null;
          return { dx: ar2.left - _geoL[anchor], dy: ar2.top - _geoT[anchor] };
        }
      }
    }
    return { dx, dy };
  }
  // Chunks within `margin` px of the scrollport HORIZONTALLY (no vertical
  // test) — what the edge-mask grid needs. Same cached path, same fallback.
  function _chunkRectsNearX(srIn, margin) {
    const sr = srIn || (scrollEl ? scrollEl.getBoundingClientRect() : null);
    if (!sr || !chunks || !chunks.length) return { sr, list: [], cached: false };
    const list = [];
    const g = _geoMap(sr);
    if (g) {
      const dx = g.dx, dy = g.dy;
      for (let i = 0; i < _geoN; i++) {
        const w = _geoW[i], h = _geoH[i];
        if (!(w >= 1) || !(h >= 1)) continue;
        const left = _geoL[i] + dx, right = left + w;
        if (right < sr.left - margin || left > sr.right + margin) continue;
        const top = _geoT[i] + dy;
        list.push({ ch: chunks[i], i, r: { left, top, right, bottom: top + h, width: w, height: h } });
      }
      return { sr, list, cached: true };
    }
    for (let i = 0; i < chunks.length; i++) {
      const ch = chunks[i];
      let r; try { r = ch.getBoundingClientRect(); } catch (_) { continue; }
      if (r.width < 1 || r.height < 1) continue;
      if (r.right < sr.left - margin || r.left > sr.right + margin) continue;
      list.push({ ch, i, r });
    }
    return { sr, list, cached: false };
  }
  // The chunks intersecting the scrollport, with their viewport boxes.
  // Cached path does ZERO per-chunk layout work; falls back to measuring.
  function _visibleChunkRects(srIn) {
    const sr = srIn || (scrollEl ? scrollEl.getBoundingClientRect() : null);
    if (!sr || !chunks || !chunks.length) return { sr, list: [], cached: false };
    const list = [];
    const g = _geoMap(sr);
    if (g) {
      const dx = g.dx, dy = g.dy;
      for (let i = 0; i < _geoN; i++) {
        const w = _geoW[i], h = _geoH[i];
        if (!(w > 0) || !(h > 0)) continue;
        const left = _geoL[i] + dx, top = _geoT[i] + dy;
        const right = left + w, bottom = top + h;
        if (right < sr.left + 1 || left > sr.right - 1) continue;
        if (bottom < sr.top + 1 || top > sr.bottom - 1) continue;
        list.push({ ch: chunks[i], i, r: { left, top, right, bottom, width: w, height: h } });
      }
      return { sr, list, cached: true };
    }
    for (let i = 0; i < chunks.length; i++) {
      const ch = chunks[i], r = ch.getBoundingClientRect();
      if (r.right < sr.left + 1 || r.left > sr.right - 1) continue;
      if (r.bottom < sr.top + 1 || r.top > sr.bottom - 1) continue;
      list.push({ ch, i, r });
    }
    return { sr, list, cached: false };
  }

  function _creditReadCharsFromVisible() {
    try {
      if (!document.body.classList.contains('mode-read')) return;
      if (!window.stats?.noteReadPosition || !chunks?.length) return;
      const sr = scrollEl.getBoundingClientRect();
      // One scan, TWO different anchors — they are genuinely different things:
      //  • leftChunk (leftmost visible)   → CHAR PROGRESS ("how far have I read").
      //    In vertical-rl the leftmost on-screen column is the furthest-advanced
      //    text, and it stays ~stable across orientation changes (landscape fits
      //    many more columns), so the progress % doesn't jump on rotation.
      //  • edgeChunk (the RIGHT reading edge) → READ CURSOR ("where am I").
      //    Japanese vertical text reads RIGHT-to-left, so the line the user is
      //    actually on is the column at the right edge (the same place the reader
      //    parks the active/green line). Anchoring the cursor on the leftmost
      //    peek-ahead column was what reopened the book 1-2 subtitles AHEAD.
      let leftChunk = null, leftMin = Infinity;
      let edgeChunk = null, edgeDist = Infinity;
      for (const v of _visibleChunkRects(sr).list) {
        const r = v.r;
        if (r.left < leftMin) { leftChunk = v.ch; leftMin = r.left; }
        const d = Math.abs(r.right - sr.right); // closest to the right reading edge
        if (d < edgeDist) { edgeChunk = v.ch; edgeDist = d; }
      }
      // (Char crediting removed from this scroll path — it counted auto-scroll.
      // Chars are credited only at the 5 s bookmark; `leftChunk` is unused here
      // now but kept so the scan stays a single source for both anchors.)
      void leftChunk;
      if (edgeChunk) _placeAnchorChunk = edgeChunk;
      // Read cursor: the current reading line is the chunk at the RIGHT edge, so
      // "stay at read position" + restore-on-open land where the user actually is.
      if (edgeChunk && pagedChunkToCue) {
        const ci = chunks.indexOf(edgeChunk);
        if (ci >= 0 && ci < pagedChunkToCue.length && pagedChunkToCue[ci] >= 0) {
          lastReadCueIdx = pagedChunkToCue[ci];
          window._lastAudioCueIdx = lastReadCueIdx; window._lastAudioCueTitleId = window._activeTitleId;
        }
      }
      // NOTE: char crediting deliberately does NOT happen here anymore — it would
      // count auto-scroll / smooth programmatic scrolls. Chars are credited only
      // at the 5s bookmark (_settleBookmark). This call now only moves the cursor.
    } catch (_) {}
  }

  // ===================== READ BOOKMARK — single position anchor =============
  // ONE source of truth for the read/card place: the line you're on (a chunk
  // index). It is where the book reopens, the highlighted line, AND the char
  // baseline. Auto-set after 5 s of no page movement (with a toast) and silently
  // on close, so reopen is always exact. Char credit happens ONLY here, so
  // auto-scroll / jumps can never inflate the count. Hard guards: never bookmark
  // or restore unless read mode + laid out + a real line is on screen — so a
  // dump-to-0 / garbage save is structurally impossible.
  const KEY_BOOKMARK_PREFIX = 'PAGED_BOOKMARK_';
  // EXACT line: the cue (subtitle) index the reader was on, saved with the
  // bookmark. The bookmark alone is a CHUNK (paragraph) index, and reopening
  // took that paragraph's FIRST cue — a rewind of a line or two every time.
  const KEY_READ_CUE_PREFIX = 'PAGED_READ_CUE_';
  let _bookmarkCueIdx = -1;
  const BOOKMARK_SETTLE_MS = 5000;
  let _bookmarkChunkIdx = -1;
  let _bookmarkTimer = null;

  // The current reading line (right edge) + frontier char offset (leftmost
  // visible), read from the live viewport. Returns null if nothing valid is on
  // screen (view hidden / not laid out / no chunk intersects) — callers MUST
  // treat null as "do nothing", never as position 0.
  function _visibleReadAnchors() {
    if (!scrollEl || !chunks?.length) return null;
    const sr = scrollEl.getBoundingClientRect();
    if (!(sr.width > 1)) return null;
    // The line the user is actually reading sits where the RESTORE re-positions
    // the bookmark: "near the right edge with ~3 context lines", i.e. its right
    // edge at (viewport-right − pad − 3 lines). Saving THAT chunk (not the
    // right-edge / oldest-visible chunk, which is those ~3 already-read context
    // lines behind) is what makes a reopen land where the user left off instead
    // of ~3 lines back. Mirrors scrollChunkNearRightWithContext's geometry.
    let lineHeightPx = 40;
    try {
      const cs = getComputedStyle(innerEl);
      lineHeightPx = parseFloat(cs.lineHeight);
      if (!Number.isFinite(lineHeightPx) || lineHeightPx <= 0) lineHeightPx = (parseFloat(cs.fontSize) || 18) * 1.8;
    } catch (_) {}
    const pad = _furiGutter(sr.width);   // MUST mirror scrollChunkNearRightWithContext (save/restore symmetry)
    const targetRightX = sr.right - pad - lineHeightPx * 3;   // 3 = the restore's contextLines

    let edgeChunk = null, edgeDist = Infinity;
    let readingChunk = null, readingDist = Infinity;
    let maxFrontier = 0;   // deepest END char-offset among on-screen chunks
    for (const v of _visibleChunkRects(sr).list) {
      const ch = v.ch, r = v.r;
      // Frontier = the DEEPEST visible text, from char METADATA (engine-agnostic).
      // dataset.jpOff/jpLen are identical on both engines and the max END offset
      // on screen climbs monotonically as you read forward.
      const end = (parseInt(ch.dataset.jpOff) || 0) + (parseInt(ch.dataset.jpLen) || 0);
      if (end > maxFrontier) maxFrontier = end;
      const d = Math.abs(r.right - sr.right);
      if (d < edgeDist) { edgeChunk = ch; edgeDist = d; }
      const rd = Math.abs(r.right - targetRightX);
      if (rd < readingDist) { readingChunk = ch; readingDist = rd; }
    }
    if (!edgeChunk) return null;
    return {
      edgeIdx: chunks.indexOf(edgeChunk),
      readingIdx: chunks.indexOf(readingChunk || edgeChunk),
      frontierOff: maxFrontier
    };
  }

  // ---- Bookmarks (Workstream A): read-location capture + restore ----
  // First chunk whose END jp-offset passes `target` — used to re-resolve a
  // bookmark after a font-size re-pagination shifted chunk indices.
  function _findChunkForJpOff(target) {
    if (!chunks?.length || !Number.isFinite(target)) return -1;
    for (let i = 0; i < chunks.length; i++) {
      const off = parseInt(chunks[i].dataset.jpOff) || 0;
      const len = parseInt(chunks[i].dataset.jpLen) || 0;
      if (target < off + len) return i;
    }
    return chunks.length - 1;
  }
  // The bookmark anchor for an ENRICHED (audio/SRT/EPUB) title: the chunk the
  // audio cue was LAST playing (the green-highlighted chunk), NOT the EPUB
  // scroll position. Returns null when no cue has been painted — i.e. there's
  // no audio context, so the title isn't bookmark-worthy. Stored as chunkIdx
  // (fast same-layout restore) + jpOff (human-readable char-offset + cross-
  // layout fallback after a re-pagination).
  window.pagedGetReadLocation = function () {
    if (!(lastHighlightedChunkIdx >= 0 && lastHighlightedChunkIdx < (chunks?.length || 0))) return null;
    const ch = chunks[lastHighlightedChunkIdx];
    const jpOff = ch ? (parseInt(ch.dataset.jpOff) || 0) : 0;
    return { chunkIdx: lastHighlightedChunkIdx, jpOff, bookName: currentName };
  };
  // The deepest VISIBLE read frontier (jp char offset) — advances as the user
  // reads silently, unlike pagedGetReadLocation (which is the audio playhead).
  // Used by the AI chunk-completion poll + timeline marker so reading without
  // read-along audio still marks chapters read. Only trustworthy in read mode
  // (the reader stays display:flex when hidden, so gate on the active class).
  window.pagedGetReadFrontier = function () {
    try {
      if (!document.body.classList.contains('mode-read')) return null;
      const a = _visibleReadAnchors();
      return (a && Number.isFinite(a.frontierOff)) ? a.frontierOff : null;
    } catch (_) { return null; }
  };
  // The CURRENT silent-reading line (chunk index), read LIVE from the viewport.
  // Unlike pagedGetReadLocation (the audio-cue chunk, null without audio), this
  // works for a no-audio EPUB being read silently. Drive sync uses it to snapshot
  // the exact read position synchronously, avoiding the async PAGED_BOOKMARK
  // write race. Null unless read mode is the live, laid-out view.
  window.pagedGetReadChunkLive = function () {
    try {
      if (suppressScrollSave) return null;
      if (!document.body.classList.contains('mode-read')) return null;
      const a = _visibleReadAnchors();
      if (!a || a.edgeIdx < 0 || !Number.isFinite(a.readingIdx) || a.readingIdx < 0) return null;
      return { chunkIdx: a.readingIdx, jpOff: (Number.isFinite(a.frontierOff) ? a.frontierOff : 0), bookName: currentName };
    } catch (_) { return null; }
  };
  // Seed the per-book bookmark pref so a (re)open of that book lands here
  // (used before opening a DIFFERENT title from the Bookmarks list).
  window.pagedSeedBookmark = async function (loc) {
    if (!loc || !loc.bookName || !Number.isFinite(loc.chunkIdx)) return;
    try { await setPref(KEY_BOOKMARK_PREFIX + loc.bookName, String(loc.chunkIdx)); } catch (_) {}
  };
  // Jump the live reader to a bookmark — only if its book is the active one.
  window.pagedJumpToBookmark = async function (loc) {
    if (!loc) return;
    try {
      await window.pagedSeedBookmark(loc);
      // bookName omitted = jump within the CURRENT book (timeline chapter jump);
      // only reject when a DIFFERENT book is named.
      if ((loc.bookName && loc.bookName !== currentName) || !chunks?.length) return;
      let idx = loc.chunkIdx;
      // The char offset (jpOff) is the durable coordinate — a chunk INDEX is
      // only valid against the pagination it was captured on (font change,
      // synthetic-book growth, re-split). An in-range-but-stale index was the
      // "History said char 106,000, jumped to char 15,000" bug: resolve the
      // offset independently and trust IT whenever the two disagree.
      if (Number.isFinite(loc.jpOff) && loc.jpOff > 0) {
        const byOff = _findChunkForJpOff(loc.jpOff);
        if (byOff >= 0 && (!(idx >= 0 && idx < chunks.length) || Math.abs(byOff - idx) > 2)) idx = byOff;
      }
      if (!(idx >= 0 && idx < chunks.length)) idx = _findChunkForJpOff(loc.jpOff);
      if (!(idx >= 0 && idx < chunks.length)) return;
      _bookmarkChunkIdx = idx;
      try { await _waitForPagedLayout(1500); } catch (_) {}
      scrollChunkNearRightWithContext(chunks[idx], 3, { allowFarJump: true });
      _flashBookmarkChunk(chunks[idx]);
    } catch (e) {}
  };

  // Briefly tint the chunk a bookmark was made at, so jumping back shows the
  // user exactly which line they're returning to. Uses the read highlight
  // colour (.bm-flash → var(--accent-read)); the CSS animation fades it out.
  function _flashBookmarkChunk(ch) {
    if (!ch) return;
    try {
      ch.classList.remove('bm-flash');
      // reflow so re-adding the class restarts the animation on a repeat jump
      void ch.offsetWidth;
      ch.classList.add('bm-flash');
      setTimeout(() => { try { ch.classList.remove('bm-flash'); } catch (_) {} }, 3800);
    } catch (_) {}
  }

  // Restart the 5 s settle timer on every USER page movement (read mode only).
  // Capture the book name AT ARM TIME so a timer armed for book A can never fire
  // after a switch to book B and save B's not-yet-restored (0) viewport.
  let _bookmarkArmedForName = null;
  function _armBookmarkTimer() {
    if (!document.body.classList.contains('mode-read')) return;
    if (_bookmarkTimer) clearTimeout(_bookmarkTimer);
    _bookmarkArmedForName = currentName;
    _bookmarkTimer = setTimeout(_settleBookmark, BOOKMARK_SETTLE_MS);
  }

  // Cancel any pending settle (on book load / close / mode change) so it can't
  // fire against the wrong book.
  function _clearBookmarkTimer() {
    if (_bookmarkTimer) { clearTimeout(_bookmarkTimer); _bookmarkTimer = null; }
    _bookmarkArmedForName = null;
  }

  function _persistBookmark() {
    if (!currentName || _bookmarkChunkIdx < 0) return;       // never persist garbage
    try { setPref(KEY_BOOKMARK_PREFIX + currentName, String(_bookmarkChunkIdx)); } catch (_) {}
    // Exact cue, only when it belongs to (or sits right beside) the bookmarked
    // paragraph — a cursor left elsewhere by the audio follow must not win.
    try {
      let cue = -1;
      if (Number.isFinite(lastReadCueIdx) && lastReadCueIdx >= 0) {
        const c = (pagedCueToChunk && lastReadCueIdx < pagedCueToChunk.length) ? pagedCueToChunk[lastReadCueIdx] : -1;
        if (c < 0 || Math.abs(c - _bookmarkChunkIdx) <= 2) cue = lastReadCueIdx;
      }
      if (cue >= 0) {
        _bookmarkCueIdx = cue;
        setPref(KEY_READ_CUE_PREFIX + currentName, JSON.stringify({ cue, chunk: _bookmarkChunkIdx, ts: Date.now() }));
      }
    } catch (_) {}
  }

  // Guard for the RAW-scrollLeft save: refuse to write unless the view is live,
  // laid out, and the value is real — so a transient mid-flip 0 (book B has reset
  // scrollLeft to 0 but currentName is still book A) can NEVER overwrite book A's
  // good saved position — the title-alternation place-loss this guards against.
  // A real deep position, a card-bearing title, or a recent user scroll passes.
  function _canSaveReadScroll() {
    try {
      if (!currentName || !scrollEl || !viewEl) return false;
      // Restore in flight (the same signal the chunk-bookmark save trusts): the
      // offset is transient and would overwrite this book's raw fallback.
      if (suppressScrollSave) return false;
      if (_readerHidden()) return false;
      if (!(scrollEl.scrollWidth > scrollEl.clientWidth + 1)) return false;  // not laid out
      const hasCards = Array.isArray(window.allNotes) && window.allNotes.length > 0;
      return hasCards || Math.abs(scrollEl.scrollLeft) > 1 || (Date.now() - lastUserScrollTime < 4000);
    } catch (_) { return false; }
  }

  // Credit genuine reading via the frontier (leftmost-visible) char offset.
  // noteReadPosition is monotonic + page-capped, so calling this often (page
  // turns, settle, close) can never OVER-credit, and a jump's big delta is
  // dropped — yet it can't UNDER-count a steady read that ends in a close.
  function _creditReadFrontier() {
    try {
      if (!document.body.classList.contains('mode-read')) return;
      const a = _visibleReadAnchors();
      if (a) window.stats?.noteReadPosition?.(a.frontierOff);
    } catch (_) {}
  }

  // 5 s of stillness → bookmark the current line, credit reading. Silent:
  // the "Location bookmarked" toast was removed 2026-06-10 (bookmarking is
  // automatic background behavior now, the popup was just noise).
  function _settleBookmark() {
    try {
      _bookmarkTimer = null;
      if (_bookmarkArmedForName !== currentName) return;   // book changed since arm → bail
      if (!document.body.classList.contains('mode-read')) return;
      if (_readerHidden()) return;
      const a = _visibleReadAnchors();
      if (!a || a.edgeIdx < 0) return;               // nothing valid → never bookmark garbage
      _bookmarkChunkIdx = a.readingIdx;
      _persistBookmark();
      try { window.stats?.noteReadPosition?.(a.frontierOff); } catch (_) {}
    } catch (_) {}
  }

  // Audio follow turns pages without a user scroll, so the settle timer never
  // fires: a process kill (Android low-memory, reinstall) then reopened at the
  // last MANUAL page, tens of minutes behind. While playing, bookmark the line
  // being read, at most every 5 s.
  let _followBmTimer = null;
  function _noteFollowBookmark() {
    if (_followBmTimer || !window._bgPlaying) return;
    _followBmTimer = setTimeout(() => {
      _followBmTimer = null;
      try {
        if (suppressScrollSave || _scrubS || _readerHidden() || !window._bgPlaying) return;
        if (!document.body.classList.contains('mode-read')) return;
        if (!(lastHighlightedChunkIdx >= 0 && lastHighlightedChunkIdx < (chunks?.length || 0))) return;
        if (lastHighlightedChunkIdx === _bookmarkChunkIdx) return;
        _bookmarkChunkIdx = lastHighlightedChunkIdx;
        _persistBookmark();
      } catch (_) {}
    }, 5000);
  }

  // Capture the current line silently (on close / background) so reopen is exact
  // even if the user left before 5 s, and credit the final reading so a session
  // that ends in a close isn't lost. Never overwrites a good bookmark with junk.
  function _saveBookmarkNow(force) {
    try {
      // Restore in flight: currentName is already the NEW book and the view is
      // laid out + mode-read, but scrollLeft is still 0 because the bookmark
      // scroll hasn't been applied yet (across `await _waitForPagedLayout`). A
      // visibilitychange/hidden or a leave-read flush in that window would read
      // edgeIdx≈0 and persist 0 over the just-loaded deep bookmark → dump-to-0.
      // suppressScrollSave is true for the whole restore window (same signal the
      // raw-scroll save already trusts), so bail.
      if (suppressScrollSave) return;
      // `force` (from the leave-read flush) bypasses ONLY the mode-read class
      // gate: shell.js clears mode-read BEFORE firing shell:mode-change, so the
      // exit flush would otherwise skip freshening the line and reopen a few
      // lines behind. The view-visible guard + the _visibleReadAnchors null-check
      // below still block any write when the paged view isn't the live layout,
      // so a real card/audio mode (paged view hidden) is still correctly skipped.
      if (!force && !document.body.classList.contains('mode-read')) return;
      if (_readerHidden()) return;
      const a = _visibleReadAnchors();
      if (!a || a.edgeIdx < 0) return;
      _bookmarkChunkIdx = a.readingIdx;
      _persistBookmark();
      try { window.stats?.noteReadPosition?.(a.frontierOff); } catch (_) {}
    } catch (_) {}
  }

  let _progRafPending = false;
  function setupScrollTracking() {
    let pendingSave = null;
    scrollEl.addEventListener('scroll', () => {
      _scheduleEdgeMask(); // keep the far-edge partial-column mask in sync (rAF-throttled, never scrolls)
      _duoScheduleCapture();   // Duo only: re-take the fold anchor once the page rests
      // Distinguish user-initiated scroll from programmatic (audio-follow)
      // scroll. Anything not within 800ms of our last programmatic call
      // counts as the user actively reading.
      if (Date.now() - lastProgrammaticScrollTime > 800) {
        lastUserScrollTime = Date.now();
        // User-driven scroll IS reading activity — kick the read timer
        // alive. Cheap call; if the timer is already running it just
        // refreshes lastInteraction. If it had been stopped by the
        // inactivity timeout, a small jiggle is enough to restart it.
        try { window.stats?.bumpRead?.(); } catch (_) {}
        // Feed the read stats char tracker + advance the read cursor from the
        // leftmost visible chunk. (Extracted to _creditReadCharsFromVisible so
        // the physics page-turn settle can call it too — under that engine this
        // gated scroll path never fires.)
        _creditReadCharsFromVisible();
        _armBookmarkTimer();   // user moved → (re)start the 5 s bookmark countdown
      }
      // Furigana settle-nudge — armed on EVERY scroll (user, momentum,
      // programmatic settle alike) and debounced past the quiesce: ANY rest
      // position can leave the edge line's furigana beyond the scrollport,
      // where no edge-mask logic can reveal it. With the unified _furiGutter
      // the aligners shouldn't produce such positions, so this is the
      // backstop; it no-ops (over=0) whenever the gutter did its job.
      if (_furiNudgeTimer) clearTimeout(_furiNudgeTimer);
      _furiNudgeTimer = setTimeout(_maybeFuriganaNudge, 450);
      // rAF-throttled: updateProgress walks every chunk with
      // getBoundingClientRect; unthrottled it ran on each of the ~60 scroll
      // events of a smooth page turn and starved the karaoke glow's rAF.
      if (!_progRafPending) {
        _progRafPending = true;
        requestAnimationFrame(() => { _progRafPending = false; try { updateProgress(); } catch (_) {} });
      }
      if (suppressScrollSave) return;
      if (pendingSave) clearTimeout(pendingSave);
      const armedName = currentName;
      pendingSave = setTimeout(() => {
        pendingSave = null;
        // Armed for THIS book, outside a restore. A load that began since (another
        // book, or a restore of this one) owns the position — never write the
        // transient offset it is part-way through.
        if (suppressScrollSave || currentName !== armedName) return;
        if (_canSaveReadScroll()) {
          setPref(KEY_LAST_SCROLL_PREFIX + currentName, scrollEl.scrollLeft);
        }
        // Persist the read location as the title's card index for SRT-cards
        // titles (card index === cue index), so a restart restores the
        // last-read line instead of a stale card position.
        if (lastReadCueIdx >= 0 && typeof window.persistReadCue === 'function') {
          window.persistReadCue(lastReadCueIdx);
        }
      }, 400);
    }, { passive: true });

    // Flush the latest read position the instant the app is backgrounded /
    // closed. The 400ms debounce above can otherwise lose it if the user swipes
    // the app away right after scrolling — a real "position isn't saved" cause
    // (esp. for EPUB-only titles). Only while the reader is the active view.
    if (!window._pagedVisFlushWired) {
      window._pagedVisFlushWired = true;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'hidden') return;
        if (!currentName || !scrollEl || _readerHidden()) return;
        try { _saveBookmarkNow(); } catch (_) {}
        try { if (_canSaveReadScroll()) setPref(KEY_LAST_SCROLL_PREFIX + currentName, scrollEl.scrollLeft); } catch (_) {}
        if (lastReadCueIdx >= 0 && typeof window.persistReadCue === 'function') {
          try { window.persistReadCue(lastReadCueIdx); } catch (_) {}
        }
      });
    }

    // Paged scroll physics (rubber-band peek / snap-back / page-turn). Idempotent
    // (guarded by scrollEl._physWired); no-op when localStorage.PAGED_PHYSICS==='0'.
    try { installPagedPhysics(); } catch (e) { log('installPagedPhysics failed: ' + e.message); }

    // Refresh the edge masks on a font-size change. The reader font slider only
    // writes the --font-size-read CSS var on :root (re-flowing the vertical-rl
    // columns to a new pitch) and fires NO scroll/resize event, so the masks
    // would otherwise keep the old column width — the "1px of the previous line
    // after a font change" report. Observe :root's style attribute; the handler
    // is rAF-throttled, so the (rare) extra :root style mutations are cheap.
    if (!window._pagedFontObsWired) {
      window._pagedFontObsWired = true;
      try {
        new MutationObserver(() => _scheduleEdgeMask())
          .observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
      } catch (_) {}
    }
  }

  // Is the highlighted line actually inside the READABLE area (between the
  // edge masks)? If not, scroll it back to the reading edge. Cheap and
  // idempotent — safe to run several times while a fresh open settles.
  function _ensureHighlightOnScreen() {
    try {
      if (_readerHidden() || !scrollEl) return;
      if (window._bgPlaying) return;            // live follow owns the position
      if (Date.now() - lastUserScrollTime < 1500) return;   // the user is moving it themselves
      const chunk = (_placeAnchorChunk && _placeAnchorChunk.isConnected) ? _placeAnchorChunk : null;
      if (!chunk) return;
      const cr = chunk.getBoundingClientRect();
      const sr = scrollEl.getBoundingClientRect();
      if (!cr.width || !sr.width) return;
      const visL = sr.left + (_maskLW || 0);
      const visR = sr.right - (_maskRW || 0);
      // In vertical-rl the line STARTS at its right edge, so that edge is what
      // must be comfortably inside the unmasked area.
      const ok = cr.right <= visR - 2 && cr.right >= visL + 24;
      if (ok) return;
      try { window._diag?.('[paged-diag] highlight off-screen (right=' + Math.round(cr.right - sr.left) + ' vis=[' + Math.round(visL - sr.left) + ',' + Math.round(visR - sr.left) + ']) → pulling it back'); } catch (_) {}
      const saved = lastUserScrollTime;
      lastUserScrollTime = 0;
      scrollChunkNearRightWithContext(chunk, 3, { allowFarJump: true, instant: true });
      lastUserScrollTime = saved;
    } catch (_) {}
  }
  window._pagedEnsureHighlightOnScreen = _ensureHighlightOnScreen;

  function _orientAngle() {
    try { const a = screen.orientation && screen.orientation.angle; if (Number.isFinite(a)) return a; } catch (_) {}
    try { const b = Number(window.orientation); return Number.isFinite(b) ? b : 0; } catch (_) { return 0; }
  }
  // FOLD / UNFOLD relayout. A foldable changes the viewport WIDTH without
  // changing orientation, which no ordinary iPhone does — so this path can't
  // fire on a regular device and the rotation path below is untouched.
  //
  // The goal is that opening the phone shows no hunt for the place: the line
  // the reader was on is re-anchored at the RIGHT reading edge (where
  // vertical-rl reading starts) with a direct scroll assignment, never an
  // animated one, and the content is held invisible for the single frame the
  // new column layout settles in — so it reads as a cross-fade, not a scroll.
  let _foldBusy = false, _armedAnchor = null, _armTimer = null, _armedAt = 0;
  function _fadeReaderIn() {
    if (!innerEl) return;
    if (_armTimer) { clearTimeout(_armTimer); _armTimer = null; }
    requestAnimationFrame(() => {
      if (!innerEl) return;
      innerEl.style.transition = 'opacity .14s ease';
      innerEl.style.opacity = '1';
      setTimeout(() => { if (innerEl) innerEl.style.transition = ''; }, 220);
    });
  }
  // Called the INSTANT a rotation starts — before the viewport changes, while
  // the old layout is still valid. Captures the line being read and blanks the
  // text, so the reflow and the re-anchor happen unseen.
  function _armRelayout(why) {
    if (!innerEl || _readerHidden()) return;
    if (Date.now() - _armedAt < 400) return;   // already armed for this event
    _armedAt = Date.now();
    _armedAnchor = (_placeAnchorChunk && _placeAnchorChunk.isConnected)
      ? _placeAnchorChunk : _visibleEdgeChunk();
    // DIM, not blank. The FIRST rotation to a given width has to re-run the
    // browser's multi-column layout over the whole book, which can take the
    // better part of a second (later rotations reuse it and are instant) — and
    // a fully transparent reader for that long reads as the screen blacking
    // out. A heavy veil keeps the page present while the reflow happens.
    innerEl.style.transition = 'opacity .08s ease';
    innerEl.style.opacity = '0.12';
    try { window._diag?.('[paged-diag] relayout armed (' + why + ') anchor=#' + (_armedAnchor ? chunks.indexOf(_armedAnchor) : -1)); } catch (_) {}
    // Safety: never leave the reader blank if the expected resize never lands.
    if (_armTimer) clearTimeout(_armTimer);
    _armTimer = setTimeout(() => { _armTimer = null; _armedAnchor = null; _fadeReaderIn(); }, 900);
  }
  function _relayoutKeepingPlace(why) {
    if (!scrollEl || !innerEl || _readerHidden() || _foldBusy) return;
    _foldBusy = true;
    const anchor = (_armedAnchor && _armedAnchor.isConnected) ? _armedAnchor
      : ((_placeAnchorChunk && _placeAnchorChunk.isConnected) ? _placeAnchorChunk : _visibleEdgeChunk());
    _armedAnchor = null;
    if (_armTimer) { clearTimeout(_armTimer); _armTimer = null; }
    const anchorIdx = anchor ? chunks.indexOf(anchor) : -1;
    const prevTrans = innerEl.style.transition;
    if (innerEl.style.opacity !== '0.12') { innerEl.style.transition = 'opacity .08s ease'; innerEl.style.opacity = '0.12'; }
    recompute();
    requestAnimationFrame(() => {
      try {
        const savedUserScroll = lastUserScrollTime;
        lastUserScrollTime = 0;
        const a2 = (anchorIdx >= 0 && chunks[anchorIdx]) ? chunks[anchorIdx] : (anchor && anchor.isConnected ? anchor : null);
        if (a2) scrollChunkNearRightWithContext(a2, 3, { allowFarJump: true, instant: true });
        else centerOnActiveCard();
        lastUserScrollTime = savedUserScroll;
      } catch (_) {}
      // Land on a real column boundary so no half-rendered line is left at the
      // reading edge, then keep re-painting the leftover mask as the layout
      // settles (fonts and images can still shift the grid for a second).
      try { _snapToColumn(); } catch (_) {}
      _scheduleEdgeMask();
      for (const d of [160, 480, 1100]) setTimeout(() => { try { if (!_readerHidden()) { _snapToColumn(); _scheduleEdgeMask(); } } catch (_) {} }, d);
      try { window._diag?.('[paged-diag] relayout (' + why + ') anchor=#' + anchorIdx + ' w=' + scrollEl.clientWidth + ' cols=' + Math.round(scrollEl.clientWidth / Math.max(1, _columnWidth()))); } catch (_) {}
      void prevTrans;
      _fadeReaderIn();
      setTimeout(() => { _foldBusy = false; }, 240);
    });
  }
  // Test hook: emulate a fold/unfold on any device by forcing the reader's
  // width. `__kadokiSimulateFold()` with no argument restores the real width.
  window.__kadokiSimulateFold = function (px) {
    const view = document.getElementById('readingPagedView');
    if (!view) return 'reader not open';
    if (px) view.style.width = Math.round(px) + 'px';
    else view.style.removeProperty('width');
    try { window.dispatchEvent(new Event('resize')); } catch (_) {}
    return 'reader width → ' + (px ? Math.round(px) + 'px' : 'auto');
  };

  // ---- iPhone Duo: exact-line place keeping across fold / unfold ----
  // Only when the native layer has seen a hinge (window.KADOKI_DUO, set by
  // MainViewController's hinge observer): a phone without one runs none of
  // this. The paragraph-level path above lands the right paragraph a few
  // columns in; here the COLUMN being read stays flush at the right reading
  // edge, fold or unfold, with nothing painted in between.
  //
  // The anchor is a live Range on the first glyph of the column at the
  // reading edge, re-captured whenever the page comes to rest. It has to be
  // captured BEFORE the resize (by the time the resize event fires the layout
  // is already the new one), so it is kept current rather than taken on
  // demand; hinge movement, which starts before the display switch, refreshes
  // it once more. A Range survives the relayout — only its rects change.
  const _isDuo = () => !!window.KADOKI_DUO;
  let _duoAnchor = null;           // { range, col } — col: columns left of the reading edge
  let _duoW = 0, _duoH = 0;        // reader size the anchor was captured at
  let _duoCapTimer = null;
  let _duoRestoring = false;
  function _duoTextAt(x, y) {
    const r = document.caretRangeFromPoint && document.caretRangeFromPoint(x, y);
    if (!r) return null;
    const node = r.startContainer;
    if (!node || node.nodeType !== 3 || !innerEl.contains(node)) return null;
    const el = node.parentElement;
    if (!el || el.closest('rt, rp')) return null;          // furigana: not the base column
    const len = node.length || 0;
    if (!len) return null;
    const s = Math.min(r.startOffset, len - 1);
    if (!/\S/.test(node.data.charAt(s))) return null;       // whitespace between glyphs
    const g = document.createRange();
    g.setStart(node, s); g.setEnd(node, s + 1);
    return g;
  }
  function _duoCapture() {
    if (!_isDuo() || !scrollEl || !innerEl || _readerHidden()) return;
    if (_duoRestoring || _foldBusy || suppressScrollSave || physDragging || _physAnim) return;
    // Size moved since the last resize we handled: the layout is already the
    // new one and the resize handler has yet to run — the old anchor stands.
    if (_duoW && (scrollEl.clientWidth !== _duoW || Math.abs(scrollEl.clientHeight - _duoH) > 1)) return;
    try {
      const sr = scrollEl.getBoundingClientRect();
      if (sr.width < 40 || sr.height < 40) return;
      const W = _columnWidth();
      const edge = sr.right - _furiGutter(sr.width);
      const step = Math.max(6, W * 0.45);
      // Top glyph of the edge column; a blank column (paragraph gap) falls
      // through to the next one in, remembered as `col`.
      for (let col = 0; col < 4; col++) {
        const x = edge - W * (col + 0.5);
        for (let y = sr.top + 6; y < sr.bottom - 6; y += step) {
          const g = _duoTextAt(x, y);
          if (g) {
            _duoAnchor = { range: g, col };
            _duoW = scrollEl.clientWidth; _duoH = scrollEl.clientHeight;
            return;
          }
        }
      }
    } catch (_) {}
  }
  function _duoScheduleCapture() {
    if (!_isDuo()) return;
    if (_duoCapTimer) clearTimeout(_duoCapTimer);
    _duoCapTimer = setTimeout(() => { _duoCapTimer = null; _duoCapture(); }, 180);
  }
  // Put the anchored column back at the reading edge. Direct scrollLeft
  // assignment in the same task as the layout change: no animation, and no
  // frame is painted at the wrong place. Returns false when there is no
  // usable anchor (the caller then falls back to the paragraph path).
  function _duoRestore() {
    const a = _duoAnchor;
    if (!a || !scrollEl) return false;
    try {
      const node = a.range.startContainer;
      if (!node || !node.isConnected || !innerEl.contains(node)) return false;
      const gr = a.range.getBoundingClientRect();
      if (!gr || (!gr.width && !gr.height)) return false;
      const sr = scrollEl.getBoundingClientRect();
      const W = _columnWidth();
      const edge = sr.right - _furiGutter(sr.width);
      const cx = (gr.left + gr.right) / 2;
      // The glyph box is narrower than its column. The chunk's right edge is a
      // true column boundary (see _snapToColumn), so snap to that grid.
      let colRight = cx + W / 2;
      const chunk = node.parentElement && node.parentElement.closest('.reading-chunk');
      if (chunk) {
        const cb = chunk.getBoundingClientRect();
        const k = Math.max(0, Math.round((cb.right - W / 2 - cx) / W));
        colRight = cb.right - k * W;
      }
      const delta = colRight - (edge - a.col * W);
      _duoRestoring = true;
      ++_scrollSeq;                          // retire any pending verifier from older scrolls
      lastProgrammaticScrollTime = Date.now();
      if (Math.abs(delta) >= 1) scrollEl.scrollLeft += delta;
      setTimeout(() => { _duoRestoring = false; }, 0);
      return true;
    } catch (_) { _duoRestoring = false; return false; }
  }
  // Resize on a Duo. Returns true when handled (the caller skips its own
  // paths). Runs synchronously inside the resize event: the layout is already
  // at the new size, and nothing has been painted there yet.
  function _duoOnResize() {
    if (!_isDuo() || !scrollEl || !innerEl) return false;
    // Resized while another mode is up: the anchor belongs to a layout that
    // is gone. Reader entry re-anchors itself; capture starts over after it.
    if (_readerHidden()) { _duoAnchor = null; _duoW = _duoH = 0; return false; }
    const w = scrollEl.clientWidth, h = scrollEl.clientHeight;
    if (!w) return false;
    if (w === _duoW && Math.abs(h - _duoH) <= 1) return false;
    const hadAnchor = !!_duoAnchor && !!_duoW;
    if (!hadAnchor) { _duoW = w; _duoH = h; return false; }
    recompute();
    if (!_duoRestore()) { _duoW = w; _duoH = h; return false; }
    _duoW = w; _duoH = h;
    _scheduleEdgeMask();
    // Late layout (web fonts, images decoding at the new width) can still
    // shift the grid: re-seat the same glyph — a no-op when nothing moved.
    // No column snap and no paragraph re-anchor after this; they would move
    // the line the reader is on.
    const t0 = Date.now();
    requestAnimationFrame(() => { if (!_readerHidden()) { _duoRestore(); _scheduleEdgeMask(); } });
    for (const d of [160, 480, 1100]) setTimeout(() => {
      if (_readerHidden() || scrollEl.clientWidth !== w) return;
      if (lastUserScrollTime > t0) return;   // the reader has moved on — the page is theirs now
      _duoRestore(); _scheduleEdgeMask();
    }, d);
    try { window._diag?.('[paged-diag] duo relayout w=' + w + ' col=' + _duoAnchor.col); } catch (_) {}
    return true;
  }
  // Duo only: is there a status-bar band above the header for the strip
  // label? The insets land after first paint without a resize event and the
  // hinge flag can arrive at any point of the load, so the probe is observed
  // and re-checked on hinge / mode changes rather than read once.
  let _duoBandProbe = null;
  function _duoBandCheck() {
    const root = document.documentElement;
    if (!_isDuo()) { root.classList.remove('kadoki-duo-noband'); return; }
    try { localStorage.setItem('KADOKI_IS_DUO', '1'); } catch (_) {}
    try {
      if (!_duoBandProbe) {
        if (!document.body) return;
        _duoBandProbe = document.createElement('div');
        _duoBandProbe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:env(safe-area-inset-top, 0px);visibility:hidden;pointer-events:none;';
        document.body.appendChild(_duoBandProbe);
        try { new ResizeObserver(() => _duoBandCheck()).observe(_duoBandProbe); } catch (_) {}
      }
      root.classList.toggle('kadoki-duo-noband', (_duoBandProbe.offsetHeight || 0) < 20);
    } catch (_) {}
  }
  // Unfolded (wide) Duo: the speed control joins the header row, just left
  // of the play button, instead of floating in the (absent) bottom bar.
  // Folded, it goes back to <body> where the bottom-bar CSS positions it.
  function _duoPlaceSpeedCtl() {
    const ctl = document.getElementById('pagedSpeedCtl');
    if (!ctl) return;
    const header = document.getElementById('appHeader');
    const play = document.getElementById('shellPlayBtn');
    const wide = _isDuo() && !!header && !!play && window.matchMedia('(min-width: 800px)').matches;
    if (wide) {
      if (ctl.parentNode !== header || ctl.nextSibling !== play) header.insertBefore(ctl, play);
    } else if (ctl.parentNode !== document.body) {
      document.body.appendChild(ctl);
    }
  }
  window.addEventListener('resize', () => { _duoBandCheck(); _duoPlaceSpeedCtl(); }, true);
  window.addEventListener('shell:mode-change', () => { _duoBandCheck(); _duoPlaceSpeedCtl(); });
  setTimeout(() => { _duoBandCheck(); _duoPlaceSpeedCtl(); }, 0);
  setTimeout(() => { _duoBandCheck(); _duoPlaceSpeedCtl(); }, 2000);

  // Hinge movement from native (see MainViewController.installHingeObserver).
  // The hinge starts to move before the display switches, so this refreshes
  // the anchor while the old layout is still on screen.
  window.__kadokiHinge = function (status, angle) {
    if (status >= 1) {
      window.KADOKI_DUO = true;
      try { localStorage.setItem('KADOKI_IS_DUO', '1'); } catch (_) {}
    }
    _duoBandCheck();
    _duoPlaceSpeedCtl();
    _duoCapture();
    try { window.dispatchEvent(new CustomEvent('kadoki:hinge', { detail: { status, angle } })); } catch (_) {}
  };
  // Reader entry: take a first anchor once it has settled (entry scrolls
  // re-capture on their own; this covers an entry that lands without one).
  window.addEventListener('shell:mode-change', () => { if (_isDuo()) setTimeout(_duoCapture, 1500); });
  window.__kadokiDuoState = function () {
    const a = _duoAnchor;
    let txt = '';
    try { txt = a ? a.range.startContainer.data.substr(a.range.startOffset, 12) : ''; } catch (_) {}
    return { duo: _isDuo(), w: _duoW, h: _duoH, col: a ? a.col : -1, text: txt };
  };

  // Automated fold check (launch with KADOKI_SIM_FOLD=1): once the reader has
  // settled, log where the place is, force an unfold-sized width, log it again,
  // then fold back — so the place-keeping can be verified on a device that
  // can't actually fold.
  (function foldSelfTest() {
    let tries = 0;
    const where = (tag) => {
      const a = (_placeAnchorChunk && _placeAnchorChunk.isConnected) ? _placeAnchorChunk : _visibleEdgeChunk();
      const edge = _visibleEdgeChunk();
      const off = a ? (parseInt(a.dataset.jpOff) || 0) : -1;
      try {
        console.warn('[fold-test] ' + tag + ' w=' + (scrollEl ? scrollEl.clientWidth : -1) +
          ' anchor=#' + (a ? chunks.indexOf(a) : -1) + '@' + off +
          ' edge=#' + (edge ? chunks.indexOf(edge) : -1) +
          ' scrollLeft=' + Math.round(scrollEl ? scrollEl.scrollLeft : 0));
      } catch (_) {}
      return off;
    };
    const step = () => {
      if (!window.__kadokiSimFold) return;
      if (_readerHidden() || !chunks.length) {
        if (++tries < 40) setTimeout(step, 2000);
        else try { console.warn('[fold-test] reader never opened — nothing to check'); } catch (_) {}
        return;
      }
      const a = where('folded ');
      setTimeout(() => {
        window.__kadokiSimulateFold(1000);            // open the phone
        setTimeout(() => {
          const b = where('unfolded');
          setTimeout(() => {
            window.__kadokiSimulateFold();            // close it again
            setTimeout(() => {
              const c = where('refolded');
              const ok = (a >= 0 && Math.abs(b - a) < 2500 && Math.abs(c - a) < 2500);
              try { console.warn('[fold-test] RESULT ' + (ok ? 'PASS' : 'FAIL') + ' folded=' + a + ' unfolded=' + b + ' refolded=' + c); } catch (_) {}
            }, 900);
          }, 900);
        }, 900);
      }, 600);
    };
    setTimeout(step, 9000);
  })();

  function setupResize() {
    let t;
    let lastWidth = 0;
    let lastSeenW = 0, lastAngle = _orientAngle();
    // Blank + capture the moment a rotation BEGINS (this fires before the
    // viewport has finished changing), so the reflow is never seen.
    // (Duo: no dimming — its resize path re-seats the line before any paint.)
    const onOrient = () => { if (_isDuo()) _duoCapture(); else _armRelayout('rotate'); };
    window.addEventListener('orientationchange', onOrient);
    try { if (screen.orientation && screen.orientation.addEventListener) screen.orientation.addEventListener('change', onOrient); } catch (_) {}
    window.addEventListener('resize', () => {
      _invalidateChunkGeo();
      if (_isDuo() && _duoOnResize()) {
        if (t) { clearTimeout(t); t = null; }
        lastSeenW = lastWidth = cw = scrollEl.clientWidth; lastAngle = _orientAngle();
        return;
      }
      // A ROTATION (angle changed) and a FOLD (big width change at the same
      // angle) both get the instant, place-preserving relayout — no animated
      // scroll, no hunt for the line. Everything else (the URL bar, iPad
      // split-view nudges) keeps the old debounced path below.
      try {
        const w = scrollEl ? scrollEl.clientWidth : 0;
        const ang = _orientAngle();
        const rotated = ang !== lastAngle;
        const folded = !rotated && w > 0 && lastSeenW > 0 &&
                       Math.abs(w - lastSeenW) / Math.max(w, lastSeenW) > 0.25;
        lastSeenW = w; lastAngle = ang;
        if ((rotated || folded) && w > 0 && !_readerHidden()) {
          lastWidth = w; cw = w;
          if (t) { clearTimeout(t); t = null; }
          if (rotated) _armRelayout('rotate');   // no-op if orientationchange already armed
          // One beat for the viewport metrics to settle, then relayout unseen.
          setTimeout(() => _relayoutKeepingPlace(rotated ? 'rotate' : 'unfold'), 70);
          return;
        }
      } catch (_) {}
      if (t) clearTimeout(t);
      t = setTimeout(() => {
        if (_readerHidden()) return;
        // CRITICAL: only react to WIDTH changes. iOS Safari fires resize
        // events constantly as the URL bar hides/shows on scroll — if we
        // re-scroll on every event, the view fights the user's swipe.
        // That was the "snapping back" the user reported.
        const newW = scrollEl.clientWidth;
        if (newW === lastWidth || newW === cw) return;
        lastWidth = newW;
        recompute();
        // Wait one more frame for vertical-rl layout to settle at the
        // new orientation before computing chunk positions.
        requestAnimationFrame(() => {
          // Snap to the active card. The previous scrollLeft-fraction
          // math (frac × sw) sent the user to the start of the book on
          // rotation because vertical-rl + direction:rtl scrollLeft
          // semantics flip mid-rotation on iOS WKWebView — same
          // fraction at the new sw lands at a totally different
          // location. centerOnActiveCard uses the chunk's
          // getBoundingClientRect, which is rotation-stable.
          // Bypass the user-scroll grace period (lastUserScrollTime
          // check inside centerOnActiveCard) — rotation is a deliberate
          // event, not "the user is reading independently."
          const savedUserScroll = lastUserScrollTime;
          lastUserScrollTime = 0;
          try { centerOnActiveCard(); } catch (_) {}
          lastUserScrollTime = savedUserScroll;
          _scheduleEdgeMask(); // viewport width changed → recompute the leftover mask
        });
      }, 220);
    });
    // Duo: the reader's box can also change with no window resize (the Duo
    // layout switching on, chrome geometry). Same exact-line re-seat; a no-op
    // when the size already matches what the resize path handled.
    try {
      new ResizeObserver(() => {
        if (!_isDuo() || !scrollEl) return;
        if (_duoOnResize()) { lastSeenW = lastWidth = cw = scrollEl.clientWidth; lastAngle = _orientAngle(); }
      }).observe(scrollEl);
    } catch (_) {}
  }

  function recompute() {
    if (!scrollEl || !innerEl) return;
    cw = scrollEl.clientWidth;
    sw = innerEl.scrollWidth;
    chunks = Array.from(innerEl.querySelectorAll('.reading-chunk'));
    _invalidateChunkGeo();   // fresh DOM → the geometry cache must be rebuilt
    _fcReset();   // sequential follow lock is meaningless across a re-chunk
    log(`recompute: clientW=${cw}, scrollW=${sw}, chunks=${chunks.length}`);
    updateProgress();
    _scheduleEdgeMask(); // column pitch may have changed (font/orientation) → refresh masks
  }

  // Create the progress strip once and keep it as a sibling of body so
  // it survives across paged-view rebuilds. Click AND touchend both
  // trigger the jump prompt — Capacitor WKWebView sometimes drops the
  // synthetic click after touchend, so wiring both is the reliable
  // pattern (same one shell-menu items use).
  // In landscape, the standalone fixed strip gets clipped behind the
  // notch/Dynamic Island. Mirror it into the appHeader (between mode
  // tabs and the timer) so it stays visible. CSS swaps which copy is
  // displayed based on orientation.
  let progressInlineEl = null;
  function ensureProgressInline() {
    if (progressInlineEl) return progressInlineEl;
    const header = document.getElementById('appHeader');
    const tabs = document.getElementById('shellModeTabs');
    if (!header || !tabs) return null;
    progressInlineEl = document.createElement('div');
    progressInlineEl.id = 'readingPagedProgressInline';
    progressInlineEl.textContent = '—';
    progressInlineEl.style.cssText =
      'font:11px/1 var(--font-sans,system-ui);color:#aaa;letter-spacing:.03em;' +
      'padding:0 10px;white-space:nowrap;cursor:pointer;user-select:none;' +
      '-webkit-user-select:none;align-self:center;';
    tabs.parentNode.insertBefore(progressInlineEl, tabs.nextSibling);
    progressInlineEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof window.onProgressBarTap === 'function') {
        try { window.onProgressBarTap(e); } catch (_) {}
      }
    });
    return progressInlineEl;
  }

  function ensureProgressStrip() {
    // Header clone is cheap to set up here so card-only mode (which calls
    // ensureProgressStrip from window.pagedEnsureProgressStrip) also gets
    // the landscape-friendly placement.
    ensureProgressInline();
    if (progressEl) return;
    progressEl = document.createElement('div');
    progressEl.id = 'readingPagedProgress';
    progressEl.textContent = '—';
    let firing = false;
    const fire = (e) => {
      if (firing) return;
      firing = true;
      try { e.stopPropagation(); } catch (_) {}
      try { if (e.cancelable) e.preventDefault(); } catch (_) {}
      // Route by mode so the strip behaves like the bottom bar in
      // each mode: audio→seek modal, card→jump-to-card, read→
      // percent-jump. window.onProgressBarTap is the existing
      // mode-aware dispatcher in app.js. Fallback to the local
      // openJumpModal if the dispatcher isn't loaded.
      if (typeof window.onProgressBarTap === 'function') {
        try { window.onProgressBarTap(e); } catch (_) { openJumpModal(); }
      } else {
        openJumpModal();
      }
      setTimeout(() => { firing = false; }, 500);
    };
    progressEl.addEventListener('click', fire);
    progressEl.addEventListener('touchend', fire, { passive: false });
    document.body.appendChild(progressEl);
    // iPhone Duo glass bottom bar (CSS shows it only on a Duo in read mode).
    // The whole bar takes the tap, like the marker it frames.
    if (!document.getElementById('kadokiDuoBottomBar')) {
      const bar = document.createElement('div');
      bar.id = 'kadokiDuoBottomBar';
      bar.addEventListener('click', fire);
      bar.addEventListener('touchend', fire, { passive: false });
      document.body.appendChild(bar);
    }
    ensureSpeedCtl();
  }

  // Top-right −/+ playback-speed control (read mode only; CSS hides it in
  // every other mode). Steps the rate currently in effect via app.js's
  // nudgeActivePlaybackRate (per-mode slot or global, whichever is live);
  // tapping the readout opens the full speed dialog. Repaints off the
  // 'playback:rate' event so a change made anywhere else stays in sync.
  function ensureSpeedCtl() {
    if (document.getElementById('pagedSpeedCtl')) return;
    const ctl = document.createElement('div');
    ctl.id = 'pagedSpeedCtl';
    ctl.setAttribute('role', 'group');
    ctl.setAttribute('aria-label', 'Playback speed');
    const minus = document.createElement('button');
    minus.type = 'button'; minus.textContent = '−';
    minus.setAttribute('aria-label', 'Slower');
    const val = document.createElement('span');
    val.className = 'ps-val';
    const plus = document.createElement('button');
    plus.type = 'button'; plus.textContent = '+';
    plus.setAttribute('aria-label', 'Faster');
    ctl.appendChild(minus); ctl.appendChild(val); ctl.appendChild(plus);
    const fmt = (r) => {
      const n = Number(r) || 1;
      let t = n.toFixed(2);
      if (t.endsWith('0')) t = t.slice(0, -1);   // 1.30 → 1.3, 1.00 → 1.0
      return t + '×';
    };
    const paint = () => {
      // Effective, not base: with speed drift on, the number has to climb with
      // the audio it describes.
      const r = (typeof window.effectivePlaybackRate === 'function')
        ? window.effectivePlaybackRate()
        : ((typeof window.getActivePlaybackRate === 'function') ? window.getActivePlaybackRate() : (window.audioPlaybackRate || 1));
      val.textContent = fmt(r);
    };
    // Same double-fire guard the strip uses (touchend + synthetic click).
    let busy = false;
    const step = (delta) => async (e) => {
      try { e.stopPropagation(); } catch (_) {}
      try { if (e.cancelable) e.preventDefault(); } catch (_) {}
      if (busy) return;
      busy = true;
      try {
        if (typeof window.nudgeActivePlaybackRate === 'function') {
          await window.nudgeActivePlaybackRate(delta);
        }
      } catch (_) {}
      paint();
      setTimeout(() => { busy = false; }, 120);
    };
    minus.addEventListener('click', step(-0.05));
    plus.addEventListener('click', step(+0.05));
    val.addEventListener('click', (e) => {
      try { e.stopPropagation(); } catch (_) {}
      if (typeof window.openPlaybackSpeedDialog === 'function') window.openPlaybackSpeedDialog();
    });
    // Swipes that start on the control must never reach the page-turn /
    // send-to-Anki gesture layer.
    ['touchstart', 'touchmove', 'touchend', 'pointerdown'].forEach((t) => {
      ctl.addEventListener(t, (e) => { try { e.stopPropagation(); } catch (_) {} }, { passive: true });
    });
    window.addEventListener('playback:rate', paint);
    window.addEventListener('shell:mode-change', () => setTimeout(paint, 0));
    // Direct repaint hook. applyActivePlaybackRate only reaches this readout
    // after an await on the native setRate call, so a caller that needs the
    // number corrected NOW (a drift reset) calls this as well.
    window._pagedPaintSpeed = paint;
    paint();
    document.body.appendChild(ctl);
    _duoPlaceSpeedCtl();   // Duo unfolded: into the header row
    // No status-bar band to live in (Android without edge-to-edge, older
    // iPhones with a short inset): hide rather than overlap the header.
    const probe = () => {
      try {
        let el = document.getElementById('pagedSafeTopProbe');
        if (!el) {
          el = document.createElement('div');
          el.id = 'pagedSafeTopProbe';
          el.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:env(safe-area-inset-top, 0px);visibility:hidden;pointer-events:none;';
          document.body.appendChild(el);
        }
        const band = el.offsetHeight || 0;
        // The pill normally lives in the status-bar strip and hides when there
        // isn't one. LANDSCAPE has no such strip by definition, and there it
        // sits in the header band instead — so it must stay visible.
        const landscape = (window.innerWidth || 0) > (window.innerHeight || 0);
        ctl.dataset.noBand = (landscape || band >= 34) ? '0' : '1';
      } catch (_) {}
    };
    probe();
    setTimeout(probe, 300);
    window.addEventListener('resize', probe);
    window.addEventListener('orientationchange', () => setTimeout(probe, 250));
  }

  // Top-right safe-area button — sets audio playhead to the cue under
  // the right edge of the viewport (the cue the user is currently
  // reading in vertical-rl). Horizontally aligned with #shellPlayBtn so
  // it sits visually directly above the play/pause icon.
  function ensurePlayheadBtn() {
    if (document.getElementById('pagedPlayheadBtn')) return;
    const btn = document.createElement('button');
    btn.id = 'pagedPlayheadBtn';
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Play from here');
    // Skip-to-next glyph (▶▌).
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
      '<path d="M6 5v14l9-7L6 5zm10 0h2v14h-2V5z"/></svg>';
    let firing = false;
    const fire = (e) => {
      if (firing) return;
      firing = true;
      // Triple-channel proof of tap: log line, console.log, and a toast.
      // If NONE of these surface, the button isn't receiving the event
      // at all (z-index / pointer-events / OS layer issue) — distinct
      // from "event fires but handler returns early."
      const msg = 'pagedPlayheadBtn fired (' + e.type + ')';
      log(msg);
      try { console.log('[reader-paged] ' + msg); } catch (_) {}
      try { window.showToast?.('▶▌', 700); } catch (_) {}
      try { e.stopPropagation(); } catch (_) {}
      try { if (e.cancelable) e.preventDefault(); } catch (_) {}
      Promise.resolve()
        .then(() => window.pagedSetPlayheadFromView?.())
        .catch((err) => {
          const m = 'pagedSetPlayheadFromView error: ' + (err?.message || err);
          log(m);
          try { console.warn('[reader-paged] ' + m); } catch (_) {}
          try { window.showToast?.('✗ ' + (err?.message || err), 2200); } catch (_) {}
        })
        .finally(() => { setTimeout(() => { firing = false; }, 400); });
    };
    // Cover every mobile-safari path. pointerup is the canonical iOS
    // tap event; click can be eaten by 300ms delay or scroll cancel;
    // touchend can fire even on a quick swipe but we already gated with
    // the `firing` flag. Capture phase so no descendant can swallow it.
    btn.addEventListener('pointerup',  fire, { capture: true });
    btn.addEventListener('click',      fire, { capture: true });
    btn.addEventListener('touchend',   fire, { capture: true, passive: false });
    document.body.appendChild(btn);
    positionPlayheadBtn();
    window.addEventListener('resize', positionPlayheadBtn);
    window.addEventListener('orientationchange', positionPlayheadBtn);
    setTimeout(positionPlayheadBtn, 0);
    setTimeout(positionPlayheadBtn, 300);
  }

  // Place the floating button so its horizontal center matches
  // #shellPlayBtn's center. Falls back to a right-edge offset if the
  // shell button isn't rendered yet.
  function positionPlayheadBtn() {
    const btn = document.getElementById('pagedPlayheadBtn');
    if (!btn) return;
    const play = document.getElementById('shellPlayBtn');
    if (play) {
      const r = play.getBoundingClientRect();
      if (r.width > 0) {
        const center = r.left + r.width / 2;
        btn.style.left = (center - 20) + 'px'; // 20 = half of 40px width
        btn.style.right = 'auto';
        return;
      }
    }
    btn.style.right = 'calc(env(safe-area-inset-right, 0px) + 60px)';
    btn.style.left = 'auto';
  }

  // Custom in-app modal — Capacitor's WKWebView doesn't reliably show
  // native window.prompt() dialogs (silently dropped), so we render a
  // styled dialog inside the document instead.
  function openJumpModal() {
    if (!scrollEl || !totalChars) return;
    const sw = scrollEl.scrollWidth - scrollEl.clientWidth;
    if (sw <= 0) return;
    if (document.getElementById('pagedJumpModal')) return;
    const curFrac = Math.min(1, Math.max(0, Math.abs(scrollEl.scrollLeft) / sw));
    const curPct = (curFrac * 100).toFixed(1);
    const modal = document.createElement('div');
    modal.id = 'pagedJumpModal';
    modal.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.65);display:flex;align-items:center;justify-content:center;padding:24px;direction:ltr;';
    modal.innerHTML = `
      <div style="background:#161616;border:1px solid #333;border-radius:14px;padding:20px;width:100%;max-width:340px;box-shadow:0 12px 36px rgba(0,0,0,.6);">
        <div style="font:600 13px/1.3 var(--font-sans,system-ui);color:#ddd;margin-bottom:6px;">Jump to location</div>
        <div style="font:11px/1.4 var(--font-sans,system-ui);color:#888;margin-bottom:12px;">Percent (0–100) or character count. Currently ${curPct}%.</div>
        <input id="pagedJumpInput" type="text" inputmode="decimal" autocomplete="off"
          value="${curPct}"
          style="width:100%;background:#0c0c0c;border:1px solid #333;border-radius:8px;padding:10px 12px;font:14px var(--font-sans,system-ui);color:#eee;box-sizing:border-box;" />
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
          <button id="pagedJumpCancel" style="background:transparent;border:1px solid #444;color:#bbb;padding:8px 14px;border-radius:8px;font:600 12px var(--font-sans,system-ui);cursor:pointer;">Cancel</button>
          <button id="pagedJumpGo" style="background:var(--accent-read,#4caf50);border:none;color:#000;padding:8px 16px;border-radius:8px;font:700 12px var(--font-sans,system-ui);cursor:pointer;">Go</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    const input = modal.querySelector('#pagedJumpInput');
    const close = () => modal.remove();
    const submit = () => {
      const n = parseFloat(String(input.value || '').trim().replace(/[, %]/g, ''));
      close();
      if (!Number.isFinite(n) || n < 0) return;
      // A bare number >100 is a character count — interpret it in the same
      // JP-only unit the position strip shows.
      const frac = Math.min(1, Math.max(0, n <= 100 ? n / 100 : n / totalJpChars));
      const target = frac * sw;
      const sign = scrollEl.scrollLeft < 0 ? -1 : 1;
      lastUserScrollTime = Date.now();
      scrollEl.scrollTo({ left: sign * target, behavior: 'smooth' });
    };
    modal.querySelector('#pagedJumpCancel').addEventListener('click', close);
    modal.querySelector('#pagedJumpGo').addEventListener('click', submit);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
    setTimeout(() => { try { input.focus(); input.select(); } catch (_) {} }, 60);
  }
  // Exposed so the top-left progress-strip tap (routed through
  // app.js onProgressBarTap) can open the read-mode percent/char jump.
  window.pagedOpenJumpModal = openJumpModal;

  // Update the progress strip. Reads the scroll fraction and multiplies
  // by totalChars. Cheap enough to run on every scroll event.
  // Mode-aware progress strip. Accepts an optional `opts.cueIdx` so
  // callers in card / audio modes (where scrollEl isn't being scrolled
  // by the user) can drive the display from the active cue's
  // character offset. Without this, the strip stayed static in
  // non-read modes — user reported "the top-left counter only works
  // in read mode."
  //
  //   updateProgress()              — default: derive from scrollLeft
  //   updateProgress({cueIdx: n})   — derive from chunks[pagedCueToChunk[n]]
  //                                  .dataset.charOffset + charLen
  // Compact h:mm:ss / m:ss formatter.
  function _fmtHms(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '—:——';
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, '0');
    return h > 0
      ? h + ':' + String(m).padStart(2, '0') + ':' + s
      : m + ':' + s;
  }

  function _activeMode() {
    const b = document.body;
    if (b.classList.contains('mode-audio')) return 'audio';
    if (b.classList.contains('mode-read'))  return 'read';
    if (b.classList.contains('mode-card'))  return 'card';
    return 'card'; // safe default
  }

  // Mode-aware top-left progress strip.
  //   audio mode → "h:mm:ss / h:mm:ss"  (current / total audio time)
  //   card mode  → "N / total"          (1-indexed card / total cards)
  //   read mode  → "chars / total · pct%" (EPUB char position)
  //
  // opts.cueIdx is honored for read mode (paints the char position
  // for that cue's chunk) and as a fallback for the others.
  // Single point of truth for what text the strip displays. Writes to
  // both copies (standalone fixed + header inline) so a CSS-driven swap
  // between orientations doesn't drop a frame.
  function writeStripText(text) {
    if (progressEl) progressEl.textContent = text;
    if (progressInlineEl) progressInlineEl.textContent = text;
  }

  let _readAtEnd = false, _readAtEndTid = null;
  function updateProgress(opts) {
    if (!progressEl && !progressInlineEl) return;
    const mode = _activeMode();

    // --- AUDIO MODE: current / total audio time ---
    if (mode === 'audio' && typeof window.getAudioProgress === 'function') {
      const a = window.getAudioProgress();
      if (a && Number.isFinite(a.dur) && a.dur > 0) {
        writeStripText(_fmtHms(a.ms) + ' / ' + _fmtHms(a.dur));
        return;
      }
      // No playhead yet (title still opening). The hidden reader's page is not
      // the listener's place, so never show it here.
      if (window.audiobookActive) { writeStripText('—'); return; }
    }

    // --- CARD MODE: card / total ---
    if (mode === 'card' && Array.isArray(window.allNotes) && window.allNotes.length) {
      const ci = Number.isFinite(window.currentCardIndex) ? window.currentCardIndex : 0;
      writeStripText((ci + 1).toLocaleString() + ' / ' +
                     window.allNotes.length.toLocaleString());
      return;
    }

    // --- READ MODE (or any mode with EPUB loaded): char position ---
    // Displayed in JP-only chars (ttu unit), via the parallel jpOff/jpLen
    // table — the raw charOffset coordinate is reserved for cue alignment.
    if (totalJpChars) {
      let cur = -1;
      // Prefer the explicit cueIdx ONLY when in audio mode — that's
      // where "show me where the audio cue is in the text" actually
      // matches the user's mental model. In read mode we always want
      // the SCROLL position (where the reader is looking) — falling
      // back to scroll when cueIdx is unavailable used to leave the
      // strip stuck on '—' for new titles whose audio cue index was
      // stale or -1, and flicker between scroll-chars and '—' as
      // stray audio events came in.
      if (mode === 'audio' && opts && Number.isFinite(opts.cueIdx) && opts.cueIdx >= 0) {
        if (pagedCueToChunk && pagedCueToChunk[opts.cueIdx] >= 0) {
          const chunk = chunks[pagedCueToChunk[opts.cueIdx]];
          if (chunk) {
            const off = parseInt(chunk.dataset.jpOff) || 0;
            const len = parseInt(chunk.dataset.jpLen) || 0;
            cur = off + len;
          }
        }
      }
      if (cur < 0 && scrollEl) {
        // Pick the LEFTMOST visible chunk. In vertical-rl content
        // flows right-to-left across columns; the leftmost on-screen
        // chunk is the NEWEST text the user is currently focused on.
        // Earlier we used the rightmost — that's the oldest visible
        // text, which in landscape (more columns per page) sits many
        // columns BEHIND the user's actual position. So the 33k →
        // 16k mismatch on rotation was the rightmost chunk falling
        // back N columns when the screen widened. Leftmost is
        // approximately the same regardless of how many columns
        // fit per page.
        let chosen = null;
        let chosenLeft = Infinity;
        let lastVisible = false;
        if (chunks?.length) {
          const lastCh = chunks[chunks.length - 1];
          for (const v of _visibleChunkRects().list) {
            if (v.r.left < chosenLeft) { chosen = v.ch; chosenLeft = v.r.left; }
            if (v.ch === lastCh) lastVisible = true;
          }
        }
        // series.js "Next in series" pill: the book's final page is on screen,
        // or the reader is within the last 2% (afterword / colophon pages).
        try {
          const off0 = chosen ? (parseInt(chosen.dataset.jpOff) || 0) : 0;
          const atEnd = mode === 'read' && chunks?.length > 0 &&
            (lastVisible || (totalJpChars > 0 && off0 >= totalJpChars * 0.98));
          if (atEnd !== _readAtEnd || currentTitleId !== _readAtEndTid) {
            _readAtEnd = atEnd; _readAtEndTid = currentTitleId;
            window.dispatchEvent(new CustomEvent('kadoki:read-end', { detail: { atEnd } }));
          }
        } catch (_) {}
        if (chosen) {
          const off = parseInt(chosen.dataset.jpOff) || 0;
          const len = parseInt(chosen.dataset.jpLen) || 0;
          // Use the chunk's start offset (not end). The user is
          // CURRENTLY reading this chunk's first lines, so off ≈
          // their position. off+len would put them past it.
          cur = off;
        } else {
          // No visible chunks yet (fresh title, layout in flight).
          // Show "0 / N · 0%" instead of "—" — less alarming than a
          // dash on the position strip while the user waits.
          cur = 0;
        }
      }
      if (cur >= 0) {
        const pct = Math.round((cur / totalJpChars) * 1000) / 10;
        writeStripText(`${cur.toLocaleString()} / ${totalJpChars.toLocaleString()} · ${pct}%`);
        return;
      }
    }

    writeStripText('—');
  }
  // Visible base-text length of a chunk (ruby <rt>/<rp> readings excluded).
  function _chunkBaseLen(chunk) {
    try {
      let n = 0;
      (function walk(node) {
        for (const c of node.childNodes) {
          if (c.nodeType === 3) n += c.nodeValue.length;
          else if (c.nodeType === 1 && c.tagName !== 'RT' && c.tagName !== 'RP') walk(c);
        }
      })(chunk);
      return n;
    } catch (_) { return (chunk.textContent || '').length; }
  }
  // Print support: extract a slice of the reading as EPUB HTML (native <ruby>
  // intact) starting at the current position, sized to ~charBudget base chars.
  // Returns { html, endCue, chars } — endCue is the cue index at the end of the
  // segment (to advance the playhead after a printed-reading session), or null
  // when the title has no cues. Lives here so it can read the chunk/cue maps.
  window.printGetReadingSegment = function (charBudget) {
    try {
      const el = innerEl || document.getElementById('readingPagedInner');
      if (!el) return null;
      const all = Array.from(el.querySelectorAll('.reading-chunk'));
      if (!all.length) return null;
      // Start at the reader's CURRENT page — the rightmost chunk visible in the
      // viewport (vertical-rl reads from the right) — so the printout continues
      // from where the user is, not the EPUB's front matter. Falls back to the
      // audio-follow active chunk, then the current cue's chunk, then the top.
      let startIdx = -1;
      try {
        if (scrollEl) {
          const sr = scrollEl.getBoundingClientRect();
          if (sr.width >= 40) {
            let bestRight = -Infinity;
            for (let i = 0; i < all.length; i++) {
              const r = all[i].getBoundingClientRect();
              if (r.width < 1 || r.height < 1) continue;
              if (r.right < sr.left + 1 || r.left > sr.right - 1) continue;
              if (r.right > bestRight) { bestRight = r.right; startIdx = i; }
            }
          }
        }
      } catch (_) {}
      if (startIdx < 0) {
        const act = el.querySelector('.reading-chunk.active');
        startIdx = act ? all.indexOf(act) : -1;
      }
      if (startIdx < 0) {
        const ci = Number.isFinite(window.currentCardIndex) ? window.currentCardIndex : -1;
        const mapped = (ci >= 0 && pagedCueToChunk && ci < pagedCueToChunk.length) ? pagedCueToChunk[ci] : -1;
        if (mapped != null && mapped >= 0) startIdx = mapped;
      }
      if (startIdx < 0) startIdx = 0;
      const budget = Math.max(1, charBudget | 0);
      let chars = 0, endIdx = startIdx;
      for (let i = startIdx; i < all.length; i++) {
        endIdx = i;
        chars += _chunkBaseLen(all[i]);
        if (chars >= budget) break;
      }
      // Per-chunk list (inner HTML with ruby + base-text length + a
      // paragraph-boundary flag) so the print layout can pack chunks into
      // side-by-side vertical half-pages and preserve paragraph breaks.
      const blockOf = (el) => el.closest('p,div,li,blockquote,h1,h2,h3,h4,h5,h6,section,article') || el.parentElement;
      // The cue a chunk belongs to (forward-nearest mapped cue), so the print
      // layout can advance the playhead to the LAST cue it actually placed.
      const cueForChunk = (gi) => {
        if (!pagedChunkToCue || !Array.isArray(pagedChunkToCue)) return null;
        for (let k = gi; k < pagedChunkToCue.length; k++) if (pagedChunkToCue[k] >= 0) return pagedChunkToCue[k];
        for (let k = Math.min(gi, pagedChunkToCue.length - 1); k >= 0; k--) if (pagedChunkToCue[k] >= 0) return pagedChunkToCue[k];
        return null;
      };
      const chunks = [];
      let prevBlock = null;
      for (let i = startIdx; i <= endIdx; i++) {
        const cel = all[i];
        const blk = blockOf(cel);
        chunks.push({
          html: cel.innerHTML, len: _chunkBaseLen(cel), para: blk !== prevBlock, cue: cueForChunk(i),
          charOffset: parseInt(cel.dataset.charOffset) || 0,
          charLen: parseInt(cel.dataset.charLen) || _chunkBaseLen(cel),
          // JP-standard offset/len (the coverage-axis unit — see mode-coverage.js
          // / ai-timeline.js), kept alongside the raw charOffset/charLen the print
          // layout itself measures with. Purely additive — never read by the
          // print pagination math, only by print-reading.js's "Log printed
          // reading" coverage credit.
          jpOff: parseInt(cel.dataset.jpOff) || 0,
          jpLen: parseInt(cel.dataset.jpLen) || 0
        });
        prevBlock = blk;
      }
      const range = document.createRange();
      range.setStartBefore(all[startIdx]);
      range.setEndAfter(all[endIdx]);
      const holder = document.createElement('div');
      holder.appendChild(range.cloneContents());
      let endCue = null;
      if (pagedChunkToCue && Array.isArray(pagedChunkToCue)) {
        for (let i = endIdx; i < pagedChunkToCue.length; i++) {
          if (pagedChunkToCue[i] != null && pagedChunkToCue[i] >= 0) { endCue = pagedChunkToCue[i]; break; }
        }
        if (endCue == null) {
          for (let i = Math.min(endIdx, pagedChunkToCue.length - 1); i >= 0; i--) {
            if (pagedChunkToCue[i] != null && pagedChunkToCue[i] >= 0) { endCue = pagedChunkToCue[i]; break; }
          }
        }
      }
      return { html: holder.innerHTML, chunks, endCue, chars };
    } catch (e) { console.warn('[print] getReadingSegment failed:', e?.message || e); return null; }
  };
  // Externally callable from card / audio mode so the progress strip
  // tracks the current playhead even when the reader view is hidden.
  window.pagedUpdateProgressForCue = function (cueIdx) {
    try { updateProgress({ cueIdx }); } catch (_) {}
  };
  // Public hook so card-only mode (Anki deck loaded, no EPUB, no
  // audiobook) can still see the top-left "N / total" counter without
  // ever opening the reader. Without this the strip was created lazily
  // inside the first openView() call — so Anki-only users got NO strip
  // at all. This idempotently creates the strip DOM and triggers an
  // initial paint based on the current mode.
  window.pagedEnsureProgressStrip = function () {
    try {
      // CRITICAL: the strip's CSS (position:fixed, z-index:9001, top, left)
      // lives inside the paged-reader stylesheet that ensureView() injects.
      // When this hook is the FIRST entry into the paged reader (Anki-only
      // titles never call openView/ensureView), the stylesheet wasn't yet
      // in the DOM, so the bare <div> rendered inline with browser defaults
      // — visually nowhere. Inject the stylesheet first.
      ensureStylesheet();
      ensureProgressStrip();
      updateProgress();
    } catch (_) {}
  };

  // Wait for the vertical-rl layout to settle. iOS WKWebView frequently
  // needs more than the canonical "2 RAFs" before innerEl has a real
  // scrollWidth — especially for big EPUBs with many sections. Polls
  // until scrollWidth exceeds clientWidth (i.e. content has overflowed
  // horizontally as expected) or the timeout elapses.
  async function _waitForPagedLayout(maxMs) {
    const start = Date.now();
    while (Date.now() - start < (maxMs || 2000)) {
      if (scrollEl && innerEl &&
          scrollEl.scrollWidth > scrollEl.clientWidth + 10) {
        return true;
      }
      await new Promise(r => requestAnimationFrame(r));
    }
    return false;
  }

  // Silently load + lay out + center the reader at app boot, while the
  // user is still in card mode. The "blank reader on first switch"
  // symptom traces back to: chunks land in DOM, but layout hasn't
  // settled when openView's setTimeout fires recompute/centerOnActiveCard
  // — so scrollLeft ends up at a position that points at empty space.
  // Playing a card through reliably fixed it because the audio cue
  // events kept re-triggering scroll long after layout had stabilized.
  // The prewarm does the same work up front: visibility:hidden + no
  // pointer events while we mount, lay out, recompute, and position.
  // User stays in card mode the whole time.
  // Override the legacy reading-mode.js's prewarmReader so the existing
  // app.js call sites (autoRestoreFromTitles) trigger the paged reader's
  // silent layout-warm instead of the now-deprecated legacy parser.
  // Defer the override until the IIFE finishes — at module-load time the
  // legacy prewarmReader hasn't been assigned yet (reading-mode.js runs
  // its IIFE, then this file's IIFE; both export window functions during
  // their respective inits).
  setTimeout(() => {
    if (typeof window.pagedPrewarm === 'function') {
      window.prewarmReader = window.pagedPrewarm;
      log('window.prewarmReader → pagedPrewarm');
    }
  }, 0);

  window.pagedPrewarm = async function () {
    if (window._pagedPrewarmInFlight || window._pagedPrewarmDone) return;
    // If we're ALREADY in read mode, openView owns the visible load. Prewarm
    // would set visibility:hidden on the live reader AND kick a second
    // concurrent EPUB load — that's the black-screen-on-open-to-read race.
    // Skip; openView handles the load + paint. (Prewarm is only useful to
    // preload while in another mode for a later switch into read.)
    if (document.body.classList.contains('mode-read')) return;
    window._pagedPrewarmInFlight = true;
    try {
      // Launch into AUDIO: laying out a whole book blocks the page, so the
      // audio and its first subtitle go first. Bounded, and skipped if the
      // user goes to READ meanwhile (openView loads the book itself).
      if (window._bootAudioFirst) {
        await Promise.race([window._bootAudioFirst, new Promise(r => setTimeout(r, 5000))]);
        window._bootAudioFirst = null;
        if (document.body.classList.contains('mode-read')) return;
      }
      window.bootMark?.('prewarm');
      ensureView();
      // Render-but-don't-paint: visibility:hidden so layout computes,
      // pointer-events:none so any touch the user makes goes straight
      // through to whatever's behind. Stays "display:flex" the whole
      // time so we don't trigger another layout pass on the way out.
      const prevDisplay    = viewEl.style.display;
      const prevVisibility = viewEl.style.visibility;
      const prevPointer    = viewEl.style.pointerEvents;
      viewEl.style.visibility = 'hidden';
      viewEl.style.pointerEvents = 'none';
      viewEl.style.display = 'flex';
      try {
        const loaded = await tryLoadFromActiveTitle();
        if (document.body.classList.contains('mode-read')) {
          // The user switched INTO read while we were loading — openView now
          // owns the live view (its own load + entry scroll). Don't run our
          // center/recompute too: two concurrent entry scrolls fight and land
          // the reader off-position. Yield; the finally leaves it revealed.
          log('prewarm: entered read mid-load — yielding to openView');
        } else if (innerEl.querySelector('.reading-chunk')) {
          // Wait for vertical-rl layout to materialize. Without this,
          // recompute reads scrollWidth=0 and centerOnActiveCard does
          // nothing useful.
          await _waitForPagedLayout(2500);
          recompute();
          centerOnActiveCard();
          try { await loadAudiobookCues(); } catch (_) {}
          try { attachBgListener(); } catch (_) {}
          // Persist the centered position so the FIRST visible openView
          // restores it deterministically. ONLY for card-bearing titles —
          // for EPUB-only there's no card, so scrollLeft here may still be the
          // snapped-to-0 value (centerOnActiveCard → restoreReadScrollIfNoCard
          // re-applies the real position asynchronously); saving now would
          // clobber the user's saved spot back to 0.
          try {
            if (currentName && Array.isArray(window.allNotes) && window.allNotes.length) {
              setPref(KEY_LAST_SCROLL_PREFIX + currentName, scrollEl.scrollLeft);
            }
          } catch (_) {}
          log('prewarm complete (chunks=' + chunks.length + ' scrollLeft=' + scrollEl.scrollLeft + ')');
        } else {
          log('prewarm: no chunks after tryLoadFromActiveTitle (no EPUB attached?)');
        }
      } finally {
        // If the user switched INTO read mode while this prewarm was loading,
        // openView already revealed the live reader (visibility:visible). Do
        // NOT restore the stale "hidden" we captured before — that would yank
        // the now-live reader back, and the 800ms DOM-resync would read the
        // hidden view as 'card' and dump the user out of read at the last
        // second. Only restore the hidden state if we're still in another mode.
        if (!document.body.classList.contains('mode-read')) {
          viewEl.style.display = prevDisplay || 'flex';
          viewEl.style.visibility = prevVisibility || 'hidden';
          viewEl.style.pointerEvents = prevPointer || '';
        }
      }
      window._pagedPrewarmDone = true;
      window.bootMark?.('warmed');
    } catch (e) {
      log('prewarm error:', e?.message || e);
    } finally {
      window._pagedPrewarmInFlight = false;
    }
  };

  // caretRangeFromPoint snaps to the nearest character BOUNDARY (the gap between
  // glyphs), so a tap past a glyph's midpoint returns the NEXT boundary — which
  // would start the word one character too far IN THE READING DIRECTION ("misses
  // the first letter"; device-dependent because Android WebViews round
  // differently; direction-dependent: users had to tap higher in tategaki / left
  // in yokogaki to compensate). Refine the caret offset to the character whose
  // ACTUAL glyph box contains the tap, so it's correct in both writing modes and
  // on every device. Only ever corrects toward the char under the finger (or
  // no-ops where the caret was already right) — never regresses a working tap.
  function refineCharOffset(node, offset, x, y) {
    try {
      const len = node.nodeValue ? node.nodeValue.length : 0;
      const hit = (s, e) => {
        if (s < 0 || e > len || s >= e) return false;
        const r = document.createRange();
        r.setStart(node, s); r.setEnd(node, e);
        const rects = r.getClientRects();
        for (let i = 0; i < rects.length; i++) {
          const rc = rects[i];
          if (x >= rc.left - 0.5 && x <= rc.right + 0.5 &&
              y >= rc.top - 0.5 && y <= rc.bottom + 0.5) return true;
        }
        return false;
      };
      if (hit(offset, offset + 1)) return offset;       // tap is over the char at the caret → keep
      if (hit(offset - 1, offset)) return offset - 1;   // tap is over the PREVIOUS char (boundary snapped forward)
    } catch (_) {}
    return offset;                                       // gap/edge → trust the caret unchanged
  }

  // ── iOS dict-highlight overlay rects ──
  // iOS WKWebView refuses to paint ::highlight backgrounds on ruby BASE text
  // entirely — even single-node ranges fully inside the base text node — so a
  // furigana word showed NO highlight at all on iOS. Paint the word with
  // fixed-position overlay rects taken from the BASE glyph geometry instead
  // (no DOM mutation inside the reader content, so the vertical-rl WKWebView
  // relayout crash class isn't touched). Bonus: glyph rects exclude the
  // furigana lane, so the box hugs the character column instead of bleeding
  // to its right. Cleared with the shared highlight and on the first scroll
  // (the rects are viewport-fixed).
  let _dictHlOverlays = [];
  function _clearDictHlOverlays() {
    for (const d of _dictHlOverlays) { try { d.remove(); } catch (_) {} }
    _dictHlOverlays = [];
  }
  function _paintDictHlOverlays(ranges) {
    _clearDictHlOverlays();
    let color = 'rgba(76,175,80,0.45)';
    try {
      const ac = getComputedStyle(document.body).getPropertyValue('--accent-read').trim();
      if (ac) color = `color-mix(in srgb, ${ac} 45%, transparent)`;
    } catch (_) {}
    const boxes = [];
    const paint = (l, t, w, h, kind) => {
      if (w < 0.5 || h < 0.5) return;
      boxes.push({ l, t, w, h, kind });
    };
    for (const rg of ranges) {
      // Ranges are single-text-node by construction (see paintFn). For a node
      // INSIDE a ruby base, never trust Range.getClientRects(): device
      // WKWebView returns the ANNOTATION lane's geometry for base-text ranges
      // (the box landed on the furigana and skipped the kanji — the "leading
      // kanji not highlighted / highlight covers the furigana" screenshots).
      // Build the box from ELEMENT geometry instead: the <ruby>/<rb> bounding
      // rect spans exactly the base lane (both engines keep the rt box
      // OUTSIDE it — probe 2026-06-09), sliced along the line axis
      // proportionally by character. CJK base glyphs advance uniformly, so
      // the proportional slice is exact for the kanji words this matters for.
      const node = rg.startContainer;
      let ruby = null;
      try { if (node?.nodeType === 3) ruby = node.parentElement?.closest('ruby'); } catch (_) {}
      if (ruby && innerEl && innerEl.contains(ruby)) {
        const anchorEl = (node.parentElement && node.parentElement.tagName === 'RB')
          ? node.parentElement : ruby;
        let er; try { er = anchorEl.getBoundingClientRect(); } catch (_) { continue; }
        if (!er || er.width < 2 || er.height < 1) continue;
        // Flatten the anchor's BASE text (rt/rp excluded) to locate this
        // node's char span within the element's inline extent.
        let total = 0, before = 0, seen = false;
        const tw = document.createTreeWalker(anchorEl, NodeFilter.SHOW_TEXT, {
          acceptNode(n) {
            let q = n.parentNode;
            while (q && q !== anchorEl) {
              if (q.tagName === 'RT' || q.tagName === 'RP') return NodeFilter.FILTER_REJECT;
              q = q.parentNode;
            }
            return NodeFilter.FILTER_ACCEPT;
          }
        });
        let n2;
        while ((n2 = tw.nextNode())) {
          if (n2 === node) seen = true;
          if (!seen) before += n2.nodeValue.length;
          total += n2.nodeValue.length;
        }
        if (!total || !seen) continue;
        const f0 = (before + rg.startOffset) / total;
        const f1 = (before + rg.endOffset) / total;
        paint(er.left, er.top + er.height * f0, er.width, er.height * (f1 - f0), 'ruby');
      } else {
        let rects; try { rects = rg.getClientRects(); } catch (_) { continue; }
        for (const rc of rects) paint(rc.left, rc.top, rc.width, rc.height, 'plain');
      }
    }
    // A ruby slot box includes WebKit's base-spreading slack (annotation
    // longer than base spreads the base chars over the annotation's extent),
    // so it can run a few px into the NEXT segment's box in the same column —
    // a darker double-tint band at 2×45% alpha. Clip each ruby box against
    // the following box's start. Subranges come in document order = top to
    // bottom along the vertical line.
    for (let i = 0; i + 1 < boxes.length; i++) {
      const a = boxes[i], b = boxes[i + 1];
      const sameCol = a.l < b.l + b.w - 1 && a.l + a.w > b.l + 1;
      if (a.kind === 'ruby' && sameCol && b.t < a.t + a.h && b.t > a.t) a.h = b.t - a.t;
    }
    // Bridge the whitespace seams: this EPUB class separates the ruby pairs
    // of one word with real whitespace nodes, so a word's boxes come out as
    // per-character islands with visible gaps (磨|って, 油|淋|鶏). Merge
    // consecutive boxes sharing a column (vertical text) or a row
    // (horizontal) when the gap between them is under ~a fraction of a char,
    // so the word reads as ONE continuous highlight. Boxes arrive in
    // document order, so only neighbor-merging is needed; a column/line
    // break never merges (different column ⇒ sameCol false).
    const merged = [];
    for (const bx of boxes) {
      if (bx.w < 0.5 || bx.h < 0.5) continue;
      const a = merged[merged.length - 1];
      if (a) {
        const sameCol = a.l < bx.l + bx.w - 1 && a.l + a.w > bx.l + 1;
        const colGap = bx.t - (a.t + a.h);
        const sameRow = a.t < bx.t + bx.h - 1 && a.t + a.h > bx.t + 1;
        const rowGap = bx.l - (a.l + a.w);
        if (sameCol && colGap >= -1 && colGap <= Math.max(12, Math.min(a.w, bx.w) * 0.8)) {
          const l = Math.min(a.l, bx.l), r = Math.max(a.l + a.w, bx.l + bx.w);
          a.l = l; a.w = r - l;
          a.h = Math.max(a.t + a.h, bx.t + bx.h) - a.t;
          continue;
        }
        if (sameRow && rowGap >= -1 && rowGap <= Math.max(12, Math.min(a.h, bx.h) * 0.8)) {
          const t = Math.min(a.t, bx.t), btm = Math.max(a.t + a.h, bx.t + bx.h);
          a.t = t; a.h = btm - t;
          a.w = Math.max(a.l + a.w, bx.l + bx.w) - a.l;
          continue;
        }
      }
      merged.push(bx);
    }
    for (const bx of merged) {
      if (bx.w < 0.5 || bx.h < 0.5) continue;
      const d = document.createElement('div');
      d.style.cssText = `position:fixed;left:${bx.l}px;top:${bx.t}px;width:${bx.w}px;height:${bx.h}px;` +
        `background:${color};border-radius:2px;pointer-events:none;z-index:2600;`;
      // Parent INSIDE the reader view, like the edge masks: as a body child
      // these sat in the root stacking context BELOW the opaque reader
      // (z 2600 vs viewEl's 2800) and were completely invisible — the green
      // the user did see on iOS was the ::highlight painting kana+rt but not
      // the ruby base. Inside viewEl they paint above the content, below the
      // edge masks (2700), and inherit visibility:hidden when the reader
      // hides (no stale boxes over other modes). position:fixed keeps
      // viewport anchoring because viewEl never carries a transform.
      (viewEl || document.body).appendChild(d);
      _dictHlOverlays.push(d);
    }
    // Clear alongside the shared dict highlight (popup close etc.) and on the
    // first scroll. Wrapped lazily because reading-mode.js defines the global.
    if (!window._dictHlClearWrapped && typeof window._clearReaderDictHighlight === 'function') {
      window._dictHlClearWrapped = true;
      const orig = window._clearReaderDictHighlight;
      window._clearReaderDictHighlight = function () {
        _clearDictHlOverlays();
        try { return orig.apply(this, arguments); } catch (_) {}
      };
    }
    if (scrollEl && !scrollEl._dictHlScrollWired) {
      scrollEl._dictHlScrollWired = true;
      scrollEl.addEventListener('scroll', _clearDictHlOverlays, { passive: true });
    }
  }

  // Dict lookup via caretRangeFromPoint + CSS Custom Highlight API. No
  // DOM mutation, no scroll-state corruption.
  async function lookupAt(x, y) {
    if (typeof window.performDictLookupAtPosition !== 'function') {
      log('performDictLookupAtPosition missing');
      return;
    }
    let caret = document.caretRangeFromPoint?.(x, y) ||
                document.caretPositionFromPoint?.(x, y);
    if (!caret) return;
    let node = caret.startContainer || caret.offsetNode;
    let offset = (caret.startContainer ? caret.startOffset : caret.offset) | 0;
    if (!node) return;
    if (node.nodeType !== 3) {
      const tw = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      const t = tw.nextNode();
      if (t) { node = t; offset = 0; } else return;
    }
    if (!innerEl.contains(node)) return;
    // Correct the half-character boundary snap so the word starts on the glyph
    // actually under the finger (the "misses the first letter" fix).
    offset = refineCharOffset(node, offset, x, y);
    return lookupFromNode(node, offset, x, y);
  }

  // Geometry-first tap resolution over an rt-filtered text-node list: returns
  // the flat index of the character whose rendered box contains (x,y), or -1.
  // See the RUBY-SAFE comment at the call site in lookupFromNode.
  function _charIndexAtPointIn(textNodes, x, y) {
    // BEST candidate across ALL nodes, chosen by distance from the char box's
    // centre to the tap — NOT first-hit-in-document-order: a whitespace/newline
    // sliver just before a ruby sits flush against the base glyph, and taking
    // the first containing box selected that sliver instead of the kanji (the
    // "only the space before the furigana word is selectable" bug). Whitespace
    // never wins; ruby competes with element-box geometry like everything else.
    const within = (r, sl) => r && r.width > 0.5 && r.height > 0.5 &&
      x >= r.left - sl && x <= r.right + sl && y >= r.top - sl && y <= r.bottom + sl;
    const d2 = (r) => {
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      return (x - cx) * (x - cx) + (y - cy) * (y - cy);
    };
    let best = -1, bestD = Infinity;
    let acc = 0;
    try {
      for (const tn of textNodes) {
        const len = tn.nodeValue.length;
        let ruby = null, p = tn.parentNode;
        while (p && p.nodeType === 1) {
          if (p.tagName === 'RUBY') { ruby = p; break; }
          if (p.classList && p.classList.contains('reading-chunk')) break;
          p = p.parentNode;
        }
        if (ruby) {
          // Base text inside ruby: Range rects lie (annotation-lane geometry);
          // slice the host ELEMENT's box proportionally along the reading axis.
          const host = (tn.parentElement && tn.parentElement.tagName === 'RB') ? tn.parentElement : ruby;
          const r = host.getBoundingClientRect();
          if (within(r, 3)) {
            let vertical = false;
            try { vertical = /vertical/.test(getComputedStyle(host).writingMode || ''); } catch (_) { vertical = r.height > r.width; }
            const frac = vertical ? (y - r.top) / Math.max(1, r.height) : (x - r.left) / Math.max(1, r.width);
            let i = Math.max(0, Math.min(len - 1, Math.floor(frac * len)));
            while (i < len && /\s/.test(tn.nodeValue[i])) i++;
            if (i < len) {
              // Distance measured against the char's own slice of the box so a
              // multi-char base competes fairly with neighbouring plain text.
              const sl = vertical
                ? { left: r.left, width: r.width, top: r.top + (i / len) * r.height, height: r.height / len }
                : { left: r.left + (i / len) * r.width, width: r.width / len, top: r.top, height: r.height };
              const dd = d2(sl);
              if (dd < bestD) { bestD = dd; best = acc + i; }
            }
          }
        } else {
          const rng = document.createRange();
          rng.selectNodeContents(tn);
          let nodeHit = false;
          for (const r of rng.getClientRects()) { if (within(r, 4)) { nodeHit = true; break; } }
          if (nodeHit) {
            for (let i = 0; i < len; i++) {
              if (/\s/.test(tn.nodeValue[i])) continue;   // whitespace never wins a tap
              rng.setStart(tn, i); rng.setEnd(tn, i + 1);
              for (const r of rng.getClientRects()) {
                if (!within(r, 2)) continue;
                const dd = d2(r);
                if (dd < bestD) { bestD = dd; best = acc + i; }
              }
            }
          }
        }
        acc += len;
      }
    } catch (_) {}
    return best;
  }

  // Direct-entry lookup: the Vision word overlays already know EXACTLY which
  // text node + offset their word starts at — no caret round-trip, no
  // half-character snap, no rt mis-resolution. lookupAt feeds into this after
  // its coordinate resolution; x/y are optional (used only to project an rt
  // hit onto the base text).
  async function lookupFromNode(node, offset, x, y) {
    // Walk up to nearest reading-chunk (or block-level ancestor).
    let cur = node.parentNode, chunk = null;
    while (cur && cur !== innerEl) {
      if (cur.classList?.contains('reading-chunk')) { chunk = cur; break; }
      cur = cur.parentNode;
    }
    if (!chunk) {
      cur = node.parentNode;
      while (cur && cur !== innerEl &&
             cur.tagName !== 'P' && cur.tagName !== 'DIV') {
        cur = cur.parentNode;
      }
      chunk = (cur && cur !== innerEl) ? cur : node.parentNode;
      // Never let the "chunk" be the ruby itself — its flat text would be the
      // 1-2 base chars and every lookup degenerates to a single character.
      while (chunk && chunk !== innerEl && /^(RUBY|RB|RT|RP)$/.test(chunk.tagName || '')) chunk = chunk.parentNode;
    }
    if (!chunk) return;
    // Tap resolved INSIDE the furigana (rt): remap to the ruby BASE instead of
    // aborting. iOS WKWebView routinely resolves caretRangeFromPoint to the rt
    // text node when a kanji carries ruby — the old early-return made every
    // kanji-with-furigana word un-look-uppable there (and the fallback path
    // then looked up / highlighted the READING text instead of the kanji).
    let p = node.parentNode, _hitRt = false;
    while (p && p !== chunk) {
      if (p.tagName === 'RT' || p.tagName === 'RP') { _hitRt = true; break; }
      p = p.parentNode;
    }
    if (_hitRt) {
      const ruby = p.closest('ruby');
      let base = null;
      if (ruby) {
        const tw2 = document.createTreeWalker(ruby, NodeFilter.SHOW_TEXT, {
          acceptNode(n2) {
            let q = n2.parentNode;
            while (q && q !== ruby) {
              if (q.tagName === 'RT' || q.tagName === 'RP') return NodeFilter.FILTER_REJECT;
              q = q.parentNode;
            }
            return (n2.nodeValue && n2.nodeValue.trim()) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
          }
        });
        base = tw2.nextNode();
      }
      if (!base) return;
      // Project the tap onto the base text along the READING axis — in
      // vertical-rl characters advance along Y and the rt sits BESIDE its
      // base at the same Y — so tapping the 2nd kanji's furigana starts the
      // word at the 2nd kanji. Walk ALL base text nodes (a ruby can hold
      // several, e.g. interleaved per-kanji bases), defaulting to the first.
      node = base; offset = 0;
      if (Number.isFinite(y)) {
        try {
          const r2 = document.createRange();
          let bn = base;
          outer: do {
            for (let i = 0; i < bn.nodeValue.length; i++) {
              r2.setStart(bn, i); r2.setEnd(bn, i + 1);
              const rc = r2.getBoundingClientRect();
              if (rc.height > 0 && y >= rc.top - 1 && y <= rc.bottom + 1) {
                node = bn; offset = i; break outer;
              }
            }
          } while ((bn = tw2.nextNode()));
        } catch (_) {}
      }
    }
    // Flatten chunk text (skip rt/rp), compute charIndex.
    const textNodes = [];
    let flatText = '';
    const walker = document.createTreeWalker(chunk, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        let pp = n.parentNode;
        while (pp && pp !== chunk) {
          if (pp.tagName === 'RT' || pp.tagName === 'RP') return NodeFilter.FILTER_REJECT;
          pp = pp.parentNode;
        }
        return n.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    let nn;
    while ((nn = walker.nextNode())) { textNodes.push(nn); flatText += nn.nodeValue; }
    if (!textNodes.length) return;
    let acc = 0, charIndex = -1;
    for (const tn of textNodes) {
      if (tn === node) { charIndex = acc + offset; break; }
      acc += tn.nodeValue.length;
    }
    if (charIndex < 0 || charIndex >= flatText.length) charIndex = 0;
    // RUBY-SAFE RESOLUTION: trust GEOMETRY over the caret. caretRangeFromPoint
    // snaps a tap on a ruby base to the FOLLOWING text node (the </ruby> edge
    // and the okurigana's offset 0 are the same caret position), and
    // refineCharOffset can't step back across the node boundary — so lookups
    // on furigana words started mid-word and degenerated to one character.
    // Find the char whose box actually contains the tap: per-char Range rects
    // for plain text; ELEMENT rects sliced proportionally inside ruby (device
    // WKWebView returns the annotation lane's geometry for base-text Ranges —
    // same fact _paintDictHlOverlays already works around). Falls back to the
    // caret result when nothing contains the point (tap between lines).
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const gi = _charIndexAtPointIn(textNodes, x, y);
      if (gi >= 0 && gi < flatText.length) charIndex = gi;
    }
    // Never start a lookup on whitespace (pretty-printed EPUBs keep newlines
    // and indents inside paragraph text) — step to the next real character.
    while (charIndex < flatText.length - 1 && /\s/.test(flatText[charIndex])) charIndex++;
    // WHITESPACE-FREE LOOKUP SPACE. This EPUB class puts every <ruby> on its
    // own source line, so real "\n" text nodes sit BETWEEN the base chars of
    // one word (疎\nい, 油\n淋\n鶏) — every multi-char surface the deinflector
    // tried contained whitespace and nothing but single characters ever
    // matched. Strip whitespace for the dictionary, keep an index map back to
    // raw flat space so the highlight lands on the real DOM ranges.
    const sIdx = [];                                   // stripped idx → raw idx
    const r2s = new Array(flatText.length).fill(-1);   // raw idx → stripped idx
    let stripped = '';
    for (let k = 0; k < flatText.length; k++) {
      if (/\s/.test(flatText[k])) continue;
      r2s[k] = stripped.length;
      sIdx.push(k);
      stripped += flatText[k];
    }
    const sChar = (r2s[charIndex] >= 0) ? r2s[charIndex] : 0;

    // Bind window.lookupContext to the cue containing the tapped position
    // BEFORE handing off to performDictLookupAtPosition — the dict popup's
    // "+ Anki" button reads from this. We want the SENTENCE field on the
    // resulting Anki card to be the sentence the tapped word lives in,
    // not the currently-playing cue or the legacy reader's stale state.
    // Audio fields follow the same cue so they always match the sentence.
    bindCueLookupContext(chunk, flatText, charIndex);

    // Stash the chunk DOM node so positionDictPopup can fall back to
    // its bounding rect when Range-based lookup fails on iOS WKWebView.
    try { window._dictLookupChunk = chunk; } catch (_) {}

    // paintFn receives STRIPPED-space indices (the dict ran on `stripped`);
    // convert back to raw flat space before mapping onto the text nodes.
    const paintFn = (_ch, tns, startS, lenS) => {
      if (!window.CSS?.highlights || typeof Highlight === 'undefined') return;
      if (!sIdx.length || lenS < 1) return;
      const _s0 = Math.max(0, Math.min(sIdx.length - 1, startS));
      const _e0 = Math.max(_s0, Math.min(sIdx.length - 1, startS + lenS - 1));
      const start = sIdx[_s0];
      const len = (sIdx[_e0] + 1) - start;
      let a = 0, sNode = null, sOff = 0, eNode = null, eOff = 0;
      const end = start + len;
      for (const t of tns) {
        const next = a + t.nodeValue.length;
        if (sNode === null && start < next) { sNode = t; sOff = start - a; }
        if (end <= next) { eNode = t; eOff = end - a; break; }
        a = next;
      }
      if (!sNode) return;
      if (!eNode) { eNode = tns[tns.length - 1]; eOff = eNode.nodeValue.length; }
      try {
        // Mutate-in-place: reuse one Highlight via clear()+add(). With
        // `new Highlight(r)` + set(), iOS WKWebView in vertical-rl leaks
        // ghost paints from the previous range until the next layout
        // pass — same bug class as the cue-active highlight. Forcing
        // a layout read after add() flushes the invalidation.
        //
        // Paint PER-TEXT-NODE ranges, not one spanning Range: a word with
        // furigana is typically several sibling <ruby> elements, and a range
        // CROSSING ruby boundaries paints wrongly — WebKit lands the fill on
        // the furigana instead of the kanji base; Chromium drags the
        // decoration across the rt line too. Single-node ranges never cross
        // an element boundary, so both engines paint exactly the base text.
        if (!window._dictLookupHl) window._dictLookupHl = new Highlight();
        window._dictLookupHl.clear();
        const subs = [];
        let a2 = 0;
        for (const t of tns) {
          const next = a2 + t.nodeValue.length;
          const s2 = Math.max(start, a2), e2 = Math.min(end, next);
          if (s2 < e2 && !/^\s+$/.test(t.nodeValue.slice(s2 - a2, e2 - a2))) {
            const sub = new Range();
            sub.setStart(t, s2 - a2);
            sub.setEnd(t, e2 - a2);
            window._dictLookupHl.add(sub);
            subs.push(sub);
          }
          a2 = next;
          if (next >= end) break;
        }
        // WKWebView (iOS AND the macOS shell — same WebKit engine, same bug):
        // ::highlight backgrounds never reach ruby BASE text, so the box
        // skipped the kanji — paint overlay rects from element geometry
        // instead (see _paintDictHlOverlays). Overlays REPLACE the
        // ::highlight fill there (not supplement it): the ::highlight would
        // still tint the plain-kana segments, leaving the word two different
        // shades of green (double paint on kana, single on kanji). Android
        // keeps the native ::highlight path unchanged.
        if (window.Capacitor?.getPlatform?.() === 'ios' || window.KADOKI_MAC) {
          try { _paintDictHlOverlays(subs); } catch (_) {}
        } else {
          CSS.highlights.set('reader-dict-lookup', window._dictLookupHl);
        }
        // Full spanning Range kept ONLY for the popup positioner below.
        const r = new Range();
        r.setStart(sNode, sOff);
        r.setEnd(eNode, Math.min(eOff, eNode.nodeValue.length));
        // Stash the Range itself so the dict popup positioner can
        // read its bounding rect directly — iterating a Highlight
        // object on iOS WKWebView is unreliable across versions, so
        // we cache the source Range globally and the positioner
        // reads from here first.
        window._dictLookupRange = r;
        if (scrollEl) void scrollEl.offsetWidth;
      } catch (e) {}
    };

    try {
      await window.performDictLookupAtPosition(chunk, textNodes, stripped, sChar, paintFn);
    } catch (e) { log('lookup error:', e.message); }
  }

  async function pickEpub() {
    try {
      if (!window.Capacitor?.Plugins?.FileAccess?.pickFileWithUri) {
        alert('FileAccess plugin not available — install / rebuild');
        return;
      }
      const r = await window.Capacitor.Plugins.FileAccess.pickFileWithUri({
        mime: 'application/epub+zip,*/*'
      });
      if (!r?.uri) return;
      await loadEpubFromUri(r.uri, r.name || 'book.epub');
    } catch (e) { log('pickEpub error:', e.message); }
  }

  // Plain-text book → reader HTML. Each non-blank line becomes a paragraph
  // (chunk). Aozora-Bunko ruby (漢字《かんじ》 or ｜base《reading》) is converted
  // to <ruby>, and ［＃…］ editor annotations are stripped. A plain .txt with no
  // Aozora markup just gets one <p> per line.
  function _txtToReaderHtml(text) {
    const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const lines = String(text || '').replace(/﻿/g, '').replace(/\r\n?/g, '\n').split('\n');
    const ps = [];
    for (let line of lines) {
      line = line.replace(/［＃[^］]*］/g, '');     // strip Aozora annotations
      const t = line.trim();
      if (!t) continue;
      let h = esc(t);
      // Aozora furigana: explicit ｜base《reading》 first, then bare 漢字《reading》.
      h = h.replace(/｜([^《》｜\n]+)《([^《》\n]+)》/g, '<ruby>$1<rt>$2</rt></ruby>');
      h = h.replace(/([一-鿿々〆ヶ々]+)《([^《》\n]+)》/g, '<ruby>$1<rt>$2</rt></ruby>');
      ps.push('<p>' + h + '</p>');
    }
    if (!ps.length) ps.push('<p style="color:#888;text-align:center;margin-top:30vh;">(empty text file)</p>');
    return ps.join('\n');
  }

  // Tag LINE ART (and scanned text pages) so the "Invert B&W images"
  // appearance toggle can flip them for dark mode — but NOT grayscale
  // photos/shaded illustrations, which look like film negatives inverted
  // (user request 2026-06-10). Line art is BIMODAL: bright paper dominates,
  // real dark strokes exist, and midtones are rare; grayscale art is
  // midtone-heavy. Sampling is nearest-neighbor (imageSmoothingEnabled =
  // false) — smooth downscaling AVERAGES strokes into midtones and would
  // make line art read as grayscale. Color (>2% saturated pixels) never
  // inverts. Black strokes on a TRANSPARENT background (gaiji, decorations)
  // are near-invisible on the dark page, so they invert too. Verified on a
  // WebKit+Blink test matrix: line art / text scan / transparent ink /
  // manga halftone → invert; gray gradient / shaded illustration / color /
  // white-on-dark art → skip. Object URLs are same-origin (no canvas taint).
  function _tagBwImage(im) {
    try {
      if (!im || !im.naturalWidth) return;
      const S = 48;
      const c = document.createElement('canvas');
      c.width = c.height = S;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.imageSmoothingEnabled = false;
      x.drawImage(im, 0, 0, S, S);
      const d = x.getImageData(0, 0, S, S).data;
      let opaque = 0, trans = 0, colorful = 0, dark = 0, mid = 0, bright = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 16) { trans++; continue; }
        opaque++;
        const r = d[i], g = d[i + 1], b = d[i + 2];
        if (Math.max(r, g, b) - Math.min(r, g, b) > 32) colorful++;
        const lum = (r + g + b) / 3;
        if (lum < 60) dark++; else if (lum > 195) bright++; else mid++;
      }
      const total = opaque + trans;
      if (!opaque || colorful / opaque >= 0.02) return;
      const isLineArt = (trans / total > 0.3)
        ? dark / opaque > 0.6                                   // ink on transparent
        : bright / opaque >= 0.5 && dark / opaque >= 0.003 && mid / opaque <= 0.22;
      if (isLineArt) im.classList.add('kadoki-bw');
    } catch (_) {}
  }

  // Object URLs for images extracted from the current EPUB — revoked on the
  // next book load so a long session of book switches can't leak image memory.
  let _epubImgUrls = [];
  function _revokeEpubImages() {
    for (const u of _epubImgUrls) { try { URL.revokeObjectURL(u); } catch (_) {} }
    _epubImgUrls = [];
  }

  // ── Image lightbox ──
  // Double-tap an EPUB image → fullscreen viewer: pinch to zoom (1–5×), drag
  // to pan while zoomed, double-tap inside toggles 1×↔2.5×, ✕ or a backdrop
  // tap closes. The overlay consumes ALL touches, so page-turn / physics /
  // chrome-toggle gestures can never fire beneath it.
  function _openImageLightbox(src, invert) {
    if (!src || document.getElementById('pagedImageLightbox')) return;
    const ov = document.createElement('div');
    ov.id = 'pagedImageLightbox';
    ov.classList.add('kai-modal');
    ov.style.cssText = 'position:fixed;inset:0;z-index:13000;background:rgba(0,0,0,0.96);' +
      'display:flex;align-items:center;justify-content:center;touch-action:none;';
    const img = document.createElement('img');
    img.src = src;
    img.style.cssText = 'max-width:100vw;max-height:100vh;will-change:transform;' +
      'pointer-events:none;user-select:none;-webkit-user-select:none;';
    const x = document.createElement('div');
    x.textContent = '✕';
    x.style.cssText = 'position:fixed;top:calc(env(safe-area-inset-top,0px) + 10px);right:14px;' +
      'font-size:1.5rem;color:#ddd;padding:8px 14px;';
    // Manual INVERT toggle — the auto-classifier only flips clear line art,
    // so grayscale/color images can still be inverted by hand here. Initial
    // state carries the reader's inversion in (a flipped page must not flash
    // back to blinding white when zoomed). Viewer-local: it never changes
    // the inline image or the preference.
    const inv = document.createElement('div');
    inv.textContent = '◑ ' + (window.i18n ? window.i18n.t('ap.invert', 'Invert') : 'Invert');
    inv.style.cssText = 'position:fixed;top:calc(env(safe-area-inset-top,0px) + 12px);left:14px;' +
      'font:600 13px var(--font-sans,system-ui);color:#ddd;padding:9px 14px;' +
      'border:1px solid #555;border-radius:999px;background:rgba(20,20,20,.75);';
    let inverted = !!invert;
    const applyInv = () => {
      img.style.filter = inverted ? 'invert(1)' : '';
      inv.style.color = inverted ? '#bfe8c2' : '#ddd';
      inv.style.borderColor = inverted ? 'var(--accent-read, #4caf50)' : '#555';
    };
    applyInv();
    inv.addEventListener('click', () => { inverted = !inverted; applyInv(); }); // mouse / pointer fallback
    ov.appendChild(img); ov.appendChild(x); ov.appendChild(inv);
    document.body.appendChild(ov);

    let scale = 1, tx = 0, ty = 0;
    const apply = () => { img.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`; };
    const close = () => { try { ov.remove(); } catch (_) {} };
    x.addEventListener('click', close);   // mouse / pointer fallback

    let mode = null;                       // 'pan' | 'pinch'
    let sx = 0, sy = 0, stx = 0, sty = 0;  // pan start
    let d0 = 0, s0 = 1;                    // pinch start
    let tapAt = 0, tapMoved = false, closeTimer = null;
    const dist = (e) => Math.hypot(e.touches[0].clientX - e.touches[1].clientX,
                                   e.touches[0].clientY - e.touches[1].clientY);
    ov.addEventListener('touchstart', (e) => {
      e.preventDefault(); e.stopPropagation();
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      tapMoved = false;
      if (e.touches.length >= 2) { mode = 'pinch'; d0 = dist(e); s0 = scale; }
      else { mode = 'pan'; sx = e.touches[0].clientX; sy = e.touches[0].clientY; stx = tx; sty = ty; }
    }, { passive: false });
    ov.addEventListener('touchmove', (e) => {
      e.preventDefault(); e.stopPropagation();
      if (mode === 'pinch' && e.touches.length >= 2) {
        scale = Math.max(1, Math.min(5, s0 * (dist(e) / (d0 || 1))));
        if (scale === 1) { tx = 0; ty = 0; }
        apply(); tapMoved = true;
      } else if (mode === 'pan' && e.touches.length === 1) {
        const dx = e.touches[0].clientX - sx, dy = e.touches[0].clientY - sy;
        if (Math.abs(dx) + Math.abs(dy) > 6) tapMoved = true;
        if (scale > 1) { tx = stx + dx; ty = sty + dy; apply(); }
      }
    }, { passive: false });
    ov.addEventListener('touchend', (e) => {
      e.preventDefault(); e.stopPropagation();
      if (e.touches.length > 0) return;            // a finger is still down
      const wasPinch = mode === 'pinch';
      mode = null;
      if (wasPinch || tapMoved) return;
      if (e.target === x) { close(); return; }
      if (e.target === inv) { inverted = !inverted; applyInv(); return; }
      const now = Date.now();
      if (now - tapAt < 320) {                      // double-tap: toggle zoom
        tapAt = 0;
        if (scale > 1) { scale = 1; tx = 0; ty = 0; } else { scale = 2.5; }
        apply();
        return;
      }
      tapAt = now;
      // Single backdrop tap closes — deferred past the double-tap window so a
      // zoom toggle doesn't also close the viewer.
      closeTimer = setTimeout(() => { if (scale === 1) close(); }, 330);
    }, { passive: false });
  }
  window.openImageLightbox = _openImageLightbox;
  let _imgTapAt = 0, _imgTapEl = null;
  function _wireImageLightbox() {
    if (!innerEl || innerEl._imgLightboxWired) return;
    innerEl._imgLightboxWired = true;
    // Double-tap detection on reader images. Single taps keep their existing
    // meaning (chrome toggle); a double-tap toggles chrome twice (net no-op)
    // and opens the viewer.
    innerEl.addEventListener('touchend', (e) => {
      const t = e.target;
      if (!t || t.tagName !== 'IMG') { _imgTapEl = null; return; }
      // Never open mid-gesture: a drag that ends on an image is a page
      // turn/pan, not a tap — opening the viewer then would fight the
      // physics settle.
      if (physDragging) { _imgTapEl = null; return; }
      const now = Date.now();
      if (_imgTapEl === t && now - _imgTapAt < 350) {
        _imgTapEl = null;
        _openImageLightbox(t.currentSrc || t.src,
          t.classList.contains('kadoki-bw') && document.body.classList.contains('pref-read-invertbw-on'));
      } else { _imgTapEl = t; _imgTapAt = now; }
    }, { passive: true });
  }

  // own() — false once this load has been overtaken by another title's. Checked
  // after every wait, before anything shared is touched: a slow load used to
  // finish last and put its text on screen under the other title.
  async function loadEpubFromUri(uri, name, cachePath, own) {
    const _own = own || (() => true);
    const _tid = window._activeTitleId || null;
    try {
      ensureView();
      // Snapshot the OUTGOING book's freshest line FIRST — before any reset or
      // DOM swap — so a same-mode A→B title-open (which does NOT fire a
      // mode-change flush) still persists A's exact line under A's key.
      // currentName + chunks + the DOM all still reflect the outgoing book here.
      // Internally guarded (read-mode + view-visible + not-mid-restore), and a
      // no-op on the very first open when there is no outgoing book.
      try { _saveBookmarkNow(); } catch (_) {}
      // Reset per-book position state IMMEDIATELY — before any DOM swap — so
      // nothing reads a CROSS-BOOK stale bookmark index, or fires the prior
      // book's settle timer against this one (the title-flip place-loss). The
      // real value for THIS book is loaded from its pref further down.
      _bookmarkChunkIdx = -1;
      _bookmarkCueIdx = -1;
      _clearBookmarkTimer();
      // Reset the cue cursor + suppress scroll-saves for the WHOLE load: the
      // DOM collapse below fires scroll events whose 400ms debounced save
      // would otherwise persist the OUTGOING title's lastReadCueIdx (and a
      // collapsed ~0 scrollLeft) under the INCOMING title's keys. The restore
      // tail re-arms suppress and clears it after the position is applied.
      lastReadCueIdx = -1;
      suppressScrollSave = true;
      _revokeEpubImages();
      innerEl.innerHTML = `<p style="color:#888;text-align:center;margin-top:30vh;">Loading ${name}…</p>`;

      // Resolve a real cache file path. A NATIVE import gives a security-scoped
      // `uri` we must materialize; a SYNCED (Drive-downloaded) read source gives a
      // cache PATH directly (no uri). Prefer the uri; fall back to the cache copy if
      // the uri is dead. This is the lone read-loader that wasn't cachePath-aware,
      // which is why synced txt/epub titles rendered stale or stuck on "Loading…".
      let path = null;
      if (cachePath && window.rebaseContainerPath) {
        try { cachePath = (await window.rebaseContainerPath(cachePath)) || cachePath; } catch (_) {}
      }
      if (uri) {
        try { path = (await window.Capacitor.Plugins.FileAccess.materializeToCache({ uri })).path; }
        catch (e) { if (cachePath) path = cachePath; else throw e; }
      } else if (cachePath) {
        path = cachePath;
      } else {
        throw new Error('no read source');
      }
      if (!_own()) return false;
      const response = await fetch(window.Capacitor.convertFileSrc(path));
      if (!response.ok) throw new Error(`fetch ${response.status}`);
      // A plain-text book (.txt) is read directly into paragraphs; EPUBs are
      // unzipped + spine-walked. Detect by the attachment name / source extension.
      if (!_own()) return false;
      const _isTxt = /\.txt$/i.test(name || '') || /\.txt$/i.test(String(uri || cachePath || ''));
      let sectionCount = 0;
      const _aiSectionLabels = [];   // ai-chunks.js: per data-kadoki-section idx
      if (_isTxt) {
        const _txt = await response.text();
        if (!_own()) return false;
        innerEl.innerHTML = _txtToReaderHtml(_txt);
        sectionCount = 1;
        // ai-chunks.js section marker (attribute only — no layout/offset effect)
        try {
          const b = innerEl.querySelector('p, div, h1, h2, h3, h4, h5, h6');
          if (b) b.setAttribute('data-kadoki-section', '0');
          _aiSectionLabels.push(null);
        } catch (_) {}
      } else {
        const blob = await response.blob();
        // ── Reader-HTML cache ────────────────────────────────────────────────
        // Skip the unzip + spine-walk + per-section parse (the slow EPUB
        // "re-index" the user sees on every open) when this exact book was
        // rendered before. Keyed by titleId + blob size. ONLY image-free books
        // are cached: EPUB images are inlined as session-scoped blob: URLs that
        // die on reload, so a cached image book would show broken images — a
        // text-only JP novel (the common case) gets the full speedup, an
        // illustrated book just falls back to the normal parse. ──
        const _epubSig = 'epub|' + blob.size;
        const _readCacheKey = _tid ? ('READ_HTML_V1_' + _tid) : null;
        let _fromReadCache = false;
        if (_readCacheKey && window.blobStore?.get) {
          try {
            const raw = await window.blobStore.get(_readCacheKey);
            if (!_own()) return false;
            if (raw) {
              const obj = JSON.parse(raw);
              if (obj && obj.sig === _epubSig && typeof obj.html === 'string' && obj.html) {
                innerEl.innerHTML = obj.html;
                sectionCount = obj.sectionCount || 1;
                if (Array.isArray(obj.aiLabels)) { _aiSectionLabels.length = 0; obj.aiLabels.forEach(l => _aiSectionLabels.push(l)); }
                _fromReadCache = true;
              }
            }
          } catch (_) {}
        }
        if (!_own()) return false;
        if (!_fromReadCache) {
        const zip = await JSZip.loadAsync(blob);

        // Strip a UTF-8 BOM before XML parsing: JSZip's string decode keeps
        // it, and iOS WebKit treats content before <?xml as FATAL (parser-
        // error doc → "No OPF rootfile"), while Blink tolerates it — the
        // "works on Android, fails on iOS" epub bug.
        const _deBom = (s) => (s ? s.replace(/^\uFEFF+/, '') : s);
        const containerXml = _deBom(await zip.file('META-INF/container.xml')?.async('string'));
        if (!containerXml) throw new Error('Not a valid EPUB');
        const opfPath = new DOMParser()
          .parseFromString(containerXml, 'application/xml')
          .querySelector('rootfile')?.getAttribute('full-path');
        if (!opfPath) throw new Error('No OPF rootfile');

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

        const sections = [];
        for (const href of spineOrder) {
          const fullPath = (opfDir + href).replace(/^\//, '');
          const file = zip.file(fullPath);
          if (!file) continue;
          const html = await file.async('string');
          const doc = new DOMParser().parseFromString(html, 'text/html');
          doc.querySelectorAll('script, style, link').forEach(el => el.remove());
          // Images: resolve EPUB-internal references against the zip and
          // inline them as object URLs (they used to be stripped outright).
          // data:/http(s) URIs pass through; unresolvable references are
          // removed so a broken-image icon never renders. SVG <image>
          // wrappers (the common cover-page pattern) become a plain <img>.
          const secDir = fullPath.includes('/') ? fullPath.replace(/[^/]+$/, '') : '';
          const _resolveZipPath = (src) => {
            const out = [];
            for (const part of (secDir + src).split('/')) {
              if (!part || part === '.') continue;
              if (part === '..') out.pop(); else out.push(part);
            }
            return out.join('/');
          };
          const _IMG_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
                              gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
                              bmp: 'image/bmp', avif: 'image/avif' };
          const _imgUrlFor = async (src) => {
            if (!src) return null;
            if (/^(data:|https?:|blob:)/i.test(src)) return src;
            const p = _resolveZipPath(src);
            const f = zip.file(p) || zip.file(decodeURIComponent(p));
            if (!f) return null;
            const ext = (p.split('.').pop() || '').toLowerCase();
            const buf = await f.async('arraybuffer');
            const u = URL.createObjectURL(new Blob([buf], { type: _IMG_MIME[ext] || 'image/jpeg' }));
            _epubImgUrls.push(u);
            return u;
          };
          for (const im of [...doc.querySelectorAll('img')]) {
            const u = await _imgUrlFor(im.getAttribute('src'));
            if (u) {
              im.setAttribute('src', u); im.removeAttribute('srcset'); im.removeAttribute('sizes');
              // GAIJI (inline glyph images — dashes / rare kanji rendered as a
              // tiny image mid-sentence): the EPUB's own stylesheet sized them
              // ~1em, but stylesheets are stripped, so they rendered at
              // intrinsic pixel size — a giant box mid-line that broke the
              // column flow and sat over neighbouring text. An image whose
              // paragraph ALSO contains real text is inline by definition →
              // size it like a glyph (CSS rule .kadoki-gaiji).
              const blk = im.closest('p, div, h1, h2, h3, h4, h5, h6');
              // Skip images the EPUB explicitly sized large (a real
              // illustration with an inline caption is not a gaiji).
              const _wA = parseInt(im.getAttribute('width')) || 0;
              const _hA = parseInt(im.getAttribute('height')) || 0;
              if (blk && (blk.textContent || '').trim().length >= 2 &&
                  _wA <= 100 && _hA <= 100) im.classList.add('kadoki-gaiji');
            }
            else im.remove();
          }
          for (const sv of [...doc.querySelectorAll('image')]) {
            const u = await _imgUrlFor(sv.getAttribute('xlink:href') || sv.getAttribute('href'));
            const host = sv.closest('svg') || sv;
            if (u) {
              const im = doc.createElement('img');
              im.setAttribute('src', u);
              host.replaceWith(im);
            } else host.remove();
          }
          if (doc.body) {
            // ai-chunks.js: mark the spine-section start + capture a
            // best-effort label (attribute only — rendering untouched).
            try {
              const blk = doc.body.querySelector('p, div, h1, h2, h3, h4, h5, h6');
              if (blk) blk.setAttribute('data-kadoki-section', String(sections.length));
              let lbl = null;
              const h = doc.body.querySelector('h1, h2, h3, h4, h5, h6');
              if (h) {
                const hc = h.cloneNode(true);
                hc.querySelectorAll('rt, rp').forEach(r => r.remove());
                lbl = (hc.textContent || '').trim().slice(0, 40) || null;
              }
              _aiSectionLabels[sections.length] = lbl;
            } catch (_) {}
            sections.push(doc.body.innerHTML);
          }
        }

        if (!_own()) return false;
        innerEl.innerHTML = sections.join('\n');
        sectionCount = sections.length;
        // Decode images BEFORE layout settles and the bookmark restore below
        // runs: an image sizing in AFTER the restore would shift every column
        // and drift the restored position (place-keeping invariant). Bounded
        // so one broken image can't hang the open — and if the bound FIRES
        // (image-heavy book on a slow device), self-heal: once the stragglers
        // finish decoding, re-land the bookmark line, suppressed and
        // programmatic, unless the user has already started reading.
        try {
          const _imgs = [...innerEl.querySelectorAll('img')];
          if (_imgs.length) {
            let _decodeTimedOut = false;
            // Piggyback the B&W classification on each image's decode (it
            // needs decoded pixels; ~1ms per image on a 24px downsample).
            const _allDecoded = Promise.all(_imgs.map(im => im.decode().then(() => _tagBwImage(im)).catch(() => {})));
            await Promise.race([
              _allDecoded,
              new Promise(r => setTimeout(() => { _decodeTimedOut = true; r(); }, 4000)),
            ]);
            if (_decodeTimedOut) {
              // PLACE-KEEPING GATES (the re-land can fire MINUTES after open
              // on a slow decode, and the old 5s touch window was blind to
              // every non-touch way the user moves: cue-sync during
              // listening, subtitle swipes, bookmark jumps — it then yanked
              // the view back to the OPEN-TIME bookmark from pages away):
              //   • any user touch since arming (not just the last 5s)
              //   • any audio-cue navigation since arming
              //   • LOCALITY: the bookmark chunk must still be within ~1.5
              //     viewports — the re-land is only ever a LOCAL correction
              //     for image-decode layout drift; if the view is further
              //     away, whatever moved it owns the position now.
              const _armedAt = Date.now();
              const _armedCue = window._lastAudioCueIdx;
              _allDecoded.then(() => setTimeout(() => {
                try {
                  if (currentName !== name) return;                   // another book took over
                  if (lastUserScrollTime > _armedAt) return;          // user touched since arming
                  if (Date.now() - lastUserScrollTime < 5000) return; // user is reading — don't yank
                  if (window._lastAudioCueIdx !== _armedCue) return;  // cue-sync / subtitle nav moved the view
                  if (_bookmarkChunkIdx >= 0 && _bookmarkChunkIdx < chunks.length) {
                    const srL = scrollEl.getBoundingClientRect();
                    let bm; try { bm = chunks[_bookmarkChunkIdx].getBoundingClientRect(); } catch (_) { bm = null; }
                    if (!bm || bm.right < srL.left - srL.width * 1.5 || bm.left > srL.right + srL.width * 1.5) {
                      log('loadEpub: late image decode — view moved away from bookmark, skipping re-land');
                      return;
                    }
                    suppressScrollSave = true;
                    lastProgrammaticScrollTime = Date.now();
                    try { scrollChunkNearRightWithContext(chunks[_bookmarkChunkIdx], 3, { allowFarJump: true }); } catch (_) {}
                    setTimeout(() => { suppressScrollSave = false; }, 200);
                    log('loadEpub: late image decode → re-landed bookmark chunk ' + _bookmarkChunkIdx);
                  }
                } catch (_) {}
              }, 250));
            }
          }
        } catch (_) {}
        if (!_own()) return false;
        // Persist the rendered HTML for an instant reopen — image-free books only
        // (a cached <img> would carry a dead blob: URL). Stored in IndexedDB.
        if (_readCacheKey && window.blobStore?.set && !innerEl.querySelector('img')) {
          try { window.blobStore.set(_readCacheKey, JSON.stringify({ sig: _epubSig, html: innerEl.innerHTML, sectionCount, aiLabels: _aiSectionLabels })); } catch (_) {}
        }
        } // end if (!_fromReadCache)
      }

      _wireImageLightbox();
      // Read content (EPUB/txt) is now live for the active title — stamp the
      // contamination guard so this title's History/bookmark captures aren't
      // blocked (and the outgoing title's can't leak in). Covers both the cache
      // hit and the full-parse path (they converge here).
      window._loadedContentTitleId = window._activeTitleId || null;

      // Tag block-level descendants as .reading-chunk for dict / scroll-snap.
      // Also accumulate per-chunk char offsets for the bottom progress
      // indicator (treat ruby <rt>/<rp> as zero-cost — count base text only).
      // ADDITIONALLY: detect chapter-marker paragraphs (a standalone number, or
      // 第N章/第N話) for ai-chunks' optional chapter re-detect. Single-char
      // numbers are length<2 (skipped as chunks) but recorded as markers; the
      // boundary is the next real chunk. This never changes the chunk offsets.
      const _chapterMarkers = [];
      let _pendingMarker = null;
      const _markerLabel = (raw) => {
        if (!raw) return null;
        const trimmed = raw.trim();
        const t = trimmed.replace(/[\s　]+/g, '');
        if (!t) return null;
        if (/^[0-9０-９]{1,4}$/.test(t)) {
          const n = t.replace(/[０-９]/g, d => String('０１２３４５６７８９'.indexOf(d)));
          const v = parseInt(n, 10);
          // Only a PLAUSIBLE chapter/section number. A bare 1-4 digit run also
          // matches years (a colophon "2007" → "第2007章"), page numbers, and
          // other stray numerics — which became bogus chapters AND, as the first
          // boundary, shoved the spacing guard early enough to drop the real
          // 第1章/第2章. Real numbered sections are small and sequential.
          if (v >= 1 && v <= 199) return '第' + n + '章';
          return null;
        }
        if (/^(序章|序|プロローグ|序幕|終章|エピローグ|終幕|後日談)$/.test(t)) return t;  // prologue / epilogue
        if (/^[一二三四五六七八九十]{1,4}$/.test(t)) return '第' + t + '章';
        // Chapter heading: starts with 第N章/話/節…, optionally followed (after a
        // SPACE) by a title. Short paragraphs only, so body text that merely
        // begins with 第一章では… (no space) isn't matched. Many books title
        // their chapters, so requiring a bare heading missed most boundaries.
        if (trimmed.length <= 30) {
          const m = trimmed.match(/^(第[0-9０-９一二三四五六七八九十百千]{1,6}[章話節幕回部])(?:[\s　]+(.{1,24}))?$/);
          if (m) return m[2] ? (m[1] + '　' + m[2].trim()) : m[1];
        }
        return null;
      };
      let chunkCount = 0;
      let charAcc = 0;
      let jpAcc = 0;
      innerEl.querySelectorAll('p, div, h1, h2, h3, h4, h5, h6').forEach(el => {
        const trimmed = el.textContent.trim();
        const mlbl = _markerLabel(trimmed);
        if (trimmed.length < 2) { if (mlbl) _pendingMarker = mlbl; return; }
        const onlyBlockKids = Array.from(el.children).every(c =>
          ['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'].includes(c.tagName));
        if (onlyBlockKids && el.children.length > 0) return;
        el.classList.add('reading-chunk');
        // Count visible text length (strip ruby readings).
        let txt = el.textContent || '';
        el.querySelectorAll('rt, rp').forEach(r => {
          txt = txt.replace(r.textContent, '');
        });
        const len = txt.length;                                       // RAW: flat-text coordinate
        const jpLen = window.jpCharCount ? window.jpCharCount(txt) : len; // JP-only: display
        el.dataset.charOffset = String(charAcc);
        el.dataset.charLen = String(len);
        el.dataset.jpOff = String(jpAcc);
        el.dataset.jpLen = String(jpLen);
        // chapter boundary: this chunk IS a 第N章 heading (possibly titled), or a
        // preceding numeric marker makes this chunk the chapter start.
        if (mlbl && trimmed.length <= 30) {
          _chapterMarkers.push({ jpOff: jpAcc, charOff: charAcc, label: mlbl });
        } else if (_pendingMarker) {
          _chapterMarkers.push({ jpOff: jpAcc, charOff: charAcc, label: _pendingMarker });
        }
        _pendingMarker = null;
        charAcc += len;
        jpAcc += jpLen;
        chunkCount++;
      });
      totalChars = charAcc;       // raw coordinate space (cue alignment / highlight)
      totalJpChars = jpAcc;       // displayed total — matches ttu / desktop reader
      window._pagedTotalJpChars = jpAcc;   // mirror for title-stats (read ETA denominator)

      // ai-chunks.js hook — fire-and-forget. Nothing here awaits it or reads
      // back from it (never-lose-place + open-perf invariants).
      try {
        if (window.aiChunks && window.aiChunks._onBookLoaded) {
          window.aiChunks._onBookLoaded({
            titleId: window._activeTitleId,
            bookName: name,
            chunks: Array.from(innerEl.querySelectorAll('.reading-chunk')),
            sectionLabels: _aiSectionLabels,
            chapterMarkers: _chapterMarkers,
          });
        }
      } catch (_) {}

      const isFreshBookLoad = currentName !== name;
      currentName = name;
      if (isFreshBookLoad) pagedInitialScrollDone = false;
      // Re-anchor the read char baseline to THIS book. maxCharOffsetSeen is a
      // single GLOBAL high-water mark but is semantically a per-book char offset
      // — without re-anchoring, a high-water left by a DEEPER book (or a prior
      // session, since it's persisted to localStorage) sits above every offset
      // in this book, so noteReadPosition credits NOTHING and the read counter
      // sticks at 0. rebaselineRead only clears baselineSet (the accumulated
      // chars total is preserved); the next settle silently re-anchors to the
      // reopen line, after which forward reading accrues normally.
      if (isFreshBookLoad) { try { window.stats?.rebaselineRead?.(); } catch (_) {} }
      log(`Loaded ${name}: ${sectionCount} sections, ${chunkCount} chunks`);

      // Layout settles over 2 RAFs on iOS.
      await new Promise(r => requestAnimationFrame(r));
      await new Promise(r => requestAnimationFrame(r));
      if (!_own()) return false;
      recompute();
      // Re-load SRT cues for this book and rebuild cue→chunk mapping.
      // Fire-and-forget; failures just disable audio-follow.
      Promise.resolve().then(async () => {
        try {
          await loadAudiobookCues();
          attachBgListener();
        } catch (e) {}
      });

      // Restore THIS book's saved scroll position. The key is per-book
      // (KEY_LAST_SCROLL_PREFIX + name), so it's always the right book's spot —
      // the old `savedName === name` gate only restored when this was ALSO the
      // globally last-opened book, so an EPUB-only title silently lost its
      // position the moment any other title was opened in between. (This is the
      // "position isn't saved for EPUB-only" bug.) A never-opened book has no
      // key → resumeLeft stays 0 → starts at the beginning.
      let resumeLeft = 0;
      const sl = parseFloat(await getPref(KEY_LAST_SCROLL_PREFIX + name) || '0');
      if (Number.isFinite(sl)) resumeLeft = sl;
      if (!_own()) return false;
      savedReadScrollLeft = resumeLeft; // raw-scroll fallback for restoreReadScrollIfNoCard
      // Bookmark = the LINE you were on → engine-agnostic, line-exact reopen.
      const _bmRaw = await getPref(KEY_BOOKMARK_PREFIX + name);
      if (!_own()) return false;
      const _bmIdx = (_bmRaw != null && _bmRaw !== '') ? parseInt(_bmRaw) : -1;
      _bookmarkChunkIdx = (Number.isFinite(_bmIdx) && _bmIdx >= 0) ? _bmIdx : -1;
      // A book imported from ッツ (ttu-import.js) carries ttu's reading place
      // as a character count — counted exactly as jpOff is. Used ONLY when
      // this book has no Kadoki bookmark yet, then consumed.
      if (_bookmarkChunkIdx < 0 && chunks.length) {
        try {
          const _tid = currentTitleId || window._activeTitleId;
          const _t = _tid ? await window.titleStore?.get?.(_tid) : null;
          const _pos = Number(_t && _t.ttuPos) || 0;
          if (_pos > 0) {
            let _ix = 0;
            for (let i = 0; i < chunks.length; i++) {
              if ((parseInt(chunks[i].dataset.jpOff) || 0) <= _pos) _ix = i; else break;
            }
            _bookmarkChunkIdx = _ix;
            await setPref(KEY_BOOKMARK_PREFIX + name, String(_ix));
            await window.titleStore.update(_t.id, { ttuPos: 0 });
            log('ttu place → chunk ' + _ix + ' (' + _pos + ' chars)');
          }
        } catch (_) {}
      }
      _bookmarkCueIdx = -1;
      try {
        const rc = JSON.parse(await getPref(KEY_READ_CUE_PREFIX + name) || 'null');
        // Trust the exact cue only if it was saved for THIS bookmark paragraph.
        if (rc && Number.isFinite(rc.cue) && rc.cue >= 0 && Number.isFinite(rc.chunk) && rc.chunk === _bookmarkChunkIdx) _bookmarkCueIdx = rc.cue;
      } catch (_) {}
      if (!_own()) return false;
      await setPref(KEY_LAST_NAME, name);
      if (!_own()) return false;
      suppressScrollSave = true;
      lastProgrammaticScrollTime = Date.now(); // this restore is not "reading"
      // Wait for vertical-rl layout to settle so the bookmark chunk has a real
      // rect — 2 RAFs is NOT enough on a cold WKWebView open, and the relative
      // scroll silently no-ops on a zero-width rect (without this the book could
      // sit at 0 with no retry).
      try { await _waitForPagedLayout(2500); } catch (_) {}
      if (!_own()) return false;
      let _restored = false;
      if (_bookmarkChunkIdx >= 0 && _bookmarkChunkIdx < chunks.length) {
        const _ch = chunks[_bookmarkChunkIdx];
        if ((_ch.getBoundingClientRect().width || 0) > 0) {
          // Relative scrollBy off the chunk's rect — no scrollWidth/raw-scrollLeft
          // dependency, so it lands the same LINE on WKWebView and Chromium.
          // allowFarJump: a deep bookmark in a long book is a legit huge delta.
          try { scrollChunkNearRightWithContext(_ch, 3, { allowFarJump: true }); _restored = true; } catch (_) {}
        }
      }
      if (!_restored) {
        // A scrollLeft saved against a wider layout (font/orientation change)
        // exceeds the new max and the browser CLAMPS it — literally the end
        // of the book. A restore may be approximate; it must never be that.
        const _max = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
        if (resumeLeft <= _max - 8 || _max <= 8) {
          scrollEl.scrollTo({ left: resumeLeft, behavior: 'instant' }); // no/late bookmark → raw fallback
        } else {
          log('[restore] stale scrollLeft ' + resumeLeft + ' > max ' + _max + ' — skipped (would clamp to book end)');
        }
      }
      setTimeout(() => { if (!own || own.latest()) suppressScrollSave = false; }, 200);
      return true;
    } catch (e) {
      if (!_own()) return false;
      log('loadEpub error:', e);
      // Never leave scroll-saves suppressed for the session on a failed load.
      suppressScrollSave = false;
      if (innerEl) innerEl.innerHTML =
        `<p style="color:#f66;text-align:center;margin-top:30vh;padding:0 20px;">Failed to load: ${e.message}</p>`;
    }
  }

  // ===================== AUDIO CUE FOLLOW =====================
  // Loads the SRT for the active deck/title, parses cues, builds a
  // cue → paged-chunk mapping (text fuzzy match via window.srtParser),
  // attaches a BackgroundAudio position listener. On every position
  // update, finds the matching cue and paints a CSS Custom Highlight on
  // the cue's exact text range within the chunk. Auto-scrolls if the
  // chunk is off-screen.

  async function loadAudiobookCues() {
    // Already loaded + mapped for THIS title against the CURRENT chunk layout?
    // Skip the SRT re-fetch + re-parse (~10k cues) + alignment rebuild. This runs
    // on EVERY read-entry / mode switch, and re-parsing+re-mapping each time was a
    // major chunk of the mode-switch lag. The map-length check vs the current
    // chunks invalidates the cache after a relayout (e.g. font-size change), so a
    // stale map can never mis-highlight; otherwise the maps stay valid (same title
    // → same chunks → same indices) and the read cursor is preserved.
    if (window._activeTitleId && window._activeTitleId === window._pagedCuesTitleId &&
        pagedCues.length > 0 && pagedChunkToCue && Array.isArray(chunks) &&
        pagedChunkToCue.length === chunks.length) {
      return true;
    }
    pagedCues = []; pagedCueToChunk = null; pagedChunkToCue = null; pagedAudioPath = null;
    window._pagedAudioPath = null; // expose for read-mode PLAY (toggleReadingPlayback)
    pagedCueMapFromAlignment = false;
    // Drop the stale read-cue ONLY when the title actually changed. Preserving
    // it across a same-title reload (mode round-trips, re-open) keeps the user's
    // read place instead of resetting the cursor to -1 on every cue (re)load —
    // which was the structural reason the read anchor kept vanishing.
    if (!window._activeTitleId || window._activeTitleId !== window._pagedCuesTitleId) {
      lastReadCueIdx = -1;
    }
    window._pagedCuesTitleId = window._activeTitleId || null;
    window._loadedContentTitleId = window._activeTitleId || null;   // paged read content is now live for this title
    if (!window.srtParser?.parseSrt) { log('srtParser missing'); return false; }

    // Get audio + SRT paths. Try title-store first (newer), fall back to
    // deck-based legacy pairings.
    let audio = null, srt = null;
    let activeTitle = null;
    try {
      if (window._activeTitleId && window.titleStore?.list) {
        const titles = await window.titleStore.list();
        activeTitle = titles.find(x => x.id === window._activeTitleId) || null;
        // Materialize lazy {uri} attachments to cachePath, then read the
        // CORRECT schema fields (audiobook.cachePath / srt.cachePath — the
        // earlier `attachments.audio.path` never matched the stored shape,
        // so the title branch silently fell through to legacy prefs).
        if (activeTitle && typeof window.rehydrateTitleCachePaths === 'function') {
          activeTitle = await window.rehydrateTitleCachePaths(activeTitle) || activeTitle;
        }
        const t = activeTitle;
        if (t?.attachments?.audiobook?.cachePath) audio = { path: t.attachments.audiobook.cachePath, name: t.attachments.audiobook.name };
        if (t?.attachments?.srt?.cachePath)       srt   = { path: t.attachments.srt.cachePath,       name: t.attachments.srt.name };
      }
    } catch (e) {}
    if ((!audio || !srt) && window.getAudiobookPairingForDeck && window.getSrtPairingForDeck) {
      const deck = (typeof window.currentDeckName === 'function')
        ? window.currentDeckName() : null;
      if (deck) {
        audio = audio || await window.getAudiobookPairingForDeck(deck);
        srt   = srt   || await window.getSrtPairingForDeck(deck);
      }
    }
    try { window._diag?.('[paged-diag] loadAudiobookCues audio=' + (audio ? '…' + String(audio.path).slice(-24) : 'none') + ' srt=' + (srt ? '…' + String(srt.path).slice(-24) : 'none') + ' tid=' + window._activeTitleId + ' chunks=' + chunks.length); } catch (_) {}
    if (!audio || !srt) {
      // Audio + no SRT + on-device transcription support: no SRT will exist
      // until the transcriber finishes, so adopt the audio context and start
      // generation RIGHT HERE — a fresh open into READ mode could otherwise
      // neither play nor set the playhead until audio mode was visited once.
      // Cues stream into the legacy engine (__abCues), which every paged cue
      // lookup already falls back to; cue↔chunk maps stay unbuilt until the
      // final SRT exists.
      if (audio && !srt && window.autoTranscribe && await window.autoTranscribe.available()) {
        pagedAudioPath = audio.path;
        window._pagedAudioPath = audio.path;
        _probeDurLater(audio.path);
        try { window.abAdoptAutoAudio?.(audio.path, audio.name); } catch (_) {}
        window.autoTranscribe.activate({ audioPath: audio.path, audioName: audio.name });
        _scheduleReadHint();   // once the bookmark/layout settle: job → the page on screen
        log('auto-transcribe context adopted for paged reader (no SRT)');
        return true;
      }
      // Audio + no SRT and no transcriber (unsupported device / simulator):
      // still adopt the audio so PLAY works — the book just can't follow it.
      if (audio && !srt) {
        pagedAudioPath = audio.path;
        window._pagedAudioPath = audio.path;
        _probeDurLater(audio.path);
        try { window.abAdoptAutoAudio?.(audio.path, audio.name); } catch (_) {}
        log('audio context adopted for paged reader (no SRT, no transcriber)');
        return true;
      }
      log('No audio/srt context for paged reader');
      // Wipe the stale LEGACY audiobook context ONLY for a GENUINELY EPUB-only
      // title (epub + NO audiobook/audio/srt/deck attachment). `!audio||!srt`
      // here only means the PAGED resolver couldn't find audio — for an
      // "enriched" title whose audio the LEGACY reader loaded but this resolver
      // missed (older pairing / timing), we must KEEP __abCues, else its
      // Set-playhead + cue highlight vanish. The leak that clearing fixes (stale
      // cues bleeding into an EPUB-only book) only happens for true EPUB-only
      // titles, so scope the clear to exactly those.
      const at = activeTitle && activeTitle.attachments;
      const epubOnly = !!at && !!at.epub && !at.audiobook && !at.audio && !at.srt && !at.deck;
      if (epubOnly) { try { window._clearLegacyAudioContext?.(); } catch (_) {} }
      return false;
    }
    pagedAudioPath = audio.path;
    window._pagedAudioPath = audio.path; // the visible reader's CURRENT-title audiobook
    _probeDurLater(audio.path);

    try {
      // Synced SRT (no uri) whose CACHE file was OS-evicted → re-download from Drive
      // (durability, mirrors the EPUB #18 self-heal) so cue display doesn't go dark.
      const srtAtt = activeTitle?.attachments?.srt;
      if (srtAtt && !srtAtt.uri && srtAtt.driveFileId && srtAtt.size && window.driveSyncMedia?.downloadMedia &&
          window._activeTitleId && await _fileMissing(srt.path)) {
        try {
          log('synced SRT cache missing → re-downloading from Drive');
          await window.driveSyncMedia.downloadMedia(window._activeTitleId, { kind: 'srt', name: srtAtt.name, size: srtAtt.size, driveFileId: srtAtt.driveFileId });
          const t2 = (await window.titleStore.list()).find(x => x.id === window._activeTitleId);
          const s2 = t2?.attachments?.srt; if (s2 && s2.cachePath) srt.path = s2.cachePath;
        } catch (_) {}
      }
      // Stale app-container path (developer reinstall) → rebase, and repair
      // the stored attachment so every other consumer sees the live path.
      try {
        const rb = await window.rebaseContainerPath?.(srt.path);
        if (rb && rb !== srt.path) {
          try { window._diag?.('[paged-diag] SRT path rebased to current container'); } catch (_) {}
          srt.path = rb;
          const srtAtt2 = activeTitle?.attachments?.srt;
          if (srtAtt2 && window._activeTitleId && window.titleStore?.attach) {
            window.titleStore.attach(window._activeTitleId, 'srt', Object.assign({}, srtAtt2, { cachePath: rb })).catch(() => {});
          }
        }
      } catch (_) {}
      const url = window.Capacitor?.convertFileSrc
        ? window.Capacitor.convertFileSrc(srt.path) : 'file://' + srt.path;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`fetch SRT ${res.status}`);
      const text = await res.text();
      pagedCues = window.srtParser.parseSrt(text);
      log(`Loaded ${pagedCues.length} SRT cues for paged reader`);
      try { window._diag?.('[paged-diag] SRT loaded cues=' + pagedCues.length + ' last=' + (pagedCues.length ? Math.round(pagedCues[pagedCues.length - 1].endMs / 1000) + 's' : '-') + ' chunks=' + chunks.length); } catch (_) {}
      // Auto-generated SRT: copy cached word timings back on (karaoke).
      // AWAITED: the copy is async and the first cue paint used to race it —
      // cues painted w-less (static green) until the word times landed.
      try { await window.autoTranscribe?.enrichWordTimes?.(window._activeTitleId, pagedCues); } catch (_) {}
      try { window.abStartSrtWordTiming?.(audio, pagedCues); } catch (_) {}
    } catch (e) {
      log('SRT load failed:', e.message);
      try { window._diag?.('[paged-diag] SRT load FAILED: ' + (e?.message || e) + ' path=…' + String(srt.path).slice(-48)); } catch (_) {}
      return false;
    }

    // Build cue→chunk mapping. Preferred path: the new preprocessing
    // module (cue-alignment.js) builds a stable cue→char-range
    // alignment via forward-cursor + bounded-window match, caches it
    // per title, and we derive a local cue→chunk by looking up each
    // cue's char range against chunk `dataset.charOffset`. Fallback:
    // srtParser.buildCueChunkMaps (the old in-line matcher) if the
    // module is missing or returns a suspiciously low match rate.
    // dataset.norm is still populated because findChunkForText and the
    // dict tap-handler search rely on it.
    // Ruby-stripped (srt-parser's fallback matcher compares cue text against
    // dataset.norm — readings interleaved in textContent hid every cue that
    // overlaps a ruby run).
    for (const c of chunks) c.dataset.norm = chunkNormNoRuby(c);
    if (!chunks.length || !pagedCues.length) return true;
    // The reader's chunks belong to the LAST EPUB it rendered. A video or
    // audio-only title has no book, so `chunks` are another title's text —
    // aligning 673 video cues against a 191k-char novel took seconds behind
    // a "Preparing book / Indexing text…" modal on EVERY open (and could
    // only miss). No book for this title → no maps; the cue list stands alone.
    if (currentTitleId && window._activeTitleId && currentTitleId !== window._activeTitleId) {
      try { window._diag?.('[paged-diag] loadAudiobookCues: chunks belong to ' + currentTitleId + ', active ' + window._activeTitleId + ' → skip alignment'); } catch (_) {}
      return true;
    }

    let used = 'none';
    let freshAlignment = false; // true → this run computed a fresh alignment (not cached)
    if (window.cueAlignment?.loadOrBuild) {
      // Peek for a cached alignment first so we only show the blocking
      // overlay when we actually have to run the matcher. The check
      // mirrors loadOrBuild's fingerprint logic; on cache hit, no UI.
      let progress = null;
      try {
        const titleId = window._activeTitleId || null;
        const epubName = currentName || '';
        const srtName  = srt?.name || '';
        const peekFp = window.cueAlignment.computeFingerprint({
          epubName, srtName,
          cueCount: pagedCues.length,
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
        const { alignment, cached } =
          await window.cueAlignment.loadOrBuild({
            titleId, epubName, srtName, chunks, cues: pagedCues, who: 'paged',
            onProgress: progress ? (p) => progress.update(p) : null
          });
        const dt = Math.round(performance.now() - t0);
        const ratio = alignment.matchedRatio;
        freshAlignment = !cached;
        log(`Paged alignment: ${alignment.matched}/${alignment.cueCount}` +
            ` (ratio=${ratio.toFixed(2)}, ${cached ? 'cache' : 'fresh'}, ${dt}ms)`);
        if (ratio >= window.cueAlignment.MIN_MATCHED_RATIO) {
          const maps = window.cueAlignment.buildCueToChunk(alignment, chunks);
          pagedCueToChunk = maps.cueToChunk;
          pagedChunkToCue = maps.chunkToCue;
          pagedCueMapFromAlignment = true;
          used = cached ? 'align-cache' : 'align-fresh';
        } else {
          log(`Paged alignment ratio too low (${ratio.toFixed(2)} < ${window.cueAlignment.MIN_MATCHED_RATIO}); falling back to legacy matcher`);
          // Evict only a CACHED low-ratio alignment; a fresh one was never
          // saved, and clearing after a racy fresh miss destroyed the good
          // cache (→ "align-fresh" on every open).
          if (cached) { try { await window.cueAlignment.clearAlignment(titleId); } catch (e) {} }
        }
      } catch (e) {
        log('Paged alignment error; falling back:', e.message);
        try { window._diag?.('[paged-diag] paged alignment error: ' + (e && e.message)); } catch (_) {}
      } finally {
        if (progress) { try { progress.close(); } catch (e) {} }
      }
    }
    try { window._diag?.('[paged-diag] alignment used=' + used + ' chunks=' + chunks.length); } catch (_) {}
    if (used === 'none' && window.srtParser?.buildCueChunkMaps) {
      const maps = window.srtParser.buildCueChunkMaps(pagedCues, chunks, normalizeJP);
      pagedCueToChunk = maps.cueToChunk;
      let matched = 0;
      for (let i = 0; i < pagedCueToChunk.length; i++) if (pagedCueToChunk[i] >= 0) matched++;
      log(`Paged cue→chunk (legacy fallback): ${matched}/${pagedCues.length} mapped`);
      used = 'legacy';
    }
    log(`Paged matcher used: ${used}`);

    // Initial-position jump for fresh book loads. Without this, opening
    // a never-seen-before title parks the reader at scrollLeft=0 which
    // for most EPUBs is cover / copyright / TOC — looks blank until the
    // user advances a card and triggers a sync. With this, the first
    // matched chunk (i.e., where the audiobook actually starts in the
    // text) becomes the reader's starting view, so the user sees real
    // content immediately. Only runs once per book, only when no saved
    // scroll position exists, only when we have a trustworthy alignment
    // map to consult. See [[reference-cue-alignment]].
    if (pagedCueMapFromAlignment && !pagedInitialScrollDone &&
        scrollEl && Math.abs(scrollEl.scrollLeft || 0) < 5) {
      let targetChunk = null;
      const cardIdx = window.currentCardIndex;
      if (Number.isFinite(cardIdx) && pagedCueToChunk &&
          pagedCueToChunk[cardIdx] >= 0) {
        targetChunk = chunks[pagedCueToChunk[cardIdx]] || null;
      }
      if (!targetChunk && pagedCueToChunk) {
        const startFrom = Math.max(0, cardIdx | 0);
        for (let i = startFrom; i < pagedCueToChunk.length; i++) {
          if (pagedCueToChunk[i] >= 0) { targetChunk = chunks[pagedCueToChunk[i]]; break; }
        }
      }
      if (!targetChunk && pagedCueToChunk) {
        for (let i = 0; i < pagedCueToChunk.length; i++) {
          if (pagedCueToChunk[i] >= 0) { targetChunk = chunks[pagedCueToChunk[i]]; break; }
        }
      }
      if (targetChunk) {
        log('Initial scroll: jumping to first matched chunk');
        lastProgrammaticScrollTime = Date.now();
        try { scrollChunkIntoView(targetChunk); } catch (e) {}
      }
      pagedInitialScrollDone = true;
    }
    // ALWAYS re-paint the active-card highlight after alignment is
    // ready, regardless of whether we did the initial-position jump.
    // The first centerOnActiveCard call in openView's setTimeout ran
    // BEFORE the alignment was built, so it had to fall back to
    // findChunkForText (which fails on short common card text). Now
    // that pagedCueToChunk is populated, re-running centerOnActiveCard
    // uses the reliable alignment-map path and paints the highlight
    // even on a non-fresh reader open. Without this, the user has to
    // wait for the first audio cue to fire before seeing any reader
    // highlight at all.
    try { centerOnActiveCard(); } catch (e) {}
    return true;
  }

  async function attachBgListener() {
    // No-op now that highlight sync is driven by the legacy reader's
    // 'position' handler via the window.__onPagedCueUpdate hook. Keeping
    // a stub so the call site in openView still works. We intentionally
    // do NOT register a second listener — two listeners both painted
    // 'cue-active' with potentially different cue indices (legacy's
    // abCues vs paged's pagedCues can map differently), producing the
    // multi-highlight artifact the user reported.
    log('attachBgListener: deferring to legacy position handler + __onPagedCueUpdate hook');
  }

  function onPositionUpdate(positionMs) {
    if (!pagedCues.length || !window.srtParser?.findCueAtTime) {
      // Log once-per-context to avoid spam; only when state changes.
      if (!window._pagedAudioWarned) {
        log(`onPositionUpdate: cues=${pagedCues.length}, parser=${!!window.srtParser?.findCueAtTime}`);
        window._pagedAudioWarned = true;
      }
      return;
    }
    const idx = window.srtParser.findCueAtTime(pagedCues, positionMs);
    if (_readerCueHlGuarded(idx)) return;   // post-swipe: hold the swiped-to green until the playhead arrives
    if (idx === lastHighlightedCue) return;
    lastHighlightedCue = idx;
    log(`onPositionUpdate: cue ${idx} @ ${positionMs}ms`);
    if (idx < 0) { clearCueHighlight(); return; }
    paintCueHighlight(idx);
    // The reader is VISIBLY following the playhead onto this line — keep the
    // read cursor (lastReadCueIdx) in agreement, same as ensureGreenOnEnter /
    // centerOnActiveCard do for deliberate landings. Without this, a listen
    // inside read mode advanced the highlight but left the cursor at the old
    // read spot, so pausing and switching to card synced the card to that
    // stale cursor (syncCardToCurrentCue prefers it when paused) — a big
    // backward place-jump. Guards: only while read mode is the visible view
    // (a hidden-view follow must not clobber the cursor), and same 5s
    // user-scroll window as paintCueHighlight's auto-scroll — a recent manual
    // scroll means the user is deliberately elsewhere, and the edge-chunk
    // credit path owns the cursor there.
    if (document.body.classList.contains('mode-read') && !_readerHidden() &&
        Date.now() - lastUserScrollTime >= 5000) {
      lastReadCueIdx = idx;
    }
  }

  function clearCueHighlight() {
    try { activeCueHighlight?.clear?.(); } catch (e) {}
    try { CSS.highlights?.delete?.('cue-active'); } catch (e) {}
    try { CSS.highlights?.delete?.('cue-pending'); } catch (e) {}
    try { window._clearCueRubyColor && window._clearCueRubyColor(); } catch (e) {}
    document.body.classList.remove('has-cue-highlight');
  }

  function paintCueHighlight(cueIdx) {
    const cue = pagedCues[cueIdx];
    if (!cue?.text) return;
    // Try the pre-built cue→chunk map first; fall back to live text
    // search if the map missed (e.g. buildCueChunkMaps' forward-cursor
    // skipped past a chunk, or the map wasn't fully populated when this
    // event fired).
    const chunk = resolveCueChunk(cueIdx, cue.text, !pagedCueMapFromAlignment);
    if (!chunk) {
      log(`paintCueHighlight: no chunk for cue ${cueIdx} "${cue.text.slice(0, 20)}"`);
      return;
    }
    // Word-timed cue → karaoke glow only, no block highlight (kwOnly).
    const kwOnly = !!(cue && window.wordHighlight);
    const range = setCueRangeHighlight(chunk, cue.text, kwOnly);
    _lastFollowPaintAt = Date.now();   // follow-freeze watchdog heartbeat
    // Karaoke: word-level glow inside the located cue (synthetic timing when
    // the cue has no word times yet). No block-highlight fallback: the static
    // green must never flash through (user, 2026-09-10).
    let glowed = false;
    try { glowed = !!window.wordHighlight?.readerCuePainted(range, cue); } catch (_) {}
    if (Date.now() - lastUserScrollTime < 5000) return;
    autoScrollForRange(range, kwOnly);
  }

  // Set a CSS Custom Highlight on the exact cue text within the chunk.
  // Mirrors the legacy reader's setCueHighlightFor logic: walks text
  // nodes (skip rt/rp), normalizes, locates the cue's normalized index
  // in the chunk's normalized text, maps back to raw offsets and finally
  // (node, offset) pairs for a Range.
  // Computes + returns the cue's Range for scroll/karaoke. It paints NOTHING
  // (the legacy third `suppressPaint` argument is ignored — always true now).
  // The chunk the reader is ON — the anchor a fold/unfold restores to. Kept
  // current by every cue paint (follow, jump, entry) and by the scroll scan
  // below, so it is already correct at the instant the screen changes size.
  let _placeAnchorChunk = null;
  function setCueRangeHighlight(chunk, cueText, suppressPaint) {
    if (chunk) _placeAnchorChunk = chunk;
    if (!window.CSS?.highlights || typeof Highlight === 'undefined') return;
    const normCue = normalizeJP(cueText);
    if (!normCue) { clearCueHighlight(); return; }
    // Collect text nodes (skipping ruby rt/rp) from `chunk`, EXTENDING into
    // following sibling chunks when the cue text straddles a paragraph
    // boundary. The cue→chunk map anchors a cue to the chunk holding its
    // FIRST char; SRT cues are segmented independently of paragraph breaks,
    // so a cue can continue into the next chunk and be only HALF-present in
    // the anchor chunk. A single-chunk indexOf would then miss → clear →
    // white text (the "no green / skips a line" bug, on enter AND during
    // live audio-follow). Walking consecutive chunks reconstructs the same
    // flat text the alignment matched against, so the Range can span the
    // break (CSS Custom Highlights paint across block elements). Capped so a
    // genuinely-absent cue can't walk the whole book.
    const startIdx = chunks.indexOf(chunk);
    const MAX_SPAN_CHUNKS = 4;
    const textNodes = [];
    let flat = '';
    const collectChunk = (c) => {
      const walker = document.createTreeWalker(c, NodeFilter.SHOW_TEXT, {
        acceptNode(n) {
          let p = n.parentNode;
          while (p && p !== c) {
            if (p.tagName === 'RT' || p.tagName === 'RP') return NodeFilter.FILTER_REJECT;
            p = p.parentNode;
          }
          return n.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        }
      });
      let n;
      while ((n = walker.nextNode())) { textNodes.push(n); flat += n.nodeValue; }
    };
    let normStart = -1;
    const maxIdx = (startIdx >= 0) ? Math.min(chunks.length - 1, startIdx + MAX_SPAN_CHUNKS) : -1;
    let ci = startIdx;
    // Collect the anchor chunk first; extend forward ONLY while the cue text
    // isn't yet fully contained. A cue that fits one chunk matches on the
    // first iteration and never touches its neighbours (identical to before).
    do {
      collectChunk((startIdx >= 0) ? chunks[ci] : chunk);
      normStart = normalizeJP(flat).indexOf(normCue);
      ci++;
    } while (normStart < 0 && startIdx >= 0 && ci <= maxIdx);
    if (!flat) return;
    if (normStart < 0) { clearCueHighlight(); return; }
    const normEnd = normStart + normCue.length;
    // Map normalized indices back to raw indices in `flat`.
    // Two off-by-ones to avoid:
    //  1. rawStart must skip LEADING strip chars — when normStart lands at
    //     a sentence boundary, the previous sentence's trailing 。 occupies
    //     the same normalized position as the current sentence's first
    //     char, and setting rawStart there paints the previous period.
    //  2. rawEnd must EXTEND OVER trailing strip chars — the cue text from
    //     the SRT includes the closing 。/、 but normalizeJP strips them,
    //     so the loop stops one char early and the closing punctuation
    //     stays unhighlighted.
    const STRIP = /[\s　「」『』、。・…！？!?,.;:""'']/;
    let rawStart = -1, rawEnd = flat.length, np = 0;
    for (let i = 0; i < flat.length; i++) {
      if (rawStart < 0 && np >= normStart && !STRIP.test(flat[i])) rawStart = i;
      if (np >= normEnd) { rawEnd = i; break; }
      if (!STRIP.test(flat[i])) np++;
    }
    if (rawStart < 0) { clearCueHighlight(); return; }
    while (rawEnd < flat.length && STRIP.test(flat[rawEnd])) rawEnd++;
    // Convert raw index → (text node, offset).
    let acc = 0, sNode = null, sOff = 0, eNode = null, eOff = 0;
    for (const tn of textNodes) {
      const next = acc + tn.nodeValue.length;
      if (sNode === null && rawStart < next) { sNode = tn; sOff = rawStart - acc; }
      if (rawEnd <= next) { eNode = tn; eOff = rawEnd - acc; break; }
      acc = next;
    }
    if (!sNode) return null;
    if (!eNode) { eNode = textNodes[textNodes.length - 1]; eOff = eNode.nodeValue.length; }
    try {
      const r = new Range();
      r.setStart(sNode, sOff);
      r.setEnd(eNode, Math.min(eOff, eNode.nodeValue.length));
      // The block cue-active (green) highlight is never painted any more: the
      // karaoke indicator (word-highlight readerCuePainted, synthetic timing
      // for w-less cues) is the reader's only audio cursor. Callers bind it
      // from the returned range; any stale registration is cleared here.
      clearCueHighlight();
      lastHighlightedChunkIdx = chunks.indexOf(chunk);
      _noteFollowBookmark();
      return r;
    } catch (e) { return null; }
  }

  // Decide whether to scroll based on the painted range's actual extent.
  // - Fully visible → no scroll.
  // - Range wider than the viewport → too long to fit; skip auto-scroll
  //   and let the user pan freely until the NEXT cue lands somewhere
  //   that fits.
  // - Otherwise → scroll by exactly the overflow amount. Signs are
  //   determined empirically: in this WKWebView with vertical-rl content
  //   and direction:rtl on the scroll container, a NEGATIVE scrollBy.left
  //   advances forward (= leftward in screen space, which is the natural
  //   reading direction for vertical Japanese). A POSITIVE scrollBy.left
  //   scrolls backward (= rightward, toward earlier text).
  function autoScrollForRange(range, deferWordTurn) {
    if (!range || !scrollEl) return;
    const rangeRect = range.getBoundingClientRect();
    const sr = scrollEl.getBoundingClientRect();
    if (!rangeRect.width || !sr.width) return;
    // Oversized cue — won't fit on a single page even after scrolling.
    // Skip and let the user pan; the NEXT cue gets another chance.
    if (rangeRect.width > sr.width * 0.95) return;
    // Don't scroll if the entire cue is already visible. The point of
    // auto-scroll is to bring an off-screen / clipped cue back into view,
    // not to nudge to a different position each line. The user explicitly
    // wants the page to stay put while a cue is fully readable, and only
    // shift when the cue runs off the edge.
    //
    // CRITICAL: exclude the edge MASKS from the visible region. A cue that has
    // advanced under the left mask is geometrically on-screen (rangeRect.left >=
    // sr.left) but VISUALLY BLACKED OUT — without this the narrator reads a line
    // that's never shown. Treating the masked strip as off-screen makes the page
    // turn the instant the cue reaches it, re-justifying that line to the clean
    // reading edge. (_maskLW/_maskRW are 0 when masks are off.)
    const visLeft = sr.left + (_maskLW || 0);
    const visRight = sr.right - (_maskRW || 0);
    const fullyVisible = rangeRect.left >= visLeft && rangeRect.right <= visRight;
    if (fullyVisible) return;
    // WORD-TIMED cues: when the cue STARTS on this page and merely runs off
    // the forward edge, don't yank at the cue boundary — the reader's eyes
    // are still mid-page. The karaoke tick turns the page at the exact word
    // (word-follow lookahead, __pagedWordFollowTurn) so the column lands as
    // the voice crosses the edge. Cues that start OFF-page still snap now.
    if (deferWordTurn && rangeRect.right <= visRight + 2 && rangeRect.right > visLeft) return;
    // Cue overflows on one side (or is entirely off-screen). Right-justify
    // the cue's BEGINNING at the viewport's right edge (= top-right of
    // the first vertical column = where reading starts in vertical-rl).
    const pad = _furiGutter(sr.width);   // unified furigana gutter
    const targetX = sr.right - pad;
    // Positive delta = scroll backward (= rightward in screen space).
    // Negative delta = scroll forward (= leftward, reading direction).
    const delta = rangeRect.right - targetX;
    if (Math.abs(delta) < 4) return;
    lastProgrammaticScrollTime = Date.now();
    log('[scroll-trace] scrollBy delta=' + Math.round(delta));
    try { window._diag?.('[paged-diag] follow scroll delta=' + Math.round(delta) + ' cueL=' + Math.round(rangeRect.left - sr.left) + ' cueR=' + Math.round(rangeRect.right - sr.left) + ' vis=[' + Math.round(visLeft - sr.left) + ',' + Math.round(visRight - sr.left) + '] defer=' + !!deferWordTurn + ' text=' + String(range.toString() || '').slice(0, 14)); } catch (_) {}
    scrollEl.scrollBy({ left: delta, behavior: 'smooth' });
  }

  // Word-follow page turn (word-timed titles): called ~4×/s by
  // word-highlight's reader tick with the rect of the word the voice will
  // reach in ~350 ms. If that word lies beyond the clean reading region
  // (off the forward edge or under an edge mask), turn now — justify the
  // word at the reading edge — so the page lands exactly in time with it.
  let _wordTurnLast = 0;
  window.__pagedWordFollowTurn = function (r) {
    try {
      if (!scrollEl || !r || !(r.width > 0)) return;
      if (document.hidden || _readerHidden()) return;
      const now = Date.now();
      if (now - _wordTurnLast < 700) return;               // one turn per beat
      if (now - lastProgrammaticScrollTime < 650) return;  // previous glide still settling
      if (now - lastUserScrollTime < 5000) return;         // user is exploring — same grace as the cue snap
      const sr = scrollEl.getBoundingClientRect();
      if (!sr.width) return;
      const visLeft = sr.left + (_maskLW || 0);
      const visRight = sr.right - (_maskRW || 0);
      if (r.left >= visLeft && r.right <= visRight) return; // word is on the page — nothing owed
      const pad = _furiGutter(sr.width);
      const delta = r.right - (sr.right - pad);
      if (Math.abs(delta) < 4) return;
      _wordTurnLast = now;
      lastProgrammaticScrollTime = now;
      log('[scroll-trace] word-follow turn delta=' + Math.round(delta));
      scrollEl.scrollBy({ left: delta, behavior: 'smooth' });
    } catch (_) {}
  };

  // Drag-scrub follow: keep the SPOKEN word on the page in either direction.
  // The word-follow turn above is tuned for playback (one turn per beat, a
  // settle guard, a user-scroll grace) and the cue-level scroll skips short
  // cues — scrubbing BACKWARD through short subtitles could leave the target
  // on the previous page with the indicator drawn off-screen ("disappears").
  // Called every frame from the karaoke tick while a scrub is active;
  // throttled here, ignores the playback guards.
  let _scrubFollowLast = 0;
  window.__pagedScrubFollow = function (r) {
    try {
      if (!scrollEl || !r || !(r.width > 0)) return;
      if (document.hidden || _readerHidden()) return;
      const now = Date.now();
      if (now - _scrubFollowLast < 260) return;
      const sr = scrollEl.getBoundingClientRect();
      if (!sr.width) return;
      const visLeft = sr.left + (_maskLW || 0);
      const visRight = sr.right - (_maskRW || 0);
      if (r.left >= visLeft && r.right <= visRight) return;   // on the page
      const pad = _furiGutter(sr.width);
      const delta = r.right - (sr.right - pad);
      if (Math.abs(delta) < 4) return;
      _scrubFollowLast = now;
      lastProgrammaticScrollTime = now;
      log('[scroll-trace] scrub follow delta=' + Math.round(delta));
      scrollEl.scrollBy({ left: delta, behavior: 'smooth' });
    } catch (_) {}
  };

  function isChunkVisible(chunk) {
    const cr = chunk.getBoundingClientRect();
    const sr = scrollEl.getBoundingClientRect();
    // Vertical-rl content: visible means the chunk's bounding rect
    // intersects the viewport horizontally.
    return cr.right > sr.left && cr.left < sr.right;
  }

  // Load the EPUB attached to the currently active title, if we haven't
  // already loaded that title. Returns true if a load was attempted.
  let currentTitleId = null;
  let _epubLoadPromise = null;   // in-flight load, to coalesce concurrent callers
  let _epubLoadTitleId = null;
  let _epubLoadSeq = 0;
  // True iff a cache file is gone/empty (OS evicted it). Conservative: only
  // reports missing when stat fails/zero on BOTH path forms.
  async function _fileMissing(path) {
    const fs = window.Capacitor?.Plugins?.Filesystem;
    if (!fs || !path) return false;
    const p = path.indexOf('file://') === 0 ? path : 'file://' + path;
    try { const s = await fs.stat({ path: p }); if (s && s.size > 0) return false; } catch (_) {}
    try { const s = await fs.stat({ path }); if (s && s.size > 0) return false; } catch (_) {}
    return true;
  }
  // Force the next tryLoadFromActiveTitle to reload this title even if it's the
  // one already rendered — used after Sync↓ re-downloads a title's read source in
  // place (same id, new content) so the reader doesn't keep the stale book.
  window.pagedInvalidateLoadedTitle = function (tid) { if (!tid || tid === currentTitleId) currentTitleId = null; };
  // "Generated text" chip: shown in read mode while the loaded book is a
  // SYNTHETIC one (built from the on-device transcription). Body-class gated
  // so it vanishes the moment a real book loads or the mode changes.
  // Japanese-only for now (user choice). Reflects the LOADED book: how much
  // of it was proofread (校正, ai-cleanup.js) when it was built.
  function _setSynthChip(on) {
    try {
      document.body.classList.toggle('kadoki-synth-book', !!on);
      let d = document.getElementById('synthBookChip');
      if (on && !d) {
        d = document.createElement('div');
        d.id = 'synthBookChip';
        document.body.appendChild(d);
      }
      if (!d) return;
      const done = window._synthBookLoadedAi || 0, total = window._synthBookLoadedCues || 0;
      const running = !!window.aiCleanup?.isRunning?.(currentTitleId);
      if (!(done > 0) || !(total > 0)) d.textContent = '生成テキスト';
      else if (done >= total) d.textContent = '校正済みテキスト';
      else d.textContent = (running ? '校正中 ' : '校正 ') + Math.floor(100 * done / total) + '%';
    } catch (_) {}
  }
  // ai-cleanup.js loads after this file; it calls this on every state change.
  window.__pagedRefreshSynthChip = () => { if (window._synthBookLoadedCues > 0) _setSynthChip(true); };

  async function tryLoadFromActiveTitle() {
    if (!window.titleStore || !window._activeTitleId) return false;
    // Don't reload the same book we already have — EXCEPT a growing synthetic
    // book that gained cues since this render (the transcriber's tick rebuilds
    // the file; append-only, so the reload keeps every position valid).
    if (window._activeTitleId === currentTitleId &&
        innerEl.querySelector('.reading-chunk')) {
      let grew = false;
      if (window._synthBookLoadedCues > 0) {
        try {
          const t0 = (await window.titleStore.list()).find(x => x.id === currentTitleId);
          const ec = t0?.attachments?.epub;
          grew = !!(ec?.auto && Number.isFinite(ec.cueCount) &&
                    ec.cueCount > window._synthBookLoadedCues + 5);
          // AI clean-up rewrote text since this render (same cue count).
          if (ec?.auto && (ec.aiCleaned || 0) !== (window._synthBookLoadedAi || 0)) grew = true;
        } catch (_) {}
      }
      if (!grew) return false;
      log('synthetic book grew — reloading');
    }
    const titleId = window._activeTitleId;
    // COALESCE concurrent loads. openView (visible load when restoring straight
    // into read mode) and pagedPrewarm (hidden preload) both fire on the same
    // title open; two concurrent loadEpubFromUri calls race on innerEl.innerHTML
    // → corrupted/empty render → BLACK reader. Reuse the in-flight load instead.
    // _epubLoadPromise is assigned SYNCHRONOUSLY (before any await) so the second
    // caller always sees it.
    if (_epubLoadPromise && _epubLoadTitleId === titleId) return _epubLoadPromise;
    _epubLoadTitleId = titleId;
    const seq = ++_epubLoadSeq;
    const own = () => seq === _epubLoadSeq && window._activeTitleId === titleId;
    own.latest = () => seq === _epubLoadSeq;
    // Overtaken: forget the half-loaded book so reopening it loads it afresh.
    // If a newer load is running, the screen and flags are already its own.
    const dropped = () => {
      log('load of ' + titleId + ' overtaken — dropped');
      if (seq !== _epubLoadSeq) return false;
      currentTitleId = null;
      innerEl.innerHTML = '';
      suppressScrollSave = false;
      return false;
    };
    _epubLoadPromise = (async () => {
      try {
        const titles = await window.titleStore.list();
        const t = titles.find(x => x.id === titleId);
        const ep = t?.attachments?.epub;
        if (!ep?.name || !(ep.uri || ep.cachePath)) return false;   // accept a synced cache copy, not just a uri
        if (!own()) return false;
        currentTitleId = titleId;
        // DURABILITY: a synced read source is a CACHE file (no uri); the OS can evict
        // CACHE. If it's gone but we know its Drive id, re-download it before loading.
        // The stored cachePath carries the container UUID of whichever install
        // synced it, so it is usually STALE: judging it "missing" and re-downloading
        // over the live container's good copy is what emptied the file (2026-10-01).
        // ensureLocalPath maps to the CURRENT container by the deterministic
        // filename and re-downloads only when that file is absent/incomplete.
        if (!ep.uri && ep.driveFileId && ep.size && window.driveSyncMedia?.ensureLocalPath) {
          try {
            const cur = await window.driveSyncMedia.ensureLocalPath(titleId, 'epub', ep, { background: false });
            if (cur) ep.cachePath = cur;
          } catch (e) { log('epub ensureLocalPath failed: ' + (e?.message || e)); }
        } else if (!ep.uri && ep.cachePath && window.rebaseContainerPath) {
          try { ep.cachePath = (await window.rebaseContainerPath(ep.cachePath)) || ep.cachePath; } catch (_) {}
        }
        if (!own()) return dropped();
        log(`Auto-load from active title: ${ep.name}`);
        const done = await loadEpubFromUri(ep.uri || null, ep.name, ep.cachePath || null, own);
        if (done === false && !own()) return dropped();
        window._synthBookLoadedCues = (ep.auto && Number.isFinite(ep.cueCount)) ? ep.cueCount : 0;
        window._synthBookLoadedAi = ep.auto ? (ep.aiCleaned || 0) : 0;
        _setSynthChip(!!ep.auto);
        return true;
      } catch (e) {
        log('tryLoadFromActiveTitle error: ' + (e?.message || e));
        return false;
      } finally {
        if (seq === _epubLoadSeq) { _epubLoadPromise = null; _epubLoadTitleId = null; }
      }
    })();
    return _epubLoadPromise;
  }

  // ---- Reader-entry cover (Workstream C, step 1) ----
  // An opaque panel (matching the reader's own #000 bg) held over the reader
  // while it loads + scrolls to position on ENTRY, then faded out once the
  // position is settled — so the user never sees the entry scroll. It's a CHILD
  // of the reader, so it's automatically hidden whenever the reader is (leaving
  // read mode needs no extra handling). Live audio-follow happens AFTER the
  // cover lifts, so the green-line tracking stays visible, as intended.
  let _readerCover = null;
  let _readerCoverHideT = null;
  let _readerDotsT = null;
  function _ensureReaderCover() {
    if (_readerCover && _readerCover.isConnected) return _readerCover;
    if (!viewEl) ensureView();
    _readerCover = document.createElement('div');
    _readerCover.id = 'readerEnterCover';
    Object.assign(_readerCover.style, {
      position: 'absolute', inset: '0',
      background: '#000', zIndex: '50',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      opacity: '0', pointerEvents: 'none',
      transition: 'opacity .18s ease'
    });
    // Pulsing dots — shown only if the cover lingers (slow load), so a fast
    // mode switch doesn't flash them. Styled in theme.css (#readerEnterCover).
    _readerCover.innerHTML =
      '<div class="rc-dots" style="display:flex;gap:9px;opacity:0;transition:opacity .3s ease;">' +
      '<span class="rc-dot"></span><span class="rc-dot"></span><span class="rc-dot"></span></div>';
    viewEl.appendChild(_readerCover);
    return _readerCover;
  }
  window.showReaderCover = function () {
    const c = _ensureReaderCover();
    if (_readerCoverHideT) { clearTimeout(_readerCoverHideT); _readerCoverHideT = null; }
    if (_readerDotsT) { clearTimeout(_readerDotsT); _readerDotsT = null; }
    c.style.transition = 'none';
    c.style.opacity = '1';
    void c.offsetWidth;                 // commit the opaque state before any fade
    c.style.transition = 'opacity .18s ease';
    const dots = c.querySelector('.rc-dots');
    if (dots) dots.style.opacity = '0';
    _readerDotsT = setTimeout(() => { if (dots) dots.style.opacity = '1'; }, 180);
    // Safety: never leave the cover up — reveal after a bounded wait even if the
    // settle signal never fires (position is best-effort by then).
    _readerCoverHideT = setTimeout(() => { try { window.hideReaderCover(); } catch (_) {} }, 4000);
  };
  window.hideReaderCover = function () {
    // The reader entry has settled (entry scroll painted, or the 4s safety) —
    // lift the boot cover too. No-op after the first reveal. Tying it here
    // means ANY path that ends the reader entry also reveals the app, so a
    // read-mode cold boot goes spinner → settled reader with no flash.
    try { window.revealApp && window.revealApp(); } catch (_) {}
    if (!_readerCover) return;
    if (_readerCoverHideT) { clearTimeout(_readerCoverHideT); _readerCoverHideT = null; }
    if (_readerDotsT) { clearTimeout(_readerDotsT); _readerDotsT = null; }
    _readerCover.style.opacity = '0';
    const dots = _readerCover.querySelector('.rc-dots');
    if (dots) dots.style.opacity = '0';
  };
  // Fade the cover out AFTER the entry scroll has actually painted (2 rAF).
  // audio → read with the narration running: the entry placement and the live
  // follow's first paint can each move the page; keep the cover up until the
  // page has stopped moving, so the reader appears already on the playing
  // line instead of turning a page right after it shows. Bounded.
  function _revealReaderSettledStill() {
    const t0 = performance.now();
    let last = scrollEl ? scrollEl.scrollLeft : 0, stillSince = t0;
    const tick = () => {
      const now = performance.now();
      const x = scrollEl ? scrollEl.scrollLeft : 0;
      if (Math.abs(x - last) > 0.5) { last = x; stillSince = now; }
      if (_readerHidden() || now - t0 > 1500 || (now - t0 > 400 && now - stillSince > 200)) { _revealReaderSettled(); return; }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  function _revealReaderSettled() {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      try { window.hideReaderCover(); } catch (_) {}
    }));
  }

  async function openView() {
    ensureView();
    window.showReaderCover();               // cover BEFORE reveal — entry scroll happens behind it
    viewEl.style.display = 'flex';
    viewEl.style.visibility = 'visible';   // reveal (layout already computed → no re-layout)
    viewEl.style.pointerEvents = 'auto';
    document.body.classList.add('has-paged-progress');
    positionPlayheadBtn();
    setTimeout(positionPlayheadBtn, 200);
    // CRITICAL: hide the LEGACY reader so it doesn't run audio sync
    // underneath us.
    const legacyView = document.getElementById('readingModeView');
    if (legacyView) legacyView.style.display = 'none';
    if (typeof window.shellShowChrome === 'function') window.shellShowChrome();
    else document.body.classList.remove('chrome-hidden');
    setPref(KEY_USE_PAGED, '1');
    installReadingRouteOverride();

    // Reset user-scroll timestamp so the initial center-on-card always
    // fires regardless of whether the user scrolled in a prior session.
    lastUserScrollTime = 0;

    // Auto-load EPUB from the active title.
    await tryLoadFromActiveTitle();

    // Run the cue-load + green-highlight setup once the EPUB chunks are
    // actually in the DOM. THE COLD-OPEN BUG: on "switch to read immediately
    // after opening a title", loadEpubFromUri can still be rendering chunks
    // when we reach here — a one-shot `if (.reading-chunk)` check would then
    // skip the ENTIRE setup and leave the reader unmarked until the user plays
    // a card (which warms the shared state, masking the race). Poll for the
    // chunks first, then retry the paint until it lands.
    let _openWaited = 0;
    const runReaderEnterSetup = async () => {
      if (_readerHidden()) return;       // left read mode
      if (!innerEl.querySelector('.reading-chunk')) {
        if (_openWaited < 4000) { _openWaited += 80; setTimeout(runReaderEnterSetup, 80); }
        return;
      }
      // Snapshot + CONSUME the card→read signal now, so it can never leak into a
      // later title-open (which must still land on the M1 bookmark).
      const _cameFromCardEntry = Number.isFinite(window._reentryCardCueIdx) && window._reentryCardCueIdx >= 0;
      window._reentryCardCueIdx = null;
      recompute();
      centerOnActiveCard();
      _scheduleEdgeMask(); // paint the leftover-column mask now that content is laid out
      // ENTRY LATENCY: consume the one-shot signals + re-arm BOTH cue gates
      // BEFORE the await below. (a) While audio plays, the live follow could
      // otherwise only repaint on the next cue CHANGE — up to a whole cue of
      // blank reader after a mode switch; re-armed gates make the very next
      // position event repaint. (b) On a warm same-title re-entry the cues +
      // maps from the previous visit are still loaded — paint NOW instead of
      // waiting out loadAudiobookCues' fetch/parse/validate.
      // ("Stay at read position" captures the read cue at dialog time, before
      // loadAudiobookCues wipes lastReadCueIdx — top priority.)
      const jumpCue = window._reentryAudioJumpCueIdx;
      window._reentryAudioJumpCueIdx = null;
      // audio → read: the live playhead time (shell.js), resolved against the
      // reader's own cue list each time it is asked — the list can be replaced
      // by loadAudiobookCues below.
      const jumpMs = window._reentryAudioJumpMs;
      window._reentryAudioJumpMs = null;
      _entryFromAudio = Number.isFinite(jumpMs);
      const cueAtMs = (ms) => {
        const cl = (pagedCues?.length ? pagedCues : (window.__abCues || []));
        if (!cl.length || !Number.isFinite(ms)) return -1;
        let lo = 0, hi = cl.length - 1;
        if ((cl[0].startMs ?? 0) > ms) return 0;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if ((cl[mid].startMs ?? 0) <= ms) lo = mid; else hi = mid - 1;
        }
        return lo;
      };
      const stayCue = window._reentryStayCueIdx;
      window._reentryStayCueIdx = null;
      lastHighlightedCue = -1;
      try { window._resetAbCueGate?.(); } catch (_) {}
      const _preferredCue = () => {
        const bm = (_bookmarkChunkIdx >= 0 && pagedChunkToCue &&
                    _bookmarkChunkIdx < pagedChunkToCue.length && pagedChunkToCue[_bookmarkChunkIdx] >= 0)
          ? pagedChunkToCue[_bookmarkChunkIdx] : -1;
        // The EXACT cue saved with the bookmark beats the paragraph's first cue.
        let exact = -1;
        try {
          const n = (pagedCues?.length ? pagedCues : (window.__abCues || [])).length;
          if (_bookmarkCueIdx >= 0 && _bookmarkCueIdx < n) {
            const c = (pagedCueToChunk && _bookmarkCueIdx < pagedCueToChunk.length) ? pagedCueToChunk[_bookmarkCueIdx] : -1;
            if (c < 0 || _bookmarkChunkIdx < 0 || Math.abs(c - _bookmarkChunkIdx) <= 2) exact = _bookmarkCueIdx;
          }
        } catch (_) {}
        const liveCue = Number.isFinite(jumpMs) ? cueAtMs(jumpMs) : -1;
        return (Number.isFinite(stayCue) && stayCue >= 0) ? stayCue
          : (liveCue >= 0) ? liveCue
          : (Number.isFinite(jumpCue) && jumpCue >= 0) ? jumpCue
          : (exact >= 0) ? exact
          : bm;
      };
      if (!_cameFromCardEntry && window._pagedCuesTitleId === window._activeTitleId &&
          ((pagedCues && pagedCues.length) || (window.__abCues || []).length)) {
        try { ensureGreenOnEnter(_preferredCue()); } catch (_) {}
      }
      await loadAudiobookCues();
      attachBgListener();
      if (_readerHidden()) return;       // bailed during await
      lastUserScrollTime = 0; // deliberate enter → always allow centering
      // CARD → READ: centerOnActiveCard (run above + re-run inside loadAudiobookCues)
      // is the SOLE positioner — it resolves the card's chunk for SRT-cards AND
      // deck-cards and has already painted + scrolled the card's EXACT line. Skip
      // ensureGreenOnEnter(bmCue): bmCue is the sparse-collapsed BOOKMARK cue
      // (1-2 lines off the card) and would fight + overwrite the correct card line
      // — the reported card↔read drift + oscillation. Re-assert once now that the
      // alignment maps + layout are fully ready, then stop.
      if (_cameFromCardEntry) {
        centerOnActiveCard();
        _revealReaderSettled();
        return;
      }
      // Plain reopen → land on the BOOKMARK line (the single anchor). A reentry
      // stay/jump choice still wins when one is present.
      // Recompute with the FRESH maps loadAudiobookCues just built (the warm
      // pre-await paint used the previous visit's maps).
      const preferred = _preferredCue();
      const cueN = (pagedCues?.length ? pagedCues : (window.__abCues || [])).length;
      if (cueN <= 0) { centerOnActiveCard(); _revealReaderSettled(); return; }
      // GUARANTEED green-on-enter, WITH RETRY. chunks, cues, and the alignment
      // map don't all become ready at the same instant on a cold open, so keep
      // re-attempting the paint until it actually lands — this is what "playing
      // a card first" did implicitly by warming the state. Yield the moment
      // audio starts (live audio-follow owns the highlight then) or the reader
      // is closed. ensureGreenOnEnter returns true on a successful paint, which
      // stops the retry.
      let _tries = 0;
      const tryPaint = () => {
        if (_readerHidden()) return;
        const ok = ensureGreenOnEnter(preferred);
        _tries++;
        // The FIRST attempt always runs (no blank gap on enter, even while
        // audio plays). Keep retrying only while it hasn't painted, under the
        // cap, AND audio isn't driving the highlight live — once _bgPlaying is
        // true, __onPagedCueUpdate owns the paint and retries would fight it.
        if (!ok && _tries < 45 && !window._bgPlaying) setTimeout(tryPaint, 120);
      };
      tryPaint();
      // The paint can succeed with the line just OFF the reading area — under
      // an edge mask, or a column past the edge — because "painted" only means
      // the range resolved. Re-check once the layout has settled and pull it
      // back in. Three passes: late images and font loading can move it again.
      for (const d of [320, 900, 1800]) setTimeout(_ensureHighlightOnScreen, d);
      if (_entryFromAudio) { _entryFromAudio = false; _revealReaderSettledStill(); }
      else _revealReaderSettled();
    };
    // First attempt on the next FRAME (the old flat 80ms was pure added
    // latency — the chunk poll inside already handles a not-yet-rendered book).
    requestAnimationFrame(() => { runReaderEnterSetup(); });
  }
  // Synchronously persist the reader's current position. Called on EVERY exit
  // from the reader (closeView, mode-switch away, app background) because the
  // 400ms debounced save in setupScrollTracking is otherwise LOST if the user
  // closes/switches within 400ms of their last page-turn — the EPUB-only
  // "position not saved reliably" cause (EPUB-only has no cue cursor, so the
  // per-book scrollLeft is its ONLY restore anchor; it restores pixel-exact).
  function flushReadPosition() {
    try {
      if (!currentName || !scrollEl) return;
      _clearBookmarkTimer();     // a pending settle must not fire against the next book
      _saveBookmarkNow(true);    // force: capture the exact line even though shell may have already cleared mode-read
      if (_canSaveReadScroll()) setPref(KEY_LAST_SCROLL_PREFIX + currentName, scrollEl.scrollLeft);
      if (lastReadCueIdx >= 0 && typeof window.persistReadCue === 'function') {
        window.persistReadCue(lastReadCueIdx);
      }
    } catch (_) {}
  }
  // Exposed for shell.js: it must flush BEFORE its synchronous visibility flip
  // hides the reader — the shell:mode-change listener below sees the view
  // already hidden (pagedShown=false) and skips, which silently killed the
  // leave-read flush on every in-app switch AND on the background→audio
  // auto-switch (whose handler hides the view before our own visibilitychange
  // handler gets to run).
  window.flushReadPosition = flushReadPosition;
  function closeView() {
    flushReadPosition();
    if (viewEl) { viewEl.style.visibility = 'hidden'; viewEl.style.pointerEvents = 'none'; }  // hide but KEEP layout
    try { clearCueHighlight(); } catch (_) {}   // drop the green so it can't bleed on the hidden-but-laid-out reader (iOS WebKit)
    // Same for the dict-lookup highlight: its geometry overlay rects live in
    // viewEl and survive re-renders — leaving read mode with a lookup painted
    // left a ghost green blob floating over the next view.
    try { window._clearReaderDictHighlight?.(); } catch (_) {}
    document.body.classList.remove('has-paged-progress');
  }

  // Re-enable card-change sync: when the active card changes (via swipe
  // in card mode, or audio-driven cue→card mapping), update the reader's
  // highlight + position. The 5-second user-scroll grace period inside
  // centerOnActiveCard prevents this from yanking the view when the user
  // is reading independently.
  function hookCardSync() {
    const original = window.notifyCardIndexChanged;
    window.notifyCardIndexChanged = function (idx) {
      try { if (typeof original === 'function') original(idx); } catch (e) {}
      // Keep the shared "current subtitle" in sync when the active card IS a
      // cue (SRT-cards titles: card index === cue index). Then read-mode enter
      // and the audio-follow highlight all reference the same current line.
      try {
        const cues = (pagedCues?.length ? pagedCues : (window.__abCues || []));
        if (Number.isFinite(idx) && idx >= 0 && idx < cues.length &&
            cues[idx]?.text && window.allNotes?.[idx]?.expression === cues[idx].text) {
          window._lastAudioCueIdx = idx; window._lastAudioCueTitleId = window._activeTitleId;
        }
      } catch (e) {}
      if (!_readerHidden()) {
        try { centerOnActiveCard(); } catch (e) {}
      }
    };
  }

  // Mode-switch handler. Shell fires `shell:mode-change` with detail.mode
  // ∈ {card, read, audio}. The paged reader is a free-floating view, not
  // managed by shell — so we hide it whenever the user switches away,
  // and re-show on read. Without this, the paged reader stayed visible
  // covering the card/audio views.
  function hookModeSwitch() {
    window.addEventListener('shell:mode-change', (e) => {
      const mode = e?.detail?.mode;
      // Refresh the progress strip on EVERY mode change so the format
      // flips immediately (card N/total → audio mm:ss/mm:ss → read
      // chars/total). updateProgress's mode detection reads body
      // classes; shell sets those before firing this event.
      try { updateProgress({ cueIdx: window._lastAudioCueIdx ?? -1 }); } catch (_) {}
      if (!viewEl) return;
      const pagedShown = !_readerHidden();
      if (mode === 'read') {
        // Show progress strip only when paged reader is the active view.
        if (pagedShown) document.body.classList.add('has-paged-progress');
      } else {
        // Leaving read mode → flush position BEFORE hiding, so a quick
        // read→audio/card switch can't drop the last page-turn.
        if (pagedShown) { flushReadPosition(); viewEl.style.visibility = 'hidden'; viewEl.style.pointerEvents = 'none'; }
        document.body.classList.remove('has-paged-progress');
      }
    });
  }

  // Hook into READ-tab routing: override window.openReadingMode so tapping
  // the READ tab opens the paged reader instead of the legacy scroll reader.
  // Idempotent (guarded via window._openReadingModeLegacy) so we can call
  // it both at boot (if pref already set) AND the moment the user opts in
  // mid-session (so they don't have to relaunch).
  function installReadingRouteOverride() {
    if (window._openReadingModeLegacy) return; // already installed
    const legacy = window.openReadingMode;
    if (typeof legacy !== 'function') return;
    window._openReadingModeLegacy = legacy;
    window.openReadingMode = async function () {
      openView();
    };
    log('Paged reader override active');
  }

  async function maybeInstallReadingRouteOverride() {
    // Paged reader is now the ONLY reader. The KEY_USE_PAGED toggle has
    // been removed from Preferences; we install the route override
    // unconditionally at boot. The legacy horizontal reader is dead
    // code path-wise but its source stays on disk for fallback.
    installReadingRouteOverride();
    try { if (PREF) await setPref(KEY_USE_PAGED, '1'); } catch (_) {}
  }

  // Allow Preferences to flip the switch back to the legacy reader.
  async function disablePagedReader() {
    await setPref(KEY_USE_PAGED, '0');
    if (window._openReadingModeLegacy) {
      window.openReadingMode = window._openReadingModeLegacy;
    }
    closeView();
  }

  // Find the cue under the RIGHTMOST visible chunk, paint it green
  // (reader-selection highlight), and play from its startMs. If the
  // audiobook isn't already loaded into BackgroundAudio, bg.play({url})
  // loads it as part of the same call — bg.seek() alone is a no-op
  // until audio is loaded, which was the "toast but no audio" symptom.
  window.pagedSetPlayheadFromView = async function () {
    const note = (m) => { log(m); try { console.log('[reader-paged] ' + m); } catch (_) {} };
    note('pagedSetPlayheadFromView invoked');
    if (_readerHidden()) {
      try { window.showToast?.('Reader not open', 1800); } catch (_) {}
      return;
    }
    if (!scrollEl || !chunks?.length) {
      try { window.showToast?.('No content loaded', 1800); } catch (_) {}
      return;
    }
    const _vis = _visibleChunkRects();
    let chosen = null, chosenRight = -Infinity;
    const visibleCount = _vis.list.length;
    for (const v of _vis.list) {
      if (v.r.right > chosenRight) { chosen = v.ch; chosenRight = v.r.right; }
    }
    note('setPlayhead: ' + visibleCount + ' visible chunks');
    if (!chosen) {
      try { window.showToast?.('No visible text', 1800); } catch (_) {}
      return;
    }
    const nearest = findNearestChunkCue(chosen);
    try { window._diag?.('[paged-diag] setPlayheadFromView chunk#' + chunks.indexOf(chosen) + '/' + chunks.length + ' → ' + JSON.stringify(nearest) + ' mapped=' + (pagedChunkToCue ? pagedChunkToCue[chunks.indexOf(chosen)] : 'nomap') + ' cues=' + (pagedCues?.length || 0) + '/' + ((window.__abCues || []).length)); } catch (_) {}
    if (!nearest) {
      try { window.showToast?.('No audio cue here', 1800); } catch (_) {}
      return;
    }
    // Recover the full cue object from whichever cues source matched.
    const cuesSrc = (pagedCues?.length ? pagedCues : (window.__abCues || []));
    const fullCue = cuesSrc[nearest.idx];
    if (!fullCue) {
      try { window.showToast?.('Cue data missing', 1800); } catch (_) {}
      return;
    }
    // Park the karaoke indicator on the chosen cue. No green text: the old
    // reader-selection paint here was never cleared by the follow, so it sat
    // on this line while the audio moved on (the "wrong green").
    clearSelection();
    selectedCue = { cue: fullCue, idx: nearest.idx, chunk: chosen };
    // Reset BOTH cue gates so the indicator FOLLOWS as audio advances —
    // legacy abUpdateCueDisplay's own `idx===abCurrentCueIdx` gate would
    // otherwise swallow the first update. See pagedPlayFromCue.
    try {
      const _pr = setCueRangeHighlight(chosen, fullCue.text || '');
      if (_pr) window.wordHighlight?.readerCuePainted(_pr, fullCue);
    } catch (_) {}
    lastHighlightedCue = -1;
    try { window._resetAbCueGate?.(); } catch (_) {}
    note('setPlayhead → cue#' + nearest.idx + ' "' + (fullCue.text||'').slice(0,30) +
         '" at ' + Math.round(nearest.startMs) + 'ms');
    // Resolve the audio file path + URL. Must come from somewhere even
    // when the user hasn't opened audio mode yet — otherwise bg.play has
    // no source and silently does nothing.
    const audioPath = pagedAudioPath || window.__abAudioPath || null;
    if (!audioPath) {
      try { window.showToast?.('No audio paired', 1800); } catch (_) {}
      return;
    }
    // BackgroundAudio's native player takes a raw file:// URL, NOT
    // Capacitor.convertFileSrc (which produces a capacitor:// webview
    // URL that AVPlayer can't open — OSStatus 2003334207 = 'what').
    const url = audioPath.startsWith('file://') ? audioPath : ('file://' + audioPath);
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (!bg) {
      try { window.showToast?.('Audio plugin missing', 1800); } catch (_) {}
      return;
    }
    try {
      await bg.play({
        url,
        startMs: Math.round(nearest.startMs),
        rate: window.audioPlaybackRate || 1
      });
    } catch (e) {
      note('bg.play error: ' + e.message);
      try { window.showToast?.('Play error: ' + e.message, 2200); } catch (_) {}
      return;
    }
  };

  // Right-edge visible chunk (the line the user is on in vertical-rl) —
  // shared by the read-mode PLAY resolvers below. null when hidden/empty.
  function _visibleEdgeChunk() {
    if (_readerHidden() || !scrollEl || !chunks?.length) return null;
    let chosen = null, chosenRight = -Infinity;
    for (const v of _visibleChunkRects().list) {
      if (v.r.right > chosenRight) { chosen = v.ch; chosenRight = v.r.right; }
    }
    return chosen;
  }
  // Audio start (ms) for the page the user is LOOKING AT, resolved exactly
  // like the "set playhead" button (alignment map → position-bounded text
  // match → estimates). Read-mode PLAY uses it when the read cursor is
  // unknown — the old chain fell through to the ACTIVE CARD's start, which
  // on a cold boot could still be card 0 = the beginning of the book.
  window._pagedVisibleCueStartMs = function () {
    try {
      const chunk = _visibleEdgeChunk();
      if (!chunk) return null;
      const nearest = findNearestChunkCue(chunk);
      return (nearest && Number.isFinite(nearest.startMs)) ? nearest.startMs : null;
    } catch (_) { return null; }
  };
  // How far into the book the visible page is (0..1 by raw chars). NaN when
  // the reader isn't showing. Lets PLAY reject a "book start" resolution
  // while the reader is visibly deep in the book.
  window._pagedVisibleFrac = function () {
    try {
      const chunk = _visibleEdgeChunk();
      if (!chunk) return NaN;
      const lastC = chunks[chunks.length - 1];
      const total = (parseInt(lastC.dataset.charOffset || '0', 10) || 0) +
                    (parseInt(lastC.dataset.charLen || '0', 10) || 0);
      const off = parseInt(chunk.dataset.charOffset || '-1', 10);
      if (!(total > 0) || off < 0) return NaN;
      return Math.max(0, Math.min(1, off / total));
    } catch (_) { return NaN; }
  };

  window.openPagedReader     = openView;
  window.closePagedReader    = closeView;
  window.disablePagedReader  = disablePagedReader;

  // Externally-callable: jump audio to a specific cue and paint it
  // green. Used by the dict popup's "Set playhead" button so the
  // behavior matches exactly what the floating playhead button used
  // to do. Validates the cue index, paints the selection highlight
  // immediately so the user sees a result before audio starts, and
  // resets lastHighlightedCue so the subsequent cue-active updates
  // from the position listener fire reliably (avoids the "next cue
  // plays but isn't highlighted" pattern).
  // Centered-scroll variant for explicit jumps (audio→read reentry
  // "Keep current audiobook position" choice, future jump-to-percent
  // flows). Unlike autoScrollForRange which right-justifies the cue
  // at the viewport's reading edge, this centers the chunk in the
  // viewport so the user can read forward AND back without the cue
  // hugging an edge. Also paints the cue-active highlight on the
  // chunk so the user can immediately see WHERE the playhead is.
  window.pagedCenterOnCue = function (cueIdx) {
    if (!Number.isFinite(cueIdx)) return false;
    if (_readerHidden()) return false;
    const cuesSrc = (pagedCues?.length ? pagedCues : (window.__abCues || []));
    const cue = cuesSrc[cueIdx];
    if (!cue) return false;
    // Deliberate jump → allow the book-wide fallback so we always land somewhere.
    const chunk = resolveCueChunk(cueIdx, cue.text || '', true);
    if (!chunk) {
      log('pagedCenterOnCue: no chunk for cue ' + cueIdx);
      return false;
    }
    // Paint the marker exactly at the new playhead. Word-timed cue → park the
    // karaoke glow (the follow look); w-less → the block cue-active highlight.
    try {
      const _jKw = !!(cue && window.wordHighlight);
      const _jr = setCueRangeHighlight(chunk, cue.text, _jKw);
      if (_jKw && _jr) { try { window.wordHighlight.readerCuePainted(_jr, cue); } catch (_) {} }
    } catch (_) {}
    // Reset the highlight-cue gate so the next position event (when
    // user resumes audio from here) actually paints — without this,
    // the listener's idx === lastHighlightedCue early return can
    // swallow the first cue advance.
    lastHighlightedCue = cueIdx;
    try { scrollChunkNearRightWithContext(chunk); } catch (e) {
      log('pagedCenterOnCue scroll err: ' + e.message);
    }
    return true;
  };

  // Scroll the chunk into "near-right" position with ~3 line-widths
  // of previously-read text visible to the right of it. In vertical-rl
  // the reading direction is right→left across columns, so the right
  // side of the viewport holds OLDER text. Putting the active chunk
  // near (but not flush against) the right edge anchors the user with
  // a tiny strip of "what I just read" context.
  //
  // Hardened against the vertical-rl scroll-blackout bug class:
  //   1. behavior: 'smooth' — the only safe scroll mode in vertical-rl
  //      (see [[reference-paged-reader-scroll-blackout]] memory).
  //   2. Sanity-check the computed delta — if it's absurdly large
  //      (>200k px, the symptom of a stale chunk reference or short-
  //      cue false match), bail out instead of scrolling into the
  //      void.
  //   3. After the smooth scroll, schedule a verification pass at
  //      ~600 ms: if the chunk STILL isn't visible (the scroll
  //      animation got eaten by some race), re-issue the scroll.
  function scrollChunkNearRightWithContext(chunk, contextLines, opts) {
    if (!chunk || !scrollEl) return;
    const mySeq = ++_scrollSeq;   // newest scroll wins; stale verifiers below bail
    if (typeof contextLines !== 'number') contextLines = 3;
    const cr = chunk.getBoundingClientRect();
    const sr = scrollEl.getBoundingClientRect();
    if (!cr.width || !sr.width) return;
    // In vertical-rl each "line" is actually one COLUMN of text. The
    // chunk's own width approximates one column for single-paragraph
    // cues; for multi-line chunks computedStyle.lineHeight is more
    // accurate. Try lineHeight first, fall back to chunk width.
    let lineHeightPx = 0;
    try {
      const cs = getComputedStyle(innerEl);
      lineHeightPx = parseFloat(cs.lineHeight);
      if (!Number.isFinite(lineHeightPx) || lineHeightPx <= 0) {
        const fs = parseFloat(cs.fontSize) || 18;
        lineHeightPx = fs * 1.8; // matches the CSS rule for innerEl
      }
    } catch (_) { lineHeightPx = 40; }
    const contextPx = lineHeightPx * contextLines;
    const pad = _furiGutter(sr.width);   // unified furigana gutter
    const targetRightX = sr.right - pad - contextPx;
    const idealDelta = cr.right - targetRightX;
    // Clamp so the chunk's LEFT edge stays at least pad inside the
    // viewport — a multi-line chunk wider than (viewport - context)
    // would otherwise be partially pushed off-screen to the left,
    // which is the "highlight slightly off the screen" symptom the
    // user reported. Trade context for visibility when forced.
    const minDelta = cr.right - sr.right + pad;
    const maxDelta = cr.left - sr.left - pad;
    let delta = idealDelta;
    if (delta > maxDelta) delta = maxDelta; // chunk too wide; clamp to keep left visible
    if (delta < minDelta) delta = minDelta; // chunk already fits; just align right edge
    // Bail on absurd deltas — symptom of stale chunk refs or a
    // findChunkForText false match. Don't scroll into the void.
    if (Math.abs(delta) > 200000) {
      if (opts && opts.allowFarJump) {
        // Deliberate reopen to a known chunk in a LONG book — a huge delta is
        // legitimate, not a stale-ref bug. Move by it and let the browser clamp
        // to the valid range (NEVER abort to 0). Works on either scrollLeft sign.
        lastProgrammaticScrollTime = Date.now();
        scrollEl.scrollLeft += delta;
        // Self-heal: this is the deep-bookmark cold-open path (the most
        // layout-fragile moment) and the single set above can be eaten by a
        // post-restore reflow on a slow WKWebView. Re-verify at ~600 ms and
        // re-apply against the fresh rect, exactly like the smooth path below.
        setTimeout(() => {
          if (mySeq !== _scrollSeq) return;   // superseded by a newer scroll
          try {
            const cr2 = chunk.getBoundingClientRect();
            const sr2 = scrollEl.getBoundingClientRect();
            if (!cr2.width || !sr2.width) return;
            const visible = cr2.right > sr2.left && cr2.left < sr2.right;
            if (!visible) {
              lastProgrammaticScrollTime = Date.now();
              scrollEl.scrollLeft += (cr2.right - (sr2.right - pad - contextPx));
            }
          } catch (_) {}
        }, 600);
        return;
      }
      log('scrollChunkNearRightWithContext: absurd delta=' + Math.round(delta) + ' — aborting');
      return;
    }
    if (Math.abs(delta) < 4) return; // already there
    lastProgrammaticScrollTime = Date.now();
    log('[scroll-trace] scrollChunkNearRightWithContext delta=' + Math.round(delta) + (opts && opts.instant ? ' (instant)' : ''));
    if (opts && opts.instant) {
      // Rotation / fold: the layout just changed under the reader, so an
      // ANIMATED scroll is the "rush" the user sees — half a second of the
      // page racing to find the line. A direct scrollLeft set lands in the
      // same frame. (Direct set, never scrollBy({behavior:'instant'}), which
      // blanks the viewport — see the verification note below.)
      scrollEl.scrollLeft += delta;
    } else {
      scrollEl.scrollBy({ left: delta, behavior: 'smooth' });
    }
    // Verification pass: if the chunk still isn't visible 600 ms
    // later (smooth scroll should complete in ~400 ms), re-issue
    // a one-shot direct scrollLeft set to force the position. This
    // recovers from the "black viewport" case where the smooth
    // animation got swallowed.
    setTimeout(() => {
      if (mySeq !== _scrollSeq) return;   // superseded by a newer scroll
      try {
        const cr2 = chunk.getBoundingClientRect();
        const sr2 = scrollEl.getBoundingClientRect();
        const visible = cr2.right > sr2.left && cr2.left < sr2.right;
        if (!visible) {
          log('[scroll-trace] verification failed — forcing scrollLeft');
          // Direct scrollLeft set — NOT scrollBy({behavior:'instant'})
          // which blanks the viewport. Setting scrollLeft directly
          // is safer per the same memory.
          const fixDelta = cr2.right - (sr2.right - pad - contextPx);
          scrollEl.scrollLeft += fixDelta;
        }
      } catch (_) {}
    }, 600);
  }

  window.pagedPlayFromCue = async function (cueIdx) {
    log('pagedPlayFromCue cueIdx=' + cueIdx);
    try { const c0 = (pagedCues?.length ? pagedCues : (window.__abCues || []))[cueIdx]; window._diag?.('[paged-diag] pagedPlayFromCue cueIdx=' + cueIdx + ' startMs=' + (c0 && c0.startMs) + ' text=' + ((c0 && c0.text) || '').slice(0, 20) + ' lastAudio=' + window._lastAudioCueIdx + ' readCue=' + lastReadCueIdx); } catch (_) {}
    if (!Number.isFinite(cueIdx)) {
      log('pagedPlayFromCue: invalid cueIdx');
      return false;
    }
    const cuesSrc = (pagedCues?.length ? pagedCues : (window.__abCues || []));
    const cue = cuesSrc[cueIdx];
    if (!cue || !Number.isFinite(cue.startMs)) {
      log('pagedPlayFromCue: cue not found or no startMs');
      try { window.showToast?.('Cue not found', 1600); } catch (_) {}
      return false;
    }
    const audioPath = pagedAudioPath || window.__abAudioPath || null;
    if (!audioPath) {
      try { window.showToast?.('No audio paired', 1600); } catch (_) {}
      return false;
    }
    // Find the chunk for the cue (paged map first, then text search
    // fallback). Paint the green selection highlight FIRST so the
    // user sees the result immediately, even before audio actually
    // starts playing.
    let chunk = null;
    if (pagedCueToChunk && pagedCueToChunk[cueIdx] >= 0) {
      chunk = chunks[pagedCueToChunk[cueIdx]] || null;
    }
    if (!chunk) chunk = findChunkForText(cue.text);
    if (chunk) {
      // Paint the same way the audio follow would: word-timed cues take the
      // karaoke glow ONLY (kwOnly) — the unconditional block paint here made
      // Set-playhead flash the whole passage green for a second until the
      // follow's kwOnly repaint cleared it.
      try {
        const kwOnly = !!(cue && window.wordHighlight);
        const range = setCueRangeHighlight(chunk, cue.text || '', kwOnly);
        if (kwOnly && range) { try { window.wordHighlight?.readerCuePainted(range, cue); } catch (_) {} }
      } catch (e) {}
    }
    // Reset BOTH cue gates so the position listener re-renders and re-fires
    // __onPagedCueUpdate for the landing cue — even when the audio lands on the
    // SAME index that was already current. The paged gate alone isn't enough:
    // the LEGACY abUpdateCueDisplay has its own `idx === abCurrentCueIdx` early
    // return that swallows the update upstream (the "Set Playhead → line not
    // green" bug). _resetAbCueGate (reading-mode.js) clears the legacy one.
    lastHighlightedCue = -1;
    try { window._resetAbCueGate?.(); } catch (_) {}
    // Construct play URL + adjusted startMs (AUDIO_START_OFFSET_MS
    // compensates MP3 frame alignment + SRT-imprecision so the first
    // word of the cue isn't clipped).
    const url = audioPath.startsWith('file://') ? audioPath : 'file://' + audioPath;
    const startMs = Math.max(0, Math.round(cue.startMs) - (window.AUDIO_START_OFFSET_MS || 0));
    const bg = window.Capacitor?.Plugins?.BackgroundAudio;
    if (!bg) {
      try { window.showToast?.('Audio plugin missing', 1600); } catch (_) {}
      return false;
    }
    try {
      await bg.play({ url, startMs, rate: window.audioPlaybackRate || 1 });
      log('pagedPlayFromCue: bg.play resolved startMs=' + startMs);
      return true;
    } catch (e) {
      log('pagedPlayFromCue: bg.play failed ' + e?.message);
      try { window.showToast?.('Play error: ' + e?.message, 2000); } catch (_) {}
      return false;
    }
  };

  // Hook invoked by the legacy reading-mode.js position handler on every
  // audio cue change. Legacy already owns the BackgroundAudio 'position'
  // listener and computes the active cue index against `abCues`; rather
  // than register a second listener (which fought legacy for the same
  // CSS.highlights 'cue-active' key and lost the race), we piggyback.
  // Receives (idx, cue) — `cue` may be null when idx<0.
  // Foreground-return hook (reading-mode.js visibilitychange): the hidden
  // fast-paths skip highlight paint / autoscroll / strip updates, so force
  // the next cue update to treat its cue as fresh and repaint + catch the
  // reader up to wherever the playhead got to while the screen was off.
  window.__pagedForceCueRepaint = function () {
    lastHighlightedCue = -1;
    // Mid-scrub the native position events that would normally carry the
    // repaint are blocked (the finger owns the paint) — repaint through the
    // scrub itself, else the indicator stays gone until the next cue.
    if (_scrubS) { try { _scrubS.lastIdx = -1; scrubMove(_scrubS.lastDx || 0); } catch (_) {} return; }
    try { updateProgress({ cueIdx: window._lastAudioCueIdx ?? -1 }); } catch (_) {}
  };

  // ── follow-freeze watchdog ────────────────────────────────────────────────
  // The reader follow has wedged through several distinct paths (stale play
  // flags, swallowed gate resets, mid-session cue reloads) and each fix left
  // another. This is the belt-and-suspenders: while the reader is VISIBLE and
  // audio is PLAYING, compare the cue at the live playhead against the last
  // painted cue every 2s — if they disagree and the follow hasn't painted for
  // >2.5s, force a repaint through the normal hook (gates reset first) and
  // log the wedge so the root cause is identifiable from a device session.
  // NATIVE-TRUTH version: the first watchdog trusted the JS mirrors
  // (_bgPlaying / _lastBgPosMs), which are fed by the SAME listener plumbing
  // the follow chain hangs off — when that plumbing starves, the mirrors
  // freeze and the watchdog starved with the exact wedge it was monitoring
  // (the "still freezes, mode-switch fixes it" report). Poll bg.getState()
  // directly instead: it cannot lie and cannot starve. Each tick also HEALS
  // the downstream layers from that truth — the play-state/position mirrors
  // and the karaoke clock (feedPosition, a no-op while live events are
  // healthy) — so the glow keeps gliding even if every listener died.
  let _lastFollowPaintAt = 0;
  let _wdBusy = false;
  setInterval(async () => {
    try {
      if (_wdBusy || _readerHidden() || document.hidden) return;
      const bg = window.Capacitor?.Plugins?.BackgroundAudio;
      if (!bg?.getState) return;
      _wdBusy = true;
      let s = null;
      try { s = await bg.getState(); } catch (_) {}
      try {
        if (s && s.durationMs > 0 && window._activeTitleId) {
          window._abKnownDur = { tid: window._activeTitleId, ms: Math.floor(s.durationMs) };
          _rememberDurMs(s.durationMs);
        }
      } catch (_) {}
      _wdBusy = false;
      if (!s || !s.playing || !(Number(s.positionMs) > 0)) return;
      const pos = Number(s.positionMs);
      // Heal the mirrors (only when they've actually gone quiet — a healthy
      // event stream refreshes them several times a second).
      window._bgPlaying = true;
      if (!window._lastBgPosAt || Date.now() - window._lastBgPosAt > 1500) {
        window._lastBgPosMs = pos;
        window._lastBgPosTitle = window._activeTitleId;
        window._lastBgPosAt = Date.now();
      }
      try { window.wordHighlight?.feedPosition?.(pos, true); } catch (_) {}
      const cues = (pagedCues?.length ? pagedCues : (window.__abCues || []));
      if (!cues.length || !window.srtParser?.findCueAtTime) return;
      const idx = window.srtParser.findCueAtTime(cues, pos);
      if (idx < 0 || idx === lastHighlightedCue) return;       // in a gap / follow current
      if (Date.now() - _lastFollowPaintAt < 1600) return;      // cue boundary in flight
      try {
        window.debugLog?.('[follow-watchdog] wedged: liveCue=' + idx + ' painted=' + lastHighlightedCue +
          ' lastPaint=' + (_lastFollowPaintAt ? (Date.now() - _lastFollowPaintAt) + 'ms ago' : 'never') +
          ' mirrors: bgPlaying=' + window._bgPlaying + ' posAge=' +
          (window._lastBgPosAt ? Date.now() - window._lastBgPosAt : -1) + 'ms');
      } catch (_) {}
      try { window._resetAbCueGate?.(); } catch (_) {}
      lastHighlightedCue = -1;
      try { window.__onPagedCueUpdate(idx, cues[idx], pos); } catch (_) {}
      _lastFollowPaintAt = Date.now();
    } catch (_) { _wdBusy = false; }
  }, 1500);

  // Growing synthetic book, mid-session runway: when the playhead nears the
  // end of the LOADED text while transcription continues ahead, reload the
  // rebuilt book in place (append-only → every position and the audio-follow
  // survive). Throttled hard; the entry-time reload handles the common case.
  function _maybeExtendSynthBook(cueIdx, force) {
    try {
      if (!(window._synthBookLoadedCues > 0) || _readerHidden()) return;
      if (!Number.isFinite(cueIdx) || cueIdx < window._synthBookLoadedCues - 30) return;
      const now = Date.now();
      // `force` (playhead ALREADY past the loaded frontier — the follow is
      // actively stalled on it): 8s floor instead of the easy 45s throttle.
      if (window._synthExtendAt && now - window._synthExtendAt < (force ? 8000 : 45000)) return;
      const total = (window.__abCues || []).length;
      if (force ? (total <= window._synthBookLoadedCues) : (total <= window._synthBookLoadedCues + 30)) return;
      window._synthExtendAt = now;
      currentTitleId = null;              // defeat the same-book guard → full reload path
      tryLoadFromActiveTitle();
    } catch (_) {}
  }

  window.__onPagedCueUpdate = function (idx, cue, positionMs) {
    // Drag-scrub in progress: the finger owns the paint. Native position
    // events (grain starts, or live audio in visual-only mode) would otherwise
    // repaint the AUDIO cue over the finger's cue several times a second.
    if (window._readerScrubbing && !_scrubPainting) return;
    try { _maybeExtendSynthBook(idx); } catch (_) {}
    // Update the top-left progress strip regardless of whether the
    // paged reader view is visible — the strip lives at body level
    // and is visible across all modes (card / read / audio). User
    // wanted the counter to track current playhead position even
    // outside read mode.
    if (Number.isFinite(idx) && idx >= 0) {
      // Audio chars: credit cue text length as the playhead advances — but
      // each consumed character must land in exactly ONE stats bucket, the
      // mode the user consumed it in:
      //   audio mode (incl. screen-off/pocket listening) → AUDIO chars, here;
      //   read mode with audio (read-along/whispersync)  → READ chars, via
      //     noteReadPosition further down — crediting AUDIO here too counted
      //     every read-along minute twice ("audio chars ~double" bug: audio
      //     TIME only accrues in mode-audio, so the audio panel showed ~2x
      //     the chars its own clock could account for);
      //   card mode → NEITHER (SRT clips share the plugin and set _bgPlaying
      //     but browsing cards isn't listening).
      // document.hidden overrides mode-read: a pocketed listen whose
      // background auto-switch didn't land still counts as audio (the
      // read-along credit below is skipped while hidden, so no double).
      // Only a CONTINUOUS advance counts: the first cue of a session (no
      // baseline) or a seek (big TIME gap) re-baselines WITHOUT crediting, so
      // the whole range can never dump in at once. The baseline is reset on
      // each audio-mode entry (openAudiobookMode).
      const listening = window._bgPlaying &&
                        !document.body.classList.contains('mode-card') &&
                        (document.hidden || !document.body.classList.contains('mode-read'));
      {
        const cuesS = (window.pagedCues?.length ? window.pagedCues : window.__abCues) || [];
        const prev = window._lastAudioCueIdxForStats ?? -1;
        // Capture the CURRENT playhead + wall clock, and read the PRIOR
        // baseline before overwriting it below.
        const nowWall = Date.now();
        const rate = parseFloat(window.audioPlaybackRate) || 1;
        const lastWall = window._audioStatsLastWallMs ?? 0;
        const lastPos  = window._audioStatsLastPosMs ?? -1;
        // The previous transition must ALSO have been a listening one: a span
        // traversed in a non-listening context (card browsing) must anchor on
        // the first listening transition, never lump-credit.
        const wasListening = window._audioStatsPrevListening === true;
        // Manual seek/swipe/jump → the jumped-over span was not heard; anchor
        // without crediting (high-water still advances). CONSUME-based, not
        // just time-based: a stamp NEWER than the last recorded transition
        // means the seek's landing transition hasn't fired yet — seeks issued
        // while PAUSED emit no position event until resume, which can be
        // minutes/hours later, and the pause-inflated continuity allowance
        // would otherwise lump-credit the whole jumped span.
        const _seekTs = window._audioStatsSeekTs || 0;
        const seekRecent = (nowWall - _seekTs < 1600) || (_seekTs > lastWall);
        const posMs = Number.isFinite(positionMs) ? positionMs : (cuesS[idx]?.startMs ?? 0);
        if (listening && window.stats?.incrementAudioChars && idx > prev) { // credit FORWARD advances only
          // CONTINUITY CHECK (replaces the old cue-start-time gap ≤ 3000ms,
          // which compared cue DURATIONS and silently dropped every cue
          // longer than 3 s — undercounting real listening by ~half).
          //
          // The right question isn't "how long is this cue" but "did the
          // playhead actually traverse this span in real time, or did the
          // user SEEK?". Compare playhead advance to wall-clock advance,
          // scaled by playback rate: continuous listening moves the
          // playhead ≈ wall × rate; a forward seek moves it far more than
          // elapsed real time allows. This also credits screen-off /
          // background listening correctly (wall and playhead both advance
          // together across a long suspended gap), and treats pause→resume
          // as continuous (playhead barely moved while wall ran on).
          let continuous = false;
          if (wasListening && prev >= 0 && lastWall > 0 && lastPos >= 0) {
            const playheadAdvance = posMs - lastPos;     // ms of audio crossed
            const wallAdvance     = nowWall - lastWall;  // ms of real time elapsed
            // Allowed playhead motion for a continuous listen: wall×rate
            // plus slack for poll granularity (≈2-3 Hz) and several short
            // cues collapsing into one tick. A forward seek blows past this.
            const allowed = wallAdvance * rate * 1.5 + 2500;
            continuous = playheadAdvance >= 0 && playheadAdvance <= allowed;
          }
          if (continuous && !seekRecent) {
            let total = 0;
            for (let i = prev + 1; i <= idx; i++) {
              const c = (i === idx) ? (cue || cuesS[i]) : cuesS[i];
              // JP-only count so audio matches the read / card char counters.
              if (c?.text) total += window.jpCharCount ? window.jpCharCount(c.text)
                                                       : c.text.length;
            }
            if (total > 0) window.stats.incrementAudioChars(total);
            // Timeline coverage credit — same continuity gate as the chars
            // credit just above, but pushed EVENT-DRIVEN from this native-
            // bridge-triggered callback rather than relying on mode-
            // coverage.js's own setInterval poll to catch it. A background
            // JS setInterval can be throttled/delayed by the OS for long
            // stretches; this callback is driven by native audio position
            // events instead, which is the exact mechanism already proven
            // reliable for the chars credit above across long background
            // sessions. Harmless overlap with mode-coverage's own poll —
            // insertIv unions same-mode intervals, it never double-counts.
            if (currentTitleId && posMs > lastPos) {
              // forcePersist=false — this can fire many times a minute during
              // live listening; let it respect the normal write throttle
              // instead of forcing a blobStore write on every cue transition.
              try { window.modeCoverage?.creditRange?.(currentTitleId, lastPos, posMs, 'audio', 'ms', false, 'paged-audio'); } catch (_) {}
            }
          }
          window._lastAudioCueIdxForStats = idx; // high-water (forward only)
        }
        // Advance the continuity baseline on EVERY cue transition in EVERY
        // mode — forward, backward, replay, listening or not. If baselines
        // only moved while listening, a card-mode dwell (or backward-seek
        // detour) would freeze lastWall/lastPos while real time ran on, and
        // the first listening transition afterwards would see a huge
        // wallAdvance, pass the continuity window, and lump-credit a span
        // that was never heard. Tracking the playhead's ACTUAL position each
        // transition (plus the wasListening gate above) keeps every forward
        // credit measured against where the audio really was, in a context
        // that was really listening.
        window._audioStatsLastWallMs = nowWall;
        window._audioStatsLastPosMs  = posMs;
        window._audioStatsPrevListening = listening;
      }
      // Title-stamped like every other writer of this cursor: without the
      // stamp, a cue index from one title could be adopted as the reopen
      // position of another (ensureGreenOnEnter checks the stamp).
      window._lastAudioCueIdx = idx;
      try { window._lastAudioCueTitleId = window._activeTitleId; } catch (_) {}
      // Strip repaint skipped while the PAGE is hidden (screen off): nothing
      // is visible, and in read mode updateProgress scans chunk rects.
      if (!document.hidden) try { updateProgress({ cueIdx: idx }); } catch (_) {}
    }
    // SCREEN-OFF FAST PATH: the stats crediting above must run for background
    // listening (that's real listening), but the paint + read-along credit +
    // cue autoscroll below are for a visible reader. Skip WITHOUT clearing
    // the existing highlight (no churn); window.__pagedForceCueRepaint —
    // called on return to foreground — resets lastHighlightedCue so the next
    // cue update repaints and the autoscroll catches the reader up to the
    // playhead.
    if (document.hidden) return;
    if (_readerHidden()) { clearCueHighlight(); return; }   // drop stale green: it would paint on the hidden-but-laid-out reader on iOS
    if (_readerCueHlGuarded(idx)) return;   // post-swipe: hold the swiped-to green until the playhead arrives (no prev-cue flash)
    if (idx === lastHighlightedCue) return;
    lastHighlightedCue = idx;
    if (idx < 0 || !cue?.text) { clearCueHighlight(); return; }
    // Locate the chunk via the preprocessed cue→chunk map. When that
    // map came from cue-alignment (pagedCueMapFromAlignment = true)
    // we TRUST a negative result: an unmatched cue means the
    // preprocessing window-search couldn't place it, so painting
    // anything would be guessing — exactly the failure mode that
    // produced the 243k-pixel scrolls (findChunkForText returns the
    // FIRST text match in book order, often a chapter away from where
    // the user is). Skip the paint instead.
    //
    // When the map came from the legacy buildCueChunkMaps fallback,
    // the old findChunkForText safety net stays active.
    // Resolve via map → bounded local search (anchored to the current green
    // chunk) → book-wide ONLY for legacy (non-alignment) maps. The bounded
    // local search keeps the highlight following the subtitle line-by-line
    // even when the alignment map left this cue unmatched, without risking
    // the book-wide far-jump that the old "SKIP unmatched" guarded against.
    const chunk = resolveCueChunk(idx, cue.text, !pagedCueMapFromAlignment);
    if (!chunk) {
      // Genuinely unplaceable — keep the current highlight. But if the cue is
      // past the loaded SYNTHETIC-book frontier, the follow would stall here
      // on every event until the 45s extension throttle woke up (reads as
      // "the follow just stops") — force the extension check now (8s floor).
      if (window._synthBookLoadedCues > 0 && idx >= window._synthBookLoadedCues - 5) {
        try { _maybeExtendSynthBook(idx, true); } catch (_) {}
      }
      // BRIDGE: don't park on the stale line for this cue's whole duration —
      // paint the nearest MAP-MATCHED neighbor instead (forward first: the
      // voice is moving forward, and landing on the next line a beat early
      // reads as smooth follow; alignment-map entries are trusted, so no
      // wrong-spot risk). The real cue takes over at its own boundary. Only
      // when no neighbor within ±2 is matched do we fall back to
      // un-claiming, so every later event retries the resolve.
      if (pagedCueToChunk) {
        for (const cand of [idx + 1, idx + 2, idx - 1, idx - 2]) {
          if (cand < 0 || cand >= pagedCueToChunk.length || pagedCueToChunk[cand] < 0) continue;
          const cue2 = (Array.isArray(pagedCues) && pagedCues[cand]) ||
                       (window.__abCues && window.__abCues[cand]) || null;
          if (!cue2 || !cue2.text) continue;
          try { window.__onPagedCueUpdate(cand, cue2, positionMs); } catch (_) {}
          // Claim the REAL cue: its later events are already answered by the
          // substitute paint; the memo must not re-run this every 150 ms.
          lastHighlightedCue = idx;
          return;
        }
      }
      // Un-claim the cue: with lastHighlightedCue left at idx, the memo above
      // (and the watchdog's idx===lastHighlightedCue test) treated this FAILED
      // paint as done and the follow stayed parked until the NEXT cue landed —
      // the reported "cursor stops following, then catches up". Resetting lets
      // every subsequent position event retry (map lookup miss is cheap).
      lastHighlightedCue = -1;
      return;
    }
    // READ-ALONG char credit: the reader is VISIBLE (read mode — guaranteed by the
    // _readerHidden early-return above) and the playhead is advancing, so the user
    // is reading along with the audio. Credit the read frontier from the line now
    // being spoken — the auto-scroll path otherwise never credited (it's
    // programmatic, so the user-scroll gate skips it). noteReadPosition is
    // MONOTONIC + page-capped (READ_DELTA_CAP), so a seek/jump never credits the
    // skipped span and re-firing the same line is a no-op — this cannot
    // reintroduce the old auto-scroll over-count.
    if (document.body.classList.contains('mode-read')) {
      try {
        // MONOTONIC frontier: only a TRUSTED resolution may advance it — a
        // wrong forward paint can never be walked back (place invariant).
        if (_lastResolveTrusted) {
          const _jpEnd = (parseInt(chunk.dataset.jpOff) || 0) + (parseInt(chunk.dataset.jpLen) || 0);
          if (_jpEnd > 0 && !window._readerScrubbing) window.stats?.noteReadPosition?.(_jpEnd);
        }
        window.stats?.bumpRead?.();
      } catch (_) {}
      // READ-ALONG cursor: the reader is visibly tracking the spoken line, so
      // it IS the user's reading place. Audio-follow scrolls are programmatic
      // (the user-scroll path never runs), which froze lastReadCueIdx at the
      // session-entry line — a kill or background flush then restored an
      // hour-old position. The follow-scroll's own debounced save now
      // persists the advancing cue continuously. (A user reading independently
      // keeps overwriting this via the user-scroll path — last writer wins.)
      lastReadCueIdx = idx;
    }
    // Word-timed cue → karaoke glow only, no block highlight (kwOnly).
    const kwOnly = !!(cue && window.wordHighlight);
    const range = setCueRangeHighlight(chunk, cue.text, kwOnly);
    _lastFollowPaintAt = Date.now();   // follow-freeze watchdog heartbeat
    // Karaoke: word-level glow inside the located cue (synthetic timing when
    // the cue has no word times yet). No block-highlight fallback: the static
    // green must never flash through (user, 2026-09-10).
    let glowed = false;
    try { glowed = !!window.wordHighlight?.readerCuePainted(range, cue); } catch (_) {}
    // Range resolution failed entirely (setCueRangeHighlight bailed): nothing
    // was painted AND readerCuePainted(undefined) just tore the glow down.
    // Un-claim the cue so the next position event retries instead of leaving
    // the reader indicator-less until the following cue.
    if (!range) { lastHighlightedCue = -1; return; }
    if (!scrollEl) return;
    // No user-scroll grace gate here — this hook only fires when the
    // cue INDEX changes (the earlier `idx === lastHighlightedCue` early
    // return guarantees that). Every new cue is a fresh chance to snap,
    // and autoScrollForRange itself returns early when the cue is fully
    // visible, so cues that DO fit on the current page never trigger a
    // scroll regardless of grace. The grace check used to swallow new
    // cues that landed partially off-screen right after a manual pan,
    // which the user perceived as "doesn't snap until later."
    //
    // Short-cue guard: skip auto-scroll for cues with fewer than 10
    // characters. Short cues ("うん", "そうか", "わかった") false-match
    // the wrong chunk in findChunkForText (which returns the FIRST
    // text-match in the book) — when the first occurrence is far from
    // the user's reading position, the resulting scroll delta is huge
    // (observed 243k pixels in round 188 logs), which causes the
    // blank-viewport + jerk-back pattern. The highlight has already
    // been painted above; skipping the scroll just leaves the user's
    // position alone. Long cues stay snap-on, so legitimate
    // "user-explored, snap back to playhead" still works.
    // (Not while the SCRUB paints: the finger's cue must come on-page, and the
    // short-cue false-match this guards against can't happen there — the
    // scrub resolves by index, not by text.)
    if (!_scrubPainting && (cue.text || '').trim().length < 10) {
      log('[scroll-trace] __onPagedCueUpdate idx=' + idx + ' SKIP short cue len=' + (cue.text||'').length);
      return;
    }
    log('[scroll-trace] __onPagedCueUpdate idx=' + idx);
    autoScrollForRange(range, kwOnly);
  };

  // Boot-time setup. Each hook is wrapped in its own try/catch so a
  // failure in one doesn't break the others (and doesn't break the
  // whole app boot). A kill switch via localStorage["PAGED_DISABLE"]="1"
  // lets the user (or us) disable the route override entirely if the
  // paged reader is misbehaving — they can still open it manually from
  // Preferences.
  function safeBoot() {
    try { hookCardSync(); } catch (e) { console.warn('[paged] hookCardSync failed:', e); }
    try { hookModeSwitch(); } catch (e) { console.warn('[paged] hookModeSwitch failed:', e); }
    let killed = false;
    try { killed = localStorage.getItem('PAGED_DISABLE') === '1'; } catch (e) {}
    if (killed) {
      console.warn('[paged] route override disabled via PAGED_DISABLE=1');
      return;
    }
    try { maybeInstallReadingRouteOverride(); } catch (e) {
      console.warn('[paged] maybeInstallReadingRouteOverride failed:', e);
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', safeBoot);
  } else {
    safeBoot();
  }

  // ---- visionOS: word-level gaze overlays for the paged reader --------------
  // The proven audio/card pattern adapted to the vertical-rl scroller:
  // childless absolutely-positioned strips in a NON-SCROLLING layer over the
  // view are the only hit-testable elements → one steady capsule per word.
  // A tap re-enters the reader's OWN lookup (lookupAt) at the word's first
  // glyph, so context binding, boundary correction, and highlight painting
  // are identical to a direct tap — just quantized to the word. Overlays are
  // rebuilt after every scroll settle (page turn), only for VISIBLE text.
  // The text itself is never touched — no re-raster risk (same guarantee as
  // the karaoke glow overlay).
  let _kvReadTok = 0, _kvReadLayer = null, _kvReadDeb = 0, _kvReadWired = false;
  function _kvReadInstall() {
    if (_kvReadWired || !window.KADOKI_VISION) return;
    if (!viewEl || !scrollEl || !innerEl) return;
    _kvReadWired = true;
    _kvReadLayer = document.createElement('div');
    _kvReadLayer.id = 'kvReadHits';
    _kvReadLayer.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:5;';
    viewEl.appendChild(_kvReadLayer);
    const kick = () => { clearTimeout(_kvReadDeb); _kvReadDeb = setTimeout(_kvReadRebuild, 500); };
    scrollEl.addEventListener('scroll', kick, { passive: true });
    kick();
  }
  async function _kvReadRebuild() {
    const tok = ++_kvReadTok;
    if (!_kvReadLayer) return;
    _kvReadLayer.innerHTML = '';
    if (!window.KADOKI_VISION || !innerEl || !innerEl.isConnected) return;
    if (!document.body.classList.contains('mode-read')) return;
    if (typeof window.dictSegmentWord !== 'function') return;
    try {
      const vw = window.innerWidth, vh = window.innerHeight;
      // Collect VISIBLE text nodes (skip furigana) into a flat map.
      const walker = document.createTreeWalker(innerEl, NodeFilter.SHOW_TEXT, {
        acceptNode(n) {
          let p = n.parentNode;
          while (p && p !== innerEl) {
            const t = p.tagName;
            if (t === 'RT' || t === 'RP') return NodeFilter.FILTER_REJECT;
            p = p.parentNode;
          }
          return (n.nodeValue && n.nodeValue.trim()) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        }
      });
      const segs = []; let flat = '';
      const range = document.createRange();
      let n;
      while ((n = walker.nextNode())) {
        range.selectNodeContents(n);
        const r = range.getBoundingClientRect();
        if (!r || (r.width === 0 && r.height === 0) || r.right < -20 || r.left > vw + 20 || r.bottom < -20 || r.top > vh + 20) continue;
        segs.push({ node: n, start: flat.length, len: n.nodeValue.length });
        flat += n.nodeValue;
        if (flat.length > 3200) break;   // a visible page is well under this
      }
      if (!flat) return;
      const isJa = (ch) => /[぀-ヿ一-鿿㐀-䶿々〆]/.test(ch);
      const hasKk = (s) => /[゠-ヿ一-鿿㐀-䶿々]/.test(s);
      const words = [];
      let pos = 0;
      while (pos < flat.length) {
        if (!isJa(flat[pos])) { pos++; continue; }
        let r2 = null;
        try { r2 = await window.dictSegmentWord(flat, pos); } catch (_) {}
        if (tok !== _kvReadTok) return;
        const len = (r2 && r2.length >= 1) ? r2.length : 1;
        const surface = flat.substr(pos, len);
        if (hasKk(surface) || surface.length >= 3) words.push({ start: pos, len });
        pos += len;
      }
      if (tok !== _kvReadTok || !words.length) return;
      const locate = (ci) => {
        for (const s of segs) { if (ci < s.start + s.len) return { node: s.node, off: Math.max(0, ci - s.start) }; }
        return null;
      };
      const baseR = viewEl.getBoundingClientRect();
      const frag = document.createDocumentFragment();
      // Word rects, RUBY-AWARE: for any part of the word inside <ruby>, use
      // the whole ruby element's boxes — the furigana column sits BESIDE the
      // base glyphs in vertical text, and capsules built from base-text rects
      // alone left the annotation as a dead zone that swallowed the gaze.
      const rubySeen = new Set();
      const rectsFor = (wd) => {
        const out = [];
        let ci = wd.start;
        while (ci < wd.start + wd.len) {
          const loc = locate(ci);
          if (!loc) break;
          const seg = segs.find(s2 => s2.node === loc.node);
          if (!seg) break;
          const upto = Math.min(wd.start + wd.len, seg.start + seg.len);
          const rb = loc.node.parentElement && loc.node.parentElement.closest
            ? loc.node.parentElement.closest('ruby') : null;
          if (rb) {
            if (!rubySeen.has(rb)) {
              rubySeen.add(rb);
              for (const r of Array.from(rb.getClientRects())) out.push(r);
            }
          } else {
            try {
              const eLoc = locate(upto - 1);
              range.setStart(loc.node, loc.off);
              range.setEnd(eLoc.node, Math.min(eLoc.off + 1, (eLoc.node.nodeValue || '').length));
              for (const r of Array.from(range.getClientRects())) out.push(r);
            } catch (_) {}
          }
          ci = upto;
        }
        return out.filter(r => r.width > 0 && r.height > 0);
      };
      for (const wd of words) {
        const a = locate(wd.start);
        if (!a) continue;
        const rects = rectsFor(wd);
        if (!rects.length) continue;
        const wordNode = a.node, wordOff = a.off;   // exact word start for direct lookup
        for (const r of rects) {
          if (r.right < 0 || r.left > vw) continue;
          const h = document.createElement('span');
          // vertical-rl: columns run vertically → slack goes HORIZONTAL.
          // Generous slack + big radius = a larger, more conspicuous capsule.
          h.style.cssText = 'position:absolute;left:' + (r.left - baseR.left - 6) + 'px;top:' +
            (r.top - baseR.top - 2) + 'px;width:' + (r.width + 12) + 'px;height:' + (r.height + 4) +
            'px;pointer-events:auto;cursor:pointer;border-radius:12px;background:transparent;';
          h.addEventListener('touchstart', () => {}, { passive: true });
          h.addEventListener('click', (e) => {
            e.stopPropagation();
            // Popup open → this tap is a dismiss; the reader's own touch flow
            // already handled it. Also skip the same-gesture re-lookup window.
            const _pop = document.getElementById('dictPopup');
            if (_pop && _pop.style.display !== 'none') return;
            if (window._dictPopupDismissedTs && Date.now() - window._dictPopupDismissedTs < 500) return;
            // DIRECT lookup at the word's exact text node + offset — no
            // coordinate/caret round-trip (which mis-resolved on ruby words
            // and returned single characters).
            try { lookupFromNode(wordNode, wordOff); } catch (_) {}
          });
          frag.appendChild(h);
        }
      }
      if (tok !== _kvReadTok) return;
      _kvReadLayer.appendChild(frag);
    } catch (_) {}
  }
  setInterval(() => { try { _kvReadInstall(); } catch (_) {} }, 2000);
})();
