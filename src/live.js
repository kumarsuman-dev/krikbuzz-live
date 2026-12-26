import { createProvider } from './provider.js';

export function createLiveService(provider = createProvider(process.env.CRICKET_API_TOKEN), onSnapshot = () => {}, options = {}) {
  let list = [], updatedAt = null, failure = null, nextAttempt = 0, providerCooldown = 0, busy = false, stopping = false;
  const details = new Map(), health = new Map(), inflight = new Map(), watches = new Map(), fingerprints = new Map();
  const subscribers = new Map(), revisions = new Map(), retryAt = new Map();
  for (const match of options.snapshots?.() ?? []) {
    details.set(match.id, match);
    health.set(match.id, { updatedAt:options.snapshotTime?.(match.id) ?? null, stale:true });
    list.push(match);
  }
  if (list.length) failure = 'Awaiting provider refresh';

  function publish(id, match, state) {
    const data = { match, ...state };
    const previous = revisions.get(id);
    if (previous && JSON.stringify(previous.data.match) === JSON.stringify(match) &&
        previous.data.stale === state.stale) return;
    const revision = (previous?.revision ?? 0) + 1;
    const json = JSON.stringify(data);
    revisions.set(id, { revision, data, json });
    for (const res of subscribers.get(id) ?? [])
      res.write('id: ' + revision + '\nevent: snapshot\ndata: ' + json + '\n\n');
  }
  function markStale(id, message) {
    const match = details.get(id);
    const state = { updatedAt:health.get(id)?.updatedAt ?? null, stale:true, error:message };
    health.set(id, state);
    if (match) publish(id, match, state);
    options.onHealth?.(id, match ?? null, state);
  }
  function report(error, context) {
    const reason = error.status ? 'HTTP ' + error.status :
      error.name === 'TimeoutError' || error.name === 'AbortError' ? 'request timed out' : 'request failed';
    options.log?.('Cricket provider ' + context + ': ' + reason);
    return error.status === 429 ? 'Provider rate limit reached' : 'Provider unavailable';
  }
  function refreshDetail(id) {
    if (inflight.has(id)) return inflight.get(id);
    if (stopping || !provider.configured || Date.now() < providerCooldown || Date.now() < (retryAt.get(id) ?? 0))
      return Promise.resolve(details.get(id) ?? null);
    const task = (async () => {
      try {
        const detail = await provider.detail(id);
        if (stopping) return null;
        const item = list.find(f => f.id === id);
        if (item) detail.status = item.status;
        const state = { updatedAt:new Date().toISOString(), stale:false };
        const fingerprint=JSON.stringify(detail);
        if (fingerprints.get(id)===fingerprint) {
          const cached=details.get(id), wasStale=health.get(id)?.stale;
          await options.onUnchanged?.(id, state);
          health.set(id,state);
          retryAt.delete(id);
          publish(id,cached,state);
          if (wasStale) options.onHealth?.(id,cached,state);
          return cached;
        }
        // Persistence must succeed before any delivery or snapshot is published.
        await onSnapshot(detail, state);
        fingerprints.set(id,fingerprint);
        details.set(id, detail);
        health.set(id, state);
        retryAt.delete(id);
        publish(id, detail, state);
        return detail;
      } catch (error) {
        if (stopping) return null;
        const listMatch = list.find(m => String(m.id) === String(id));
        if (error.status === 400 && listMatch) {
          const state = { updatedAt: new Date().toISOString(), stale: false, error: null };
          const fingerprint = JSON.stringify(listMatch);
          if (fingerprints.get(id) !== fingerprint) {
            await onSnapshot(listMatch, state);
            fingerprints.set(id, fingerprint);
          } else {
            await options.onUnchanged?.(id, state);
          }
          details.set(id, listMatch);
          health.set(id, state);
          retryAt.set(id, Date.now() + 15000);
          publish(id, listMatch, state);
          return listMatch;
        }
        const message = report(error, 'fixture ' + id);
        if (error.status === 429) {
          failure = message;
          providerCooldown = Date.now() + Math.max(60, error.retryAfter ?? 60) * 1000;
          for (const cachedId of details.keys()) markStale(cachedId, message);
        }
        retryAt.set(id, Date.now() + (error.status === 429
          ? Math.max(60, error.retryAfter ?? 60) * 1000 : 30000));
        markStale(id, message);
        return details.get(id) ?? null;
      }
    })();
    inflight.set(id, task);
    task.finally(() => inflight.delete(id));
    return task;
  }
  function ensureFresh(id) {
    const state=health.get(id);
    if (!state || state.stale || Date.now() - Date.parse(state.updatedAt) >= 15000)
      void refreshDetail(id);
  }
  async function tick() {
    if (stopping || !provider.configured || busy || Date.now() < nextAttempt || Date.now() < providerCooldown) return;
    busy = true;
    const startedAt=Date.now();
    try {
      const nextList = await provider.list();
      if (stopping) return;
      list = nextList;
      updatedAt = new Date().toISOString();
      failure = null;
      const ids = new Set([...subscribers.keys(), ...watches.keys()]);
      if (typeof provider.detail === 'function')
        for (const item of list) if (item.status === 'live') ids.add(item.id);
      const pending=[...ids];
      await Promise.all(Array.from({length:Math.min(4,pending.length)},async()=>{
        while (pending.length && !stopping && Date.now() >= providerCooldown)
          await refreshDetail(pending.shift());
      }));
      nextAttempt = Math.max(startedAt + 15000, providerCooldown);
    } catch (error) {
      failure = report(error, 'fixture list');
      nextAttempt = Date.now() + (error.status === 429
        ? Math.max(60, error.retryAfter ?? 60) * 1000 : 30000);
      if (error.status === 429) providerCooldown = nextAttempt;
      for (const id of new Set([...details.keys(), ...watches.keys(), ...subscribers.keys()]))
        markStale(id, failure);
    } finally { busy = false; }
  }
  return {
    configured: provider.configured,
    start() { tick(); return setInterval(tick, 15000); },
    tick,
    close() {
      stopping = true;
      for (const clients of subscribers.values()) for (const res of clients) res.end();
      subscribers.clear(); watches.clear();
    },
    list() {
      return { matches:list, updatedAt, stale:Boolean(failure),
        error:provider.configured ? failure : 'CRICKET_API_TOKEN is not configured' };
    },
    hasMatch(id) { return details.has(id) || list.some(m => m.id === id); },
    info(id) { return health.get(id) ?? { updatedAt:null, stale:true, error:'Provider data unavailable' }; },
    async detail(id) {
      const cached = details.get(id), state = health.get(id);
      if (cached && state && !state.stale && Date.now() - Date.parse(state.updatedAt) < 15000) return cached;
      return refreshDetail(id);
    },
    watch(id) {
      watches.set(id, (watches.get(id) ?? 0) + 1);
      if (provider.configured) ensureFresh(id);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const count = (watches.get(id) ?? 1) - 1;
        if (count > 0) watches.set(id, count); else watches.delete(id);
      };
    },
    subscribe(id, res) {
      const clients = subscribers.get(id) ?? new Set();
      subscribers.set(id, clients); clients.add(res);
      const current = revisions.get(id);
      if (current) res.write('id: ' + current.revision + '\nevent: snapshot\ndata: ' + current.json + '\n\n');
      else if (details.has(id))
        res.write('event: snapshot\ndata: ' + JSON.stringify({ match:details.get(id), ...health.get(id) }) + '\n\n');
      if (provider.configured) ensureFresh(id);
      res.on('close', () => { clients.delete(res); if (!clients.size) subscribers.delete(id); });
    }
  };
}
