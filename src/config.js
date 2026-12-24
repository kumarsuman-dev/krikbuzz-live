export function readConfig(env = process.env) {
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  const databasePath = env.DATABASE_PATH ?? 'krikbuzz.sqlite';
  if (!databasePath.trim()) throw new Error('DATABASE_PATH must be a nonempty file path');
  const databaseBackend = (env.DATABASE_BACKEND ?? 'sqlite').trim().toLowerCase();
  if (!['sqlite', 'turso'].includes(databaseBackend)) {
    throw new Error('DATABASE_BACKEND must be either sqlite or turso');
  }
  if (databaseBackend === 'turso') {
    if (!env.TURSO_DATABASE_URL?.trim()) {
      throw new Error('TURSO_DATABASE_URL is required when DATABASE_BACKEND=turso');
    }
    if (!env.TURSO_AUTH_TOKEN?.trim()) {
      throw new Error('TURSO_AUTH_TOKEN is required when DATABASE_BACKEND=turso');
    }
  }
  const newsUrl = env.NEWS_RSS_URL ?? '';
  const publisher = env.NEWS_PUBLISHER ?? '';
  if (Boolean(newsUrl) !== Boolean(publisher)) {
    throw new Error('NEWS_RSS_URL and NEWS_PUBLISHER must be configured together');
  }
  return { port, databasePath, databaseBackend };
}

/** Reject unknown backend names; both explicit adapters are now wired at startup. */
export function assertApplicationBackendSupported(config) {
  if (!['sqlite', 'turso'].includes(config?.databaseBackend)) {
    throw new Error('Application database backend is unsupported');
  }
  return config;
}

/** Read and validate authentication and rate-limit configuration. */
export function readAuthConfig(env = process.env) {
  const isProduction = env.NODE_ENV === 'production';
  const sessionSecret = env.AUTH_SESSION_SECRET ?? '';
  if (sessionSecret && sessionSecret.trim().length < 16) {
    throw new Error('AUTH_SESSION_SECRET must contain at least 16 non-whitespace characters');
  }
  if (isProduction && !sessionSecret.trim()) {
    throw new Error('AUTH_SESSION_SECRET is required in production');
  }
  const sessionTtlHours = Number(env.SESSION_TTL_HOURS ?? 168);
  if (!Number.isInteger(sessionTtlHours) || sessionTtlHours < 1 || sessionTtlHours > 8760) {
    throw new Error('SESSION_TTL_HOURS must be an integer between 1 and 8760');
  }
  const authRateLimitMax = Number(env.AUTH_RATE_LIMIT_MAX ?? 10);
  if (!Number.isInteger(authRateLimitMax) || authRateLimitMax < 1 || authRateLimitMax > 1000) {
    throw new Error('AUTH_RATE_LIMIT_MAX must be an integer between 1 and 1000');
  }
  const authRateLimitWindowMs = Number(env.AUTH_RATE_LIMIT_WINDOW_MS ?? 60000);
  if (!Number.isInteger(authRateLimitWindowMs) || authRateLimitWindowMs < 1000 || authRateLimitWindowMs > 3600000) {
    throw new Error('AUTH_RATE_LIMIT_WINDOW_MS must be an integer between 1000 and 3600000');
  }
  const askRateLimitMax = Number(env.ASK_RATE_LIMIT_MAX ?? 20);
  if (!Number.isInteger(askRateLimitMax) || askRateLimitMax < 1 || askRateLimitMax > 1000) {
    throw new Error('ASK_RATE_LIMIT_MAX must be an integer between 1 and 1000');
  }
  const askRateLimitWindowMs = Number(env.ASK_RATE_LIMIT_WINDOW_MS ?? 60000);
  if (!Number.isInteger(askRateLimitWindowMs) || askRateLimitWindowMs < 1000 || askRateLimitWindowMs > 3600000) {
    throw new Error('ASK_RATE_LIMIT_WINDOW_MS must be an integer between 1000 and 3600000');
  }
  return {
    isProduction,
    sessionSecret,
    sessionTtlMs: sessionTtlHours * 3600 * 1000,
    authRateLimitMax,
    authRateLimitWindowMs,
    askRateLimitMax,
    askRateLimitWindowMs
  };
}
