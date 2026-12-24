import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import { attachBallHub } from '../src/ballhub.js';

test('real-match async replay buffers concurrent events and drains them ordered without duplicates', async () => {
  let persisted = [1, 2].map(seq => ({ type: 'ball', seq, deliverySeq: seq, ball: { runs: seq } }));
  const store = { state: () => ({ seq: 0 }), balls: () => [] };
  const archive = {
    lastEvent: () => persisted.at(-1)?.seq ?? 0,
    snapshot: () => null,
    async eventsAsync(_id, since) {
      const snapshot = persisted.filter(event => event.seq > since);
      if (since === 0) await new Promise(resolve => setTimeout(resolve, 35));
      return snapshot;
    },
    events: () => []
  };
  const live = { hasMatch: () => true, info: () => ({}), watch: () => () => {} };
  const server = createServer();
  const hub = attachBallHub(server, store, { archive, live });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?matchId=42&since=0`);
  const events = [];
  client.on('message', raw => {
    const event = JSON.parse(raw.toString());
    if (event.type === 'ball' || event.type === 'correction') events.push(event.seq);
  });
  try {
    await once(client, 'open');
    await new Promise(resolve => setTimeout(resolve, 5));
    persisted.push({ type: 'ball', seq: 3, deliverySeq: 3, ball: { runs: 3 } });
    hub.publishReal('42', { id: '42', score: 3 }, { stale: false });
    persisted.push({ type: 'ball', seq: 4, deliverySeq: 4, ball: { runs: 4 } });
    hub.publishReal('42', { id: '42', score: 4 }, { stale: false });
    await new Promise(resolve => setTimeout(resolve, 80));
    hub.publishReal('42', { id: '42', score: 4 }, { stale: false });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(events, [1, 2, 3, 4]);
  } finally {
    client.close();
    await new Promise(resolve => server.close(resolve));
    hub.close();
  }
});
