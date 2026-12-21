import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../src/config.js';

test('configuration defaults and startup errors are explicit', () => {
  assert.deepEqual(readConfig({}),{port:3000,databasePath:'krikbuzz.sqlite'});
  assert.throws(()=>readConfig({PORT:'bad'}),/PORT must/);
  assert.throws(()=>readConfig({DATABASE_PATH:''}),/DATABASE_PATH must/);
  assert.throws(()=>readConfig({NEWS_RSS_URL:'https://example.org/rss'}),/configured together/);
});

test('closing live service ends subscribers', async () => {
  const {createLiveService}=await import('../src/live.js');
  const live=createLiveService({configured:false});
  let ended=false;
  live.subscribe('1',{end(){ended=true;},on(){}});
  live.close();
  assert.equal(ended,true);
});
