import { inningsKey } from './innings.js';

function overNumber(value) {
  const match=/^(\d+)(?:\.[0-9]+)?$/.exec(String(value ?? ''));
  return match ? Number(match[1]) : null;
}

function previousOver(match) {
  const innings=(match.innings ?? []).filter(i=>Number.isInteger(Number(i.number)) && i.number!=null)
    .sort((a,b)=>Number(b.number)-Number(a.number))[0];
  if (!innings) return null;
  const balls=(match.balls ?? []).filter(b=>inningsKey(b.innings)===inningsKey(innings.number) && overNumber(b.over)!=null);
  if (!balls.length) return null;
  const latest=Math.max(...balls.map(b=>overNumber(b.over)));
  for (const over of [latest,latest-1]) {
    if (over<0) continue;
    const deliveries=balls.filter(b=>overNumber(b.over)===over);
    if (!deliveries.every(b=>typeof b.legal==='boolean') || deliveries.filter(b=>b.legal).length!==6) continue;
    const totals=deliveries.map(b=>Number.isFinite(b.totalRuns)?b.totalRuns:
      Number.isFinite(b.runs) && Number.isFinite(b.extras)?b.runs+b.extras:null);
    if (totals.some(n=>n==null || n<0)) continue;
    const runs=totals.reduce((a,b)=>a+b,0);
    const wickets=deliveries.every(b=>[true,false,0,1].includes(b.wicket))
      ? deliveries.filter(b=>b.wicket===true || b.wicket===1).length : null;
    return 'Over '+(over+1)+' recorded '+runs+' runs'+(wickets!=null?' and '+wickets+' wickets':'')+'.';
  }
  return null;
}

export function answerMatchQuestion(match, question) {
  const q = String(question ?? '').trim().toLowerCase();
  const unavailable = { answer: 'The available match data cannot answer that question.' };
  if (!q) return unavailable;
  const normalized = q.replace(/[?.!]+$/g, '').trim();
  if (/^(what happened in (the )?(previous|last|last completed) over|describe (the )?(previous|last) over)$/.test(normalized)) {
    const answer=previousOver(match);
    return answer ? {answer} : unavailable;
  }
  if (/^(how many overs (have been |are )?(completed|bowled)|how many overs|current overs)$/.test(normalized)) {
    const innings=(match.innings ?? []).filter(i=>i.number!=null && Number.isInteger(Number(i.number)))
      .sort((a,b)=>Number(b.number)-Number(a.number))[0];
    const overs=/^(\d+)(?:\.([0-5]))?$/.exec(String(innings?.overs ?? ''));
    if (!overs) return unavailable;
    return {answer:overs[1]+' complete overs'+(overs[2]?' and '+overs[2]+' legal balls':'')+'.'};
  }
  if (/^(how many wickets (have fallen|are down)|wickets fallen|current wickets)$/.test(normalized)) {
    const innings=(match.innings ?? []).filter(i=>i.number!=null && Number.isInteger(Number(i.number)))
      .sort((a,b)=>Number(b.number)-Number(a.number))[0];
    return Number.isFinite(innings?.wickets) ? {answer:innings.wickets+' wickets in the latest recorded innings.'} : unavailable;
  }
  // Only answer supported whole-question forms. A qualifier such as a team,
  // date or innings changes the question and must not be silently ignored.
  if (/^(who (is|was|are|were) (the )?(top|highest) scorer|who (has |have )?(scored|scored the) most runs|top scorer|highest scorer|most runs)$/.test(normalized)) {
    const rows = (match.batting ?? []).filter(b=>b.player && Number.isFinite(b.runs));
    if (!rows.length) return unavailable;
    const top = Math.max(...rows.map(b=>b.runs));
    const names = [...new Set(rows.filter(b=>b.runs===top).map(b=>b.player))];
    return { answer: names.join(' and ') + ' scored ' + top + ' runs in the highest recorded innings.' };
  }
  if (/^(what is (the )?(current )?score( of (the )?match)?|what's (the )?(current )?score( of (the )?match)?|current score( of (the )?match)?|scorecard)$/.test(normalized)) {
    const innings = (match.innings ?? []).filter(i=>i.team && Number.isFinite(i.runs) && Number.isFinite(i.wickets));
    if (!innings.length) return unavailable;
    return {
      answer: innings.map(i =>
        i.team + ' ' + i.runs + '/' + i.wickets +
        (i.overs != null ? ' (' + i.overs + ' overs' + (Number.isFinite(i.runRate) ? ', RR ' + i.runRate : '') + ')' : '')
      ).join('; ') + '.'
    };
  }
  if (/^(who (is|was) (the )?(top bowler|leading wicket taker)|who (has |have )?(taken|took) (the )?most wickets|most wickets|top bowler)$/.test(normalized)) {
    const rows = (match.bowling ?? []).filter(b=>b.player && Number.isFinite(b.wickets));
    if (!rows.length) return unavailable;
    const top = Math.max(...rows.map(b=>b.wickets));
    return { answer: [...new Set(rows.filter(b=>b.wickets===top).map(b=>b.player))].join(' and ') + ' recorded ' + top + ' wickets in the leading bowling innings.' };
  }
  return unavailable;
}

export function inningsSummary(match, inningsNumber) {
  const innings = (match.innings ?? []).find(i=>String(i.number)===String(inningsNumber));
  if (!innings || !innings.team || !Number.isFinite(innings.runs)) return { summary:'', highlights: [] };
  const highlights = [innings.team + ' scored ' + innings.runs + (innings.wickets != null ? '/' + innings.wickets : '') + '.'];
  const batting = (match.batting ?? []).filter(b=>inningsKey(b.innings)===inningsKey(inningsNumber) && b.player && Number.isFinite(b.runs));
  if (batting.length) {
    const top = batting.reduce((a,b)=>a.runs>=b.runs?a:b);
    highlights.push(top.player + ' scored ' + top.runs + ' runs.');
  }
  const bowling = (match.bowling ?? []).filter(b=>inningsKey(b.innings)===inningsKey(inningsNumber) && b.player && Number.isFinite(b.wickets));
  if (bowling.length) {
    const top = bowling.reduce((a,b)=>a.wickets>=b.wickets?a:b);
    highlights.push(top.player + ' took ' + top.wickets + ' wickets.');
  }
  const event=(match.balls ?? []).find(b=>inningsKey(b.innings)===inningsKey(inningsNumber) &&
    (b.wicket===true || b.wicket===1) && overNumber(b.over)!=null);
  if (highlights.length<3 && event) highlights.push('A wicket was recorded in over '+(overNumber(event.over)+1)+'.');
  return { summary:highlights.slice(0,2).join(' '), highlights };
}

// A later recorded innings or a completed fixture confirms an innings has ended.
// A full quota alone is insufficient for formats with revised limits.
export function completedInningsSummaries(match) {
  const innings = (match.innings ?? []).filter(i => Number.isInteger(Number(i.number)) &&
    i.number != null && Number.isFinite(i.runs) && i.team);
  return innings.filter(i => match.status === 'completed' ||
    innings.some(next => Number(next.number) > Number(i.number)))
    .map(i => ({ innings: i.number, ...inningsSummary(match, i.number) }));
}
