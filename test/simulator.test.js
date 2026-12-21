import test from 'node:test';
import assert from 'node:assert/strict';
import { createMatch, generateBall } from '../src/simulator.js';

test('wide does not count as a legal ball', () => {
  const { match, ball } = generateBall(createMatch(), () => 0);
  assert.equal(ball.extras, 1);
  assert.equal(match.score.legalBalls, 0);
  assert.equal(match.score.runs, 1);
});

test('overs and innings advance while sequence remains monotonic', () => {
  let match = createMatch();
  for (let i = 1; i <= 240; i++) {
    const result = generateBall(match, () => 0.5);
    match = result.match;
    assert.equal(result.ball.seq, i);
    if (i === 6) assert.equal(result.ball.completedOverRuns, 6);
    if (i === 120) assert.equal(match.innings, 2);
    if (i === 240) assert.equal(result.ball.matchEnded, true);
  }
  assert.equal(match.innings, 1);
});
