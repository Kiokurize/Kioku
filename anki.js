// Lecture des paquets Anki (.apkg / .colpkg), anciens et nouveaux formats.
// Dépendances passées en paramètre : SQL (sql.js), unzipSync (fflate), zstd (fzstd.decompress)
(function (root) {
  const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
  const isZstd = b => b && b.length > 4 && ZSTD_MAGIC.every((v, i) => b[i] === v);

  // --- mini lecteur protobuf (juste ce dont on a besoin) ---
  function pbRead(buf) {
    const out = {}; let i = 0;
    const varint = () => { let r = 0, s = 0, b; do { b = buf[i++]; r += (b & 0x7f) * Math.pow(2, s); s += 7; } while (b & 0x80); return r; };
    while (i < buf.length) {
      const key = varint(), f = Math.floor(key / 8), t = key & 7;
      let v;
      if (t === 0) v = varint();
      else if (t === 2) { const l = varint(); v = buf.subarray(i, i + l); i += l; }
      else if (t === 1) { v = buf.subarray(i, i + 8); i += 8; }
      else if (t === 5) { v = buf.subarray(i, i + 4); i += 4; }
      else break;
      (out[f] = out[f] || []).push(v);
    }
    return out;
  }
  const td = new TextDecoder();
  const pbStr = (m, f) => (m[f] && m[f][0] instanceof Uint8Array) ? td.decode(m[f][0]) : '';
  const pbNum = (m, f) => (m[f] && typeof m[f][0] === 'number') ? m[f][0] : 0;

  function rows(db, sql) {
    const res = db.exec(sql);
    if (!res.length) return [];
    const { columns, values } = res[0];
    return values.map(v => Object.fromEntries(columns.map((c, k) => [c, v[k]])));
  }
  function hasTable(db, name) {
    return rows(db, `select name from sqlite_master where type='table' and name='${name}'`).length > 0;
  }

  function parse(bytes, { SQL, unzipSync, zstd }) {
    // Fichier de collection brut (collection.anki2), copié directement depuis le dossier d'Anki
    const isSqlite = bytes.length > 16 && new TextDecoder().decode(bytes.subarray(0, 15)) === 'SQLite format 3';
    const files = isSqlite ? { 'collection.anki2': bytes } : unzipSync(bytes);
    let colBytes = files['collection.anki21b'];
    if (colBytes) colBytes = zstd(colBytes);
    else colBytes = files['collection.anki21'] || files['collection.anki2'];
    if (!colBytes) throw new Error("Ce fichier ne contient pas de collection Anki.");
    const db = new SQL.Database(colBytes);
    try {
      const col = rows(db, 'select * from col')[0] || {};
      const crt = Number(col.crt) || Math.floor(Date.now() / 1000);
      const models = {}, decks = {};
      if (hasTable(db, 'notetypes')) {
        for (const r of rows(db, 'select id,name,config from notetypes')) {
          const cfg = pbRead(r.config || new Uint8Array());
          models[r.id] = { name: r.name, type: pbNum(cfg, 1), css: pbStr(cfg, 3), flds: [], tmpls: [] };
        }
        for (const r of rows(db, 'select ntid,ord,name from fields order by ntid,ord'))
          if (models[r.ntid]) models[r.ntid].flds[r.ord] = r.name;
        for (const r of rows(db, 'select ntid,ord,name,config from templates order by ntid,ord')) {
          if (!models[r.ntid]) continue;
          const cfg = pbRead(r.config || new Uint8Array());
          models[r.ntid].tmpls[r.ord] = { name: r.name, qfmt: pbStr(cfg, 1), afmt: pbStr(cfg, 2) };
        }
        const confs = {};
        if (hasTable(db, 'deck_config')) for (const r of rows(db, 'select id,config from deck_config')) {
          const c = pbRead(r.config || new Uint8Array());
          confs[r.id] = { n: pbNum(c, 9), r: pbNum(c, 10) };
        }
        for (const r of rows(db, 'select id,name,kind from decks')) {
          let conf = null;
          try { const k = pbRead(r.kind || new Uint8Array()); if (k[1] && k[1][0] instanceof Uint8Array) conf = confs[pbNum(pbRead(k[1][0]), 1)] || null; } catch (e) { }
          decks[r.id] = { name: String(r.name).split('\x1f').join('::'), conf };
        }
      } else {
        const ms = JSON.parse(col.models || '{}');
        for (const id in ms) {
          const m = ms[id];
          models[id] = {
            name: m.name, type: m.type || 0, css: m.css || '',
            flds: (m.flds || []).sort((a, b) => a.ord - b.ord).map(f => f.name),
            tmpls: (m.tmpls || []).sort((a, b) => a.ord - b.ord).map(t => ({ name: t.name, qfmt: t.qfmt, afmt: t.afmt }))
          };
        }
        const ds = JSON.parse(col.decks || '{}'), dc = JSON.parse(col.dconf || '{}');
        for (const id in ds) {
          const c = dc[ds[id].conf];
          decks[id] = { name: ds[id].name, conf: c ? { n: c.new && c.new.perDay, r: c.rev && c.rev.perDay } : null };
        }
      }
      const notes = rows(db, 'select id,mid,tags,flds from notes').map(n => ({
        id: String(n.id), mid: String(n.mid), tags: String(n.tags || '').trim(), flds: String(n.flds).split('\x1f')
      }));
      const cards = rows(db, 'select id,nid,did,ord,type,queue,due,ivl,factor,reps,lapses,left,odid,odue from cards').map(c => ({
        id: String(c.id), nid: String(c.nid), did: String(c.odid ? c.odid : c.did), ord: c.ord,
        type: c.type, queue: c.queue, due: c.odid ? c.odue : c.due, ivl: c.ivl, factor: c.factor,
        reps: c.reps, lapses: c.lapses, left: c.left
      }));
      const revlog = hasTable(db, 'revlog') ? rows(db, 'select id,cid,ease,time,type from revlog').map(r => ({ id: Number(r.id), cid: String(r.cid), ease: r.ease, time: r.time, type: r.type })) : [];

      // Médias
      const media = {};
      const mf = files['media'];
      if (mf) {
        let map = null;
        try { map = JSON.parse(td.decode(mf)); } catch (e) { map = null; }
        if (map && typeof map === 'object') {
          for (const k in map) if (files[k]) media[map[k]] = files[k];
        } else {
          const raw = isZstd(mf) ? zstd(mf) : mf;
          const entries = (pbRead(raw)[1] || []);
          entries.forEach((e, idx) => {
            const name = pbStr(pbRead(e), 1);
            let data = files[String(idx)];
            if (name && data) media[name] = isZstd(data) ? zstd(data) : data;
          });
        }
      }
      // Ne garder que les decks qui ont des cartes
      const used = new Set(cards.map(c => c.did));
      const deckList = Object.keys(decks).filter(id => used.has(id)).map(id => ({
        ankiId: id, name: decks[id].name,
        newPerDay: decks[id].conf && Number.isFinite(decks[id].conf.n) ? decks[id].conf.n : 20,
        revPerDay: decks[id].conf && Number.isFinite(decks[id].conf.r) && decks[id].conf.r > 0 ? decks[id].conf.r : 200
      }));
      // Cartes dans un deck inconnu -> deck "Importé"
      for (const id of used) if (!decks[id]) deckList.push({ ankiId: id, name: 'Importé' });
      return { crt, models, decks: deckList, notes, cards, revlog, media };
    } finally { db.close(); }
  }
  root.AnkiPkg = { parse };
})(typeof window !== 'undefined' ? window : globalThis);
