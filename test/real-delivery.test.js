import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { openScoreArchive } from '../src/scorearchive.js';
import { openStore } from '../src/store.js';
import { attachBallHub } from '../src/ballhub.js';
import { createLiveService } from '../src/live.js';

const ball=(id,totalRuns,batterRuns=totalRuns,legal=true,wicket=false)=>({id:String(id),
  innings:1,totalRuns,batterRuns,legal,wicket});
const match=(id,balls,runs=0)=>({id:String(id),status:'live',teams:[{name:'A'},{name:'B'}],
  innings:[{number:1,team:'A',runs,wickets:0}],balls,batting:[],bowling:[]});

test('real observations persist ordered events, deduplicate and retain corrections across restart',()=>{
  const dir=mkdtempSync(join(tmpdir(),'krik-real-')), path=join(dir,'data.sqlite');
  let archive=openScoreArchive(path);
  try {
    const first=match('42',[ball(10,4),ball(11,1,0,false),ball(12,0,0,true,true)],5);
    first.innings[0].wickets=1;
    assert.deepEqual(archive.observe(first).map(e=>e.seq),[1,2,3]);
    assert.deepEqual(archive.observe(first),[]);
    assert.deepEqual(first.deliveryReconciliation[0],{innings:1,observedRuns:5,deliveries:3,
      legalBalls:2,wickets:1,extras:1,runRate:15,differences:[],comparison:'matches'});
    const corrected=match('42',[ball(10,6),ball(13,2)],9);
    assert.deepEqual(archive.observe(corrected).map(e=>[e.seq,e.correction]),[[4,true],[5,false]]);
    assert.equal(corrected.deliveryReconciliation[0].observedRuns,9);
    assert.deepEqual(archive.events('42').map(e=>[e.seq,e.type,e.deliverySeq]),
      [[1,'ball',1],[2,'ball',2],[3,'ball',3],[4,'correction',1],[5,'ball',5]]);
    archive.close(); archive=openScoreArchive(path);
    assert.equal(archive.lastEvent('42'),5);
    assert.deepEqual(archive.events('42',3).map(e=>e.seq),[4,5]);
    assert.equal(archive.snapshot('42').innings[0].runs,9);
    assert.deepEqual(archive.observe(corrected),[]);
  } finally { archive.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('partial provider responses preserve known delivery fields and history',()=>{
  const archive=openScoreArchive(':memory:');
  try {
    archive.observe(match('42',[ball(10,4),ball(11,1,0,false)],5));
    const partial=match('42',[{id:'10',totalRuns:null}],5);
    assert.deepEqual(archive.observe(partial),[]);
    assert.equal(partial.balls.length,2);
    assert.equal(partial.balls[0].totalRuns,4);
    assert.equal(partial.deliveryReconciliation[0].observedRuns,5);
  } finally { archive.close(); }
});

test('real WebSockets replay before live events and isolate simultaneous matches', {timeout:10000},async()=>{
  const archive=openScoreArchive(':memory:'), store=openStore(':memory:'), server=createServer();
  const live={hasMatch:id=>Boolean(archive.snapshot(id)),info:()=>({stale:false}),watch:()=>()=>{}};
  const hub=attachBallHub(server,store,{archive,live});
  archive.observe(match('42',[ball(10,1),ball(11,2)],3));
  archive.observe(match('43',[ball(20,4)],4));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='ws://127.0.0.1:'+server.address().port+'/ws?matchId=';
  const clients=[];
  function connect(id,since) {
    const socket=new WebSocket(base+id+'&since='+since), messages=[];
    clients.push(socket);
    socket.on('message',raw=>messages.push(JSON.parse(raw.toString())));
    return {socket,messages,open:new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);})};
  }
  async function waitFor(fn) {
    for(let i=0;i<100;i++) { if(fn()) return; await new Promise(r=>setTimeout(r,10)); }
    throw Error('Timed out waiting for messages');
  }
  try {
    const a=connect('42',1), b=connect('43',0), c=connect('42',0);
    await Promise.all([a.open,b.open,c.open]);
    await waitFor(()=>a.messages.some(m=>m.type==='snapshot'));
    const updated=match('42',[ball(10,3),ball(11,2),ball(12,4)],9);
    archive.observe(updated);
    hub.publishReal('42',updated,{stale:false});
    hub.publishReal('42',updated,{stale:false});
    await waitFor(()=>a.messages.some(m=>m.seq===4) && c.messages.some(m=>m.seq===4));
    const events=messages=>messages.filter(m=>m.type==='ball'||m.type==='correction');
    assert.deepEqual(events(a.messages).map(m=>[m.seq,m.type]),[[2,'ball'],[3,'correction'],[4,'ball']]);
    assert.deepEqual(events(c.messages).map(m=>m.seq),[1,2,3,4]);
    assert.deepEqual(events(b.messages).map(m=>m.seq),[1]);
    a.socket.close();
    const resumed=connect('42',2); await resumed.open;
    await waitFor(()=>resumed.messages.some(m=>m.type==='snapshot'));
    assert.deepEqual(events(resumed.messages).map(m=>m.seq),[3,4]);
    assert.equal(resumed.messages[0].type,'correction');
  } finally {
    for(const client of clients) client.terminate();
    hub.close(); await new Promise(resolve=>server.close(resolve)); archive.close();store.close();
  }
});

test('provider timeout retains stale state and recovers without overlapping polls',async t=>{
  let now=100000, fail=false, calls=0, release;
  t.mock.method(Date,'now',()=>now);
  const archive=openScoreArchive(':memory:');
  const provider={configured:true,
    async list(){ return [{id:'42',status:'live'}]; },
    async detail(){ calls++; if(fail) throw new DOMException('Timed out','TimeoutError');
      return match('42',[ball(10,4)],4); }
  };
  const health=[];
  const live=createLiveService(provider,(m)=>archive.observe(m),{
    onHealth:(id,m,state)=>health.push(state),log:()=>{}
  });
  try {
    await live.tick();
    await live.detail('42');
    const unwatch=live.watch('42');
    fail=true; now+=16000;
    await live.tick();
    assert.equal(live.info('42').stale,true);
    assert.equal(health.at(-1).error,'Provider unavailable');
    assert.equal((await live.detail('42')).innings[0].runs,4);
    const before=calls; await live.detail('42'); assert.equal(calls,before);
    fail=false; now+=31000;
    await live.tick();
    assert.equal(live.info('42').stale,false);
    assert.equal(archive.lastEvent('42'),1);
    unwatch();
  } finally { live.close(); archive.close(); }
  let lists=0;
  const gate=new Promise(resolve=>{release=resolve;});
  const overlapping=createLiveService({configured:true,async list(){lists++;await gate;return [];}});
  const first=overlapping.tick(); await overlapping.tick();
  assert.equal(lists,1); release(); await first; overlapping.close();
});

test('live fixtures are archived without viewers and rate limits pause further polling',async t=>{
  let now=100000, limited=false, calls=0, writes=0, touches=0;
  t.mock.method(Date,'now',()=>now);
  const archive=openScoreArchive(':memory:');
  const provider={configured:true,
    async list(){return [{id:'42',status:'live'},{id:'43',status:'live'}];},
    async detail(id){
      calls++;
      if(limited) { const error=Error('Rate limited'); error.status=429; error.retryAfter=90; throw error; }
      return match(id,[ball(10,4)],4);
    }
  };
  const live=createLiveService(provider,m=>{writes++;archive.observe(m);},{onUnchanged:()=>touches++});
  try {
    await live.tick();
    assert.equal(archive.lastEvent('42'),1);
    assert.equal(archive.lastEvent('43'),1);
    limited=true; now+=16000; await live.tick();
    assert.equal(live.info('42').stale,true);
    const count=calls; now+=30000; await live.tick();
    assert.equal(calls,count);
    limited=false; now+=61000; await live.tick();
    assert.equal(live.info('42').stale,false);
    assert.equal(archive.lastEvent('42'),1);
    assert.equal(writes,2);
    assert.equal(touches,2);
  } finally { live.close(); archive.close(); }
});
