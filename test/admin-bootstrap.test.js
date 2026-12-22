import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthError, openAuth } from '../src/auth.js';
import { bootstrapAdminFromEnv } from '../src/create-admin.js';

test('bootstrapAdminFromEnv skips when either variable is missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-boot-skip-'));
  const auth = openAuth(join(dir, 'app.sqlite'), { sessionSecret: 'boot-skip-secret-0123456' });
  try {
    assert.equal(await bootstrapAdminFromEnv(auth, {}), null);
    assert.equal(await bootstrapAdminFromEnv(auth, { ADMIN_BOOTSTRAP_EMAIL: 'admin@example.com' }), null);
    assert.equal(await bootstrapAdminFromEnv(auth, { ADMIN_BOOTSTRAP_PASSWORD: 'AdminPassword!1' }), null);
    assert.equal(auth.listUsers().length, 0);
  } finally {
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapAdminFromEnv creates admin idempotently and promotes existing fan without overwriting password', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-boot-idemp-'));
  const auth = openAuth(join(dir, 'app.sqlite'), { sessionSecret: 'boot-idemp-secret-0123456' });
  try {
    // 1. Creates new admin when absent.
    const created = await bootstrapAdminFromEnv(auth, {
      ADMIN_BOOTSTRAP_EMAIL: 'OpsAdmin@Example.com',
      ADMIN_BOOTSTRAP_PASSWORD: 'InitialAdminPass!1',
      ADMIN_BOOTSTRAP_NAME: 'Ops Admin'
    });
    assert.equal(created.email, 'opsadmin@example.com');
    assert.equal(created.role, 'admin');
    assert.equal(created.name, 'Ops Admin');

    // 2. Re-running with a different password preserves the existing admin password.
    const repeated = await bootstrapAdminFromEnv(auth, {
      ADMIN_BOOTSTRAP_EMAIL: 'opsadmin@example.com',
      ADMIN_BOOTSTRAP_PASSWORD: 'DifferentPassword!2'
    });
    assert.equal(repeated.id, created.id);
    assert.equal(repeated.role, 'admin');
    assert.equal(
      (await auth.authenticate({ email: 'opsadmin@example.com', password: 'InitialAdminPass!1' })).id,
      created.id
    );
    await assert.rejects(
      () => auth.authenticate({ email: 'opsadmin@example.com', password: 'DifferentPassword!2' }),
      err => err instanceof AuthError && err.status === 401
    );

    // 3. Existing fan account is promoted to admin without changing its password.
    const fan = await auth.createUser({
      name: 'Existing Fan',
      email: 'fan@example.com',
      password: 'OriginalFanPass!1'
    });
    assert.equal(fan.role, 'fan');
    const promoted = await bootstrapAdminFromEnv(auth, {
      ADMIN_BOOTSTRAP_EMAIL: 'fan@example.com',
      ADMIN_BOOTSTRAP_PASSWORD: 'OtherBootstrapPass!9'
    });
    assert.equal(promoted.id, fan.id);
    assert.equal(promoted.role, 'admin');
    assert.equal(
      (await auth.authenticate({ email: 'fan@example.com', password: 'OriginalFanPass!1' })).id,
      fan.id
    );
  } finally {
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapAdminFromEnv rejects invalid email or weak password without exposing password', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-boot-invalid-'));
  const auth = openAuth(join(dir, 'app.sqlite'), { sessionSecret: 'boot-invalid-secret-0123456' });
  try {
    await assert.rejects(
      () => bootstrapAdminFromEnv(auth, {
        ADMIN_BOOTSTRAP_EMAIL: 'not-an-email',
        ADMIN_BOOTSTRAP_PASSWORD: 'SecretValue!99'
      }),
      err => err instanceof AuthError && err.status === 400 && !err.message.includes('SecretValue!99')
    );
    await assert.rejects(
      () => bootstrapAdminFromEnv(auth, {
        ADMIN_BOOTSTRAP_EMAIL: 'admin@example.com',
        ADMIN_BOOTSTRAP_PASSWORD: 'short'
      }),
      err => err instanceof AuthError && err.status === 400 && !err.message.includes('short')
    );
  } finally {
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
