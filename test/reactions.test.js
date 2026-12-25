import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { openStore } from '../src/store.js';
import { openAuth } from '../src/auth.js';
import { createMatchServer } from '../src/server.js';
import { attachBallHub } from '../src/ballhub.js';

function onceOpen(ws) {
  return new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
}

function nextMessage(ws, predicate = () => true, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);
    const onMsg = raw => {
      const msg = JSON.parse(String(raw));
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(msg);
      }
    };
    ws.on('message', onMsg);
    ws.once('error', err => { clearTimeout(timer); reject(err); });
  });
}

test('WebSocket reactions require auth, validate emojis, batch every 500ms, and allow anonymous receive', async () => {
  const store = await openStore(':memory:');
  const auth = openAuth(':memory:', { sessionSecret: 'test-secret-key-12345' });
  const server = createMatchServer(store, undefined, null, null, null, auth);
  const hub = attachBallHub(server, store, { auth });
  let sender, anon;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const user = await auth.createUser({ name: 'Fan', email: 'react@example.com', password: 'Password123!' });
    const { token } = auth.createSession(user.id);
    sender = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    anon = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    await Promise.all([onceOpen(sender), onceOpen(anon)]);

    // Unauthenticated reaction should return error
    const errPromise = nextMessage(sender, m => m.type === 'error');
    sender.send(JSON.stringify({ type: 'reaction', emoji: '🔥' }));
    const err = await errPromise;
    assert.equal(err.error, 'Authentication required');

    // Authenticate sender
    const authPromise = nextMessage(sender, m => m.type === 'auth');
    sender.send(JSON.stringify({ type: 'auth', token }));
    const authRes = await authPromise;
    assert.equal(authRes.ok, true);

    // Invalid emoji should be rejected
    const badPromise = nextMessage(sender, m => m.type === 'error');
    sender.send(JSON.stringify({ type: 'reaction', emoji: '💩' }));
    const badRes = await badPromise;
    assert.equal(badRes.error, 'Invalid emoji');

    // Valid reactions should be batched and received by anonymous client
    const batchPromise = nextMessage(anon, m => m.type === 'reaction');
    sender.send(JSON.stringify({ type: 'reaction', emoji: '🔥' }));
    sender.send(JSON.stringify({ type: 'reaction', emoji: '🔥' }));
    sender.send(JSON.stringify({ type: 'reaction', emoji: '👏' }));
    const batch = await batchPromise;
    assert.equal(batch.counts['🔥'], 2);
    assert.equal(batch.counts['👏'], 1);
  } finally {
    sender?.close();
    anon?.close();
    hub.close();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await store.close();
    auth.close();
  }
});
