// Preferences → Dictionaries → "Preview and text size…": shows an entry of one
// dictionary exactly as the lookup popup draws it, with a text size control.
// The size (dict-prefs.js textScale) applies to every dictionary, at once.
(function () {
  'use strict';
  const T = (k, d) => (window.i18n && window.i18n.t ? window.i18n.t(k, d) : d);
  const COMMON = ['食べる', '言葉', '心', '花', 'をかし'];   // tried in turn as the first word

  window.openDictPreview = async function () {
    if (document.getElementById('dictPreviewOverlay')) return;
    const names = window.dictPrefs.orderedNames((await window.dictStore.list()).map((m) => m.dictName));
    if (!names.length || document.getElementById('dictPreviewOverlay')) return;

    const ov = document.createElement('div');
    ov.id = 'dictPreviewOverlay';
    ov.className = 'kai-modal';   // blocks background gestures (project rule)
    ov.style.cssText = 'position:fixed;inset:0;z-index:9700;background:#0b0c0e;color:#eee;display:flex;flex-direction:column;' +
      'box-sizing:border-box;padding:calc(env(safe-area-inset-top,0px) + 12px) calc(env(safe-area-inset-right,0px) + 16px) ' +
      'calc(env(safe-area-inset-bottom,0px) + 12px) calc(env(safe-area-inset-left,0px) + 16px);' +
      'font-family:-apple-system,BlinkMacSystemFont,system-ui,sans-serif;';
    const btn = 'background:#1d2025;color:#eee;border:1px solid #333940;border-radius:9px;font-size:16px;min-height:44px;padding:0 14px;cursor:pointer;';
    const field = 'background:#15171a;color:#eee;border:1px solid #333940;border-radius:9px;font-size:16px;min-height:44px;padding:0 12px;box-sizing:border-box;min-width:0;';
    ov.innerHTML =
      '<div style="width:100%;max-width:640px;margin:0 auto;display:flex;flex-direction:column;gap:10px;flex:1;min-height:0;">' +
        '<div style="display:flex;align-items:center;gap:12px;">' +
          '<b data-r="title" style="flex:1;font-size:18px;"></b><button data-r="done" type="button" style="' + btn + 'font-weight:600;"></button></div>' +
        '<select data-r="dict" style="' + field + 'width:100%;"></select>' +
        '<div style="display:flex;gap:8px;"><input data-r="word" type="text" enterkeyhint="search" autocapitalize="off" autocorrect="off" spellcheck="false" style="' + field + 'flex:1;">' +
          '<button data-r="random" type="button" style="' + btn + '"></button></div>' +
        '<div style="display:flex;align-items:center;gap:10px;">' +
          '<span data-r="sizeLabel" style="font-size:14px;color:#aaa;"></span>' +
          '<button data-r="minus" type="button" style="' + btn + '">−</button>' +
          '<input data-r="size" type="range" min="70" max="220" step="5" style="flex:1;min-width:0;">' +
          '<button data-r="plus" type="button" style="' + btn + '">+</button>' +
          '<span data-r="pct" style="font-size:14px;min-width:3.2em;text-align:right;font-variant-numeric:tabular-nums;"></span></div>' +
        '<div data-r="card" class="dict-preview-card" style="flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;' +
          'background:#15171a;color:#fff;border:1px solid #262a30;border-radius:14px;padding:18px 20px;font-size:var(--dict-font-size,16px);"></div>' +
      '</div>';
    const r = (k) => ov.querySelector('[data-r="' + k + '"]');
    const sel = r('dict'), word = r('word'), card = r('card'), size = r('size');
    r('title').textContent = T('pj.dict_preview_title', 'Dictionary preview');
    r('done').textContent = T('pj.dict_preview_done', 'Done');
    r('random').textContent = T('pj.dict_preview_random', 'Random word');
    r('sizeLabel').textContent = T('pj.dict_preview_size', 'Text size');
    size.setAttribute('aria-label', T('pj.dict_preview_size', 'Text size'));
    word.placeholder = T('pj.dict_preview_word', 'Word to preview');
    word.setAttribute('aria-label', word.placeholder);
    for (const n of names) { const o = document.createElement('option'); o.value = o.textContent = n; sel.appendChild(o); }

    // ---- text size ----
    const paintSize = () => { const v = window.dictPrefs.getTextScale(); size.value = v; r('pct').textContent = v + '%'; };
    const setSize = (v) => { window.dictPrefs.setTextScale(v); paintSize(); };
    size.addEventListener('input', () => setSize(+size.value));
    r('minus').addEventListener('click', () => setSize(window.dictPrefs.getTextScale() - 5));
    r('plus').addEventListener('click', () => setSize(window.dictPrefs.getTextScale() + 5));
    paintSize();

    // ---- entry ----
    let turn = 0;   // a slower, older lookup never replaces a newer one
    const show = async (find) => {
      const mine = ++turn, dict = sel.value;
      let hit = null;
      try { hit = await find(dict); } catch (e) { console.warn('[dict-preview]', e && e.message); }
      if (mine !== turn) return;
      if (!hit || !hit.results.length) {
        card.innerHTML = '<div class="dict-popup-empty"></div>';
        card.firstChild.textContent = T('pj.dict_preview_none', 'Not in this dictionary.');
        return;
      }
      if (hit.fill) word.value = hit.term;
      window.dictPreviewRender(card, hit.results, 0);
    };
    const get = async (dict, term, fill) => ({ term, fill, results: term ? await window.dictPreviewLookup(dict, term) : [] });
    // The current word if this dictionary has it, so dictionaries can be compared.
    const first = async (dict) => {
      for (const w of [word.value.trim(), ...COMMON]) {
        const h = await get(dict, w, true);
        if (h.results.length) return h;
      }
      return get(dict, await window.dictStore.sampleTerm(dict, 'あ'), true);
    };
    const random = async (dict) => {
      const pick = (a, b) => String.fromCharCode(a + Math.floor(Math.random() * (b - a)));
      const from = Math.random() < 0.4 ? pick(0x3042, 0x3090) + pick(0x3042, 0x3090) : pick(0x4e00, 0x9f00);
      return get(dict, await window.dictStore.sampleTerm(dict, from), true);
    };
    const typed = () => { const w = word.value.trim(); if (w) show((d) => get(d, w, false)); };
    let deb = 0;
    word.addEventListener('input', (e) => { clearTimeout(deb); if (!e.isComposing) deb = setTimeout(typed, 250); });
    word.addEventListener('compositionend', () => { clearTimeout(deb); deb = setTimeout(typed, 250); });
    word.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { clearTimeout(deb); word.blur(); typed(); } });
    sel.addEventListener('change', () => { clearTimeout(deb); show(first); });
    r('random').addEventListener('click', () => { clearTimeout(deb); show(random); });
    r('done').addEventListener('click', () => { clearTimeout(deb); turn++; ov.remove(); });

    document.body.appendChild(ov);
    show(first);
  };
})();
