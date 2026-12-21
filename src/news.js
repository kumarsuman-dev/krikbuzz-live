// Headlines only. Configure a feed for which the operator has display rights.
const decode = text => text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim();

export function parseHeadlines(xml) {
  const items = [...xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)];
  return items.slice(0, 40).flatMap(([, item]) => {
    const field = name => decode(item.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i'))?.[1] ?? '');
    const title = field('title'), link = field('link');
    try {
      const url = new URL(link);
      if (!title || !['https:', 'http:'].includes(url.protocol)) return [];
      return [{ title, link: url.href, publishedAt: field('pubDate') || null, category: field('category') || null }];
    } catch { return []; }
  });
}

export function createNewsService(feedUrl = process.env.NEWS_RSS_URL, publisher = process.env.NEWS_PUBLISHER, fetcher = fetch) {
  let cache = null, fetchedAt = 0;
  return {
    async headlines() {
      if (!feedUrl || !publisher) return { items: [], error: 'Licensed news feed is not configured' };
      if (cache && Date.now() - fetchedAt < 300000) return cache;
      try {
        const response = await fetcher(feedUrl, { signal: AbortSignal.timeout(12000) });
        if (!response.ok) throw new Error('Feed unavailable');
        const xml = await response.text();
        const items = parseHeadlines(xml).map(item => ({ ...item, publisher }));
        cache = { items, updatedAt: new Date().toISOString() };
        fetchedAt = Date.now();
        return cache;
      } catch {
        return { items: cache?.items ?? [], updatedAt: cache?.updatedAt ?? null, error: 'News feed unavailable' };
      }
    }
  };
}
