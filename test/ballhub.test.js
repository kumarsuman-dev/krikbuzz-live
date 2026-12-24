import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { openStore } from '../src/store.js';
import { attachBallHub } from '../src/ballhub.js';

test('WebSocket replays missed balls before live events and ignores repeat publication', {timeout:10000}, async () => {
  const store = openStore(':memory:');
  const server = createServer();
  const hub = attachBallHub(server,store);
  await new Promise((resolve,reject)=>{server.once('error',reject); server.listen(0,'127.0.0.1',resolve);});
  let client;
  try {
    store.advance(()=>0.5);
    store.advance(()=>0.5);
    const third=store.advance(()=>0.5);
    const received=[];
    client=new WebSocket('ws://127.0.0.1:'+server.address().port+'/ws?matchId=demo&since=1');
    const done=new Promise((resolve,reject)=>{
      client.on('error',reject);
      client.on('message',data=>{
        received.push(JSON.parse(data.toString()));
        if(received.length===3) resolve();
      });
    });
    await new Promise((resolve,reject)=>{client.once('open',resolve);client.once('error',reject);});
    hub.publish(third);
    const fourth=store.advance(()=>0.5);
    hub.publish(fourth);
    hub.publish(fourth);
    await done;
    assert.deepEqual(received.map(x=>x.seq),[2,3,4]);
    assert.ok(received.every(x=>x.type==='ball'));
  } finally {
    client?.terminate(); hub.close();
    await new Promise(resolve=>server.close(resolve)); store.close();
  }
});

test('unknown match cursor receives a failed upgrade', {timeout:10000}, async () => {
  const store=openStore(':memory:'), server=createServer(), hub=attachBallHub(server,store);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  try {
    const client=new WebSocket('ws://127.0.0.1:'+server.address().port+'/ws?matchId=unknown&since=0');
    await new Promise(resolve=>client.on('error',resolve));
  } finally {
    hub.close(); await new Promise(resolve=>server.close(resolve)); store.close();
  }
});

test('WebSocket channel is read-only and rejects oversized inbound payloads', { timeout: 10000 }, async () => {
  const store = openStore(':memory:'), server = createServer(), hub = attachBallHub(server, store);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const url = 'ws://127.0.0.1:' + server.address().port + '/ws?matchId=demo&since=0';
  let client;
  try {
    client = new WebSocket(url);
    await new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
    const closed = new Promise(resolve => client.once('close', (code) => resolve(code)));
    client.send('not a server command');
    assert.equal(await closed, 1008);

    client = new WebSocket(url);
    await new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
    const oversized = new Promise(resolve => client.once('close', code => resolve(code)));
    client.send('x'.repeat(2048));
    assert.equal(await oversized, 1009);
  } finally {
    client?.terminate(); hub.close();
    await new Promise(resolve => server.close(resolve)); store.close();
  }
});

test('persisted chat is broadcast to demo subscribers', {timeout:10000}, async () => {
  const { openChat } = await import('../src/chat.js');
  const store=openStore(':memory:'), server=createServer(), hub=attachBallHub(server,store);
  const chat=openChat(':memory:',message=>hub.publishChat(message));
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const client=new WebSocket('ws://127.0.0.1:'+server.address().port+'/ws?matchId=demo&since=0');
  try {
    await new Promise((resolve,reject)=>{client.once('open',resolve);client.once('error',reject);});
    const received=new Promise((resolve,reject)=>{
      client.once('message',data=>resolve(JSON.parse(data.toString())));
      client.once('error',reject);
    });
    const message=chat.append('demo','fan-a','Great over');
    const event=await received;
    assert.equal(event.type,'chat');
    assert.equal(event.message.id,message.id);
    assert.equal(chat.history('demo')[0].text,'Great over');
  } finally {
    client.terminate(); hub.close();
    await new Promise(resolve=>server.close(resolve));
    chat.close(); store.close();
  }
});

test('a disconnected client resumes after its last received sequence', {timeout:10000}, async () => {
  const store=openStore(':memory:'), server=createServer(), hub=attachBallHub(server,store);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const base='ws://127.0.0.1:'+server.address().port+'/ws?matchId=demo&since=';
  let client;
  function connect(since,count) {
    client=new WebSocket(base+since);
    const messages=[];
    return new Promise((resolve,reject)=>{
      client.on('error',reject);
      client.on('message',data=>{
        messages.push(JSON.parse(data.toString()).seq);
        if(messages.length===count) resolve(messages);
      });
    });
  }
  try {
    const first=connect(0,1);
    await new Promise((resolve,reject)=>{client.once('open',resolve);client.once('error',reject);});
    hub.publish(store.advance(()=>0.5));
    assert.deepEqual(await first,[1]);
    await new Promise(resolve=>{client.once('close',resolve);client.close();});
    store.advance(()=>0.5); store.advance(()=>0.5);
    const resumed=connect(1,3);
    await new Promise((resolve,reject)=>{client.once('open',resolve);client.once('error',reject);});
    hub.publish(store.advance(()=>0.5));
    assert.deepEqual(await resumed,[2,3,4]);
  } finally {
    client?.terminate();hub.close();
    await new Promise(resolve=>server.close(resolve));store.close();
  }
});
