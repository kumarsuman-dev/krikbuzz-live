import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.js';
import { openPredictions } from '../src/predictions.js';

test('over submissions validate, lock and persist one pick per fan and over', () => {
  const dir=mkdtempSync(join(tmpdir(),'krikbuzz-over-'));
  const path=join(dir,'db.sqlite');
  const store=openStore(path);
  let picks=openPredictions(path);
  try {
    picks.submitDemoOver('a',{innings:1,over:0,bucket:'0-5'});
    assert.throws(()=>picks.submitDemoOver('a',{innings:1,over:0,bucket:'6-10'}));
    for(const pick of [
      {innings:0,over:0,bucket:'0-5'}, {innings:1,over:-1,bucket:'0-5'},
      {innings:1,over:20,bucket:'0-5'}, {innings:1,over:0,bucket:'bad'},
      {innings:1,over:0.5,bucket:'0-5'}, {innings:1,over:3,bucket:'0-5'}
    ]) assert.throws(()=>picks.submitDemoOver('b',pick));
    store.advance(()=>0.5);
    assert.throws(()=>picks.submitDemoOver('b',{innings:1,over:0,bucket:'0-5'}),/locked/);
    picks.submitDemoOver('b',{innings:1,over:1,bucket:'11+'});
    picks.close(); picks=openPredictions(path);
    assert.equal(picks.overHistory('a')[0].bucket,'0-5');
    assert.equal(picks.overHistory('b')[0].over_number,1);
  } finally { picks.close(); store.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('over scoring is 10/3/0, immutable on repeat, and ranks settled points', () => {
  const dir=mkdtempSync(join(tmpdir(),'krikbuzz-score-'));
  const path=join(dir,'db.sqlite');
  const store=openStore(path), picks=openPredictions(path);
  try {
    for(const [fan,bucket] of [['exact','0-5'],['adjacent','6-10'],['wrong','11+']])
      picks.submitDemoOver(fan,{innings:1,over:0,bucket});
    picks.scoreOver('demo',1,0,4);
    picks.scoreOver('demo',1,0,12);
    assert.deepEqual(['exact','adjacent','wrong'].map(f=>picks.overHistory(f)[0].points),[10,3,0]);
    assert.deepEqual(picks.leaderboard().map(r=>[r.subject,r.rank,r.points]),
      [['exact',1,10],['adjacent',2,3],['wrong',3,0]]);
    assert.equal(picks.leaderboard('daily').length,3);
    assert.equal(picks.leaderboard('weekly').length,3);
  } finally { picks.close(); store.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('recovery settles finished and shortened overs and voids unplayed overs', () => {
  const dir=mkdtempSync(join(tmpdir(),'krikbuzz-recover-over-'));
  const path=join(dir,'db.sqlite');
  let store=openStore(path), picks=openPredictions(path);
  try {
    picks.submitDemoOver('first',{innings:1,over:0,bucket:'0-5'});
    for(let i=0;i<6;i++) store.advance(()=>0.04);
    picks.submitDemoOver('short',{innings:1,over:1,bucket:'0-5'});
    picks.submitDemoOver('unplayed',{innings:1,over:2,bucket:'0-5'});
    for(let i=0;i<4;i++) store.advance(()=>0.04);
    picks.close(); store.close();
    store=openStore(path); picks=openPredictions(path);
    picks.recoverDemo(store); picks.recoverDemo(store);
    assert.equal(picks.overHistory('first')[0].points,10);
    assert.equal(picks.overHistory('short')[0].points,10);
    const voided=picks.overHistory('unplayed')[0];
    assert.equal(voided.points,null);
    assert.ok(voided.settled_at);
    assert.equal(picks.leaderboard().length,2);
  } finally { picks.close(); store.close(); rmSync(dir,{recursive:true,force:true}); }
});
