import {
  createCipheriv, createECDH, createHmac, createPrivateKey, createPublicKey, createSign, randomBytes
} from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { DatabaseSync } from 'node:sqlite';

const decodeKey = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid Web Push key');
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value) throw new Error('Invalid Web Push key');
  return decoded;
};

function privateKeyObject(publicKey, privateKey) {
  const rawPublic = decodeKey(publicKey);
  if (rawPublic.length !== 65 || rawPublic[0] !== 4) throw new Error('Invalid VAPID public key');
  let key;
  if (typeof privateKey === 'string' && privateKey.trim().startsWith('-----BEGIN')) {
    key = createPrivateKey(privateKey);
  } else {
    const rawPrivate = decodeKey(privateKey);
    if (rawPrivate.length !== 32) throw new Error('Invalid VAPID private key');
    key = createPrivateKey({
      key: {
        kty: 'EC', crv: 'P-256',
        x: rawPublic.subarray(1, 33).toString('base64url'),
        y: rawPublic.subarray(33, 65).toString('base64url'),
        d: rawPrivate.toString('base64url')
      },
      format: 'jwk'
    });
  }
  const derived = createPublicKey(key).export({ format: 'jwk' });
  if (derived.crv !== 'P-256' || derived.x !== rawPublic.subarray(1, 33).toString('base64url') ||
      derived.y !== rawPublic.subarray(33, 65).toString('base64url')) {
    throw new Error('VAPID key pair does not match');
  }
  return key;
}

function isPrivateAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0);
  }
  if (family !== 6) return true;
  const value = address.toLowerCase().split('%')[0];
  if (value.startsWith('::ffff:')) {
    const mapped = value.slice(7);
    if (isIP(mapped) === 4) return isPrivateAddress(mapped);
    const groups = mapped.split(':');
    if (groups.length === 2 && groups.every(group => /^[a-f\d]{1,4}$/.test(group))) {
      const number = (parseInt(groups[0], 16) << 16) | parseInt(groups[1], 16);
      return isPrivateAddress(`${number >>> 24}.${(number >>> 16) & 255}.${(number >>> 8) & 255}.${number & 255}`);
    }
    return true;
  }
  const first = parseInt(value.split(':')[0] || '0', 16);
  return (first & 0xe000) !== 0x2000 || value === '::' || value === '::1' || (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00 ||
    value.startsWith('2001:db8:') || value.startsWith('2002:') || value.startsWith('64:ff9b:');
}

/** Validate a public HTTPS endpoint and pin delivery to validated public DNS answers. */
export function isSafePushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  let url;
  try { url = new URL(endpoint); } catch { return false; }
  const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  return url.protocol === 'https:' && !url.username && !url.password && !url.hash &&
    (!url.port || url.port === '443') && Boolean(host) && isIP(host) === 0 &&
    host !== 'localhost' && !host.endsWith('.localhost') && !host.endsWith('.local') &&
    !host.endsWith('.internal') && !host.endsWith('.test');
}

function hkdfExtract(salt, input) {
  return createHmac('sha256', salt).update(input).digest();
}

function hkdfExpand(prk, info, length) {
  const blocks = [];
  let previous = Buffer.alloc(0);
  for (let counter = 1; Buffer.concat(blocks).length < length; counter++) {
    previous = createHmac('sha256', prk).update(previous).update(info).update(Buffer.from([counter])).digest();
    blocks.push(previous);
  }
  return Buffer.concat(blocks).subarray(0, length);
}

/** RFC 8291 / RFC 8188 aes128gcm single-record payload encryption. */
export function encryptWebPushPayload(subscription, payload) {
  const receiverPublic = decodeKey(subscription?.keys?.p256dh);
  const authSecret = decodeKey(subscription?.keys?.auth);
  if (receiverPublic.length !== 65 || receiverPublic[0] !== 4 || authSecret.length !== 16)
    throw new Error('Invalid Web Push subscription keys');
  const plaintext = Buffer.concat([Buffer.from(JSON.stringify(payload), 'utf8'), Buffer.from([2])]);
  const recordSize = 4096;
  if (plaintext.length + 16 > recordSize) throw new Error('Web Push payload is too large');

  const ephemeral = createECDH('prime256v1');
  ephemeral.generateKeys();
  const senderPublic = ephemeral.getPublicKey();
  const sharedSecret = ephemeral.computeSecret(receiverPublic);
  const authPrk = hkdfExtract(authSecret, sharedSecret);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'), receiverPublic, senderPublic
  ]);
  const inputKeyMaterial = hkdfExpand(authPrk, keyInfo, 32);
  const salt = randomBytes(16);
  const prk = hkdfExtract(salt, inputKeyMaterial);
  const contentKey = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);
  const cipher = createCipheriv('aes-128-gcm', contentKey, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21 + senderPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header[20] = senderPublic.length;
  senderPublic.copy(header, 21);
  return Buffer.concat([header, encrypted]);
}

/** Build the RFC 8292 VAPID Authorization header with an ES256 JOSE signature. */
export function createVapidAuthHeader(endpoint, subject, publicKey, privateKey, nowSec = Math.floor(Date.now() / 1000)) {
  const url = new URL(endpoint);
  let validSubject = typeof subject === 'string' && /^mailto:[^\s@]+@[^\s@]+$/i.test(subject);
  if (typeof subject === 'string' && /^https:\/\//i.test(subject)) {
    try {
      const contact = new URL(subject);
      validSubject = contact.protocol === 'https:' && Boolean(contact.hostname) && !contact.username && !contact.password;
    } catch { validSubject = false; }
  }
  if (!validSubject)
    throw new Error('VAPID subject must be a mailto or HTTPS contact');
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ aud: url.origin, exp: nowSec + 12 * 3600, sub: subject })).toString('base64url');
  const unsigned = `${header}.${payload}`;
  const signature = createSign('SHA256').update(unsigned).sign({
    key: privateKeyObject(publicKey, privateKey), dsaEncoding: 'ieee-p1363'
  });
  return `vapid t=${unsigned}.${signature.toString('base64url')}, k=${publicKey}`;
}

export async function postSafeWebPush(endpoint, headers, body) {
  const url = new URL(endpoint);
  const records = await lookup(url.hostname, { all: true, verbatim: true });
  if (!records.length || records.some(record => isPrivateAddress(record.address)))
    throw new Error('Web Push endpoint resolves to a non-public address');
  const target = records[0];
  return new Promise((resolve, reject) => {
    const request = httpsRequest({
      hostname: url.hostname, port: 443, path: url.pathname + url.search, method: 'POST',
      headers: { ...headers, 'content-length': String(body.length) }, servername: url.hostname,
      lookup: (_hostname, options, callback) => options?.all
        ? callback(null, [target])
        : callback(null, target.address, target.family), timeout: 5000
    }, response => {
      response.resume();
      response.on('end', () => resolve({ status: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 300 }));
    });
    request.on('timeout', () => request.destroy(new Error('Web Push request timed out')));
    request.on('error', reject);
    request.end(body);
  });
}

export function isValidPushSubscriptionKeys(keys) {
  try {
    return decodeKey(keys?.p256dh).length === 65 && decodeKey(keys.p256dh)[0] === 4 && decodeKey(keys.auth).length === 16;
  } catch { return false; }
}

function notificationPayload(matchId, ball) {
  return {
    title: 'Krikbuzz Live · Wicket!',
    body: 'A wicket just fell in the live match.',
    matchId,
    sequence: Number(ball.seq),
    url: matchId === 'demo' ? '/demo' : '/'
  };
}

/**
 * Open SQLite-backed Web Push storage. Notifications use VAPID plus encrypted
 * RFC 8291 payloads; delivery failures are isolated from score publication.
 */
export function openPushService(path, {
  publicKey = process.env.VAPID_PUBLIC_KEY ?? '',
  privateKey = process.env.VAPID_PRIVATE_KEY ?? '',
  subject = process.env.VAPID_SUBJECT || 'mailto:admin@krikbuzz.local',
  fetcher = null
} = {}) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      match_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS push_subscriptions_match_idx ON push_subscriptions(match_id);
    CREATE TABLE IF NOT EXISTS push_wicket_notifications (
      match_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      notified_at TEXT NOT NULL,
      PRIMARY KEY (match_id, seq)
    );
  `);
  const configured = Boolean(publicKey && privateKey && (() => {
    try { privateKeyObject(publicKey, privateKey); return true; } catch { return false; }
  })());
  const safePublicKey = configured ? publicKey : null;

  return {
    configured,
    publicKey: safePublicKey,
    subscribe({ endpoint, keys, matchId = 'demo', userId }, now = new Date()) {
      if (!isSafePushEndpoint(endpoint) || !isValidPushSubscriptionKeys(keys) ||
          typeof matchId !== 'string' || !matchId || typeof userId !== 'string' || !userId) {
        throw new Error('Invalid push subscription');
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const existing = db.prepare('SELECT user_id FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
        if (existing && existing.user_id !== userId) throw new Error('Subscription belongs to another user');
        db.prepare(`INSERT INTO push_subscriptions (endpoint, p256dh, auth, match_id, user_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET
          p256dh=excluded.p256dh, auth=excluded.auth, match_id=excluded.match_id
          WHERE push_subscriptions.user_id=excluded.user_id`).run(endpoint, keys.p256dh, keys.auth, matchId, userId, now.toISOString());
        const owner = db.prepare('SELECT user_id FROM push_subscriptions WHERE endpoint = ?').get(endpoint)?.user_id;
        if (owner !== userId) throw new Error('Subscription belongs to another user');
        db.exec('COMMIT');
        return { subscribed: true, matchId };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    unsubscribe(endpoint, userId) {
      if (typeof endpoint !== 'string' || !endpoint || typeof userId !== 'string' || !userId) return false;
      const owner = db.prepare('SELECT user_id FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
      if (!owner) return false;
      if (owner.user_id !== userId) throw new Error('Subscription belongs to another user');
      return db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').run(endpoint, userId).changes > 0;
    },
    listForMatch(matchId) {
      return db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE match_id = ?').all(matchId);
    },
    async notifyWicket(matchId, ball, now = new Date()) {
      if (!configured || !ball || (ball.wicket !== true && ball.wicket !== 1) || !Number.isSafeInteger(Number(ball.seq))) return { sent: 0 };
      const dedupe = db.prepare(`INSERT INTO push_wicket_notifications (match_id, seq, notified_at)
        VALUES (?, ?, ?) ON CONFLICT(match_id, seq) DO NOTHING`).run(matchId, Number(ball.seq), now.toISOString());
      if (!dedupe.changes) return { sent: 0, deduplicated: true };
      let sent = 0;
      for (const subscription of this.listForMatch(matchId)) {
        if (!isSafePushEndpoint(subscription.endpoint) || !isValidPushSubscriptionKeys(subscription)) continue;
        try {
          const headers = {
            Authorization: createVapidAuthHeader(subscription.endpoint, subject, publicKey, privateKey),
            'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
            TTL: '60', Urgency: 'normal'
          };
          const payload = encryptWebPushPayload({ keys: subscription }, notificationPayload(matchId, ball));
          const response = fetcher
            ? await fetcher(subscription.endpoint, { method: 'POST', headers, body: payload, redirect: 'error', signal: AbortSignal.timeout(5000) })
            : await postSafeWebPush(subscription.endpoint, headers, payload);
          if (response.status === 404 || response.status === 410) {
            db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(subscription.endpoint);
          } else if (response.ok) sent++;
        } catch { /* Push delivery must never delay or fail live score publication. */ }
      }
      return { sent };
    },
    close() { db.close(); }
  };
}
