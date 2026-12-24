const SHELL_CACHE = 'krikbuzz-shell-v1';
const DATA_CACHE = 'krikbuzz-data-v1';
const SHELL_URLS = ['/', '/demo', '/manifest.webmanifest', '/icons/krikbuzz.svg'];
const PUBLIC_SCORE_PATHS = new Set(['/api/matches', '/api/matches/demo']);
const snapshotWrites = new Map();

async function scoreSnapshot(request, response) {
  const key = request.url;
  const predecessor = snapshotWrites.get(key) ?? Promise.resolve();
  const update = predecessor.catch(() => {}).then(() => storeScoreSnapshot(request, response));
  snapshotWrites.set(key, update);
  try { await update; }
  finally { if (snapshotWrites.get(key) === update) snapshotWrites.delete(key); }
}

async function storeScoreSnapshot(request, response) {
  const cache = await caches.open(DATA_CACHE);
  const incoming = await response.clone().json().catch(() => null);
  const incomingSeq = Number(incoming?.seq ?? incoming?.matches?.[0]?.seq);
  if (!Number.isSafeInteger(incomingSeq) || incomingSeq < 0) return;
  const previous = await cache.match(request);
  if (previous) {
    const old = await previous.clone().json().catch(() => null);
    const oldSeq = Number(old?.seq ?? old?.matches?.[0]?.seq);
    if (Number.isSafeInteger(oldSeq) && oldSeq > incomingSeq) return;
  }
  await cache.put(request, response.clone());
}

async function offlineResponse(request, cacheName) {
  const cached = await caches.open(cacheName).then(cache => cache.match(request));
  if (!cached) throw new Error('No cached response');
  const headers = new Headers(cached.headers);
  headers.set('x-krikbuzz-offline', 'true');
  return new Response(await cached.arrayBuffer(), { status: cached.status, statusText: cached.statusText, headers });
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(cache => cache.addAll(SHELL_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(k => k.startsWith('krikbuzz-') && k !== SHELL_CACHE && k !== DATA_CACHE).map(k => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  // Never cache authenticated requests or private/auth endpoints.
  if (request.headers.has('authorization')) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/auth/') || url.pathname.startsWith('/api/admin/') || url.pathname === '/api/predictions/me') {
    return;
  }

  if (SHELL_URLS.includes(url.pathname)) {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) await caches.open(SHELL_CACHE).then(cache => cache.put(request, response.clone())).catch(() => {});
        return response;
      } catch { return offlineResponse(request, SHELL_CACHE); }
    })());
    return;
  }

  if (PUBLIC_SCORE_PATHS.has(url.pathname)) {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) await scoreSnapshot(request, response).catch(() => {});
        return response;
      } catch { return offlineResponse(request, DATA_CACHE); }
    })());
  }
});

self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch {}
  const title = data.title || 'Krikbuzz Live · Wicket!';
  const body = data.body || 'A wicket just fell in the live match.';
  event.waitUntil(self.registration.showNotification(title, {
    body, tag: `krikbuzz-wicket-${data.matchId || 'demo'}-${data.sequence || 'latest'}`,
    data: { url: data.url === '/demo' ? '/demo' : '/' }
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = event.notification.data?.url === '/demo' ? '/demo' : '/';
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async clients => {
    const existing = clients.find(client => new URL(client.url).origin === self.location.origin);
    if (existing) {
      if (typeof existing.navigate === 'function') await existing.navigate(target);
      return existing.focus();
    }
    return self.clients.openWindow(target);
  }));
});
