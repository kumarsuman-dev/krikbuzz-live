import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyInnings, applyDelivery, scoreDisplay, predictionPoints } from '../src/cricket.js';

test('illegal deliveries add extras without advancing overs', () => {
  let state = applyDelivery(emptyInnings(), { runs: 0, extras: 1, legal: false });
  for (let i = 0; i < 6; i++) state = applyDelivery(state, { runs: 1 });
  assert.deepEqual(scoreDisplay(state), { runs: 7, wickets: 0, legalBalls: 6, overs: '1.0', runRate: 7 });
});

test('innings ends at ten wickets or twenty overs', () => {
  assert.throws(() => applyDelivery({ runs: 0, wickets: 10, legalBalls: 0 }, { runs: 0 }));
  assert.throws(() => applyDelivery({ runs: 0, wickets: 0, legalBalls: 120 }, { runs: 0 }));
});

test('prediction buckets award exact and adjacent points', () => {
  assert.equal(predictionPoints('6-10', 8), 10);
  assert.equal(predictionPoints('6-10', 2), 3);
  assert.equal(predictionPoints('0-5', 12), 0);
});
