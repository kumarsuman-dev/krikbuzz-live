import { WebSocketServer, WebSocket } from 'ws';
import { createRateLimiter } from './ratelimit.js';

const ALLOWED_EMOJIS = new Set(['🔥', '👏', '😱', '🎉']);

export function attachBallHub(server, store, { archive, live, chat, pubsub, auth, maxConnections = 1000 } = {}) {
  if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 100_000) {
    throw new RangeError('maxConnections must be an integer between 1 and 100000');
  }
  const hub = new WebSocketServer({ noServer:true, maxPayload:1024, perMessageDeflate:false });
  const subscribers = new Map(), snapshots = new Map(), reactionBatches = new Map();
  const reactionLimiter = createRateLimiter({ max: 10, windowMs: 5000 });
  const reactionTimer = setInterval(() => {
    for (const [matchId, counts] of reactionBatches) {
      reactionBatches.delete(matchId);
      const payload = { type: 'reaction', counts };
      for (const [client, sub] of subscribers) {
        if (sub.matchId === matchId) send(client, payload);
      }
    }
  }, 500);
  reactionTimer.unref();
  function send(client, message) {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
  }
  function flushSnapshot(client, subscription) {
    const pending = subscription.pendingSnapshot;
    if (!pending || subscription.replaying || client.readyState !== WebSocket.OPEN) return;
    subscription.pendingSnapshot = null;
    const fingerprint = JSON.stringify({ match: pending.match, stale: pending.state.stale, error: pending.state.error });
    if (snapshots.get(subscription.matchId) !== fingerprint) snapshots.set(subscription.matchId, fingerprint);
    send(client, { type: 'snapshot', match: pending.match, ...pending.state });
  }
  function queueSnapshot(client, subscription, match, state) {
    const current = subscription.pendingSnapshot;
    const seq = Number(state?.seq ?? -1);
    if (!current || seq >= Number(current.state?.seq ?? -1)) subscription.pendingSnapshot = { match, state };
  }
  function latestCached(matchId) {
    return matchId === 'demo' ? store.state().seq : archive.lastEvent(matchId);
  }
  async function latest(matchId) {
    if (matchId === 'demo' && typeof store.latestSeq === 'function') return Number(await store.latestSeq(matchId));
    if (matchId !== 'demo' && typeof archive.latestEventAsync === 'function') return Number(await archive.latestEventAsync(matchId));
    return latestCached(matchId);
  }
  async function replay(client, subscription, requested = 0) {
    if (subscription.replaying) {
      subscription.requested = Math.max(subscription.requested, requested);
      return;
    }
    subscription.replaying = true;
    subscription.requested = Math.max(subscription.requested, requested);
    try {
      while (client.readyState === WebSocket.OPEN) {
        const target = Math.max(subscription.requested, await latest(subscription.matchId));
        subscription.requested = 0;
        const events = subscription.matchId === 'demo'
          ? (typeof store.ballsAfter === 'function'
            ? (await store.ballsAfter('demo', subscription.last)).map(ball=>({type:'ball', ...ball}))
            : store.balls('demo', subscription.last).map(ball=>({type:'ball', ...ball})))
          : archive.eventsAsync ? await archive.eventsAsync(subscription.matchId, subscription.last)
            : archive.events(subscription.matchId, subscription.last);
        for (const event of events.toSorted((a,b)=>a.seq-b.seq)) {
          if (event.seq <= subscription.last) continue;
          send(client, event);
          subscription.last = event.seq;
        }
        for (const event of [...subscription.buffer.values()].sort((a,b)=>a.seq-b.seq)) {
          if (event.seq <= subscription.last) continue;
          send(client, event);
          subscription.last = event.seq;
        }
        subscription.buffer.clear();
        if (subscription.last < Math.max(target, subscription.requested, await latest(subscription.matchId))) continue;
        subscription.replaying = false;
        flushSnapshot(client, subscription);
        return;
      }
    } catch {
      subscription.replaying = false;
      client.close(1011, 'Replay unavailable');
    }
  }
  async function replayChat(client, subscription) {
    if (!chat) return;
    if (!subscription.chatReady) {
      subscription.chatReplayRequested = true;
      return;
    }
    if (subscription.chatReplaying) {
      subscription.chatReplayRequested = true;
      return;
    }
    subscription.chatReplaying = true;
    try {
      do {
        subscription.chatReplayRequested = false;
        while (client.readyState === WebSocket.OPEN) {
          const messages = await chat.history(subscription.matchId, subscription.lastChat);
          for (const message of messages) {
            if (Number(message.id) <= subscription.lastChat) continue;
            send(client, {type:'chat', message});
            subscription.lastChat = Number(message.id);
          }
          if (messages.length < 100) break;
        }
      } while (subscription.chatReplayRequested && client.readyState === WebSocket.OPEN);
    } catch {
      if (client.readyState === WebSocket.OPEN) client.close(1011, 'Chat replay unavailable');
    } finally {
      subscription.chatReplaying = false;
      if (subscription.chatReplayRequested && client.readyState === WebSocket.OPEN) void replayChat(client, subscription);
    }
  }
  server.on('upgrade', (req, socket, head) => {
    void (async () => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); }
    catch { socket.destroy(); return; }
    const cursor = url.searchParams.get('since') ?? '0';
    const chatCursor = url.searchParams.get('chatSince');
    const matchId = url.searchParams.get('matchId');
    const demo = matchId === 'demo';
    const known = demo || (archive && live && /^\d+$/.test(matchId ?? '') && (live.hasMatch(matchId) || Boolean(archive.snapshot?.(matchId))));
    if (hub.clients.size >= maxConnections) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 5\r\n\r\n');
      return;
    }
    let last = -1;
    if (known) {
      try { last = await latest(matchId); }
      catch {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        return;
      }
    }
    if (url.pathname !== '/ws' || !known || !/^\d+$/.test(cursor) ||
        !Number.isSafeInteger(Number(cursor)) || Number(cursor) > last ||
        (chatCursor !== null && (!/^\d+$/.test(chatCursor) || !Number.isSafeInteger(Number(chatCursor))))) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    hub.handleUpgrade(req, socket, head, client => {
    const subscription = {matchId, last:Number(cursor), release:null, replaying:false, requested:last, buffer:new Map(), pendingSnapshot:null,
        lastChat:chatCursor===null ? null : Number(chatCursor), chatReady:!chat || chatCursor!==null,
        chatReplaying:false, chatReplayRequested:false, chatInitCursor:null};
      subscribers.set(client, subscription);
      // Register first; any event committed while the async replay query is in flight is buffered.
      void replay(client, subscription, last);
      if (chat) {
        const initializeChat = async () => {
          if (chatCursor === null) {
            const latestAtInitialization = Number(await chat.latest(matchId));
            // A post-registration message may already be included in latest(). Start
            // just before the earliest observed message so history replay includes it.
            subscription.lastChat = subscription.chatInitCursor !== null
              ? Math.min(latestAtInitialization, subscription.chatInitCursor - 1)
              : latestAtInitialization;
          }
          subscription.chatReady = true;
          if (chatCursor !== null || subscription.chatReplayRequested || subscription.chatInitCursor !== null) {
            subscription.chatReplayRequested = true;
            await replayChat(client, subscription);
          }
        };
        void initializeChat().catch(() => {
          if (client.readyState === WebSocket.OPEN) client.close(1011, 'Chat replay unavailable');
        });
      }
      const cleanup = () => {
        subscription.release?.();
        subscribers.delete(client);
      };
      client.on('close', cleanup);
      client.on('error', cleanup);
      client.on('message', raw => {
        let msg;
        try { msg = JSON.parse(String(raw)); } catch { client.close(1008, 'Read-only WebSocket'); return; }
        if (msg?.type === 'auth' && typeof msg.token === 'string') {
          if (!auth?.verifySession) { send(client, { type: 'auth', ok: false }); return; }
          void Promise.resolve(auth.verifySession(msg.token)).then(session => {
            if (session?.user?.id) {
              subscription.userId = session.user.id;
              send(client, { type: 'auth', ok: true });
            } else {
              send(client, { type: 'auth', ok: false });
            }
          }).catch(() => send(client, { type: 'auth', ok: false }));
          return;
        }
        if (msg?.type === 'reaction') {
          if (!subscription.userId) { send(client, { type: 'error', error: 'Authentication required' }); return; }
          if (!ALLOWED_EMOJIS.has(msg.emoji)) { send(client, { type: 'error', error: 'Invalid emoji' }); return; }
          const limit = reactionLimiter.consume('react:' + subscription.userId);
          if (!limit.allowed) return;
          const batch = reactionBatches.get(matchId) ?? {};
          batch[msg.emoji] = (batch[msg.emoji] ?? 0) + 1;
          reactionBatches.set(matchId, batch);
          return;
        }
        client.close(1008, 'Read-only WebSocket');
      });
      if (!demo) {
        const match = archive.snapshot(matchId);
        if (match) queueSnapshot(client, subscription, match, live.info(matchId));
        subscription.release = live.watch(matchId);
      }
    });
    })().catch(() => {
      try { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); } catch {}
    });
  });
  function deliverDemoBall(ball) {
    if (ball.matchId !== 'demo') return;
    for (const [client, sub] of subscribers) if (sub.matchId === 'demo' && ball.seq > sub.last) {
      const event = {type:'ball', ...ball};
      if (sub.replaying) sub.buffer.set(event.seq, event);
      else if (event.seq === sub.last + 1) { send(client, event); sub.last = event.seq; }
      else {
        sub.buffer.set(event.seq, event);
        void replay(client, sub, sub.last);
      }
    }
  }
  function deliverChat(message) {
    for (const [client, sub] of subscribers) {
      if (sub.matchId !== message.match_id || (sub.lastChat !== null && Number(message.id) <= sub.lastChat)) continue;
      if (!sub.chatReady) {
        const id = Number(message.id);
        if (Number.isSafeInteger(id) && id > 0) {
          sub.chatInitCursor = sub.chatInitCursor === null ? id : Math.min(sub.chatInitCursor, id);
        }
        sub.chatReplayRequested = true;
        continue;
      }
      if (chat) void replayChat(client, sub);
      else {
        send(client, {type:'chat', message});
        sub.lastChat=Number(message.id);
      }
    }
  }
  const unsubscribePubSub = pubsub?.subscribe?.(payload => {
    const evt = payload?.event;
    if (!evt) return;
    if (evt.kind === 'ball' && evt.ball) deliverDemoBall(evt.ball);
    else if (evt.kind === 'chat' && evt.message) deliverChat(evt.message);
    else if (evt.kind === 'real-sync' && evt.match && evt.state) {
      for (const [client, sub] of subscribers) {
        if (sub.matchId !== String(payload.matchId)) continue;
        queueSnapshot(client, sub, evt.match, evt.state);
        if (sub.replaying) sub.requested = Math.max(sub.requested, Number(evt.state.seq) || 0);
        else void replay(client, sub, sub.last);
      }
    }
  });
  return {
    publish(ball) {
      deliverDemoBall(ball);
      if (ball.matchId === 'demo') pubsub?.publish?.('demo', { kind: 'ball', ball });
    },
    publishReal(id, match, state) {
      if (!match) {
        for (const [client, sub] of subscribers)
          if (sub.matchId === id) send(client, {type:'status', ...state});
        return;
      }
      const fingerprint = JSON.stringify({match, stale:state.stale, error:state.error});
      snapshots.set(id, fingerprint);
      for (const [client, sub] of subscribers) {
        if (sub.matchId !== id) continue;
        queueSnapshot(client, sub, match, state);
        if (sub.replaying) sub.requested = Math.max(sub.requested, latestCached(id));
        else void replay(client, sub, latestCached(id));
      }
      // Provider health state does not itself carry the archive cursor. Include
      // the committed event cursor so remote instances can replay durable events.
      pubsub?.publish?.(id, { kind: 'real-sync', match, state: { ...state, seq: Number(state?.seq ?? latestCached(id)) } });
    },
    publishChat(message) {
      deliverChat(message);
      pubsub?.publish?.(message.match_id, { kind: 'chat', message });
    },
    close() {
      clearInterval(reactionTimer);
      reactionBatches.clear();
      unsubscribePubSub?.();
      for (const [client, sub] of subscribers) { sub.release?.(); client.close(); }
      subscribers.clear(); hub.close();
    }
  };
}
