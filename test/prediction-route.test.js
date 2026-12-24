import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMatch } from '../src/simulator.js';
import { openAuth } from '../src/auth.js';
import { openPredictions } from '../src/predictions.js';
import { openStore } from '../src/store.js';
import { createMatchServer } from '../src/server.js';
import { openScoreArchive } from '../src/scorearchive.js';

async function start(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function post(base, matchId, { token, body }) {
  const response = await fetch(`${base}/api/matches/${encodeURIComponent(matchId)}/predictions`, {
    method: 'POST',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

function insertMatch(path, id) {
  const match = createMatch();
  match.id = id;
  const db = new DatabaseSync(path);
  try { db.prepare('INSERT INTO match_state(id, seq, state) VALUES (?, ?, ?)').run(id, match.seq, JSON.stringify(match)); }
  finally { db.close(); }
  return match;
}

test('authenticated prediction API supports match-specific SQLite submissions and isolated leaderboard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-prediction-route-'));
  const path = join(dir, 'app.sqlite');
  const store = openStore(path);
  const predictions = openPredictions(path);
  const auth = openAuth(path, { sessionSecret: 'match-specific-api-test-secret' });
  const firstId = 'api-prediction-match-alpha';
  const secondId = 'api-prediction-match-beta';
  const first = insertMatch(path, firstId);
  insertMatch(path, secondId);
  const fanA = await auth.createUser({ name: 'Prediction Fan A', email: 'prediction-a@example.test', password: 'Password123!' });
  const fanB = await auth.createUser({ name: 'Prediction Fan B', email: 'prediction-b@example.test', password: 'Password123!' });
  const tokenA = (await auth.createSession(fanA.id)).token;
  const tokenB = (await auth.createSession(fanB.id)).token;
  const server = createMatchServer(store, undefined, predictions, null, null, auth);
  const base = await start(server);

  try {
    assert.equal((await post(base, firstId, { body: { innings: 1, over: 0, bucket: '0-5' } })).status, 401);
    const submitted = await post(base, firstId, {
      token: tokenA,
      body: { innings: 1, over: 0, bucket: '0-5', userId: 'forged-user' }
    });
    assert.equal(submitted.status, 201);
    assert.deepEqual(submitted.body.prediction, { matchId: firstId, innings: 1, over: 0, bucket: '0-5' });
    const [stored] = predictions.overHistory(fanA.id);
    assert.equal(stored.match_id, firstId);
    assert.equal(stored.subject, fanA.id);
    assert.equal(stored.user_id, fanA.id);

    assert.equal((await post(base, firstId, { token: tokenA, body: { innings: 1, over: 0, bucket: '6-10' } })).status, 409);
    assert.equal((await post(base, 'missing-prediction-match', { token: tokenA, body: { innings: 1, over: 0, bucket: '0-5' } })).status, 404);
    assert.equal((await post(base, firstId, { token: tokenB, body: { innings: 0, over: 0, bucket: '0-5' } })).status, 400);
    assert.equal((await post(base, firstId, { token: tokenB, body: { innings: 2, over: 0, bucket: '0-5' } })).status, 409);
    assert.equal((await post(base, firstId, { token: tokenB, body: { innings: 1, over: 0, bucket: 'invalid' } })).status, 400);
    assert.equal((await post(base, firstId, { token: tokenB, body: { innings: 1, over: 20, bucket: '0-5' } })).status, 400);

    predictions.submitOver(secondId, fanB.id, { innings: 1, over: 0, bucket: '11+' }, { userId: fanB.id });
    predictions.scoreOver(firstId, 1, 0, 4);
    predictions.scoreOver(secondId, 1, 0, 12);
    const firstBoard = await fetch(`${base}/api/matches/${firstId}/leaderboard`).then(response => response.json());
    const secondBoard = await fetch(`${base}/api/matches/${secondId}/leaderboard`).then(response => response.json());
    assert.deepEqual(firstBoard.rankings.map(row => [row.subject, row.points]), [[fanA.id, 10]]);
    assert.deepEqual(secondBoard.rankings.map(row => [row.subject, row.points]), [[fanB.id, 10]]);

    const started = { ...first, score: { ...first.score, legalBalls: 1, runs: 1 }, overRuns: 1 };
    const db = new DatabaseSync(path);
    try { db.prepare('UPDATE match_state SET seq = ?, state = ? WHERE id = ?').run(1, JSON.stringify(started), firstId); }
    finally { db.close(); }
    const locked = await post(base, firstId, { token: tokenB, body: { innings: 1, over: 0, bucket: '0-5' } });
    assert.equal(locked.status, 409);
    assert.match(locked.body.error, /locked/i);
  } finally {
    await new Promise(resolve => server.close(resolve));
    auth.close();
    predictions.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provider prediction API returns a documented fail-closed response when polling cannot guarantee lock time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-provider-prediction-route-'));
  const path = join(dir, 'app.sqlite');
  const store = openStore(path), predictions = openPredictions(path), archive = openScoreArchive(path);
  const auth = openAuth(path, { sessionSecret: 'provider-prediction-api-test-secret' });
  const fan = await auth.createUser({ name: 'Provider Fan', email: 'provider-fan@example.test', password: 'Password123!' });
  const token = (await auth.createSession(fan.id)).token;
  const providerId = '90099';
  const balls = [
    { id: '1', innings: 'S1', over: '0.1', totalRuns: 1, batterRuns: 1, legal: true, wicket: false },
    { id: '2', innings: 'S1', over: '0.2', totalRuns: 2, batterRuns: 2, legal: true, wicket: false }
  ];
  archive.observe({ id: providerId, source: 'sportmonks', status: 'live', statusText: 'Live',
    innings: [{ number: 'S1', runs: 3, wickets: 0, overs: '0.2' }], balls });
  const server = createMatchServer(store, undefined, predictions, archive, null, auth);
  const base = await start(server);
  try {
    const response = await post(base, providerId, { token, body: { innings: 1, over: 1, bucket: '0-5' } });
    assert.equal(response.status, 503);
    assert.match(response.body.error, /cannot guarantee the over lock deadline/);
    assert.equal(predictions.overHistory(fan.id).length, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    archive.close(); auth.close(); predictions.close(); store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
