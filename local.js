// Version installable de Kioku : remplace le stockage de claude.ai par une base sur le téléphone (IndexedDB).
// Elle expose la même interface (window.claude.use('db' | 'user' | 'assets')) que l'appli attend.
(function () {
  window.KIOKU_LOCAL = true;
  const DBNAME = 'kioku', V = 1;
  let idbP;
  function idb() {
    if (!idbP) idbP = new Promise((res, rej) => {
      const r = indexedDB.open(DBNAME, V);
      r.onupgradeneeded = () => { const d = r.result; if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs'); if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs'); };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    return idbP;
  }
  async function tx(store, mode, fn) {
    const d = await idb();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode), st = t.objectStore(store);
      let out; const r = fn(st); if (r) r.onsuccess = () => out = r.result;
      t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('abort'));
    });
  }
  async function allEntries(store) {
    const d = await idb();
    return new Promise((res, rej) => {
      const out = [], r = d.transaction(store).objectStore(store).openCursor();
      r.onsuccess = () => { const c = r.result; if (c) { out.push([c.key, c.value]); c.continue(); } else res(out); };
      r.onerror = () => rej(r.error);
    });
  }

  // ---------- documents ----------
  const mem = new Map();
  let loaded;
  const ready = () => loaded || (loaded = allEntries('docs').then(es => es.forEach(([k, v]) => mem.set(k, v))));
  const freeze = o => { if (o && typeof o === 'object') { Object.freeze(o); Object.values(o).forEach(freeze); } return o; };
  const copy = o => JSON.parse(JSON.stringify(o));
  const snap = path => { const d = mem.get(path); return { id: path.split('/').pop(), exists: !!d, data: () => d ? freeze(copy(d)) : undefined, metadata: { fromCache: false, hasPendingWrites: false } }; };
  const merge = (a, b) => { for (const k in b) { if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object' && !Array.isArray(a[k])) merge(a[k], b[k]); else a[k] = b[k]; } return a; };
  const persist = path => mem.has(path) ? tx('docs', 'readwrite', st => st.put(mem.get(path), path)) : tx('docs', 'readwrite', st => st.delete(path));
  const quota = e => { const err = { code: e && e.name === 'QuotaExceededError' ? 'quota_exceeded' : 'unavailable', message: String(e) }; throw err; };
  function docRef(path) {
    return {
      path, id: path.split('/').pop(),
      async get() { await ready(); return snap(path); },
      async set(d) { await ready(); mem.set(path, copy(d)); await persist(path).catch(quota); },
      async update(d) { await ready(); if (!mem.has(path)) throw { code: 'invalid_argument', message: 'document absent' }; merge(mem.get(path), copy(d)); await persist(path).catch(quota); },
      async delete() { await ready(); mem.delete(path); await persist(path); },
      collection(p) { return colRef(path + '/' + p); }
    };
  }
  function colRef(path, filters = []) {
    return {
      path,
      where(f, op, v) { return colRef(path, filters.concat([[f, v]])); },
      async get() {
        await ready();
        const docs = [...mem.keys()].filter(k => k.slice(0, k.lastIndexOf('/')) === path && filters.every(([f, v]) => mem.get(k)[f] === v)).sort().map(snap);
        return { docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false } };
      },
      doc(id) { return docRef(path + '/' + (id || Math.random().toString(36).slice(2))); }
    };
  }

  // ---------- médias (images et sons) ----------
  const urls = new Map();
  let blobsLoaded;
  const loadBlobs = () => blobsLoaded || (blobsLoaded = allEntries('blobs').then(es => es.forEach(([k, b]) => urls.set(k, URL.createObjectURL(b)))));
  const assets = {
    async upload(blob) {
      const id = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      await tx('blobs', 'readwrite', st => st.put(blob, id)).catch(quota);
      urls.set(id, URL.createObjectURL(blob));
      return { id, url: urls.get(id), sizeBytes: blob.size, contentType: blob.type };
    },
    async delete(id) { await tx('blobs', 'readwrite', st => st.delete(id)); const u = urls.get(id); if (u) URL.revokeObjectURL(u); urls.delete(id); },
    urlOf: id => urls.get(id) || ''
  };

  window.claude = {
    use: async name => {
      if (name === 'db') { await ready(); return { doc: docRef, collection: p => colRef(p) }; }
      if (name === 'user') return { id: async () => 'local' };
      if (name === 'assets') { await loadBlobs(); return assets; }
      return null;
    }
  };
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) { }

  // ---------- sauvegarde / restauration (fichier .kioku) ----------
  async function exportBackup() {
    const docs = await allEntries('docs'), blobs = await allEntries('blobs');
    const files = { 'docs.json': new TextEncoder().encode(JSON.stringify(docs)) };
    for (const [k, b] of blobs) files['blobs/' + k] = [new Uint8Array(await b.arrayBuffer()), { level: 0 }];
    files['blobs.json'] = new TextEncoder().encode(JSON.stringify(blobs.map(([k, b]) => [k, b.type])));
    const zip = fflate.zipSync(files);
    const d = new Date(), name = `kioku-sauvegarde-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.kioku`;
    const file = new File([zip], name, { type: 'application/zip' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: 'Sauvegarde Kioku' }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; document.body.append(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  }
  async function restoreBackup(file) {
    const z = fflate.unzipSync(new Uint8Array(await file.arrayBuffer()));
    if (!z['docs.json']) throw new Error("Ce fichier n'est pas une sauvegarde Kioku.");
    const docs = JSON.parse(new TextDecoder().decode(z['docs.json']));
    const types = new Map(JSON.parse(new TextDecoder().decode(z['blobs.json'] || new TextEncoder().encode('[]'))));
    await tx('docs', 'readwrite', st => st.clear());
    await tx('blobs', 'readwrite', st => st.clear());
    for (let i = 0; i < docs.length; i += 200) { const part = docs.slice(i, i + 200); await tx('docs', 'readwrite', st => { part.forEach(([k, v]) => st.put(v, k)); }); }
    for (const k in z) if (k.startsWith('blobs/')) { const id = k.slice(6); await tx('blobs', 'readwrite', st => st.put(new Blob([z[k]], { type: types.get(id) || '' }), id)); }
    try { localStorage.removeItem('kioku_attente_local'); } catch (e) { }
    location.reload();
  }
  window.KiokuBackup = { exportBackup, restoreBackup };
})();
