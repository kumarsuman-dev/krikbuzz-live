import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../src/store.js';
import { openScoreArchive } from '../src/scorearchive.js';
import { openPredictions } from '../src/predictions.js';
import { openTursoScoreArchive } from '../src/turso/archive.js';
import { createTursoPredictions } from '../src/turso/predictions.js';

function providerFixture(id = '9001', { label = 'S1', balls = [], runs = null, wickets = 0, overs = null, status = 'live' } = {}) {
  const legal = balls.filter(ball => ball.legal).length;
  return { id, source: 'sportmonks', status, statusText: 'In progress',
    innings: [{ number: label, runs: runs ?? balls.reduce((sum, ball) => sum + ball.totalRuns, 0), wickets,
      overs: overs ?? `${Math.floor(legal / 6)}.${legal % 6}` }], balls };
}

const d = (id, totalRuns, { legal = true, wicket = false, innings = 'S1', over = '0.1' } = {}) =>
  ({ id: String(id), innings, over, totalRuns, batterRuns: totalRuns, legal, wicket });

function localTursoClient() {
  const db = new DatabaseSync(':memory:');
  const run = (statement, args = []) => {
    const sql = typeof statement === 'string' ? statement : statement.sql;
    const values = typeof statement === 'string' ? args : statement.args ?? [];
    if (/^(?:SELECT|PRAGMA)\b/i.test(sql)) return { columns: [], rows: db.prepare(sql).all(...values), rowsAffected: 0 };
    const result = db.prepare(sql).run(...values);
    return { columns: [], rows: [], rowsAffected: result.changes, lastInsertRowid: result.lastInsertRowid };
  };
  let lock = Promise.resolve();
  return { db, async execute(statement, args) { return run(statement, args); }, async transaction() {
    const previous = lock; let release; lock = new Promise(resolve => { release = resolve; }); await previous;
    db.exec('BEGIN IMMEDIATE'); let done = false;
    const finish = sql => { if (!done) { db.exec(sql); done = true; release(); } };
    return { execute: run, async commit() { finish('COMMIT'); }, async rollback() { finish('ROLLBACK'); }, close() { finish('ROLLBACK'); } };
  }, close() { db.close(); } };
}

test('provider projection namespaces IDs, normalizes S1, and derives score plus current-over runs', () => {
  const root = mkdtempSync(join(tmpdir(), 'krikbuzz-provider-state-'));
  const path = join(root, 'db.sqlite');
  const store = openStore(path), archive = openScoreArchive(path);
  try {
    const fixture = providerFixture('9001', { balls: [d(1, 2, { over: '0.1' }), d(2, 4, { over: '0.2' })] });
    archive.observe(fixture);
    const state = archive.providerState('9001');
    assert.equal(state.id, 'sportmonks:9001');
    assert.equal(state.providerMatchId, '9001');
    assert.equal(state.available, true);
    assert.equal(state.innings, 1);
    assert.deepEqual(state.score, { runs: 6, wickets: 0, legalBalls: 2 });
    assert.equal(state.overRuns, 6);
    assert.equal(state.seq, 2);
    assert.ok(state.observedAt);
    assert.equal(store.state('demo').id, 'demo');
    archive.observe(providerFixture('9012', { balls: [
      d(1, 3, { over: '1.1' }), d(2, 2, { over: '1.2' })
    ] }));
    assert.equal(archive.providerState('9012').available, true, 'one-based provider labels are normalized');
    assert.equal(archive.providerState('9012').overRuns, 5);
  } finally { archive.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('provider projection accounts for illegal deliveries and refuses incomplete or mismatched data', () => {
  const root = mkdtempSync(join(tmpdir(), 'krikbuzz-provider-legal-'));
  const path = join(root, 'db.sqlite');
  const store = openStore(path), archive = openScoreArchive(path);
  try {
    const mixed = providerFixture('9002', { balls: [
      d(1, 1, { legal: false, over: '0.1' }), d(2, 1, { legal: true, over: '0.1' })
    ] });
    archive.observe(mixed);
    assert.deepEqual(archive.providerState('9002').score, { runs: 2, wickets: 0, legalBalls: 1 });
    assert.equal(archive.providerState('9002').overRuns, 2);

    archive.observe(providerFixture('9003', { balls: [{ id: '1', innings: 'S1', over: '0.1', legal: true, wicket: false }] }));
    assert.equal(archive.providerState('9003'), null, 'incomplete input must not create state');
    archive.observe(providerFixture('9002', { balls: mixed.balls, runs: 99 }));
    assert.equal(archive.providerState('9002').available, false, 'mismatched scorecard invalidates existing projection');
  } finally { archive.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('provider archive and match-state projection roll back together on projection failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'krikbuzz-provider-rollback-'));
  const path = join(root, 'db.sqlite');
  const store = openStore(path), archive = openScoreArchive(path);
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TRIGGER reject_provider_projection BEFORE INSERT ON match_state
      WHEN new.id = 'sportmonks:9004' BEGIN SELECT RAISE(ABORT, 'projection failure'); END`);
    assert.throws(() => archive.observe(providerFixture('9004', { balls: [d(1, 2)] })), /projection failure/);
    assert.equal(archive.snapshot('9004'), null);
    assert.equal(archive.deliveries('9004').length, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM provider_snapshots WHERE fixture_id='9004'").get().n, 0);
  } finally { db.close(); archive.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('SQLite provider predictions resolve namespaced state and remain fail-closed for the polling lock', () => {
  const root = mkdtempSync(join(tmpdir(), 'krikbuzz-provider-prediction-'));
  const path = join(root, 'db.sqlite');
  const store = openStore(path), archive = openScoreArchive(path), predictions = openPredictions(path);
  try {
    archive.observe(providerFixture('9005', { balls: [d(1, 1)] }));
    assert.equal(predictions.matchExists('9005'), true);
    assert.throws(() => predictions.submitOver('9005', 'fan', { innings: 1, over: 1, bucket: '0-5' }), /Provider prediction locking unavailable/);
    assert.equal(predictions.overHistory('fan').length, 0);
    assert.doesNotThrow(() => predictions.submitDemoOver('demo-fan', { innings: 1, over: 0, bucket: '0-5' }));
  } finally { predictions.close(); archive.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('SQLite provider settlement is restart-safe, idempotent, and correction-aware', () => {
  const root = mkdtempSync(join(tmpdir(), 'krikbuzz-provider-settlement-'));
  const path = join(root, 'db.sqlite');
  const store = openStore(path), archive = openScoreArchive(path), predictions = openPredictions(path);
  const db = new DatabaseSync(path);
  try {
    const balls = Array.from({ length: 6 }, (_, i) => d(i + 1, 1, { over: `0.${i + 1}` }));
    archive.observe(providerFixture('9006', { balls, overs: '1.0', runs: 6 }));
    for (const [subject, bucket] of [['exact', '6-10'], ['adjacent', '0-5'], ['incorrect', '11+']])
      db.prepare(`INSERT INTO over_predictions(subject,match_id,innings,over_number,bucket,created_seq,user_id)
        VALUES (?, '9006', 1, 0, ?, 0, ? )`).run(subject, bucket, subject);
    predictions.recoverProvider(archive);
    predictions.recoverProvider(archive);
    assert.deepEqual(['exact', 'adjacent', 'incorrect'].map(subject => predictions.overHistory(subject)[0].points), [10, 3, 3]);
    assert.deepEqual(predictions.leaderboardForMatch('9006').map(row => row.points), [10, 3, 3]);

    const corrected = balls.map(ball => ball.id === '1' ? { ...ball, totalRuns: 7 } : ball);
    const changes = archive.observe(providerFixture('9006', { balls: corrected, overs: '1.0', runs: 6 }));
    assert.equal(changes[0].correction, true);
    predictions.recoverProvider(archive, '9006', changes);
    assert.deepEqual(['exact', 'adjacent', 'incorrect'].map(subject => predictions.overHistory(subject)[0].points), [10, 3, 3]);
    const scorecardCatchup = archive.observe(providerFixture('9006', { balls: corrected, overs: '1.0', runs: 12 }));
    assert.deepEqual(scorecardCatchup, []);
    predictions.recoverProvider(archive, '9006', scorecardCatchup);
    predictions.recoverProvider(archive, '9006', changes);
    assert.deepEqual(['exact', 'adjacent', 'incorrect'].map(subject => predictions.overHistory(subject)[0].points), [3, 0, 10]);
  } finally { db.close(); predictions.close(); archive.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('provider settlement leaves incomplete and abandoned overs pending', () => {
  const root = mkdtempSync(join(tmpdir(), 'krikbuzz-provider-pending-'));
  const path = join(root, 'db.sqlite');
  const store = openStore(path), archive = openScoreArchive(path), predictions = openPredictions(path);
  const db = new DatabaseSync(path);
  try {
    const partial = Array.from({ length: 5 }, (_, i) => d(i + 1, 1, { over: `0.${i + 1}` }));
    archive.observe(providerFixture('9007', { balls: partial, overs: '0.5', runs: 5 }));
    db.prepare(`INSERT INTO over_predictions(subject,match_id,innings,over_number,bucket,created_seq)
      VALUES ('partial','9007',1,0,'0-5',0)`).run();
    predictions.recoverProvider(archive);
    assert.equal(predictions.overHistory('partial')[0].settled_at, null);

    archive.observe({ ...providerFixture('9008', { balls: Array.from({ length: 6 }, (_, i) => d(i + 1, 1, { over: `0.${i + 1}` })),
      overs: '1.0', runs: 6 }), status: 'completed', statusText: 'Abandoned' });
    db.prepare(`INSERT INTO over_predictions(subject,match_id,innings,over_number,bucket,created_seq)
      VALUES ('abandoned','9008',1,0,'0-5',0)`).run();
    predictions.recoverProvider(archive);
    assert.equal(predictions.overHistory('abandoned')[0].settled_at, null);
  } finally { db.close(); predictions.close(); archive.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('Turso provider archive and prediction adapter retain projection and lifecycle parity', async () => {
  const client = localTursoClient();
  const archive = await openTursoScoreArchive({ client });
  const predictions = createTursoPredictions(client, {});
  try {
    const fixture = providerFixture('9010', { balls: Array.from({ length: 6 }, (_, i) => d(i + 1, 1, { over: `0.${i + 1}` })),
      overs: '1.0', runs: 6 });
    await archive.observe(fixture);
    const state = await archive.providerState('9010');
    assert.equal(state.id, 'sportmonks:9010');
    assert.equal(state.available, true);
    assert.equal(state.score.legalBalls, 6);
    assert.equal(await predictions.matchExists('9010'), true);
    await assert.rejects(predictions.submitOver('9010', 'fan', { innings: 1, over: 1, bucket: '0-5' }), /Provider prediction locking unavailable/);
    for (const [subject, bucket] of [['t-exact', '6-10'], ['t-adjacent', '0-5'], ['t-wrong', '11+']])
      await client.execute(`INSERT INTO over_predictions(subject,match_id,innings,over_number,bucket,created_seq,user_id)
        VALUES (?, '9010', 1, 0, ?, 0, ?)`, [subject, bucket, subject]);
    await predictions.recoverProvider(archive);
    await predictions.recoverProvider(archive);
    assert.deepEqual((await Promise.all(['t-exact', 't-adjacent', 't-wrong'].map(async subject =>
      (await predictions.overHistory(subject))[0].points))), [10, 3, 3]);
    const corrected = fixture.balls.map(ball => ball.id === '1' ? { ...ball, totalRuns: 7 } : ball);
    const changes = await archive.observe({ ...fixture, balls: corrected,
      innings: [{ number: 'S1', runs: 6, wickets: 0, overs: '1.0' }] });
    await predictions.recoverProvider(archive, '9010', changes);
    assert.deepEqual((await Promise.all(['t-exact', 't-adjacent', 't-wrong'].map(async subject =>
      (await predictions.overHistory(subject))[0].points))), [10, 3, 3]);
    const scorecardCatchup = await archive.observe({ ...fixture, balls: corrected,
      innings: [{ number: 'S1', runs: 12, wickets: 0, overs: '1.0' }] });
    assert.deepEqual(scorecardCatchup, []);
    await predictions.recoverProvider(archive, '9010', scorecardCatchup);
    await predictions.recoverProvider(archive, '9010', changes);
    assert.deepEqual((await Promise.all(['t-exact', 't-adjacent', 't-wrong'].map(async subject =>
      (await predictions.overHistory(subject))[0].points))), [3, 0, 10]);
    await archive.markProviderStale('9010', '2026-12-22T12:00:00.000Z');
    assert.equal((await archive.providerState('9010')).stale, true);
    await assert.rejects(predictions.submitOver('9010', 'late-provider-fan',
      { innings: 1, over: 1, bucket: '0-5' }), /incomplete or stale/);
  } finally { await archive.close(); await predictions.close(); await client.close(); }
});

test('Turso archive projection failure rolls delivery, snapshot, and state back together', async () => {
  const client = localTursoClient();
  const archive = await openTursoScoreArchive({ client });
  try {
    client.db.exec(`CREATE TRIGGER reject_provider_projection BEFORE INSERT ON match_state
      WHEN new.id = 'sportmonks:9011' BEGIN SELECT RAISE(ABORT, 'projection failure'); END`);
    await assert.rejects(archive.observe(providerFixture('9011', { balls: [d(1, 2)] })), /projection failure/);
    assert.equal(archive.snapshot('9011'), null);
    assert.equal(archive.deliveries('9011').length, 0);
    assert.equal(client.db.prepare("SELECT COUNT(*) AS n FROM provider_snapshots WHERE fixture_id='9011'").get().n, 0);
    assert.equal(client.db.prepare("SELECT COUNT(*) AS n FROM provider_deliveries WHERE fixture_id='sportmonks:9011'").get().n, 0);
  } finally { await archive.close(); await client.close(); }
});
