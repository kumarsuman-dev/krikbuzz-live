import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { openStore } from '../src/store.js';
import { applyDelivery } from '../src/cricket.js';

test('continuous demo deliveries maintain sequence and innings scores', () => {
  const store=openStore(':memory:');
  let seed=12345;
  const random=()=>{seed=(seed*1664525+1013904223)>>>0;return seed/4294967296;};
  let inningsEnded=0;
  try {
    for(let seq=1;seq<=5000;seq++) {
      const before=store.state();
      const ball=store.advance(random);
      const after=store.state();
      const expected=applyDelivery(before.score,ball);
      assert.equal(ball.seq,seq);
      assert.equal(after.seq,seq);
      assert.equal(ball.score.runs,expected.runs);
      assert.equal(ball.score.wickets,expected.wickets);
      assert.equal(ball.score.legalBalls,expected.legalBalls);
      if(ball.inningsEnded) inningsEnded++;
      else assert.deepEqual(after.score,expected);
    }
    assert.ok(inningsEnded>20);
    const replay=store.balls('demo',4990);
    assert.deepEqual(replay.map(b=>b.seq),Array.from({length:10},(_,i)=>4991+i));
  } finally { store.close(); }
});

test('separate processes retain match, prediction and chat data', () => {
  const dir=mkdtempSync(join(tmpdir(),'krikbuzz-restart-'));
  const path=join(dir,'restart.sqlite');
  const run=code=>execFileSync(process.execPath,['--input-type=module','-e',code,path],{encoding:'utf8'});
  try {
    run(`import {openStore} from './src/store.js';
      import {openPredictions} from './src/predictions.js';
      import {openChat} from './src/chat.js';
      const path=process.argv[1], s=openStore(path), p=openPredictions(path), c=openChat(path);
      p.submitDemoOver('fan',{innings:1,over:0,bucket:'6-10'});
      for(let i=0;i<6;i++) s.advance(()=>0.5);
      p.scoreOver('demo',1,0,6); c.append('demo','fan','Hello');
      c.close();p.close();s.close();`);
    const output=run(`import {openStore} from './src/store.js';
      import {openPredictions} from './src/predictions.js';
      import {openChat} from './src/chat.js';
      const path=process.argv[1], s=openStore(path), p=openPredictions(path), c=openChat(path);
      console.log(JSON.stringify({seq:s.state().seq,balls:s.balls('demo').length,
        points:p.leaderboard()[0].points,chat:c.history('demo')[0].text,next:s.advance(()=>0.5).seq}));
      c.close();p.close();s.close();`);
    assert.deepEqual(JSON.parse(output),{seq:6,balls:6,points:10,chat:'Hello',next:7});
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
