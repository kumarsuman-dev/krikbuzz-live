import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryFacts, validateCommentary, createCommentaryWorker } from '../src/commentary.js';
import { openScoreArchive } from '../src/scorearchive.js';

test('generated sentences must match recorded delivery facts', () => {
  const facts = deliveryFacts({ batter:'A', bowler:'B', batterRuns:4, totalRuns:4, legal:true, wicket:false });
  assert.equal(validateCommentary('B bowled to A, who scored 4 runs.', facts), 'B bowled to A, who scored 4 runs.');
  for (const text of [
    'C scored 4 runs.', 'A scored 6 runs.', 'A hit a boundary.',
    'A drove through cover for 4 runs.', 'A intended to attack.',
    'A wicket fell on the delivery.', 'B took a wicket.', null
  ]) assert.equal(validateCommentary(text, facts), null, String(text));
  assert.equal(validateCommentary('A scored 4 runs.', deliveryFacts({})), null);
  assert.equal(validateCommentary('A scored 4 runs.', deliveryFacts({ batter:'A', batterRuns:4, wicket:true })), null);
});

test('malformed and unavailable model responses preserve factual commentary', async () => {
  for (const fetcher of [
    async () => ({ ok:true, json:async () => ({ choices:[{message:{content:'not JSON'}}] }) }),
    async () => ({ ok:true, json:async () => ({ choices:[{message:{content:'{"commentary":"A scored 6 runs."}'}}] }) }),
    async () => { throw Error('unavailable'); },
    async () => ({ status:503, ok:false })
  ]) {
    const archive = openScoreArchive(':memory:');
    const worker = createCommentaryWorker(archive, 'fixture-key', fetcher, {maxAttempts:1});
    try {
      archive.ingest('1', [{id:'1', batter:'A', batterRuns:4}]);
      worker.wake();
      for (let i=0; i<100 && !archive.commentary('sportmonks:1',1); i++)
        await new Promise(resolve => setTimeout(resolve, 5));
      assert.deepEqual({...archive.commentary('sportmonks:1',1)}, {
        text:'A recorded 4 runs on the delivery.', source:'factual'
      });
    } finally { await worker.close(); archive.close(); }
  }
});

test('unknown delivery outcomes do not trigger a model request', async () => {
  const archive = openScoreArchive(':memory:');
  let calls = 0;
  const worker = createCommentaryWorker(archive, 'fixture-key', async () => { calls++; });
  try {
    archive.ingest('1', [{id:'1'}]);
    worker.wake();
    for (let i=0; i<100 && !archive.commentary('sportmonks:1',1); i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(calls, 0);
    assert.equal(archive.commentary('sportmonks:1',1).source, 'factual');
  } finally { await worker.close(); archive.close(); }
});
