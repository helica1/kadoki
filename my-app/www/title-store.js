// title-store.js — Library item ("Title") data model + persistence.
//
// A Title is a media bundle: optional Anki deck + EPUB + audiobook + SRT,
// all of the same underlying story. Library shows Titles; tapping one loads
// all its attachments and switches to an enabled mode.
//
// Storage: single JSON blob in pref `TITLES_V1`.
//
// Migration: on first use, if `TITLES_V1` is empty, scan existing recent
// decks (`ankiDeckList`) + per-deck pairings (`READING_PAIRING_<deck>`,
// `READING_AUDIO_PAIR_<deck>`, `READING_SRT_PAIR_<deck>`) and synthesize
// Title records. Old per-deck prefs are still read by the existing code,
// so this is a non-destructive layering.

(function () {
  const PREF_KEY = 'TITLES_V1';
  // Cover dataURIs (base64 JPEGs, often MBs) are stored SEPARATELY from the main
  // blob. TITLES_V1 is re-written on every setCardIndex (i.e. every card advance),
  // and re-serializing every title's base64 cover each time was marshalling
  // megabytes across the Capacitor bridge per card → GC churn + multi-second
  // main-thread jank (Android card-mode lag). Covers change rarely (import/edit),
  // so they're written only when they actually change (see coversSig()).
  const COVERS_KEY = 'TITLE_COVERS_V1';
  let _lastCoversSig = '';

  // Covers blob storage: IndexedDB via blobStore (NOT Capacitor Preferences).
  // Preferences rewrites its entire store on every set() (Android
  // SharedPreferences XML / iOS UserDefaults plist), so a multi-MB covers
  // blob in there turned every tiny position save into a multi-MB flash
  // rewrite — battery audit 2026-06-10. Reads fall back to the legacy
  // Preferences key for installs blob-store.js hasn't swept yet; writes go
  // to IndexedDB only (with a Preferences fallback if IndexedDB is broken,
  // so covers are never silently dropped).
  // Read order: IndexedDB → legacy Preferences key (pre-sweep installs;
  // blob-store.js migrates + deletes it) → the rarely-written file backup
  // (survives even an IndexedDB wipe; see setCoversRaw).
  async function getCoversRaw() {
    try {
      const v = await window.blobStore?.get?.(COVERS_KEY);
      if (v) return v;
    } catch (_) {}
    const legacy = await getPref(COVERS_KEY);
    if (legacy) return legacy;
    try {
      const FS = window.Capacitor?.Plugins?.Filesystem;
      if (FS) {
        const r = await FS.readFile({ path: COVERS_BACKUP_PATH, directory: 'DATA', encoding: 'utf8' });
        if (r && r.data) return typeof r.data === 'string' ? r.data : String(r.data);
      }
    } catch (_) {}
    return null;
  }
  const COVERS_BACKUP_PATH = 'kadoki-covers-backup.json';
  async function setCoversRaw(json) {
    // Covers change rarely, so each write also mirrors to a plain app-data
    // file — durability outside the WebView's (evictable) storage, at zero
    // per-position-save cost. Fire-and-forget: the mirror is a backup, not
    // the source of truth.
    try {
      const FS = window.Capacitor?.Plugins?.Filesystem;
      if (FS) FS.writeFile({ path: COVERS_BACKUP_PATH, directory: 'DATA', data: json, encoding: 'utf8' }).catch(() => {});
    } catch (_) {}
    try {
      await window.blobStore.set(COVERS_KEY, json);
      return;
    } catch (_) {}
    await setPref(COVERS_KEY, json);    // IndexedDB unavailable — degrade to the old path
  }

  function isCap() {
    return typeof window.isCapacitorEnvironment === 'function' && window.isCapacitorEnvironment();
  }
  async function getPref(key) {
    if (isCap() && window.Capacitor?.Plugins?.Preferences) {
      const r = await window.Capacitor.Plugins.Preferences.get({ key });
      return r.value;
    }
    return localStorage.getItem(key);
  }
  async function setPref(key, value) {
    if (isCap() && window.Capacitor?.Plugins?.Preferences) {
      await window.Capacitor.Plugins.Preferences.set({ key, value: String(value) });
    } else {
      localStorage.setItem(key, String(value));
    }
  }

  // ---------- Internal cache ----------
  let titles = null; // Array<Title> when loaded.

  function genId() {
    return 't_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  // Stable cross-device identity for a Title (the local `id` is device-local
  // and changes per import). syncId is minted once, carried in cross-device
  // sync bundles, and used as the Drive folder name so two devices recognize
  // the same Title. UUID when available; else a long random fallback.
  function genSyncId() {
    try {
      if (typeof crypto !== 'undefined' && crypto.randomUUID) return 's_' + crypto.randomUUID();
    } catch (_) {}
    return 's_' + Date.now().toString(36) + '_' +
      Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
  }

  // Normalized fingerprint of a Title's identifying media, used to recognize
  // "the same book" across devices when no syncId is bound yet. Primary media
  // (epub for reading titles, else audiobook) name + size when known. Size is
  // absent on lazy {uri,name} attachments (folder import), so name-only matches
  // are possible — callers should confirm those before adopting.
  function mediaFingerprint(title) {
    const a = (title && title.attachments) || {};
    const pick = a.epub || a.audiobook || a.srt || a.deck;
    if (!pick || !pick.name) return null;
    const name = String(pick.name).trim().toLowerCase();
    const size = (typeof pick.size === 'number' && pick.size > 0) ? pick.size : '';
    return name + '|' + size;
  }

  /**
   * @typedef {{
   *   id: string,
   *   syncId?: string,
   *   name: string,
   *   createdAt: number,
   *   lastOpenedAt: number,
   *   attachments: {
   *     deck?:      { uri?: string, name: string, cardIndex?: number, totalCards?: number },
   *     epub?:      { uri: string,  name: string },
   *     // audiobook/srt may be stored eagerly ({cachePath}) or LAZILY ({uri}):
   *     // folder-import stores {uri,name} and rehydrateTitleCachePaths fills
   *     // cachePath from uri on first open (index.html).
   *     audiobook?: { uri?: string, cachePath?: string, name: string },
   *     srt?:       { uri?: string, cachePath?: string, name: string }
   *   }
   * }} Title
   */

  async function load() {
    if (titles) return titles;
    try {
      const raw = await getPref(PREF_KEY);
      titles = raw ? JSON.parse(raw) : null;
    } catch (e) {
      console.warn('[titles] parse failed:', e);
      titles = null;
    }
    if (!Array.isArray(titles)) {
      titles = await migrateFromLegacyDecks();
      await persist();           // writes lean blob + covers (sig started '')
      return titles;
    }
    // Merge the separately-stored cover dataURIs back into the titles.
    let hadCoversKey = false;
    try {
      const craw = await getCoversRaw();
      if (craw) {
        hadCoversKey = true;
        const covers = JSON.parse(craw) || {};
        for (const t of titles) {
          if (covers[t.id]) {
            if (!t.attachments) t.attachments = {};
            if (!t.attachments.cover) t.attachments.cover = {};
            t.attachments.cover.dataUri = covers[t.id];
          }
        }
      }
    } catch (e) { console.warn('[titles] covers load failed:', e); }
    _lastCoversSig = coversSig();
    // One-time migration: older installs stored covers INLINE in TITLES_V1 (no
    // COVERS_KEY). They're in memory now (parsed from the old blob); split them
    // out so the lean writes from here on don't drop them.
    if (!hadCoversKey && titles.some(t => t.attachments && t.attachments.cover && t.attachments.cover.dataUri)) {
      _lastCoversSig = '__migrate__'; // force the covers write
      await persist();
    }
    return titles;
  }

  // Signature of just the covers (id + dataUri length) — cheap to compute and
  // lets persist() detect when covers ACTUALLY changed so it only re-writes the
  // (heavy) covers blob then, not on every position write.
  function coversSig() {
    if (!titles) return '';
    return titles.map(t => {
      const du = t.attachments && t.attachments.cover && t.attachments.cover.dataUri;
      return t.id + ':' + (du ? du.length : 0);
    }).join('|');
  }

  async function persist() {
    try {
      // Write TITLES_V1 WITHOUT the base64 cover dataURIs (stripped). This is the
      // blob re-written on every card advance (setCardIndex), so keeping it lean
      // turns a multi-MB write into a few-KB one. Covers live in COVERS_KEY and
      // are re-written only when they change.
      const lean = (titles || []).map(t => {
        const cover = t.attachments && t.attachments.cover;
        if (cover && cover.dataUri) {
          return Object.assign({}, t, {
            attachments: Object.assign({}, t.attachments, {
              cover: Object.assign({}, cover, { dataUri: undefined }) // dropped by JSON.stringify
            })
          });
        }
        return t;
      });
      await setPref(PREF_KEY, JSON.stringify(lean));
      // Covers: only re-serialize when the set/size of covers changed (rare).
      const sig = coversSig();
      if (sig !== _lastCoversSig) {
        const covers = {};
        for (const t of (titles || [])) {
          const du = t.attachments && t.attachments.cover && t.attachments.cover.dataUri;
          if (du) covers[t.id] = du;
        }
        // MERGE over the stored blob instead of replacing it: if this
        // session's covers read failed (IndexedDB hiccup → in-memory view is
        // partial or empty), a plain write here would destroy every cover we
        // didn't load. Union with in-memory winning per title — a fresh edit
        // always lands; covers we never saw are preserved. Orphan entries for
        // deleted titles are harmless (never merged back into titles).
        let stored = {};
        try {
          const cur = await window.blobStore?.get?.(COVERS_KEY);
          if (cur) stored = JSON.parse(cur) || {};
        } catch (_) {}
        await setCoversRaw(JSON.stringify(Object.assign(stored, covers)));
        _lastCoversSig = sig;
      }
    } catch (e) {
      console.warn('[titles] persist failed:', e);
    }
  }

  // ---------- Migration from existing recent-decks + per-deck prefs ----------

  async function readRecentDecks() {
    try {
      const raw = await getPref('ankiDeckList');
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  async function migrateFromLegacyDecks() {
    const decks = await readRecentDecks();
    const out = [];
    for (const d of decks) {
      const deckName = d.fileName || d.name || 'Unknown deck';
      const tit = {
        id: genId(),
        name: deckName.replace(/\.apkg$/i, ''),
        createdAt: d.lastOpened || Date.now(),
        lastOpenedAt: d.lastOpened || Date.now(),
        attachments: {
          deck: {
            uri: d.fileUri || null,
            name: deckName,
            cardIndex: d.cardIndex || 0,
            totalCards: d.totalCards || 0
          }
        }
      };
      // Pull in any per-deck pairings.
      const epubName = await getPref('READING_PAIRING_' + deckName);
      if (epubName) {
        // We don't store EPUB URI per-deck currently — only the most-recent
        // URI globally. If the most-recent EPUB matches this pairing, attach
        // it. Otherwise leave epub unset for now (user can re-pick).
        const lastEpubName = await getPref('READING_EPUB_NAME');
        const lastEpubUri = await getPref('READING_EPUB_URI');
        if (lastEpubName === epubName && lastEpubUri) {
          tit.attachments.epub = { uri: lastEpubUri, name: epubName };
        } else {
          // Just record the name as a "ghost" attachment; URI can be re-bound later.
          tit.attachments.epub = { uri: '', name: epubName };
        }
      }
      const audioPath = await getPref('READING_AUDIO_PAIR_' + deckName);
      const audioName = await getPref('READING_AUDIO_NAME_' + deckName);
      if (audioPath) {
        tit.attachments.audiobook = { cachePath: audioPath, name: audioName || 'audiobook' };
      }
      const srtPath = await getPref('READING_SRT_PAIR_' + deckName);
      const srtName = await getPref('READING_SRT_NAME_' + deckName);
      if (srtPath) {
        tit.attachments.srt = { cachePath: srtPath, name: srtName || 'subtitles' };
      }
      out.push(tit);
    }
    return out;
  }

  // ---------- CRUD ----------

  async function list() {
    return await load();
  }

  async function create(partial) {
    await load();
    const tit = {
      id: genId(),
      // Preserve an incoming syncId (cross-device import binding the same
      // book); otherwise mint a fresh one.
      syncId: partial?.syncId || genSyncId(),
      name: partial?.name || 'Untitled',
      author: partial?.author || '',
      meta: partial?.meta || undefined,
      createdAt: Date.now(),
      lastOpenedAt: Date.now(),
      attachments: partial?.attachments || {}
    };
    titles.push(tit);
    await persist();
    return tit;
  }

  // Bulk-create several Titles with a SINGLE persist round-trip. Used by the
  // folder importer, where creating N titles via create() would rewrite the
  // whole TITLES_V1 blob N times. Returns the created Title objects.
  async function createMany(partials) {
    await load();
    const created = [];
    const list = partials || [];
    for (let i = 0; i < list.length; i++) {
      const partial = list[i];
      const tit = {
        // genId() is time+random; in a tight same-millisecond loop the random
        // suffix could (very rarely) collide. Append the batch index so every
        // id in a single createMany is guaranteed unique.
        id: genId() + (i ? '_' + i : ''),
        syncId: partial?.syncId || genSyncId(),
        name: partial?.name || 'Untitled',
        author: partial?.author || '',
        meta: partial?.meta || undefined,
        createdAt: Date.now(),
        lastOpenedAt: Date.now(),
        attachments: partial?.attachments || {}
      };
      titles.push(tit);
      created.push(tit);
    }
    await persist();
    return created;
  }

  async function update(id, patch) {
    await load();
    const i = titles.findIndex(t => t.id === id);
    if (i < 0) return null;
    // Renamed: remember the name its saved audio place is stored under, until
    // the next open moves it (index.html migrateRenamedPlace).
    const was = titles[i].name;
    if (patch && typeof patch.name === 'string' && was && patch.name !== was && !titles[i].posName) patch = { ...patch, posName: was };
    titles[i] = { ...titles[i], ...patch, attachments: { ...titles[i].attachments, ...(patch?.attachments || {}) } };
    await persist();
    return titles[i];
  }

  // Same patch on several titles, one persist (library folder moves).
  async function updateMany(ids, patch) {
    await load();
    const want = new Set(ids || []);
    let n = 0;
    titles = titles.map(t => {
      if (!want.has(t.id)) return t;
      n++;
      return { ...t, ...patch, attachments: t.attachments };
    });
    if (n) await persist();
    return n;
  }

  async function attach(id, kind, attachment) {
    await load();
    const i = titles.findIndex(t => t.id === id);
    if (i < 0) return null;
    titles[i].attachments[kind] = attachment;
    await persist();
    return titles[i];
  }

  async function detach(id, kind) {
    await load();
    const i = titles.findIndex(t => t.id === id);
    if (i < 0) return null;
    delete titles[i].attachments[kind];
    await persist();
    return titles[i];
  }

  async function remove(id) {
    await load();
    titles = titles.filter(t => t.id !== id);
    await persist();
  }

  async function touchOpened(id) {
    await update(id, { lastOpenedAt: Date.now() });
  }

  async function findByDeckName(deckName) {
    await load();
    return titles.find(t => t.attachments.deck?.name === deckName) || null;
  }

  async function findByName(name) {
    await load();
    return titles.find(t => t.name === name) || null;
  }

  // Cross-device sync helpers ------------------------------------------------

  // Guarantee a Title has a syncId (pre-sync installs predate the field).
  // One-time mint + single persist. Returns the syncId.
  async function ensureSyncId(id) {
    await load();
    const i = titles.findIndex(t => t.id === id);
    if (i < 0) return null;
    if (!titles[i].syncId) {
      titles[i].syncId = genSyncId();
      await persist();
    }
    return titles[i].syncId;
  }

  async function findBySyncId(syncId) {
    if (!syncId) return null;
    await load();
    return titles.find(t => t.syncId === syncId) || null;
  }

  // Find a local Title whose identifying media matches `fp` (a string from
  // mediaFingerprint). Prefers an exact name+size match; falls back to a
  // name-only match (when either side lacks size) which the caller should
  // confirm before adopting. Returns { title, exact } or null.
  async function findByMediaFingerprint(fp) {
    if (!fp) return null;
    await load();
    const [wantName, wantSize] = fp.split('|');
    let nameOnly = null;
    for (const t of titles) {
      const tf = mediaFingerprint(t);
      if (!tf) continue;
      const [tName, tSize] = tf.split('|');
      if (tName !== wantName) continue;
      // Exact match only when both sides carry a (matching) size.
      if (wantSize && tSize && wantSize === tSize) return { title: t, exact: true };
      if (!nameOnly) nameOnly = t;
    }
    return nameOnly ? { title: nameOnly, exact: false } : null;
  }

  // Fetch one Title (with full attachments, incl. cover.dataUri) by id.
  // Callers (lock-screen artwork, shell restore) were calling titleStore.get()
  // which never existed — the call threw, got swallowed, and silently yielded
  // no cover. Mirrors the findByName pattern.
  async function get(id) {
    if (!id) return null;
    await load();
    return titles.find(t => t.id === id) || null;
  }

  async function setCardIndex(id, idx, ms) {
    await load();
    const i = titles.findIndex(t => t.id === id);
    if (i < 0) return;
    titles[i].lastCardIndex = idx;
    // TIME anchor for the same position (the saved cue's startMs). Auto-
    // transcribed titles restore by TIME, never by index: their cue list
    // densifies between save and reopen (phrase splitting / word-timing
    // retrofit / cold-load re-split), so a saved cue INDEX maps minutes
    // earlier on each reopen — the Ring minute-44 → minute-1 place loss.
    // Cleared (not kept) when the caller can't resolve a time, so a stale
    // anchor from an older save can never override a fresher index.
    titles[i].lastCardMs = Number.isFinite(ms) ? Math.round(ms) : null;
    titles[i].lastOpenedAt = Date.now();
    await persist();
  }

  // Remember the last shell mode (card / read / audio) a Title was viewed in,
  // so opening it (or restoring it on launch) reopens in that mode.
  async function setMode(id, mode) {
    if (!mode) return;
    await load();
    const i = titles.findIndex(t => t.id === id);
    if (i < 0) return;
    if (titles[i].lastMode === mode) return; // no-op write avoidance
    titles[i].lastMode = mode;
    await persist();
  }

  // Returns which modes a Title enables based on its attachments.
  function enabledModes(title) {
    if (!title) return { card: false, read: false, audio: false };
    const a = title.attachments || {};
    // Audio-only titles are card-capable when on-device auto-transcription
    // is available (auto-transcribe.js generates the cues; shell.js
    // refreshTabAvailability duplicates this rule — keep both in sync).
    const autoSubs = !!(window.autoTranscribe && window.autoTranscribe.isSupportedSync && window.autoTranscribe.isSupportedSync());
    return {
      card: !!a.deck || !!(a.audiobook && (a.srt || autoSubs)),
      read: !!a.epub,
      audio: !!a.audiobook
    };
  }

  // Which mode tabs a title shows: two at most by default, chosen per title
  // (title.modes, set from a long-press on the tabs). Defaults by kind: a book
  // with its audiobook READ / AUDIO, a video VIDEO / CARD (VIDEO is the audio
  // mode presenting the video), an Anki deck CARD. Other kinds show what they
  // can do. Never a mode the title can't do (enabledModes).
  function isVideoTitle(title) {
    const ab = title && title.attachments && title.attachments.audiobook;
    return !!(ab && (ab.isVideo || /\.(mp4|m4v|mov|3gp|mkv)$/i.test(ab.name || '')));
  }
  function defaultModes(title) {
    const a = (title && title.attachments) || {};
    if (a.deck) return ['card'];
    if (isVideoTitle(title)) return ['audio', 'card'];
    if (a.epub && a.audiobook) return ['read', 'audio'];
    return ['card', 'read', 'audio'];
  }
  function shownModes(title) {
    const can = Object.assign({}, enabledModes(title));
    // CARD mode is retired (user, 2026-11-24): no tab, never the opening
    // mode — except for Anki deck titles, which only exist as cards. The
    // card code stays (SRT cards, Anki send, screenshots live in it).
    if (!(title && title.attachments && title.attachments.deck)) can.card = false;
    const order = ['card', 'read', 'audio'];
    let want = Array.isArray(title && title.modes) ? title.modes : null;
    if (!want || !want.some(m => can[m])) want = defaultModes(title);
    const out = order.filter(m => want.includes(m) && can[m]);
    return out.length ? out : order.filter(m => can[m]);
  }

  window.titleStore = {
    list,
    load,
    get,
    create,
    createMany,
    update,
    updateMany,
    attach,
    detach,
    remove,
    touchOpened,
    findByDeckName,
    findByName,
    setCardIndex,
    setMode,
    enabledModes,
    shownModes,
    defaultModes,
    isVideoTitle,
    // cross-device sync
    ensureSyncId,
    findBySyncId,
    findByMediaFingerprint,
    mediaFingerprint
  };
})();
