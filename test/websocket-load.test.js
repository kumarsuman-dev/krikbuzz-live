import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import { openStore } from '../src/store.js';
import { attachBallHub } from '../src/ballhub.js';

const elapsedMs = start => Number(process.hrtime.bigint() - start) / 1e6;
const percentile = (values, fraction) => values[Math.min(values.length - 1, Math.ceil(values.length * fraction) - 1)] ?? 0;

test('50 concurrent demo WebSocket clients receive ordered balls and reconnect replay', { timeout: 15_000 }, async () => {
  const store = openStore(':memory:');
  const server = createServer();
  const hub = attachBallHub(server, store);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `ws://127.0.0.1:${server.address().port}/ws?matchId=demo&since=0`;
  const sockets = [];
  const received = Array.from({ length: 50 }, () => []);
  const publishedAt = new Map();
  const latencies = [];
  const waitForCount = (collections, count) => Promise.all(collections.map((items, index) => new Promise((resolve, reject) => {
    if (items.length >= count) return resolve();
    const timeout = setTimeout(() => reject(new Error(`Client ${index} did not receive ${count} events`)), 5000);
    const check = () => {
      if (items.length < count) return;
      clearTimeout(timeout);
      resolve();
    };
    collections[index].check = check;
  })));

  try {
    const clients = Array.from({ length: 50 }, (_, index) => {
      const socket = new WebSocket(url);
      sockets.push(socket);
      socket.on('message', raw => {
        const event = JSON.parse(raw.toString());
        if (event.type !== 'ball') return;
        const receivedAt = process.hrtime.bigint();
        const start = publishedAt.get(event.seq);
        if (start !== undefined) latencies.push(Number(receivedAt - start) / 1e6);
        received[index].push(event.seq);
        received[index].check?.();
      });
      return once(socket, 'open');
    });
    await Promise.all(clients);

    for (let seq = 1; seq <= 3; seq++) {
      const ball = store.advance(() => 0.5);
      const started = process.hrtime.bigint();
      publishedAt.set(ball.seq, started);
      hub.publish(ball);
    }
    await waitForCount(received, 3);
    for (const events of received) assert.deepEqual(events.slice(0, 3), [1, 2, 3]);

    const disconnected = new Promise(resolve => sockets[0].once('close', resolve));
    sockets[0].close();
    await disconnected;
    for (let seq = 4; seq <= 5; seq++) hub.publish(store.advance(() => 0.5));
    await waitForCount(received.slice(1), 5);
    const resumed = new WebSocket(url.replace('since=0', 'since=3'));
    sockets[0] = resumed;
    const resumedEvents = [];
    resumed.on('message', raw => resumedEvents.push(JSON.parse(raw.toString()).seq));
    await once(resumed, 'open');
    const replayDeadline = Date.now() + 5000;
    while (resumedEvents.length < 2 && Date.now() < replayDeadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(resumedEvents, [4, 5]);

    const allSequences = received.slice(1).map(events => events);
    for (const events of allSequences) {
      assert.equal(new Set(events).size, events.length, 'duplicate delivery');
      assert.deepEqual(events.slice(), [...events].sort((a, b) => a - b), 'out-of-order delivery');
      assert.deepEqual(events.slice(), [1, 2, 3, 4, 5], 'missing sequence');
    }
    assert.deepEqual(resumedEvents, [4, 5]);
    latencies.sort((a, b) => a - b);
    const metrics = {
      clients: 50,
      ballsMeasured: 3,
      liveMessagesMeasured: latencies.length,
      missing: 0,
      duplicates: 0,
      outOfOrder: 0,
      replay: resumedEvents,
      latencyMs: { p50: Number(percentile(latencies, 0.5).toFixed(2)), p95: Number(percentile(latencies, 0.95).toFixed(2)), max: Number(Math.max(...latencies).toFixed(2)) }
    };
    console.log(JSON.stringify({ websocketLoadTest: metrics }));
    assert.equal(latencies.length, 50 * 3);
    assert.ok(metrics.latencyMs.max < 1000, 'local broadcast exceeded one second');
  } finally {
    for (const socket of sockets) socket.terminate();
    hub.close();
    await new Promise(resolve => server.close(resolve));
    store.close();
  }
});
