/* App-shell service worker for offline use under Vite's /planner/ base path.
 * Never caches sync.json or anything from api.github.com (or any cross-origin request). */

const CACHE = 'planner-shell-v3';
const BASE = self.registration?.scope ? new URL('./', self.registration.scope).pathname : '/planner/';

const SHELL_URLS = [
  BASE + 'manifest.webmanifest',
  BASE + 'icons/icon.svg',
  BASE + 'icons/icon-192.png',
  BASE + 'icons/icon-512.png',
  BASE + 'icons/icon-maskable-512.png',
  BASE + 'icons/apple-touch-icon.png',
];

function shouldBypass(request) {
  if (request.method !== 'GET') return true;
  const url = new URL(request.url);
  if (url.hostname === 'api.github.com') return true;
  if (url.origin !== self.location.origin) return true;
  if (url.pathname === '/sync.json' || url.pathname.endsWith('/sync.json')) return true;
  if (url.pathname === BASE + 'sw.js') return true;
  if (url.searchParams.has('fresh')) return true; // the version check: kept, every one would stay in the cache for good
  if (!url.pathname.startsWith(BASE)) return true;
  return false;
}

function assetUrlsFromHtml(html) {
  const found = new Set();
  const escapedBase = BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:href|src)=["'](${escapedBase}assets/[^"'?#]+)`, 'g');
  let m;
  while ((m = re.exec(html)) !== null) {
    found.add(m[1]);
  }
  return [...found];
}

/** The files of the look (theme) that is on: the page tells its name, its own html says which files that is. */
const LOOK = BASE + 'look';
function lookUrlsFromHtml(html, look) {
  try {
    const looks = JSON.parse(/<meta name="looks" content='([^']*)'/.exec(html)[1]);
    return (looks[look]?.f || []).map((f) => BASE + f);
  } catch {
    return [];
  }
}
/** Never in the way of the page: without its drawings a look is still whole. */
async function keepLook(cache, html) {
  const look = await (await cache.match(LOOK))?.text();
  if (!look) return;
  await Promise.all(lookUrlsFromHtml(html, look).map(async (url) => (await cache.match(url, { ignoreVary: true })) || cache.add(new Request(url)).catch(() => {})));
}

/** Pages may be kept side by side; old files only go (forgetOld) while none is, or a page could lose a file it was just given. */
const keeping = (fn) => (self.navigator?.locks ? self.navigator.locks.request('planner-keep', { mode: 'shared' }, fn) : fn());

/**
 * The files of older versions go, but only when nobody can still need them: the planner is open once, that page is of the same
 * version as the one that is kept, and it says so itself (update.ts). Not sure = nothing goes, the next start asks again.
 * What stays is every file the kept page names, and what those name in turn (the cursors, the drawings, their pictures).
 */
async function forgetOld(page, build) {
  if (typeof build !== 'string' || !page || !self.navigator?.locks) return;
  await self.navigator.locks.request('planner-keep', { ifAvailable: true }, async (free) => {
    if (!free) return;
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (open.length !== 1 || open[0].id !== page.id) return;
    const cache = await caches.open(CACHE);
    const text = async (r) => (await (await cache.match(r, { ignoreVary: true }))?.text()) ?? '';
    const html = await text(BASE + 'index.html');
    if (!html.includes(`<meta name="build" content="${build}"`)) return;
    const old = new Map();
    for (const r of await cache.keys()) {
      const { pathname } = new URL(r.url);
      if (pathname.startsWith(BASE + 'assets/')) old.set(pathname.split('/').pop(), r);
    }
    const read = [html];
    while (read.length) {
      const names = read.pop();
      for (const [name, r] of [...old]) {
        if (!names.includes(name)) continue;
        old.delete(name);
        if (/\.(js|css)$/.test(name)) read.push(await text(r));
      }
    }
    await Promise.all([...old.values()].map((r) => cache.delete(r, { ignoreVary: true })));
  });
}

self.addEventListener('message', (event) => {
  if (event.data?.build) return event.waitUntil(forgetOld(event.source, event.data.build));
  const look = event.data?.look;
  if (typeof look !== 'string') return;
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.put(LOOK, new Response(look));
      const page = await cache.match(BASE + 'index.html');
      if (page) await keepLook(cache, await page.text());
    })(),
  );
});

/** Keep this page for later, but only once every file it needs is here too: a page without its script is a blank one. */
const keepPage = (res) => keeping(() => keepAll(res));
async function keepAll(res) {
  const html = await res.clone().text();
  const assets = assetUrlsFromHtml(html);
  if (!assets.some((url) => url.endsWith('.js'))) throw new Error('not the planner'); // a wifi login page, say
  const cache = await caches.open(CACHE);
  await Promise.all(assets.map(async (url) => (await cache.match(url, { ignoreVary: true })) || cache.add(new Request(url))));
  await keepLook(cache, html);
  await cache.put(BASE + 'index.html', res);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // if this fails, the worker before this one stays in charge, and the browser tries again later
      const res = await fetch(BASE + 'index.html', { cache: 'reload' });
      if (!res.ok) throw new Error('no page');
      await keepPage(res);
      await Promise.all(
        SHELL_URLS.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => {}),
        ),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k.startsWith('planner-shell-') && k !== CACHE).map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (shouldBypass(request)) return;

  const url = new URL(request.url);

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        // the server's page if it answers right away, else the copy from last time: a start never waits for slow wifi.
        // main.tsx then asks which build is live and reloads into it with ?v=, and that one does wait for the server
        // (the old copy again would leave the page stuck on the old version).
        let keeping;
        const cached = (await caches.match(BASE + 'index.html')) || (await caches.match(BASE));
        const live = fetch(request.url, { cache: 'no-store', credentials: 'same-origin' }).then((res) => {
          if (res.ok) keeping = keepPage(res.clone()).catch(() => {});
          return res;
        });
        if (!cached) return live.catch(() => Response.error());
        const safe = live.catch(() => cached);
        event.waitUntil(safe.then(() => keeping));
        if (url.searchParams.has('v')) return safe;
        return Promise.race([safe, new Promise((ok) => setTimeout(() => ok(cached), 150))]);
      })(),
    );
    return;
  }

  if (url.pathname.startsWith(BASE + 'assets/')) {
    event.respondWith(
      (async () => {
        const cached = await caches.match(request, { ignoreVary: true });
        if (cached) return cached;
        const res = await fetch(request);
        if (res.ok) {
          const cache = await caches.open(CACHE);
          cache.put(request, res.clone());
        }
        return res;
      })(),
    );
    return;
  }

  event.respondWith(
    (async () => {
      try {
        const res = await fetch(request);
        if (res.ok) {
          const cache = await caches.open(CACHE);
          cache.put(request, res.clone());
        }
        return res;
      } catch {
        const cached = await caches.match(request, { ignoreVary: true });
        return cached || Response.error();
      }
    })(),
  );
});
