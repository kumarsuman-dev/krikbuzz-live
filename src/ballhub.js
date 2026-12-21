import { WebSocketServer, WebSocket } from 'ws';

export function attachBallHub(server, store, { archive, live, chat } = {}) {
  const hub = new WebSocketServer({ noServer:true });
  const subscribers = new Map(), snapshots = new Map();
  function send(client, message) {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
  }
  function replay(client, subscription) {
    const events = subscription.matchId === 'demo'
      ? store.balls('demo', subscription.last).map(ball=>({type:'ball', ...ball}))
      : archive.events(subscription.matchId, subscription.last);
    for (const event of events) {
      if (event.seq <= subscription.last) continue;
      send(client, event);
      subscription.last = event.seq;
    }
  }
  function replayChat(client, subscription) {
    if (!chat) return;
    while (true) {
      const messages=chat.history(subscription.matchId, subscription.lastChat);
      for (const message of messages) {
        send(client, {type:'chat', message});
        subscription.lastChat=message.id;
      }
      if (messages.length<100) return;
    }
  }
  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); }
    catch { socket.destroy(); return; }
    const cursor = url.searchParams.get('since') ?? '0';
    const chatCursor = url.searchParams.get('chatSince');
    const matchId = url.searchParams.get('matchId');
    const demo = matchId === 'demo';
    const known = demo || (archive && live && /^\d+$/.test(matchId ?? '') && live.hasMatch(matchId));
    const last = known ? (demo ? store.state().seq : archive.lastEvent(matchId)) : -1;
    if (url.pathname !== '/ws' || !known || !/^\d+$/.test(cursor) ||
        !Number.isSafeInteger(Number(cursor)) || Number(cursor) > last ||
        (chatCursor !== null && (!/^\d+$/.test(chatCursor) || !Number.isSafeInteger(Number(chatCursor))))) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    hub.handleUpgrade(req, socket, head, client => {
      const subscription = {matchId, last:Number(cursor), release:null,
        lastChat:chatCursor===null ? (chat?.latest(matchId) ?? 0) : Number(chatCursor)};
      // Replay and registration run synchronously on the same event loop.
      replay(client, subscription);
      if (chatCursor!==null) replayChat(client, subscription);
      subscribers.set(client, subscription);
      const cleanup = () => {
        subscription.release?.();
        subscribers.delete(client);
      };
      client.on('close', cleanup);
      client.on('error', cleanup);
      if (!demo) {
        const match = archive.snapshot(matchId);
        if (match) send(client, {type:'snapshot', match, ...live.info(matchId)});
        subscription.release = live.watch(matchId);
      }
    });
  });
  return {
    publish(ball) {
      if (ball.matchId !== 'demo') return;
      for (const [client, sub] of subscribers) if (sub.matchId === 'demo' && ball.seq > sub.last) replay(client, sub);
    },
    publishReal(id, match, state) {
      if (!match) {
        for (const [client, sub] of subscribers)
          if (sub.matchId === id) send(client, {type:'status', ...state});
        return;
      }
      const fingerprint = JSON.stringify({match, stale:state.stale, error:state.error});
      const changed = snapshots.get(id) !== fingerprint;
      snapshots.set(id, fingerprint);
      for (const [client, sub] of subscribers) {
        if (sub.matchId !== id) continue;
        replay(client, sub);
        if (changed) send(client, {type:'snapshot', match, ...state});
      }
    },
    publishChat(message) {
      for (const [client, sub] of subscribers) {
        if (sub.matchId !== message.match_id || message.id <= sub.lastChat) continue;
        if (chat) replayChat(client, sub);
        else {
          send(client, {type:'chat', message});
          sub.lastChat=message.id;
        }
      }
    },
    close() {
      for (const [client, sub] of subscribers) { sub.release?.(); client.close(); }
      subscribers.clear(); hub.close();
    }
  };
}
