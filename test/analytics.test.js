import test from 'node:test';
import assert from 'node:assert/strict';
import { partnershipHistory } from '../src/partnerships.js';
import { aggregateTournament } from '../src/tournament.js';
import { createRankings } from '../src/rankings.js';

test('partnerships use explicit pair and delivery values', () => {
  const balls = [
    {id:'1',innings:'S1',batterId:1,nonStrikerId:2,batter:'A',nonStriker:'B',totalRuns:4,batterRuns:4,legal:true},
    {id:'2',innings:'S1',batterId:2,nonStrikerId:1,batter:'B',nonStriker:'A',totalRuns:1,batterRuns:1,legal:true,wicket:true},
    {id:'3',innings:'S1',batterId:3,nonStrikerId:1,batter:'C',nonStriker:'A',totalRuns:0,batterRuns:0,legal:true}
  ];
  const groups = partnershipHistory(balls,'live');
  assert.equal(groups.length,2);
  assert.equal(groups[0].runs,5);
  assert.equal(groups[0].balls,2);
  assert.equal(groups[0].batters[1].runs,1);
  assert.equal(groups[1].current,true);
});
test('missing partnership data stays unavailable', () => {
  assert.equal(partnershipHistory([{id:'1',innings:1,batterId:1}], 'live').length,0);
  const [group] = partnershipHistory([{id:'1',innings:1,batterId:1,nonStrikerId:2}], 'live');
  assert.equal(group.runs,null);
  assert.equal(group.balls,null);
});
test('tournament totals aggregate only known player figures', () => {
  const data=aggregateTournament([{batting:[{playerId:1,player:'A',runs:12}],bowling:[{playerId:2,player:'B',wickets:2}]},
    {batting:[{playerId:1,player:'A',runs:20}],bowling:[]}]);
  assert.equal(data.runScorers[0].runs,32);
  assert.equal(data.wicketTakers[0].wickets,2);
});
test('rankings never invent a missing feed', async () => {
  assert.deepEqual((await createRankings('').get()).rankings,[]);
});
