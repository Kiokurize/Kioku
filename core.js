// Cœur de l'appli : jours, algorithme de répétition espacée (façon Anki SM-2) et rendu des modèles de cartes.
(function (root) {
  const MIN = 60e3, DAY = 864e5, ROLLOVER_H = 4; // la journée commence à 4 h, comme Anki

  function dayOf(ms) {
    const off = new Date(ms).getTimezoneOffset() * MIN;
    return Math.floor((ms - off - ROLLOVER_H * 3600e3) / DAY);
  }
  function dayStart(day) { // ms du début d'une journée (4 h locale)
    const guess = day * DAY + ROLLOVER_H * 3600e3;
    return guess + new Date(guess).getTimezoneOffset() * MIN;
  }
  function dayKey(day) { // "2026-12-21"
    const d = new Date(dayStart(day) + 12 * 3600e3);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  const CFG = { learn: [1, 10], relearn: [10], gradIvl: 1, easyIvl: 4, startEase: 2500, easyBonus: 1.3, hardMult: 1.2, maxIvl: 36500, learnAhead: 20 * MIN };

  function fuzz(ivl, rand) {
    if (ivl < 3) return ivl;
    const r = Math.max(1, Math.round(ivl * 0.05));
    return ivl + Math.round(((rand ?? Math.random()) * 2 - 1) * r);
  }
  const clampIvl = i => Math.min(CFG.maxIvl, Math.max(1, Math.round(i)));

  // Renvoie le nouvel état de la carte après une réponse (1 À revoir, 2 Difficile, 3 Correct, 4 Facile)
  function answer(c, ease, now, noFuzz) {
    const s = Object.assign({}, c);
    s.r = (c.r || 0) + 1;
    const today = dayOf(now);
    const F = v => noFuzz ? v : fuzz(v);
    const grad = ivl => { s.t = 2; s.s = 0; s.i = ivl; s.d = today + ivl; };
    if (c.t === 0 || c.t === 1) {
      const st = CFG.learn, i = c.t === 0 ? 0 : (c.s || 0);
      if (c.t === 0) s.e = c.e || CFG.startEase;
      if (ease === 1) { s.t = 1; s.s = 0; s.d = now + st[0] * MIN; }
      else if (ease === 2) {
        const delay = (i === 0 && st.length > 1) ? (st[0] + st[1]) / 2 : st[Math.min(i, st.length - 1)];
        s.t = 1; s.s = i; s.d = now + delay * MIN;
      }
      else if (ease === 3) { if (i + 1 < st.length) { s.t = 1; s.s = i + 1; s.d = now + st[i + 1] * MIN; } else grad(CFG.gradIvl); }
      else grad(CFG.easyIvl);
    } else if (c.t === 2) {
      const e = (c.e || CFG.startEase) / 1000, ivl = c.i || 1;
      const late = Math.max(0, today - c.d);
      if (ease === 1) {
        s.l = (c.l || 0) + 1; s.e = Math.max(1300, (c.e || CFG.startEase) - 200);
        s.i = 1; s.t = 3; s.s = 0; s.d = now + CFG.relearn[0] * MIN;
      } else {
        const hard = Math.max(ivl + 1, ivl * CFG.hardMult);
        const good = Math.max(hard + 1, (ivl + late / 2) * e);
        const easy = Math.max(good + 1, (ivl + late) * e * CFG.easyBonus);
        let n;
        if (ease === 2) { n = hard; s.e = Math.max(1300, (c.e || CFG.startEase) - 150); }
        else if (ease === 3) n = good;
        else { n = easy; s.e = (c.e || CFG.startEase) + 150; }
        s.i = clampIvl(F(clampIvl(n))); s.t = 2; s.s = 0; s.d = today + s.i;
      }
    } else { // réapprentissage
      const st = CFG.relearn, i = c.s || 0;
      if (ease === 1) { s.s = 0; s.d = now + st[0] * MIN; }
      else if (ease === 2) { s.s = i; s.d = now + st[Math.min(i, st.length - 1)] * MIN * 1.5; }
      else if (ease === 3) { if (i + 1 < st.length) { s.s = i + 1; s.d = now + st[i + 1] * MIN; } else { s.t = 2; s.s = 0; s.d = today + (s.i || 1); } }
      else { s.t = 2; s.s = 0; s.i = (c.i || 1) + 1; s.d = today + s.i; }
    }
    return s;
  }

  // Délai jusqu'à la prochaine révision, pour les étiquettes des boutons
  function nextLabel(c, ease, now) {
    const s = answer(c, ease, now, true);
    const ms = s.t === 2 ? (s.d - dayOf(now)) * DAY : s.d - now;
    return fmtDelay(ms);
  }
  function fmtDelay(ms) {
    const m = ms / MIN;
    if (m < 1) return '<1 min';
    if (m < 60) return Math.round(m) + ' min';
    const h = m / 60;
    if (h < 24) return Math.round(h) + ' h';
    const d = h / 24;
    if (d < 30) return Math.round(d) + ' j';
    if (d < 365) return (Math.round(d / 30 * 10) / 10).toString().replace('.', ',') + ' mois';
    return (Math.round(d / 365 * 10) / 10).toString().replace('.', ',') + ' an' + (d >= 730 ? 's' : '');
  }

  // Conversion d'une carte Anki vers notre format
  function fromAnki(c, crtDay, now) {
    const x = c.queue < 0 && c.queue === -1 ? 1 : 0;
    const base = { e: c.factor || CFG.startEase, r: c.reps || 0, l: c.lapses || 0, i: c.ivl > 0 ? c.ivl : 0, s: 0, x };
    if (c.type === 0) return Object.assign(base, { t: 0, d: c.due, e: CFG.startEase });
    if (c.type === 2) return Object.assign(base, { t: 2, d: crtDay + c.due, i: Math.max(1, c.ivl) });
    // apprentissage / réapprentissage
    const due = c.queue === 3 ? dayStart(crtDay + c.due) : (c.due > 1e9 ? c.due * 1000 : now);
    const left = (c.left || 0) % 1000;
    if (c.type === 1) return Object.assign(base, { t: 1, d: due, s: Math.max(0, CFG.learn.length - left) });
    return Object.assign(base, { t: 3, d: due, s: Math.max(0, CFG.relearn.length - left), i: Math.max(1, c.ivl) });
  }

  // ---------- Rendu des modèles ----------
  const escAttr = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const stripHtml = s => String(s).replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ');
  const furigana = s => String(s).replace(/ ?([^ >\[\]]+?)\[([^\]]+?)\]/g, (m, a, b) => b.startsWith('sound:') ? m : `<ruby><rb>${a}</rb><rt>${b}</rt></ruby>`);
  const kana = s => String(s).replace(/ ?([^ >\[\]]+?)\[([^\]]+?)\]/g, (m, a, b) => b.startsWith('sound:') ? m : b);
  const kanji = s => String(s).replace(/ ?([^ >\[\]]+?)\[([^\]]+?)\]/g, (m, a, b) => b.startsWith('sound:') ? m : a);

  function cloze(txt, n, side) {
    return String(txt).replace(/\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g, (m, num, ans, hint) => {
      if (+num !== n) return ans;
      return side === 'q' ? `<span class="cloze">[${hint || '…'}]</span>` : `<span class="cloze">${ans}</span>`;
    });
  }
  function clozeNumbers(fields) {
    const set = new Set();
    for (const f of fields) for (const m of String(f).matchAll(/\{\{c(\d+)::/g)) set.add(+m[1]);
    return [...set].sort((a, b) => a - b);
  }

  function renderTemplate(tpl, ctx) {
    const val = name => {
      name = name.trim();
      if (name === 'FrontSide') return ctx.front || '';
      if (name === 'Tags') return ctx.tags || '';
      if (name === 'Deck') return ctx.deck || '';
      if (name === 'Subdeck') return (ctx.deck || '').split('::').pop();
      if (name === 'Card') return ctx.cardName || '';
      return ctx.fields[name] ?? '';
    };
    // sections conditionnelles
    let prev;
    do {
      prev = tpl;
      tpl = tpl.replace(/\{\{([#^])\s*([^}]+?)\s*\}\}([\s\S]*?)\{\{\/\s*\2\s*\}\}/, (m, k, name, inner) => {
        const fname = name.split(':').pop();
        const full = stripHtml(val(fname)).trim() !== '';
        return (k === '#') === full ? inner : '';
      });
    } while (tpl !== prev);
    return tpl.replace(/\{\{([^#^/{}][^{}]*?)\}\}/g, (m, inner) => {
      const parts = inner.split(':');
      const name = parts.pop();
      let v = val(name);
      for (const f of parts.reverse().map(x => x.trim())) {
        if (f === 'cloze') v = cloze(v, ctx.ord + 1, ctx.side);
        else if (f === 'text') v = stripHtml(v);
        else if (f === 'furigana') v = furigana(v);
        else if (f === 'kana') v = kana(v);
        else if (f === 'kanji') v = kanji(v);
        else if (f === 'hint') v = stripHtml(v).trim() ? `<details class="hint"><summary>Indice</summary>${v}</details>` : '';
        else if (f.startsWith('tts')) {
          const lang = (f.split(/\s+/)[1] || '').replace('_', '-');
          const txt = stripHtml(kanji(v)).replace(/\[sound:[^\]]*\]/g, '').trim();
          v = txt ? `<span class="snd" role="button" aria-label="Écouter" data-say="${escAttr(txt)}" data-lang="${escAttr(lang)}">▶</span>` : '';
        }
        else if (f === 'type') v = '';
      }
      return v;
    });
  }

  function renderCard(model, note, ord, deckName) {
    const fields = {};
    model.flds.forEach((n, i) => fields[n] = note.f[i] ?? '');
    const isCloze = model.type === 1;
    const t = isCloze ? model.tmpls[0] : model.tmpls[ord];
    if (!t) return { q: '<p>Modèle introuvable</p>', a: '' };
    const base = { fields, tags: note.g || '', deck: deckName, cardName: t.name, ord };
    const q = renderTemplate(t.qfmt, Object.assign({ side: 'q' }, base));
    const a = renderTemplate(t.afmt, Object.assign({ side: 'a', front: q.replace(/\[sound:[^\]]+\]/g, '') }, base));
    return { q, a };
  }

  // ---------- File de révision ----------
  // cards: [{id, deck, st}] ; limits: {newLeft, revLeft}
  function buildQueues(cards, now, limits) {
    const today = dayOf(now);
    const learn = [], rev = [], neu = [];
    for (const c of cards) {
      const s = c.st; if (s.x) continue;
      if (s.t === 1 || s.t === 3) { if (s.d < dayStart(today + 1)) learn.push(c); }
      else if (s.t === 2) { if (s.d <= today) rev.push(c); }
      else neu.push(c);
    }
    rev.sort((a, b) => a.st.d - b.st.d || (a.id < b.id ? -1 : 1));
    neu.sort((a, b) => a.st.d - b.st.d || (a.id < b.id ? -1 : 1));
    learn.sort((a, b) => a.st.d - b.st.d);
    return { learn, rev: rev.slice(0, Math.max(0, limits.revLeft)), neu: neu.slice(0, Math.max(0, limits.newLeft)) };
  }

  function counts(cards, now, limits) {
    const q = buildQueues(cards, now, limits);
    return { n: q.neu.length, l: q.learn.length, r: q.rev.length };
  }

  root.Core = { dayOf, dayStart, dayKey, CFG, answer, nextLabel, fmtDelay, fromAnki, renderCard, clozeNumbers, buildQueues, counts, stripHtml, MIN, DAY };
})(typeof window !== 'undefined' ? window : globalThis);
