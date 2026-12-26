import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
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
import { createPubSub } from './pubsub.js';
import { openPushService } from './push.js';
import { openTursoPushService } from './turso/push.js';
import { openTursoScoreArchive } from './turso/archive.js';
import { closeTursoClient, getTursoClient } from './turso/client.js';
import { openTursoAuth } from './turso/auth.js';
import { createTursoPredictions } from './turso/predictions.js';
import { openTursoChat } from './turso/chat.js';
import { readAuthConfig, readConfig } from './config.js';
import { AuthError, normalizeEmail, openAuth } from './auth.js';
import { bootstrapAdminFromEnv } from './create-admin.js';
import { authenticate, requireAuth, requireRole } from './authmiddleware.js';
import { createRateLimiter } from './ratelimit.js';
import { createModerationService, ModerationUnavailableError } from './moderation.js';

const requireAdmin = requireRole('admin');

function notifyWicketWithoutBlocking(push, matchId, ball) {
  if (!push?.notifyWicket) return;
  void Promise.resolve().then(() => push.notifyWicket(matchId, ball)).catch(() => {});
}

function staticPageResponse(res, path) {
  const html = readFileSync(path, 'utf8');
  const scriptHashes = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)]
    .map(([, script]) => "'sha256-" + createHash('sha256').update(script, 'utf8').digest('base64') + "'");
  const scriptPolicy = scriptHashes.length ? scriptHashes.join(' ') : "'self'";
  const isDemo = String(path).endsWith('demo.html');
  const csp = isDemo
    ? `default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
    : `default-src 'self'; script-src 'self' ${scriptPolicy}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`;
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': csp,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'DENY'
  });
  return res.end(html);
}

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
  const push = options.push ?? null;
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
    const consumeAskLimit = async () => {
      const identity = auth ? await authenticate(req, auth, nowFn()) : null;
      return askLimiter.consume(identity ? 'user:' + identity.user.id : 'ip:' + clientIp());
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/') {
        return staticPageResponse(res, new URL('../web/index.html', import.meta.url));
      }
      if (req.method === 'GET' && url.pathname === '/demo') {
        return staticPageResponse(res, new URL('../web/demo.html', import.meta.url));
      }
      if (req.method === 'GET' && url.pathname === '/manifest.webmanifest') {
        res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8' });
        return res.end(readFileSync(new URL('../web/manifest.webmanifest', import.meta.url)));
      }
      if (req.method === 'GET' && url.pathname === '/sw.js') {
        res.writeHead(200, {
          'content-type': 'application/javascript; charset=utf-8',
          'service-worker-allowed': '/'
        });
        return res.end(readFileSync(new URL('../web/sw.js', import.meta.url)));
      }
      if (req.method === 'GET' && url.pathname === '/favicon.ico') {
        res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8' });
        return res.end(readFileSync(new URL('../web/icons/krikbuzz.svg', import.meta.url)));
      }
      if (req.method === 'GET' && url.pathname === '/icons/krikbuzz.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' });
        return res.end(readFileSync(new URL('../web/icons/krikbuzz.svg', import.meta.url)));
      }
      if (url.pathname === '/api/push/vapid-public-key') {
        if (req.method !== 'GET') return respond(405, { error: 'Method not allowed' });
        return respond(200, {
          configured: Boolean(push?.configured),
          publicKey: push?.publicKey ?? null
        });
      }
      if (url.pathname === '/api/push/subscribe') {
        if (req.method !== 'POST') return respond(405, { error: 'Method not allowed' });
        if (!push) return respond(503, { error: 'Push notifications unavailable' });
        if (!auth) return respondAuth(503, { error: 'Authentication service unavailable' });
        const identity = await requireAuth(req, auth, nowFn());
        const limit = authLimiter.consume('push:' + clientIp());
        if (!limit.allowed) {
          return respond(429, { error: 'Too many push subscription requests' }, {
            'retry-after': String(Math.ceil(limit.retryAfterMs / 1000))
          });
        }
        const body = await readJsonBody(req);
        const matchId = typeof body.matchId === 'string' && body.matchId ? body.matchId : 'demo';
        if (matchId !== 'demo' && !/^\d+$/.test(matchId)) return respond(400, { error: 'Invalid match ID' });
        if (matchId !== 'demo' && !archive?.snapshot(matchId) && !live.hasMatch?.(matchId))
          return respond(404, { error: 'Match not found' });
        try {
          return respond(201, await push.subscribe({
            endpoint: body.endpoint,
            keys: body.keys,
            matchId,
            userId: identity.user.id
          }));
        } catch (error) {
          if (error?.message === 'Subscription belongs to another user') {
            return respond(403, { error: error.message });
          }
          if (error?.message === 'Invalid push subscription') return respond(400, { error: error.message });
          return respond(503, { error: 'Push subscription service unavailable' });
        }
      }
      if (url.pathname === '/api/push/unsubscribe') {
        if (req.method !== 'POST') return respond(405, { error: 'Method not allowed' });
        if (!push) return respond(503, { error: 'Push notifications unavailable' });
        if (!auth) return respondAuth(503, { error: 'Authentication service unavailable' });
        const identity = await requireAuth(req, auth, nowFn());
        const limit = authLimiter.consume('push:' + clientIp());
        if (!limit.allowed) {
          return respond(429, { error: 'Too many push subscription requests' }, {
            'retry-after': String(Math.ceil(limit.retryAfterMs / 1000))
          });
        }
        const body = await readJsonBody(req);
        try {
          return respond(200, { unsubscribed: await push.unsubscribe(body.endpoint, identity.user.id) });
        } catch (error) {
          if (error?.message === 'Subscription belongs to another user') {
            return respond(403, { error: error.message });
          }
          return respond(503, { error: 'Push subscription service unavailable' });
        }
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
        if (typeof auth.createUserAndSession === 'function') {
          const created = await auth.createUserAndSession({ email: body.email, password: body.password, name: body.name }, now);
          return respondAuth(201, { token: created.token, user: created.user });
        }
        const user = await auth.createUser({ email: body.email, password: body.password, name: body.name }, now);
        const { token } = await auth.createSession(user.id, now);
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
        const { token } = await auth.createSession(user.id, now);
        return respondAuth(200, { token, user });
      }
      if (url.pathname === '/api/auth/logout') {
        if (req.method !== 'POST') return respondAuth(405, { error: 'Method not allowed' });
        const now = nowFn();
        const authCtx = await requireAuth(req, auth, now);
        await auth.revokeSessionById(authCtx.session.id, now);
        return respondAuth(200, { ok: true });
      }
      if (url.pathname === '/api/auth/me') {
        if (req.method !== 'GET') return respondAuth(405, { error: 'Method not allowed' });
        const authCtx = await requireAuth(req, auth, nowFn());
        return respondAuth(200, { user: authCtx.user });
      }
      if (url.pathname === '/api/admin/users') {
        if (req.method !== 'GET') return respondAuth(405, { error: 'Method not allowed' });
        await requireAdmin(req, auth, nowFn());
        return respondAuth(200, { users: await auth.listUsers() });
      }
      const adminUserRoute = /^\/api\/admin\/users\/([^/]+)$/.exec(url.pathname);
      if (adminUserRoute) {
        if (req.method !== 'PATCH') return respondAuth(405, { error: 'Method not allowed' });
        const now = nowFn();
        const adminCtx = await requireAdmin(req, auth, now);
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
        const user = await auth.updateUserStatus(targetUserId, body.status, now);
        return respondAuth(200, { user });
      }
      if (url.pathname === '/api/predictions/me') {
        if (req.method !== 'GET') return respondAuth(405, { error: 'Method not allowed' });
        const authCtx = await requireAuth(req, auth, nowFn());
        if (!predictions) return respondAuth(503, { error: 'Predictions service unavailable' });
        return respondAuth(200, {
          overPredictions: await predictions.overHistory(authCtx.user.id),
          fixturePredictions: await predictions.history(authCtx.user.id)
        });
      }
      const predictionPostRoute = /^\/api\/matches\/([^/]+)\/predictions$/.exec(url.pathname);
      if (req.method === 'POST' && predictionPostRoute) {
        const authCtx = await requireAuth(req, auth, nowFn());
        if (!predictions) return respond(503, { error: 'Predictions service unavailable' });
        let matchId;
        try { matchId = decodeURIComponent(predictionPostRoute[1]); }
        catch { return respond(400, { error: 'Invalid match ID' }); }
        const body = await readJsonBody(req);
        try {
          const prediction = { innings: body.innings, over: body.over, bucket: body.bucket };
          if (typeof predictions.submitOver === 'function') {
            await predictions.submitOver(matchId, authCtx.user.id, prediction, { userId: authCtx.user.id });
          } else if (matchId === 'demo' && typeof predictions.submitDemoOver === 'function') {
            await predictions.submitDemoOver(authCtx.user.id, prediction, { userId: authCtx.user.id });
          } else {
            return respond(503, { error: 'Match-specific predictions are unavailable' });
          }
          return respond(201, {
            prediction: {
              matchId,
              innings: body.innings,
              over: body.over,
              bucket: body.bucket
            }
          });
        } catch (error) {
          if (error.message === 'Invalid over prediction') return respond(400, { error: error.message });
          if (error.message === 'Over locked') return respond(409, { error: 'Over is locked for predictions' });
          if (error.message === 'Prediction already submitted for this over') return respond(409, { error: error.message });
          if (error.message === 'Provider prediction locking unavailable')
            return respond(503, { error: 'Predictions are unavailable for provider matches because the feed cannot guarantee the over lock deadline' });
          if (error.message === 'Provider match state is incomplete or stale')
            return respond(503, { error: 'Provider match data is incomplete or stale; predictions are unavailable' });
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
        const authCtx = await requireAuth(req, auth, now);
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
        const message = await chat.append(matchId, authCtx.user.id, cleanText, now, {
          username: authCtx.user.name,
          submissionKey,
          userId: authCtx.user.id
        });
        return respond(201, { message });
      }
      const simulateRoute = /^\/api\/matches\/([^/]+)\/simulate$/.exec(url.pathname);
      if (simulateRoute) {
        if (req.method !== 'POST') return respondAuth(405, { error: 'Method not allowed' });
        await requireAdmin(req, auth, nowFn());
        const matchId = simulateRoute[1];
        if (matchId !== 'demo') {
          if (archive?.snapshot(matchId) || live.hasMatch?.(matchId)) {
            return respondAuth(400, { error: 'Simulation is only supported for the demo match' });
          }
          return respondAuth(404, { error: 'Match not found' });
        }
        const ball = await store.advance();
        options.onSimulateBall?.(ball);
        if (ball.completedOverRuns != null) {
          await predictions?.scoreOver('demo', ball.innings, ball.over, ball.completedOverRuns);
        }
        if (ball.inningsEnded) {
          await predictions?.recoverDemo(store);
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
        const limit = await consumeAskLimit();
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
        const limit = await consumeAskLimit();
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
        return respond(200, { commentary: store.backend === 'turso'
          ? await store.recentCommentary('demo') : archive.recentMatchCommentary('demo') });
      if (url.pathname === '/api/matches/demo/predictions' && predictions) {
        return respond(200, await predictions.overOverview(store.state('demo')));
      }
      if (chatRoute && chat) {
        if (chatRoute[1] !== 'demo' && !archive?.snapshot(chatRoute[1]) && !live.hasMatch?.(chatRoute[1]))
          return respond(404, { error:'Match not found' });
        const cursor = url.searchParams.get('since') ?? '0';
        if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) return respond(400, { error:'Invalid cursor' });
        return respond(200, { messages:await chat.history(chatRoute[1], Number(cursor)) });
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
        return respond(200, { rankings: await predictions.leaderboard(period) });
      }
      const matchLeaderboardRoute = /^\/api\/matches\/([^/]+)\/leaderboard$/.exec(url.pathname);
      if (matchLeaderboardRoute && predictions) {
        let matchId;
        try { matchId = decodeURIComponent(matchLeaderboardRoute[1]); }
        catch { return respond(400, { error: 'Invalid match ID' }); }
        const predictionMatchExists = typeof predictions.matchExists === 'function'
          ? await predictions.matchExists(matchId) : false;
        if (matchId !== 'demo' && !predictionMatchExists && !archive?.snapshot(matchId) && !live.hasMatch?.(matchId)) {
          return respond(404, { error: 'Match not found' });
        }
        const period = url.searchParams.get('period') ?? 'overall';
        if (!['daily', 'weekly', 'overall'].includes(period)) return respond(400, { error: 'Invalid period' });
        return respond(200, { rankings: await predictions.leaderboardForMatch(matchId, period) });
      }
      if (url.pathname === '/api/real/matches') return respond(200, live.list());
      const recentCommentary = /^\/api\/real\/matches\/(\d+)\/commentary$/.exec(url.pathname);
      if (recentCommentary && archive) return respond(200, { commentary:await archive.recentCommentary(recentCommentary[1]) });
      const archiveRoute = /^\/api\/real\/matches\/(\d+)\/(deliveries|summary|commentary)(?:\/(\d+))?$/.exec(url.pathname);
      if (archiveRoute && archive) {
        const [,id,kind,number] = archiveRoute;
        if (kind === 'deliveries') {
          const since = Number(url.searchParams.get('since') ?? 0);
          if (!Number.isSafeInteger(since) || since < 0) return respond(400, { error:'Invalid sequence' });
          return respond(200, { deliveries:archive.deliveries(id,since) });
        }
        if (!number) return respond(400, { error:'Number required' });
        if (kind === 'summary') return respond(200, await archive.inningsHighlights(id, number));
        return respond(200, { commentary:await archive.commentary('sportmonks:' + id,Number(number)) });
      }
      const insight = /^\/api\/real\/matches\/(\d+)\/insights$/.exec(url.pathname);
      if (insight) {
        if (!live.configured && !live.hasMatch?.(insight[1]) && !archive?.snapshot(insight[1])) return respond(503, { error: 'Cricket provider not configured' });
        try {
          const match = (await live.detail(insight[1])) ?? archive?.snapshot(insight[1]);
          return match ? respond(200, await selectInsight(match)) : respond(503, { error: 'Provider unavailable' });
        } catch { return respond(502, { error: 'Insight unavailable' }); }
      }
      const real = /^\/api\/real\/matches\/(\d+)(\/stream)?$/.exec(url.pathname);
      if (real) {
        if (!live.configured && !live.hasMatch?.(real[1]) && !archive?.snapshot(real[1])) return respond(503, { error: 'Cricket provider not configured' });
        if (real[2]) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'connection': 'keep-alive' });
          res.write(': connected\n\n');
          live.subscribe(real[1], res);
          return;
        }
        try {
          const match = (await live.detail(real[1])) ?? archive?.snapshot(real[1]);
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
      console.error('Request handling failed');
      return respond(500, { error: 'Internal error' });
    }
  };
}

export function createMatchServer(store, live, predictions, archive, chat, auth = null, options = {}) {
  return createServer(createMatchHandler(store, live, predictions, archive, chat, auth, options));
}

export function createSerializedTick(operation) {
  let running = false;
  return async (...args) => {
    if (running) return false;
    running = true;
    try { await operation(...args); return true; }
    finally { running = false; }
  };
}

function createCommentaryQueues(demoQueue, providerArchive) {
  let preferDemo = true;
  const fromDemo = job => job ? { ...job, queue: 'demo' } : null;
  const fromProvider = job => job ? { ...job, queue: 'provider' } : null;
  return {
    queueCommentary(id, seq, ball) {
      return id === 'demo' ? demoQueue.queueCommentary(id, seq, ball) : providerArchive.queueCommentary(id, seq, ball);
    },
    async nextCommentaryJob() {
      const [demo, provider] = await Promise.all([
        demoQueue.nextCommentaryJob(), Promise.resolve(providerArchive.nextCommentaryJob())
      ]);
      if (demo && provider) {
        const job = preferDemo ? fromDemo(demo) : fromProvider(provider);
        preferDemo = !preferDemo;
        return job;
      }
      return fromDemo(demo) ?? fromProvider(provider);
    },
    nextSummaryJob: () => providerArchive.nextSummaryJob(),
    nextCommentaryTime: async () => {
      const [demo, provider] = await Promise.all([
        demoQueue.nextCommentaryTime(), Promise.resolve(providerArchive.nextCommentaryTime())
      ]);
      const times = [demo, provider].filter(Number.isFinite);
      return times.length ? Math.min(...times) : null;
    },
    commentaryCooldown: async () => Math.max(
      Number(await demoQueue.commentaryCooldown()) || 0,
      Number(providerArchive.commentaryCooldown()) || 0
    ),
    async setCommentaryCooldown(until) {
      await Promise.all([demoQueue.setCommentaryCooldown(until), Promise.resolve(providerArchive.setCommentaryCooldown(until))]);
    },
    deferSummaryJob: (...args) => providerArchive.deferSummaryJob(...args),
    completeSummaryJob: (...args) => providerArchive.completeSummaryJob(...args),
    deferCommentaryJob(job, text, at) {
      return job.queue === 'demo' ? demoQueue.deferCommentaryJob(job, text, at) : providerArchive.deferCommentaryJob(job, text, at);
    },
    completeCommentaryJob(job, text, source) {
      return job.queue === 'demo' ? demoQueue.completeCommentaryJob(job, text, source) : providerArchive.completeCommentaryJob(job, text, source);
    }
  };
}

async function startApplication() {
  const config = readConfig();
  const authConfig = readAuthConfig();
  let store, predictions, archive, auth, worker, live, chat, server, ballHub, push, pubsub;
  let poll, timer, settlement, sessionCleanup;
  try {
  if (config.databasePath !== ':memory:') {
    mkdirSync(dirname(config.databasePath), { recursive: true });
  }
  store = await openStore(config.databasePath, { backend: config.databaseBackend, env: process.env });
  predictions = config.databaseBackend === 'turso'
    ? createTursoPredictions(getTursoClient({ env: process.env }), store)
    : openPredictions(config.databasePath);
  await predictions.recoverDemo(store);
  archive = config.databaseBackend === 'turso'
    ? await openTursoScoreArchive({ client: getTursoClient({ env: process.env }) })
    : openScoreArchive(config.databasePath);
  await predictions.recoverProvider?.(archive);
  const authOptions = {
    sessionSecret: authConfig.sessionSecret,
    sessionTtlMs: authConfig.sessionTtlMs,
    isProduction: authConfig.isProduction
  };
  auth = config.databaseBackend === 'turso'
    ? await openTursoAuth({ client: getTursoClient({ env: process.env }), ...authOptions })
    : openAuth(config.databasePath, authOptions);
  await auth.purgeExpiredSessions();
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
  push = config.databaseBackend === 'turso'
    ? await openTursoPushService({ client: getTursoClient({ env: process.env }) })
    : openPushService(config.databasePath);
  pubsub = createPubSub({ logger: message => console.warn(message) });
  worker = createCommentaryWorker(archive);
  live = createLiveService(undefined, async (fixture, state) => {
    const changes = await archive.observe(fixture);
    await predictions.recoverProvider?.(archive, fixture.id, changes);
    worker.wake();
    for (const change of changes) {
      if (change.ball?.wicket === true || change.ball?.wicket === 1) {
        notifyWicketWithoutBlocking(push, String(fixture.id), {
          ...change.ball, seq: Number(change.deliverySeq ?? change.seq)
        });
      }
    }
    ballHub?.publishReal(fixture.id, fixture, state);
  }, {
    snapshots:()=>archive.snapshots(), snapshotTime:id=>archive.snapshotTime(id),
    onUnchanged:(id,state)=>archive.touchSnapshot(id,state.updatedAt),
    onHealth:(id, match, state)=>{
      if (state.stale) {
        try { Promise.resolve(archive.markProviderStale?.(id, state.updatedAt ?? new Date().toISOString(), 'provider_unavailable')).catch(() => {}); }
        catch { /* Health reporting must not fail the live polling path. */ }
      }
      ballHub?.publishReal(id, match, state);
    },
    log:message=>console.warn(message)
  });
  worker.wake();
  poll = live.start();
  chat = config.databaseBackend === 'turso'
    ? await openTursoChat({ client: getTursoClient({ env: process.env }), onMessage: message => ballHub?.publishChat(message) })
    : openChat(config.databasePath, message => ballHub?.publishChat(message));
  server = createMatchServer(store, live, predictions, archive, chat, auth, {
    authLimiter,
    loginEmailLimiter,
    askLimiter,
    chatLimiter,
    moderation,
    push,
    onSimulateBall: ball => {
      ballHub?.publish(ball);
      worker.wake();
      if (ball.wicket) notifyWicketWithoutBlocking(push, 'demo', ball);
    }
  });
  sessionCleanup = setInterval(async () => {
    try { await auth.purgeExpiredSessions(); } catch {}
  }, 3600_000);
  sessionCleanup.unref();
  ballHub = attachBallHub(server, store, { archive, live, chat, pubsub, auth });
  let settling = false;
  settlement = setInterval(async () => {
    if (settling || !live.configured) return;
    settling = true;
    try {
      for (const id of await predictions.pendingFixtures()) {
        const item = live.list().matches.find(m => m.id === id);
        if (item?.status !== 'completed') continue;
        try {
          const detail = await live.detail(id);
          if (detail) await predictions.evaluate(detail);
        } catch { console.error('Prediction settlement unavailable'); }
      }
    } finally { settling = false; }
  }, 30000);
  const tick = createSerializedTick(async () => {
    const ball = await store.advance(); ballHub.publish(ball); worker.wake();
      if (ball.wicket) notifyWicketWithoutBlocking(push, 'demo', ball);
      if (ball.completedOverRuns != null) await predictions.scoreOver('demo', ball.innings, ball.over, ball.completedOverRuns);
      if (ball.inningsEnded) await predictions.recoverDemo(store);
  });
  timer = setInterval(() => { tick().catch(() => console.error('Demo simulator tick failed')); }, 3000);
  server.listen(config.port, '0.0.0.0', () => console.log('Krikbuzz Live listening on 0.0.0.0:' + config.port));
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    console.log('Krikbuzz Live shutting down');
    live.close();
    ballHub.close();
    pubsub.close();
    push?.close();
    clearInterval(timer);
    clearInterval(poll);
    clearInterval(settlement);
    clearInterval(sessionCleanup);
    server.close(async () => {
      await worker.close();
      if (config.databaseBackend === 'turso') await closeTursoClient();
      else { await store.close(); await predictions.close(); archive.close(); await chat.close(); auth.close(); }
      console.log('Krikbuzz Live stopped');
    });
  };
  server.on('error', error => {
    const safeCode = ['EADDRINUSE', 'EACCES', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(error?.code)
      ? error.code : 'HTTP_SERVER_ERROR';
    console.error('HTTP server failed (' + safeCode + ')');
    process.exitCode = 1;
    stop();
  });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  } catch (error) {
    if (timer) clearInterval(timer);
    if (poll) clearInterval(poll);
    if (settlement) clearInterval(settlement);
    if (sessionCleanup) clearInterval(sessionCleanup);
    try { live?.close(); } catch {}
    try { ballHub?.close(); } catch {}
    try { pubsub?.close(); } catch {}
    try { push?.close?.(); } catch {}
    if (server?.listening) {
      try { await new Promise(resolve => server.close(resolve)); } catch {}
    }
    try { await worker?.close(); } catch {}
    if (config.databaseBackend === 'turso') {
      try { await closeTursoClient(); } catch {}
    } else {
      for (const resource of [chat, auth, archive, predictions, store]) {
        try { await resource?.close?.(); } catch {}
      }
    }
    throw error;
  }
}

if (import.meta.main) {
  startApplication().catch(error => {
    if (error?.code === 'ADMIN_BOOTSTRAP_REQUIRES_TRUSTED_PROVISIONING') {
      console.error('Admin bootstrap requires explicit trusted provisioning for the existing account');
      process.exitCode = 1;
      return;
    }
    const safeCode = ['EADDRINUSE', 'EACCES', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(error?.code)
      ? error.code : 'STARTUP_ERROR';
    console.error('Krikbuzz Live startup failed (' + safeCode + ')');
    process.exitCode = 1;
  });
}
