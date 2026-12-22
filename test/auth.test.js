import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthError, bootstrapAdmin, hashPassword, hashSessionToken, openAuth, verifyPassword } from '../src/auth.js';
import { openPredictions } from '../src/predictions.js';
import { openChat } from '../src/chat.js';
import { runAdminCli } from '../src/create-admin.js';

test('scrypt password hashing uses unique salts and verifies in constant time', async () => {
  const hashA = await hashPassword('Correct-Horse-99');
  const hashB = await hashPassword('Correct-Horse-99');
  assert.notEqual(hashA, hashB);
  assert.ok(hashA.startsWith('scrypt$16384$8$1$'));
  assert.equal(await verifyPassword('Correct-Horse-99', hashA), true);
  assert.equal(await verifyPassword('Wrong-Horse-99', hashA), false);
  assert.equal(await verifyPassword('', hashA), false);
  assert.equal(await verifyPassword('x'.repeat(129), hashA), false);
  assert.equal(await verifyPassword('Correct-Horse-99', 'plain-text-hash'), false);
  assert.equal(await verifyPassword('Correct-Horse-99', 'scrypt$16384$8$1$zz$aa'), false);
  // Corrupted or excessive scrypt parameters must return false, never throw.
  const saltHex = '00'.repeat(16);
  const hashHex = '11'.repeat(64);
  assert.equal(await verifyPassword('Correct-Horse-99', `scrypt$131072$8$1$${saltHex}$${hashHex}`), false);
  assert.equal(await verifyPassword('Correct-Horse-99', `scrypt$3000$8$1$${saltHex}$${hashHex}`), false);
  assert.equal(await verifyPassword('Correct-Horse-99', `scrypt$16384$16$1$${saltHex}$${hashHex}`), false);
  assert.equal(await verifyPassword('Correct-Horse-99', `scrypt$16384$8$1$${saltHex}$${'11'.repeat(32)}`), false);
  assert.equal(await verifyPassword('Correct-Horse-99', `scrypt$16384$8$1$${'00'.repeat(8)}$${hashHex}`), false);
  await assert.rejects(() => hashPassword('short'), err => err instanceof AuthError && err.status === 400);
  await assert.rejects(() => hashPassword('        '), err => err instanceof AuthError && err.status === 400);
  await assert.rejects(() => hashPassword('x'.repeat(129)), err => err instanceof AuthError && err.status === 400);
});

test('account creation validates inputs, normalizes email, handles concurrency and omits password hash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-auth-users-'));
  const dbPath = join(dir, 'auth.sqlite');
  let auth = openAuth(dbPath);
  try {
    const user = await auth.createUser({
      name: '  Asha Patel  ',
      email: '  Asha.Patel@Example.COM ',
      password: '  StrongPassword!1  ',
      role: 'admin'
    });
    assert.equal(user.name, 'Asha Patel');
    assert.equal(user.email, 'asha.patel@example.com');
    assert.equal(user.role, 'fan');
    assert.equal(user.status, 'active');
    assert.equal('password_hash' in user, false);
    assert.equal('passwordHash' in user, false);

    // Leading/trailing whitespace in password is preserved, not trimmed.
    const authenticated = await auth.authenticate({ email: 'ASHA.PATEL@example.com', password: '  StrongPassword!1  ' });
    assert.equal(authenticated.id, user.id);
    await assert.rejects(
      () => auth.authenticate({ email: 'asha.patel@example.com', password: 'StrongPassword!1' }),
      err => err instanceof AuthError && err.status === 401
    );

    // Validation boundaries for name and email.
    await assert.rejects(() => auth.createUser({ name: 'A', email: 'a@b.com', password: 'Password123!' }), err => err.status === 400);
    await assert.rejects(() => auth.createUser({ name: 'A\nB', email: 'a@b.com', password: 'Password123!' }), err => err.status === 400);
    await assert.rejects(() => auth.createUser({ name: 'Valid', email: 'bad-email', password: 'Password123!' }), err => err.status === 400);
    await assert.rejects(
      () => auth.createUser({ name: 'Valid', email: `${'a'.repeat(250)}@b.com`, password: 'Password123!' }),
      err => err.status === 400
    );

    await assert.rejects(
      () => auth.createUser({ name: 'Duplicate', email: 'asha.patel@example.com', password: 'StrongPassword!2' }),
      err => err instanceof AuthError && err.status === 409 && err.code === 'EMAIL_EXISTS'
    );

    // Concurrent signup with the same email succeeds once and rejects the race with 409.
    const race = await Promise.allSettled([
      auth.createUser({ name: 'Race One', email: 'race@example.com', password: 'Password123!' }),
      auth.createUser({ name: 'Race Two', email: 'RACE@example.com', password: 'Password123!' })
    ]);
    assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
    const rejected = race.find(r => r.status === 'rejected');
    assert.equal(rejected.reason.status, 409);
    assert.equal(rejected.reason.code, 'EMAIL_EXISTS');

    await assert.rejects(
      () => auth.authenticate({ email: 'missing@example.com', password: 'WrongPassword!1' }),
      err => err instanceof AuthError && err.status === 401
    );

    auth.close();
    auth = openAuth(dbPath);
    assert.equal(auth.getUserById(user.id).email, 'asha.patel@example.com');
    assert.equal(auth.listUsers().length, 2);
  } finally {
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sessions persist hashed tokens, enforce production secret, expire and revoke cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-auth-sessions-'));
  const dbPath = join(dir, 'auth.sqlite');
  const secret = 'test-session-secret-0123456789';

  assert.throws(
    () => openAuth(dbPath, { isProduction: true, sessionSecret: '' }),
    err => err instanceof AuthError && err.code === 'MISSING_SESSION_SECRET'
  );
  assert.throws(
    () => openAuth(dbPath, { isProduction: false, sessionSecret: '                ' }),
    err => err instanceof AuthError && err.code === 'INVALID_SESSION_SECRET'
  );
  assert.throws(
    () => hashSessionToken('abc', '', true),
    err => err instanceof AuthError && err.code === 'MISSING_SESSION_SECRET'
  );

  let auth = openAuth(dbPath, { sessionSecret: secret, sessionTtlMs: 60_000 });
  try {
    const fan = await auth.createUser({ name: 'Ravi', email: 'ravi@example.com', password: 'Password123!' });
    const issuedAt = new Date('2026-12-22T00:00:00.000Z');
    const { token, session } = auth.createSession(fan.id, issuedAt);
    assert.ok(token.length >= 32);
    assert.equal(session.userId, fan.id);

    // Raw token must never be stored in SQLite.
    const rawDb = new DatabaseSync(dbPath);
    const stored = rawDb.prepare('SELECT token_hash FROM sessions WHERE id = ?').get(session.id);
    rawDb.close();
    assert.notEqual(stored.token_hash, token);
    assert.equal(stored.token_hash, hashSessionToken(token, secret));

    // Reopen store to confirm persistence across restarts.
    auth.close();
    auth = openAuth(dbPath, { sessionSecret: secret, sessionTtlMs: 60_000 });

    const beforeExpiry = auth.verifySession(token, new Date('2026-12-22T00:00:59.000Z'));
    assert.equal(beforeExpiry.user.id, fan.id);
    assert.equal(beforeExpiry.user.role, 'fan');
    assert.equal(auth.verifySession(` ${token}`, new Date('2026-12-22T00:00:10.000Z')), null);
    assert.equal(auth.verifySession(`${token} `, new Date('2026-12-22T00:00:10.000Z')), null);
    assert.equal(auth.verifySession(token, new Date('2026-12-22T00:01:00.000Z')), null);

    // Different session secret rejects token.
    const wrongSecretAuth = openAuth(dbPath, { sessionSecret: 'different-secret-0123456789' });
    assert.equal(wrongSecretAuth.verifySession(token, new Date('2026-12-22T00:00:10.000Z')), null);
    wrongSecretAuth.close();

    // Explicit revocation invalidates an otherwise unexpired session.
    const second = auth.createSession(fan.id, issuedAt);
    assert.ok(auth.verifySession(second.token, new Date('2026-12-22T00:00:10.000Z')));
    assert.equal(auth.revokeSession(` ${second.token}`), false);
    assert.equal(auth.revokeSession(second.token, new Date('2026-12-22T00:00:15.000Z')), true);
    assert.equal(auth.revokeSession(second.token, new Date('2026-12-22T00:00:16.000Z')), false);
    assert.equal(auth.verifySession(second.token, new Date('2026-12-22T00:00:20.000Z')), null);

    // Disabling a user revokes active sessions and blocks login/session creation; re-enabling restores login.
    const third = auth.createSession(fan.id, issuedAt);
    assert.ok(auth.verifySession(third.token, new Date('2026-12-22T00:00:20.000Z')));
    const disabled = auth.updateUserStatus(fan.id, 'disabled', new Date('2026-12-22T00:00:25.000Z'));
    assert.equal(disabled.status, 'disabled');
    assert.equal(auth.verifySession(third.token, new Date('2026-12-22T00:00:30.000Z')), null);
    assert.throws(() => auth.createSession(fan.id), err => err instanceof AuthError && err.status === 403);
    await assert.rejects(
      () => auth.authenticate({ email: 'ravi@example.com', password: 'Password123!' }),
      err => err instanceof AuthError && err.status === 403 && err.code === 'ACCOUNT_DISABLED'
    );
    const reenabled = auth.updateUserStatus(fan.id, 'active', new Date('2026-12-22T00:00:31.000Z'));
    assert.equal(reenabled.status, 'active');
    assert.equal((await auth.authenticate({ email: 'ravi@example.com', password: 'Password123!' })).id, fan.id);

    // revokeUserSessions and status validation error paths.
    const fourth = auth.createSession(fan.id, issuedAt);
    assert.equal(auth.revokeUserSessions(fan.id), 1);
    assert.equal(auth.verifySession(fourth.token, new Date('2026-12-22T00:00:35.000Z')), null);
    assert.throws(() => auth.updateUserStatus(fan.id, 'suspended'), err => err.status === 400);
    assert.throws(() => auth.updateUserStatus('missing-id', 'disabled'), err => err.status === 404);
    assert.throws(() => auth.createSession('missing-id'), err => err.status === 404);

    // Purge cleans up expired and revoked sessions.
    const purged = auth.purgeExpiredSessions(new Date('2026-12-22T00:05:00.000Z'));
    assert.equal(purged, 4);

    // Deleting a user cascades to sessions.
    const fifth = auth.createSession(fan.id, issuedAt);
    const checkDb = new DatabaseSync(dbPath);
    checkDb.exec('PRAGMA foreign_keys = ON;');
    checkDb.prepare('DELETE FROM users WHERE id = ?').run(fan.id);
    const remaining = checkDb.prepare('SELECT COUNT(*) AS count FROM sessions WHERE id = ?').get(fifth.session.id).count;
    checkDb.close();
    assert.equal(remaining, 0);
  } finally {
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('local admin CLI provisions and promotes admins safely and preserves existing database tables', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-auth-cli-'));
  const dbPath = join(dir, 'auth.sqlite');
  try {
    // Seed existing historical records before opening auth.
    const predictions = openPredictions(dbPath);
    const chat = openChat(dbPath);
    predictions.create(
      'historical-fan',
      { id: '999', status: 'upcoming', startsAt: '2026-12-30T12:00:00Z', teams: [{ id: 1 }, { id: 2 }] },
      { kind: 'winner', value: 1 },
      new Date('2026-12-20T12:00:00Z')
    );
    chat.append('demo', 'historical-fan', 'Historical message');
    predictions.close();
    chat.close();

    const created = await runAdminCli(
      ['--name', 'Ops Admin', '--email', 'Admin@Example.com'],
      { DATABASE_PATH: dbPath, ADMIN_BOOTSTRAP_PASSWORD: 'AdminPassword!9' }
    );
    assert.equal(created.email, 'admin@example.com');
    assert.equal(created.role, 'admin');

    const auth = openAuth(dbPath);
    const fan = await auth.createUser({ name: 'Fan User', email: 'fan@example.com', password: 'FanPassword!9' });
    assert.equal(fan.role, 'fan');
    auth.close();

    const promoted = await runAdminCli(
      ['--promote', '--email', 'fan@example.com'],
      { DATABASE_PATH: dbPath }
    );
    assert.equal(promoted.role, 'admin');

    // CLI error paths: flag-as-value, missing flags, nonexistent promote target, duplicate admin.
    await assert.rejects(() => runAdminCli(['--email', '--name', 'Ops'], { DATABASE_PATH: dbPath }), /Missing value/);
    await assert.rejects(() => runAdminCli(['--email', 'a@b.com'], { DATABASE_PATH: dbPath }), /--email and --name/);
    await assert.rejects(() => runAdminCli(['--promote', '--email', 'none@b.com'], { DATABASE_PATH: dbPath }), /not found/i);
    await assert.rejects(
      () => runAdminCli(['--name', 'Dup', '--email', 'admin@example.com'], {
        DATABASE_PATH: dbPath,
        ADMIN_BOOTSTRAP_PASSWORD: 'AdminPassword!9'
      }),
      err => err instanceof AuthError && err.status === 409
    );

    // Verify existing historical rows remain intact.
    const verifyPredictions = openPredictions(dbPath);
    const verifyChat = openChat(dbPath);
    assert.equal(verifyPredictions.history('historical-fan').length, 1);
    assert.equal(verifyChat.history('demo')[0].text, 'Historical message');
    verifyPredictions.close();
    verifyChat.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapAdmin is opt-in, validated, idempotent, and never overwrites existing accounts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-bootstrap-admin-'));
  const dbPath = join(dir, 'auth.sqlite');
  const auth = openAuth(dbPath, { sessionSecret: 'bootstrap-test-secret-01234' });
  try {
    // 1. Skipped when unset.
    assert.deepEqual(await bootstrapAdmin(auth, {}), { status: 'skipped' });

    // 2. Requires both email and password together.
    await assert.rejects(
      () => bootstrapAdmin(auth, { ADMIN_BOOTSTRAP_EMAIL: 'boss@example.com' }),
      err => err instanceof AuthError && err.code === 'INVALID_BOOTSTRAP_CONFIG'
    );
    await assert.rejects(
      () => bootstrapAdmin(auth, { ADMIN_BOOTSTRAP_PASSWORD: 'StrongPassword!1' }),
      err => err instanceof AuthError && err.code === 'INVALID_BOOTSTRAP_CONFIG'
    );

    // 3. Rejects invalid password without exposing it in error message.
    const weakPassword = 'tiny';
    await assert.rejects(
      () => bootstrapAdmin(auth, { ADMIN_BOOTSTRAP_EMAIL: 'boss@example.com', ADMIN_BOOTSTRAP_PASSWORD: weakPassword }),
      err => err instanceof AuthError && err.code === 'INVALID_PASSWORD' && !err.message.includes(weakPassword)
    );

    // 4. Creates admin account once.
    const first = await bootstrapAdmin(auth, {
      ADMIN_BOOTSTRAP_EMAIL: 'Boss@Example.com',
      ADMIN_BOOTSTRAP_PASSWORD: 'OriginalAdminPassword!1',
      ADMIN_BOOTSTRAP_NAME: 'Boss Admin'
    });
    assert.equal(first.status, 'created');
    assert.equal(first.email, 'boss@example.com');
    assert.equal(first.role, 'admin');

    // 5. Idempotent on repeat and NEVER overwrites existing admin password.
    const second = await bootstrapAdmin(auth, {
      ADMIN_BOOTSTRAP_EMAIL: 'boss@example.com',
      ADMIN_BOOTSTRAP_PASSWORD: 'DifferentPassword!99'
    });
    assert.equal(second.status, 'exists');
    assert.equal((await auth.authenticate({ email: 'boss@example.com', password: 'OriginalAdminPassword!1' })).role, 'admin');
    await assert.rejects(
      () => auth.authenticate({ email: 'boss@example.com', password: 'DifferentPassword!99' }),
      err => err instanceof AuthError && err.status === 401
    );

    // 6. Existing fan account is left untouched (no password overwrite or role escalation).
    await auth.createUser({ name: 'Existing Fan', email: 'fan@example.com', password: 'FanOriginalPassword!1' });
    const skippedFan = await bootstrapAdmin(auth, {
      ADMIN_BOOTSTRAP_EMAIL: 'fan@example.com',
      ADMIN_BOOTSTRAP_PASSWORD: 'OverwriteAttempt!1'
    });
    assert.equal(skippedFan.status, 'exists');
    assert.equal(skippedFan.role, 'fan');
    assert.equal((await auth.authenticate({ email: 'fan@example.com', password: 'FanOriginalPassword!1' })).role, 'fan');
  } finally {
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
