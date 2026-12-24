import { randomBytes, randomUUID } from 'node:crypto';
import { AuthError, hashPassword, hashSessionToken, normalizeEmail, verifyPassword } from '../auth.js';
import { getTursoRow, getTursoRows, withTursoWriteTransaction } from './client.js';
import { migrateTurso } from './migrate.js';

const dummyHash = 'scrypt$16384$8$1$000102030405060708090a0b0c0d0e0f$' + '0'.repeat(128);
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const safeUser = row => row ? ({ id: row.id, name: row.name, email: row.email, role: row.role,
  status: row.status, createdAt: row.created_at, updatedAt: row.updated_at }) : null;

function checkedEmail(email) {
  const normalized = normalizeEmail(email);
  if (!normalized || normalized.length > 254 || !emailPattern.test(normalized)) throw new AuthError('Valid email address is required', 400, 'INVALID_EMAIL');
  return normalized;
}
function checkedName(name) {
  if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(name))
    throw new AuthError('Name must be between 2 and 80 characters', 400, 'INVALID_NAME');
  return name.trim();
}
function mapDuplicate(error) {
  const code = String(error?.extendedCode ?? error?.code ?? '');
  if (/CONSTRAINT.*(UNIQUE|PRIMARYKEY)|UNIQUE/i.test(code) || /UNIQUE constraint failed: users\.email/i.test(String(error?.message ?? '')))
    throw new AuthError('Email is already registered', 409, 'EMAIL_EXISTS');
  throw error;
}

/** Async users/sessions adapter. The caller supplies the shared process Turso client. */
export async function openTursoAuth({ client, sessionSecret = '', sessionTtlMs = 168 * 3600 * 1000,
  isProduction = process.env.NODE_ENV === 'production' } = {}) {
  if (!client) throw new Error('Turso authentication requires the shared Turso client');
  if (typeof sessionSecret !== 'string' || (sessionSecret && sessionSecret.trim().length < 16))
    throw new AuthError('AUTH_SESSION_SECRET must contain at least 16 non-whitespace characters', 500, 'INVALID_SESSION_SECRET');
  if (isProduction && !sessionSecret.trim()) throw new AuthError('AUTH_SESSION_SECRET is required in production', 500, 'MISSING_SESSION_SECRET');
  await migrateTurso(client);

  async function createAccount({ name, email, password }, role, now) {
    const cleanName = checkedName(name), normalizedEmail = checkedEmail(email);
    const passwordHash = await hashPassword(password);
    const stamp = now.toISOString(), id = randomUUID();
    try {
      await client.execute(`INSERT INTO users(id, name, email, password_hash, role, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`, [id, cleanName, normalizedEmail, passwordHash, role, stamp, stamp]);
    } catch (error) { mapDuplicate(error); }
    return safeUser(await getTursoRow(client, 'SELECT * FROM users WHERE id = ?', [id]));
  }

  return {
    backend: 'turso',
    async createUser(input, now = new Date()) { return createAccount(input, 'fan', now); },
    async createUserAndSession(input, now = new Date()) {
      const cleanName = checkedName(input?.name), normalizedEmail = checkedEmail(input?.email);
      const passwordHash = await hashPassword(input?.password);
      const stamp = now.toISOString();
      const account = { id: randomUUID(), name: cleanName, email: normalizedEmail, password_hash: passwordHash,
        role: 'fan', status: 'active', created_at: stamp, updated_at: stamp };
      const token = randomBytes(32).toString('base64url');
      const session = { id: randomUUID(), token_hash: hashSessionToken(token, sessionSecret, isProduction),
        user_id: account.id, expires_at: new Date(now.getTime() + sessionTtlMs).toISOString(),
        revoked_at: null, created_at: stamp };
      if (!Number.isFinite(sessionTtlMs) || sessionTtlMs <= 0) throw new AuthError('Invalid session lifetime', 400, 'INVALID_TTL');
      try {
        await withTursoWriteTransaction(client, async tx => {
          await tx.execute(`INSERT INTO users(id, name, email, password_hash, role, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'fan', 'active', ?, ?)`,
          [account.id, account.name, account.email, account.password_hash, stamp, stamp]);
          await tx.execute(`INSERT INTO sessions(id, token_hash, user_id, expires_at, revoked_at, created_at)
            VALUES (?, ?, ?, ?, NULL, ?)`, [session.id, session.token_hash, session.user_id, session.expires_at, stamp]);
        });
      } catch (error) { mapDuplicate(error); }
      return { user: safeUser(account), token };
    },
    async createAdminUser(input, now = new Date()) { return createAccount(input, 'admin', now); },
    async promoteUserToAdmin(email, now = new Date()) {
      const normalized = checkedEmail(email);
      const result = await client.execute('UPDATE users SET role = ?, updated_at = ? WHERE email = ?', ['admin', now.toISOString(), normalized]);
      if (!result.rowsAffected) throw new AuthError('User not found', 404, 'USER_NOT_FOUND');
      return safeUser(await getTursoRow(client, 'SELECT * FROM users WHERE email = ?', [normalized]));
    },
    async authenticate({ email, password }) {
      const normalized = normalizeEmail(email);
      if (!normalized || typeof password !== 'string' || !password.length) throw new AuthError('Invalid email or password', 401, 'INVALID_CREDENTIALS');
      const user = await getTursoRow(client, 'SELECT * FROM users WHERE email = ?', [normalized]);
      const verified = await verifyPassword(password, user?.password_hash ?? dummyHash);
      if (!user || !verified) throw new AuthError('Invalid email or password', 401, 'INVALID_CREDENTIALS');
      if (user.status !== 'active') throw new AuthError('Account is disabled', 403, 'ACCOUNT_DISABLED');
      return safeUser(user);
    },
    async createSession(userId, now = new Date(), ttlMs = sessionTtlMs) {
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new AuthError('Invalid session lifetime', 400, 'INVALID_TTL');
      const user = await getTursoRow(client, 'SELECT id, status FROM users WHERE id = ?', [userId]);
      if (!user) throw new AuthError('User not found', 404, 'USER_NOT_FOUND');
      if (user.status !== 'active') throw new AuthError('Account is disabled', 403, 'ACCOUNT_DISABLED');
      const token = randomBytes(32).toString('base64url'), tokenHash = hashSessionToken(token, sessionSecret, isProduction);
      const id = randomUUID(), createdAt = now.toISOString(), expiresAt = new Date(now.getTime() + ttlMs).toISOString();
      await client.execute(`INSERT INTO sessions(id, token_hash, user_id, expires_at, revoked_at, created_at)
        VALUES (?, ?, ?, ?, NULL, ?)`, [id, tokenHash, userId, expiresAt, createdAt]);
      return { token, session: { id, userId, expiresAt, revokedAt: null, createdAt } };
    },
    async verifySession(token, now = new Date()) {
      if (typeof token !== 'string' || !token || /\s/.test(token)) return null;
      const tokenHash = hashSessionToken(token, sessionSecret, isProduction);
      const row = await getTursoRow(client, `SELECT s.id AS session_id, s.user_id, s.expires_at, s.revoked_at,
        s.created_at AS session_created_at, u.id, u.name, u.email, u.role, u.status, u.created_at, u.updated_at
        FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`, [tokenHash]);
      if (!row || row.revoked_at !== null || row.status !== 'active') return null;
      const expiry = Date.parse(row.expires_at);
      if (!Number.isFinite(expiry) || expiry <= now.getTime()) return null;
      return { user: safeUser(row), session: { id: row.session_id, userId: row.user_id,
        expiresAt: row.expires_at, revokedAt: row.revoked_at, createdAt: row.session_created_at } };
    },
    async revokeSession(token, now = new Date()) {
      if (typeof token !== 'string' || !token || /\s/.test(token)) return false;
      const hash = hashSessionToken(token, sessionSecret, isProduction);
      return (await client.execute('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL', [now.toISOString(), hash])).rowsAffected > 0;
    },
    async revokeSessionById(id, now = new Date()) {
      if (typeof id !== 'string' || !id) return false;
      return (await client.execute('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [now.toISOString(), id])).rowsAffected > 0;
    },
    async revokeUserSessions(userId, now = new Date()) {
      return (await client.execute('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [now.toISOString(), userId])).rowsAffected;
    },
    async purgeExpiredSessions(now = new Date(), revokedBefore = now) {
      return (await client.execute('DELETE FROM sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)', [now.toISOString(), revokedBefore.toISOString()])).rowsAffected;
    },
    async getUserById(id) { return safeUser(await getTursoRow(client, 'SELECT * FROM users WHERE id = ?', [id])); },
    async listUsers() {
      return (await getTursoRows(client, 'SELECT id, name, email, role, status, created_at, updated_at FROM users ORDER BY created_at DESC, id ASC')).map(safeUser);
    },
    async updateUserStatus(id, status, now = new Date()) {
      if (!['active', 'disabled'].includes(status)) throw new AuthError('Status must be active or disabled', 400, 'INVALID_STATUS');
      const stamp = now.toISOString();
      return withTursoWriteTransaction(client, async tx => {
        const updated = await tx.write('UPDATE users SET status = ?, updated_at = ? WHERE id = ?', [status, stamp, id]);
        if (!updated.rowsAffected) throw new AuthError('User not found', 404, 'USER_NOT_FOUND');
        if (status === 'disabled') await tx.execute('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [stamp, id]);
        return safeUser(await tx.get('SELECT * FROM users WHERE id = ?', [id]));
      });
    },
    async close() { /* The application owns and closes the shared client. */ }
  };
}
