let poolPromise;

function integerSetting(value, fallback, name, min, max) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return number;
}

export function readPoolConfig(env = process.env) {
  const rawUrl = env.DATABASE_URL?.trim();
  if (!rawUrl) throw new Error('DATABASE_URL is required for PostgreSQL');
  let parsed;
  try { parsed = new URL(rawUrl); }
  catch { throw new Error('DATABASE_URL must be a valid PostgreSQL URL'); }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error('DATABASE_URL must use the PostgreSQL URL scheme');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const local = hostname === 'localhost' || hostname === '::1' || hostname === '127.0.0.1';
  const sslmode = parsed.searchParams.get('sslmode')?.toLowerCase();
  if (!local && ['disable', 'allow', 'prefer'].includes(sslmode)) {
    throw new Error('Remote PostgreSQL connections must use verified TLS');
  }
  // node-postgres lets URL sslmode settings override its `ssl` object. Remove
  // that parameter and explicitly require certificate verification remotely.
  parsed.searchParams.delete('sslmode');
  return {
    connectionString: parsed.toString(),
    ...(local ? {} : { ssl: { rejectUnauthorized: true } }),
    max: integerSetting(env.DATABASE_POOL_MAX, 5, 'DATABASE_POOL_MAX', 1, 100),
    connectionTimeoutMillis: integerSetting(env.DATABASE_CONNECT_TIMEOUT_MS, 10000, 'DATABASE_CONNECT_TIMEOUT_MS', 1, 300000),
    idleTimeoutMillis: integerSetting(env.DATABASE_IDLE_TIMEOUT_MS, 30000, 'DATABASE_IDLE_TIMEOUT_MS', 1, 3600000)
  };
}

// Load the driver only when PostgreSQL is explicitly requested. SQLite startup is unchanged.
export function getPool() {
  if (!poolPromise) {
    const config = readPoolConfig();
    poolPromise = import('pg').then(({ default: pg }) => {
      const pool = new pg.Pool(config);
      // An idle connection can fail independently of a query. Avoid an unhandled event.
      pool.on('error', () => console.error('An idle PostgreSQL connection failed'));
      return pool;
    }).catch(error => {
      poolPromise = undefined;
      throw error;
    });
  }
  return poolPromise;
}

export async function closePool() {
  const pending = poolPromise;
  if (!pending) return;
  poolPromise = undefined;
  const pool = await pending;
  await pool.end();
}
