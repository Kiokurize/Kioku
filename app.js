{
// =====================================================================
//  Kioku — appli de flashcards compatible Anki
// =====================================================================
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clone = o => o == null ? o : JSON.parse(JSON.stringify(o));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const plural = (n, a, b) => n + ' ' + (n > 1 ? b : a);
const COLORS = ['#ff5a1f', '#3b82f6', '#22b573', '#e5484d', '#f59e0b', '#0ea5e9', '#d946ef', '#64748b'];
const enc = new TextEncoder();
const LOCAL = !!window.KIOKU_LOCAL; // version installée (GitHub Pages) : données sur le téléphone
const mediaUrl = id => LOCAL ? (S.assets?.urlOf?.(id) || '') : '/_blob/' + id;

const S = { db: null, assets: null, root: null, mem: false, loaded: false, loadErr: false,
  decks: {}, models: {}, chunks: {}, notes: {}, media: {}, months: {}, monthExists: {}, view: 'home' };

// ---------------------------------------------------------------------
//  Petits outils d'interface
// ---------------------------------------------------------------------
let toastT;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 2600); }
function banner(msg) { const b = $('banner'); if (!msg) { b.classList.add('hide'); return; } b.textContent = msg; b.classList.remove('hide'); }
function buzz(ms) { try { navigator.vibrate && navigator.vibrate(ms); } catch (e) { } }
function isDark() { const t = document.documentElement.dataset.theme; return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches; }

// ---------------------------------------------------------------------
//  Stockage (base de données du compte, privée à l'utilisateur)
// ---------------------------------------------------------------------
let pending = 0;
const chains = new Map();
function setSync() {
  const el = $('sync'), sp = el.querySelector('span');
  const n = (typeof nDirty === 'function') ? nDirty() : 0, off = S.loadErr || (n && (offline || !navigator.onLine));
  el.classList.toggle('off', S.mem || !!off); el.classList.toggle('busy', !off && (pending > 0 || n > 0));
  sp.textContent = !S.loaded ? 'Chargement…' : S.mem ? 'Non sauvegardé' : S.loadErr ? 'Hors ligne' : off ? `Hors ligne · ${n} en attente` : (pending > 0 || n) ? 'Sauvegarde…' : 'Sauvegardé';
}
function errMsg(e) {
  if (e && e.code === 'quota_exceeded') return "Stockage plein : supprime un deck pour libérer de la place.";
  if (e && e.code === 'resource_exhausted') return "Trop de sauvegardes d'un coup, réessaie dans un instant.";
  return "La sauvegarde a échoué. Vérifie ta connexion.";
}
async function retry(fn) {
  try { return await fn(); }
  catch (e) { if (e && e.code === 'unavailable') { await sleep(500 + Math.random() * 700); return fn(); } throw e; }
}
// Écritures en arrière-plan, une à la fois par document
function write(ref, fn) {
  if (S.mem) return Promise.resolve();
  pending++; setSync();
  const p = (chains.get(ref.path) || Promise.resolve())
    .then(() => retry(fn))
    .catch(e => { console.error(e); toast(errMsg(e)); })
    .finally(() => { pending--; setSync(); });
  chains.set(ref.path, p);
  return p;
}
// Écriture directe (import) : l'erreur remonte
async function put(ref, data) {
  if (S.mem) return;
  pending++; setSync();
  try { await retry(() => ref.set(data)); } finally { pending--; setSync(); }
}
async function del(ref) {
  if (S.mem) return;
  pending++; setSync();
  try { await retry(() => ref.delete()); } finally { pending--; setSync(); }
}
const col = name => S.root.collection(name);

async function loadCards(deckId) {
  if (S.mem) return;
  const snap = await col('cards').where('deck', '==', deckId).get();
  snap.docs.forEach(d => S.chunks[d.id] = clone(d.data()));
}
async function loadNotes(deckId) {
  if (S.notes[deckId] || S.mem) return;
  const [snap, med] = await Promise.all([col('notes').where('deck', '==', deckId).get(), col('media').doc(deckId).get()]);
  const all = {};
  snap.docs.forEach(d => Object.assign(all, d.data().notes || {}));
  S.notes[deckId] = all;
  S.media[deckId] = med.exists ? (med.data().map || {}) : {};
}

// ---------------------------------------------------------------------
//  Données dérivées : cartes d'un deck, compteurs du jour, série
// ---------------------------------------------------------------------
function deckCards(deckId) {
  const out = [];
  for (const chId in S.chunks) {
    const ch = S.chunks[chId];
    if (ch.deck !== deckId) continue;
    for (const cid in ch.cards) out.push({ id: cid, deck: deckId, ch: chId, st: ch.cards[cid] });
  }
  return out;
}
function ym(day) { const k = Core.dayKey(day); return [k.slice(0, 7), k.slice(8)]; }
function dayEntry(day) { const [m, d] = ym(day); return S.months[m]?.d?.[d]; }
function todayDeck(deckId) { return dayEntry(Core.dayOf(Date.now()))?.dk?.[deckId] || { n: 0, r: 0 }; }
function limits(deckId) {
  const d = S.decks[deckId], t = todayDeck(deckId);
  return { newLeft: (d.newPerDay ?? 20) - (t.n || 0), revLeft: (d.revPerDay ?? 200) - (t.r || 0) };
}
function deckCounts(deckId) { return Core.counts(deckCards(deckId), Date.now(), limits(deckId)); }
function sortedDecks() { return Object.values(S.decks).sort((a, b) => a.name.localeCompare(b.name, 'fr')); }

// Un jour compte dans la série seulement si toutes les cartes du jour ont été faites (c = 1).
// Les jours enregistrés avant cette règle (sans champ c) comptent s'il y a eu des révisions.
const dayCounts = e => !!e && (e.c === 1 || (e.c === undefined && e.n > 0));
function remainingToday() {
  let r = 0;
  for (const id in S.decks) { const c = deckCounts(id); r += c.n + c.l + c.r; }
  return r;
}
function updateCompletion() {
  if (!S.loaded || S.loadErr || !Object.keys(S.decks).length) return;
  const day = Core.dayOf(Date.now()), [m, dd] = ym(day);
  const c = remainingToday() === 0 ? 1 : 0;
  const mo = S.months[m] = S.months[m] || { d: {} }; mo.d = mo.d || {};
  const e = mo.d[dd];
  if (!e) { if (c) { mo.d[dd] = { n: 0, ok: 0, nw: 0, ms: 0, dk: {}, c: 1 }; saveDay(day); } return; }
  if (e.c !== c) { e.c = c; saveDay(day); }
}
function activeDays() {
  const set = new Map();
  for (const m in S.months) {
    const [y, mo] = m.split('-').map(Number);
    const d = S.months[m].d || {};
    for (const dd in d) if (dayCounts(d[dd])) set.set(Core.dayOf(new Date(y, mo - 1, +dd, 12).getTime()), d[dd]);
  }
  return set;
}
function streak() {
  const days = activeDays(), today = Core.dayOf(Date.now());
  let d = days.has(today) ? today : today - 1, cur = 0;
  while (days.has(d)) { cur++; d--; }
  const sorted = [...days.keys()].sort((a, b) => a - b);
  let best = 0, run = 0, prev = null;
  for (const x of sorted) { run = (prev !== null && x === prev + 1) ? run + 1 : 1; best = Math.max(best, run); prev = x; }
  return { cur, best, today: days.has(today), total: days.size, days };
}

// Les réponses sont d'abord gardées sur le téléphone, puis envoyées dès que la connexion le permet.
let D = { cards: {}, days: {}, full: {} };
const DKEY = () => 'kioku_attente_' + S.uid;
function persistD() { if (S.mem) return; try { localStorage.setItem(DKEY(), JSON.stringify(D)); } catch (e) { } }
function loadD() { try { const x = JSON.parse(localStorage.getItem(DKEY()) || 'null'); if (x) D = Object.assign({ cards: {}, days: {}, full: {} }, x); } catch (e) { } }
function nDirty() { let n = 0; for (const c in D.cards) n += Object.keys(D.cards[c]).length; for (const m in D.days) n += Object.keys(D.days[m]).length; return n; }
function saveCard(chId, cid, st) {
  if (S.mem) return;
  D.cards[chId] = Object.assign({}, D.cards[chId], { [cid]: st });
  persistD(); flushSoon();
}
function saveDay(day) {
  if (S.mem) return;
  const [m, dd] = ym(day);
  const entry = S.months[m]?.d?.[dd] ?? null;
  D.days[m] = Object.assign({}, D.days[m], { [dd]: entry });
  if (entry === null) D.full[m] = true;
  persistD(); flushSoon();
}
let flushT, flushing = false, offline = false;
function flushSoon(ms = 300) { clearTimeout(flushT); flushT = setTimeout(flush, ms); setSync(); }
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, r) => setTimeout(() => r({ code: 'timeout' }), ms))]);
async function flush() {
  if (flushing || S.mem || !S.root || !S.loaded || S.loadErr || !nDirty()) { setSync(); return; }
  flushing = true; setSync();
  try {
    for (const ch of Object.keys(D.cards)) {
      const sent = D.cards[ch];
      if (!Object.keys(sent).length) { delete D.cards[ch]; continue; }
      try { await withTimeout(col('cards').doc(ch).update({ cards: clone(sent) }), 15000); }
      catch (e) { if (e && e.code === 'invalid_argument') { delete D.cards[ch]; persistD(); continue; } throw e; }
      if (D.cards[ch] === sent) delete D.cards[ch];
      else for (const id in sent) if (D.cards[ch][id] === sent[id]) delete D.cards[ch][id];
      persistD();
    }
    for (const m of Object.keys(D.days)) {
      const marker = D.days[m], ref = col('months').doc(m);
      const setFull = () => withTimeout(ref.set(clone(S.months[m] || { d: {} })), 15000);
      if (D.full[m] || !S.monthExists[m]) await setFull();
      else {
        const d = {}; for (const dd in marker) if (S.months[m].d[dd]) d[dd] = clone(S.months[m].d[dd]);
        try { await withTimeout(ref.update({ d }), 15000); }
        catch (e) { if (e && e.code === 'invalid_argument') await setFull(); else throw e; }
      }
      S.monthExists[m] = true;
      if (D.days[m] === marker) { delete D.days[m]; delete D.full[m]; }
      persistD();
    }
    offline = false;
  } catch (e) {
    console.warn('envoi reporté', e);
    if (e && e.code === 'quota_exceeded') toast(errMsg(e));
    offline = true; clearTimeout(flushT); flushT = setTimeout(flush, 20000);
  } finally { flushing = false; setSync(); }
  if (!offline && nDirty()) flushSoon(100);
}

// ---------------------------------------------------------------------
//  Accueil
// ---------------------------------------------------------------------
const FLAME_MINI = '<svg viewBox="0 0 64 64"><path d="M32 4c4 10 16 16 16 32a16 16 0 0 1-32 0c0-8 4-13 8-17 0 6 3 9 6 10-2-9 0-18 2-25z" fill="#ff5a1f"/></svg>';
function ringSvg(pct) {
  const r = 40, c = 2 * Math.PI * r;
  return `<svg width="96" height="96" viewBox="0 0 96 96"><circle cx="48" cy="48" r="${r}" fill="none" stroke="rgba(255,255,255,.25)" stroke-width="10"/><circle cx="48" cy="48" r="${r}" fill="none" stroke="#fff" stroke-width="10" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - pct)}" style="transition:stroke-dashoffset .6s"/></svg>`;
}
function renderHome() {
  updateCompletion();
  const sk = streak(), today = Core.dayOf(Date.now());
  $('streakNum').textContent = sk.cur;
  $('streakLbl').textContent = sk.cur > 1 ? 'jours de série' : 'jour de série';
  const done = dayEntry(today)?.n || 0;
  let rem = 0;
  const counts = {};
  for (const d of sortedDecks()) { const c = counts[d.id] = deckCounts(d.id); rem += c.n + c.l + c.r; }
  const pct = done + rem ? done / (done + rem) : (done ? 1 : 0);
  $('dayRing').innerHTML = ringSvg(pct) + `<span>${rem === 0 && done ? 'Fini' : done}${rem === 0 && done ? '' : `<small>sur ${done + rem}</small>`}</span>`;
  const L = ['L', 'M', 'M', 'J', 'V', 'S', 'D'];
  const monday = today - (new Date(Core.dayStart(today) + 43200e3).getDay() + 6) % 7;
  let w = '';
  for (let k = 0; k < 7; k++) {
    const d = monday + k;
    const part = !sk.days.has(d) && (dayEntry(d)?.n || 0) > 0;
    w += `<div class="${d === today ? 'today' : d > today ? 'fut' : ''}"><i class="${sk.days.has(d) ? 'on' : part ? 'part' : ''}">${FLAME_MINI}</i>${L[k]}</div>`;
  }
  $('week').innerHTML = w;
  const nDecks = Object.keys(S.decks).length;
  let msg;
  if (!S.loaded) msg = 'Chargement de tes decks…';
  else if (!nDecks) msg = 'Importe un deck Anki pour commencer.';
  else if (rem > 0) msg = `Encore ${plural(rem, 'carte', 'cartes')} aujourd'hui. ` + (sk.cur > 0 ? `Termine-les toutes pour garder ta série de ${plural(sk.cur, 'jour', 'jours')}.` : 'Termine-les toutes pour lancer ta série.');
  else msg = done ? "Tout est révisé pour aujourd'hui : ta série est validée !" : "Rien à réviser aujourd'hui : ta série est validée.";
  $('todayMsg').textContent = msg;
  $('studyAll').classList.toggle('hide', rem === 0);

  const box = $('decks');
  if (!S.loaded) { box.innerHTML = ''; return; }
  if (!nDecks) {
    box.innerHTML = `<div class="empty"><h3>Aucun deck pour l'instant</h3><p>Récupère toute ta bibliothèque Anki en une fois, avec ta progression :</p><ol><li>Dans Anki : Fichier › Exporter…</li><li>Format « Collection Anki (.colpkg) », avec les médias</li><li>Mets le fichier sur ton téléphone et importe-le ici</li></ol><button class="btn hot" data-act="import">Importer depuis Anki</button></div>`;
    return;
  }
  const chip = (v, cls) => `<span class="${v ? cls : 'c-z'}">${v}</span>`;
  const DOTS = '<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>';
  const row = (n, depth) => {
    const ids = subtreeIds(n), kids = [...n.kids.values()];
    const c = ids.reduce((a, id) => ({ n: a.n + counts[id].n, l: a.l + counts[id].l, r: a.r + counts[id].r }), { n: 0, l: 0, r: 0 });
    const total = ids.reduce((a, id) => a + deckCards(id).length, 0);
    const color = (n.deck || S.decks[ids[0]] || {}).color || COLORS[0];
    const folded = S.fold.has(n.path);
    const sub = plural(total, 'carte', 'cartes') + (kids.length ? ' · ' + plural(kids.length, 'sous-deck', 'sous-decks') : '');
    const tog = kids.length ? `<button class="tog ${folded ? '' : 'open'}" data-fold="${esc(n.path)}" aria-label="${folded ? 'Déplier' : 'Replier'} ${esc(n.name)}"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg></button>` : '<span class="tog"></span>';
    return `<div class="deck${depth ? ' child' : ''}" style="margin-left:${depth * 18}px"><i class="bar" style="background:${esc(color)}"></i>${tog}
      <button class="go" data-study="${esc(n.path)}"><span class="nm">${esc(n.name)}<small>${sub}</small></span>
      <span class="cnt">${chip(c.n, 'c-n')}${chip(c.l, 'c-l')}${chip(c.r, 'c-r')}</span></button>
      <button class="more" ${n.deck ? `data-edit="${esc(n.deck.id)}"` : `data-group="${esc(n.path)}"`} aria-label="Réglages de ${esc(n.name)}">${DOTS}</button></div>` +
      (kids.length && !folded ? kids.map(k => row(k, depth + 1)).join('') : '');
  };
  box.innerHTML = [...deckTree().kids.values()].map(n => row(n, 0)).join('');
}

// Arborescence des decks à partir des noms Anki « Parent::Enfant »
function deckTree() {
  const root = { kids: new Map(), path: '' };
  for (const d of sortedDecks()) {
    let n = root, path = '';
    for (const p of d.name.split('::')) {
      path = path ? path + '::' + p : p;
      if (!n.kids.has(p)) n.kids.set(p, { name: p, path, kids: new Map(), deck: null });
      n = n.kids.get(p);
    }
    n.deck = d;
  }
  return root;
}
function subtreeIds(n) { const out = []; (function w(x) { if (x.deck) out.push(x.deck.id); x.kids.forEach(w); })(n); return out; }
function idsForPath(path) { return Object.values(S.decks).filter(d => d.name === path || d.name.startsWith(path + '::')).map(d => d.id); }
function findNode(path) { let n = deckTree(); for (const p of path.split('::')) { n = n.kids.get(p); if (!n) return null; } return n; }
S.fold = new Set((() => { try { return JSON.parse(localStorage.getItem('kioku_replies') || '[]'); } catch (e) { return []; } })());
function toggleFold(path) {
  S.fold.has(path) ? S.fold.delete(path) : S.fold.add(path);
  try { localStorage.setItem('kioku_replies', JSON.stringify([...S.fold])); } catch (e) { }
  renderHome();
}
function editGroup(path) {
  const n = findNode(path); if (!n) return;
  const ids = subtreeIds(n), total = ids.reduce((a, id) => a + deckCards(id).length, 0);
  openSheet(`<h3>${esc(n.name)}</h3><p>${plural(ids.length, 'sous-deck', 'sous-decks')}, ${plural(total, 'carte', 'cartes')}. Pour régler un sous-deck, utilise son propre menu ⋮.</p>
    <div class="row"><button class="btn ghost" data-act="close">Fermer</button></div>
    <div class="row"><button class="btn ghost" id="gDel">Supprimer tout le groupe</button></div>`);
  let armed = false;
  $('gDel').onclick = async () => {
    const b = $('gDel');
    if (!armed) { armed = true; b.classList.add('danger'); b.textContent = `Confirmer : supprimer ${plural(ids.length, 'deck', 'decks')} et ${plural(total, 'carte', 'cartes')}`; return; }
    b.disabled = true; b.textContent = 'Suppression…';
    try { for (const id of ids) await deleteDeck(id); closeSheet(); renderAll(); toast('Groupe supprimé'); }
    catch (e) { console.error(e); b.disabled = false; b.textContent = 'Réessayer la suppression'; toast(errMsg(e)); }
  };
}

// ---------------------------------------------------------------------
//  Statistiques
// ---------------------------------------------------------------------
function renderStats() {
  const sel = $('statsDeck'), keep = sel.value;
  const opts = [];
  (function w(n, depth) { n.kids.forEach(k => { opts.push(`<option value="${esc(k.path)}">${'\u00a0\u00a0\u00a0'.repeat(depth)}${esc(k.name)}</option>`); w(k, depth + 1); }); })(deckTree(), 0);
  sel.innerHTML = '<option value="">Tous les decks</option>' + opts.join('');
  sel.value = keep && idsForPath(keep).length ? keep : '';
  const deckIds = sel.value ? idsForPath(sel.value) : Object.keys(S.decks);
  const sk = streak(), now = Date.now(), today = Core.dayOf(now);
  const te = dayEntry(today) || { n: 0, ok: 0, ms: 0 };
  let n30 = 0, ok30 = 0;
  for (let i = 0; i < 30; i++) { const e = dayEntry(today - i); if (e) { n30 += e.n; ok30 += e.ok; } }
  const kpi = (v, l, cls = '') => `<div class="kpi ${cls}"><b>${esc(v)}</b><span>${esc(l)}</span></div>`;
  $('kpis').innerHTML = kpi(sk.cur, sk.cur > 1 ? 'jours de série' : 'jour de série', 'hot') + kpi(sk.best, 'record de série') +
    kpi(te.n, "cartes aujourd'hui") + kpi(n30 ? Math.round(ok30 / n30 * 100) + ' %' : '–', 'réussite sur 30 jours') +
    kpi(Math.round((te.ms || 0) / 60000) + ' min', "temps aujourd'hui") + kpi(sk.total, 'jours actifs au total');

  // carte de chaleur : 26 semaines, lundi en haut
  const dowToday = (new Date(Core.dayStart(today) + 43200e3).getDay() + 6) % 7;
  const start = today - dowToday - 25 * 7;
  let h = '';
  for (let d = start; d <= today + (6 - dowToday); d++) {
    const n = d > today ? -1 : (sk.days.get(d)?.n || 0);
    const lv = n < 0 ? '' : n === 0 ? '' : n < 10 ? 'l1' : n < 30 ? 'l2' : n < 80 ? 'l3' : 'l4';
    h += `<i class="${lv}" style="${n < 0 ? 'visibility:hidden' : ''}" title="${esc(Core.dayKey(d))} : ${Math.max(0, n)}"></i>`;
  }
  $('heat').innerHTML = h;
  requestAnimationFrame(() => { const el = $('heat'); el.scrollLeft = el.scrollWidth; });

  const bars = (vals, labels, id) => {
    const max = Math.max(1, ...vals);
    $(id).innerHTML = vals.map((v, i) => `<div title="${esc(labels[i])} : ${v}"><i style="height:${v / max * 100}%"></i><small>${esc(labels[i])}</small></div>`).join('');
  };
  const v30 = [], l30 = [];
  for (let i = 29; i >= 0; i--) {
    v30.push(dayEntry(today - i)?.n || 0);
    l30.push(i % 5 === 0 ? String(new Date(Core.dayStart(today - i) + 43200e3).getDate()) : '');
  }
  bars(v30, l30, 'bars30');

  const all = deckIds.flatMap(deckCards).filter(c => !c.st.x);
  const fv = Array(14).fill(0), fl = [];
  for (const c of all) {
    const s = c.st;
    if (s.t === 2) { const k = Math.max(0, s.d - today); if (k < 14) fv[k]++; }
    else if (s.t === 1 || s.t === 3) { const k = Math.max(0, Core.dayOf(s.d) - today); if (k < 14) fv[k]++; }
  }
  for (let i = 0; i < 14; i++) fl.push(i === 0 ? 'auj.' : String(new Date(Core.dayStart(today + i) + 43200e3).getDate()));
  bars(fv, fl, 'fore');

  const cnt = { n: 0, l: 0, y: 0, m: 0, s: 0 };
  for (const c of deckIds.flatMap(deckCards)) {
    const s = c.st;
    if (s.x) cnt.s++; else if (s.t === 0) cnt.n++; else if (s.t !== 2) cnt.l++; else if ((s.i || 0) >= 21) cnt.m++; else cnt.y++;
  }
  const tot = Object.values(cnt).reduce((a, b) => a + b, 0) || 1;
  const parts = [['n', 'Nouvelles', 'var(--new)'], ['l', 'En apprentissage', 'var(--lrn)'], ['y', 'Jeunes', '#86dcb4'], ['m', 'Mûres', 'var(--rev)'], ['s', 'Suspendues', 'var(--mut)']];
  $('states').innerHTML = parts.map(([k, , c]) => `<i style="width:${cnt[k] / tot * 100}%;background:${c}"></i>`).join('');
  $('statesL').innerHTML = parts.map(([k, l, c]) => `<span style="--c:${c}">${l} <b>${cnt[k]}</b></span>`).join('');
}

// ---------------------------------------------------------------------
//  Navigation
// ---------------------------------------------------------------------
function go(v) {
  S.view = v;
  $('v-home').classList.toggle('hide', v !== 'home');
  $('v-stats').classList.toggle('hide', v !== 'stats');
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  if (v === 'stats') renderStats(); else renderHome();
  scrollTo(0, 0);
}
function renderAll() { if (S.view === 'stats') renderStats(); else renderHome(); }

// ---------------------------------------------------------------------
//  Affichage d'une carte (dans une zone isolée, nettoyée par DOMPurify)
// ---------------------------------------------------------------------
const BASE_CSS = `:host{display:block}
.card{padding:28px 18px;font-size:24px;line-height:1.5;text-align:center;color:var(--ink);font-family:"Noto Sans JP","Plus Jakarta Sans",sans-serif;overflow-wrap:anywhere;min-height:100%}
img{max-width:100%;height:auto;border-radius:8px}
hr#answer{border:0;border-top:2px dashed var(--line);margin:22px 0}
.cloze{font-weight:700;color:var(--new)}
.snd{display:inline-grid;place-items:center;width:44px;height:44px;border-radius:50%;background:var(--acc);color:#fff;cursor:pointer;margin:4px;font-size:15px;vertical-align:middle;user-select:none}
.snd.miss{display:none}
ruby rt{font-size:.5em;opacity:.85}
details.hint summary{color:var(--acc);cursor:pointer;font-size:.8em}
a{color:var(--new)}`;
function cleanCss(css) {
  return String(css || '').replace(/@import[^;]*;/g, '')
    .replace(/\.card\s*\{[^}]*\}/g, r => r.replace(/(^|[;{\s])color\s*:\s*(black|#000(000)?)\s*;?/gi, '$1').replace(/background(-color)?\s*:\s*(white|#fff(fff)?)\s*;?/gi, ''));
}
function cardHtmlFix(html) {
  return html.replace(/\[sound:([^\]]+)\]/g, (m, f) => `<span class="snd" data-snd="${esc(f)}" role="button" aria-label="Écouter">▶</span>`);
}
function paint(html, model, deckId) {
  const host = $('cardHost');
  const sh = host.shadowRoot || host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = BASE_CSS + '\n' + cleanCss(model.css);
  const box = document.createElement('div');
  box.className = 'card' + (isDark() ? ' nightMode night_mode' : '');
  if (window.DOMPurify) {
    const frag = DOMPurify.sanitize(cardHtmlFix(html), { RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'option', 'script', 'iframe', 'object', 'embed', 'link', 'meta'], ADD_TAGS: ['rb'] });
    const media = S.media[deckId] || {};
    frag.querySelectorAll('img').forEach(img => {
      const src = img.getAttribute('src') || '';
      let name = src; try { name = decodeURIComponent(src); } catch (e) { }
      if (media[name]) img.src = mediaUrl(media[name]);
      else if (!/^(data:|blob:|https:)/.test(src)) img.remove();
    });
    frag.querySelectorAll('.snd[data-snd]').forEach(s => { if (!media[s.dataset.snd]) s.classList.add('miss'); });
    box.append(frag);
  } else {
    box.textContent = new DOMParser().parseFromString(html, 'text/html').body.textContent;
  }
  sh.replaceChildren(style, box);
  if (!sh._k) { sh._k = 1; sh.addEventListener('click', e => { const s = e.target.closest && e.target.closest('.snd'); if (s) { e.stopPropagation(); if (s.dataset.say) say(s.dataset.say, s.dataset.lang || langFor(s.dataset.say, deckId)); else playSnd(s.dataset.snd, deckId); } }); }
}
let audio;
// Reconnaît le vrai format d'un fichier audio d'après ses premiers octets (Android en a besoin pour le lire)
function sniffAudio(b) {
  const t = (i, str) => [...str].every((c, k) => b[i + k] === c.charCodeAt(0));
  if (t(0, 'ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (t(0, 'OggS')) return 'audio/ogg';
  if (t(0, 'RIFF')) return 'audio/wav';
  if (t(4, 'ftyp')) return 'audio/mp4';
  if (t(0, 'fLaC')) return 'audio/flac';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm';
  return '';
}
const sndCache = new Map();
async function playSnd(name, deckId) {
  const id = (S.media[deckId || SES?.cur?.deck] || {})[name];
  if (!id) return;
  try { audio && audio.pause(); } catch (e) { }
  try {
    let url = mediaUrl(id);
    if (LOCAL) {
      if (!sndCache.has(id)) {
        const buf = await (await fetch(url)).arrayBuffer();
        if (!buf.byteLength) throw { name: 'fichier vide' };
        const ext = (name.split('.').pop() || '').toLowerCase();
        const type = sniffAudio(new Uint8Array(buf, 0, Math.min(16, buf.byteLength))) || MIME[ext] || 'audio/mpeg';
        sndCache.set(id, URL.createObjectURL(new Blob([buf], { type })));
      }
      url = sndCache.get(id);
    }
    audio = new Audio(url);
    await audio.play();
  } catch (e) {
    console.warn('son', name, e);
    toast(`Impossible de lire « ${name} » (${(e && (e.name || e.message)) || 'erreur'})`);
  }
}
const soundsIn = html => [...String(html).matchAll(/\[sound:([^\]]+)\]/g)].map(m => m[1]);
const JA = /[\u3040-\u30ff\u3400-\u9fff]/;
let voicesP;
function voices() {
  if (!voicesP) voicesP = new Promise(r => {
    const v = speechSynthesis.getVoices(); if (v.length) return r(v);
    speechSynthesis.addEventListener('voiceschanged', () => r(speechSynthesis.getVoices()), { once: true });
    setTimeout(() => r(speechSynthesis.getVoices()), 1500);
  });
  return voicesP;
}
async function say(text, lang) {
  text = String(text || '').replace(/\s+/g, ' ').trim();
  if (!text) return;
  if (!('speechSynthesis' in window)) { toast("La lecture vocale n'est pas disponible dans ce navigateur"); return; }
  try {
    speechSynthesis.cancel();
    const vs = await voices(), base = lang.slice(0, 2);
    const v = vs.find(x => x.lang.replace('_', '-') === lang) || vs.find(x => x.lang.toLowerCase().startsWith(base));
    if (!v && vs.length && !S['warn' + base]) { S['warn' + base] = 1; toast(base === 'ja' ? 'Aucune voix japonaise : ajoute-la dans Android › Réglages › Synthèse vocale.' : 'Aucune voix pour cette langue sur cet appareil.'); }
    const u = new SpeechSynthesisUtterance(text); u.lang = lang; if (v) u.voice = v; u.rate = base === 'ja' ? 0.9 : 1;
    speechSynthesis.speak(u);
  } catch (e) { }
}
function langFor(text, deckId) { return JA.test(text) ? 'ja-JP' : (S.decks[deckId]?.ttsLang || 'fr-FR'); }
function cardText() {
  const box = $('cardHost').shadowRoot?.querySelector('.card'); if (!box) return '';
  const c = box.cloneNode(true);
  c.querySelectorAll('rt,rp,.snd,details,style').forEach(n => n.remove());
  return c.textContent.replace(/\s+/g, ' ').trim();
}
function sideText(side) {
  const t = cardText();
  if (side === 'a' && SES.qText && t.startsWith(SES.qText)) return t.slice(SES.qText.length);
  return t;
}
function speakSide(side, auto) {
  if (!SES || !SES.cur) return;
  const t = sideText(side);
  if (auto) { const mode = S.decks[SES.cur.deck]?.tts || 'ja'; if (mode === 'off' || (mode === 'ja' && !JA.test(t))) return; }
  if (t) say(t, langFor(t, SES.cur.deck));
}
function autoAudio(side) {
  const c = SES.cur, media = S.media[c.deck] || {};
  const qs = soundsIn(SES.html.q);
  const list = side === 'q' ? qs : soundsIn(SES.html.a).filter(x => !qs.includes(x));
  const f = list.find(n => media[n]);
  if (f) return playSnd(f, c.deck);
  const sh = $('cardHost').shadowRoot;
  const tts = [...sh.querySelectorAll('[data-say]')].find(x => side === 'q' || !SES.qSay.has(x.dataset.say));
  if (tts) return say(tts.dataset.say, tts.dataset.lang || langFor(tts.dataset.say, c.deck));
  speakSide(side, true);
}

// Diagnostic du son (onglet Stats de la version installée)
window.KiokuDiag = async out => {
  out.classList.remove('hide');
  const lines = []; const log = t => { lines.push(t); out.textContent = lines.join('\n'); };
  log('Version : ' + (document.body.innerText.match(/version du [^\n]*/) || ['?'])[0]);
  // 1. bip généré
  try {
    const AC = window.AudioContext || window.webkitAudioContext, ac = new AC();
    await ac.resume(); const o = ac.createOscillator(), g = ac.createGain();
    o.frequency.value = 660; g.gain.value = 0.2; o.connect(g); g.connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.4);
    log('1. Bip de test : envoyé (état ' + ac.state + ')');
  } catch (e) { log('1. Bip de test : ERREUR ' + (e.name || e)); }
  await sleep(700);
  // 2. un fichier audio des decks
  let found = null;
  for (const id in S.decks) {
    try { await loadNotes(id); } catch (e) { }
    const m = S.media[id] || {};
    const n = Object.keys(m).find(k => /\.(mp3|ogg|oga|opus|wav|m4a|aac|flac|webm|spx)$/i.test(k));
    if (n) { found = { deck: id, name: n, id: m[n] }; break; }
  }
  if (!found) log('2. Aucun fichier audio trouvé dans tes decks importés.');
  else {
    log('2. Fichier : ' + found.name);
    try {
      const url = mediaUrl(found.id);
      log('   adresse : ' + (url ? url.slice(0, 40) : 'AUCUNE'));
      const buf = await (await fetch(url)).arrayBuffer();
      const head = new Uint8Array(buf, 0, Math.min(16, buf.byteLength));
      log('   taille : ' + buf.byteLength + ' octets, format détecté : ' + (sniffAudio(head) || 'inconnu') + ', début : ' + [...head.slice(0, 8)].map(x => x.toString(16).padStart(2, '0')).join(' '));
      const type = sniffAudio(head) || 'audio/mpeg';
      const a = new Audio(URL.createObjectURL(new Blob([buf], { type })));
      a.onerror = () => log('   erreur de lecture : code ' + (a.error && a.error.code) + ' ' + ((a.error && a.error.message) || ''));
      await a.play();
      await sleep(1200);
      log('   lecture : durée ' + (isFinite(a.duration) ? a.duration.toFixed(2) + ' s' : a.duration) + ', position ' + a.currentTime.toFixed(2) + ' s, volume ' + a.volume + ', muet ' + a.muted + ', support ' + (a.canPlayType(type) || 'non'));
    } catch (e) { log('   ERREUR : ' + ((e && (e.name + ' ' + (e.message || ''))) || e)); }
  }
  // 3. voix
  try {
    const vs = await voices();
    log('3. Voix : ' + vs.length + ' disponibles, japonaise : ' + (vs.find(v => v.lang.toLowerCase().startsWith('ja')) ? 'oui' : 'non'));
    say('テストです', 'ja-JP');
  } catch (e) { log('3. Voix : ERREUR ' + (e.name || e)); }
  log('\nAs-tu entendu : 1. un bip ? 2. le son du deck ? 3. une voix japonaise ?');
};

// ---------------------------------------------------------------------
//  Session de révision
// ---------------------------------------------------------------------
let SES = null;
async function startStudy(deckIds) {
  const now = Date.now();
  const all = [], rev = [], neu = [];
  for (const id of deckIds) {
    const cards = deckCards(id); all.push(...cards);
    const q = Core.buildQueues(cards, now, limits(id));
    rev.push(...q.rev); neu.push(...q.neu);
  }
  rev.sort((a, b) => a.st.d - b.st.d);
  if (!rev.length && !neu.length && !all.some(c => !c.st.x && (c.st.t === 1 || c.st.t === 3) && c.st.d < Core.dayStart(Core.dayOf(now) + 1))) {
    toast("Rien à réviser ici pour l'instant"); return;
  }
  SES = { decks: deckIds, all, rev, neu, done: 0, ok: 0, ms: 0, combo: 0, best: 0, sinceNew: 0, undo: [], ahead: false, streakBefore: streak() };
  $('study').classList.remove('hide');
  document.body.style.overflow = 'hidden';
  $('cardHost').classList.remove('in');
  paint('<p style="opacity:.6">Chargement des cartes…</p>', { css: '' }, '');
  $('answer').classList.add('hide');
  try { await Promise.all(deckIds.map(loadNotes)); }
  catch (e) { closeStudy(); toast("Ces cartes n'ont pas encore été téléchargées : reconnecte-toi un instant."); return; }
  $('answer').classList.remove('hide');
  next();
}
function learnDue(limit) {
  return SES.all.filter(c => !c.st.x && (c.st.t === 1 || c.st.t === 3) && c.st.d <= limit).sort((a, b) => a.st.d - b.st.d);
}
function next() {
  const now = Date.now();
  let c = null, from = null;
  const l = learnDue(now)[0];
  if (l) { c = l; from = 'l'; }
  else {
    const ratio = SES.neu.length ? Math.max(1, Math.floor(SES.rev.length / SES.neu.length)) : Infinity;
    if (SES.neu.length && (!SES.rev.length || SES.sinceNew >= ratio)) { c = SES.neu.shift(); from = 'n'; }
    else if (SES.rev.length) { c = SES.rev.shift(); from = 'r'; }
    else { const la = learnDue(SES.ahead ? Infinity : now + Core.CFG.learnAhead)[0]; if (la) { c = la; from = 'l'; } }
  }
  if (!c) {
    const later = learnDue(Core.dayStart(Core.dayOf(now) + 1) - 1)[0];
    if (later) return showWait(later);
    return finish();
  }
  SES.prevSinceNew = SES.sinceNew;
  if (from === 'n') SES.sinceNew = 0; else if (from === 'r') SES.sinceNew++;
  show(c, from);
}
function showWait(c) {
  $('cardBox').classList.add('hide'); $('answer').classList.add('hide'); $('waitBox').classList.remove('hide');
  $('waitMsg').textContent = `Tu as tout vu pour l'instant. La prochaine carte en apprentissage revient dans ${Core.fmtDelay(c.st.d - Date.now())}.`;
  updateBar();
}
function updateBar() {
  const now = Date.now();
  const nl = learnDue(Core.dayStart(Core.dayOf(now) + 1) - 1).length;
  const n = SES.neu.length + (SES.from === 'n' && !SES.answered ? 1 : 0);
  const r = SES.rev.length + (SES.from === 'r' && !SES.answered ? 1 : 0);
  const cur = SES.answered ? '' : SES.from;
  $('qc').innerHTML = `<span class="c-n ${cur === 'n' ? 'cur' : ''}">${n}</span><span class="c-l ${cur === 'l' ? 'cur' : ''}">${nl}</span><span class="c-r ${cur === 'r' ? 'cur' : ''}">${r}</span>`;
  const left = n + nl + r;
  $('progI').style.width = (SES.done + left ? SES.done / (SES.done + left) * 100 : 100) + '%';
}
function show(c, from) {
  $('cardBox').classList.remove('hide'); $('answer').classList.remove('hide'); $('waitBox').classList.add('hide');
  SES.cur = c; SES.from = from; SES.flipped = false; SES.answered = false; SES.shownAt = Date.now();
  const note = (S.notes[c.deck] || {})[c.st.n];
  const model = note && S.models[note.m];
  if (!note || !model) { SES.html = { q: '<p>Carte introuvable (note manquante).</p>', a: '<p>Carte introuvable.</p>' }; SES.model = { css: '' }; }
  else { SES.html = Core.renderCard(model, note, c.st.o, S.decks[c.deck]?.name || ''); SES.model = model; }
  const host = $('cardHost');
  host.classList.remove('in'); void host.offsetWidth; host.classList.add('in');
  paint(SES.html.q, SES.model, c.deck);
  host.scrollTop = 0;
  $('showBtn').classList.remove('hide'); $('grades').classList.add('hide');
  $('undo').classList.toggle('on', SES.undo.length > 0);
  updateBar();
  SES.qText = cardText();
  SES.qSay = new Set([...$('cardHost').shadowRoot.querySelectorAll('[data-say]')].map(x => x.dataset.say));
  try { speechSynthesis.cancel(); } catch (e) { }
  autoAudio('q');
}
function flip() {
  if (!SES || SES.flipped || !SES.cur) return;
  SES.flipped = true;
  paint(SES.html.a, SES.model, SES.cur.deck);
  const hr = $('cardHost').shadowRoot.querySelector('#answer');
  const host = $('cardHost');
  if (hr && hr.offsetTop > host.clientHeight * 0.55) host.scrollTo({ top: hr.offsetTop - 60, behavior: 'smooth' });
  $('showBtn').classList.add('hide'); $('grades').classList.remove('hide');
  const now = Date.now();
  $('grades').querySelectorAll('button').forEach(b => b.querySelector('small').textContent = Core.nextLabel(SES.cur.st, +b.dataset.e, now));
  autoAudio('a');
}
function grade(ease, btn) {
  if (!SES || !SES.flipped || SES.answered) return;
  SES.answered = true;
  const c = SES.cur, now = Date.now(), prev = c.st;
  const ns = Core.answer(prev, ease, now);
  S.chunks[c.ch].cards[c.id] = ns; c.st = ns;
  const day = Core.dayOf(now), [m, dd] = ym(day);
  const mo = S.months[m] = S.months[m] || { d: {} }; mo.d = mo.d || {};
  const before = mo.d[dd] ? clone(mo.d[dd]) : null;
  const e = mo.d[dd] = mo.d[dd] || { n: 0, ok: 0, nw: 0, ms: 0, dk: {} };
  e.dk = e.dk || {};
  const took = Math.min(60000, now - SES.shownAt);
  e.n++; if (ease > 1) e.ok++; e.ms += took; if (prev.t === 0) e.nw = (e.nw || 0) + 1;
  const dk = e.dk[c.deck] = e.dk[c.deck] || { n: 0, r: 0 };
  if (prev.t === 0) dk.n++; else if (prev.t === 2) dk.r++;
  e.c = remainingToday() === 0 ? 1 : 0;
  SES.undo.push({ c, prev, before, day, from: SES.from, sinceNew: SES.prevSinceNew, stats: [SES.done, SES.ok, SES.ms, SES.combo, SES.best] });
  if (SES.undo.length > 30) SES.undo.shift();
  SES.done++; SES.ms += took;
  if (ease > 1) { SES.ok++; SES.combo++; SES.best = Math.max(SES.best, SES.combo); } else SES.combo = 0;
  saveCard(c.ch, c.id, ns); saveDay(day);
  buzz(ease === 1 ? [20, 40, 20] : 10);
  const cb = $('combo');
  cb.textContent = SES.combo >= 3 ? 'Combo ×' + SES.combo : ''; cb.classList.toggle('on', SES.combo >= 3);
  if (btn && ease > 1) {
    const r = btn.getBoundingClientRect(), p = document.createElement('div');
    p.className = 'pop'; p.textContent = '+1'; p.style.left = (r.left + r.width / 2 - 12) + 'px'; p.style.top = (r.top - 10) + 'px';
    p.style.color = getComputedStyle(btn).backgroundColor; document.body.append(p); setTimeout(() => p.remove(), 800);
  }
  next();
}
function undo() {
  if (!SES || !SES.undo.length) return;
  const u = SES.undo.pop(), c = u.c;
  if (SES.cur && SES.cur !== c && !SES.answered) {
    if (SES.from === 'n') SES.neu.unshift(SES.cur); else if (SES.from === 'r') SES.rev.unshift(SES.cur);
  }
  S.chunks[c.ch].cards[c.id] = u.prev; c.st = u.prev;
  const [m, dd] = ym(u.day);
  if (u.before) S.months[m].d[dd] = u.before; else delete S.months[m].d[dd];
  [SES.done, SES.ok, SES.ms, SES.combo, SES.best] = u.stats; SES.sinceNew = u.sinceNew;
  saveCard(c.ch, c.id, u.prev); saveDay(u.day);
  $('combo').classList.toggle('on', SES.combo >= 3);
  show(c, u.from);
  toast('Réponse annulée');
}
function closeStudy() {
  $('study').classList.add('hide'); $('done').classList.add('hide');
  document.body.style.overflow = ''; SES = null; try { audio && audio.pause(); speechSynthesis.cancel(); } catch (e) { }
  renderAll();
}
function finish() {
  updateCompletion();
  const sk = streak(), gained = sk.today && !SES.streakBefore.today, rem = remainingToday();
  $('study').classList.add('hide');
  const d = $('done'); d.classList.remove('hide');
  const acc = SES.done ? Math.round(SES.ok / SES.done * 100) : 0;
  $('doneTitle').textContent = gained ? `${plural(sk.cur, 'jour', 'jours')} de série !` : SES.done ? 'Session terminée' : 'Tout est à jour';
  $('doneMsg').textContent = gained ? (sk.cur > 1 ? 'Ta série continue. À demain !' : 'Ta série commence aujourd\'hui. À demain !') :
    rem > 0 ? `Encore ${plural(rem, 'carte', 'cartes')} à faire aujourd'hui pour valider ta série.` :
    SES.done ? (SES.best >= 5 ? `Meilleur combo : ${SES.best} bonnes réponses d'affilée.` : 'Bien joué, reviens demain pour la suite.') : "Rien d'autre à réviser pour le moment.";
  const mins = Math.max(SES.done ? 1 : 0, Math.round(SES.ms / 60000));
  $('doneTiles').innerHTML = `<div><b>${SES.done}</b><span>${SES.done > 1 ? 'cartes' : 'carte'}</span></div><div><b>${acc} %</b><span>réussite</span></div><div><b>${mins}</b><span>min</span></div>`;
  if (SES.done) confetti();
}
function confetti() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const cv = $('confetti'), ctx = cv.getContext('2d'); cv.classList.remove('hide');
  const W = cv.width = innerWidth, H = cv.height = innerHeight;
  const cols = ['#fff', '#ffd166', '#22b573', '#3b82f6', '#14161a'];
  const P = Array.from({ length: 120 }, () => ({ x: W / 2, y: H * 0.35, vx: (Math.random() - .5) * 14, vy: -Math.random() * 14 - 4, s: 5 + Math.random() * 6, r: Math.random() * 6, c: cols[Math.random() * cols.length | 0] }));
  let t = 0;
  const step = () => {
    ctx.clearRect(0, 0, W, H);
    for (const p of P) { p.x += p.vx; p.y += p.vy; p.vy += .45; p.r += .2; ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.r); ctx.fillStyle = p.c; ctx.fillRect(-p.s / 2, -p.s / 4, p.s, p.s / 2); ctx.restore(); }
    if (++t < 110) requestAnimationFrame(step); else { ctx.clearRect(0, 0, W, H); cv.classList.add('hide'); }
  };
  step();
}

// ---------------------------------------------------------------------
//  Fenêtres (import, réglages de deck)
// ---------------------------------------------------------------------
function openSheet(html) { $('sheet').innerHTML = html; $('modal').classList.remove('hide'); }
function closeSheet() { $('modal').classList.add('hide'); $('sheet').innerHTML = ''; }
$('modal').addEventListener('click', e => { if (e.target === $('modal') && !S.importing) closeSheet(); });

function editDeck(id) {
  const d = S.decks[id]; if (!d) return;
  const total = deckCards(id).length;
  openSheet(`<h3>Réglages du deck</h3><p>${plural(total, 'carte', 'cartes')}</p>
    <label for="dName">Nom</label><input id="dName" value="${esc(d.name)}">
    <label>Couleur</label><div class="sw" id="dCol">${COLORS.map(c => `<button style="background:${c}" data-c="${c}" class="${c === d.color ? 'on' : ''}" aria-label="Couleur ${c}"></button>`).join('')}</div>
    <div class="two"><div><label for="dNew">Nouvelles cartes / jour</label><input id="dNew" type="number" min="0" max="9999" inputmode="numeric" value="${d.newPerDay ?? 20}"></div>
    <div><label for="dRev">Révisions max / jour</label><input id="dRev" type="number" min="0" max="99999" inputmode="numeric" value="${d.revPerDay ?? 200}"></div></div>
    <label for="dTts">Lecture vocale automatique</label><select id="dTts">${[['ja', 'Seulement le japonais'], ['all', 'Tout lire'], ['off', 'Jamais']].map(([v, l]) => `<option value="${v}" ${(d.tts || 'ja') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <label for="dLang">Langue des textes qui ne sont pas en japonais</label><select id="dLang">${[['fr-FR', 'Français'], ['en-US', 'Anglais'], ['es-ES', 'Espagnol'], ['de-DE', 'Allemand'], ['it-IT', 'Italien'], ['ko-KR', 'Coréen'], ['zh-CN', 'Chinois']].map(([v, l]) => `<option value="${v}" ${(d.ttsLang || 'fr-FR') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <div class="row"><button class="btn ghost" data-act="close">Annuler</button><button class="btn" id="dSave">Enregistrer</button></div>
    <div class="row"><button class="btn ghost" id="dDel">Supprimer ce deck</button></div>`);
  let color = d.color;
  $('dCol').onclick = e => { const b = e.target.closest('button'); if (!b) return; color = b.dataset.c; $('dCol').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); };
  $('dSave').onclick = () => {
    const patch = { name: $('dName').value.trim() || d.name, color, newPerDay: Math.max(0, parseInt($('dNew').value) || 0), revPerDay: Math.max(0, parseInt($('dRev').value) || 0), tts: $('dTts').value, ttsLang: $('dLang').value };
    Object.assign(d, patch);
    const ref = col('decks').doc(id);
    if (!S.mem) write(ref, () => ref.update(patch));
    closeSheet(); renderAll(); toast('Deck enregistré');
  };
  let armed = false;
  $('dDel').onclick = async () => {
    const b = $('dDel');
    if (!armed) { armed = true; b.classList.add('danger'); b.textContent = `Confirmer : supprimer ${plural(total, 'carte', 'cartes')}`; return; }
    b.disabled = true; b.textContent = 'Suppression…';
    try { await deleteDeck(id); closeSheet(); renderAll(); toast('Deck supprimé'); }
    catch (e) { console.error(e); b.disabled = false; b.textContent = 'Réessayer la suppression'; toast(errMsg(e)); }
  };
}
async function deleteDeck(id) {
  const chIds = Object.keys(S.chunks).filter(k => S.chunks[k].deck === id);
  if (!S.mem) {
    for (const k of chIds) { await del(col('cards').doc(k)); await del(col('notes').doc(k)); }
    try {
      const med = await col('media').doc(id).get();
      const map = med.exists ? med.data().map || {} : {};
      if (S.assets) for (const a of new Set(Object.values(map))) { try { await S.assets.delete(a); } catch (e) { } }
    } catch (e) { }
    await del(col('media').doc(id));
    await del(col('decks').doc(id));
  }
  chIds.forEach(k => { delete S.chunks[k]; delete D.cards[k]; }); persistD();
  delete S.decks[id]; delete S.notes[id]; delete S.media[id];
}

// ----- Import -----
let sqlPromise;
function loadScript(src) { return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('script ' + src)); document.head.append(s); }); }
function getSQL() {
  if (!sqlPromise) sqlPromise = (async () => {
    try {
      await loadScript('lib/sql-wasm.js'); await loadScript('lib/sql-wasm-bin.js');
      const bin = Uint8Array.from(atob(window.SQL_WASM_B64), c => c.charCodeAt(0));
      return await window.initSqlJs({ wasmBinary: bin });
    } catch (e) {
      console.warn('wasm indisponible, version JS', e);
      window.initSqlJs = undefined;
      await loadScript('lib/sql-asm.js');
      return await window.initSqlJs();
    }
  })();
  return sqlPromise;
}
const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', spx: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', mp4: 'video/mp4', webm: 'video/webm' };

function importMenu() {
  if (!S.loaded) return toast('Patiente, tes données se chargent…');
  openSheet(`<h3>Importer depuis Anki</h3>
    <div class="found" style="padding:14px 16px"><b style="font-size:17px">Toute ma collection</b>
    <p>Tous tes decks d'un coup, avec ta progression, ton historique, tes réglages par jour, tes images et tes sons.</p>
    <p style="font-size:14px"><b>Anki sur ordinateur :</b> Fichier › Exporter… › format « Collection Anki (.colpkg) » › coche « Inclure les médias ».<br><b>AnkiDroid :</b> menu ⋮ de la liste des decks › Exporter… › « Collection Anki (.colpkg) » › coche « Inclure les médias ».</p>
    <button class="btn hot" data-act="pick" style="width:100%;margin-top:6px">Choisir un fichier .colpkg</button></div>
    <div class="found" style="padding:14px 16px"><b style="font-size:17px">Un seul deck</b>
    <p style="font-size:14px">Fichier › Exporter… › « Paquet de deck Anki (.apkg) » › coche « Inclure la progression » et « Inclure les médias ».</p>
    <button class="btn ghost" data-act="pick" style="width:100%;margin-top:6px;background:var(--bg)">Choisir un fichier .apkg</button></div>
    <p style="font-size:13px">Si tu réimportes un deck qui existe déjà dans Kioku, il est remplacé par la nouvelle version.</p>
    <div class="row"><button class="btn ghost" data-act="close">Annuler</button></div>`);
}
function pickFile() {
  if (!S.loaded) return toast('Patiente, tes données se chargent…');
  if (S.loadErr) return toast("Connexion impossible : l'import est désactivé pour l'instant.");
  $('file').value = ''; $('file').click();
}
$('file').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  S.importing = true;
  openSheet(`<h3>Lecture du fichier</h3><p>${esc(f.name)}</p><div class="pbar"><i id="ip" style="width:30%"></i></div><p id="it">Ouverture du paquet…</p>`);
  try {
    const [SQL, buf] = await Promise.all([getSQL(), f.arrayBuffer()]);
    $('ip').style.width = '70%';
    await sleep(30);
    const P = AnkiPkg.parse(new Uint8Array(buf), { SQL, unzipSync: fflate.unzipSync, zstd: fzstd.decompress });
    S.importing = false;
    showImportSummary(P);
  } catch (err) {
    console.error(err); S.importing = false;
    openSheet(`<h3>Import impossible</h3><p>Ce fichier n'a pas pu être lu. Vérifie que c'est bien un paquet Anki (.apkg ou .colpkg).</p><p style="font-size:13px">${esc(err.message || err)}</p><div class="row"><button class="btn" data-act="close">Fermer</button></div>`);
  }
});
function showImportSummary(P) {
  const byDeck = {};
  P.cards.forEach(c => byDeck[c.did] = (byDeck[c.did] || 0) + 1);
  const studied = P.cards.filter(c => c.type !== 0).length;
  const exists = P.decks.filter(d => S.decks['d' + d.ankiId]);
  openSheet(`<h3>Prêt à importer</h3>
    <p>${plural(P.decks.length, 'deck trouvé', 'decks trouvés')} :</p><div class="found" style="max-height:40vh;overflow:auto">${P.decks.map(d => `<div><span>${esc(d.name)}</span><b>${byDeck[d.ankiId] || 0}</b></div>`).join('')}</div>
    <p>${plural(P.cards.length, 'carte', 'cartes')} dont ${studied} déjà étudiée${studied > 1 ? 's' : ''}, ${plural(P.revlog.length, 'révision', 'révisions')} dans l'historique, ${plural(Object.keys(P.media).length, 'fichier média', 'fichiers médias')}.</p>
    ${exists.length ? `<p><b>${exists.map(d => esc(d.name)).join(', ')}</b> ${exists.length > 1 ? 'existent' : 'existe'} déjà et ${exists.length > 1 ? 'seront remplacés' : 'sera remplacé'} par cette version.</p>` : ''}
    <div class="row"><button class="btn ghost" data-act="close">Annuler</button><button class="btn hot" id="goImp">Importer</button></div>`);
  $('goImp').onclick = () => runImport(P);
}
async function runImport(P) {
  S.importing = true;
  openSheet(`<h3>Import en cours</h3><p>Garde cette page ouverte.</p><div class="pbar"><i id="ip"></i></div><p id="it">Préparation…</p>`);
  const prog = (pct, txt) => { const i = $('ip'), t = $('it'); if (i) i.style.width = Math.round(pct) + '%'; if (t && txt) t.textContent = txt; };
  try {
    const res = await doImport(P, prog);
    S.importing = false;
    const lines = [`${plural(res.cards, 'carte importée', 'cartes importées')}.`];
    if (res.mediaFail) lines.push(`${plural(res.mediaFail, 'fichier média n\'a', 'fichiers médias n\'ont')} pas pu être ajouté${res.mediaFail > 1 ? 's' : ''}. Pour ces sons, la voix du téléphone lira les cartes à la place.`);
    if (S.mem) lines.push("Attention : tu n'es pas connecté·e, ces cartes ne seront pas sauvegardées.");
    openSheet(`<h3>C'est prêt !</h3>${lines.map(l => `<p>${esc(l)}</p>`).join('')}<div class="row"><button class="btn hot" data-act="close">Voir mes decks</button></div>`);
    renderAll();
  } catch (err) {
    console.error(err); S.importing = false;
    openSheet(`<h3>L'import s'est interrompu</h3><p>${esc(errMsg(err))}</p><p>Tu peux relancer l'import du même fichier : le deck sera remplacé proprement.</p><div class="row"><button class="btn" data-act="close">Fermer</button></div>`);
    renderAll();
  }
}
async function pool(items, n, fn) {
  let i = 0;
  const run = async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}
async function doImport(P, prog) {
  const now = Date.now(), crtDay = Core.dayOf(P.crt * 1000), today = Core.dayOf(now);
  const deckIds = P.decks.map(d => 'd' + d.ankiId);
  const replaced = new Set();
  for (const id of deckIds) if (S.decks[id]) { prog(2, 'Suppression de l\'ancienne version…'); await deleteDeck(id); replaced.add(id); }

  const noteById = new Map(P.notes.map(n => [n.id, n]));
  const cardsByDeck = {};
  for (const c of P.cards) (cardsByDeck['d' + c.did] = cardsByDeck['d' + c.did] || []).push(c);

  // Médias réellement utilisés par les notes
  const allText = P.notes.map(n => n.flds.join(' ')).join('\n');
  const names = Object.keys(P.media).filter(n => allText.includes(n) || allText.includes(encodeURI(n)));
  const mediaMap = {}; let mediaFail = 0, mDone = 0;
  if (names.length && S.assets) {
    await pool(names, 3, async name => {
      const ext = (name.split('.').pop() || '').toLowerCase();
      try {
        const r = await S.assets.upload(new Blob([P.media[name]], { type: MIME[ext] || 'application/octet-stream' }));
        mediaMap[name] = r.id;
      } catch (e) { mediaFail++; }
      prog(5 + 40 * (++mDone / names.length), `Médias : ${mDone} / ${names.length}`);
    });
  } else mediaFail = S.assets ? 0 : names.length;

  // Modèles de cartes
  const mids = new Set(P.notes.map(n => n.mid));
  for (const mid of mids) if (P.models[mid]) { S.models[mid] = P.models[mid]; await put(col('models').doc(mid), P.models[mid]); }

  // Notes et cartes, découpées en paquets
  const jobs = [];
  let ci = 0;
  P.decks.forEach(d => {
    const id = 'd' + d.ankiId, list = (cardsByDeck[id] || []).slice().sort((a, b) => (a.nid < b.nid ? -1 : a.nid > b.nid ? 1 : a.ord - b.ord));
    const byNote = new Map();
    for (const c of list) { if (!byNote.has(c.nid)) byNote.set(c.nid, []); byNote.get(c.nid).push(c); }
    let k = 0, notes = {}, cards = {}, bytes = 0, nc = 0;
    const flush = () => { if (!nc) return; const ch = id + '_' + k++; jobs.push({ ch, deck: id, notes, cards }); notes = {}; cards = {}; bytes = 0; nc = 0; };
    for (const [nid, cs] of byNote) {
      const n = noteById.get(nid); if (!n) continue;
      const nn = { m: n.mid, f: n.flds, g: n.tags };
      const b = enc.encode(JSON.stringify(nn)).length;
      if (nc && (bytes + b > 170000 || nc + cs.length > 1200)) flush();
      notes[nid] = nn; bytes += b;
      for (const c of cs) { cards[c.id] = Object.assign(Core.fromAnki(c, crtDay, now), { n: nid, o: c.ord }); nc++; ci++; }
    }
    flush();
  });
  let jd = 0;
  await pool(jobs, 3, async j => {
    await put(col('notes').doc(j.ch), { deck: j.deck, notes: j.notes });
    await put(col('cards').doc(j.ch), { deck: j.deck, cards: j.cards });
    S.chunks[j.ch] = { deck: j.deck, cards: j.cards };
    S.notes[j.deck] = Object.assign(S.notes[j.deck] || {}, j.notes);
    prog(45 + 45 * (++jd / jobs.length), `Cartes : paquet ${jd} / ${jobs.length}`);
  });

  // Historique des révisions (seulement au premier import du deck)
  prog(92, 'Historique de révision…');
  const cardDeck = new Map(P.cards.map(c => [c.id, 'd' + c.did]));
  const seen = new Set(), touched = new Set();
  for (const r of P.revlog.slice().sort((a, b) => a.id - b.id)) {
    const deck = cardDeck.get(r.cid);
    if (!deck || replaced.has(deck) || !r.ease) continue;
    const day = Core.dayOf(r.id), [m, dd] = ym(day);
    const mo = S.months[m] = S.months[m] || { d: {} }; mo.d = mo.d || {};
    const e = mo.d[dd] = mo.d[dd] || { n: 0, ok: 0, nw: 0, ms: 0, dk: {} };
    e.n++; if (r.ease > 1) e.ok++; e.ms += Math.min(60000, r.time || 0);
    const first = !seen.has(r.cid); seen.add(r.cid); if (first) e.nw = (e.nw || 0) + 1;
    if (day === today) { e.dk = e.dk || {}; const dk = e.dk[deck] = e.dk[deck] || { n: 0, r: 0 }; if (first) dk.n++; else if (r.type === 1) dk.r++; }
    touched.add(m);
  }
  for (const m of touched) { await put(col('months').doc(m), clone(S.months[m])); S.monthExists[m] = true; }

  // Decks (en dernier, pour qu'un import interrompu n'apparaisse pas à moitié)
  let colorIdx = Object.keys(S.decks).length;
  for (const d of P.decks) {
    const id = 'd' + d.ankiId;
    const deck = { name: d.name, ankiId: d.ankiId, color: COLORS[colorIdx++ % COLORS.length], newPerDay: d.newPerDay ?? 20, revPerDay: d.revPerDay ?? 200, created: now };
    await put(col('media').doc(id), { deck: id, map: mediaMap });
    await put(col('decks').doc(id), deck);
    S.media[id] = mediaMap; S.decks[id] = Object.assign({ id }, deck);
  }
  prog(100, 'Terminé');
  return { cards: ci, mediaFail };
}

// ---------------------------------------------------------------------
//  Événements
// ---------------------------------------------------------------------
document.addEventListener('click', e => {
  const t = e.target.closest('[data-act],[data-study],[data-edit],[data-group],[data-fold],[data-v]');
  if (!t) return;
  if (t.dataset.act === 'close') closeSheet();
  else if (t.dataset.act === 'import') importMenu();
  else if (t.dataset.act === 'pick') { closeSheet(); pickFile(); }
  else if (t.dataset.fold) toggleFold(t.dataset.fold);
  else if (t.dataset.group) editGroup(t.dataset.group);
  else if (t.dataset.study) startStudy(idsForPath(t.dataset.study));
  else if (t.dataset.edit) editDeck(t.dataset.edit);
  else if (t.dataset.v) go(t.dataset.v);
});
$('importBtn').onclick = importMenu;
$('studyAll').onclick = () => startStudy(sortedDecks().map(d => d.id));
$('statsDeck').onchange = renderStats;
$('showBtn').onclick = flip;
$('cardHost').addEventListener('click', e => { if (!e.composedPath().some(n => n.classList && n.classList.contains('snd'))) flip(); });
$('grades').onclick = e => { const b = e.target.closest('button'); if (b) grade(+b.dataset.e, b); };
$('undo').onclick = undo;
$('speak').onclick = () => speakSide(SES && SES.flipped ? 'a' : 'q');
$('closeStudy').onclick = () => { if (SES && SES.done) finish(); else closeStudy(); };
$('doneBtn').onclick = closeStudy;
$('aheadBtn').onclick = () => { SES.ahead = true; next(); };
document.addEventListener('keydown', e => {
  if (!SES || $('study').classList.contains('hide') || e.target.matches('input,select,textarea')) return;
  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); SES.flipped ? grade(3, $('grades').children[2]) : flip(); }
  else if (/^[1-4]$/.test(e.key) && SES.flipped) grade(+e.key, $('grades').children[+e.key - 1]);
  else if (e.key === 'z' || e.key === 'u') undo();
  else if (e.key === 'r') $('speak').click();
  else if (e.key === 'Escape') $('closeStudy').click();
});
// Au retour sur la page (autre jour, autre appareil), on rafraîchit l'accueil
document.addEventListener('visibilitychange', () => { if (!document.hidden) { flush(); if (!SES && S.loaded) renderAll(); } });

// ---------------------------------------------------------------------
//  Démarrage
// ---------------------------------------------------------------------
async function boot(saved) {
  if (saved && saved.view === 'stats') S.view = 'stats';
  renderHome(); setSync();
  const c = window.claude;
  let db = null, uid = null;
  try { db = c ? await c.use('db') : null; } catch (e) { }
  try { const user = c ? await c.use('user') : null; uid = user ? await user.id() : null; } catch (e) { }
  try { S.assets = c ? await c.use('assets') : null; } catch (e) { }
  if (!db || !uid) {
    S.mem = true; S.loaded = true;
    banner("La sauvegarde n'est pas disponible ici : ouvre cette page depuis ton compte claude.ai pour garder tes decks et ta progression.");
    setSync(); go(S.view); return;
  }
  S.db = db; S.uid = uid; S.root = db.doc('data/users/' + uid + '/app');
  const slow = setTimeout(() => banner('La connexion est lente, tes données arrivent…'), 10000);
  try {
    const [dk, md, mo] = await Promise.all([col('decks').get(), col('models').get(), col('months').get()]);
    dk.docs.forEach(d => S.decks[d.id] = Object.assign({ id: d.id }, clone(d.data())));
    md.docs.forEach(d => S.models[d.id] = clone(d.data()));
    mo.docs.forEach(d => { S.months[d.id] = clone(d.data()); S.monthExists[d.id] = true; });
    await Promise.all(Object.keys(S.decks).map(loadCards));
    clearTimeout(slow); banner('');
    // réponses données hors ligne lors d'une visite précédente
    loadD();
    for (const ch in D.cards) { if (!S.chunks[ch]) { delete D.cards[ch]; continue; } Object.assign(S.chunks[ch].cards, D.cards[ch]); }
    for (const m in D.days) { const mo = S.months[m] = S.months[m] || { d: {} }; mo.d = mo.d || {}; for (const dd in D.days[m]) { if (D.days[m][dd]) mo.d[dd] = D.days[m][dd]; else delete mo.d[dd]; } }
  } catch (e) {
    console.error(e); clearTimeout(slow); S.loadErr = true;
    banner('Impossible de charger tes données pour le moment. Vérifie ta connexion puis recharge la page.');
  }
  S.loaded = true; setSync(); go(S.view);
  if (!S.loadErr) {
    flushSoon(500);
    // télécharge toutes les cartes à l'avance pour pouvoir réviser sans réseau
    for (const id of Object.keys(S.decks)) { try { await loadNotes(id); } catch (e) { } }
    if (!LOCAL) for (const id of Object.keys(S.decks)) for (const a of new Set(Object.values(S.media[id] || {}))) { try { await fetch('/_blob/' + a); } catch (e) { } }
  }
}
addEventListener('online', () => flush());
addEventListener('offline', setSync);
const hot = window.claude?.hot;
hot?.snapshot?.(() => ({ view: S.view }));
hot?.ready ? hot.ready(boot) : boot(hot?.data ?? {});
}
