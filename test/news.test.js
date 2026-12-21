import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHeadlines, createNewsService } from '../src/news.js';
test('RSS headlines retain attribution links without article bodies', async () => {
  const xml = '<rss><channel><item><title><![CDATA[Cricket & teams]]></title><link>https://example.org/story</link><pubDate>Today</pubDate><description>Article</description></item></channel></rss>';
  assert.equal(parseHeadlines(xml)[0].title, 'Cricket & teams');
  const news = createNewsService('https://example.org/rss', 'Publisher', async () => ({ok:true, text:async()=>xml}));
  const result = await news.headlines();
  assert.equal(result.items[0].publisher, 'Publisher');
  assert.equal(result.items[0].description, undefined);
});
test('unconfigured feed does not invent news', async () => {
  const news = createNewsService('', '');
  assert.deepEqual((await news.headlines()).items, []);
});
