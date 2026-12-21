export function aggregateTournament(cards) {
  const runs = new Map(), wickets = new Map();
  for (const card of cards) {
    for (const row of card.batting) {
      if (row.playerId == null || !Number.isFinite(row.runs)) continue;
      const entry = runs.get(row.playerId) ?? { playerId:row.playerId, name:row.player, runs:0 };
      entry.runs += row.runs; runs.set(row.playerId, entry);
    }
    for (const row of card.bowling) {
      if (row.playerId == null || !Number.isFinite(row.wickets)) continue;
      const entry = wickets.get(row.playerId) ?? { playerId:row.playerId, name:row.player, wickets:0 };
      entry.wickets += row.wickets; wickets.set(row.playerId, entry);
    }
  }
  return {
    runScorers: [...runs.values()].sort((a,b)=>b.runs-a.runs).slice(0,20),
    wicketTakers: [...wickets.values()].sort((a,b)=>b.wickets-a.wickets).slice(0,20)
  };
}
