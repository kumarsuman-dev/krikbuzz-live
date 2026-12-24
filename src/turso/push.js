import {
  createVapidAuthHeader, encryptWebPushPayload, isSafePushEndpoint,
  isValidPushSubscriptionKeys, postSafeWebPush
} from '../push.js';
import { withTursoWriteTransaction } from './client.js';

/**
 * Open Turso-backed Web Push subscription storage and wicket notification dispatcher.
 * Private VAPID keys are never exposed via public APIs.
 */
export async function openTursoPushService({
  client,
  publicKey = process.env.VAPID_PUBLIC_KEY ?? '',
  privateKey = process.env.VAPID_PRIVATE_KEY ?? '',
  subject = process.env.VAPID_SUBJECT || 'mailto:admin@krikbuzz.local',
  fetcher = null
} = {}) {
  if (!client) throw new Error('Turso client is required');
  const configured = Boolean(publicKey && privateKey && (() => {
    try { createVapidAuthHeader('https://push.example.test/', subject, publicKey, privateKey); return true; }
    catch { return false; }
  })());

  return {
    configured,
    publicKey: configured ? publicKey : null,

    async subscribe({ endpoint, keys, matchId = 'demo', userId = null }, now = new Date()) {
      if (!isSafePushEndpoint(endpoint) ||
          !isValidPushSubscriptionKeys(keys) ||
          typeof matchId !== 'string' || !matchId) {
        throw new Error('Invalid push subscription');
      }
      if (typeof userId !== 'string' || !userId) throw new Error('Authenticated subscription owner is required');
      return withTursoWriteTransaction(client, async tx => {
        const existing = await tx.get('SELECT user_id FROM push_subscriptions WHERE endpoint = ?', [endpoint]);
        if (existing && existing.user_id !== userId) throw new Error('Subscription belongs to another user');
        await tx.execute(`INSERT INTO push_subscriptions (endpoint, p256dh, auth, match_id, user_id, created_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(endpoint) DO UPDATE SET
                p256dh = excluded.p256dh,
                auth = excluded.auth,
                match_id = excluded.match_id
              WHERE push_subscriptions.user_id = excluded.user_id`,
        [endpoint, keys.p256dh, keys.auth, matchId, userId, now.toISOString()]);
        const saved = await tx.get('SELECT user_id FROM push_subscriptions WHERE endpoint = ?', [endpoint]);
        if (saved?.user_id !== userId) throw new Error('Subscription belongs to another user');
        return { subscribed: true, matchId };
      });
    },

    async unsubscribe(endpoint, userId) {
      if (typeof endpoint !== 'string' || !endpoint || typeof userId !== 'string' || !userId) return false;
      return withTursoWriteTransaction(client, async tx => {
        const existing = await tx.get('SELECT user_id FROM push_subscriptions WHERE endpoint = ?', [endpoint]);
        if (!existing) return false;
        if (existing.user_id !== userId) throw new Error('Subscription belongs to another user');
        const result = await tx.write('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?', [endpoint, userId]);
        return Number(result.rowsAffected ?? 0) > 0;
      });
    },

    async listForMatch(matchId) {
      const result = await client.execute({
        sql: 'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE match_id = ?',
        args: [matchId]
      });
      return result.rows ?? [];
    },

    async notifyWicket(matchId, ball, now = new Date()) {
      if (!configured || !ball || (ball.wicket !== true && ball.wicket !== 1) || !Number.isSafeInteger(Number(ball.seq))) return { sent: 0 };
      const dedupe = await client.execute({
        sql: `INSERT INTO push_wicket_notifications (match_id, seq, notified_at)
              VALUES (?, ?, ?)
              ON CONFLICT(match_id, seq) DO NOTHING`,
        args: [matchId, Number(ball.seq), now.toISOString()]
      });
      if (!Number(dedupe.rowsAffected ?? 0)) return { sent: 0, deduplicated: true };

      const subscribers = await this.listForMatch(matchId);
      let sent = 0;
      for (const sub of subscribers) {
        try {
          if (!isSafePushEndpoint(sub.endpoint)) continue;
          const authHeader = createVapidAuthHeader(sub.endpoint, subject, publicKey, privateKey);
          const payload = encryptWebPushPayload({ keys: sub }, {
            title: 'Krikbuzz Live · Wicket!', body: 'A wicket just fell in the live match.',
            matchId, sequence: Number(ball.seq), url: matchId === 'demo' ? '/demo' : '/'
          });
          const headers = {
            Authorization: authHeader, 'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream', TTL: '60', Urgency: 'normal'
          };
          const res = fetcher
            ? await fetcher(sub.endpoint, { method: 'POST', headers, body: payload, redirect: 'error', signal: AbortSignal.timeout(5000) })
            : await postSafeWebPush(sub.endpoint, headers, payload);
          if (res.status === 404 || res.status === 410) {
            await client.execute({ sql: 'DELETE FROM push_subscriptions WHERE endpoint = ?', args: [sub.endpoint] });
          } else if (res.ok) {
            sent++;
          }
        } catch { /* ignore transient push delivery errors */ }
      }
      return { sent };
    },

    close() {}
  };
}
