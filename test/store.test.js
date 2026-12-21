import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/store.js';

test('persisted deliveries replay in sequence after cursor', () => {
  const store = openStore(':memory:');
  try {
    store.advance(() => 0.5);
    store.advance(() => 0.5);
    store.advance(() => 0.5);
    assert.equal(store.state().seq, 3);
    assert.deepEqual(store.balls('demo', 1).map(ball => ball.seq), [2, 3]);
    assert.equal(store.state('unknown'), null);
  } finally { store.close(); }
});
