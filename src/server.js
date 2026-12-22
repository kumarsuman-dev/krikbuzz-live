import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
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
import { createMatchAnswerService } from './matchqa.js';
import { attachBallHub } from './ballhub.js';
import { openChat } from './chat.js';
import { readAuthConfig, readConfig } from './config.js';
import { AuthError, normalizeEmail, openAuth } from './auth.js';
import { bootstrapAdminFromEnv } from './create-admin.js';
import { authenticate, requireAuth, requireRole } from './authmiddleware.js';
import { createRateLimiter } from './ratelimit.js';
import { createModerationService, ModerationUnavailableError } from './moderation.js';

const requireAdmin = requireRole('admin');

async function readJsonBody(req, maxBytes = 4096) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > maxBytes) {
      throw new AuthError('Request body too large', 413, 'PAYLOAD_TOO_LARGE');
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new AuthError('Invalid JSON', 400, 'INVALID_JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AuthError('JSON object required', 400, 'INVALID_JSON');
  }
  return parsed;
}

export function createMatchHandler(store, live = createLiveService(), predictions = null, archive = null, chat = null, auth = null, options = {}) {
  const catalog = createCatalog();
  const news = createNewsService();
  const rankings = createRankings();
  const authLimiter = options.authLimiter ?? createRateLimiter({ max: 10, windowMs: 60_000 });
  const loginEmailLimiter = options.loginEmailLimiter ?? createRateLimiter({ max: 10, windowMs: 60_000 });
  const chatLimiter = options.chatLimiter ?? createRateLimiter({ max: 5, windowMs: 10_000 });
  const askLimiter = options.askLimiter ?? createRateLimiter({ max: 20, windowMs: 60_000 });
  const moderation = options.moderation ?? createModerationService();
  const matchAnswer = options.matchAnswer ?? createMatchAnswerService();
  const nowFn = options.now ?? (() => new Date());
  return async (req, res) => {
    const respond = (status, body, extraHeaders = {}) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
      res.end(JSON.stringify(body));
    };
    const respondAuth = (status, body, extraHeaders = {}) => {
      respond(status, body, { 'cache-control': 'no-store', ...extraHeaders });
    };
    // Single-process IP extraction; X-Forwarded-For is intentionally ignored unless proxy trust is added.
    const clientIp = () => req.socket?.remoteAddress || 'unknown';
    const consumeAskLimit = () => {
      const identity = auth ? authenticate(req, auth, nowFn()) : null;
      return askLimiter.consume(identity ? 'user:' + identity.user.id : 'ip:' + clientIp());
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
      if (url.pathname === '/api/auth/signup') {
        if (req.method !== 'POST') return respondAuth(405, { error: 'Method not allowed' });
        if (!auth) return respondAuth(503, { error: 'Authentication service unavailable' });
        const limit = authLimiter.consume('signup:' + clientIp());
        if (!limit.allowed) {
          return respondAuth(429, { error: 'Too many signup attempts. Try again later.' }, {
            'retry-after': String(Math.ceil(limit.retryAfterMs / 1000))
          });
        }
        const body = await readJsonBody(req);
        const now = nowFn();
        const user = await auth.createUser({ email: body.email, password: body.password, name: body.name }, now);
        const { token } = auth.createSession(user.id, now);
        return respondAuth(201, { token, user });
      }
      if (url.pathname === '/api/auth/login') {
        if (req.method !== 'POST') return respondAuth(405, { error: 'Method not allowed' });
        if (!auth) return respondAuth(503, { error: 'Authentication service unavailable' });
        const limit = authLimiter.consume('login:' + clientIp());
        if (!limit.allowed) {
          return respondAuth(429, { error: 'Too many login attempts. Try again later.' }, {
            'retry-after': String(Math.ceil(limit.retryAfterMs / 1000))
          });
        }
        const body = await readJsonBody(req);
        const normalizedEmail = normalizeEmail(body.email);
        if (normalizedEmail) {
          const emailLimit = loginEmailLimiter.consume('login:email:' + normalizedEmail);
          if (!emailLimit.allowed) {
            return respondAuth(429, { error: 'Too many login attempts for this account. Try again later.' }, {
              'retry-after': String(Math.ceil(emailLimit.retryAfterMs / 1000))
            });
          }
        }
        const now = nowFn();
        const user = await auth.authenticate({ email: body.email, password: body.password });
        const { token } = auth.createSession(user.id, now);
        return respondAuth(200, { token, user });
      }
      if (url.pathname === '/api/auth/logout') {
        if (req.method !== 'POST') return respondAuth(405, { error: 'Method not allowed' });
        const now = nowFn();
        const authCtx = requireAuth(req, auth, now);
        auth.revokeSessionById(authCtx.session.id, now);
        return respondAuth(200, { ok: true });
      }
      if (url.pathname === '/api/auth/me') {
        if (req.method !== 'GET') return respondAuth(405, { error: 'Method not allowed' });
        const authCtx = requireAuth(req, auth, nowFn());
        return respondAuth(200, { user: authCtx.user });
      }
      if (url.pathname === '/api/admin/users') {
        if (req.method !== 'GET') return respondAuth(405, { error: 'Method not allowed' });
        requireAdmin(req, auth, nowFn());
        return respondAuth(200, { users: auth.listUsers() });
      }
      const adminUserRoute = /^\/api\/admin\/users\/([^/]+)$/.exec(url.pathname);
      if (adminUserRoute) {
        if (req.method !== 'PATCH') return respondAuth(405, { error: 'Method not allowed' });
        const now = nowFn();
        const adminCtx = requireAdmin(req, auth, now);
        let targetUserId;
        try { targetUserId = decodeURIComponent(adminUserRoute[1]); }
        catch { throw new AuthError('Invalid user ID', 400, 'INVALID_USER_ID'); }
        const body = await readJsonBody(req);
        const keys = Object.keys(body);
        if (keys.length !== 1 || keys[0] !== 'status') {
          throw new AuthError('Only account status updates are supported', 400, 'INVALID_UPDATE');
        }
        if (targetUserId === adminCtx.user.id && body.status === 'disabled') {
          throw new AuthError('Cannot disable your own admin account', 400, 'SELF_DISABLE_FORBIDDEN');
        }
        const user = auth.updateUserStatus(targetUserId, body.status, now);
        return respondAuth(200, { user });
      }
      if (url.pathname === '/api/predictions/me') {
        if (req.method !== 'GET') return respondAuth(405, { error: 'Method not allowed' });
        const authCtx = requireAuth(req, auth, nowFn());
        if (!predictions) return respondAuth(503, { error: 'Predictions service unavailable' });
        return respondAuth(200, {
          overPredictions: predictions.overHistory(authCtx.user.id),
          fixturePredictions: predictions.history(authCtx.user.id)
        });
      }
      const predictionPostRoute = /^\/api\/matches\/([^/]+)\/predictions$/.exec(url.pathname);
      if (req.method === 'POST' && predictionPostRoute) {
        const authCtx = requireAuth(req, auth, nowFn());
        if (!predictions) return respond(503, { error: 'Predictions service unavailable' });
        const matchId = predictionPostRoute[1];
        if (matchId !== 'demo') {
          if (archive?.snapshot(matchId) || live.hasMatch?.(matchId)) {
            return respond(400, { error: 'Over predictions are only supported for the demo match' });
          }
          return respond(404, { error: 'Match not found' });
        }
        const body = await readJsonBody(req);
        try {
          predictions.submitDemoOver(
            authCtx.user.id,
            { innings: body.innings, over: body.over, bucket: body.bucket },
            { userId: authCtx.user.id }
          );
          return respond(201, {
            prediction: {
              matchId: 'demo',
              innings: body.innings,
              over: body.over,
              bucket: body.bucket
            }
          });
        } catch (error) {
          if (error.message === 'Invalid over prediction') return respond(400, { error: error.message });
          if (error.message === 'Over locked') return respond(409, { error: 'Over is locked for predictions' });
          if (String(error?.message).includes('UNIQUE constraint failed')) {
            return respond(409, { error: 'Prediction already submitted for this over' });
          }
          if (error.message === 'Match unavailable') return respond(404, { error: 'Match not found' });
          throw error;
        }
      }
      const chatRoute = /^\/api\/matches\/(demo|\d+)\/chat$/.exec(url.pathname);
      if (req.method === 'POST' && chatRoute) {
        const now = nowFn();
        const authCtx = requireAuth(req, auth, now);
        const matchId = chatRoute[1];
        if (matchId !== 'demo' && !archive?.snapshot(matchId) && !live.hasMatch?.(matchId)) {
          return respond(404, { error: 'Match not found' });
        }
        if (!chat) return respond(503, { error: 'Chat service unavailable' });
        const body = await readJsonBody(req);
        if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 500) {
          return respond(400, { error: 'Message text must be between 1 and 500 characters' });
        }
        let submissionKey = null;
        if (body.submissionKey !== undefined && body.submissionKey !== null) {
          if (typeof body.submissionKey !== 'string' || !body.submissionKey.trim() || body.submissionKey.length > 128) {
            return respond(400, { error: 'Invalid submission key' });
          }
          submissionKey = body.submissionKey.trim();
        }
        const limit = chatLimiter.consume('chat:' + authCtx.user.id);
        if (!limit.allowed) {
          return respond(429, { error: 'Too many chat messages. Try again shortly.' }, {
            'retry-after': String(Math.ceil(limit.retryAfterMs / 1000))
          });
        }
        const cleanText = body.text.trim();
        const verdict = await moderation.check(cleanText);
        if (!verdict.allowed) {
          return respond(422, { error: verdict.reason || 'Message rejected by moderation' });
        }
        const message = chat.append(matchId, authCtx.user.id, cleanText, now, {
          username: authCtx.user.name,
          submissionKey,
          userId: authCtx.user.id
        });
        return respond(201, { message });
      }
      const simulateRoute = /^\/api\/matches\/([^/]+)\/simulate$/.exec(url.pathname);
      if (simulateRoute) {
        if (req.method !== 'POST') return respondAuth(405, { error: 'Method not allowed' });
        requireAdmin(req, auth, nowFn());
        const matchId = simulateRoute[1];
        if (matchId !== 'demo') {
          if (archive?.snapshot(matchId) || live.hasMatch?.(matchId)) {
            return respondAuth(400, { error: 'Simulation is only supported for the demo match' });
          }
          return respondAuth(404, { error: 'Match not found' });
        }
        const ball = store.advance();
        options.onSimulateBall?.(ball);
        if (ball.completedOverRuns != null) {
          predictions?.scoreOver('demo', ball.innings, ball.over, ball.completedOverRuns);
        }
        if (ball.inningsEnded) {
          predictions?.recoverDemo(store);
        }
        return respondAuth(200, { ball });
      }
      const matchAskRoute = /^\/api\/matches\/([^/]+)\/ask$/.exec(url.pathname);
      if (req.method === 'POST' && matchAskRoute) {
        const matchId = matchAskRoute[1];
        const isReal = /^\d+$/.test(matchId) && (archive?.snapshot(matchId) || live.hasMatch?.(matchId));
        if (matchId !== 'demo' && !isReal) {
          return respond(404, { error: 'Match not found' });
        }
        const body = await readJsonBody(req);
        const question = body.question;
        if (typeof question !== 'string' || !question.trim() || question.length > 500) {
          return respond(400, { error: 'Question required' });
        }
        const limit = consumeAskLimit();
        if (!limit.allowed) {
          return respond(429, { error: 'Too many Ask Match requests. Try again later.' }, {
            'retry-after': String(Math.ceil(limit.retryAfterMs / 1000))
          });
        }
        if (matchId === 'demo') {
          const demo = store.state('demo');
          const snapshotAt = nowFn().toISOString();
          const overs = `${Math.floor(demo.score.legalBalls / 6)}.${demo.score.legalBalls % 6}`;
          const runRate = demo.score.legalBalls ? Number((demo.score.runs * 6 / demo.score.legalBalls).toFixed(2)) : 0;
          const batting = Object.entries(demo.batterRuns ?? {}).map(([player, runs]) => ({
            innings: demo.innings,
            player,
            runs
          }));
          const snapshot = {
            innings: [{
              number: demo.innings,
              team: 'Demo Team ' + demo.innings,
              runs: demo.score.runs,
              wickets: demo.score.wickets,
              overs,
              runRate
            }],
            batting,
            bowling: [],
            balls: store.balls('demo', Math.max(0, demo.seq - 120))
          };
          return respond(200, { ...(await matchAnswer.answer(snapshot, question)), snapshotAt });
        }
        const snapshot = archive?.snapshot(matchId);
        return respond(200, snapshot ? {
          ...(await matchAnswer.answer(snapshot, question)),
          snapshotAt: snapshot.updatedAt || nowFn().toISOString()
        } : { answer: 'The available match data cannot answer that question.' });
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
        const limit = consumeAskLimit();
        if (!limit.allowed) {
          return respond(429, { error:'Too many Ask Match requests. Try again later.' }, {
            'retry-after': String(Math.ceil(limit.retryAfterMs / 1000))
          });
        }
        const snapshot = archive?.snapshot(questionRoute[1]);
        return respond(200, snapshot ? {
          ...(await matchAnswer.answer(snapshot, question)),
          snapshotAt: snapshot.updatedAt || nowFn().toISOString()
        } : { answer:'The available match data cannot answer that question.' });
      }
      if (req.method !== 'GET') return respond(405, { error: 'Method not allowed' });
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
      const matchLeaderboardRoute = /^\/api\/matches\/([^/]+)\/leaderboard$/.exec(url.pathname);
      if (matchLeaderboardRoute && predictions) {
        const matchId = matchLeaderboardRoute[1];
        if (matchId !== 'demo' && !archive?.snapshot(matchId) && !live.hasMatch?.(matchId)) {
          return respond(404, { error: 'Match not found' });
        }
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
      if (error instanceof AuthError || error?.name === 'AuthError') {
        return respondAuth(error.status ?? 400, { error: error.message, code: error.code });
      }
      if (error instanceof ModerationUnavailableError || error?.name === 'ModerationUnavailableError') {
        return respond(503, { error: error.message, code: error.code });
      }
      console.error('Request handling error:', error?.message ?? 'Unknown error');
      return respond(500, { error: 'Internal error' });
    }
  };
}

export function createMatchServer(store, live, predictions, archive, chat, auth = null, options = {}) {
  return createServer(createMatchHandler(store, live, predictions, archive, chat, auth, options));
}

async function startApplication() {
  const config = readConfig();
  const authConfig = readAuthConfig();
  if (config.databasePath !== ':memory:') {
    mkdirSync(dirname(config.databasePath), { recursive: true });
  }
  const store = openStore(config.databasePath);
  const predictions = openPredictions(config.databasePath);
  predictions.recoverDemo(store);
  const archive = openScoreArchive(config.databasePath);
  const auth = openAuth(config.databasePath, {
    sessionSecret: authConfig.sessionSecret,
    sessionTtlMs: authConfig.sessionTtlMs,
    isProduction: authConfig.isProduction
  });
  auth.purgeExpiredSessions();
  await bootstrapAdminFromEnv(auth);
  const authLimiter = createRateLimiter({
    max: authConfig.authRateLimitMax,
    windowMs: authConfig.authRateLimitWindowMs
  });
  const loginEmailLimiter = createRateLimiter({
    max: authConfig.authRateLimitMax,
    windowMs: authConfig.authRateLimitWindowMs
  });
  const askLimiter = createRateLimiter({
    max: authConfig.askRateLimitMax,
    windowMs: authConfig.askRateLimitWindowMs
  });
  const chatLimiter = createRateLimiter({ max: 5, windowMs: 10_000 });
  const moderation = createModerationService({ isProduction: authConfig.isProduction });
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
  const server = createMatchServer(store, live, predictions, archive, chat, auth, {
    authLimiter,
    loginEmailLimiter,
    askLimiter,
    chatLimiter,
    moderation,
    onSimulateBall: ball => { ballHub?.publish(ball); worker.wake(); }
  });
  const sessionCleanup = setInterval(() => {
    try { auth.purgeExpiredSessions(); } catch {}
  }, 3600_000);
  sessionCleanup.unref();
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
  server.listen(config.port, '0.0.0.0', () => console.log('Krikbuzz Live listening on 0.0.0.0:' + config.port));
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
    clearInterval(sessionCleanup);
    server.close(async () => {
      await worker.close();
      store.close(); predictions.close(); archive.close(); chat.close(); auth.close();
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
  startApplication().catch(error => {
    console.error('Krikbuzz Live startup failed: ' + error.message);
    process.exitCode = 1;
  });
}
