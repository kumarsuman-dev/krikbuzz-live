import { createProvider } from './provider.js';
import { aggregateTournament } from './tournament.js';

export function createCatalog(provider = createProvider(process.env.CRICKET_API_TOKEN)) {
  const cache = new Map();
  const inflight = new Map();
  return {
    configured: provider.configured,
    async season(id, stats = false) {
      const key = 'season/' + id + '/' + stats;
      const cached = cache.get(key);
      if (cached && Date.now() - cached.at < 3600000) return cached.data;
      if (inflight.has(key)) return inflight.get(key);
      const promise = (async () => {
        const result = await provider.seasonFixtures(id);
        if (!stats) return result;
        const completed = result.fixtures.filter(f=>f.status==='completed');
        const cards = [];
        // Bound upstream usage; report coverage instead of inventing totals.
        for (const fixture of completed.slice(0,100)) {
          try { cards.push(await provider.scorecard(fixture.id)); }
          catch { break; }
        }
        return { ...aggregateTournament(cards), covered:cards.length, completed:completed.length,
          complete:result.complete && cards.length===completed.length };
      })().then(data=>{ cache.set(key,{data,at:Date.now()}); return data; })
        .finally(()=>inflight.delete(key));
      inflight.set(key,promise); return promise;
    },
    searchPlayers(name) { return provider.searchPlayers(name); },
    async get(kind, id) {
      const key = kind + '/' + (id ?? '');
      const cached = cache.get(key);
      if (cached && Date.now() - cached.at < 300000) return cached.data;
      if (inflight.has(key)) return inflight.get(key);
      const promise = provider.catalog(kind, id).then(data => {
        cache.set(key, { data, at: Date.now() });
        return data;
      }).finally(() => inflight.delete(key));
      inflight.set(key, promise);
      return promise;
    }
  };
}
