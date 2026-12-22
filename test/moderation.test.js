import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAuth } from '../src/auth.js';
import { openStore } from '../src/store.js';
import { openChat } from '../src/chat.js';
import { createMatchServer } from '../src/server.js';
import { createRateLimiter } from '../src/ratelimit.js';
import {
  checkLocalBlocklist,
  createModerationService,
  ModerationUnavailableError,
  normalizeModerationText
} from '../src/moderation.js';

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

test('local moderation allows normal cricket messages and blocks direct and obfuscated abuse', () => {
  const allowedMessages = [
    'Hello everyone!',
    'Great shot!',
    'What a classy six by the opener',
    'Pass the ball and good luck',
    'Well played Suman, super asset for the team',
    '200 runs on the board, 1 wicket left!'
  ];
  for (const text of allowedMessages) {
    assert.deepEqual(checkLocalBlocklist(text), { allowed: true, source: 'local-blocklist' }, text);
  }

  const blockedMessages = [
    'You are an asshole',
    'Fucking terrible drop',
    'Kill yourself',
    'go die',
    'f   u   c   k you',
    's.h.i.t bowling',
    'b_i_t_c_h',
    'b-i-t-c-h',
    '$h1t shot',
    '@$$hole',
    'b4stard',
    'k1ll yourself',
    'f\u200Bu\u200Bc\u200Bk',
    'fuuuuuck',
    'assssshole',
    'shiiiit'
  ];
  for (const text of blockedMessages) {
    const verdict = checkLocalBlocklist(text);
    assert.equal(verdict.allowed, false, `Expected blocked: ${text} (normalized: ${normalizeModerationText(text)})`);
    assert.equal(verdict.source, 'local-blocklist');
  }
});

test('MODERATION_MODE=local works explicitly in production while missing or invalid modes fail closed', async () => {
  // Explicit local mode works in production without OPENAI_API_KEY.
  const localProd = createModerationService({ isProduction: true, mode: 'local', apiKey: '' });
  assert.deepEqual(await localProd.check('Great shot!'), { allowed: true, source: 'local-blocklist' });
  assert.equal((await localProd.check('s h i t')).allowed, false);

  // Case-insensitive and trimmed explicit opt-in.
  const localProdUpper = createModerationService({ isProduction: true, mode: '  LOCAL  ', apiKey: '' });
  assert.deepEqual(await localProdUpper.check('Nice over!'), { allowed: true, source: 'local-blocklist' });

  // Missing or invalid MODERATION_MODE values must keep strict production fail-closed (503).
  for (const invalidMode of ['', '   ', 'invalid', 'off', 'none', 'disabled', 'bypass']) {
    const strict = createModerationService({ isProduction: true, mode: invalidMode, apiKey: '' });
    await assert.rejects(
      () => strict.check('Hello team'),
      err => err instanceof ModerationUnavailableError && err.status === 503,
      `Mode "${invalidMode}" must fail closed`
    );
  }
});

test('HTTP chat with MODERATION_MODE=local preserves auth, sender identity, 422 blocking and 5/10s rate limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-local-mod-'));
  const dbPath = join(dir, 'app.sqlite');
  let nowMs = Date.parse('2026-12-22T12:00:00.000Z');
  const now = () => new Date(nowMs);

  const store = openStore(dbPath);
  const chat = openChat(dbPath);
  const auth = openAuth(dbPath, { sessionSecret: 'local-mod-test-secret-0123456' });
  const server = createMatchServer(store, undefined, null, null, chat, auth, {
    chatLimiter: createRateLimiter({ max: 5, windowMs: 10_000, now: () => nowMs }),
    moderation: createModerationService({ isProduction: true, mode: 'local', apiKey: '' }),
    now
  });
  const port = await startServer(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Unauthenticated rejected.
    assert.equal(
      (await jsonReq(baseUrl, '/api/matches/demo/chat', { method: 'POST', body: { text: 'Hello' } })).status,
      401
    );

    const signup = await jsonReq(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: { name: 'Suman', email: 'suman@example.com', password: 'Password123!' }
    });
    const token = signup.body.token;
    const userId = signup.body.user.id;

    // Normal message succeeds with verified sender identity (spoofed fields ignored).
    const ok = await jsonReq(baseUrl, '/api/matches/demo/chat', {
      method: 'POST',
      token,
      body: { text: 'What a shot!', username: 'Impostor', subject: 'fake-id' }
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.message.subject, userId);
    assert.equal(ok.body.message.username, 'Suman');

    // Obfuscated abuse returns 422 and is not persisted.
    const blocked = await jsonReq(baseUrl, '/api/matches/demo/chat', {
      method: 'POST',
      token,
      body: { text: 'You @$$hole' }
    });
    assert.equal(blocked.status, 422);
    assert.equal(chat.history('demo').length, 1);

    // Remaining 3 slots in the 10s window succeed; 6th attempt returns 429.
    for (let i = 1; i <= 3; i++) {
      const r = await jsonReq(baseUrl, '/api/matches/demo/chat', {
        method: 'POST',
        token,
        body: { text: `Cheer ${i}` }
      });
      assert.equal(r.status, 201);
    }
    const throttled = await jsonReq(baseUrl, '/api/matches/demo/chat', {
      method: 'POST',
      token,
      body: { text: 'Too fast' }
    });
    assert.equal(throttled.status, 429);
    assert.equal(chat.history('demo').length, 4);
  } finally {
    await new Promise(resolve => server.close(resolve));
    chat.close();
    auth.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
