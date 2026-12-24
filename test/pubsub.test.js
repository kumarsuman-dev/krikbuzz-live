import test from 'node:test';
import assert from 'node:assert/strict';
import { createPubSub, isValidPubSubEnvelope } from '../src/pubsub.js';

test('remote Redis requires TLS and never logs a rejected credential URL', () => {
  const logs = [];
  const secretUrl = 'redis://private-user:private-password@redis.example.test:6379';
  const pubsub = createPubSub({ redisUrl: secretUrl, logger: message => logs.push(message) });
  assert.equal(pubsub.configured, false);
  assert.ok(logs.length);
  assert.ok(logs.every(message => !message.includes('private-password') && !message.includes('private-user')));
  pubsub.close();
});

test('Redis event envelopes accept only match-scoped known event shapes', () => {
  assert.equal(isValidPubSubEnvelope({ instanceId: 'node-a', matchId: 'demo', event: {
    kind: 'ball', ball: { matchId: 'demo', seq: 4 }
  } }), true);
  assert.equal(isValidPubSubEnvelope({ instanceId: 'node-a', matchId: 'demo', event: {
    kind: 'chat', message: { match_id: 'demo', id: 7, text: 'Hello' }
  } }), true);
  assert.equal(isValidPubSubEnvelope({ instanceId: 'node-a', matchId: '42', event: {
    kind: 'real-sync', match: { id: '42' }, state: { seq: 9, stale: false }
  } }), true);
  assert.equal(isValidPubSubEnvelope({ instanceId: 'node-a', matchId: 'demo', event: {
    kind: 'ball', ball: { matchId: 'other', seq: 4 }
  } }), false);
  assert.equal(isValidPubSubEnvelope({ instanceId: 'node-a', matchId: 'demo', event: {
    kind: 'chat', message: { match_id: 'demo', id: 7, text: 'x'.repeat(501) }
  } }), false);
  assert.equal(isValidPubSubEnvelope({ instanceId: 'node-a', matchId: '../../admin', event: { kind: 'unknown' } }), false);
});
