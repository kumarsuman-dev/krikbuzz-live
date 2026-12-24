import { test, expect } from '@playwright/test';

test('demo displays saved commentary on mobile', async ({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.goto('/demo');
  await expect(page.locator('#saved-commentary')).toContainText('Recorded demo commentary for the first ball.');
});

test('completed innings display a labeled recorded summary', async ({page})=>{
  await page.routeWebSocket(/\/ws\?/, ()=>{});
  await page.route('**/api/real/matches/123',async route=>{
    const response=await route.fetch(), data=await response.json();
    data.match.inningsSummaries=[{innings:1,summary:'Test North scored 100 runs.',highlights:['Test North scored 100 runs.']}];
    await route.fulfill({json:data});
  });
  await page.route('**/api/real/matches/123/summary/1',route=>route.fulfill({json:{
    summary:'Test North scored 100 runs.',highlights:['Test North scored 100 runs.'],source:'ai-selected'
  }}));
  await page.goto('/');
  await page.getByRole('button',{name:'Match centre'}).click();
  await expect(page.getByText('AI-selected highlights from recorded match data.')).toBeVisible();
});

test('real match chat displays persisted history and live messages', async ({page})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'Match centre'}).click();
  await expect(page.getByRole('heading',{name:'Fan Chat'})).toBeVisible();
  await expect(page.getByText('Real fixture chat history')).toBeVisible();
  await expect(page.getByText('Real fixture live message')).toBeVisible({timeout:10000});
});

test('prediction overview shows locking and voided picks', async ({ page }) => {
  await page.route('**/api/matches/demo/predictions', route=>route.fulfill({
    json:{innings:1,currentOver:2,currentLocked:true,nextOver:3,buckets:['0-5','6-10','11+'],
      rows:[{innings:1,over:2,bucket:'6-10',predictions:3,settled:1,voided:1}]}
  }));
  await page.goto('/demo');
  await expect(page.locator('#prediction-status')).toContainText('Current over locked');
  await expect(page.locator('#prediction-rows')).toContainText('1 settled, 1 voided');
});

test('live score, chat history and incoming messages', async ({page})=>{
  await page.goto('/demo');
  await expect(page.getByText('First test message')).toBeVisible();
  const first=await page.locator('#feed li').first().textContent();
  await expect.poll(()=>page.locator('#feed li').first().textContent()).not.toBe(first);
  await expect(page.getByText('Live test message')).toBeVisible({timeout:10000});
  await expect(page.locator('#score')).toContainText('/');
});

test('reconnect replays the missed ball sequence', async ({page})=>{
  const sequences=[];
  let connections=0;
  await page.routeWebSocket(/\/ws\?/, ws=>{
    connections++;
    const upstream=ws.connectToServer();
    upstream.onMessage(message=>{
      const event=JSON.parse(message.toString());
      if(event.type==='ball') {
        sequences.push(event.seq);
        if(connections===1 && sequences.length===2) {
          ws.close({code:1000,reason:'test reconnect'});
          return;
        }
      }
      ws.send(message);
    });
  });
  await page.goto('/demo');
  await expect.poll(()=>connections).toBeGreaterThan(1);
  await expect.poll(()=>sequences.length).toBeGreaterThan(6);
  await expect(page.locator('#feed li').first()).toContainText('Ball');
  const unique=[...new Set(sequences)];
  expect(unique.every((n,i)=>i===0||n===unique[i-1]+1)).toBeTruthy();
});

test('leaderboard displays scored internal predictions',async({page})=>{
  await page.goto('/#leaderboard');
  await expect(page.getByRole('heading',{name:'Leaderboard'})).toBeVisible();
  await expect(page.getByText('Test Fan')).toBeVisible();
  await page.getByRole('button',{name:'daily'}).click();
  await expect(page.getByText('Test Fan')).toBeVisible();
});

test('match questions and innings highlights use stored fixture data',async({page})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'Match centre'}).click();
  await expect(page.getByRole('button',{name:'Back to matches'})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Test North vs Test South'})).toBeVisible();
  await page.getByRole('textbox',{name:'Question'}).fill('Who is the top scorer?');
  await page.getByRole('button',{name:'Ask',exact:true}).click();
  await expect(page.getByText('Test Batter scored 50 runs in the highest recorded innings.')).toBeVisible();
  await page.getByRole('button',{name:'Innings 1 highlights'}).click();
  await expect(page.getByText(/Test North scored 100/)).toBeVisible();
});

test('mobile navigation and empty/error states',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.goto('/');
  await page.getByRole('link',{name:'News',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Cricket news'})).toBeVisible();
  await expect(page.getByText('Licensed news feed is not configured')).toBeVisible();
  await page.getByRole('link',{name:'Players',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Player directory'})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Player name'})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBeTruthy();
});

test('mobile keyboard navigation and completed innings highlights',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.route('**/api/real/matches/123',async route=>{
    const response=await route.fetch();
    const data=await response.json();
    data.match.inningsSummaries=[{innings:1,highlights:['Test North scored 100/2.']}];
    await route.fulfill({response,json:data});
  });
  await page.routeWebSocket(/\/ws\?matchId=123/,ws=>{
    const upstream=ws.connectToServer();
    upstream.onMessage(message=>{
      const data=JSON.parse(message.toString());
      if(data.type==='snapshot') data.match.inningsSummaries=[{innings:1,highlights:['Test North scored 100/2.']}];
      ws.send(JSON.stringify(data));
    });
  });
  await page.goto('/');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link',{name:'Skip to content'})).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('main')).toBeFocused();
  await page.getByRole('button',{name:'Match centre'}).click();
  await expect(page.getByRole('heading',{name:'Innings 1 highlights'})).toBeVisible();
  await expect(page.getByText('Test North scored 100/2.',{exact:true})).toBeVisible();
  await expect(page.getByRole('region',{name:'Batting'})).toHaveAttribute('tabindex','0');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBeTruthy();
});

test('demo shows recorded over prediction totals',async({page})=>{
  await page.goto('/demo');
  await expect(page.getByRole('heading',{name:'Over predictions'})).toBeVisible();
  await expect(page.locator('#prediction-rows')).toContainText('6-10: 1 picks (1 settled)');
  await expect(page.getByRole('link',{name:'View leaderboard'})).toBeVisible();
});

test('broadcast desk uses two columns on desktop and stacks on mobile',async({page})=>{
  await page.setViewportSize({width:1536,height:1024});
  await page.goto('/');
  await expect(page.locator('.live-pill')).toBeVisible();
  await expect(page.getByRole('heading',{name:'Test North vs Test South'})).toBeVisible();
  const commentary=page.locator('.desk-main > .card').first();
  const predictions=page.locator('.prediction-panel');
  await expect(commentary).toBeVisible();
  await expect(predictions).toBeVisible();
  const left=await commentary.boundingBox(), right=await predictions.boundingBox();
  expect(right.x).toBeGreaterThan(left.x+left.width);
  await page.setViewportSize({width:390,height:844});
  const mobileLeft=await commentary.boundingBox(), mobileRight=await predictions.boundingBox();
  expect(mobileRight.y).toBeGreaterThan(mobileLeft.y);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
});

test('saved commentary is visible on the home desk and match centre',async({page})=>{
  await page.goto('/');
  await expect(page.getByText('Test Batter recorded 4 runs on the delivery.')).toBeVisible();
  await page.getByRole('button',{name:'Match centre'}).click();
  await expect(page.getByRole('button',{name:'Back to matches'})).toBeVisible();
  await expect(page.getByText('Test Batter recorded 4 runs on the delivery.')).toBeVisible();
});

test('a slow leaderboard response cannot replace the selected period',async({page})=>{
  let release;
  const hold=new Promise(resolve=>{release=resolve;});
  await page.route('**/api/leaderboard?period=*',async route=>{
    const period=new URL(route.request().url()).searchParams.get('period');
    if(period==='daily') await hold;
    await route.fulfill({json:{rankings:[{rank:1,subject:period+' fan',points:10,evaluated:1,accuracy:1}]}});
  });
  await page.goto('/#leaderboard');
  await expect(page.getByText('overall fan')).toBeVisible();
  const daily=page.waitForRequest('**/api/leaderboard?period=daily');
  await page.getByRole('button',{name:'daily'}).click(); await daily;
  await page.getByRole('button',{name:'weekly'}).click();
  await expect(page.getByText('weekly fan')).toBeVisible();
  const completed=page.waitForResponse('**/api/leaderboard?period=daily');
  release(); await completed;
  await expect(page.getByText('daily fan')).toHaveCount(0);
  await expect(page.getByText('weekly fan')).toBeVisible();
});

test('primary routes fit desktop, laptop, tablet and mobile widths',async({page})=>{
  for(const width of [1536,1280,768,390,320]) {
    await page.setViewportSize({width,height:900});
    for(const [path,title] of [['/','Test North vs Test South'],['/#scores','Match scores'],
      ['/#leaderboard','Leaderboard'],['/#match/123','Test North vs Test South']]) {
      await page.goto(path);
      await expect(page.getByRole('heading',{name:title,exact:true})).toBeVisible();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
      await expect(page.getByRole('navigation',{name:'Main navigation'})).toBeVisible();
    }
    await page.goto('/demo');
    await expect(page.getByRole('heading',{name:'Over predictions'})).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
  }
});

test('live scorecard refresh preserves keyboard focus and horizontal table position',async({page})=>{
  await page.setViewportSize({width:320,height:800});
  const response=await page.request.get('/api/real/matches/123');
  const {match}=await response.json();
  let socket;
  await page.routeWebSocket(/\/ws\?matchId=123/,ws=>{socket=ws;});
  await page.goto('/#match/123');
  const batting=page.getByRole('region',{name:'Batting'});
  await expect(batting).toBeVisible();
  await batting.focus();
  await batting.evaluate(el=>{el.scrollLeft=30;});
  await expect.poll(()=>Boolean(socket)).toBeTruthy();
  match.innings[0].runs=101;
  socket.send(JSON.stringify({type:'snapshot',match,stale:false}));
  await expect(batting).toBeFocused();
  await expect.poll(()=>batting.evaluate(el=>el.scrollLeft)).toBeGreaterThan(0);
  await expect(page.locator('#score-announcement')).toHaveAttribute('role','status');
});

test('delivery tables render older records on demand',async({page})=>{
  await page.routeWebSocket(/\/ws\?matchId=123/,()=>{});
  await page.route('**/api/real/matches/123',async route=>{
    const response=await route.fetch(), data=await response.json();
    data.match.balls=Array.from({length:180},(_,i)=>({id:String(i+1),over:String(i),runs:1}));
    await route.fulfill({json:data});
  });
  await page.goto('/#match/123');
  const rows=page.getByRole('region',{name:'Ball by ball'}).locator('tbody tr');
  await expect(rows).toHaveCount(60);
  await page.getByRole('button',{name:'Show older deliveries'}).click();
  await expect(rows).toHaveCount(120);
  await expect(page.getByRole('button',{name:'Show older deliveries'})).toBeFocused();
});

test.describe('delayed innings refresh race', () => {
test.use({ serviceWorkers: 'block' });

test('a delayed innings refresh cannot overwrite a newer score',async({page})=>{
  let socket, release, calls=0;
  const hold=new Promise(resolve=>{release=resolve;});
  await page.route('**/api/matches/demo',async route=>{
    calls++;
    if(calls===1) return route.fulfill({json:{seq:0,innings:1,score:{runs:0,wickets:0,overs:'0.0',runRate:0}}});
    await hold;
    return route.fulfill({json:{seq:1,innings:2,score:{runs:0,wickets:0,overs:'0.0',runRate:0}}});
  });
  await page.route('**/api/matches/demo/balls?since=*',route=>route.fulfill({json:{balls:[]}}));
  await page.routeWebSocket(/\/ws\?/,ws=>{socket=ws;});
  await page.goto('/demo');
  await expect.poll(()=>Boolean(socket)).toBeTruthy();
  await expect(page.locator('#score')).toHaveText('0/0');
  const request=page.waitForRequest('**/api/matches/demo');
  socket.send(JSON.stringify({type:'ball',seq:1,innings:1,batter:'A',runs:0,wicket:true,inningsEnded:true,
    score:{runs:100,wickets:10,overs:'16.3',runRate:6}}));
  await request;
  socket.send(JSON.stringify({type:'ball',seq:2,innings:2,batter:'B',runs:1,
    score:{runs:1,wickets:0,overs:'0.1',runRate:6}}));
  await expect(page.locator('#score')).toHaveText('1/0');
  const response=page.waitForResponse('**/api/matches/demo');
  release(); await (await response).finished();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await expect(page.locator('#score')).toHaveText('1/0');
});
});

test('demo refresh uses newer ball when API snapshot is behind', async ({ page }) => {
  await page.route('**/api/matches/demo', route => route.fulfill({
    json: { seq: 1, innings: 1, score: { runs: 4, wickets: 0, overs: '0.1', runRate: 24 } }
  }));
  await page.route('**/api/matches/demo/balls?since=*', route => route.fulfill({
    json: {
      balls: [
        { seq: 1, innings: 1, batter: 'A', runs: 4, wicket: false, extras: 0, score: { runs: 4, wickets: 0, overs: '0.1', runRate: 24 } },
        { seq: 2, innings: 2, batter: 'B', runs: 6, wicket: false, extras: 0, score: { runs: 6, wickets: 0, overs: '0.1', runRate: 36 } }
      ]
    }
  }));
  await page.routeWebSocket(/\/ws\?/, () => {});
  await page.goto('/demo');
  await expect(page.locator('#innings')).toHaveText('2');
  await expect(page.locator('#score')).toHaveText('6/0');
});

test('demo replay at an innings boundary shows the next innings before live balls', async ({ page }) => {
  let socket, socketUrl;
  await page.route('**/api/matches/demo', route => route.fulfill({
    json: { seq: 0, innings: 1, score: { runs: 99, wickets: 9, overs: '15.2', runRate: 6.46 } }
  }));
  await page.route('**/api/matches/demo/balls?since=*', route => route.fulfill({
    json: { balls: [{ type: 'ball', seq: 1, innings: 1, batter: 'A', wicket: true,
      inningsEnded: true, score: { runs: 99, wickets: 10, overs: '15.3', runRate: 6.39 } }] }
  }));
  await page.routeWebSocket(/\/ws\?/, ws => { socket = ws; socketUrl = ws.url(); });
  await page.goto('/demo');
  await expect(page.locator('#innings')).toHaveText('2');
  await expect(page.locator('#score')).toHaveText('0/0');
  await expect.poll(() => socketUrl).toContain('since=1');
  socket.send(JSON.stringify({ type: 'ball', seq: 2, innings: 2, batter: 'B', runs: 4,
    score: { runs: 4, wickets: 0, overs: '0.1', runRate: 24 } }));
  await expect(page.locator('#score')).toHaveText('4/0');
});

test('real match view resumes its WebSocket cursor after a disconnect',async({page})=>{
  const response=await page.request.get('/api/real/matches/123');
  const {match,seq}=await response.json();
  const urls=[];
  await page.routeWebSocket(/\/ws\?matchId=123/,socket=>{
    urls.push(socket.url());
    if(urls.length===1) {
      socket.send(JSON.stringify({type:'ball',seq:seq+1,ball:{id:'test-next'}}));
      match.innings[0].runs=101;
      socket.send(JSON.stringify({type:'snapshot',match,stale:false}));
      socket.close({code:1000,reason:'test reconnect'});
    } else socket.send(JSON.stringify({type:'snapshot',match,stale:false}));
  });
  await page.goto('/#match/123');
  await expect(page.locator('.hero-number').first()).toHaveText('101/2');
  await expect.poll(()=>urls.length).toBeGreaterThan(1);
  expect(new URL(urls[1]).searchParams.get('since')).toBe(String(seq+1));
});
