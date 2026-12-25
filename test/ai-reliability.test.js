import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openScoreArchive } from '../src/scorearchive.js';
import { createCommentaryWorker } from '../src/commentary.js';
import { answerMatchQuestion } from '../src/matchqa.js';

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check) {
  for(let i=0;i<100;i++) { if(check()) return; await pause(10); }
  assert.fail('Timed out waiting for worker');
}

test('rate-limited commentary persists fallback and resumes after restart', async () => {
  const dir=mkdtempSync(join(tmpdir(),'krik-ai-retry-')), path=join(dir,'db.sqlite');
  let archive=openScoreArchive(path);
  archive.ingest('1',[{id:'1',batter:'A',batterRuns:4}]);
  let worker=createCommentaryWorker(archive,'test',async()=>({status:429,ok:false}),{retryDelay:100});
  try {
    worker.wake();
    await until(()=>Boolean(archive.commentary('sportmonks:1',1)));
    assert.equal(archive.commentary('sportmonks:1',1).source,'factual');
    assert.ok(archive.commentaryCooldown()>0);
    await worker.close(); archive.close();
    archive=openScoreArchive(path);
    worker=createCommentaryWorker(archive,'test',async()=>({
      ok:true,json:async()=>({choices:[{message:{content:'{"commentary":"A scored 4 runs."}'}}]})
    }),{retryDelay:5});
    worker.wake();
    await until(()=>archive.commentary('sportmonks:1',1)?.source==='ai-generated');
    assert.equal(archive.nextCommentaryJob(),null);
  } finally { await worker.close(); archive.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('summary jobs select only recorded highlights and reject stale corrections', async () => {
  const archive=openScoreArchive(':memory:');
  const match={id:'7',status:'completed',innings:[{number:1,team:'North',runs:100,wickets:2}],
    batting:[{innings:1,player:'A',runs:50}],bowling:[{innings:1,player:'B',wickets:2}]};
  archive.saveSnapshot(match);
  const old=archive.nextSummaryJob();
  match.innings[0].runs=101;
  archive.saveSnapshot(match);
  archive.completeSummaryJob(old,{summary:'stale',highlights:[],source:'ai-selected'});
  assert.match(archive.inningsHighlights('7',1).summary,/101/);
  const worker=createCommentaryWorker(archive,'test',async()=>({
    ok:true,json:async()=>({choices:[{message:{content:'{"order":[0,2,1]}'}}]})
  }));
  try {
    worker.wake();
    await until(()=>archive.inningsHighlights('7',1).source==='ai-selected');
    assert.deepEqual(archive.inningsHighlights('7',1).highlights,
      ['North scored 101/2.','B took 2 wickets.','A scored 50 runs.']);
    assert.equal(archive.nextSummaryJob(),null);
  } finally { await worker.close(); archive.close(); }
});

test('factual questions use scorecards and complete recorded overs only', () => {
  const balls=Array.from({length:6},(_,i)=>({innings:'S1',over:'2.'+(i+1),legal:true,totalRuns:1,wicket:false}));
  balls.push({innings:'S1',over:'3.1',legal:true,totalRuns:4,wicket:false});
  const match={innings:[{number:1,overs:'3.1',wickets:2}],balls};
  assert.match(answerMatchQuestion(match,'How many overs have been completed?').answer,/3 complete overs and 1 legal balls/);
  assert.match(answerMatchQuestion(match,'How many wickets have fallen?').answer,/2 wickets/);
  assert.match(answerMatchQuestion(match,'What happened in the previous over?').answer,/Over 3 recorded 6 runs and 0 wickets/);
  assert.match(answerMatchQuestion({...match,balls:balls.slice(1)},'What happened in the previous over?').answer,/cannot answer/);
  assert.match(answerMatchQuestion(match,'How many wickets for North?').answer,/cannot answer/);
});

test('failed model attempts are bounded and leave factual commentary', async () => {
  const archive=openScoreArchive(':memory:');
  archive.ingest('1',[{id:'1',batter:'A',batterRuns:2}]);
  let calls=0;
  const worker=createCommentaryWorker(archive,'test',async()=>{calls++;throw Error('timeout');},
    {retryDelay:5,maxAttempts:2,timeoutMs:10,model:'test-model'});
  try {
    worker.wake();
    await until(()=>calls===2 && archive.nextCommentaryJob()===null && archive.nextCommentaryTime()===null);
    assert.equal(archive.commentary('sportmonks:1',1).source,'factual');
    assert.equal(calls,2);
  } finally { await worker.close(); archive.close(); }
});

test('model timeout falls back and repeated enqueue does not replace the job', async () => {
  const archive=openScoreArchive(':memory:');
  const ball={id:'1',batter:'A',batterRuns:4};
  archive.ingest('1',[ball]);
  const first=archive.nextCommentaryJob();
  archive.queueCommentary('sportmonks:1',1,ball);
  assert.equal(archive.nextCommentaryJob().version,first.version);
  const worker=createCommentaryWorker(archive,'test',async(_url,{signal})=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }),{timeoutMs:10,maxAttempts:1});
  try {
    worker.wake();
    await until(()=>Boolean(archive.commentary('sportmonks:1',1)));
    assert.equal(archive.commentary('sportmonks:1',1).source,'factual');
    archive.queueCommentary('sportmonks:1',1,ball);
    assert.equal(archive.nextCommentaryJob(),null);
  } finally { await worker.close(); archive.close(); }
});
