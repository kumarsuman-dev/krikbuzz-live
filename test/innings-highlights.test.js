import test from 'node:test';
import assert from 'node:assert/strict';
import { completedInningsSummaries, answerMatchQuestion } from '../src/matchqa.js';
import { openScoreArchive } from '../src/scorearchive.js';
import { factualLine, createCommentaryWorker } from '../src/commentary.js';

test('only confirmed innings receive automatic highlights', () => {
  const match = {status:'live', innings:[
    {number:1,team:'North',runs:150,wickets:8},
    {number:2,team:'South',runs:10,wickets:0}
  ]};
  assert.deepEqual(completedInningsSummaries(match).map(s=>s.innings),[1]);
  assert.deepEqual(completedInningsSummaries({...match,status:'completed'}).map(s=>s.innings),[1,2]);
});

test('archived highlights follow corrected scorecards', () => {
  const archive=openScoreArchive(':memory:');
  try {
    const match={id:'1',status:'completed',innings:[{number:1,team:'North',runs:100,wickets:2}]};
    archive.saveSnapshot(match);
    assert.match(archive.snapshot('1').inningsSummaries[0].highlights[0],/100\/2/);
    match.innings[0].runs=101;
    archive.saveSnapshot(match);
    assert.match(archive.snapshot('1').inningsSummaries[0].highlights[0],/101\/2/);
  } finally { archive.close(); }
});

test('qualified questions do not silently use whole-match totals', () => {
  const match={batting:[{player:'A',runs:50}]};
  assert.match(answerMatchQuestion(match,'Who is the top scorer for South?').answer,/cannot answer/);
  assert.match(answerMatchQuestion(match,'Who is the top scorer?').answer,/A scored 50/);
});

test('commentary distinguishes extras and batter runs', () => {
  assert.match(factualLine({batter:'A',runs:1,extras:1,legal:false}),/extras/);
  assert.match(factualLine({batter:'A',runs:5,totalRuns:5,batterRuns:4}),/A recorded 4 runs/);
  assert.match(factualLine({batter:'A',runs:5}),/delivery recorded 5 runs/);
});

test('grounded generated commentary is saved for display', async () => {
  const archive=openScoreArchive(':memory:');
  const worker=createCommentaryWorker(archive,'test-key',async()=>({
    ok:true, json:async()=>({choices:[{message:{content:'{"commentary":"B bowled to A, who scored 4 runs."}'}}]})
  }));
  try {
    archive.ingest('7',[{id:'1',batter:'A',bowler:'B',batterRuns:4}]);
    worker.enqueue('sportmonks:7',1,{batter:'A',bowler:'B',batterRuns:4});
    for (let i=0;i<100 && !archive.commentary('sportmonks:7',1);i++)
      await new Promise(resolve=>setTimeout(resolve,5));
    await worker.close();
    assert.equal(archive.recentCommentary('7')[0].source,'ai-generated');
    assert.equal(archive.recentCommentary('7')[0].text,'B bowled to A, who scored 4 runs.');
  } finally { await worker.close(); archive.close(); }
});

test('invalid AI output falls back to factual commentary', async () => {
  let saved;
  const worker=createCommentaryWorker({saveCommentary(...args){saved=args;}},'test-key',async()=>({
    ok:true, json:async()=>({choices:[{message:{content:'{"index":99}'}}]})
  }));
  worker.enqueue('demo',1,{batter:'A',batterRuns:2});
  await new Promise(resolve=>setImmediate(resolve));
  await worker.close();
  assert.equal(saved[3],'factual');
  assert.match(saved[2],/A recorded 2/);
});
