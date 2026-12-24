// series.js — automatic series detection + "next in series".
//
// Detection (no setup): titles form a series when
//   1. their EPUBs carry the same series metadata (calibre:series +
//      series_index, or EPUB3 belongs-to-collection + group-position; read by
//      library-meta.js into title.meta.series / seriesIndex), or
//   2. their names share a base with a volume marker: 第N巻, vol./Ep./巻 N,
//      上/中/下, a leading "[03] …", or a number right after the name
//      ("ソードアート・オンライン1 アインクラッド", "鹿の王 3"). A same-named
//      title without a number joins as the first volume.
//   3. they share a leading name: side stories (外伝, 新章) join their series,
//      and one label over several speakers ("A University …") is one collection.
// A group needs ≥ 2 different volumes. Order = volume number, then name.
// The Library groups with the same rules (groupList), so what is shown together
// is what plays in sequence.
//
// Behaviour (pref SERIES_AUTONEXT, default on):
//   - Audiobook finishes in AUDIO mode → the next volume with audio opens in
//     audio and plays from its saved spot (works locked: native keeps the
//     session through a short handoff — BackgroundAudio.setSeriesNext).
//   - EPUB: on the last pages of the book a "Next in series" pill appears;
//     a tap opens the next volume in READ. Also shown when audio ends outside
//     audio mode, when the next volume has no audio, or the end event is stale.
(function () {
  'use strict';

  const nfkc = (s) => { try { return String(s || '').normalize('NFKC'); } catch (_) { return String(s || ''); } };
  const stripExt = (s) => String(s || '').replace(/\.(epub|txt|m4b|m4a|mp3|aac|wav|flac|ogg|opus|mp4|m4v|mov|srt|vtt|ass)$/i, '');
  const ID_BRACKET = /[\[（(【][^\]）)】]*[A-Za-z0-9]{8,}[^\]）)】]*[\]）)】]/g;
  const NOISE = /(?:^|[\s_\-.])(?:cbr|vbr|mp3|m4b|m4a|epub|audiobook|audio|kindle|unabridged|abridged|\d{2,3}\s?kbps)(?=$|[\s_\-.])/gi;
  const JP_NOISE = /(オーディオブック|朗読版?|音声版|電子書籍版?|完全版|特装版|限定版)/g;
  const PUNCT = /[\s　_\-–—―:：꞉;；,，.。・･!！?？'"“”‘’`~〜～|｜/\\*+「」『』〈〉《》]/g;
  const ANY_BRACKET = /[\[（(【{][^\]）)】}]*[\]）)】}]/g;
  const T = (k, f) => { try { return window.i18n ? window.i18n.t(k, f) : f; } catch (_) { return f; } };
  const F = (k, v, f) => { try { return window.i18n ? window.i18n.fmt(k, v, f) : f.replace(/\{(\w+)\}/g, (_, n) => v[n]); } catch (_) { return f; } };

  function kanjiNum(s) {
    const t = nfkc(s);
    if (/^\d+$/.test(t)) return parseInt(t, 10);
    const map = { '〇': 0, '零': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
    let n = 0, cur = 0;
    for (const ch of t) {
      if (ch === '百') { n += (cur || 1) * 100; cur = 0; }
      else if (ch === '十') { n += (cur || 1) * 10; cur = 0; }
      else if (map[ch] != null) cur = map[ch];
      else return NaN;
    }
    return n + cur;
  }

  function baseKey(s) {
    let k = nfkc(s).toLowerCase().replace(ANY_BRACKET, ' ').replace(JP_NOISE, ' ').replace(PUNCT, '');
    k = k.replace(/(?:第|vol(?:ume)?|ep|part|巻)$/i, '');
    return k.length >= 2 ? k : '';
  }

  // Words that mark an edition, not a different book.
  const EDITION = /(?:^|[\s（(\[【])(?:新装版|愛蔵版|文庫版|合本版|新版)(?=$|[\s）)\]】])/g;
  // A side story / sequel arc: belongs to the series, after the numbered volumes.
  const EXTRA = /(?:^|[\s　（(\[【])(外伝|番外編|番外篇|短編集|短篇集|特別編|特別篇|新章|続編|スピンオフ)(?=$|[\s　:：）)\]】])/;
  const LEAD_VOL = /^\s*[\[（(]\s*(?:([上中下])巻?|第?\s*([0-9]{1,3})\s*[巻部話]?)\s*[\]）)]\s*/;
  const KAN = { '上': 1, '中': 2, '下': 3 };

  function clean(raw) {
    return nfkc(stripExt(raw)).replace(ID_BRACKET, ' ').replace(NOISE, ' ').replace(EDITION, ' ').replace(/\s+/g, ' ').trim();
  }
  // Text shown as the series name: no trailing punctuation or unclosed bracket.
  function tidy(s) {
    let r = String(s || '').replace(LEAD_VOL, '').replace(/[\s_\-–—―:：・,、（(\[【]+$/, '').replace(/^[\s_\-–—―:：]+/, '').trim();
    r = r.replace(/[\s　]*(?:第|vol(?:ume)?\.?|ep\.?|part)$/i, '').trim();
    return r;
  }

  // name → { key, vol, base, kan } (vol null: an unnumbered name, possible
  // volume 1; kan: 上/中/下, where 上 → 下 is not a gap).
  function parseName(raw) {
    const s = clean(raw);
    if (!s) return null;
    let m;
    const at = (idx, vol, kan) => {
      const base = s.slice(0, idx), key = baseKey(base);
      return key && Number.isFinite(vol) ? { key, vol, base: tidy(base), kan: !!kan } : null;
    };
    if ((m = s.match(/第\s*([0-9一二三四五六七八九十百〇零]+)\s*[巻部集話章]/))) { const r = at(m.index, kanjiNum(m[1])); if (r) return r; }
    if ((m = s.match(/(?:vol(?:ume)?\.?|ep(?:isode)?\.?|part|#|巻|その)\s*([0-9]{1,3})(?![0-9])/i))) { const r = at(m.index, parseInt(m[1], 10)); if (r) return r; }
    if ((m = s.match(/(?:^|[\s_\-（(\[【」』）)])([上中下])(?:巻)?(?=$|[\s_\-:：）)\]】])/)) && m.index > 0) {
      const r = at(m.index + (/[」』）)]/.test(m[0][0]) ? 1 : 0), KAN[m[1]], true); if (r) return r;
    }
    if ((m = s.match(LEAD_VOL)) || (m = s.match(/^\s*()([0-9]{1,3})[\s_\-.．]+(?=.)/))) {
      // "[02] 魔女の宅急便 その2": the rest may carry its own marker — key on its base.
      const rest = s.slice(m[0].length), q = parseName(rest);
      const key = (q && q.key) || baseKey(rest);
      if (key) return { key, vol: m[1] ? KAN[m[1]] : parseInt(m[2], 10), base: (q && q.base) || tidy(rest), kan: !!m[1] };
    }
    if ((m = s.match(/^(.*?[^0-9])([0-9]{1,3})(?=$|[\s_\-（(\[【）)\]】:：・～〜])/))) {
      // Not a decimal ("Godzilla -1.0") or part of a longer number.
      if (!/[0-9][.,]$/.test(m[1])) { const r = at(m[1].length, parseInt(m[2], 10)); if (r) return r; }
    }
    const key = baseKey(s);
    return key ? { key, vol: null, base: tidy(s), kan: false } : null;
  }

  const natCmp = (a, b) => String(a || '').localeCompare(String(b || ''), 'ja', { numeric: true });
  // First author, without spaces or role notes ("福澤 克雄(原作), …" → 福澤克雄).
  const authorKey = (t) => nfkc(t && t.author).replace(/[（(][^）)]*[）)]?/g, '').split(/[,、，/;&]/)[0].replace(/\s+/g, '').toLowerCase();
  // Leading name part, up to the first break: "獣の奏者 外伝 刹那" → 獣の奏者,
  // "A University 奥田知志「共生」" → A University.
  function leadOf(raw) {
    const s = clean(raw).replace(LEAD_VOL, '').replace(/^新章\s+/, '').replace(/^[「『【\[（(]+/, '');
    const lat = s.match(/^[A-Za-z][A-Za-z0-9 .&'’\-]*(?=[^\x00-\x7f])/);
    const lead = tidy(lat ? lat[0] : (s.split(/[\s　「『【\[（(:：～〜~―—–]/)[0] || ''));
    const key = baseKey(lead);
    return key.length >= 3 && !/^\d+$/.test(key) ? { key, name: lead } : null;
  }

  // titles → Map(titleId → group). A group:
  //   { key, name, kind, items:[{ t, vol, sub, kan }] }, items in listening order.
  //   kind 'volumes'    numbered volumes (extras such as 外伝 follow them)
  //        'collection' independent works under one label ("A University …")
  //        'loose'      same author + same leading name, order unknown
  function buildSeries(titles) {
    const units = new Map();   // key → { key, name, items }
    const add = (key, name, t, vol, kan) => { if (!units.has(key)) units.set(key, { key, name, items: [] }); units.get(key).items.push({ t, vol, sub: key, kan: !!kan }); };
    const usable = titles.filter((t) => t && t.id && !t.collection && (t.cloudOnly || t.attachments?.epub || t.attachments?.audiobook));
    const placed = new Set(), loose = [], numbered = [];
    // 1. EPUB series metadata.
    for (const t of usable) {
      const sm = t.meta && t.meta.series;
      const k = sm ? baseKey(sm) : '';
      const v = t.meta && t.meta.seriesIndex != null && t.meta.seriesIndex !== '' ? Number(t.meta.seriesIndex) : NaN;
      if (k && Number.isFinite(v)) { add('opf:' + k, tidy(nfkc(sm)), t, v); placed.add(t.id); }
    }
    // 2. Names (title name; the EPUB's own title as a second opinion).
    for (const t of usable) {
      if (placed.has(t.id)) continue;
      let p = parseName(t.name);
      if ((!p || p.vol == null) && t.meta && t.meta.epubTitle) { const q = parseName(t.meta.epubTitle); if (q && q.vol != null) p = q; }
      if (!p) continue;
      if (p.vol == null) loose.push({ t, p }); else numbered.push({ t, p });
    }
    // "外科医、島へ 泣くな研修医6" / "迷うな女性外科医 泣くな研修医7": the series
    // name is the last part before the number, when the full names differ.
    const full = new Map(), tail = new Map();
    const tailKey = (x) => { const w = x.p.base.split(/[\s　]+/); const k = w.length > 1 ? baseKey(w[w.length - 1]) : ''; return k.length >= 4 ? k + '|' + authorKey(x.t) : ''; };
    for (const x of numbered) {
      full.set(x.p.key, (full.get(x.p.key) || 0) + 1);
      const k = tailKey(x); if (k) { if (!tail.has(k)) tail.set(k, new Set()); tail.get(k).add(x.p.key); }
    }
    for (const x of numbered) {
      const k = tailKey(x);
      if (k && full.get(x.p.key) === 1 && tail.get(k).size > 1) { const w = x.p.base.split(/[\s　]+/); add('nm:' + k.split('|')[0], w[w.length - 1], x.t, x.p.vol, x.p.kan); }
      else add('nm:' + x.p.key, x.p.base, x.t, x.p.vol, x.p.kan);
    }
    // An unnumbered "鹿の王" joins "鹿の王 2…" as the first volume — only when
    // no volume 1 exists (beside a real 1 it may be an omnibus: leave it out).
    for (const l of loose) {
      const g = units.get('nm:' + l.p.key);
      if (g && !g.items.some((i) => i.vol <= 1)) add(g.key, g.name, l.t, 1);
      else if (!g) add('one:' + l.p.key, l.p.base, l.t, null);
    }
    for (const u of units.values()) u.items.sort((a, b) => (a.vol - b.vol) || natCmp(a.t.name, b.t.name));

    // 3. Units with the same leading name: side stories join their series, and
    // a label shared by several speakers / authors becomes one collection.
    const byLead = new Map();
    for (const u of units.values()) {
      const l = leadOf(u.name);
      if (!l) continue;
      if (!byLead.has(l.key)) byLead.set(l.key, { name: l.name, units: [] });
      byLead.get(l.key).units.push(u);
    }
    const groups = [], merged = new Set();
    for (const [lk, L] of byLead) {
      if (L.units.length < 2) continue;
      // Units by the same author first; a label across authors needs 3 titles.
      const authors = new Set(L.units.map((u) => authorKey(u.items[0].t)));
      const count = L.units.reduce((n, u) => n + u.items.length, 0);
      const sets = (authors.size > 1 && count >= 3 && lk.length >= 4) ? [L.units]
        : [...authors].filter(Boolean).map((a) => L.units.filter((u) => authorKey(u.items[0].t) === a)).filter((x) => x.length > 1);
      for (const us of sets) {
        const isNum = (u) => new Set(u.items.map((i) => i.vol)).size > 1;
        const nums = us.filter(isNum), rest = us.filter((u) => !isNum(u));
        const across = us === L.units;
        const byName = (a, b) => natCmp(a.name, b.name);
        const ordered = across || nums.length !== 1 ? us.slice().sort(byName) : nums.concat(rest.sort(byName));
        us.forEach((u) => merged.add(u));
        groups.push({ key: 'ld:' + lk + (across ? '' : ':' + authorKey(us[0].items[0].t)), name: L.name, kind: across ? 'collection' : nums.length === 1 ? 'volumes' : 'loose', items: ordered.flatMap((u) => u.items) });
      }
    }
    for (const u of units.values()) {
      if (merged.has(u) || new Set(u.items.map((i) => i.vol)).size < 2) continue;
      groups.push({ key: u.key, name: u.name, kind: 'volumes', items: u.items });
    }
    const byId = new Map();
    for (const g of groups) for (const i of g.items) if (!byId.has(i.t.id)) byId.set(i.t.id, g);
    return byId;
  }

  // Library list: [{type:'title', t} | {type:'series', key, name, titles}] in
  // the incoming (sorted) order; a series sits where its first member would.
  function groupList(list) {
    const byId = buildSeries(list), out = [], done = new Set();
    for (const t of list) {
      const g = byId.get(t.id);
      if (!g) { out.push({ type: 'title', t }); continue; }
      if (done.has(g)) continue;
      done.add(g);
      out.push({ type: 'series', key: g.key, name: g.name || t.name, titles: g.items.map((i) => i.t) });
    }
    return out;
  }

  const finished = (t) => { try { return typeof titleProgressPct === 'function' && titleProgressPct(t) >= 97; } catch (_) { return false; } };
  // Where the listener is in a series: the last volume opened (the one after
  // it when that one is finished). null when none was ever opened.
  function currentOf(titles) {
    let at = -1, best = 0;
    titles.forEach((t, i) => { const o = t.lastOpenedAt || 0; if (o > (t.createdAt || 0) + 1000 && o > best) { best = o; at = i; } });
    if (at < 0) return null;
    return finished(titles[at]) && titles[at + 1] ? titles[at + 1] : titles[at];
  }

  async function seriesOf(titleId) {
    try {
      const titles = (await window.titleStore?.list?.()) || [];
      return buildSeries(titles).get(titleId) || null;
    } catch (_) { return null; }
  }

  // The next volume after titleId ('audio' → it must have an audiobook).
  // forAuto: only a step that is certainly the next one — not over a missing
  // volume (0 → 2), which the pill may still offer.
  async function nextOf(titleId, need, forAuto) {
    const g = await seriesOf(titleId);
    if (!g || g.kind === 'loose' && !g.items.some((i) => i.t.id === titleId && i.vol != null)) return null;
    const i = g.items.findIndex((x) => x.t.id === titleId);
    if (i < 0) return null;
    const cur = g.items[i];
    for (let j = i + 1; j < g.items.length; j++) {
      const it = g.items[j], same = it.sub === cur.sub;
      if (same && !(it.vol > cur.vol)) continue;            // another copy of this volume
      if (!same && g.kind === 'loose') return null;         // order between these is unknown
      if (forAuto && !same && g.kind === 'volumes' && !EXTRA.test(clean(it.t.name))) return null;
      const a = it.t.attachments || {};
      if (need === 'audio' && !a.audiobook) { if (forAuto && same) return null; continue; }
      if (need === 'read' && !a.epub) continue;
      if (!same && g.kind === 'collection' && finished(it.t)) continue;   // independent works: skip heard ones
      if (forAuto && same && !cur.kan && !it.kan && it.vol - cur.vol > 1) return null;
      return it.t;
    }
    return null;
  }

  const autoOn = () => { try { return localStorage.getItem('SERIES_AUTONEXT') !== '0'; } catch (_) { return true; } };
  const bg = () => window.Capacitor?.Plugins?.BackgroundAudio;
  const mode = () => { const c = document.body.classList; return c.contains('mode-audio') ? 'audio' : c.contains('mode-read') ? 'read' : c.contains('mode-card') ? 'card' : ''; };

  // ── Open the next volume ──
  let _lastAdvanceAt = 0;
  async function openNext(next, inMode, auto) {
    if (!next || typeof window.loadTitleFromLibrary !== 'function') return;
    _lastAdvanceAt = Date.now();
    hidePill();
    // One open, one start: loadTitleFromLibrary enters the title's lastMode, so
    // set that first instead of switching modes after the open.
    const en = window.titleStore?.enabledModes ? window.titleStore.enabledModes(next) : null;
    if (inMode && (!en || en[inMode]) && next.lastMode !== inMode) {
      try { await window.titleStore.update(next.id, { lastMode: inMode }); next = Object.assign({}, next, { lastMode: inMode }); } catch (_) {}
    }
    try { window.showToast?.(F('sr.next_toast', { name: next.name }, 'Next in series: {name}'), 3000); } catch (_) {}
    try { window.placeDiag?.note?.('series-next', { to: next.id, mode: inMode }); } catch (_) {}
    await window.loadTitleFromLibrary(next, { auto: !!auto });
  }

  // ── Native handoff arming (iOS keeps the session through EOF → next play) ──
  let _armedFor = null, _armedVal = null, _armTimer = 0;
  function rearmSoon() {
    clearTimeout(_armTimer);
    _armTimer = setTimeout(async () => {
      const tid = window._activeTitleId || null;
      let want = false;
      if (tid && autoOn()) { const n = await nextOf(tid, 'audio', true); want = !!(n && !n.cloudOnly); }
      if (tid === _armedFor && want === _armedVal) return;
      _armedFor = tid; _armedVal = want;
      try { await bg()?.setSeriesNext?.({ armed: want }); } catch (_) {}
    }, 1500);
  }

  async function onEnded(d) {
    const tid = window._activeTitleId;
    if (!tid) return;
    // Video seasons advance by episode (video-mode.js); never hop titles there.
    try {
      const cur = await window.titleStore?.get?.(tid);
      if (cur?.attachments?.series || window._activeTitleKind === 'video' || window.kadokiVideoMode?.isVideoTitle?.()) return;
    } catch (_) {}
    if (Date.now() - _lastAdvanceAt < 60000) return;   // a just-opened volume parked at its end must not chain
    const ts = Number(d && d.ts);
    const fresh = !(ts > 0) || (Date.now() - ts) < 90000;   // replayed from a suspended bridge → never auto-start
    const m = mode();
    const nextAuto = await nextOf(tid, 'audio', true);
    const nextAudio = nextAuto || await nextOf(tid, 'audio');
    if (window._activeTitleId !== tid) return;
    if (autoOn() && fresh && m === 'audio' && nextAuto && !nextAuto.cloudOnly) {
      await openNext(nextAuto, 'audio', true);
      return;
    }
    try { window.placeDiag?.note?.('series-stay', { mode: m, next: nextAudio ? nextAudio.id : '', fresh, auto: autoOn() }); } catch (_) {}
    if (m === 'audio' || m === 'read') {
      const n = nextAudio || await nextOf(tid, m === 'read' ? 'read' : 'any');
      if (n) showPill(n, m);
    }
  }

  // ── "Next in series" pill (EPUB end, or audio end that didn't auto-advance) ──
  let _pill = null, _pillFor = null, _dismissedFor = null;
  function ensurePill() {
    if (_pill) return _pill;
    const el = document.createElement('div');
    el.id = 'kSeriesNextPill';
    el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom,0px) + 84px);' +
      'z-index:9500;display:none;align-items:center;gap:10px;max-width:min(86vw,520px);padding:10px 12px 10px 16px;' +
      'border-radius:22px;background:rgba(28,30,36,0.92);color:#fff;font:600 15px/1.25 -apple-system,system-ui,sans-serif;' +
      'box-shadow:0 6px 24px rgba(0,0,0,0.35);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);';
    el.innerHTML = '<span class="ksn-go" style="display:flex;flex-direction:column;min-width:0;cursor:pointer">' +
      '<span class="ksn-lbl" style="font-size:11px;font-weight:600;opacity:0.65;letter-spacing:0.04em"></span>' +
      '<span class="ksn-name" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></span></span>' +
      '<span class="ksn-arrow" style="cursor:pointer;font-size:20px;padding:0 4px">›</span>' +
      '<span class="ksn-x" style="cursor:pointer;opacity:0.6;font-size:15px;padding:4px 2px 4px 8px;border-left:1px solid rgba(255,255,255,0.2)">✕</span>';
    // The reader turns pages on taps: nothing under the pill may see them.
    for (const ev of ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup', 'click']) {
      el.addEventListener(ev, (e) => e.stopPropagation());
    }
    const go = (e) => { e.preventDefault(); const p = _pillFor; if (p) openNext(p.t, p.mode === 'audio' && p.t.attachments?.audiobook ? 'audio' : (p.t.attachments?.epub ? 'read' : 'audio')); };
    el.querySelector('.ksn-go').addEventListener('click', go);
    el.querySelector('.ksn-arrow').addEventListener('click', go);
    el.querySelector('.ksn-x').addEventListener('click', (e) => { e.preventDefault(); _dismissedFor = window._activeTitleId; hidePill(); });
    document.body.appendChild(el);
    _pill = el;
    return el;
  }
  function showPill(t, m) {
    if (!t || _dismissedFor === window._activeTitleId) return;
    const el = ensurePill();
    _pillFor = { t, mode: m, from: window._activeTitleId };
    el.querySelector('.ksn-lbl').textContent = T('sr.next_label', 'Next in series');
    el.querySelector('.ksn-name').textContent = t.name || '';
    el.style.display = 'flex';
  }
  function hidePill() { if (_pill) _pill.style.display = 'none'; _pillFor = null; }

  // Reader end signal (reading-mode-paged.js updateProgress): last pages visible.
  let _endCheckGen = 0;
  window.addEventListener('kadoki:read-end', async (e) => {
    const atEnd = !!(e.detail && e.detail.atEnd);
    const tid = window._activeTitleId;
    const gen = ++_endCheckGen;
    if (!atEnd || mode() !== 'read' || !tid) { if (_pillFor && _pillFor.mode === 'read') hidePill(); return; }
    const n = await nextOf(tid, 'read') || await nextOf(tid, 'any');
    if (gen !== _endCheckGen || window._activeTitleId !== tid || mode() !== 'read') return;
    if (n) showPill(n, 'read');
  });
  // Leaving the mode / switching titles drops a stale pill.
  window.addEventListener('shell:mode-change', () => { if (_pillFor && (_pillFor.from !== window._activeTitleId || _pillFor.mode !== mode())) hidePill(); rearmSoon(); });

  function attach() {
    const b = bg();
    if (!b || attach.done) return;
    attach.done = true;
    try { b.addListener('ended', (d) => { onEnded(d).catch(() => {}); }); } catch (_) {}
    try { b.addListener('state', (d) => { if (d && d.playing) rearmSoon(); }); } catch (_) {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attach); else attach();
  setTimeout(attach, 3000);

  window.kadokiSeries = { parseName, buildSeries, groupList, currentOf, seriesOf, nextOf, openNext, rearm: rearmSoon, autoOn };
})();
