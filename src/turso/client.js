import { createClient } from '@libsql/client';

let sharedClient;

function tursoCredentials(env) {
  const url = env.TURSO_DATABASE_URL?.trim();
  const authToken = env.TURSO_AUTH_TOKEN?.trim();
  if (!url) throw new Error('TURSO_DATABASE_URL is required when DATABASE_BACKEND=turso');
  if (!authToken) throw new Error('TURSO_AUTH_TOKEN is required when DATABASE_BACKEND=turso');

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('TURSO_DATABASE_URL must be a valid Turso database URL');
  }
  const localHost = parsed.hostname === 'localhost' || parsed.hostname === '::1' ||
    parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  if (!['libsql:', 'https:', 'http:'].includes(parsed.protocol) || !parsed.hostname ||
      (parsed.protocol === 'http:' && !localHost)) {
    throw new Error('TURSO_DATABASE_URL must use a supported database URL scheme');
  }
  return { url, authToken };
}

/** Create a client without making a network request. No credential values are logged. */
export function createTursoClient({ env = process.env, factory = createClient } = {}) {
  if (typeof factory !== 'function') throw new TypeError('Turso client factory must be a function');
  const credentials = tursoCredentials(env);
  try {
    return factory(credentials);
  } catch {
    throw new Error('Unable to initialize the Turso client; verify the configured connection settings');
  }
}

/** Return the process-wide lazy client. It is not created until a caller requests it. */
export function getTursoClient(options = {}) {
  if (!sharedClient) sharedClient = createTursoClient(options);
  return sharedClient;
}

/** Close the shared client during shutdown and permit a later clean reinitialization. */
export async function closeTursoClient() {
  const client = sharedClient;
  sharedClient = undefined;
  if (client && typeof client.close === 'function') await client.close();
}

/** Return numbers when exact, otherwise decimal text so BIGINT precision is retained. */
export function normalizeTursoInteger(value, field = 'integer') {
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) throw new TypeError(`${field} must be an integer`);
    if (!Number.isSafeInteger(value)) throw new RangeError(`${field} is outside the safe integer range`);
    return value;
  }
  throw new TypeError(`${field} must be a number or bigint`);
}

function normalizeValue(value) {
  return typeof value === 'bigint' ? normalizeTursoInteger(value) : value;
}

function normalizeRow(row) {
  if (row == null) return row;
  const result = {};
  for (const key of Object.keys(row)) {
    // The compatibility Row also supports array-style numeric properties.
    if (key === 'length' || /^\d+$/.test(key)) continue;
    result[key] = normalizeValue(row[key]);
  }
  return result;
}

export function normalizeTursoResult(result) {
  if (!result || typeof result !== 'object') throw new TypeError('Turso returned an invalid result set');
  return {
    columns: Array.isArray(result.columns) ? [...result.columns] : [],
    columnTypes: Array.isArray(result.columnTypes) ? [...result.columnTypes] : [],
    rows: Array.isArray(result.rows) ? result.rows.map(normalizeRow) : [],
    rowsAffected: normalizeTursoInteger(result.rowsAffected ?? 0, 'rowsAffected'),
    lastInsertRowid: normalizeTursoInteger(result.lastInsertRowid, 'lastInsertRowid')
  };
}

function statement(sql, args) {
  if (typeof sql === 'object' && sql !== null) return sql;
  if (typeof sql !== 'string' || !sql.trim()) throw new TypeError('SQL must be a nonempty string');
  return { sql, ...(args === undefined ? {} : { args }) };
}

async function executeOn(executor, sql, args) {
  return normalizeTursoResult(await executor.execute(statement(sql, args)));
}

export function executeTurso(client, sql, args) {
  return executeOn(client, sql, args);
}

export async function getTursoRow(client, sql, args) {
  return (await executeOn(client, sql, args)).rows[0] ?? null;
}

export async function getTursoRows(client, sql, args) {
  return (await executeOn(client, sql, args)).rows;
}

/** Execute one write and return normalized affected-row and insert-ID metadata. */
export async function writeTurso(client, sql, args) {
  const result = await executeOn(client, sql, args);
  return {
    rowsAffected: result.rowsAffected,
    lastInsertRowid: result.lastInsertRowid,
    rows: result.rows
  };
}

/** Turso batches are atomic by default only when explicitly run in write mode. */
export async function batchTurso(client, statements, mode = 'write') {
  if (!Array.isArray(statements)) throw new TypeError('Turso batch statements must be an array');
  if (typeof client?.batch !== 'function') throw new TypeError('Turso client must support batch()');
  const results = await client.batch(statements.map(item => typeof item === 'string' ? statement(item).sql : statement(item)), mode);
  return results.map(normalizeTursoResult);
}

/** Run all callback queries on one interactive transaction and preserve the original failure. */
export async function withTursoWriteTransaction(client, callback) {
  if (typeof client?.transaction !== 'function') throw new TypeError('Turso client must support transaction()');
  if (typeof callback !== 'function') throw new TypeError('Turso transaction callback must be a function');
  const tx = await client.transaction('write');
  let finished = false;
  const api = {
    execute: (sql, args) => executeOn(tx, sql, args),
    get: (sql, args) => getTursoRow(tx, sql, args),
    all: (sql, args) => getTursoRows(tx, sql, args),
    write: (sql, args) => writeTurso(tx, sql, args),
    batch: async statements => {
      if (typeof tx.batch !== 'function') throw new TypeError('Turso transaction does not support batch()');
      if (!Array.isArray(statements)) throw new TypeError('Turso batch statements must be an array');
      return (await tx.batch(statements.map(item => typeof item === 'string' ? statement(item).sql : statement(item)))).map(normalizeTursoResult);
    }
  };
  try {
    const value = await callback(api);
    await tx.commit();
    finished = true;
    return value;
  } catch (error) {
    if (!finished) {
      try {
        await tx.rollback();
        finished = true;
      } catch {
        // Keep the callback or commit error as the observable failure.
      }
    }
    throw error;
  } finally {
    try { tx.close?.(); } catch { /* The primary operation has already determined the outcome. */ }
  }
}

/** Perform an explicit lightweight connectivity check; never called implicitly at import. */
export async function validateTursoConnection(client) {
  try {
    await executeTurso(client, 'SELECT 1 AS connected');
    return true;
  } catch {
    throw new Error('Unable to connect to the configured Turso database');
  }
}
