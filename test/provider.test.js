import test from 'node:test';
import assert from 'node:assert/strict';
import { createProvider, normalizeFixture } from '../src/provider.js';
import { calculatedInsights } from '../src/insights.js';

test('provider maps source scores without filling missing values', () => {
  const fixture = normalizeFixture({ id: 42, localteam: {id: 1, name: 'A'}, visitorteam: {id: 2, name: 'B'}, runs: [{team_id: 1, score: 80, wickets: 2, overs: 10}] }, new Set(['42']));
  assert.equal(fixture.status, 'live');
  assert.equal(fixture.innings[0].team, 'A');
  assert.equal(fixture.innings[0].runs, 80);
  assert.equal(fixture.batting.length, 0);
  assert.equal(calculatedInsights(fixture).facts[0].text, 'A run rate is 8.00.');
});

test('missing credentials do not generate fixtures', async () => {
  const provider = createProvider('');
  assert.equal(provider.configured, false);
  await assert.rejects(provider.list(), /not configured/);
});

test('provider list uses live IDs and paginated fixtures', async () => {
  const urls = [];
  const provider = createProvider('test', async url => {
    urls.push(url);
    const data = url.pathname.endsWith('livescores') ? [{id: 1}] : [{id: 2, status: 'Finished'}];
    return {ok: true, json: async () => ({data, pagination: {has_more: false}})};
  });
  const matches = await provider.list();
  assert.equal(matches.length, 2);
  assert.equal(matches[0].status, 'live');
  assert.equal(matches[1].status, 'completed');
  assert.equal(urls.length, 2);
});
