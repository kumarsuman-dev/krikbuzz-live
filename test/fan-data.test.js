import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.js';
import { openPredictions } from '../src/predictions.js';
import { openChat } from '../src/chat.js';
import { createMatchHandler } from '../src/server.js';

test('submission reads current match state and scores into leaderboard', () => {
  const dir=mkdtempSync(join(tmpdir(),'krikbuzz-pred-'));
  const path=join(dir,'test.sqlite');
  const store=openStore(path), predictions=openPredictions(path);
  try {
    predictions.submitDemoOver('fan-a',{innings:1,over:0,bucket:'6-10'});
    assert.throws(()=>predictions.submitDemoOver('fan-a',{innings:1,over:0,bucket:'0-5'}));
    for(let i=0;i<6;i++) store.advance(()=>0.5);
    assert.throws(()=>predictions.submitDemoOver('fan-b',{innings:1,over:0,bucket:'0-5'}));
    predictions.scoreOver('demo',1,0,6);
    assert.equal(predictions.overHistory('fan-a')[0].points,10);
    assert.equal(predictions.leaderboard()[0].points,10);
  } finally { predictions.close(); store.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('chat persists, emits once and exposes ordered history', async () => {
  const dir=mkdtempSync(join(tmpdir(),'krikbuzz-chat-'));
  const path=join(dir,'test.sqlite');
  const events=[];
  let chat=openChat(path,m=>events.push(m));
  const store=openStore(':memory:');
  try {
    const first=chat.append('demo','fan-a','First');
    chat.append('demo','fan-b','Second');
    chat.close(); chat=openChat(path);
    assert.equal(events.length,2);
    assert.deepEqual(chat.history('demo',first.id).map(m=>m.text),['Second']);
    const handler=createMatchHandler(store,undefined,null,null,chat);
    let status,body;
    await handler({method:'GET',url:'/api/matches/demo/chat?since='+first.id},{
      writeHead(s){status=s;},end(b){body=JSON.parse(b);}
    });
    assert.equal(status,200);
    assert.equal(body.messages[0].text,'Second');
  } finally { chat.close(); store.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('prediction overview aggregates recorded picks without account identifiers', () => {
  const path=':memory:';
  const store=openStore(path), predictions=openPredictions(path);
  try {
    const match=store.state();
    predictions.createOver('fan-a',match,{innings:1,over:0,bucket:'0-5'});
    predictions.createOver('fan-b',match,{innings:1,over:0,bucket:'0-5'});
    predictions.scoreOver('demo',1,0,2);
    const overview=predictions.overOverview(match);
    assert.equal(overview.currentOver,0);
    assert.equal(overview.rows[0].predictions,2);
    assert.equal(overview.rows[0].settled,2);
    assert.equal(JSON.stringify(overview).includes('fan-a'),false);
  } finally { predictions.close(); store.close(); }
});
