import { inningsKey } from './innings.js';
// Provider delivery coverage can be partial. A difference is informational,
// and never changes the official scorecard.
export function reconcileDeliveries(match) {
  return (match.innings ?? []).map(innings => {
    const balls=(match.balls ?? []).filter(b=>b.innings != null &&
      inningsKey(b.innings)===inningsKey(innings.number));
    const known=balls.filter(b=>Number.isFinite(b.totalRuns));
    const observed=known.length && known.length===balls.length ? known.reduce((sum,b)=>sum+b.totalRuns,0) : null;
    const comparable=observed!=null && known.length===balls.length && Number.isFinite(innings.runs);
    const legalBalls=balls.length && balls.every(b=>typeof b.legal==='boolean')
      ? balls.filter(b=>b.legal).length : null;
    const wickets=balls.length && balls.every(b=>[true,false,0,1].includes(b.wicket))
      ? balls.filter(b=>b.wicket===true || b.wicket===1).length : null;
    const extras=balls.length && balls.every(b=>Number.isFinite(b.totalRuns) && Number.isFinite(b.batterRuns) &&
      b.totalRuns>=b.batterRuns) ? balls.reduce((sum,b)=>sum+b.totalRuns-b.batterRuns,0) : null;
    const overs=/^(\d+)(?:\.([0-5]))?$/.exec(String(innings.overs??''));
    const officialBalls=overs ? Number(overs[1])*6+Number(overs[2]??0) : null;
    const differences=[];
    if (comparable && observed!==innings.runs) differences.push('runs');
    if (wickets!=null && Number.isFinite(innings.wickets) && wickets!==innings.wickets) differences.push('wickets');
    if (legalBalls!=null && officialBalls!=null && legalBalls!==officialBalls) differences.push('legal balls');
    return { innings:innings.number, observedRuns:observed, deliveries:balls.length,
      legalBalls, wickets, extras, runRate:known.length===balls.length && observed!=null && legalBalls>0
        ? Number((observed*6/legalBalls).toFixed(2)) : null, differences,
      comparison:differences.length?'differs':!comparable?'unavailable':'matches' };
  });
}
