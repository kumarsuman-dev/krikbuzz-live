import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.js';
import { openScoreArchive } from '../src/scorearchive.js';
import { createCommentaryWorker } from '../src/commentary.js';

test('delivery commentary survives reopening the database', async () => {
  const dir=mkdtempSync(join(tmpdir(),'krik-commentary-')), path=join(dir,'test.sqlite');
  const store=openStore(path);
  store.advance(()=>0.5);
  store.close();
  const archive=openScoreArchive(path), worker=createCommentaryWorker(archive,'');
  try {
    assert.equal(archive.nextCommentaryJob().seq,1);
    worker.wake();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(archive.nextCommentaryJob(),null);
    assert.ok(archive.commentary('demo',1).text);
  } finally { await worker.close(); archive.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('a correction supersedes an in-flight commentary job', () => {
  const archive=openScoreArchive(':memory:');
  try {
    archive.ingest('42',[{id:'1',runs:1}]);
    const old=archive.nextCommentaryJob();
    archive.ingest('42',[{id:'1',runs:4}]);
    assert.equal(archive.completeCommentaryJob(old,'old','factual'),false);
    const current=archive.nextCommentaryJob();
    assert.equal(current.ball.runs,4);
    assert.equal(archive.completeCommentaryJob(current,'corrected','factual'),true);
    assert.equal(archive.commentary('sportmonks:42',1).text,'corrected');
  } finally { archive.close(); }
});
