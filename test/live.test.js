import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveService } from '../src/live.js';

test('provider failure retains last data and recovers after backoff', async t => {
  let fail = false, now = 100000;
  t.mock.method(Date, 'now', () => now);
  const service = createLiveService({
    configured:true,
    async list() { if(fail) throw Error('Unavailable'); return [{id:'1',status:'live'}]; }
  });
  await service.tick();
  assert.equal(service.list().matches[0].id,'1');
  fail = true; now += 16000;
  await service.tick();
  assert.equal(service.list().stale,true);
  assert.equal(service.list().matches[0].id,'1');
  fail = false; now += 31000;
  await service.tick();
  assert.equal(service.list().stale,false);
});
