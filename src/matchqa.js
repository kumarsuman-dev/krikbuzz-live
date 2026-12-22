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
  apiKey = process.env.OPENAI_API_KEY ?? '',
  model = process.env.OPENAI_MODEL || 'gpt-4o-mini',
  fetcher = fetch,
  timeoutMs = 8000,
  logger = console
} = {}) {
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
        const response = await fetcher('https://api.openai.com/v1/chat/completions', {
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
        try { parsed = typeof content === 'string' ? JSON.parse(content) : null; }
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
