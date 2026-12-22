import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/store.js';
import { openAuth } from '../src/auth.js';
import { openScoreArchive } from '../src/scorearchive.js';
import { createMatchServer } from '../src/server.js';
import { createRateLimiter } from '../src/ratelimit.js';

async function start(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function ask(baseUrl, endpoint, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(baseUrl + endpoint, {
    method: 'POST', headers, body: JSON.stringify({ question: 'What is the current score?' })
  });
  return { status: response.status, retryAfter: response.headers.get('retry-after'), body: await response.json() };
}

test('Ask Match applies a separate sliding-window limit per verified user across Ask routes', async () => {
  let time = Date.parse('2026-12-22T12:00:00Z');
  const store = openStore(':memory:');
  const auth = openAuth(':memory:', { sessionSecret: 'ask-limit-test-secret-0123456789' });
  const archive = openScoreArchive(':memory:');
  archive.saveSnapshot({ id: '7', status: 'live', updatedAt: new Date(time).toISOString(), innings: [{ number: 1, team: 'North', runs: 10, wickets: 0, overs: '1.0' }] });
  const tokens = [];
  for (const [name, email] of [['Fan One', 'one@example.test'], ['Fan Two', 'two@example.test']]) {
    const user = await auth.createUser({ name, email, password: 'Password123!' });
    tokens.push(auth.createSession(user.id, new Date(time)).token);
  }
  const limiter = createRateLimiter({ max: 2, windowMs: 1000, now: () => time });
  const server = createMatchServer(store, undefined, null, archive, null, auth, {
    askLimiter: limiter,
    now: () => new Date(time),
    matchAnswer: { answer: async () => ({ answer: 'Grounded score.' }) }
  });
  const baseUrl = await start(server);
  try {
    assert.equal((await ask(baseUrl, '/api/matches/demo/ask', tokens[0])).status, 200);
    assert.equal((await ask(baseUrl, '/api/real/matches/7/ask', tokens[0])).status, 200);
    const blocked = await ask(baseUrl, '/api/matches/demo/ask', tokens[0]);
    assert.equal(blocked.status, 429);
    assert.deepEqual(blocked.body, { error: 'Too many Ask Match requests. Try again later.' });
    assert.equal(blocked.retryAfter, '1');
    assert.equal((await ask(baseUrl, '/api/matches/demo/ask', tokens[1])).status, 200);

    time += 1000;
    assert.equal((await ask(baseUrl, '/api/matches/demo/ask', tokens[0])).status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
    archive.close(); auth.close(); store.close();
  }
});

test('Ask Match falls back to IP limiting when no verified identity exists and leaves other APIs available', async () => {
  let time = 5000;
  const store = openStore(':memory:');
  const server = createMatchServer(store, undefined, null, null, null, null, {
    askLimiter: createRateLimiter({ max: 2, windowMs: 1000, now: () => time }),
    matchAnswer: { answer: async () => ({ answer: 'Stored-data fallback.' }) }
  });
  const baseUrl = await start(server);
  try {
    assert.equal((await ask(baseUrl, '/api/matches/demo/ask')).status, 200);
    assert.equal((await ask(baseUrl, '/api/matches/demo/ask')).status, 200);
    assert.equal((await ask(baseUrl, '/api/matches/demo/ask')).status, 429);
    assert.equal((await fetch(baseUrl + '/api/health')).status, 200);
    assert.equal((await fetch(baseUrl + '/api/matches/demo/balls?since=0')).status, 200);
    time += 1000;
    assert.equal((await ask(baseUrl, '/api/matches/demo/ask')).status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.close();
  }
});
