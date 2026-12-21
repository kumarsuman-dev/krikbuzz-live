import { partnershipHistory } from './partnerships.js';
const BASE = 'https://cricket.sportmonks.com/api/v2.0/';
const flag = value => value === true || value === 1 ? true :
  value === false || value === 0 ? false : null;

export function normalizeFixture(raw, liveIds = new Set()) {
  const home = raw.localteam ?? {};
  const away = raw.visitorteam ?? {};
  const team = id => String(id) === String(home.id) ? home.name : String(id) === String(away.id) ? away.name : null;
  const innings = (raw.runs ?? []).map(r => ({
    number: r.inning ?? null, team: r.team?.name ?? team(r.team_id),
    runs: r.score ?? null, wickets: r.wickets ?? null, overs: r.overs ?? null
  }));
  const batting = (raw.batting ?? []).map(b => ({
    playerId: b.batsman_id ?? b.player_id ?? null, player: b.batsman?.fullname ?? b.batsman?.name ?? null,
    team: team(b.team_id), innings: b.scoreboard ?? null, runs: b.score ?? null,
    balls: b.ball ?? null, fours: b.four_x ?? b.fout_x ?? null, sixes: b.six_x ?? null
  }));
  const bowling = (raw.bowling ?? []).map(b => ({
    playerId: b.bowler_id ?? b.player_id ?? null, player: b.bowler?.fullname ?? b.bowler?.name ?? null,
    team: team(b.team_id), innings: b.scoreboard ?? null, overs: b.overs ?? null,
    runs: b.runs ?? null, wickets: b.wickets ?? null
  }));
  const balls = (raw.balls ?? []).map(b => ({
      id: String(b.id), over: b.ball ?? null, innings: b.scoreboard ?? null,
      batterId: b.batsman_id ?? b.player_id ?? null, nonStrikerId: b.non_striker_id ?? b.nonstriker_id ?? null,
      nonStriker: b.nonStriker?.fullname ?? b.nonstriker?.fullname ?? null,
      batter: b.batsman?.fullname ?? b.batsman?.name ?? null,
      bowler: b.bowler?.fullname ?? b.bowler?.name ?? null,
      runs: b.score?.runs ?? b.runs ?? null, wicket: b.score?.is_wicket ?? null,
      totalRuns: b.score?.total_runs ?? null, batterRuns: b.score?.batsman_runs ?? null,
      legal: flag(b.score?.is_legal)
    }));
  const status = liveIds.has(String(raw.id)) || raw.live === true ? "live"
      : /finished|result|won|draw|abandon|cancel|no result/i.test(raw.status ?? "") ? "completed" : "upcoming";
  return {
    id: String(raw.id), source: 'sportmonks', winnerId: raw.winner_team_id ?? null,
    status: liveIds.has(String(raw.id)) || raw.live === true ? 'live'
      : /finished|result|won|draw|abandon|cancel|no result/i.test(raw.status ?? '') ? 'completed' : 'upcoming',
    statusText: raw.note || raw.status || 'Status unavailable',
    startsAt: raw.starting_at ? (/Z$|[+-]\d\d:\d\d$/.test(raw.starting_at) ? raw.starting_at : raw.starting_at.replace(' ', 'T') + 'Z') : null, format: raw.type ?? null,
    league: raw.league?.name ?? null, venue: raw.venue?.name ?? null,
    teams: [{ id: home.id ?? null, name: home.name ?? null }, { id: away.id ?? null, name: away.name ?? null }],
    innings, batting, bowling,
    lineup: (raw.lineup ?? []).map(p => ({
      playerId: p.player_id ?? null, name: p.player?.fullname ?? p.player?.name ?? null, team: team(p.team_id),
      captain: Boolean(p.captain), wicketkeeper: Boolean(p.wicketkeeper)
    })),
    balls, partnerships: partnershipHistory(balls, status)
  };
}

export function createProvider(token, fetcher = fetch) {
  async function request(path, params = {}) {
    if (!token) throw new Error('CRICKET_API_TOKEN is not configured');
    const url = new URL(path, BASE);
    url.searchParams.set('api_token', token);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const response = await fetcher(url, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) {
      const error = new Error('Cricket provider request failed');
      error.status = response.status;
      error.retryAfter = Number(response.headers.get('retry-after')) || 60;
      throw error;
    }
    const body = await response.json();
    if (!body || body.data == null) throw new Error('Invalid provider response');
    return body;
  }
  const baseIncludes = 'localteam,visitorteam,league,runs';
  return {
    configured: Boolean(token),
    async scorecard(id) {
      if (!/^\d+$/.test(id)) throw new Error('Invalid fixture');
      const { data } = await request('fixtures/' + id, { include: baseIncludes + ',batting.batsman,bowling.bowler' });
      return normalizeFixture(data);
    },
    async seasonFixtures(id) {
      if (!/^\d+$/.test(id)) throw new Error('Invalid season');
      const fixtures = [];
      for (let page=1; page<=50; page++) {
        const result = await request('fixtures', { 'filter[season_id]':id, include:baseIncludes, page:String(page) });
        fixtures.push(...(result.data ?? []).map(f=>normalizeFixture(f)));
        if (!result.pagination?.has_more) return { fixtures, complete:true };
      }
      return { fixtures, complete:false };
    },
    async searchPlayers(name) {
      const { data } = await request('players', { 'filter[name]': name });
      return (data ?? []).slice(0, 50).map(p => ({ id:p.id, name:p.fullname ?? [p.firstname,p.lastname].join(' ') }));
    },
    async catalog(kind, id) {
      if (!['leagues', 'players', 'standings'].includes(kind)) throw new Error('Unknown catalog');
      if (id != null && !/^\d+$/.test(id)) throw new Error('Invalid catalog id');
      if (kind === 'leagues') {
        const result = await request(id ? 'leagues/' + id : 'leagues', { include: id ? 'seasons' : 'season,country' });
        const map = l => ({ id: l.id, name: l.name, country: l.country?.name ?? null,
          seasons: (l.seasons ?? (l.season ? [l.season] : [])).map(s => ({id:s.id, name:s.name, active:s.current ?? s.active ?? null})) });
        return Array.isArray(result.data) ? result.data.map(map) : map(result.data);
      }
      if (!id) throw new Error('Catalog id required');
      if (kind === 'players') {
        const { data: p } = await request('players/' + id, { include: 'career' });
        return { id:p.id, name:p.fullname ?? [p.firstname,p.lastname].filter(Boolean).join(' '),
          position:p.position?.name ?? null, battingStyle:p.battingstyle ?? null,
          bowlingStyle:p.bowlingstyle ?? null, birthDate:p.dateofbirth ?? null,
          career:p.career ?? [] };
      }
      const { data } = await request('standings/season/' + id);
      return (data ?? []).map(r => ({teamId:r.team_id, position:r.position, played:r.played,
        won:r.won, lost:r.lost, points:r.points, netRunRate:r.netto_run_rate}));
    },
    async list() {
      const date = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
      const live = await request('livescores', { include: baseIncludes });
      if (!Array.isArray(live.data)) throw new Error('Invalid live fixture list');
      const ids = new Set((live.data ?? []).map(f => String(f.id)));
      const all = new Map((live.data ?? []).map(f => [String(f.id), f]));
      for (let page = 1; page <= 5; page++) {
        const result = await request('fixtures', {
          include: baseIncludes, 'filter[starts_between]': date(-7) + ',' + date(7), page: String(page)
        });
        if (!Array.isArray(result.data)) throw new Error('Invalid fixture list');
        for (const f of result.data ?? []) all.set(String(f.id), f);
        if (!result.pagination?.has_more) break;
      }
      return [...all.values()].map(f => normalizeFixture(f, ids));
    },
    async detail(id) {
      if (!/^\d+$/.test(id)) throw new Error('Invalid fixture id');
      const result = await request('fixtures/' + id, {
        include: baseIncludes + ',venue,batting.batsman,bowling.bowler,lineup.player,balls.batsman,balls.bowler,balls.score'
      });
      if (String(result.data.id) !== String(id)) throw new Error('Unexpected fixture response');
      return normalizeFixture(result.data);
    }
  };
}
