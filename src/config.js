export function readConfig(env = process.env) {
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  const databasePath = env.DATABASE_PATH ?? 'krikbuzz.sqlite';
  if (!databasePath.trim()) throw new Error('DATABASE_PATH must be a nonempty file path');
  const newsUrl = env.NEWS_RSS_URL ?? '';
  const publisher = env.NEWS_PUBLISHER ?? '';
  if (Boolean(newsUrl) !== Boolean(publisher)) {
    throw new Error('NEWS_RSS_URL and NEWS_PUBLISHER must be configured together');
  }
  return { port, databasePath };
}
