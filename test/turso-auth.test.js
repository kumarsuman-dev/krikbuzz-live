import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openTursoAuth } from '../src/turso/auth.js';
import { requireAuth, requireRole } from '../src/authmiddleware.js';

function testClient({ failVerify = false, failOn = null } = {}) {
  const db = new DatabaseSync(':memory:');
  let gate = Promise.resolve();
  const exec = (stmt, args) => {
    const sql = typeof stmt === 'string' ? stmt : stmt.sql;
    const values = typeof stmt === 'string' ? args ?? [] : stmt.args ?? [];
    if (failOn?.(sql, values)) throw new Error('injected Turso authentication write failure');
    if (failVerify && /FROM sessions s JOIN users u/.test(sql)) throw new Error('test database unavailable');
    if (/^(?:SELECT|PRAGMA)\b/i.test(sql)) return { rows: db.prepare(sql).all(...values), rowsAffected: 0 };
    const result = db.prepare(sql).run(...values);
    return { rows: [], rowsAffected: result.changes, lastInsertRowid: result.lastInsertRowid };
  };
  return {
    async execute(stmt, args) { return exec(stmt, args); },
    async batch(stmts) { return stmts.map(stmt => exec(stmt)); },
    async transaction() {
      const prev = gate;
      let release;
      gate = new Promise(resolve => { release = resolve; });
      await prev;
      db.exec('BEGIN IMMEDIATE');
      let closed = false;
      const finish = sql => { if (!closed) { db.exec(sql); closed = true; release(); } };
      return { execute: exec, async commit() { finish('COMMIT'); }, async rollback() { finish('ROLLBACK'); }, close() { finish('ROLLBACK'); } };
    },
    close() { db.close(); }
  };
}

test('Turso auth signup/login preserve fan role, hashed sessions, and Bearer role authorization', async () => {
  const client = testClient();
  const auth = await openTursoAuth({ client, sessionSecret: 'turso-auth-test-secret-012345' });
  try {
    const user = await auth.createUser({ name: 'Fan User', email: 'FAN@example.com', password: 'Password123!' });
    assert.equal(user.role, 'fan');
    assert.equal(user.email, 'fan@example.com');
    const account = (await client.execute('SELECT password_hash FROM users WHERE id = ?', [user.id])).rows[0];
    assert.notEqual(account.password_hash, 'Password123!');
    await assert.rejects(auth.authenticate({ email: user.email, password: 'wrong-password' }), error => error.code === 'INVALID_CREDENTIALS');
    await assert.rejects(auth.authenticate({ email: 'unknown@example.com', password: 'Password123!' }), error => error.code === 'INVALID_CREDENTIALS');
    const signedIn = await auth.authenticate({ email: user.email.toUpperCase(), password: 'Password123!' });
    const { token, session } = await auth.createSession(signedIn.id);
    const stored = (await client.execute('SELECT token_hash FROM sessions WHERE id = ?', [session.id])).rows[0];
    assert.notEqual(stored.token_hash, token);
    const request = { headers: { authorization: `Bearer ${token}` } };
    assert.equal((await requireAuth(request, auth)).user.id, user.id);
    await assert.rejects(requireRole('admin')(request, auth), error => error.status === 403);
    assert.equal(await auth.revokeSessionById(session.id), true);
    assert.equal(await auth.verifySession(token), null);
  } finally { await auth.close(); await client.close(); }
});

test('concurrent Turso signup attempts cannot create duplicate normalized emails', async () => {
  const client = testClient();
  const auth = await openTursoAuth({ client, sessionSecret: 'turso-race-test-secret-0123456' });
  try {
    const results = await Promise.allSettled([
      auth.createUser({ name: 'First Fan', email: 'same@example.com', password: 'Password123!' }),
      auth.createUser({ name: 'Other Fan', email: 'SAME@example.com', password: 'Password456!' })
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter(result => result.status === 'rejected' && result.reason.code === 'EMAIL_EXISTS').length, 1);
    assert.equal((await auth.listUsers()).length, 1);
  } finally { await auth.close(); await client.close(); }
});

test('Turso signup rolls back the new account when initial session insertion fails', async () => {
  const client = testClient({ failOn: sql => /^INSERT INTO sessions/.test(sql) });
  const auth = await openTursoAuth({ client, sessionSecret: 'turso-atomic-signup-test-secret' });
  try {
    await assert.rejects(auth.createUserAndSession({
      name: 'Atomic Fan', email: 'atomic@example.com', password: 'Password123!'
    }), /injected Turso authentication write failure/);
    assert.equal((await auth.listUsers()).length, 0);
    assert.equal((await client.execute('SELECT COUNT(*) AS count FROM sessions')).rows[0].count, 0);
  } finally { await auth.close(); await client.close(); }
});

test('Turso createUserAndSession commits a fan account and opaque session together', async () => {
  const client = testClient();
  const auth = await openTursoAuth({ client, sessionSecret: 'turso-atomic-success-test-secret' });
  try {
    const created = await auth.createUserAndSession({
      name: 'Atomic Fan', email: 'atomic-success@example.com', password: 'Password123!'
    });
    assert.equal(created.user.role, 'fan');
    assert.equal((await auth.verifySession(created.token))?.user.id, created.user.id);
    assert.equal((await auth.listUsers()).length, 1);
    assert.equal((await client.execute('SELECT COUNT(*) AS count FROM sessions')).rows[0].count, 1);
  } finally { await auth.close(); await client.close(); }
});

test('Turso session expiry, revocation, account disable and admin promotion are enforced', async () => {
  const client = testClient();
  const auth = await openTursoAuth({ client, sessionSecret: 'turso-expiry-test-secret-0123456' });
  try {
    const user = await auth.createUser({ name: 'Fan User', email: 'fan@example.com', password: 'Password123!' });
    const now = new Date('2026-12-22T00:00:00.000Z');
    const { token } = await auth.createSession(user.id, now, 1000);
    assert.equal((await auth.verifySession(token, new Date(now.getTime() + 999)))?.user.id, user.id);
    assert.equal(await auth.verifySession(token, new Date(now.getTime() + 1000)), null);
    const promoted = await auth.promoteUserToAdmin(user.email, now);
    assert.equal(promoted.role, 'admin');
    const adminSession = await auth.createSession(user.id, now);
    assert.equal((await requireRole('admin')({ headers: { authorization: `Bearer ${adminSession.token}` } }, auth, now)).user.role, 'admin');
    const disabled = await auth.updateUserStatus(user.id, 'disabled', now);
    assert.equal(disabled.status, 'disabled');
    assert.equal(await auth.verifySession(adminSession.token, now), null);
  } finally { await auth.close(); await client.close(); }
});

test('Turso auth database failures reject rather than authenticate or authorize', async () => {
  const client = testClient({ failVerify: true });
  const auth = await openTursoAuth({ client, sessionSecret: 'turso-failure-test-secret-012345' });
  try {
    await assert.rejects(requireAuth({ headers: { authorization: 'Bearer some-token' } }, auth), /database unavailable/);
  } finally { await auth.close(); await client.close(); }
});
