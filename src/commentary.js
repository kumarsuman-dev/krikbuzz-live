import { callGeminiWithFailover, parseGeminiJson, resolveGeminiKeys, resolveGeminiModels } from './gemini.js';

// Commentary is produced after delivery persistence and never awaited by the score path.
export function factualLine(ball) {
  if (ball.wicket === true || ball.wicket === 1) return 'Wicket on the delivery.';
  if (ball.legal === false && Number.isFinite(ball.extras) && ball.extras > 0)
    return 'The delivery added ' + ball.extras + ' extras.';
  const batterRuns = Number.isFinite(ball.batterRuns) ? ball.batterRuns :
    (Number.isFinite(ball.extras) ? ball.runs : null);
  if (Number.isFinite(batterRuns) && ball.batter)
    return ball.batter + ' recorded ' + batterRuns + ' runs on the delivery.';
  if (Number.isFinite(ball.totalRuns)) return 'The delivery added ' + ball.totalRuns + ' runs.';
  if (Number.isFinite(ball.runs)) return 'The delivery recorded ' + ball.runs + ' runs.';
  return 'Delivery recorded; outcome unavailable.';
}

export function commentaryOptions(ball) {
  const line = factualLine(ball);
  const options = [line];
  if (ball.wicket === true || ball.wicket === 1) {
    if (ball.batter) options.push('A wicket fell on the delivery to ' + ball.batter + '.');
  } else if (ball.bowler) {
    options.push(ball.bowler + ' bowled the delivery. ' + line);
  }
  return options;
}

// Only recorded values enter the prompt. Keep names within ordinary name
// characters so provider text cannot introduce another sentence.
export function deliveryFacts(ball) {
  const name = value => typeof value === 'string' &&
    /^[\p{L}\p{M}][\p{L}\p{M} .'-]{0,79}$/u.test(value) ? value.trim() : null;
  const count = value => Number.isInteger(value) && value >= 0 && value <= 36 ? value : null;
  const wicket = [true, 1].includes(ball.wicket) ? true : [false, 0].includes(ball.wicket) ? false : null;
  return {
    batter:name(ball.batter), bowler:name(ball.bowler),
    batterRuns:count(ball.batterRuns ?? (Number.isFinite(ball.extras) ? ball.runs : null)),
    totalRuns:count(ball.totalRuns ?? (Number.isFinite(ball.runs) && Number.isFinite(ball.extras)
      ? ball.runs + ball.extras : null)),
    extras:count(ball.extras), wicket,
    legal:typeof ball.legal === 'boolean' ? ball.legal : null
  };
}

// Exact full-sentence matching makes unsupported claims impossible to accept.
// In particular, a wicket does not establish which batter was dismissed.
export function groundedSentences(facts) {
  const lines = [];
  if (facts.wicket === true) {
    lines.push('A wicket fell on the delivery.', 'Wicket on the delivery.');
  } else if (facts.legal === false && facts.extras != null && facts.extras > 0) {
    lines.push('The delivery added ' + facts.extras + ' extras.');
  } else if (facts.batter && facts.batterRuns != null) {
    const runs = facts.batterRuns;
    lines.push(facts.batter + ' scored ' + runs + (runs === 1 ? ' run.' : ' runs.'));
    if (facts.bowler) lines.push(facts.bowler + ' bowled to ' + facts.batter +
      ', who scored ' + runs + (runs === 1 ? ' run.' : ' runs.'));
  } else if (facts.totalRuns != null) {
    lines.push('The delivery added ' + facts.totalRuns + (facts.totalRuns === 1 ? ' run.' : ' runs.'));
  }
  return lines;
}

export function validateCommentary(text, facts) {
  if (typeof text !== 'string' || text.length > 180) return null;
  const sentence = text.trim();
  return groundedSentences(facts).includes(sentence) ? sentence : null;
}

export function createCommentaryWorker(archive, key = process.env.GEMINI_API_KEY, fetcher = fetch, options = {}) {
  const keys = resolveGeminiKeys(key);
  const models = resolveGeminiModels(options.model ?? process.env.GEMINI_MODEL);
  const queue = [];
  const durable = typeof archive.nextCommentaryJob === 'function';
  let running = false, stopping = false, finish, retry, cooldown=0;
  const maxAttempts=options.maxAttempts ?? 3;
  const retryDelay=options.retryDelay ?? 5000;
  function schedule(time) {
    if (stopping || !Number.isFinite(time)) return;
    clearTimeout(retry);
    retry=setTimeout(wake, Math.max(1, time-Date.now()));
    retry.unref();
  }
  function wake() { if (!stopping) setImmediate(drain); }
  async function drain() {
    if (running || stopping) return;
    if (durable) cooldown=Math.max(cooldown, Number(await archive.commentaryCooldown()) || 0);
    if (Date.now()<cooldown) { schedule(cooldown); return; }
    running = true;
    try {
      let processed = 0;
      while (!stopping) {
        const ballJob = durable ? await archive.nextCommentaryJob() : queue.shift();
        const summaryJob = !ballJob && durable ? await archive.nextSummaryJob() : null;
        const job = ballJob ?? summaryJob;
        if (!job) break;
        const {id, seq, ball} = job;
        const candidates = summaryJob ? job.data.highlights : commentaryOptions(ball);
        const facts = summaryJob ? null : deliveryFacts(ball);
        const allowed = facts ? groundedSentences(facts) : [];
        const line = candidates[0] ?? '';
        let text = line, source = 'factual';
        let summaryResult=summaryJob ? {...job.data, source:'factual'} : null;
        if (keys.length && (summaryJob || allowed.length)) {
          let transient=false, delay=retryDelay * 2 ** (job.attempts ?? 0);
          try {
            const { response } = await callGeminiWithFailover({
              keys,
              models,
              fetcher,
              timeoutMs: options.timeoutMs ?? 15000,
              messages: [
                {role:'system',content:summaryJob
                  ? 'Order the supplied factual innings highlights by importance, keeping index 0 first. Return JSON with an order array containing every index once.'
                  : 'Write one short cricket sentence using the recorded facts. Use one of these forms with the supplied values: "A wicket fell on the delivery.", "Wicket on the delivery.", "The delivery added N extras.", "BATTER scored N runs.", "BOWLER bowled to BATTER, who scored N runs.", or "The delivery added N runs." Use singular run for 1. Return JSON with a commentary string.'},
                {role:'user',content:JSON.stringify(summaryJob ? candidates : facts)}
              ]
            });
            if (response.status===429 || response.status>=500) {
              transient=true;
              if (response.status===429) {
                const seconds=Number(response.headers?.get?.('retry-after'));
                if (Number.isFinite(seconds) && seconds>0) delay=Math.max(delay, Math.min(seconds*1000,300000));
                cooldown=Date.now()+delay;
                if (durable) await archive.setCommentaryCooldown(cooldown);
              }
            } else if (response.ok) {
              const result = await response.json();
              const selection = parseGeminiJson(result?.choices?.[0]?.message?.content);
              if (!selection) { transient = true; }
              else if (summaryJob) {
                const order=selection.order;
                if (Array.isArray(order) && order.length===candidates.length && order[0]===0 &&
                    new Set(order).size===order.length && order.every(i=>Number.isInteger(i) && i>=0 && i<candidates.length)) {
                  const highlights=order.map(i=>candidates[i]);
                  summaryResult={summary:highlights.slice(0,2).join(' '), highlights, source:'ai-selected'};
                }
              } else {
                const generated = validateCommentary(selection.commentary, facts);
                if (generated) { text = generated; source = 'ai-generated'; }
              }
            }
          } catch { transient=true; }
          if (transient && durable && (job.attempts ?? 0)+1<maxAttempts) {
            if (summaryJob) await archive.deferSummaryJob(job, Date.now()+delay);
            else await archive.deferCommentaryJob(job, line, Date.now()+delay);
            if (Date.now()<cooldown) break;
            continue;
          }
        }
        if (summaryJob) await archive.completeSummaryJob(job, summaryResult);
        else if (durable) await archive.completeCommentaryJob(job, text, source);
        else archive.saveCommentary(id, seq, text, source);
        if (Date.now()<cooldown) break;
        // Yield during a historical backfill even when no model call is needed.
        if (++processed % 25 === 0) await new Promise(resolve => setImmediate(resolve));
      }
    } catch {
      console.error('Commentary persistence failed');
      if (!stopping && durable) {
        cooldown=Date.now()+5000;
        clearTimeout(retry);
        retry = setTimeout(wake, 5000);
        retry.unref();
      }
    } finally {
      running = false;
      if (durable && !stopping) {
        const next=await archive.nextCommentaryTime();
        if (next!=null) schedule(Math.max(next,cooldown));
      }
      finish?.();
    }
  }
  return {
    wake,
    async enqueue(id, seq, ball) {
      if (stopping) return;
      if (durable) await archive.queueCommentary(id, seq, ball);
      else queue.push({id,seq,ball});
      wake();
    },
    close() {
      stopping = true;
      clearTimeout(retry);
      const discarded = queue.length;
      queue.length = 0;
      if (discarded) console.warn('Unprocessed commentary jobs discarded on shutdown:', discarded);
      return running ? new Promise(resolve => { finish = resolve; }) : Promise.resolve();
    }
  };
}
