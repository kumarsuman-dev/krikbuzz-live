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

export function createCommentaryWorker(archive, key = process.env.OPENAI_API_KEY, fetcher = fetch, options = {}) {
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
    if (durable) cooldown=Math.max(cooldown,archive.commentaryCooldown());
    if (Date.now()<cooldown) { schedule(cooldown); return; }
    running = true;
    try {
      let processed = 0;
      while (!stopping) {
        const ballJob = durable ? archive.nextCommentaryJob() : queue.shift();
        const summaryJob = !ballJob && durable ? archive.nextSummaryJob() : null;
        const job = ballJob ?? summaryJob;
        if (!job) break;
        const {id, seq, ball} = job;
        const candidates = summaryJob ? job.data.highlights : commentaryOptions(ball);
        const line = candidates[0] ?? '';
        let text = line, source = 'factual';
        let summaryResult=summaryJob ? {...job.data, source:'factual'} : null;
        if (key) {
          let transient=false, delay=retryDelay * 2 ** (job.attempts ?? 0);
          try {
            const response = await fetcher('https://api.openai.com/v1/chat/completions', {
              method:'POST', signal:AbortSignal.timeout(options.timeoutMs ?? 15000),
              headers:{authorization:'Bearer ' + key, 'content-type':'application/json'},
              body:JSON.stringify({ model:process.env.OPENAI_MODEL || 'gpt-4o-mini',
                response_format:{type:'json_object'}, messages:[
                  {role:'system',content:summaryJob
                    ? 'Order the supplied factual innings highlights by importance, keeping index 0 first. Return JSON with an order array containing every index once.'
                    : 'Choose the clearer supplied factual cricket commentary line. Return JSON with its zero-based index.'},
                  {role:'user',content:JSON.stringify(candidates)}
                ] })
            });
            if (response.status===429 || response.status>=500) {
              transient=true;
              if (response.status===429) {
                const seconds=Number(response.headers?.get?.('retry-after'));
                if (Number.isFinite(seconds) && seconds>0) delay=Math.max(delay, Math.min(seconds*1000,300000));
                cooldown=Date.now()+delay;
                if (durable) archive.setCommentaryCooldown(cooldown);
              }
            } else if (response.ok) {
              const result = await response.json();
              const selection = JSON.parse(result.choices[0].message.content);
              if (summaryJob) {
                const order=selection.order;
                if (Array.isArray(order) && order.length===candidates.length && order[0]===0 &&
                    new Set(order).size===order.length && order.every(i=>Number.isInteger(i) && i>=0 && i<candidates.length)) {
                  const highlights=order.map(i=>candidates[i]);
                  summaryResult={summary:highlights.slice(0,2).join(' '), highlights, source:'ai-selected'};
                }
              } else if (Number.isInteger(selection.index) && candidates[selection.index] != null) {
                text = candidates[selection.index]; source = 'ai-selected';
              }
            }
          } catch { transient=true; }
          if (transient && durable && (job.attempts ?? 0)+1<maxAttempts) {
            if (summaryJob) archive.deferSummaryJob(job, Date.now()+delay);
            else archive.deferCommentaryJob(job, line, Date.now()+delay);
            if (Date.now()<cooldown) break;
            continue;
          }
        }
        if (summaryJob) archive.completeSummaryJob(job, summaryResult);
        else if (durable) archive.completeCommentaryJob(job, text, source);
        else archive.saveCommentary(id, seq, text, source);
        if (Date.now()<cooldown) break;
        // Yield during a historical backfill even when no model call is needed.
        if (++processed % 25 === 0) await new Promise(resolve => setImmediate(resolve));
      }
    } catch (error) {
      console.error('Commentary persistence failed', error.message);
      if (!stopping && durable) {
        cooldown=Date.now()+5000;
        clearTimeout(retry);
        retry = setTimeout(wake, 5000);
        retry.unref();
      }
    } finally {
      running = false;
      if (durable && !stopping) {
        const next=archive.nextCommentaryTime();
        if (next!=null) schedule(Math.max(next,cooldown));
      }
      finish?.();
    }
  }
  return {
    wake,
    enqueue(id, seq, ball) {
      if (stopping) return;
      if (durable) archive.queueCommentary(id, seq, ball);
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
