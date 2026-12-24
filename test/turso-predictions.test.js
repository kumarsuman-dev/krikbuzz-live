import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openTursoStore } from '../src/turso/store.js';
import { createTursoPredictions } from '../src/turso/predictions.js';
import { openTursoAuth } from '../src/turso/auth.js';
import { createMatchServer } from '../src/server.js';

function sqliteTursoMock({ failOn = null } = {}) {
  const db = new DatabaseSync(':memory:');
  let gate = Promise.resolve();
  function run(input, positionalArgs) {
    const sql = typeof input === 'string' ? input : input.sql;
    const args = typeof input === 'string' ? positionalArgs ?? [] : input.args ?? [];
    if (failOn && failOn(sql)) throw new Error('injected Turso database failure');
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
  return { client, store, predictions: createTursoPredictions(client, store) };
}

async function seedMatch(client, store, id) {
  const match = { ...structuredClone(store.state('demo')), id };
  await client.execute('INSERT INTO match_state(id, seq, state) VALUES (?, ?, ?)', [id, match.seq, JSON.stringify(match)]);
  return match;
}

test('Turso over predictions validate, persist and prevent concurrent duplicates', async () => {
  const { client, store, predictions } = await setup();
  try {
    const submits = await Promise.allSettled([
      predictions.submitDemoOver('fan-1', { innings: 1, over: 0, bucket: '6-10' }, { userId: 'fan-1' }),
      predictions.submitDemoOver('fan-1', { innings: 1, over: 0, bucket: '0-5' }, { userId: 'fan-1' })
    ]);
    assert.equal(submits.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(submits.filter(result => result.status === 'rejected' && /already submitted/.test(result.reason.message)).length, 1);
    assert.equal((await predictions.overHistory('fan-1')).length, 1);
    for (const invalid of [
      { innings: 0, over: 0, bucket: '0-5' }, { innings: 1, over: -1, bucket: '0-5' },
      { innings: 1, over: 20, bucket: '0-5' }, { innings: 1, over: 0, bucket: 'outside' }
    ]) await assert.rejects(predictions.submitDemoOver('fan-2', invalid), /Invalid over prediction/);
    await assert.rejects(predictions.submitDemoOver('', { innings: 1, over: 0, bucket: '0-5' }), /Invalid over prediction/);
    assert.equal(client.db.prepare('SELECT COUNT(*) AS count FROM over_predictions').get().count, 1);
  } finally { await store.close(); }
});

test('Turso over predictions lock once the target over starts', async () => {
  const { store, predictions } = await setup();
  try {
    await predictions.submitDemoOver('early', { innings: 1, over: 0, bucket: '0-5' });
    await store.advance(() => 0.5);
    await assert.rejects(predictions.submitDemoOver('late-current', { innings: 1, over: 0, bucket: '0-5' }), /Over locked/);
    await predictions.submitDemoOver('next-over', { innings: 1, over: 1, bucket: '11+' });
    assert.equal((await predictions.overHistory('next-over')).length, 1);
  } finally { await store.close(); }
});

test('Turso accepts the next over before play and rejects an over more than one ahead', async () => {
  const { store, predictions } = await setup();
  try {
    await predictions.submitDemoOver('next-over', { innings: 1, over: 1, bucket: '6-10' });
    await assert.rejects(
      predictions.submitDemoOver('too-far-ahead', { innings: 1, over: 3, bucket: '0-5' }),
      /Over locked/
    );
    assert.equal((await predictions.overHistory('next-over')).length, 1);
    assert.equal((await predictions.overHistory('too-far-ahead')).length, 0);
  } finally { await store.close(); }
});

test('Turso submits against a unique match, associates the user, and enforces match/innings/over rules', async () => {
  const { client, store, predictions } = await setup();
  try {
    const match = await seedMatch(client, store, 'prediction-fixture-turso');
    await predictions.submitOver(match.id, 'fixture-fan', { innings: 1, over: 1, bucket: '6-10' }, { userId: 'fixture-user-id' });
    const [saved] = await predictions.overHistory('fixture-fan');
    assert.equal(saved.match_id, match.id);
    assert.equal(saved.user_id, 'fixture-user-id');
    await assert.rejects(predictions.submitOver(match.id, 'fixture-fan', { innings: 1, over: 1, bucket: '0-5' }), /already submitted/);
    await assert.rejects(predictions.submitOver('missing-fixture', 'other', { innings: 1, over: 0, bucket: '0-5' }), /Match unavailable/);
    const mismatched = { ...match, id: 'different-fixture' };
    await client.execute('UPDATE match_state SET state = ? WHERE id = ?', [JSON.stringify(mismatched), match.id]);
    await assert.rejects(predictions.submitOver(match.id, 'other', { innings: 1, over: 0, bucket: '0-5' }), /Match unavailable/);
    await client.execute('UPDATE match_state SET state = ? WHERE id = ?', [JSON.stringify(match), match.id]);
    await assert.rejects(predictions.submitOver(match.id, 'other', { innings: 0, over: 0, bucket: '0-5' }), /Invalid over prediction/);
    await assert.rejects(predictions.submitOver(match.id, 'other', { innings: 2, over: 0, bucket: '0-5' }), /Over locked/);
    await assert.rejects(predictions.submitOver(match.id, 'other', { innings: 1, over: 20, bucket: '0-5' }), /Invalid over prediction/);
    await assert.rejects(predictions.submitOver(match.id, 'other', { innings: 1, over: 0, bucket: 'wide' }), /Invalid over prediction/);

    const started = { ...match, score: { ...match.score, legalBalls: 1 }, overRuns: 1 };
    await client.execute('UPDATE match_state SET seq = ?, state = ? WHERE id = ?', [started.seq, JSON.stringify(started), match.id]);
    await assert.rejects(predictions.submitOver(match.id, 'late-fan', { innings: 1, over: 0, bucket: '0-5' }), /Over locked/);
    await predictions.submitOver(match.id, 'next-fan', { innings: 1, over: 1, bucket: '11+' });
    const [next] = await predictions.overHistory('next-fan');
    assert.equal(next.match_id, match.id);
  } finally { await store.close(); }
});

test('Turso scoring is 10/3/0, idempotent, and leaderboard is match-scoped', async () => {
  const { client, store, predictions } = await setup();
  try {
    for (const [id, name] of [['u1', 'Fan One'], ['u2', 'Fan Two'], ['u3', 'Fan Three'], ['u4', 'Fan Four']]) {
      await client.execute(`INSERT INTO users(id, name, email, password_hash, role, status, created_at, updated_at)
        VALUES (?, ?, ?, 'hash', 'fan', 'active', '2026-01-01', '2026-01-01')`, [id, name, `${id}@example.test`]);
    }
    for (const [id, bucket] of [['u1', '0-5'], ['u2', '6-10'], ['u3', '11+'], ['u4', '0-5']]) {
      await predictions.submitDemoOver(id, { innings: 1, over: 0, bucket }, { userId: id });
    }
    const settledAt = '2026-12-22T12:00:00.000Z';
    await client.execute(`INSERT INTO fan_predictions(subject, fixture_id, kind, innings, value, deadline, created_at,
      settled_at, points, user_id) VALUES ('u1','other-match','winner',0,'A','2026-01-01',?, ?, 100, 'u1')`, [settledAt, settledAt]);
    assert.equal(await predictions.scoreOver('demo', 1, 0, 4), 4);
    assert.equal(await predictions.scoreOver('demo', 1, 0, 12), 0);
    assert.deepEqual(await Promise.all(['u1', 'u2', 'u3', 'u4'].map(async id => {
      const [row] = await predictions.overHistory(id);
      assert.ok(row.settled_at);
      return row.points;
    })), [10, 3, 0, 10]);
    const demo = await predictions.leaderboardForMatch('demo');
    assert.deepEqual(demo.map(row => [row.subject, row.points, row.rank]), [['u1', 10, 1], ['u4', 10, 1], ['u2', 3, 3], ['u3', 0, 4]]);
    assert.equal(demo[0].displayName, 'Fan One');
    const other = await predictions.leaderboardForMatch('other-match');
    assert.deepEqual(other.map(row => [row.subject, row.points]), [['u1', 100]]);
    assert.equal((await predictions.leaderboard()).length, 4);
  } finally { await store.close(); }
});

test('Turso unique-match settlement is idempotent and leaderboard remains isolated', async () => {
  const { client, store, predictions } = await setup();
  try {
    const first = await seedMatch(client, store, 'prediction-fixture-alpha');
    const second = await seedMatch(client, store, 'prediction-fixture-beta');
    for (const [fan, bucket] of [['alpha-exact', '0-5'], ['alpha-adjacent', '6-10'], ['alpha-incorrect', '11+']])
      await predictions.submitOver(first.id, fan, { innings: 1, over: 0, bucket }, { userId: fan });
    await predictions.submitOver(second.id, 'beta-fan', { innings: 1, over: 0, bucket: '6-10' }, { userId: 'beta-fan' });
    assert.equal(await predictions.scoreOver(first.id, 1, 0, 4), 3);
    assert.equal(await predictions.scoreOver(first.id, 1, 0, 20), 0);
    assert.equal(await predictions.scoreOver(second.id, 1, 0, 8), 1);
    assert.deepEqual(await Promise.all(['alpha-exact', 'alpha-adjacent', 'alpha-incorrect'].map(async fan => {
      const [row] = await predictions.overHistory(fan);
      return row.points;
    })), [10, 3, 0]);
    assert.deepEqual((await predictions.leaderboardForMatch(first.id)).map(row => [row.subject, row.points]), [
      ['alpha-exact', 10], ['alpha-adjacent', 3], ['alpha-incorrect', 0]
    ]);
    assert.deepEqual((await predictions.leaderboardForMatch(second.id)).map(row => [row.subject, row.points]), [['beta-fan', 10]]);
  } finally { await store.close(); }
});

test('Turso database failures reject prediction operations without creating rows', async () => {
  const { client, store, predictions } = await setup({ failOn: sql => /^INSERT INTO over_predictions/.test(sql) });
  try {
    await assert.rejects(predictions.submitDemoOver('fan', { innings: 1, over: 0, bucket: '0-5' }), /injected Turso database failure/);
    assert.equal(client.db.prepare('SELECT COUNT(*) AS count FROM over_predictions').get().count, 0);
  } finally { await store.close(); }
});

test('HTTP prediction routes await Turso, require verified identity, and return match-scoped results', async () => {
  const { client, store, predictions } = await setup();
  const auth = await openTursoAuth({ client, sessionSecret: 'step8-test-session-secret', isProduction: false });
  const user = await auth.createUser({ name: 'Verified Fan', email: 'fan@example.test', password: 'StrongPassword123!' });
  const { token } = await auth.createSession(user.id);
  const server = createMatchServer(store, undefined, predictions, null, null, auth);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const unauthorized = await fetch(`${base}/api/matches/demo/predictions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '0-5', userId: 'forged-id' })
    });
    assert.equal(unauthorized.status, 401);
    const missingMatch = await fetch(`${base}/api/matches/missing/predictions`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '0-5' })
    });
    assert.equal(missingMatch.status, 404);
    const submitted = await fetch(`${base}/api/matches/demo/predictions`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '0-5', userId: 'forged-id' })
    });
    assert.equal(submitted.status, 201);
    const tooFarAhead = await fetch(`${base}/api/matches/demo/predictions`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 3, bucket: '6-10' })
    });
    assert.equal(tooFarAhead.status, 409);
    assert.match((await tooFarAhead.json()).error, /locked/);
    const duplicate = await fetch(`${base}/api/matches/demo/predictions`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '6-10' })
    });
    assert.equal(duplicate.status, 409);
    await predictions.scoreOver('demo', 1, 0, 3);
    const history = await fetch(`${base}/api/predictions/me`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await history.json()).overPredictions[0].subject, user.id);
    const leaderboard = await fetch(`${base}/api/matches/demo/leaderboard`);
    assert.equal((await leaderboard.json()).rankings[0].subject, user.id);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await store.close();
  }
});

test('Turso HTTP predictions support authenticated non-demo matches with isolated leaderboards', async () => {
  const { client, store, predictions } = await setup();
  const auth = await openTursoAuth({ client, sessionSecret: 'step8-non-demo-api-secret', isProduction: false });
  const firstId = 'turso-api-prediction-alpha';
  const secondId = 'turso-api-prediction-beta';
  await seedMatch(client, store, firstId);
  await seedMatch(client, store, secondId);
  const fanA = await auth.createUser({ name: 'Turso Fan A', email: 'turso-a@example.test', password: 'Password123!' });
  const fanB = await auth.createUser({ name: 'Turso Fan B', email: 'turso-b@example.test', password: 'Password123!' });
  const tokenA = (await auth.createSession(fanA.id)).token;
  const tokenB = (await auth.createSession(fanB.id)).token;
  const server = createMatchServer(store, undefined, predictions, null, null, auth);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function submit(matchId, token, body) {
    const response = await fetch(`${base}/api/matches/${matchId}/predictions`, {
      method: 'POST', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  }
  try {
    assert.equal((await submit(firstId, null, { innings: 1, over: 0, bucket: '0-5' })).status, 401);
    const accepted = await submit(firstId, tokenA, { innings: 1, over: 0, bucket: '0-5', userId: 'spoofed-user' });
    assert.equal(accepted.status, 201);
    assert.equal(accepted.body.prediction.matchId, firstId);
    const [saved] = await predictions.overHistory(fanA.id);
    assert.equal(saved.match_id, firstId);
    assert.equal(saved.subject, fanA.id);
    assert.equal(saved.user_id, fanA.id);
    assert.equal((await submit(firstId, tokenA, { innings: 1, over: 0, bucket: '6-10' })).status, 409);
    assert.equal((await submit(`missing-${firstId}`, tokenA, { innings: 1, over: 0, bucket: '0-5' })).status, 404);
    assert.equal((await submit(firstId, tokenB, { innings: 0, over: 0, bucket: '0-5' })).status, 400);
    assert.equal((await submit(firstId, tokenB, { innings: 2, over: 0, bucket: '0-5' })).status, 409);
    assert.equal((await submit(firstId, tokenB, { innings: 1, over: 0, bucket: 'bad' })).status, 400);
    assert.equal((await submit(firstId, tokenB, { innings: 1, over: 20, bucket: '0-5' })).status, 400);

    await submit(secondId, tokenB, { innings: 1, over: 0, bucket: '11+' });
    assert.equal(await predictions.scoreOver(firstId, 1, 0, 4), 1);
    assert.equal(await predictions.scoreOver(secondId, 1, 0, 12), 1);
    const boardA = await fetch(`${base}/api/matches/${firstId}/leaderboard`).then(response => response.json());
    const boardB = await fetch(`${base}/api/matches/${secondId}/leaderboard`).then(response => response.json());
    assert.deepEqual(boardA.rankings.map(row => [row.subject, row.points]), [[fanA.id, 10]]);
    assert.deepEqual(boardB.rankings.map(row => [row.subject, row.points]), [[fanB.id, 10]]);

    const match = JSON.parse((await getMatchStateForTest(client, firstId)).state);
    match.seq = 1;
    match.score.legalBalls = 1;
    match.score.runs = 1;
    match.overRuns = 1;
    await client.execute('UPDATE match_state SET seq = ?, state = ? WHERE id = ?', [match.seq, JSON.stringify(match), firstId]);
    const locked = await submit(firstId, tokenB, { innings: 1, over: 0, bucket: '0-5' });
    assert.equal(locked.status, 409);
    assert.match(locked.body.error, /locked/i);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await store.close();
  }
});

async function getMatchStateForTest(client, id) {
  const result = await client.execute('SELECT state FROM match_state WHERE id = ?', [id]);
  return result.rows[0] ?? null;
}

