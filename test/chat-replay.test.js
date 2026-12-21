import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { openChat } from '../src/chat.js';
import { openStore } from '../src/store.js';
import { attachBallHub } from '../src/ballhub.js';
import { createMatchHandler } from '../src/server.js';

test('legacy chat migrates and keyed submissions persist once without rebroadcast', () => {
  const dir=mkdtempSync(join(tmpdir(),'krikbuzz-chat-replay-'));
  const path=join(dir,'db.sqlite');
  const legacy=new DatabaseSync(path);
  legacy.exec(`CREATE TABLE match_chat (id INTEGER PRIMARY KEY AUTOINCREMENT,
    match_id TEXT NOT NULL, subject TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
    INSERT INTO match_chat(match_id,subject,text,created_at) VALUES ('demo','old','Legacy','2026-01-01');`);
  legacy.close();
  const sent=[];
  let chat=openChat(path,m=>sent.push(m));
  try {
    const options={username:'Fan',submissionKey:'request-1'};
    const first=chat.append('demo','user-1','  Good over  ',new Date(),options);
    const duplicate=chat.append('demo','user-1','Good over',new Date(),options);
    assert.equal(duplicate.id,first.id);
    assert.equal(sent.length,1);
    assert.throws(()=>chat.append('demo','user-1','  '));
    assert.throws(()=>chat.append('demo','user-1','x'.repeat(501)));
    chat.close(); chat=openChat(path);
    assert.deepEqual(chat.history('demo').map(m=>m.text),['Legacy','Good over']);
    assert.equal(chat.history('demo',first.id-1)[0].username,'Fan');
  } finally { chat.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('chat replays in order and broadcasts only to the matching real fixture', {timeout:10000}, async () => {
  const store=openStore(':memory:'), server=createServer();
  let hub;
  const chat=openChat(':memory:',m=>hub.publishChat(m));
  const archive={lastEvent:()=>0,events:()=>[],snapshot:()=>null};
  const live={hasMatch:id=>['123','456'].includes(id),watch:()=>()=>{}};
  hub=attachBallHub(server,store,{archive,live,chat});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const clients=[];
  function connect(id,since) {
    const socket=new WebSocket('ws://127.0.0.1:'+server.address().port+
      '/ws?matchId='+id+'&since=0&chatSince='+since);
    clients.push(socket);
    const messages=[];
    let wake=()=>{};
    socket.on('message',data=>{const event=JSON.parse(data.toString()); if(event.type==='chat') {
      messages.push(event.message); wake();
    }});
    return {socket,messages,wait(count) {
      return new Promise((resolve,reject)=>{
        const check=()=>{if(messages.length>=count) resolve();};
        wake=check; socket.once('error',reject); check();
      });
    }};
  }
  try {
    const first=chat.append('123','a','First');
    chat.append('456','b','Other match');
    const second=chat.append('123','a','Second');
    const a=connect('123',first.id), b=connect('456',0);
    await Promise.all([a.wait(1),b.wait(1)]);
    const third=chat.append('123','c','Third');
    hub.publishChat(second);
    hub.publishChat(third);
    await a.wait(2);
    assert.deepEqual(a.messages.map(m=>m.id),[second.id,third.id]);
    assert.deepEqual(b.messages.map(m=>m.text),['Other match']);
  } finally {
    for(const socket of clients) socket.terminate();
    hub.close(); await new Promise(resolve=>server.close(resolve));
    chat.close(); store.close();
  }
});

test('real match chat history is available only for known fixtures', async () => {
  const store=openStore(':memory:'), chat=openChat(':memory:');
  const live={hasMatch:id=>id==='123'};
  const handler=createMatchHandler(store,live,null,null,chat);
  try {
    chat.append('123','a','Hello');
    async function request(url) {
      let status,body;
      await handler({method:'GET',url},{writeHead(s){status=s;},end(b){body=JSON.parse(b);}});
      return {status,body};
    }
    const found=await request('/api/matches/123/chat');
    assert.equal(found.status,200);
    assert.equal(found.body.messages[0].text,'Hello');
    assert.equal((await request('/api/matches/456/chat')).status,404);
    assert.equal((await request('/api/matches/123/chat?since=no')).status,400);
  } finally { chat.close(); store.close(); }
});
