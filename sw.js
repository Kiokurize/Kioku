// Service worker : garde l'appli en cache pour qu'elle s'ouvre sans réseau.
const CACHE = 'kioku-408764b22d';
const SHELL = ["./", "anki.js", "app.js", "core.js", "fonts.css", "fonts/plus-jakarta-sans-latin-400-normal.woff2", "fonts/plus-jakarta-sans-latin-500-normal.woff2", "fonts/plus-jakarta-sans-latin-700-normal.woff2", "fonts/plus-jakarta-sans-latin-800-normal.woff2", "icon-192.png", "icon-512.png", "index.html", "lib/fflate.js", "lib/fzstd.js", "lib/purify.js", "lib/sql-asm.js", "lib/sql-wasm-bin.js", "lib/sql-wasm.js", "local.js", "manifest.webmanifest"];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET' || new URL(r.url).origin !== location.origin) return;
  e.respondWith(caches.match(r, { ignoreSearch: true }).then(hit => hit || fetch(r).catch(() => caches.match('./'))));
});
