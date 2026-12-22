// Isolated browser-test fixture. No provider credentials or production data.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.js';
import { openPredictions } from '../src/predictions.js';
import { openChat } from '../src/chat.js';
import { openScoreArchive } from '../src/scorearchive.js';
import { openAuth } from '../src/auth.js';
import { createMatchServer } from '../src/server.js';
import { attachBallHub } from '../src/ballhub.js';
import { createRateLimiter } from '../src/ratelimit.js';
import { createModerationService } from '../src/moderation.js';

const dir=mkdtempSync(join(tmpdir(),'krikbuzz-browser-')), path=join(dir,'test.sqlite');
const store=openStore(path), predictions=openPredictions(path), archive=openScoreArchive(path);
const auth=openAuth(path,{sessionSecret:'browser-fixture-secret-01234567'});
await auth.createAdminUser({name:'Fixture Admin',email:'admin@krikbuzz.test',password:'AdminPass!123'});
const fixture={
  id:'123',source:'test-fixture',status:'live',statusText:'Test fixture in progress',
  league:'Browser test fixture',format:'T20',teams:[{id:1,name:'Test North'},{id:2,name:'Test South'}],
  innings:[{number:1,team:'Test North',runs:100,wickets:2,overs:12}],
  batting:[{player:'Test Batter',innings:1,runs:50}],
  bowling:[{player:'Test Bowler',innings:1,wickets:2}],lineup:[],
  balls:[{id:'10',innings:1,over:'11.6',batter:'Test Batter',bowler:'Test Bowler',totalRuns:4,batterRuns:4}],partnerships:[]
};
archive.saveSnapshot(fixture);
archive.ingest('123',fixture.balls);
archive.saveCommentary('sportmonks:123',1,'Test Batter recorded 4 runs on the delivery.','factual');
const live={
  configured:true,list:()=>({matches:[fixture],updatedAt:new Date().toISOString()}),
  hasMatch:id=>id===fixture.id,
  info:()=>({stale:false,updatedAt:new Date().toISOString()}),
  watch:()=>()=>{},
  detail:async()=>fixture,
  subscribe(id,res){res.write('event: snapshot\ndata: '+JSON.stringify({match:fixture,stale:false})+'\n\n');}
};
predictions.submitDemoOver('Test Fan',{innings:1,over:0,bucket:'6-10'});
for(let i=0;i<6;i++)store.advance(()=>0.5);
archive.saveCommentary('demo',1,'Recorded demo commentary for the first ball.','factual');
predictions.scoreOver('demo',1,0,6);
let hub;
const chat=openChat(path,message=>hub?.publishChat(message));
chat.append('demo','Test Fan','First test message');
chat.append('123','Test Fan','Real fixture chat history');
const server=createMatchServer(store,live,predictions,archive,chat,auth,{
  authLimiter:createRateLimiter({max:100,windowMs:60_000}),
  loginEmailLimiter:createRateLimiter({max:100,windowMs:60_000}),
  chatLimiter:createRateLimiter({max:5,windowMs:10_000}),
  moderation:createModerationService({isProduction:false,apiKey:''})
});
hub=attachBallHub(server,store,{archive,live,chat});
const timer=setInterval(()=>{
  const ball=store.advance(()=>0.5);hub.publish(ball);
  if(ball.completedOverRuns!=null)predictions.scoreOver('demo',ball.innings,ball.over,ball.completedOverRuns);
},350);
const messageTimer=setTimeout(()=>{
  chat.append('demo','Test Fan','Live test message');
  chat.append('123','Test Fan','Real fixture live message');
},2500);
server.listen(Number(process.env.PORT));
function stop(){
  clearInterval(timer);clearTimeout(messageTimer);hub.close();
  server.close(()=>{auth.close();chat.close();archive.close();predictions.close();store.close();rmSync(dir,{recursive:true,force:true});process.exit();});
}
process.on('SIGTERM',stop);process.on('SIGINT',stop);
