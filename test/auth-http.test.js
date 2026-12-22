import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAuth } from '../src/auth.js';
import { authenticate, extractBearerToken, requireAuth, requireRole } from '../src/authmiddleware.js';
import { createRateLimiter } from '../src/ratelimit.js';
import { openStore } from '../src/store.js';
import { openPredictions } from '../src/predictions.js';
import { openChat } from '../src/chat.js';
import { createMatchServer } from '../src/server.js';

async function startServer(handlerServer) {
  await new Promise((resolve, reject) => {
    handlerServer.once('error', reject);
    handlerServer.listen(0, '127.0.0.1', resolve);
  });
  return 'http://127.0.0.1:' + handlerServer.address().port;
}

async function requestJson(baseUrl, path, { method = 'GET', body, token, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (token !== undefined) reqHeaders.authorization = `Bearer ${token}`;
  if (body !== undefined) reqHeaders['content-type'] = 'application/json';
  const response = await fetch(baseUrl + path, {
    method,
    headers: reqHeaders,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text ? JSON.parse(text) : null
  };
}

test('sliding-window rate limiter enforces max attempts, maxKeys bound and recovers after window', () => {
  let current = 1000;
  const limiter = createRateLimiter({ max: 2, windowMs: 1000, maxKeys: 3, now: () => current });
  assert.equal(limiter.consume('ip:1').allowed, true);
  current = 1200;
  assert.equal(limiter.consume('ip:1').allowed, true);
  const blocked = limiter.consume('ip:1');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.equal(blocked.retryAfterMs, 800);
  assert.equal(limiter.consume('ip:2').allowed, true);
  assert.equal(limiter.consume('ip:3').allowed, true);
  assert.equal(limiter.size(), 3);
  // Adding a 4th key within the same window evicts the oldest key to enforce maxKeys.
  assert.equal(limiter.consume('ip:4').allowed, true);
  assert.equal(limiter.size(), 3);
  current = 2001;
  assert.equal(limiter.consume('ip:1').allowed, true);
});

test('auth middleware extracts Bearer tokens safely and enforces roles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-mw-'));
  const dbPath = join(dir, 'auth.sqlite');
  const auth = openAuth(dbPath, { sessionSecret: 'middleware-test-secret-0123' });
  try {
    const fan = await auth.createUser({ name: 'Fan', email: 'fan@example.com', password: 'Password123!' });
    const { token } = auth.createSession(fan.id);

    assert.equal(extractBearerToken({ headers: {} }), null);
    assert.equal(extractBearerToken({ headers: { authorization: 'Basic abc' } }), null);
    assert.equal(extractBearerToken({ headers: { authorization: 'Bearer ' } }), null);
    assert.equal(extractBearerToken({ headers: { authorization: `Bearer ${token} extra` } }), null);
    assert.equal(extractBearerToken({ headers: { authorization: `Bearer ${token}` } }), token);

    const req = { headers: { authorization: `Bearer ${token}`, 'x-user-role': 'admin' } };
    const ctx = authenticate(req, auth);
    assert.equal(ctx.user.id, fan.id);
    assert.equal(ctx.user.role, 'fan');
    assert.equal('token' in ctx, false);
    assert.equal(requireAuth(req, auth).user.id, fan.id);
    assert.throws(() => requireRole('admin')(req, auth), err => err.status === 403);

    // Revocation by session ID works without retaining the raw token on req.auth.
    assert.equal(auth.revokeSessionById(ctx.session.id), true);
    assert.equal(auth.revokeSessionById(ctx.session.id), false);
    assert.equal(authenticate({ headers: { authorization: `Bearer ${token}` } }, auth), null);
  } finally {
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP auth lifecycle, admin RBAC, rate limiting and existing routes work together', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-http-auth-'));
  const dbPath = join(dir, 'app.sqlite');
  let nowMs = Date.parse('2026-12-22T10:00:00.000Z');
  const now = () => new Date(nowMs);

  const store = openStore(dbPath);
  const predictions = openPredictions(dbPath);
  const chat = openChat(dbPath);
  const auth = openAuth(dbPath, {
    sessionSecret: 'http-auth-test-secret-0123456',
    sessionTtlMs: 60_000
  });
  const authLimiter = createRateLimiter({ max: 6, windowMs: 60_000, now: () => nowMs });

  // Seed historical records and an admin user out-of-band.
  predictions.submitDemoOver('Legacy Fan', { innings: 1, over: 0, bucket: '6-10' });
  predictions.scoreOver('demo', 1, 0, 6);
  chat.append('demo', 'Legacy Fan', 'Historical chat line');
  const adminUser = await auth.createAdminUser(
    { name: 'Site Admin', email: 'admin@example.com', password: 'AdminPassword!1' },
    now()
  );

  const server = createMatchServer(store, undefined, predictions, null, chat, auth, {
    authLimiter,
    now
  });
  const baseUrl = await startServer(server);

  try {
    // 1. Signup always creates fan account, ignores role escalation, sets Cache-Control: no-store.
    const signup = await requestJson(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: {
        name: 'Kiran Rao',
        email: 'Kiran@Example.com',
        password: 'FanPassword!1',
        role: 'admin',
        id: 'forged-id',
        status: 'disabled'
      }
    });
    assert.equal(signup.status, 201);
    assert.equal(signup.headers.get('cache-control'), 'no-store');
    assert.ok(signup.body.token);
    assert.equal(signup.body.user.role, 'fan');
    assert.equal(signup.body.user.email, 'kiran@example.com');
    assert.notEqual(signup.body.user.id, 'forged-id');
    assert.equal('password_hash' in signup.body.user, false);
    assert.equal('token_hash' in signup.body, false);

    const fanToken = signup.body.token;
    const fanId = signup.body.user.id;

    // 2. Duplicate email returns 409.
    const dup = await requestJson(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: { name: 'Kiran 2', email: 'kiran@example.com', password: 'FanPassword!2' }
    });
    assert.equal(dup.status, 409);

    // 3. Authenticated /api/auth/me returns safe profile; missing/malformed/invalid tokens return 401.
    const me = await requestJson(baseUrl, '/api/auth/me', { token: fanToken });
    assert.equal(me.status, 200);
    assert.equal(me.headers.get('cache-control'), 'no-store');
    assert.equal(me.body.user.id, fanId);

    for (const badHeaders of [
      {},
      { authorization: 'Token ' + fanToken },
      { authorization: 'Bearer ' },
      { authorization: 'Bearer invalid-token' },
      { authorization: `Bearer ${fanToken} trailing` }
    ]) {
      const res = await requestJson(baseUrl, '/api/auth/me', { headers: badHeaders });
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }

    // 4. Logout revokes current session.
    const logout = await requestJson(baseUrl, '/api/auth/logout', { method: 'POST', token: fanToken });
    assert.equal(logout.status, 200);
    assert.equal(logout.body.ok, true);
    assert.equal((await requestJson(baseUrl, '/api/auth/me', { token: fanToken })).status, 401);
    assert.equal((await requestJson(baseUrl, '/api/auth/logout', { method: 'POST', token: fanToken })).status, 401);

    // 5. Login succeeds with valid credentials and returns generic 401 on invalid credentials.
    const badPass = await requestJson(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'kiran@example.com', password: 'WrongPassword!1' }
    });
    const badEmail = await requestJson(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'nobody@example.com', password: 'WrongPassword!1' }
    });
    assert.equal(badPass.status, 401);
    assert.equal(badEmail.status, 401);
    assert.equal(badPass.body.error, badEmail.body.error);

    const login = await requestJson(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'kiran@example.com', password: 'FanPassword!1' }
    });
    assert.equal(login.status, 200);
    assert.equal(login.headers.get('cache-control'), 'no-store');
    const fanToken2 = login.body.token;

    // 6. Fan cannot access admin endpoints (403).
    assert.equal((await requestJson(baseUrl, '/api/admin/users', { token: fanToken2 })).status, 403);
    assert.equal(
      (await requestJson(baseUrl, `/api/admin/users/${fanId}`, {
        method: 'PATCH',
        token: fanToken2,
        body: { status: 'disabled' }
      })).status,
      403
    );

    // 7. Admin logs in, lists users, and updates fan status.
    const adminLogin = await requestJson(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'admin@example.com', password: 'AdminPassword!1' }
    });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.body.token;

    const usersList = await requestJson(baseUrl, '/api/admin/users', { token: adminToken });
    assert.equal(usersList.status, 200);
    assert.equal(usersList.body.users.length, 2);
    assert.ok(usersList.body.users.every(u => !('password_hash' in u)));

    // Unsupported fields, invalid status, self-disable, and unknown user IDs are rejected.
    assert.equal(
      (await requestJson(baseUrl, `/api/admin/users/${fanId}`, {
        method: 'PATCH',
        token: adminToken,
        body: { role: 'admin' }
      })).status,
      400
    );
    assert.equal(
      (await requestJson(baseUrl, `/api/admin/users/${adminUser.id}`, {
        method: 'PATCH',
        token: adminToken,
        body: { status: 'disabled' }
      })).status,
      400
    );
    assert.equal(
      (await requestJson(baseUrl, '/api/admin/users/nonexistent-id', {
        method: 'PATCH',
        token: adminToken,
        body: { status: 'disabled' }
      })).status,
      404
    );

    // Disabling fan revokes their active session and blocks login.
    const disabled = await requestJson(baseUrl, `/api/admin/users/${fanId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { status: 'disabled' }
    });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.user.status, 'disabled');
    assert.equal((await requestJson(baseUrl, '/api/auth/me', { token: fanToken2 })).status, 401);
    assert.equal(
      (await requestJson(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'kiran@example.com', password: 'FanPassword!1' }
      })).status,
      403
    );

    // Admin re-enables fan account and fan can log in again.
    const reenabled = await requestJson(baseUrl, `/api/admin/users/${fanId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { status: 'active' }
    });
    assert.equal(reenabled.status, 200);
    assert.equal(reenabled.body.user.status, 'active');
    assert.equal(
      (await requestJson(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'kiran@example.com', password: 'FanPassword!1' }
      })).status,
      200
    );

    // 8. Expired session is rejected with 401.
    assert.equal((await requestJson(baseUrl, '/api/auth/me', { token: adminToken })).status, 200);
    nowMs += 61_000;
    assert.equal((await requestJson(baseUrl, '/api/auth/me', { token: adminToken })).status, 401);

    // 9. HTTP edge cases: 405, 400 malformed/non-object JSON, 413 oversized payload.
    assert.equal((await requestJson(baseUrl, '/api/auth/signup', { method: 'GET' })).status, 405);
    assert.equal((await requestJson(baseUrl, '/api/auth/login', { method: 'GET' })).status, 405);
    assert.equal((await requestJson(baseUrl, '/api/auth/logout', { method: 'GET' })).status, 405);
    assert.equal((await requestJson(baseUrl, '/api/auth/me', { method: 'POST' })).status, 405);
    assert.equal((await requestJson(baseUrl, '/api/admin/users', { method: 'POST' })).status, 405);
    assert.equal((await requestJson(baseUrl, `/api/admin/users/${fanId}`, { method: 'GET' })).status, 405);
    assert.equal((await requestJson(baseUrl, '/api/auth/login', { method: 'POST', body: '{bad-json' })).status, 400);
    assert.equal((await requestJson(baseUrl, '/api/auth/login', { method: 'POST', body: [] })).status, 400);
    assert.equal(
      (await requestJson(baseUrl, '/api/auth/signup', { method: 'POST', body: { name: 'a'.repeat(5000) } })).status,
      413
    );

    // 10. Rate-limit enforcement on signup and login returns 429 with Retry-After.
    for (let i = 0; i < 5; i++) {
      await requestJson(baseUrl, '/api/auth/signup', {
        method: 'POST',
        body: { name: 'Bad', email: 'bad', password: 'short' }
      });
    }
    const signupLimited = await requestJson(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: { name: 'Bad', email: 'bad', password: 'short' }
    });
    assert.equal(signupLimited.status, 429);
    assert.ok(Number(signupLimited.headers.get('retry-after')) >= 1);

    for (let i = 0; i < 6; i++) {
      await requestJson(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'nobody@example.com', password: 'WrongPassword!1' }
      });
    }
    const limited = await requestJson(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'nobody@example.com', password: 'WrongPassword!1' }
    });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);

    // 11. Existing application APIs continue working and historical records remain untouched.
    assert.deepEqual((await requestJson(baseUrl, '/api/health')).body, { status: 'ok' });
    assert.equal((await requestJson(baseUrl, '/api/matches')).body.matches[0].id, 'demo');
    assert.equal((await requestJson(baseUrl, '/api/matches/demo/predictions')).status, 200);
    assert.equal((await requestJson(baseUrl, '/api/leaderboard')).body.rankings[0].subject, 'Legacy Fan');
    assert.equal((await requestJson(baseUrl, '/api/matches/demo/chat')).body.messages[0].subject, 'Legacy Fan');
  } finally {
    await new Promise(resolve => server.close(resolve));
    auth.close();
    chat.close();
    predictions.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth routes return 503 when authentication storage is unavailable and login throttles per email', async () => {
  const store = openStore(':memory:');
  const server503 = createMatchServer(store);
  const url503 = await startServer(server503);
  try {
    assert.equal((await requestJson(url503, '/api/auth/signup', { method: 'POST', body: {} })).status, 503);
    assert.equal((await requestJson(url503, '/api/auth/login', { method: 'POST', body: {} })).status, 503);
    assert.equal((await requestJson(url503, '/api/auth/me')).status, 503);
    assert.equal((await requestJson(url503, '/api/admin/users')).status, 503);
  } finally {
    await new Promise(resolve => server503.close(resolve));
    store.close();
  }

  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-email-throttle-'));
  const dbPath = join(dir, 'app.sqlite');
  const s = openStore(dbPath);
  const auth = openAuth(dbPath, { sessionSecret: 'email-throttle-secret-01234' });
  const server = createMatchServer(s, undefined, null, null, null, auth, {
    authLimiter: createRateLimiter({ max: 100, windowMs: 60_000 }),
    loginEmailLimiter: createRateLimiter({ max: 2, windowMs: 60_000 })
  });
  const baseUrl = await startServer(server);
  try {
    await auth.createUser({ name: 'Target', email: 'target@example.com', password: 'Password123!' });
    assert.equal(
      (await requestJson(baseUrl, '/api/auth/login', { method: 'POST', body: { email: 'TARGET@example.com', password: 'wrong' } })).status,
      401
    );
    assert.equal(
      (await requestJson(baseUrl, '/api/auth/login', { method: 'POST', body: { email: 'target@example.com', password: 'wrong' } })).status,
      401
    );
    assert.equal(
      (await requestJson(baseUrl, '/api/auth/login', { method: 'POST', body: { email: ' target@example.com ', password: 'Password123!' } })).status,
      429
    );
  } finally {
    await new Promise(resolve => server.close(resolve));
    auth.close();
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
