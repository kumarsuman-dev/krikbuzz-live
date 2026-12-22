import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { openAuth } from '../src/auth.js';
import { openStore } from '../src/store.js';
import { openPredictions } from '../src/predictions.js';
import { openChat } from '../src/chat.js';
import { attachBallHub } from '../src/ballhub.js';
import { createMatchServer } from '../src/server.js';
import { createRateLimiter } from '../src/ratelimit.js';
import { createModerationService, ModerationUnavailableError } from '../src/moderation.js';

async function startServer(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function jsonReq(baseUrl, path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(baseUrl + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

test('moderation service enforces production fail-closed and development fallback policies', async () => {
  // Production with missing key fails closed (503).
  const prodMissing = createModerationService({ isProduction: true, apiKey: '' });
  await assert.rejects(() => prodMissing.check('Hello team'), err => err instanceof ModerationUnavailableError && err.status === 503);

  // Production with upstream failure or timeout fails closed (503).
  const prodFailing = createModerationService({
    isProduction: true,
    apiKey: 'sk-test',
    fetcher: async () => ({ ok: false, status: 500 })
  });
  await assert.rejects(() => prodFailing.check('Hello team'), err => err instanceof ModerationUnavailableError && err.status === 503);

  // Production with mocked OpenAI moderation allows clean and flags abusive text.
  const prodMocked = createModerationService({
    isProduction: true,
    apiKey: 'sk-test',
    fetcher: async (_url, init) => {
      const { input } = JSON.parse(init.body);
      return {
        ok: true,
        async json() { return { results: [{ flagged: input.includes('abusive') }] }; }
      };
    }
  });
  assert.deepEqual(await prodMocked.check('Great shot!'), { allowed: true, source: 'openai' });
  assert.equal((await prodMocked.check('This is abusive')).allowed, false);

  // Development without key uses deterministic local blocklist.
  const devFallback = createModerationService({ isProduction: false, apiKey: '' });
  assert.deepEqual(await devFallback.check('What a six!'), { allowed: true, source: 'local-blocklist' });
  assert.equal((await devFallback.check('You are an asshole')).allowed, false);
});

test('authenticated over predictions enforce identity, locking, concurrency, scoring and leaderboard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-p3-pred-'));
  const dbPath = join(dir, 'app.sqlite');
  const store = openStore(dbPath);
  const predictions = openPredictions(dbPath);
  const auth = openAuth(dbPath, { sessionSecret: 'phase3-pred-secret-01234567' });

  // Historical record must remain unlinked even if a user registers with the same display name.
  predictions.submitDemoOver('Asha Patel', { innings: 1, over: 0, bucket: '0-5' });
  predictions.scoreOver('demo', 1, 0, 2);

  const server = createMatchServer(store, undefined, predictions, null, null, auth);
  const port = await startServer(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Unauthenticated submission rejected with 401.
    assert.equal(
      (await jsonReq(baseUrl, '/api/matches/demo/predictions', {
        method: 'POST',
        body: { innings: 1, over: 1, bucket: '6-10' }
      })).status,
      401
    );

    const signup = await jsonReq(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: { name: 'Asha Patel', email: 'asha@example.com', password: 'Password123!' }
    });
    const token = signup.body.token;
    const userId = signup.body.user.id;

    // Invalid bucket and unknown match are rejected.
    assert.equal(
      (await jsonReq(baseUrl, '/api/matches/demo/predictions', {
        method: 'POST',
        token,
        body: { innings: 1, over: 1, bucket: 'invalid' }
      })).status,
      400
    );
    assert.equal(
      (await jsonReq(baseUrl, '/api/matches/unknown/predictions', {
        method: 'POST',
        token,
        body: { innings: 1, over: 1, bucket: '6-10' }
      })).status,
      404
    );

    // Concurrent duplicate submissions for the same user/over: one succeeds (201), one conflicts (409).
    const [r1, r2] = await Promise.all([
      jsonReq(baseUrl, '/api/matches/demo/predictions', {
        method: 'POST',
        token,
        body: { innings: 1, over: 1, bucket: '6-10', subject: 'spoofed-subject', userId: 'spoofed' }
      }),
      jsonReq(baseUrl, '/api/matches/demo/predictions', {
        method: 'POST',
        token,
        body: { innings: 1, over: 1, bucket: '11+' }
      })
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [201, 409]);

    // Personal history uses verified userId and does not include historical 'Asha Patel' record.
    const mePreds = await jsonReq(baseUrl, '/api/predictions/me', { token });
    assert.equal(mePreds.status, 200);
    assert.equal(mePreds.body.overPredictions.length, 1);
    assert.equal(mePreds.body.overPredictions[0].subject, userId);
    assert.equal(mePreds.body.overPredictions[0].user_id, userId);

    // Advance 6 balls to start and complete over 0, then verify over 0 is locked and over 1 scores 10 points.
    for (let i = 0; i < 6; i++) store.advance(() => 0.5);
    assert.equal(
      (await jsonReq(baseUrl, '/api/matches/demo/predictions', {
        method: 'POST',
        token,
        body: { innings: 1, over: 0, bucket: '0-5' }
      })).status,
      409
    );

    // Start over 1 (first ball) and verify late submission for over 1 is rejected as locked.
    store.advance(() => 0.5);
    const fan2 = await jsonReq(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: { name: 'Vikram', email: 'vikram@example.com', password: 'Password123!' }
    });
    assert.equal(
      (await jsonReq(baseUrl, '/api/matches/demo/predictions', {
        method: 'POST',
        token: fan2.body.token,
        body: { innings: 1, over: 1, bucket: '6-10' }
      })).status,
      409
    );

    // Score over 1 with 7 runs (matches '6-10' -> 10 points) and confirm leaderboard includes both historical and new user.
    predictions.scoreOver('demo', 1, 1, 7);
    const board = await jsonReq(baseUrl, '/api/leaderboard');
    assert.equal(board.status, 200);
    assert.equal(board.body.rankings.length, 2);
    assert.ok(board.body.rankings.some(r => r.subject === 'Asha Patel' && r.points === 10));
    assert.ok(board.body.rankings.some(r => r.subject === userId && r.points === 10));
  } finally {
    await new Promise(resolve => server.close(resolve));
    auth.close();
    predictions.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('authenticated chat enforces moderation, 5/10s rate limit, isolation and independent WebSocket cursors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-p3-chat-'));
  const dbPath = join(dir, 'app.sqlite');
  let nowMs = Date.parse('2026-12-22T12:00:00.000Z');
  const now = () => new Date(nowMs);

  const store = openStore(dbPath);
  const auth = openAuth(dbPath, { sessionSecret: 'phase3-chat-secret-01234567' });
  const live = { hasMatch: id => id === '123', watch: () => () => {} };
  const archive = { lastEvent: () => 0, events: () => [], snapshot: () => null };
  let hub;
  const chat = openChat(dbPath, message => hub?.publishChat(message));

  const moderation = createModerationService({
    isProduction: true,
    apiKey: 'mock-key',
    fetcher: async (_url, init) => {
      const { input } = JSON.parse(init.body);
      return {
        ok: true,
        async json() { return { results: [{ flagged: /\bbadword\b/i.test(input) }] }; }
      };
    }
  });

  const server = createMatchServer(store, live, null, archive, chat, auth, {
    chatLimiter: createRateLimiter({ max: 5, windowMs: 10_000, now: () => nowMs }),
    moderation,
    now
  });
  hub = attachBallHub(server, store, { archive, live, chat });
  const port = await startServer(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  const sockets = [];
  try {
    // Unauthenticated chat submission rejected.
    assert.equal(
      (await jsonReq(baseUrl, '/api/matches/demo/chat', { method: 'POST', body: { text: 'Hello' } })).status,
      401
    );

    const signup = await jsonReq(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: { name: 'Meera', email: 'meera@example.com', password: 'Password123!' }
    });
    const token = signup.body.token;
    const userId = signup.body.user.id;

    // Advance one demo ball so ball seq = 1 while chat IDs start independently.
    const ball1 = store.advance(() => 0.5);
    hub.publish(ball1);

    // Connect WebSocket to demo (since=0, chatSince=0) and real match 123 (since=0, chatSince=0).
    const demoEvents = [];
    const realEvents = [];
    const demoWs = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0&chatSince=0`);
    const realWs = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=123&since=0&chatSince=0`);
    sockets.push(demoWs, realWs);
    demoWs.on('message', d => demoEvents.push(JSON.parse(d.toString())));
    realWs.on('message', d => realEvents.push(JSON.parse(d.toString())));
    await Promise.all([
      new Promise(resolve => demoWs.once('open', resolve)),
      new Promise(resolve => realWs.once('open', resolve))
    ]);

    // Moderation rejection returns 422 and does not persist or broadcast.
    const rejected = await jsonReq(baseUrl, '/api/matches/demo/chat', {
      method: 'POST',
      token,
      body: { text: 'This contains badword', username: 'Impostor', subject: 'fake' }
    });
    assert.equal(rejected.status, 422);
    assert.equal(chat.history('demo').length, 0);

    // Advance window so the 5-message burst test starts with a clean quota.
    nowMs += 10_001;

    // Send 5 valid messages to demo (attempting to spoof username/subject is ignored).
    for (let i = 1; i <= 5; i++) {
      const res = await jsonReq(baseUrl, '/api/matches/demo/chat', {
        method: 'POST',
        token,
        body: { text: `Msg ${i}`, username: 'Spoofed', subject: 'spoofed-id', submissionKey: `k-${i}` }
      });
      assert.equal(res.status, 201);
      assert.equal(res.body.message.subject, userId);
      assert.equal(res.body.message.username, 'Meera');
    }

    // 6th message within 10s hits per-user rate limit (429).
    const throttled = await jsonReq(baseUrl, '/api/matches/demo/chat', {
      method: 'POST',
      token,
      body: { text: 'Msg 6' }
    });
    assert.equal(throttled.status, 429);
    assert.ok(Number(throttled.headers.get('retry-after')) >= 1);

    // After 10 seconds, user can post to real match 123 without leaking to demo.
    nowMs += 10_001;
    const realMsg = await jsonReq(baseUrl, '/api/matches/123/chat', {
      method: 'POST',
      token,
      body: { text: 'Real match cheer!' }
    });
    assert.equal(realMsg.status, 201);

    await new Promise(resolve => setTimeout(resolve, 100));

    // Verify independent cursors and cross-match isolation.
    const demoChats = demoEvents.filter(e => e.type === 'chat').map(e => e.message);
    const demoBalls = demoEvents.filter(e => e.type === 'ball');
    const realChats = realEvents.filter(e => e.type === 'chat').map(e => e.message);

    assert.equal(demoBalls.length, 1);
    assert.equal(demoBalls[0].seq, 1);
    assert.deepEqual(demoChats.map(m => m.text), ['Msg 1', 'Msg 2', 'Msg 3', 'Msg 4', 'Msg 5']);
    assert.ok(demoChats.every(m => m.match_id === 'demo'));
    assert.deepEqual(realChats.map(m => m.text), ['Real match cheer!']);
    assert.equal(realChats[0].id, 6);

    // Unknown match returns 404.
    assert.equal(
      (await jsonReq(baseUrl, '/api/matches/999/chat', { method: 'POST', token, body: { text: 'Hi' } })).status,
      404
    );
  } finally {
    for (const ws of sockets) ws.terminate();
    hub.close();
    await new Promise(resolve => server.close(resolve));
    chat.close();
    auth.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('chat returns 503 when production moderation service is unavailable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-p3-mod503-'));
  const dbPath = join(dir, 'app.sqlite');
  const store = openStore(dbPath);
  const chat = openChat(dbPath);
  const auth = openAuth(dbPath, { sessionSecret: 'phase3-mod503-secret-01234' });
  const server = createMatchServer(store, undefined, null, null, chat, auth, {
    moderation: createModerationService({ isProduction: true, apiKey: '' })
  });
  const port = await startServer(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const signup = await jsonReq(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: { name: 'Dev', email: 'dev@example.com', password: 'Password123!' }
    });
    const res = await jsonReq(baseUrl, '/api/matches/demo/chat', {
      method: 'POST',
      token: signup.body.token,
      body: { text: 'Hello' }
    });
    assert.equal(res.status, 503);
    assert.equal(chat.history('demo').length, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    chat.close();
    auth.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('match contract routes: /leaderboard, /ask and admin-only /simulate with WebSocket broadcast', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-contract-'));
  const dbPath = join(dir, 'app.sqlite');
  const store = openStore(dbPath);
  const predictions = openPredictions(dbPath);
  const auth = openAuth(dbPath, { sessionSecret: 'contract-test-secret-0123456' });
  let hub;
  const server = createMatchServer(store, undefined, predictions, null, null, auth, {
    onSimulateBall: ball => hub?.publish(ball)
  });
  hub = attachBallHub(server, store);
  const port = await startServer(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  let ws;
  try {
    // 1. Create fan and admin users.
    const fanSignup = await jsonReq(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: { name: 'Contract Fan', email: 'cfan@example.com', password: 'Password123!' }
    });
    const fanToken = fanSignup.body.token;

    await auth.createAdminUser({ name: 'Contract Admin', email: 'cadmin@example.com', password: 'AdminPassword!1' });
    const adminLogin = await jsonReq(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'cadmin@example.com', password: 'AdminPassword!1' }
    });
    const adminToken = adminLogin.body.token;

    // 2. /api/matches/:id/simulate requires admin role (401 unauth, 403 fan, 200 admin).
    assert.equal((await jsonReq(baseUrl, '/api/matches/demo/simulate', { method: 'POST' })).status, 401);
    assert.equal((await jsonReq(baseUrl, '/api/matches/demo/simulate', { method: 'POST', token: fanToken })).status, 403);
    assert.equal((await jsonReq(baseUrl, '/api/matches/unknown/simulate', { method: 'POST', token: adminToken })).status, 404);

    ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const wsEvents = [];
    ws.on('message', d => wsEvents.push(JSON.parse(d.toString())));
    await new Promise(resolve => ws.once('open', resolve));

    const sim = await jsonReq(baseUrl, '/api/matches/demo/simulate', { method: 'POST', token: adminToken });
    assert.equal(sim.status, 200);
    assert.equal(sim.body.ball.seq, 1);

    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(wsEvents.length, 1);
    assert.equal(wsEvents[0].type, 'ball');
    assert.equal(wsEvents[0].seq, 1);

    // 3. /api/matches/:id/ask answers supported demo score questions and refuses unsupported ones.
    const scoreAsk = await jsonReq(baseUrl, '/api/matches/demo/ask', {
      method: 'POST',
      body: { question: 'What is the current score?' }
    });
    assert.equal(scoreAsk.status, 200);
    assert.match(scoreAsk.body.answer, /Demo Team 1/);

    // Demo top-scorer Ask Match uses real persisted batterRuns without inventing data.
    const topScorerAsk = await jsonReq(baseUrl, '/api/matches/demo/ask', {
      method: 'POST',
      body: { question: 'Who is the top scorer?' }
    });
    assert.equal(topScorerAsk.status, 200);
    const demoState = store.state('demo');
    const entries = Object.entries(demoState.batterRuns ?? {});
    if (entries.length) {
      const maxRuns = Math.max(...entries.map(([, runs]) => runs));
      const topName = entries.find(([, runs]) => runs === maxRuns)[0];
      assert.match(topScorerAsk.body.answer, new RegExp(topName));
      assert.match(topScorerAsk.body.answer, new RegExp(String(maxRuns)));
    } else {
      assert.match(topScorerAsk.body.answer, /cannot answer/);
    }

    const unsupportedAsk = await jsonReq(baseUrl, '/api/matches/demo/ask', {
      method: 'POST',
      body: { question: 'Who won the world cup in 1999?' }
    });
    assert.equal(unsupportedAsk.status, 200);
    assert.match(unsupportedAsk.body.answer, /cannot answer/);
    assert.equal((await jsonReq(baseUrl, '/api/matches/unknown/ask', { method: 'POST', body: { question: 'Score?' } })).status, 404);

    // 4. /api/matches/:id/leaderboard works for demo and rejects invalid period / unknown match.
    predictions.submitDemoOver(fanSignup.body.user.id, { innings: 1, over: 1, bucket: '6-10' }, { userId: fanSignup.body.user.id });
    predictions.scoreOver('demo', 1, 1, 8);
    const lb = await jsonReq(baseUrl, '/api/matches/demo/leaderboard?period=overall');
    assert.equal(lb.status, 200);
    assert.equal(lb.body.rankings[0].points, 10);
    assert.equal(lb.body.rankings[0].displayName, 'Contract Fan');
    assert.equal((await jsonReq(baseUrl, '/api/matches/demo/leaderboard?period=bad')).status, 400);
    assert.equal((await jsonReq(baseUrl, '/api/matches/unknown/leaderboard')).status, 404);
  } finally {
    ws?.terminate();
    hub.close();
    await new Promise(resolve => server.close(resolve));
    auth.close();
    predictions.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
