import test from 'node:test';
import assert from 'node:assert/strict';
import { assertApplicationBackendSupported, readAuthConfig, readConfig } from '../src/config.js';

test('configuration defaults and startup errors are explicit', () => {
  assert.deepEqual(readConfig({}),{port:3000,databasePath:'krikbuzz.sqlite',databaseBackend:'sqlite'});
  assert.equal(readConfig({ DATABASE_BACKEND: 'SQLITE' }).databaseBackend, 'sqlite');
  assert.equal(readConfig({ DATABASE_BACKEND: 'turso', TURSO_DATABASE_URL: 'libsql://test.turso.io', TURSO_AUTH_TOKEN: 'test-token' }).databaseBackend, 'turso');
  assert.throws(() => readConfig({ DATABASE_BACKEND: 'postgres' }), /DATABASE_BACKEND/);
  assert.throws(() => readConfig({ DATABASE_BACKEND: 'turso', TURSO_AUTH_TOKEN: 'test-token' }), /TURSO_DATABASE_URL/);
  assert.throws(() => readConfig({ DATABASE_BACKEND: 'turso', TURSO_DATABASE_URL: 'libsql://test.turso.io' }), /TURSO_AUTH_TOKEN/);
  assert.equal(assertApplicationBackendSupported({ databaseBackend: 'turso' }).databaseBackend, 'turso');
  assert.equal(assertApplicationBackendSupported({ databaseBackend: 'sqlite' }).databaseBackend, 'sqlite');
  assert.throws(() => assertApplicationBackendSupported({ databaseBackend: 'postgres' }), /unsupported/);
  assert.throws(()=>readConfig({PORT:'bad'}),/PORT must/);
  assert.throws(()=>readConfig({DATABASE_PATH:''}),/DATABASE_PATH must/);
  assert.throws(()=>readConfig({NEWS_RSS_URL:'https://example.org/rss'}),/configured together/);
  assert.deepEqual(readAuthConfig({}), {
    isProduction: false,
    sessionSecret: '',
    sessionTtlMs: 168 * 3600 * 1000,
    authRateLimitMax: 10,
    authRateLimitWindowMs: 60000,
    askRateLimitMax: 20,
    askRateLimitWindowMs: 60000
  });
  assert.throws(() => readAuthConfig({ AUTH_SESSION_SECRET: 'short' }), /at least 16/);
  assert.throws(() => readAuthConfig({ AUTH_SESSION_SECRET: '                ' }), /at least 16/);
  assert.throws(() => readAuthConfig({ AUTH_SESSION_SECRET: '   too-short   ' }), /at least 16/);
  assert.throws(() => readAuthConfig({ NODE_ENV: 'production' }), /required in production/);
  assert.throws(() => readAuthConfig({ NODE_ENV: 'production', AUTH_SESSION_SECRET: '                ' }), /at least 16/);
  assert.equal(
    readAuthConfig({ NODE_ENV: 'production', AUTH_SESSION_SECRET: 'prod-secret-0123456789' }).isProduction,
    true
  );
  assert.throws(() => readAuthConfig({ SESSION_TTL_HOURS: '0' }), /SESSION_TTL_HOURS/);
  assert.throws(() => readAuthConfig({ SESSION_TTL_HOURS: '8761' }), /SESSION_TTL_HOURS/);
  assert.throws(() => readAuthConfig({ AUTH_RATE_LIMIT_MAX: '0' }), /AUTH_RATE_LIMIT_MAX/);
  assert.throws(() => readAuthConfig({ AUTH_RATE_LIMIT_WINDOW_MS: '500' }), /AUTH_RATE_LIMIT_WINDOW_MS/);
  assert.throws(() => readAuthConfig({ ASK_RATE_LIMIT_MAX: '0' }), /ASK_RATE_LIMIT_MAX/);
  assert.throws(() => readAuthConfig({ ASK_RATE_LIMIT_WINDOW_MS: '500' }), /ASK_RATE_LIMIT_WINDOW_MS/);
  assert.deepEqual(readAuthConfig({ ASK_RATE_LIMIT_MAX: '3', ASK_RATE_LIMIT_WINDOW_MS: '5000' }).askRateLimitMax, 3);
});

test('closing live service ends subscribers', async () => {
  const {createLiveService}=await import('../src/live.js');
  const live=createLiveService({configured:false});
  let ended=false;
  live.subscribe('1',{end(){ended=true;},on(){}});
  live.close();
  assert.equal(ended,true);
});
