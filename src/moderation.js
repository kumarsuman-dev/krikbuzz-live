/**
 * Deterministic local blocklist for non-production development fallback only.
 * This is NOT full AI moderation; production must use the OpenAI moderation API
 * and fail closed (HTTP 503) if unavailable.
 */
const DEFAULT_LOCAL_BLOCKLIST = [
  /\bfuck(?:ing|er|ed|s)?\b/i,
  /\bshit(?:ty|ting|s)?\b/i,
  /\bbitch(?:es|ing)?\b/i,
  /\basshole(?:s)?\b/i,
  /\bbastard(?:s)?\b/i,
  /\bslut(?:s)?\b/i,
  /\bwhore(?:s)?\b/i,
  /\bkill\s+yourself\b/i,
  /\bgo\s+die\b/i
];

/** Error thrown when required production moderation cannot be reached or configured. */
export class ModerationUnavailableError extends Error {
  constructor(message = 'Chat moderation service unavailable') {
    super(message);
    this.name = 'ModerationUnavailableError';
    this.status = 503;
    this.code = 'MODERATION_UNAVAILABLE';
  }
}

/** Check text against the deterministic development-only blocklist. */
export function checkLocalBlocklist(text, patterns = DEFAULT_LOCAL_BLOCKLIST) {
  if (typeof text !== 'string') return { allowed: false, source: 'local-blocklist', reason: 'Invalid message' };
  const blocked = patterns.some(pattern => pattern.test(text));
  return blocked
    ? { allowed: false, source: 'local-blocklist', reason: 'Message rejected by moderation' }
    : { allowed: true, source: 'local-blocklist' };
}

/**
 * Create a chat moderation service enforcing environment-specific policies:
 * - Production: requires OpenAI moderation; fails closed with HTTP 503 if missing or unreachable.
 * - Development/test: uses OpenAI moderation when configured and falls back to local blocklist on unavailability.
 */
export function createModerationService({
  apiKey = process.env.OPENAI_API_KEY ?? '',
  model = process.env.OPENAI_MODERATION_MODEL || 'omni-moderation-latest',
  isProduction = process.env.NODE_ENV === 'production',
  fetcher = fetch,
  timeoutMs = 5000,
  patterns = DEFAULT_LOCAL_BLOCKLIST
} = {}) {
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';

  async function callOpenAiModeration(text) {
    const response = await fetcher('https://api.openai.com/v1/moderations', {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: 'Bearer ' + cleanKey,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ model, input: text })
    });
    if (!response.ok) {
      throw new ModerationUnavailableError('Chat moderation service unavailable');
    }
    const payload = await response.json();
    const result = payload?.results?.[0];
    if (!result || typeof result.flagged !== 'boolean') {
      throw new ModerationUnavailableError('Chat moderation service unavailable');
    }
    return result.flagged
      ? { allowed: false, source: 'openai', reason: 'Message rejected by moderation' }
      : { allowed: true, source: 'openai' };
  }

  return {
    async check(text) {
      if (isProduction) {
        if (!cleanKey) {
          throw new ModerationUnavailableError('Chat moderation service unavailable');
        }
        try {
          return await callOpenAiModeration(text);
        } catch (error) {
          if (error instanceof ModerationUnavailableError) throw error;
          throw new ModerationUnavailableError('Chat moderation service unavailable');
        }
      }

      if (cleanKey) {
        try {
          return await callOpenAiModeration(text);
        } catch {
          return checkLocalBlocklist(text, patterns);
        }
      }

      return checkLocalBlocklist(text, patterns);
    }
  };
}
