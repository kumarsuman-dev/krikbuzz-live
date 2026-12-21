import test from 'node:test';
import assert from 'node:assert/strict';
import { openScoreArchive } from '../src/scorearchive.js';
import { answerMatchQuestion, inningsSummary } from '../src/matchqa.js';
import { factualLine } from '../src/commentary.js';
import { openPredictions } from '../src/predictions.js';
import { createMatch, generateBall } from '../src/simulator.js';

test('archive assigns stable sequences and records provider corrections', () => {
  const archive = openScoreArchive(':memory:');
  try {
    const balls = [{id:'10',runs:1},{id:'11',runs:4}];
    assert.deepEqual(archive.ingest('42',balls).map(x=>x.seq),[1,2]);
    assert.deepEqual(archive.ingest('42',balls),[]);
    assert.equal(archive.ingest('42',[{id:'10',runs:2}])[0].correction,true);
    assert.equal(archive.deliveries('42')[0].revision,2);
  } finally { archive.close(); }
});

test('questions and summaries use recorded facts only', () => {
  const match={innings:[{number:1,team:'A',runs:100,wickets:2}],
    batting:[{innings:1,player:'B',runs:50}],bowling:[{innings:1,player:'C',wickets:2}]};
  assert.match(answerMatchQuestion(match,'Who is the top scorer?').answer,/B scored 50/);
  assert.match(answerMatchQuestion(match,'Who won yesterday?').answer,/cannot answer/);
  assert.equal(inningsSummary(match,1).highlights.length,3);
  assert.equal(factualLine({wicket:true}),'Wicket on the delivery.');
});

test('over predictions lock and score once', () => {
  const p=openPredictions(':memory:');
  try {
    const match=createMatch();
    p.createOver('fan',match,{innings:1,over:0,bucket:'6-10'});
    assert.throws(()=>p.createOver('fan',match,{innings:1,over:0,bucket:'0-5'}));
    const started=generateBall(match,()=>0.5).match;
    assert.throws(()=>p.createOver('other',started,{innings:1,over:0,bucket:'0-5'}));
    p.scoreOver('demo',1,0,6);
    p.scoreOver('demo',1,0,6);
    assert.equal(p.overHistory('fan')[0].points,10);
  } finally { p.close(); }
});

test('commentary worker saves after enqueue returns', async () => {
  const { createCommentaryWorker } = await import('../src/commentary.js');
  let saved = false;
  let resolve;
  const done = new Promise(r=>{ resolve=r; });
  const worker = createCommentaryWorker({saveCommentary(id,seq,text,source) {
    saved=true; resolve({id,seq,text,source});
  }}, '');
  worker.enqueue('demo',1,{batter:'A',runs:4});
  assert.equal(saved,false);
  const result=await done;
  assert.equal(result.source,'factual');
  assert.match(result.text,/4 runs/);
});
