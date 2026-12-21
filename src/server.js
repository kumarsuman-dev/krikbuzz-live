import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { openStore } from './store.js';
import { scoreDisplay } from './cricket.js';
import { createLiveService } from './live.js';
import { selectInsight } from './insights.js';
import { openPredictions } from './predictions.js';
import { createCatalog } from './catalog.js';
import { createNewsService } from './news.js';
import { createRankings } from './rankings.js';
import { openScoreArchive } from './scorearchive.js';
import { createCommentaryWorker } from './commentary.js';
import { answerMatchQuestion } from './matchqa.js';
import { attachBallHub } from './ballhub.js';
import { openChat } from './chat.js';
import { readConfig } from './config.js';

export function createMatchHandler(store, live = createLiveService(), predictions = null, archive = null, chat = null) {
  const catalog = createCatalog();
  const news = createNewsService();
  const rankings = createRankings();
  return async (req, res) => {
    const respond = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(readFileSync(new URL('../web/index.html', import.meta.url)));
      }
      if (req.method === 'GET' && url.pathname === '/demo') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(readFileSync(new URL('../web/demo.html', import.meta.url)));
      }
      const questionRoute = /^\/api\/real\/matches\/(\d+)\/ask$/.exec(url.pathname);
      if (req.method === 'POST' && questionRoute) {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 4096) return respond(413, { error:'Question too large' });
        }
        let question;
        try { question = JSON.parse(body).question; } catch { return respond(400, { error:'Invalid JSON' }); }
        if (typeof question !== 'string' || !question.trim() || question.length > 500) return respond(400, { error:'Question required' });
        const snapshot = archive?.snapshot(questionRoute[1]);
        return respond(200, snapshot ? answerMatchQuestion(snapshot, question) : { answer:'The available match data cannot answer that question.' });
      }
      if (req.method !== 'GET') return respond(405, { error: 'Method not allowed' });
      const chatRoute = /^\/api\/matches\/(demo|\d+)\/chat$/.exec(url.pathname);
      if (url.pathname === '/api/matches/demo/commentary' && archive)
        return respond(200, { commentary:archive.recentMatchCommentary('demo') });
      if (url.pathname === '/api/matches/demo/predictions' && predictions) {
        return respond(200, predictions.overOverview(store.state('demo')));
      }
      if (chatRoute && chat) {
        if (chatRoute[1] !== 'demo' && !archive?.snapshot(chatRoute[1]) && !live.hasMatch?.(chatRoute[1]))
          return respond(404, { error:'Match not found' });
        const cursor = url.searchParams.get('since') ?? '0';
        if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) return respond(400, { error:'Invalid cursor' });
        return respond(200, { messages:chat.history(chatRoute[1], Number(cursor)) });
      }
      if (url.pathname === '/api/players/search') {
        const name = url.searchParams.get('name') ?? '';
        if (name.length < 2 || name.length > 80) return respond(400, { error: 'Enter 2–80 characters' });
        if (!catalog.configured) return respond(503, { error: 'Cricket provider not configured' });
        try { return respond(200, { players: await catalog.searchPlayers(name) }); }
        catch { return respond(502, { error: 'Player search unavailable' }); }
      }
      if (url.pathname === '/api/cricket-rankings') return respond(200, await rankings.get());
      const seasonRoute = /^\/api\/seasons\/(\d+)\/(fixtures|statistics)$/.exec(url.pathname);
      if (seasonRoute) {
        if (!catalog.configured) return respond(503, { error:'Cricket provider not configured' });
        try { return respond(200, await catalog.season(seasonRoute[1], seasonRoute[2]==='statistics')); }
        catch { return respond(502, { error:'Tournament data unavailable' }); }
      }
      if (url.pathname === '/api/news') return respond(200, await news.headlines());
      const catalogRoute = /^\/api\/catalog\/(leagues|players|standings)(?:\/(\d+))?$/.exec(url.pathname);
      if (catalogRoute) {
        if (!catalog.configured) return respond(503, { error: 'Cricket provider not configured' });
        if (catalogRoute[1] !== 'leagues' && !catalogRoute[2]) return respond(400, { error: 'ID required' });
        try { return respond(200, { data: await catalog.get(catalogRoute[1], catalogRoute[2]) }); }
        catch { return respond(502, { error: 'Cricket catalog unavailable' }); }
      }
      if (url.pathname === '/api/leaderboard' && predictions) {
        const period = url.searchParams.get('period') ?? 'overall';
        if (!['daily', 'weekly', 'overall'].includes(period)) return respond(400, { error: 'Invalid period' });
        return respond(200, { rankings: predictions.leaderboard(period) });
      }
      if (url.pathname === '/api/real/matches') return respond(200, live.list());
      const recentCommentary = /^\/api\/real\/matches\/(\d+)\/commentary$/.exec(url.pathname);
      if (recentCommentary && archive) return respond(200, { commentary:archive.recentCommentary(recentCommentary[1]) });
      const archiveRoute = /^\/api\/real\/matches\/(\d+)\/(deliveries|summary|commentary)(?:\/(\d+))?$/.exec(url.pathname);
      if (archiveRoute && archive) {
        const [,id,kind,number] = archiveRoute;
        if (kind === 'deliveries') {
          const since = Number(url.searchParams.get('since') ?? 0);
          if (!Number.isSafeInteger(since) || since < 0) return respond(400, { error:'Invalid sequence' });
          return respond(200, { deliveries:archive.deliveries(id,since) });
        }
        if (!number) return respond(400, { error:'Number required' });
        if (kind === 'summary') return respond(200, archive.inningsHighlights(id, number));
        return respond(200, { commentary:archive.commentary('sportmonks:' + id,Number(number)) });
      }
      const insight = /^\/api\/real\/matches\/(\d+)\/insights$/.exec(url.pathname);
      if (insight) {
        if (!live.configured && !live.hasMatch?.(insight[1])) return respond(503, { error: 'Cricket provider not configured' });
        try {
          const match = await live.detail(insight[1]);
          return match ? respond(200, await selectInsight(match)) : respond(503, { error: 'Provider unavailable' });
        } catch { return respond(502, { error: 'Insight unavailable' }); }
      }
      const real = /^\/api\/real\/matches\/(\d+)(\/stream)?$/.exec(url.pathname);
      if (real) {
        if (!live.configured && !live.hasMatch?.(real[1])) return respond(503, { error: 'Cricket provider not configured' });
        if (real[2]) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'connection': 'keep-alive' });
          res.write(': connected\n\n');
          live.subscribe(real[1], res);
          return;
        }
        try {
          const match = await live.detail(real[1]);
          return match ? respond(200, { match, seq:archive?.lastEvent(real[1]) ?? 0,
            ...live.info?.(real[1]) }) : respond(503, { error: 'Provider unavailable' });
        } catch {
          return respond(502, { error: 'Provider unavailable or fixture not found' });
        }
      }
      if (url.pathname === '/api/health') return respond(200, { status: 'ok' });
      if (url.pathname === '/api/matches') {
        const match = store.state();
        return respond(200, { matches: [{ id: match.id, innings: match.innings, seq: match.seq, score: scoreDisplay(match.score) }] });
      }
      const route = /^\/api\/matches\/([^/]+)(\/balls)?$/.exec(url.pathname);
      if (!route) return respond(404, { error: 'Not found' });
      const match = store.state(route[1]);
      if (!match) return respond(404, { error: 'Match not found' });
      if (route[2]) {
        const cursor = url.searchParams.get('since') ?? '0';
        if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) {
          return respond(400, { error: 'Invalid sequence' });
        }
        return respond(200, { balls: store.balls(match.id, Number(cursor)) });
      }
      return respond(200, { ...match, score: scoreDisplay(match.score) });
    } catch (error) {
      console.error(error);
      return respond(500, { error: 'Internal error' });
    }
  };
}

export function createMatchServer(store, live, predictions, archive, chat) {
  return createServer(createMatchHandler(store, live, predictions, archive, chat));
}

function startApplication() {
  const config = readConfig();
  const store = openStore(config.databasePath);
  const predictions = openPredictions(config.databasePath);
  predictions.recoverDemo(store);
  const archive = openScoreArchive(config.databasePath);
  const worker = createCommentaryWorker(archive);
  let ballHub;
  const live = createLiveService(undefined, (fixture, state) => {
    archive.observe(fixture);
    worker.wake();
    ballHub?.publishReal(fixture.id, fixture, state);
  }, {
    snapshots:()=>archive.snapshots(), snapshotTime:id=>archive.snapshotTime(id),
    onUnchanged:(id,state)=>archive.touchSnapshot(id,state.updatedAt),
    onHealth:(id, match, state)=>ballHub?.publishReal(id, match, state),
    log:message=>console.warn(message)
  });
  worker.wake();
  const poll = live.start();
  const chat = openChat(config.databasePath, message => ballHub?.publishChat(message));
  const server = createMatchServer(store, live, predictions, archive, chat);
  ballHub = attachBallHub(server, store, { archive, live, chat });
  let settling = false;
  const settlement = setInterval(async () => {
    if (settling || !live.configured) return;
    settling = true;
    try {
      for (const id of predictions.pendingFixtures()) {
        const item = live.list().matches.find(m => m.id === id);
        if (item?.status !== 'completed') continue;
        try {
          const detail = await live.detail(id);
          if (detail) predictions.evaluate(detail);
        } catch (error) { console.error('Prediction settlement unavailable', error.message); }
      }
    } finally { settling = false; }
  }, 30000);
  const timer = setInterval(() => {
    try { const ball = store.advance(); ballHub.publish(ball); worker.wake();
      if (ball.completedOverRuns != null) predictions.scoreOver('demo', ball.innings, ball.over, ball.completedOverRuns);
      if (ball.inningsEnded) predictions.recoverDemo(store);
    } catch (error) { console.error(error); }
  }, 3000);
  server.listen(config.port, () => console.log('Krikbuzz Live listening on port ' + config.port));
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    console.log('Krikbuzz Live shutting down');
    live.close();
    ballHub.close();
    clearInterval(timer);
    clearInterval(poll);
    clearInterval(settlement);
    server.close(async () => {
      await worker.close();
      store.close(); predictions.close(); archive.close(); chat.close();
      console.log('Krikbuzz Live stopped');
    });
  };
  server.on('error', error => {
    console.error('HTTP server failed: ' + error.message);
    process.exitCode = 1;
    stop();
  });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (import.meta.main) {
  try { startApplication(); }
  catch (error) {
    console.error('Krikbuzz Live startup failed: ' + error.message);
    process.exitCode = 1;
  }
}
