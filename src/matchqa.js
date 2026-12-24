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

const unavailableAnswer = () => ({ answer: 'The available match data cannot answer that question.' });
const validNumber = value => typeof value === 'number' && Number.isFinite(value);

function recordedInnings(match) {
  return (match.innings ?? []).map((row, index) => {
    const key = inningsKey(row?.number);
    const ordinal = /^\d+$/.test(String(key ?? '')) ? Number(key) : null;
    return { row, index, ordinal };
  }).filter(item => item.row?.number != null)
    .toSorted((a, b) => {
      if (a.ordinal != null && b.ordinal != null) return a.ordinal - b.ordinal || a.index - b.index;
      if (a.ordinal != null) return -1;
      if (b.ordinal != null) return 1;
      return a.index - b.index;
    }).map(item => item.row);
}

function latestInnings(match) {
  return recordedInnings(match).at(-1) ?? null;
}

function oversToLegalBalls(value) {
  const match = /^(\d+)(?:\.([0-5]))?$/.exec(String(value ?? ''));
  return match ? Number(match[1]) * 6 + Number(match[2] ?? 0) : null;
}

function displayNumber(value, digits = 2) {
  return Number(value.toFixed(digits)).toString();
}

function deliveryRuns(ball) {
  if (validNumber(ball?.totalRuns) && ball.totalRuns >= 0) return ball.totalRuns;
  if (validNumber(ball?.runs) && validNumber(ball?.extras) && ball.runs >= 0 && ball.extras >= 0)
    return ball.runs + ball.extras;
  return null;
}

function wicketValue(ball) {
  if (ball?.wicket === true || ball?.wicket === 1) return true;
  if (ball?.wicket === false || ball?.wicket === 0) return false;
  return null;
}

function latestInningsDeliveries(match) {
  const innings = latestInnings(match);
  if (!innings) return [];
  return (match.balls ?? []).filter(ball => inningsKey(ball?.innings) === inningsKey(innings.number));
}

function playerRows(match, kind, name, inningsNumber = null) {
  const key = name.toLocaleLowerCase();
  return (match[kind] ?? []).filter(row => row?.player?.toLocaleLowerCase() === key &&
    (inningsNumber == null || inningsKey(row.innings) === inningsKey(inningsNumber)));
}

function playerNameInQuestion(match, question) {
  const names = [...new Set([...(match.batting ?? []), ...(match.bowling ?? [])]
    .map(row => row?.player).filter(name => typeof name === 'string' && name.trim()))];
  const matches = names.filter(name => question.includes(name.toLocaleLowerCase()));
  if (!matches.length) return null;
  const longest = Math.max(...matches.map(name => name.length));
  const best = [...new Set(matches.filter(name => name.length === longest))];
  return best.length === 1 ? best[0] : null;
}

function sumPlayerStat(rows, key) {
  if (!rows.length || rows.some(row => !validNumber(row[key]) || row[key] < 0)) return null;
  return rows.reduce((sum, row) => sum + row[key], 0);
}

function hasUnsupportedPlayerScope(match, question, player) {
  let remaining = question.replace(player.toLocaleLowerCase(), ' player ');
  const supportedScopes = /\b(?:in|across)\s+(?:innings?\s+\d+|the\s+(?:current|latest)\s+innings|(?:the|this)\s+match|the\s+recorded\s+scorecard)\b/gi;
  remaining = remaining.replace(supportedScopes, ' ');
  if (/\b(?:against|versus|vs\.?|for|between|during|before|after|since|from|at|on|in|across|over|overs|powerplay|session|day)\b/.test(remaining)) return true;
  const teamNames = [...new Set([...(match.teams ?? []), ...(match.innings ?? [])]
    .map(item => typeof item === 'string' ? item : item?.name ?? item?.team)
    .filter(name => typeof name === 'string' && name.trim()))];
  return teamNames.some(name => name.toLocaleLowerCase() !== player.toLocaleLowerCase() &&
    remaining.includes(name.toLocaleLowerCase()));
}

function answerPlayerQuestion(match, question) {
  const player = playerNameInQuestion(match, question);
  if (!player) return null;
  if (hasUnsupportedPlayerScope(match, question, player)) return unavailableAnswer();
  const requestedStats = [
    /\b(run|runs|score|scored|concede|conceded)\b/.test(question),
    /\b(four|fours|boundary|boundaries)\b/.test(question),
    /\b(six|sixes)\b/.test(question),
    /\b(ball|balls|faced|face)\b/.test(question),
    /\bstrike rate\b/.test(question),
    /\b(wicket|wickets)\b/.test(question),
    /\beconomy\b/.test(question)
  ].filter(Boolean).length;
  if (requestedStats > 1) return unavailableAnswer();
  const selectedInnings = /\binnings?\s+(\d+)\b/.exec(question);
  const innings = selectedInnings ? Number(selectedInnings[1])
    : /\b(current|latest) innings\b/.test(question) ? latestInnings(match)?.number ?? null : null;
  const bat = playerRows(match, 'batting', player, innings);
  const bowl = playerRows(match, 'bowling', player, innings);
  const asksBowling = /\b(bowl|bowler|bowling|wicket|wickets|concede|conceded|economy)\b/.test(question);
  if (asksBowling && bowl.length) {
    if (/\b(wicket|wickets)\b/.test(question)) {
      const value = sumPlayerStat(bowl, 'wickets');
      return value == null ? unavailableAnswer() : { answer: player + ' took ' + value + (value === 1 ? ' wicket.' : ' wickets.') };
    }
    if (/\b(run|runs|concede|conceded)\b/.test(question)) {
      const value = sumPlayerStat(bowl, 'runs');
      return value == null ? unavailableAnswer() : { answer: player + ' conceded ' + value + ' runs.' };
    }
    if (/\beconomy\b/.test(question)) {
      const runs = sumPlayerStat(bowl, 'runs');
      const balls = bowl.map(row => oversToLegalBalls(row.overs));
      const totalBalls = balls.reduce((sum, value) => sum + (value ?? 0), 0);
      if (runs == null || balls.some(value => value == null) || totalBalls <= 0) return unavailableAnswer();
      return { answer: player + ' has a recorded bowling economy of ' + displayNumber(runs * 6 / totalBalls) + ' runs per over.' };
    }
    return null;
  }
  if (!bat.length) return null;
  if (/\b(four|fours|boundary|boundaries)\b/.test(question)) {
    const value = sumPlayerStat(bat, 'fours');
    return value == null ? unavailableAnswer() : { answer: player + ' hit ' + value + (value === 1 ? ' four.' : ' fours.') };
  }
  if (/\b(six|sixes)\b/.test(question)) {
    const value = sumPlayerStat(bat, 'sixes');
    return value == null ? unavailableAnswer() : { answer: player + ' hit ' + value + (value === 1 ? ' six.' : ' sixes.') };
  }
  if (/\bstrike rate\b/.test(question)) {
    const runs = sumPlayerStat(bat, 'runs');
    const balls = sumPlayerStat(bat, 'balls');
    if (runs == null || balls == null || balls <= 0) return unavailableAnswer();
    return { answer: player + ' has a recorded strike rate of ' + displayNumber(runs * 100 / balls) + '.' };
  }
  if (/\b(ball|balls|faced|face)\b/.test(question)) {
    const value = sumPlayerStat(bat, 'balls');
    return value == null ? unavailableAnswer() : { answer: player + ' faced ' + value + (value === 1 ? ' ball.' : ' balls.') };
  }
  if (/\b(run|runs|score|scored)\b/.test(question)) {
    const value = sumPlayerStat(bat, 'runs');
    const scope = innings == null ? ' across the recorded scorecard.' : ' in the recorded innings.';
    return value == null ? unavailableAnswer() : { answer: player + ' scored ' + value + ' runs' + scope };
  }
  return null;
}

function answerLastDelivery(match, question) {
  const ball = latestInningsDeliveries(match).at(-1);
  if (!ball) return unavailableAnswer();
  const over = ball.over == null ? '' : ' in over ' + ball.over;
  if (/\b(wicket|wickets|out)\b/.test(question) && /\b(last|previous|latest)\b/.test(question)) {
    const wicket = wicketValue(ball);
    return wicket == null ? unavailableAnswer() : { answer: wicket
      ? 'A wicket was recorded on the last available delivery' + over + '.'
      : 'No wicket was recorded on the last available delivery' + over + '.' };
  }
  if (/\b(who|which player)\b/.test(question) && /\b(bowled|bowler)\b/.test(question))
    return typeof ball.bowler === 'string' && ball.bowler ? { answer: ball.bowler + ' bowled the last available delivery' + over + '.' } : unavailableAnswer();
  if (/\b(who|which player)\b/.test(question) && /\b(batted|faced|batter|striker)\b/.test(question))
    return typeof ball.batter === 'string' && ball.batter ? { answer: ball.batter + ' faced the last available delivery' + over + '.' } : unavailableAnswer();
  if (/\b(run|runs|score|scored|happen|delivery|ball)\b/.test(question)) {
    const runs = deliveryRuns(ball);
    const wicket = wicketValue(ball);
    if (runs == null) return unavailableAnswer();
    const wicketText = wicket === true ? ' and a wicket was recorded' : '';
    return { answer: 'The last available delivery' + over + ' added ' + runs + (runs === 1 ? ' run' : ' runs') + wicketText + '.' };
  }
  return null;
}

function answerCurrentOver(match) {
  const deliveries = latestInningsDeliveries(match);
  const last = deliveries.at(-1);
  const overIndex = overNumber(last?.over);
  if (!last || overIndex == null) return unavailableAnswer();
  const over = deliveries.filter(ball => overNumber(ball.over) === overIndex);
  const runs = over.map(deliveryRuns);
  if (runs.some(value => value == null)) return unavailableAnswer();
  const total = runs.reduce((sum, value) => sum + value, 0);
  const wickets = over.map(wicketValue);
  const legalBalls = over.every(ball => typeof ball.legal === 'boolean') ? over.filter(ball => ball.legal).length : null;
  const prefix = 'The current recorded over has ' + total + (total === 1 ? ' run' : ' runs') + ' from ' + over.length +
    (over.length === 1 ? ' recorded delivery' : ' recorded deliveries');
  const wicketText = wickets.every(value => value != null) ? ', with ' + wickets.filter(Boolean).length + ' wickets recorded' : '';
  const ballText = legalBalls == null ? '' : ' and ' + legalBalls + ' legal balls';
  return { answer: prefix + ballText + wicketText + '.' };
}

export function answerMatchQuestion(match, question) {
  const q = String(question ?? '').trim().toLocaleLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ');
  const unavailable = unavailableAnswer();
  if (!q) return unavailable;
  const normalized = q.replace(/[?.!]+$/g, '').trim();
  if (/^(what happened in (the )?(previous|last|last completed) over|describe (the )?(previous|last) over)$/.test(normalized)) {
    const answer=previousOver(match);
    return answer ? {answer} : unavailable;
  }
  if (/^(how many overs (have been |are )?(completed|bowled)|how many overs|current overs)$/.test(normalized)) {
    const balls = oversToLegalBalls(latestInnings(match)?.overs);
    if (balls == null) return unavailable;
    return { answer: Math.floor(balls / 6) + ' complete overs' + (balls % 6 ? ' and ' + balls % 6 + ' legal balls' : '') + '.' };
  }
  if (/^(how many wickets( (have fallen|are down))?|wickets fallen|current wickets)$/.test(normalized)) {
    const innings = latestInnings(match);
    return validNumber(innings?.wickets) ? { answer: innings.wickets + ' wickets in the latest recorded innings.' } : unavailable;
  }
  // Only answer supported whole-question forms. A qualifier such as a team,
  // date or innings changes the question and must not be silently ignored.
  if (/^(who (is|was|are|were) (the )?(top|highest) scorer|who (has |have )?(scored|scored the) most runs|top scorer|highest scorer|most runs)$/.test(normalized)) {
    const rows = (match.batting ?? []).filter(b=>b.player && validNumber(b.runs));
    if (!rows.length) return unavailable;
    const top = Math.max(...rows.map(b=>b.runs));
    const names = [...new Set(rows.filter(b=>b.runs===top).map(b=>b.player))];
    return { answer: names.join(' and ') + ' scored ' + top + ' runs in the highest recorded innings.' };
  }
  if (/^(what is (the )?(current )?score( of (the )?match)?|what's (the )?(current )?score( of (the )?match)?|current score( of (the )?match)?|what is (the )?(full )?scorecard|scorecard)$/.test(normalized)) {
    const innings = recordedInnings(match).filter(i=>i.team && validNumber(i.runs) && validNumber(i.wickets));
    if (!innings.length) return unavailable;
    return {
      answer: innings.map(i =>
        i.team + ' ' + i.runs + '/' + i.wickets +
        (i.overs != null ? ' (' + i.overs + ' overs' + (Number.isFinite(i.runRate) ? ', RR ' + i.runRate : '') + ')' : '')
      ).join('; ') + '.'
    };
  }
  if (/^(who (is|was) (the )?(top bowler|leading wicket taker)|who (has |have )?(taken|took) (the )?most wickets|most wickets|top bowler)$/.test(normalized)) {
    const rows = (match.bowling ?? []).filter(b=>b.player && validNumber(b.wickets));
    if (!rows.length) return unavailable;
    const top = Math.max(...rows.map(b=>b.wickets));
    return { answer: [...new Set(rows.filter(b=>b.wickets===top).map(b=>b.player))].join(' and ') + ' recorded ' + top + ' wickets in the leading bowling innings.' };
  }
  if (/^(what is|what's|whats|tell me) (the )?(current )?(run rate|rr)$/.test(normalized) || /^(current )?(run rate|rr)$/.test(normalized)) {
    const innings = latestInnings(match);
    if (!innings) return unavailable;
    let rate = validNumber(innings.runRate) ? innings.runRate : null;
    if (rate == null && validNumber(innings.runs)) {
      const balls = oversToLegalBalls(innings.overs);
      if (balls != null && balls > 0) rate = innings.runs * 6 / balls;
    }
    return rate == null ? unavailable : { answer: 'The current recorded run rate is ' + displayNumber(rate) + ' runs per over.' };
  }
  if (/^(how many|what is|what's|tell me) (runs|run)( were| was)? (scored )?(in|during) (the )?(current|latest|this) over$/.test(normalized) ||
      /^(current|latest|this) over (runs|score)$/.test(normalized)) return answerCurrentOver(match);
  if (/^(what happened in|describe) (the )?(last|latest|previous) (ball|delivery)$/.test(normalized) ||
      /^(what was the (last|latest|previous) (ball|delivery)|how many runs (were|was) (scored|there) on the (last|latest|previous) (ball|delivery)|did a wicket fall on the (last|latest|previous) (ball|delivery)|was there a wicket on the (last|latest|previous) (ball|delivery)|who (bowled|faced) the (last|latest|previous) (ball|delivery))$/.test(normalized))
    return answerLastDelivery(match, normalized);
  const playerAnswer = answerPlayerQuestion(match, normalized);
  if (playerAnswer) return playerAnswer;
  return unavailable;
}

const SAFE_ANSWER_WORDS = new Set(`a an and are at for has in is of on score the to with who`.split(' '));
const WORD_RE = /[\p{L}\p{M}]+|\d+(?:\.\d+)?/gu;

function answerTokens(value) {
  return String(value ?? '').toLowerCase().match(WORD_RE) ?? [];
}

function emitAskLog(logger, level, event, details = {}) {
  try {
    logger?.[level]?.(JSON.stringify({ service: 'ask_match', event, ...details }));
  } catch {}
}

const SAFE_PROVIDER_ERROR_CATEGORIES = new Map([
  ['model_not_found', 'model_not_found'], ['invalid_model', 'model_not_found'],
  ['unsupported_parameter', 'request_configuration'], ['invalid_request_error', 'request_configuration'],
  ['authentication_error', 'authentication'], ['invalid_api_key', 'authentication'],
  ['permission_error', 'permission_denied'], ['rate_limit_error', 'rate_limited'],
  ['rate_limit_exceeded', 'rate_limited'], ['insufficient_quota', 'quota_exhausted'],
  ['server_error', 'provider_server_error']
]);

async function safeProviderHttpDiagnostic(response) {
  let payload;
  try { payload = await response.json?.(); } catch {}
  const codes = [payload?.error?.code, payload?.error?.type]
    .filter(value => typeof value === 'string')
    .map(value => value.toLowerCase());
  const explicit = codes.map(code => SAFE_PROVIDER_ERROR_CATEGORIES.get(code)).find(Boolean);
  const status = response.status;
  const byStatus = status === 400 ? 'request_configuration'
    : status === 401 ? 'authentication'
      : status === 403 ? 'permission_denied'
        : status === 404 ? 'model_or_endpoint_not_found'
          : status === 408 || status === 504 ? 'timeout'
            : status === 429 ? 'rate_limited'
              : status >= 500 ? 'provider_server_error' : 'http_error';
  return {
    ...(Number.isInteger(status) ? { providerStatus: status } : {}),
    errorCategory: explicit ?? byStatus
  };
}

// The deterministic answer is the authority for both supported intent and the
// exact values a generated answer may contain. Constrain the model to that
// answer's vocabulary plus neutral cricket grammar; reject every new number,
// name or event-bearing term.
export function validateGeneratedMatchAnswer(generated, groundedAnswer) {
  if (typeof generated !== 'string' || !groundedAnswer || generated.length > 400) return null;
  const answer = generated.trim();
  if (!answer || /[\r\n]/.test(answer) || answer.split(/[.!?]+/).filter(Boolean).length !== 1) return null;
  const sourceTokens = answerTokens(groundedAnswer);
  const outputTokens = answerTokens(answer);
  const allowed = new Set([...SAFE_ANSWER_WORDS, ...sourceTokens]);
  if (outputTokens.some(token => !allowed.has(token))) return null;
  let sourceIndex = 0;
  for (const token of outputTokens) {
    if (token === sourceTokens[sourceIndex]) sourceIndex++;
  }
  if (sourceIndex !== sourceTokens.length) return null;
  const sourceNumbers = sourceTokens.filter(token => /^\d/.test(token));
  const outputNumbers = outputTokens.filter(token => /^\d/.test(token));
  if (sourceNumbers.length !== outputNumbers.length || sourceNumbers.some((n, i) => n !== outputNumbers[i])) return null;
  return answer;
}

export function createMatchAnswerService({
  apiKey = process.env.GEMINI_API_KEY ?? '',
  model = process.env.GEMINI_MODEL || 'gemini-2.5-flash',
  fetcher = fetch,
  timeoutMs = 8000,
  logger = console
} = {}) {
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
  return {
    async answer(match, question) {
      const fallback = answerMatchQuestion(match, question);
      const useFallback = reason => {
        emitAskLog(logger, 'info', 'answer_source', { source: 'deterministic_fallback', reason });
        return fallback;
      };
      if (fallback.answer === 'The available match data cannot answer that question.') return useFallback('unsupported_question');
      if (!apiKey) return useFallback('provider_not_configured');
      const facts = {
        innings: (match.innings ?? []).slice(-4),
        batting: (match.batting ?? []).slice(-30),
        bowling: (match.bowling ?? []).slice(-30),
        recentDeliveries: (match.balls ?? []).slice(-60),
        supportedAnswer: fallback.answer
      };
      try {
        const response = await fetcher(endpoint, {
          method: 'POST',
          signal: AbortSignal.timeout(timeoutMs),
          headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
          body: JSON.stringify({
            model,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: 'Answer the question in one short sentence using only the supplied stored match facts. The supportedAnswer is the complete factual answer; preserve every number, name and claim exactly. You may only rephrase using neutral words already in the supportedAnswer or ordinary cricket grammar (the, is, with, at, and, in). Do not add events, predictions, causes, dates, statistics or players. Return JSON {"answer":"..."}.' },
              { role: 'user', content: JSON.stringify({ question, facts }) }
            ]
          })
        });
        if (!response.ok) {
          const diagnostic = await safeProviderHttpDiagnostic(response);
          emitAskLog(logger, 'warn', 'provider_failure', { provider: 'openai', reason: 'http_error', ...diagnostic });
          return useFallback('provider_error');
        }
        let payload;
        try { payload = await response.json(); }
        catch {
          emitAskLog(logger, 'warn', 'provider_failure', {
            provider: 'openai', reason: 'invalid_response', providerStatus: response.status,
            errorCategory: 'invalid_response_body'
          });
          return useFallback('invalid_response');
        }
        const content = payload?.choices?.[0]?.message?.content;
        let parsed;
        try {
          const cleaned = typeof content === 'string' ? content.replace(/^```(?:json)?\s*|\s*```$/g, '').trim() : '';
          parsed = cleaned ? JSON.parse(cleaned) : null;
        }
        catch { parsed = null; }
        const answer = validateGeneratedMatchAnswer(parsed?.answer, fallback.answer);
        if (!answer) {
          emitAskLog(logger, 'warn', 'provider_failure', {
            provider: 'openai', reason: 'invalid_or_ungrounded_response', providerStatus: response.status,
            errorCategory: 'invalid_or_ungrounded_response'
          });
          return useFallback('invalid_or_ungrounded_response');
        }
        emitAskLog(logger, 'info', 'answer_source', { source: 'openai' });
        return { answer, source: 'ai-generated' };
      } catch (error) {
        const reason = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'request_error';
        emitAskLog(logger, 'warn', 'provider_failure', {
          provider: 'openai', reason,
          errorCategory: reason === 'timeout' ? 'timeout' : 'transport_error'
        });
        return useFallback(reason);
      }
    }
  };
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
