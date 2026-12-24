import { randomUUID } from 'node:crypto';
import net, { isIP } from 'node:net';
import tls from 'node:tls';

const CRLF = Buffer.from('\r\n');

function encodeRespCommand(args) {
  const chunks = [Buffer.from(`*${args.length}\r\n`, 'ascii')];
  for (const arg of args) {
    const value = Buffer.from(String(arg), 'utf8');
    chunks.push(Buffer.from(`$${value.length}\r\n`, 'ascii'), value, CRLF);
  }
  return Buffer.concat(chunks);
}

class RedisReplyError extends Error {}

function findCrlf(buffer, offset) {
  return buffer.indexOf(CRLF, offset);
}

/** Parse one complete RESP2 value; null means more TCP bytes are required. */
function parseResp(buffer, offset = 0, depth = 0) {
  if (depth > 32) throw new Error('RESP nesting limit exceeded');
  if (offset >= buffer.length) return null;
  const marker = String.fromCharCode(buffer[offset]);
  const lineEnd = findCrlf(buffer, offset + 1);
  if (lineEnd < 0) return null;
  const line = buffer.toString('utf8', offset + 1, lineEnd);
  const nextLine = lineEnd + 2;
  if (marker === '+') return { value: line, next: nextLine };
  if (marker === '-') return { value: new RedisReplyError('Redis returned an error reply'), next: nextLine };
  if (marker === ':') {
    const number = Number(line);
    if (!Number.isSafeInteger(number)) throw new Error('Invalid RESP integer');
    return { value: number, next: nextLine };
  }
  if (marker === '$') {
    const length = Number(line);
    if (length === -1) return { value: null, next: nextLine };
    if (!Number.isSafeInteger(length) || length < 0 || length > 1024 * 1024) throw new Error('Invalid RESP bulk length');
    const end = nextLine + length;
    if (buffer.length < end + 2) return null;
    if (buffer[end] !== 13 || buffer[end + 1] !== 10) throw new Error('Invalid RESP bulk terminator');
    return { value: buffer.toString('utf8', nextLine, end), next: end + 2 };
  }
  if (marker === '*') {
    const count = Number(line);
    if (count === -1) return { value: null, next: nextLine };
    if (!Number.isSafeInteger(count) || count < 0 || count > 1024) throw new Error('Invalid RESP array length');
    const values = [];
    let cursor = nextLine;
    for (let index = 0; index < count; index++) {
      const parsed = parseResp(buffer, cursor, depth + 1);
      if (!parsed) return null;
      values.push(parsed.value);
      cursor = parsed.next;
    }
    return { value: values, next: cursor };
  }
  throw new Error('Unsupported RESP2 frame');
}

function eventIdentity(payload) {
  const event = payload?.event;
  if (event?.kind === 'ball' && Number.isSafeInteger(Number(event.ball?.seq)))
    return `ball:${payload.matchId}:${Number(event.ball.seq)}`;
  if (event?.kind === 'chat' && Number.isSafeInteger(Number(event.message?.id)))
    return `chat:${payload.matchId}:${Number(event.message.id)}`;
  if (event?.kind === 'real-sync' && Number.isSafeInteger(Number(event.state?.seq)))
    return `real:${payload.matchId}:${Number(event.state.seq)}:${event.state.observedAt ?? ''}:${Boolean(event.state.stale)}`;
  return null;
}

function validMatchId(value) {
  return typeof value === 'string' && (value === 'demo' || /^\d{1,20}$/.test(value));
}

export function isValidPubSubEnvelope(payload) {
  if (!payload || typeof payload !== 'object' || typeof payload.instanceId !== 'string' ||
      !validMatchId(payload.matchId) || !payload.event || typeof payload.event !== 'object') return false;
  const event = payload.event;
  if (event.kind === 'ball') {
    return payload.matchId === 'demo' && event.ball?.matchId === 'demo' &&
      Number.isSafeInteger(Number(event.ball.seq)) && Number(event.ball.seq) > 0;
  }
  if (event.kind === 'chat') {
    return event.message?.match_id === payload.matchId &&
      Number.isSafeInteger(Number(event.message?.id)) && Number(event.message.id) > 0 &&
      typeof event.message.text === 'string' && event.message.text.length <= 500;
  }
  if (event.kind === 'real-sync') {
    return payload.matchId !== 'demo' && String(event.match?.id) === payload.matchId &&
      Number.isSafeInteger(Number(event.state?.seq)) && Number(event.state.seq) >= 0 &&
      typeof event.state.stale === 'boolean';
  }
  return false;
}

/**
 * Optional Redis bridge. RESP2 frames are parsed by byte length so fragmented,
 * coalesced, nested-array and bulk-string responses are handled safely.
 */
export function createPubSub({
  redisUrl = process.env.REDIS_URL ?? '', channelPrefix = 'krikbuzz:match:',
  instanceId = randomUUID(), logger = () => {}, reconnectDelayMs = 5000,
  maxBufferBytes = 2 * 1024 * 1024
} = {}) {
  const cleanUrl = typeof redisUrl === 'string' ? redisUrl.trim() : '';
  const listeners = new Set();
  const seenEvents = new Set();
  let pubSocket = null, subSocket = null, reconnectTimer = null, closed = false;
  let pubReady = false, subReady = false;
  let redisUsername = '', redisPassword = '';
  const log = message => { try { logger(message); } catch {} };

  let parsedUrl = null;
  if (cleanUrl) {
    try {
      const candidate = new URL(cleanUrl);
      const host = candidate.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const localHost = host === 'localhost' || host.endsWith('.localhost') ||
        host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
      if (!['redis:', 'rediss:'].includes(candidate.protocol) || !candidate.hostname ||
          (candidate.protocol === 'redis:' && !localHost) ||
          (candidate.pathname && candidate.pathname !== '/')) throw new Error('invalid');
      redisUsername = decodeURIComponent(candidate.username || '');
      redisPassword = decodeURIComponent(candidate.password || '');
      parsedUrl = candidate;
    } catch { log('Redis pub/sub disabled: invalid REDIS_URL'); }
  }

  function sendCommand(socket, args) {
    if (!socket || socket.destroyed || !socket.writable) return false;
    try { return socket.write(encodeRespCommand(args)); } catch { return false; }
  }

  function startConnections() {
    if (closed || !parsedUrl) return;
    pubReady = false;
    subReady = false;
    let pubBuffer = Buffer.alloc(0), subBuffer = Buffer.alloc(0);
    const port = Number(parsedUrl.port || (parsedUrl.protocol === 'rediss:' ? 6380 : 6379));
    const host = parsedUrl.hostname;
    const makeSocket = () => parsedUrl.protocol === 'rediss:'
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
      : net.connect({ host, port });

    function restart() {
      pubReady = false;
      subReady = false;
      if (closed || reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startConnections();
      }, reconnectDelayMs);
      reconnectTimer.unref();
      for (const socket of [pubSocket, subSocket]) {
        if (socket && !socket.destroyed) socket.destroy();
      }
    }

    function setup(socket, role) {
      socket.on('error', () => log('Redis pub/sub connection unavailable'));
      socket.on('close', restart);
      const readyEvent = parsedUrl.protocol === 'rediss:' ? 'secureConnect' : 'connect';
      socket.once(readyEvent, () => {
        if (redisUsername || redisPassword) {
          const args = redisUsername ? ['AUTH', redisUsername, redisPassword] : ['AUTH', redisPassword];
          if (!sendCommand(socket, args)) return restart();
        } else if (role === 'publisher') {
          pubReady = true;
        } else {
          sendCommand(socket, ['PSUBSCRIBE', `${channelPrefix}*`]);
        }
        if (!redisPassword && !redisUsername && role === 'subscriber') return;
        if (redisPassword || redisUsername) socket._krikbuzzAuthPending = role;
      });

      socket.on('data', chunk => {
        if (role === 'subscriber') subBuffer = Buffer.concat([subBuffer, chunk]);
        else pubBuffer = Buffer.concat([pubBuffer, chunk]);
        let buffer = role === 'subscriber' ? subBuffer : pubBuffer;
        if (buffer.length > maxBufferBytes) { log('Redis pub/sub frame limit exceeded'); restart(); return; }
        try {
          let parsed;
          while ((parsed = parseResp(buffer))) {
            buffer = buffer.subarray(parsed.next);
            const value = parsed.value;
            if (value instanceof RedisReplyError) throw value;
            if (socket._krikbuzzAuthPending) {
              const authRole = socket._krikbuzzAuthPending;
              if (value !== 'OK') throw new RedisReplyError('Redis authentication failed');
              delete socket._krikbuzzAuthPending;
              if (authRole === 'publisher') pubReady = true;
              else sendCommand(socket, ['PSUBSCRIBE', `${channelPrefix}*`]);
              continue;
            }
            if (role === 'subscriber' && Array.isArray(value) && value[0] === 'psubscribe') {
              subReady = true;
              continue;
            }
            if (role !== 'subscriber' || !Array.isArray(value) || value[0] !== 'pmessage' || typeof value[3] !== 'string') continue;
            const payload = JSON.parse(value[3]);
            if (!isValidPubSubEnvelope(payload) || payload.instanceId === instanceId) continue;
            const identity = eventIdentity(payload);
            if (identity && seenEvents.has(identity)) continue;
            if (identity) {
              seenEvents.add(identity);
              if (seenEvents.size > 10000) seenEvents.delete(seenEvents.values().next().value);
            }
            for (const listener of listeners) {
              try { listener(payload); } catch { log('Redis pub/sub listener failed'); }
            }
          }
        } catch {
          log('Redis pub/sub protocol or message error');
          restart();
          return;
        }
        if (role === 'subscriber') subBuffer = buffer;
        else pubBuffer = buffer;
      });
    }

    try {
      pubSocket = makeSocket();
      subSocket = makeSocket();
      setup(pubSocket, 'publisher');
      setup(subSocket, 'subscriber');
    } catch { restart(); }
  }

  if (parsedUrl) startConnections();
  return {
    configured: Boolean(parsedUrl),
    isConnected() { return pubReady && subReady; },
    instanceId,
    publish(matchId, event) {
      if (closed || !pubReady) return false;
      const envelope = JSON.stringify({ instanceId, matchId, event });
      if (Buffer.byteLength(envelope, 'utf8') > 1024 * 1024 || !isValidPubSubEnvelope(JSON.parse(envelope))) return false;
      return sendCommand(pubSocket, ['PUBLISH', `${channelPrefix}${matchId}`, envelope]);
    },
    subscribe(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    close() {
      closed = true;
      pubReady = false;
      subReady = false;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      listeners.clear();
      seenEvents.clear();
      try { pubSocket?.end(); } catch {}
      try { subSocket?.end(); } catch {}
    }
  };
}
