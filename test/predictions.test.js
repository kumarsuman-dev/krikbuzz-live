import test from 'node:test';
import assert from 'node:assert/strict';
import { openPredictions } from '../src/predictions.js';

test('predictions lock at start and settle from completed provider results', () => {
  const p = openPredictions(':memory:');
  const fixture = { id: '123', status: 'upcoming', startsAt: '2026-01-02T12:00:00Z', teams: [{id: 1}, {id: 2}] };
  const before = new Date('2026-01-02T11:00:00Z');
  try {
    p.create('fan-a', fixture, {kind: 'winner', value: 1}, before);
    p.create('fan-a', fixture, {kind: 'innings', innings: 1, value: 180}, before);
    assert.throws(() => p.create('fan-a', fixture, {kind: 'winner', value: 2}, before));
    assert.throws(() => p.create('fan-b', fixture, {kind: 'winner', value: 1}, new Date(fixture.startsAt)));
    p.evaluate({...fixture, status: 'live', winnerId: 1});
    assert.equal(p.leaderboard().length, 0);
    p.evaluate({...fixture, status: 'completed', winnerId: 1, innings: [{number: 1, runs: 175}]}, before);
    p.evaluate({...fixture, status: 'completed', winnerId: 1, innings: [{number: 1, runs: 175}]}, before);
    assert.equal(p.history('fan-a').length, 2);
    assert.equal(p.leaderboard('daily', before)[0].points, 15);
    assert.equal(p.leaderboard('weekly', before)[0].accuracy, 0.5);
  } finally { p.close(); }
});
