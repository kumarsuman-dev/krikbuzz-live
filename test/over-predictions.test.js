import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.js';
import { openPredictions } from '../src/predictions.js';

function seedMatch(path, store, id) {
  const match = { ...structuredClone(store.state('demo')), id };
  const db = new DatabaseSync(path);
  try { db.prepare('INSERT INTO match_state(id, seq, state) VALUES (?, ?, ?)').run(id, match.seq, JSON.stringify(match)); }
  finally { db.close(); }
  return match;
}

function updateMatch(path, match, rowId = match.id) {
  const db = new DatabaseSync(path);
  try { db.prepare('UPDATE match_state SET seq = ?, state = ? WHERE id = ?').run(match.seq, JSON.stringify(match), rowId); }
  finally { db.close(); }
}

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

test('SQLite submits against a unique match, associates the user, and enforces match/innings/over rules', () => {
  const dir=mkdtempSync(join(tmpdir(),'krikbuzz-match-over-'));
  const path=join(dir,'db.sqlite');
  const store=openStore(path), picks=openPredictions(path);
  const match=seedMatch(path,store,'prediction-fixture-sqlite');
  try {
    picks.submitOver(match.id,'fixture-fan',{innings:1,over:1,bucket:'6-10'},{userId:'fixture-user-id'});
    const saved=picks.overHistory('fixture-fan')[0];
    assert.equal(saved.match_id,match.id);
    assert.equal(saved.user_id,'fixture-user-id');
    assert.throws(()=>picks.submitOver(match.id,'fixture-fan',{innings:1,over:1,bucket:'0-5'}),/UNIQUE constraint/);
    assert.throws(()=>picks.submitOver('missing-fixture','other',{innings:1,over:0,bucket:'0-5'}),/Match unavailable/);
    updateMatch(path,{...match,id:'different-fixture'},match.id);
    assert.throws(()=>picks.submitOver(match.id,'other',{innings:1,over:0,bucket:'0-5'}),/Match unavailable/);
    updateMatch(path,match);
    assert.throws(()=>picks.submitOver(match.id,'other',{innings:0,over:0,bucket:'0-5'}),/Invalid over prediction/);
    assert.throws(()=>picks.submitOver(match.id,'other',{innings:2,over:0,bucket:'0-5'}),/Over locked/);
    assert.throws(()=>picks.submitOver(match.id,'other',{innings:1,over:20,bucket:'0-5'}),/Invalid over prediction/);
    assert.throws(()=>picks.submitOver(match.id,'other',{innings:1,over:0,bucket:'wide'}),/Invalid over prediction/);

    const started={...match,score:{...match.score,legalBalls:1},overRuns:1};
    updateMatch(path,started);
    assert.throws(()=>picks.submitOver(match.id,'late-fan',{innings:1,over:0,bucket:'0-5'}),/Over locked/);
    picks.submitOver(match.id,'next-fan',{innings:1,over:1,bucket:'11+'});
    assert.equal(picks.overHistory('next-fan')[0].match_id,match.id);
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

test('SQLite unique-match settlement is idempotent and leaderboard remains match-scoped', () => {
  const dir=mkdtempSync(join(tmpdir(),'krikbuzz-match-score-'));
  const path=join(dir,'db.sqlite');
  const store=openStore(path), picks=openPredictions(path);
  const first=seedMatch(path,store,'prediction-fixture-alpha');
  const second=seedMatch(path,store,'prediction-fixture-beta');
  try {
    for(const [fan,bucket] of [['alpha-exact','0-5'],['alpha-adjacent','6-10'],['alpha-incorrect','11+']])
      picks.submitOver(first.id,fan,{innings:1,over:0,bucket},{userId:fan});
    picks.submitOver(second.id,'beta-fan',{innings:1,over:0,bucket:'6-10'},{userId:'beta-fan'});
    picks.scoreOver(first.id,1,0,4);
    picks.scoreOver(first.id,1,0,20);
    picks.scoreOver(second.id,1,0,8);
    assert.deepEqual(['alpha-exact','alpha-adjacent','alpha-incorrect'].map(fan=>picks.overHistory(fan)[0].points),[10,3,0]);
    assert.deepEqual(picks.leaderboardForMatch(first.id).map(row=>[row.subject,row.points]),[
      ['alpha-exact',10],['alpha-adjacent',3],['alpha-incorrect',0]
    ]);
    assert.deepEqual(picks.leaderboardForMatch(second.id).map(row=>[row.subject,row.points]),[['beta-fan',10]]);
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

test('match leaderboard includes only settled predictions for the requested match', () => {
  const dir=mkdtempSync(join(tmpdir(),'krikbuzz-match-rank-'));
  const path=join(dir,'db.sqlite');
  const picks=openPredictions(path);
  const now=new Date('2026-12-22T12:00:00.000Z');
  const fixture=(id, team) => ({id, startsAt:'2026-12-20T12:00:00.000Z', status:'upcoming', teams:[{id:team}]});
  try {
    picks.create('fan-a',fixture('match-a','A'),{kind:'winner',value:'A'},new Date('2026-12-19T00:00:00.000Z'));
    picks.create('fan-a',fixture('match-b','B'),{kind:'winner',value:'B'},new Date('2026-12-19T00:00:00.000Z'));
    picks.create('fan-b',fixture('match-b','B'),{kind:'winner',value:'B'},new Date('2026-12-19T00:00:00.000Z'));
    picks.evaluate({id:'match-a',status:'completed',winnerId:'A',innings:[]},now);
    picks.evaluate({id:'match-b',status:'completed',winnerId:'B',innings:[]},now);
    assert.deepEqual(picks.leaderboardForMatch('match-a').map(row=>[row.subject,row.points]),[['fan-a',10]]);
    assert.deepEqual(picks.leaderboardForMatch('match-b').map(row=>[row.subject,row.points]),[['fan-a',10],['fan-b',10]]);
    assert.equal(picks.leaderboard().length,2);
  } finally { picks.close(); rmSync(dir,{recursive:true,force:true}); }
});
