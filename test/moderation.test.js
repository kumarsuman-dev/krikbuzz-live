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

test('local moderation is development-only and production remains AI-only and fail-closed', async () => {
  // Explicit local mode works for development without OPENAI_API_KEY.
  const localProd = createModerationService({ isProduction: true, mode: 'local', apiKey: '' });
  await assert.rejects(() => localProd.check('Great shot!'), err => err instanceof ModerationUnavailableError && err.status === 503);

  // Case-insensitive and trimmed explicit opt-in remains available outside production.
  const localDev = createModerationService({ isProduction: false, mode: '  LOCAL  ', apiKey: '' });
  assert.deepEqual(await localDev.check('Nice over!'), { allowed: true, source: 'local-blocklist' });
  assert.equal((await localDev.check('s h i t')).allowed, false);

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
    moderation: createModerationService({ isProduction: false, mode: 'local', apiKey: '' }),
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

test('production OpenAI moderation runs before chat persistence and maps flagged content to HTTP 422', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-ai-mod-'));
  const dbPath = join(dir, 'app.sqlite');
  const store = openStore(dbPath), chat = openChat(dbPath), auth = openAuth(dbPath, { sessionSecret: 'ai-mod-test-secret-0123456789' });
  const server = createMatchServer(store, undefined, null, null, chat, auth, {
    moderation: createModerationService({
      isProduction: true, mode: 'local', apiKey: 'test-key',
      fetcher: async (_url, init) => {
        const body = JSON.parse(init.body);
        const text = body.input ?? body.messages?.[body.messages.length - 1]?.content ?? '';
        const flagged = text.includes('bad phrase');
        return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ flagged }) } }] }) };
      }
    })
  });
  const port = await startServer(server), baseUrl = `http://127.0.0.1:${port}`;
  try {
    const signup = await jsonReq(baseUrl, '/api/auth/signup', { method: 'POST', body: { name: 'Fan', email: 'ai-mod@example.com', password: 'Password123!' } });
    const clean = await jsonReq(baseUrl, '/api/matches/demo/chat', { method: 'POST', token: signup.body.token, body: { text: 'Good cricket!' } });
    assert.equal(clean.status, 201);
    const blocked = await jsonReq(baseUrl, '/api/matches/demo/chat', { method: 'POST', token: signup.body.token, body: { text: 'bad phrase' } });
    assert.equal(blocked.status, 422);
    assert.equal(chat.history('demo').length, 1);
  } finally {
    await new Promise(resolve => server.close(resolve)); chat.close(); auth.close(); store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('moderation logs provider outcomes and failures without message or credential data', async () => {
  const entries = [];
  const logger = { info: line => entries.push(JSON.parse(line)), warn: line => entries.push(JSON.parse(line)) };
  const key = 'private-test-moderation-key';
  const service = createModerationService({
    isProduction: true, apiKey: key, logger,
    fetcher: async (_url, init) => {
      const body = JSON.parse(init.body);
      const text = body.input ?? body.messages?.[body.messages.length - 1]?.content ?? '';
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: JSON.stringify({ flagged: text === 'private message body' }) } }] })
      };
    }
  });
  assert.equal((await service.check('ordinary cricket chat')).allowed, true);
  assert.equal((await service.check('private message body')).allowed, false);

  const timeout = Object.assign(new Error('private transport detail'), { name: 'TimeoutError' });
  const failing = createModerationService({ isProduction: true, apiKey: key, logger, fetcher: async () => { throw timeout; } });
  await assert.rejects(() => failing.check('another private message'), error => error.status === 503);
  const rejected = createModerationService({ isProduction: true, apiKey: key, logger, fetcher: async () => ({ ok: false, status: 502 }) });
  await assert.rejects(() => rejected.check('message remains private'), error => error.status === 503);
  const missing = createModerationService({ isProduction: true, apiKey: '', logger });
  await assert.rejects(() => missing.check('message content is not logged'), error => error.status === 503);

  const output = JSON.stringify(entries);
  assert.match(output, /"event":"provider_result"/);
  assert.match(output, /"outcome":"allowed"/);
  assert.match(output, /"outcome":"blocked"/);
  assert.match(output, /"reason":"timeout"/);
  assert.match(output, /"reason":"http_error","providerStatus":502/);
  assert.match(output, /"reason":"missing_api_key"/);
  assert.doesNotMatch(output, /private-test-moderation-key|private message body|ordinary cricket chat|transport detail|message content is not logged/);
});
