import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { stdin, stdout } from 'node:process';
import { readAuthConfig, readConfig } from './config.js';
import { openAuth } from './auth.js';

const USAGE = 'Usage: node src/create-admin.js --email <email> [--name <name> | --promote]';

function readOptionValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || !value || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}. ${USAGE}`);
  }
  return value;
}

function parseArgs(argv) {
  const options = { promote: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--promote') {
      options.promote = true;
    } else if (arg === '--email') {
      options.email = readOptionValue(argv, i++, '--email');
    } else if (arg === '--name') {
      options.name = readOptionValue(argv, i++, '--name');
    } else {
      throw new Error(USAGE);
    }
  }
  return options;
}

function readHiddenPassword(input = stdin, output = stdout) {
  return new Promise((resolve, reject) => {
    const wasRaw = Boolean(input.isRaw);
    let value = '';
    output.write('Admin password (min 8 chars): ');
    input.setRawMode(true);
    input.resume();

    function cleanup() {
      input.removeListener('data', onData);
      input.setRawMode(wasRaw);
      input.pause();
    }

    function onData(chunk) {
      const text = chunk.toString('utf8');
      for (const ch of text) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          output.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          output.write('\n');
          reject(new Error('Password input cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    }

    input.on('data', onData);
  });
}

async function readPassword(env = process.env) {
  if (env.ADMIN_BOOTSTRAP_PASSWORD) return env.ADMIN_BOOTSTRAP_PASSWORD;
  if (!stdin.isTTY) {
    throw new Error('Set ADMIN_BOOTSTRAP_PASSWORD or run interactively to supply an admin password');
  }
  return readHiddenPassword(stdin, stdout);
}

/**
 * Idempotently provision or promote an admin account from environment variables.
 * Does nothing unless both ADMIN_BOOTSTRAP_EMAIL and ADMIN_BOOTSTRAP_PASSWORD are set.
 * Never overwrites an existing account's password.
 */
export async function bootstrapAdminFromEnv(auth, env = process.env) {
  const email = typeof env.ADMIN_BOOTSTRAP_EMAIL === 'string' ? env.ADMIN_BOOTSTRAP_EMAIL.trim() : '';
  const password = typeof env.ADMIN_BOOTSTRAP_PASSWORD === 'string' ? env.ADMIN_BOOTSTRAP_PASSWORD : '';
  if (!email || !password) return null;

  const name = typeof env.ADMIN_BOOTSTRAP_NAME === 'string' && env.ADMIN_BOOTSTRAP_NAME.trim()
    ? env.ADMIN_BOOTSTRAP_NAME.trim()
    : 'Site Admin';

  try {
    return auth.promoteUserToAdmin(email);
  } catch (error) {
    if (error?.code !== 'USER_NOT_FOUND') throw error;
  }
  return auth.createAdminUser({ name, email, password });
}

/** Provision or promote an admin user directly in the local SQLite database. */
export async function runAdminCli(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  const { databasePath } = readConfig(env);
  const { isProduction, sessionSecret, sessionTtlMs } = readAuthConfig(env);
  if (databasePath !== ':memory:') {
    mkdirSync(dirname(databasePath), { recursive: true });
  }
  const auth = openAuth(databasePath, { isProduction, sessionSecret, sessionTtlMs });
  try {
    if (options.promote) {
      if (!options.email) throw new Error('--email is required with --promote');
      return auth.promoteUserToAdmin(options.email);
    }
    if (!options.email || !options.name) {
      throw new Error('--email and --name are required to create a new admin user');
    }
    const password = await readPassword(env);
    return await auth.createAdminUser({ name: options.name, email: options.email, password });
  } finally {
    auth.close();
  }
}

if (import.meta.main) {
  runAdminCli()
    .then(user => {
      console.log(`Admin provisioned: ${user.id} (${user.email}, role=${user.role})`);
    })
    .catch(error => {
      console.error('Admin provisioning failed: ' + error.message);
      process.exitCode = 1;
    });
}
