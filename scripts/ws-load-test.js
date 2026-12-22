#!/usr/bin/env node
// Disposable loopback-only WebSocket fan-out/replay verification. No production
// URL is accepted and all SQLite data is created under the OS temp directory.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { openStore } from '../src/store.js';
import { createMatchServer } from '../src/server.js';
import { attachBallHub } from '../src/ballhub.js';

const count = 50;
const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-ws-load-'));
const store = openStore(join(dir, 'load.sqlite'));
const server = createMatchServer(store);
const hub = attachBallHub(server, store);
const clients = [];
const sentAt = new Map();
const latency = [];
let connectionFailures = 0;

function connect(since) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?matchId=demo&since=${since}`);
  const events = [];
  ws.on('message', raw => {
    const event = JSON.parse(raw.toString());
    if (event.type !== 'ball') return;
    events.push(event);
    const start = sentAt.get(event.seq);
    if (start != null) latency.push(Date.now() - start);
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, events }));
    ws.once('error', reject);
  });
}

async function waitFor(predicate, label) {
  const started = Date.now();
  while (Date.now() - started < 5000) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const initial = store.state('demo').seq;
  for (let i = 0; i < count; i++) {
    try { clients.push(await connect(initial)); }
    catch (error) { connectionFailures++; throw error; }
  }

  const liveCount = 8;
  for (let i = 0; i < liveCount; i++) {
    const ball = store.advance(() => 0.5);
    sentAt.set(ball.seq, Date.now());
    hub.publish(ball);
    await waitFor(() => clients.every(client => client.events.some(event => event.seq === ball.seq)), `ball ${ball.seq} at all clients`);
  }
  const expected = clients[0].events.map(event => event.seq);
  const mismatched = clients.filter(client => JSON.stringify(client.events.map(event => event.seq)) !== JSON.stringify(expected)).length;
  const duplicates = clients.reduce((sum, client) => sum + client.events.length - new Set(client.events.map(event => event.seq)).size, 0);
  const outOfOrder = clients.filter(client => client.events.some((event, i, events) => i > 0 && event.seq <= events[i - 1].seq)).length;
  const gaps = clients.reduce((sum, client) => sum + client.events.slice(1).filter((event, i) => event.seq !== client.events[i].seq + 1).length, 0);

  const reconnecting = clients[0];
  const cursor = reconnecting.events.at(-1).seq;
  reconnecting.ws.close();
  await once(reconnecting.ws, 'close');
  const missed = [];
  for (let i = 0; i < 2; i++) {
    const ball = store.advance(() => 0.5);
    hub.publish(ball);
    missed.push(ball.seq);
  }
  const resumed = await connect(cursor);
  await waitFor(() => missed.every(seq => resumed.events.some(event => event.seq === seq)), 'reconnect replay');
  const replay = resumed.events.map(event => event.seq);
  const replayOrdered = missed.every((seq, i) => replay[i] === seq);
  const next = store.advance(() => 0.5);
  sentAt.set(next.seq, Date.now());
  hub.publish(next);
  await waitFor(() => resumed.events.some(event => event.seq === next.seq), 'post-replay live event');
  const replayToLiveOrdered = JSON.stringify(resumed.events.map(event => event.seq)) === JSON.stringify([...missed, next.seq]);

  const sorted = [...latency].sort((a, b) => a - b);
  const percentile = p => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] : null;
  const report = {
    target: 'isolated local loopback fixture', clients: count, connectionFailures, liveEvents: liveCount,
    clientSequenceMismatchCount: mismatched, duplicates, outOfOrderClients: outOfOrder, gaps,
    reconnectCursor: cursor, replaySequence: missed, replayOrdered,
    replayToLiveSequence: [...missed, next.seq], replayToLiveOrdered,
    measuredClientDeliveries: latency.length,
    latencyMs: { min: sorted[0] ?? null, median: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) ?? null }
  };
  console.log(JSON.stringify(report, null, 2));
  if (mismatched || duplicates || outOfOrder || gaps || !replayOrdered || !replayToLiveOrdered) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  for (const client of clients) if (client.ws.readyState < WebSocket.CLOSING) client.ws.close();
  hub.close();
  await new Promise(resolve => server.close(resolve));
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
