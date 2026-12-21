// Derive partnerships only from deliveries with explicit batter identities.
export function partnershipHistory(balls, status) {
  const groups = [];
  let group = null;
  const ordered = [...balls].sort((a,b) => Number(a.id) - Number(b.id));
  for (const ball of ordered) {
    if (ball.innings == null || ball.batterId == null || ball.nonStrikerId == null ||
        ball.batterId === ball.nonStrikerId) {
      group = null;
      continue;
    }
    const ids = [String(ball.batterId), String(ball.nonStrikerId)].sort();
    const key = String(ball.innings) + '/' + ids.join('/');
    if (!group || group.key !== key || group.ended) {
      group = { key, innings: ball.innings, batters: [
        { id: ball.batterId, name: ball.batter, runs: 0 },
        { id: ball.nonStrikerId, name: ball.nonStriker, runs: 0 }
      ], runs: 0, balls: 0, firstBall: ball.over, lastBall: ball.over, ended: false };
      groups.push(group);
    }
    if (group.runs != null) group.runs = Number.isFinite(ball.totalRuns) ? group.runs + ball.totalRuns : null;
    if (group.balls != null) group.balls = typeof ball.legal === 'boolean' ? group.balls + Number(ball.legal) : null;
    const striker = group.batters.find(p=>String(p.id)===String(ball.batterId));
    if (striker.runs != null) striker.runs = Number.isFinite(ball.batterRuns) ? striker.runs + ball.batterRuns : null;
    group.lastBall = ball.over;
    group.ended = ball.wicket === true || ball.wicket === 1;
  }
  return groups.map((g,i)=>({ ...g, current: status==='live' && i===groups.length-1 && !g.ended &&
    ordered.at(-1)?.id === ordered.findLast(b=>b.innings!=null && b.batterId!=null && b.nonStrikerId!=null)?.id }));
}
