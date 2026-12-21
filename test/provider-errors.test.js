import test from 'node:test';
import assert from 'node:assert/strict';
import { createProvider } from '../src/provider.js';
import { createLiveService } from '../src/live.js';

test('provider reports rate-limit responses and live service backs off', async t=>{
  let now=100000, requests=0;
  t.mock.method(Date,'now',()=>now);
  const provider=createProvider('test',async()=>{
    requests++;
    return {ok:false,status:429,headers:new Headers({'retry-after':'90'})};
  });
  const live=createLiveService(provider);
  await live.tick();
  assert.equal(live.list().error,'Provider rate limit reached');
  now+=30000;
  await live.tick();
  assert.equal(requests,1);
  now+=61000;
  await live.tick();
  assert.equal(requests,2);
});

test('provider response without data fails rather than producing fixtures', async ()=>{
  const provider=createProvider('test',async()=>({ok:true,json:async()=>({message:'unavailable'})}));
  await assert.rejects(provider.list(),/Invalid provider response/);
});

test('null lists and mismatched fixture responses are not accepted',async()=>{
  const missing=createProvider('test',async()=>({ok:true,json:async()=>({data:null})}));
  await assert.rejects(missing.list(),/Invalid provider response/);
  const wrong=createProvider('test',async()=>({ok:true,json:async()=>({data:{id:99}})}));
  await assert.rejects(wrong.detail('42'),/Unexpected fixture response/);
});
