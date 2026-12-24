import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { openTursoStore } from '../src/turso/store.js';
import { openTursoChat } from '../src/turso/chat.js';
import { openTursoAuth } from '../src/turso/auth.js';
import { createMatchServer } from '../src/server.js';
import { attachBallHub } from '../src/ballhub.js';
import { createRateLimiter } from '../src/ratelimit.js';
import { ModerationUnavailableError } from '../src/moderation.js';

function sqliteTursoMock({ failOn = null } = {}) {
  const db = new DatabaseSync(':memory:');
  let gate = Promise.resolve();
  function run(input, positionalArgs) {
    const sql = typeof input === 'string' ? input : input.sql;
    const args = typeof input === 'string' ? positionalArgs ?? [] : input.args ?? [];
    if (failOn && failOn(sql)) throw new Error('injected Turso chat database failure');
    if (/^SELECT\b|^PRAGMA\b/i.test(sql)) {
      return { rows: db.prepare(sql).all(...args), columns: [], columnTypes: [], rowsAffected: 0 };
    }
    const result = db.prepare(sql).run(...args);
    return { rows: [], columns: [], columnTypes: [], rowsAffected: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
  }
  return {
    db,
    async execute(statement, args) { return run(typeof statement === 'string' ? { sql: statement, args } : statement); },
    async batch(statements) { return statements.map(item => run(item)); },
    async transaction() {
      const previous = gate;
      let release;
      gate = new Promise(resolve => { release = resolve; });
      await previous;
      db.exec('BEGIN IMMEDIATE');
      let finished = false;
      return {
        async execute(statement, args) { return run(typeof statement === 'string' ? { sql: statement, args } : statement); },
        async batch(statements) { return statements.map(item => run(item)); },
        async commit() { if (!finished) { db.exec('COMMIT'); finished = true; release(); } },
        async rollback() { if (!finished) { db.exec('ROLLBACK'); finished = true; release(); } },
        close() { if (!finished) { db.exec('ROLLBACK'); finished = true; release(); } }
      };
    },
    async close() { db.close(); }
  };
}

async function setup(options) {
  const client = sqliteTursoMock(options);
  const store = await openTursoStore({ client });
  const sent = [];
  const chat = await openTursoChat({ client, onMessage: message => sent.push(message) });
  return { client, store, chat, sent };
}

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('Turso chat persists messages, returns ordered history, and broadcasts idempotent writes once', async () => {
  const { client, store, chat, sent } = await setup();
  try {
    const first = await chat.append('demo', 'fan', '  Great over  ', new Date('2026-12-22T12:00:00Z'),
      { username: 'Fan One', userId: 'fan', submissionKey: 'client-1' });
    const retry = await chat.append('demo', 'fan', 'Great over', new Date('2026-12-22T12:00:01Z'),
      { username: 'Fan One', userId: 'fan', submissionKey: 'client-1' });
    const second = await chat.append('demo', 'other', 'Nice shot', new Date('2026-12-22T12:00:02Z'), { username: 'Fan Two' });
    assert.equal(first.id, retry.id);
    assert.equal(first.text, 'Great over');
    assert.ok(second.id > first.id);
    assert.deepEqual((await chat.history('demo')).map(message => message.id), [first.id, second.id]);
    assert.deepEqual((await chat.history('another-match')).map(message => message.id), []);
    assert.equal(await chat.latest('demo'), second.id);
    assert.deepEqual(sent.map(message => message.id), [first.id, second.id]);
  } finally { await store.close(); }
});

test('Turso chat database failure does not persist or broadcast', async () => {
  const { client, store, chat, sent } = await setup({ failOn: sql => /^INSERT INTO match_chat/.test(sql) });
  try {
    await assert.rejects(chat.append('demo', 'fan', 'Hello'), /injected Turso chat database failure/);
    assert.equal(client.db.prepare('SELECT COUNT(*) AS count FROM match_chat').get().count, 0);
    assert.equal(sent.length, 0);
  } finally { await store.close(); }
});

test('authenticated Turso chat enforces 5/10s under concurrent requests and moderation fails closed', async () => {
  const { client, store, chat } = await setup();
  const auth = await openTursoAuth({ client, sessionSecret: 'turso-chat-session-secret', isProduction: false });
  const user = await auth.createUser({ name: 'Chat Fan', email: 'chat@example.test', password: 'StrongPassword123!' });
  const { token } = await auth.createSession(user.id);
  let now = 1000;
  const moderation = { async check(text) {
    if (text === 'blocked') return { allowed: false, reason: 'Message rejected by moderation' };
    if (text === 'provider unavailable') throw new ModerationUnavailableError();
    return { allowed: true };
  } };
  const server = createMatchServer(store, undefined, null, null, chat, auth, {
    chatLimiter: createRateLimiter({ max: 5, windowMs: 10_000, now: () => now }), moderation
  });
  const base = await listen(server);
  try {
    const unauthenticated = await fetch(`${base}/api/matches/demo/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hello' })
    });
    assert.equal(unauthenticated.status, 401);
    const send = text => fetch(`${base}/api/matches/demo/chat`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text })
    });
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => send(`normal message ${i}`)));
    assert.equal(results.filter(response => response.status === 201).length, 5);
    assert.equal(results.filter(response => response.status === 429).length, 1);
    assert.equal((await chat.history('demo')).length, 5);
    now += 10_001;
    const blocked = await send('blocked');
    assert.equal(blocked.status, 422);
    assert.equal((await chat.history('demo')).length, 5);
    const unavailable = await send('provider unavailable');
    assert.equal(unavailable.status, 503);
    assert.equal((await chat.history('demo')).length, 5);
    const accepted = await send('after rate window');
    assert.equal(accepted.status, 201);
    assert.equal((await chat.history('demo')).length, 6);
    const secondUser = await auth.createUser({ name: 'Second Fan', email: 'second@example.test', password: 'StrongPassword123!' });
    const secondSession = await auth.createSession(secondUser.id);
    const otherUserMessage = await fetch(`${base}/api/matches/demo/chat`, {
      method: 'POST', headers: { authorization: `Bearer ${secondSession.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Separate user has a separate limit' })
    });
    assert.equal(otherUserMessage.status, 201);
    assert.equal((await chat.history('demo')).length, 7);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await store.close();
  }
});

test('Turso chat WebSocket replay drains concurrent messages in ID order with a separate cursor', { timeout: 10_000 }, async () => {
  const clientDb = sqliteTursoMock();
  const store = await openTursoStore({ client: clientDb });
  let hub;
  const chat = await openTursoChat({ client: clientDb, onMessage: message => hub?.publishChat(message) });
  const server = createServer();
  hub = attachBallHub(server, store, { chat });
  let client;
  try {
    const first = await chat.append('demo', 'one', 'First');
    const second = await chat.append('demo', 'two', 'Second');
    const base = await listen(server);
    client = new WebSocket(base.replace('http:', 'ws:') + '/ws?matchId=demo&since=0&chatSince=0');
    const received = [];
    const all = new Promise((resolve, reject) => {
      client.on('error', reject);
      client.on('message', data => {
        const event = JSON.parse(data.toString());
        received.push(event);
        if (received.filter(item => item.type === 'chat').length === 4) resolve();
      });
    });
    await new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
    await Promise.all([chat.append('demo', 'three', 'Third'), chat.append('demo', 'four', 'Fourth')]);
    await all;
    const chats = received.filter(item => item.type === 'chat').map(item => item.message);
    assert.deepEqual(chats.map(message => message.id), [first.id, second.id, first.id + 2, first.id + 3]);
    assert.ok(chats.every(message => message.match_id === 'demo'));
    assert.equal(store.state('demo').seq, 0, 'chat IDs do not advance the ball sequence');
  } finally {
    client?.terminate(); hub.close();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await store.close();
  }
});

test('Turso chat messages committed while a new subscription resolves latest are replayed once in ID order', { timeout: 10_000 }, async t => {
  const clientDb = sqliteTursoMock();
  const store = await openTursoStore({ client: clientDb });
  let hub;
  const chat = await openTursoChat({ client: clientDb, onMessage: message => hub?.publishChat(message) });
  const originalLatest = chat.latest.bind(chat);
  let startLatest;
  const latestStarted = new Promise(resolve => { startLatest = resolve; });
  let releaseLatest;
  const latestGate = new Promise(resolve => { releaseLatest = resolve; });
  chat.latest = async matchId => {
    startLatest();
    await latestGate;
    return originalLatest(matchId);
  };

  const server = createServer();
  hub = attachBallHub(server, store, { chat });
  let client;
  t.after(async () => {
    releaseLatest();
    client?.terminate();
    hub.close();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await store.close();
  });
  const base = await listen(server);
  client = new WebSocket(base.replace('http:', 'ws:') + '/ws?matchId=demo&since=0');
  const received = [];
  const twoMessages = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for initialization-race messages')), 3000);
    client.on('error', reject);
    client.on('message', data => {
      const event = JSON.parse(data.toString());
      if (event.type !== 'chat') return;
      received.push(event.message);
      if (received.length === 2) { clearTimeout(timer); resolve(); }
    });
  });
  await new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
  await latestStarted;
  const first = await chat.append('demo', 'fan-one', 'First during initialization');
  const second = await chat.append('demo', 'fan-two', 'Second during initialization');
  releaseLatest();
  await twoMessages;
  assert.deepEqual(received.map(message => message.id), [first.id, second.id]);
  assert.equal(new Set(received.map(message => message.id)).size, 2);
});

