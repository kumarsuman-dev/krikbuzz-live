import { readFile } from 'node:fs/promises';

// Rankings are supplied by a licensed source. No synthetic rankings are generated.
export function createRankings(file = process.env.RANKINGS_JSON_PATH) {
  return {
    async get() {
      if (!file) return { rankings: [], error: 'Licensed rankings source is not configured' };
      try {
        const data = JSON.parse(await readFile(file, 'utf8'));
        if (!data.source || !data.asOf || !Array.isArray(data.rankings)) throw new Error();
        const rankings = data.rankings.filter(r =>
          ['team','batting','bowling'].includes(r.kind) &&
          ['Test','ODI','T20I'].includes(r.format) &&
          typeof r.name === 'string' && Number.isInteger(r.rank) && r.rank > 0);
        return { source: data.source, asOf: data.asOf, rankings };
      } catch { return { rankings: [], error: 'Rankings source unavailable or invalid' }; }
    }
  };
}
