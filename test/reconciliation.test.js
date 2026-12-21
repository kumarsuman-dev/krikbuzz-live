import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileDeliveries } from '../src/reconciliation.js';

test('compares only explicitly matched delivery totals', () => {
  const match={innings:[{number:1,runs:5},{number:2,runs:9}],balls:[
    {innings:1,totalRuns:4},{innings:1,totalRuns:1},{innings:2,totalRuns:null}
  ]};
  const checks=reconcileDeliveries(match);
  assert.equal(checks[0].comparison,'matches');
  assert.equal(checks[1].comparison,'unavailable');
  match.innings[0].runs=6;
  assert.equal(reconcileDeliveries(match)[0].comparison,'differs');
});

test('matches numbered provider innings and reports legal-ball and wicket differences',()=>{
  const match={innings:[{number:1,runs:5,wickets:0,overs:'0.1'}],
    balls:[{innings:'S1',totalRuns:4,batterRuns:4,legal:true,wicket:true},
      {innings:'S1',totalRuns:1,batterRuns:0,legal:true,wicket:false}]};
  const [check]=reconcileDeliveries(match);
  assert.deepEqual(check.differences,['wickets','legal balls']);
  assert.equal(check.comparison,'differs');
  assert.equal(check.extras,1);
  assert.equal(check.runRate,15);
});
