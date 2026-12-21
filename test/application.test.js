import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { openStore } from '../src/store.js';
import { openPredictions } from '../src/predictions.js';
import { openChat } from '../src/chat.js';
import { openScoreArchive } from '../src/scorearchive.js';

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('application HTTP, replay and commentary survive a process restart', {timeout:20000}, async () => {
  const dir=mkdtempSync(join(tmpdir(),'krik-app-')), path=join(dir,'test.sqlite');
  const store=openStore(path), predictions=openPredictions(path), chat=openChat(path);
  predictions.submitDemoOver('test-fan',{innings:1,over:0,bucket:'6-10'});
  for(let i=0;i<6;i++) store.advance(()=>0.5);
  predictions.scoreOver('demo',1,0,6);
  chat.append('demo','test-fan','Test message');
  const seededArchive=openScoreArchive(path);
  seededArchive.observe({id:'123',source:'test-fixture',status:'live',teams:[{name:'A'},{name:'B'}],
    innings:[{number:1,team:'A',runs:4,wickets:0}],balls:[
      {id:'10',innings:1,totalRuns:4,batterRuns:4,legal:true,wicket:false}
    ]});
  seededArchive.close();
  chat.close(); predictions.close(); store.close();
  const portServer=createServer();
  await new Promise(resolve=>portServer.listen(0,'127.0.0.1',resolve));
  const port=portServer.address().port;
  await new Promise(resolve=>portServer.close(resolve));
  const base='http://127.0.0.1:'+port;
  let child, exited, output='';
  async function start() {
    output='';
    child=spawn(process.execPath,['src/server.js'],{env:{...process.env,PORT:String(port),
      DATABASE_PATH:path,CRICKET_API_TOKEN:'',OPENAI_API_KEY:'',NEWS_RSS_URL:'',NEWS_PUBLISHER:''}});
    child.stdout.on('data',chunk=>output+=chunk);
    child.stderr.on('data',chunk=>output+=chunk);
    exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
    for(let i=0;i<100;i++) {
      if(child.exitCode!==null) throw Error(output);
      try { if((await fetch(base+'/api/health')).ok) return; } catch {}
      await pause(50);
    }
    throw Error('Startup timed out: '+output);
  }
  async function stop() {
    if(!child) return;
    child.kill('SIGTERM');
    const result=await exited;
    child=null;
    assert.equal(result.code,0,output);
  }
  async function json(route) {
    const response=await fetch(base+route);
    assert.equal(response.status,200,route);
    return response.json();
  }
  try {
    await start();
    const recovered=await json('/api/real/matches/123');
    assert.equal(recovered.stale,true);
    assert.equal(recovered.seq,1);
    assert.equal(recovered.match.innings[0].runs,4);
    assert.deepEqual(await json('/api/health'),{status:'ok'});
    assert.equal((await json('/api/matches')).matches[0].id,'demo');
    assert.deepEqual((await json('/api/matches/demo/balls?since=3')).balls.slice(0,3).map(b=>b.seq),[4,5,6]);
    assert.equal((await json('/api/leaderboard')).rankings[0].points,10);
    assert.equal((await json('/api/matches/demo/chat')).messages[0].text,'Test message');
    await stop();
    await start();
    const socket=new WebSocket('ws://127.0.0.1:'+port+'/ws?matchId=demo&since=3');
    const replay=await new Promise((resolve,reject)=>{
      const seq=[]; socket.on('error',reject);
      socket.on('message',data=>{seq.push(JSON.parse(data.toString()).seq); if(seq.length===3) {socket.close();resolve(seq);}});
    });
    assert.deepEqual(replay,[4,5,6]);
    await stop();
    const archive=openScoreArchive(path);
    try {
      for(let seq=1;seq<=6;seq++) assert.ok(archive.commentary('demo',seq));
      assert.equal(archive.nextCommentaryJob(),null);
    } finally { archive.close(); }
  } finally {
    if(child) await stop();
    rmSync(dir,{recursive:true,force:true});
  }
});
