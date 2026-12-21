import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/store.js';
import { createMatchHandler } from '../src/server.js';

test('match and replay routes use persisted state', () => {
  const store = openStore(':memory:');
  const handler = createMatchHandler(store);
  function get(url) {
    const result = {};
    handler({ method: 'GET', url }, {
      writeHead(status) { result.status = status; },
      end(body) { result.body = JSON.parse(body); }
    });
    return result;
  }
  try {
    store.advance(() => 0.5);
    assert.deepEqual(get('/api/health').body, { status: 'ok' });
    assert.equal(get('/api/matches/demo/balls?since=0').body.balls[0].seq, 1);
    assert.equal(get('/api/matches/demo/balls?since=-1').status, 400);
    assert.equal(get('/api/matches/missing').status, 404);
  } finally { store.close(); }
});
