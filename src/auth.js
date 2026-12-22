import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SALT_BYTES = 16;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Precomputed valid scrypt hash used to equalize work when a login email does not exist.
const DUMMY_PASSWORD_HASH =
  'scrypt$16384$8$1$000102030405060708090a0b0c0d0e0f$' +
  '0000000000000000000000000000000000000000000000000000000000000000' +
  '0000000000000000000000000000000000000000000000000000000000000000';

/** Error with HTTP status and machine-readable code for authentication workflows. */
export class AuthError extends Error {
  constructor(message, status = 400, code = 'AUTH_ERROR') {
    super(message);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
  }
}

function scryptAsync(password, salt, keylen, options) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });
}

/** Normalize an email address for case-insensitive lookup and uniqueness. */
export function normalizeEmail(email) {
  if (typeof email !== 'string') return '';
  return email.trim().toLowerCase();
}

function validateName(name) {
  if (typeof name !== 'string') {
    throw new AuthError('Name must be between 2 and 80 characters', 400, 'INVALID_NAME');
  }
  const trimmed = name.trim();
  if (trimmed.length < 2 || trimmed.length > 80 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new AuthError('Name must be between 2 and 80 characters', 400, 'INVALID_NAME');
  }
  return trimmed;
}

function validateEmail(email) {
  const normalized = normalizeEmail(email);
  if (!normalized || normalized.length > 254 || !EMAIL_PATTERN.test(normalized)) {
    throw new AuthError('Valid email address is required', 400, 'INVALID_EMAIL');
  }
  return normalized;
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128 || !password.trim()) {
    throw new AuthError('Password must be between 8 and 128 characters', 400, 'INVALID_PASSWORD');
  }
  return password;
}

/** Hash a password with a per-user random salt using memory-hard scrypt. */
export async function hashPassword(password) {
  validatePassword(password);
  const salt = randomBytes(SALT_BYTES);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/** Verify a password against a stored scrypt hash in constant time. */
export async function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || !password.length || password.length > 128 || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const hashHex = parts[5];
  if (
    !Number.isInteger(N) || N < 1024 || N > 32768 || (N & (N - 1)) !== 0 ||
    !Number.isInteger(r) || r < 1 || r > 8 ||
    !Number.isInteger(p) || p < 1 || p > 2 ||
    128 * N * r * p > SCRYPT_MAXMEM ||
    !/^[0-9a-f]+$/i.test(saltHex) || saltHex.length !== SALT_BYTES * 2 ||
    !/^[0-9a-f]+$/i.test(hashHex) || hashHex.length !== SCRYPT_KEYLEN * 2
  ) {
    return false;
  }
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  try {
    const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAXMEM
    });
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/**
 * Hash an opaque session token for storage so raw tokens are never persisted.
 * Uses HMAC-SHA256 when sessionSecret is configured; unkeyed SHA-256 is
 * restricted strictly to non-production development and test environments.
 */
export function hashSessionToken(token, sessionSecret = '', isProduction = process.env.NODE_ENV === 'production') {
  if (typeof sessionSecret !== 'string' || (sessionSecret && sessionSecret.trim().length < 16)) {
    throw new AuthError('AUTH_SESSION_SECRET must contain at least 16 non-whitespace characters', 500, 'INVALID_SESSION_SECRET');
  }
  if (sessionSecret.trim()) {
    return createHmac('sha256', sessionSecret).update(token).digest('hex');
  }
  if (isProduction) {
    throw new AuthError('AUTH_SESSION_SECRET is required in production', 500, 'MISSING_SESSION_SECRET');
  }
  return createHash('sha256').update(token).digest('hex');
}

function toSafeUser(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/** Open SQLite-backed persistent user and session storage. */
export function openAuth(
  path,
  {
    sessionSecret = '',
    sessionTtlMs = 168 * 3600 * 1000,
    isProduction = process.env.NODE_ENV === 'production'
  } = {}
) {
  if (typeof sessionSecret !== 'string' || (sessionSecret && sessionSecret.trim().length < 16)) {
    throw new AuthError('AUTH_SESSION_SECRET must contain at least 16 non-whitespace characters', 500, 'INVALID_SESSION_SECRET');
  }
  if (isProduction && !sessionSecret.trim()) {
    throw new AuthError('AUTH_SESSION_SECRET is required in production', 500, 'MISSING_SESSION_SECRET');
  }
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
  `);

  const insertUser = db.prepare(
    `INSERT INTO users (id, name, email, password_hash, role, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const findUserByEmail = db.prepare('SELECT * FROM users WHERE email = ?');
  const findUserById = db.prepare('SELECT * FROM users WHERE id = ?');
  const listAllUsers = db.prepare(
    'SELECT id, name, email, role, status, created_at, updated_at FROM users ORDER BY created_at DESC, id ASC'
  );
  const updateStatusStmt = db.prepare('UPDATE users SET status = ?, updated_at = ? WHERE id = ?');
  const promoteRoleStmt = db.prepare('UPDATE users SET role = ?, updated_at = ? WHERE email = ?');
  const insertSession = db.prepare(
    `INSERT INTO sessions (id, token_hash, user_id, expires_at, revoked_at, created_at)
     VALUES (?, ?, ?, ?, NULL, ?)`
  );
  const findSessionByTokenHash = db.prepare(
    `SELECT
       s.id AS session_id, s.user_id, s.expires_at, s.revoked_at, s.created_at AS session_created_at,
       u.id, u.name, u.email, u.role, u.status, u.created_at, u.updated_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`
  );
  const revokeByTokenHash = db.prepare(
    'UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL'
  );
  const revokeById = db.prepare(
    'UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'
  );
  const revokeByUser = db.prepare(
    'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL'
  );
  const purgeSessionsStmt = db.prepare(
    'DELETE FROM sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)'
  );

  async function createAccount({ name, email, password }, role, now = new Date()) {
    const cleanName = validateName(name);
    const normalizedEmail = validateEmail(email);
    const passwordHash = await hashPassword(password);
    const timestamp = now.toISOString();
    const id = randomUUID();
    try {
      insertUser.run(id, cleanName, normalizedEmail, passwordHash, role, 'active', timestamp, timestamp);
    } catch (error) {
      if (String(error?.message).includes('UNIQUE constraint failed: users.email')) {
        throw new AuthError('Email is already registered', 409, 'EMAIL_EXISTS');
      }
      throw error;
    }
    return toSafeUser(findUserById.get(id));
  }

  return {
    /** Register a new public user; role is always hardcoded to 'fan'. */
    async createUser({ name, email, password }, now = new Date()) {
      return createAccount({ name, email, password }, 'fan', now);
    },

    /** Provision an admin account for local CLI bootstrap only. */
    async createAdminUser({ name, email, password }, now = new Date()) {
      return createAccount({ name, email, password }, 'admin', now);
    },

    /** Promote an existing user to admin for local CLI bootstrap only. */
    promoteUserToAdmin(email, now = new Date()) {
      const normalizedEmail = validateEmail(email);
      const result = promoteRoleStmt.run('admin', now.toISOString(), normalizedEmail);
      if (!result.changes) {
        throw new AuthError('User not found', 404, 'USER_NOT_FOUND');
      }
      return toSafeUser(findUserByEmail.get(normalizedEmail));
    },

    /** Verify email and password credentials and return the active user or throw AuthError. */
    async authenticate({ email, password }) {
      const normalizedEmail = normalizeEmail(email);
      if (!normalizedEmail || typeof password !== 'string' || !password.length) {
        throw new AuthError('Invalid email or password', 401, 'INVALID_CREDENTIALS');
      }
      const user = findUserByEmail.get(normalizedEmail);
      const verified = await verifyPassword(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);
      if (!user || !verified) {
        throw new AuthError('Invalid email or password', 401, 'INVALID_CREDENTIALS');
      }
      if (user.status !== 'active') {
        throw new AuthError('Account is disabled', 403, 'ACCOUNT_DISABLED');
      }
      return toSafeUser(user);
    },

    /** Create a persistent session for an active user and return the raw bearer token once. */
    createSession(userId, now = new Date(), ttlMs = sessionTtlMs) {
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new AuthError('Invalid session lifetime', 400, 'INVALID_TTL');
      }
      const user = findUserById.get(userId);
      if (!user) throw new AuthError('User not found', 404, 'USER_NOT_FOUND');
      if (user.status !== 'active') throw new AuthError('Account is disabled', 403, 'ACCOUNT_DISABLED');
      const token = randomBytes(32).toString('base64url');
      const tokenHash = hashSessionToken(token, sessionSecret, isProduction);
      const id = randomUUID();
      const createdAt = now.toISOString();
      const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
      insertSession.run(id, tokenHash, userId, expiresAt, createdAt);
      return {
        token,
        session: { id, userId, expiresAt, revokedAt: null, createdAt }
      };
    },

    /** Validate a raw bearer token against active, unrevoked, unexpired sessions. */
    verifySession(token, now = new Date()) {
      if (typeof token !== 'string' || !token || /\s/.test(token)) return null;
      const tokenHash = hashSessionToken(token, sessionSecret, isProduction);
      const row = findSessionByTokenHash.get(tokenHash);
      if (!row || row.revoked_at !== null || row.status !== 'active') return null;
      const expiresAtMs = Date.parse(row.expires_at);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now.getTime()) return null;
      return {
        user: toSafeUser(row),
        session: {
          id: row.session_id,
          userId: row.user_id,
          expiresAt: row.expires_at,
          revokedAt: row.revoked_at,
          createdAt: row.session_created_at
        }
      };
    },

    /** Revoke a single session by raw bearer token. */
    revokeSession(token, now = new Date()) {
      if (typeof token !== 'string' || !token || /\s/.test(token)) return false;
      const tokenHash = hashSessionToken(token, sessionSecret, isProduction);
      return revokeByTokenHash.run(now.toISOString(), tokenHash).changes > 0;
    },

    /** Revoke a single session by its verified session ID. */
    revokeSessionById(sessionId, now = new Date()) {
      if (typeof sessionId !== 'string' || !sessionId) return false;
      return revokeById.run(now.toISOString(), sessionId).changes > 0;
    },

    /** Revoke all active sessions belonging to a user. */
    revokeUserSessions(userId, now = new Date()) {
      return revokeByUser.run(now.toISOString(), userId).changes;
    },

    /** Remove expired sessions and sessions revoked before cutoff. */
    purgeExpiredSessions(now = new Date(), revokedBefore = now) {
      return purgeSessionsStmt.run(now.toISOString(), revokedBefore.toISOString()).changes;
    },

    /** Fetch a single safe user record by ID. */
    getUserById(userId) {
      const row = findUserById.get(userId);
      return row ? toSafeUser(row) : null;
    },

    /** List all users without exposing password hashes (for admin operations). */
    listUsers() {
      return listAllUsers.all().map(toSafeUser);
    },

    /** Enable or disable a user account; disabling revokes all active sessions atomically. */
    updateUserStatus(userId, status, now = new Date()) {
      if (status !== 'active' && status !== 'disabled') {
        throw new AuthError('Status must be active or disabled', 400, 'INVALID_STATUS');
      }
      const timestamp = now.toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = updateStatusStmt.run(status, timestamp, userId);
        if (!result.changes) {
          throw new AuthError('User not found', 404, 'USER_NOT_FOUND');
        }
        if (status === 'disabled') {
          revokeByUser.run(timestamp, userId);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return toSafeUser(findUserById.get(userId));
    },

    close() {
      db.close();
    }
  };
}

/**
 * Idempotently bootstrap an initial admin account from environment variables on startup.
 * Never exposes passwords, never modifies or overwrites existing accounts, and requires
 * both ADMIN_BOOTSTRAP_EMAIL and ADMIN_BOOTSTRAP_PASSWORD to be set together.
 */
export async function bootstrapAdmin(auth, env = process.env) {
  const rawEmail = env.ADMIN_BOOTSTRAP_EMAIL ?? '';
  const rawPassword = env.ADMIN_BOOTSTRAP_PASSWORD ?? '';
  const rawName = env.ADMIN_BOOTSTRAP_NAME ?? 'Site Admin';
  const hasEmail = Boolean(rawEmail.trim());
  const hasPassword = Boolean(rawPassword);

  if (!hasEmail && !hasPassword) return { status: 'skipped' };
  if (hasEmail !== hasPassword) {
    throw new AuthError(
      'ADMIN_BOOTSTRAP_EMAIL and ADMIN_BOOTSTRAP_PASSWORD must be configured together',
      400,
      'INVALID_BOOTSTRAP_CONFIG'
    );
  }

  const normalizedEmail = validateEmail(rawEmail);
  const cleanName = validateName(rawName);
  validatePassword(rawPassword);

  const existing = auth.listUsers().find(u => u.email === normalizedEmail);
  if (existing) {
    return { status: 'exists', email: normalizedEmail, role: existing.role };
  }

  try {
    const user = await auth.createAdminUser({
      name: cleanName,
      email: normalizedEmail,
      password: rawPassword
    });
    return { status: 'created', email: user.email, id: user.id, role: user.role };
  } catch (error) {
    if (error instanceof AuthError && error.code === 'EMAIL_EXISTS') {
      return { status: 'exists', email: normalizedEmail };
    }
    throw error;
  }
}
