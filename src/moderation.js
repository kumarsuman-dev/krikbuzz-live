/**
 * Deterministic local blocklist for non-production development/test fallback or
 * explicit MODERATION_MODE=local configuration. Production never accepts local mode.
 * This is NOT AI moderation; by default production requires the OpenAI
 * moderation API and fails closed (HTTP 503) if unavailable.
 */
import { callGeminiWithFailover, parseGeminiJson, resolveGeminiKeys, resolveGeminiModels } from './gemini.js';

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

const LEET_MAP = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '@': 'a',
  '$': 's'
};

/**
 * Normalize text for deterministic obfuscation checks:
 * strips zero-width characters, maps basic leetspeak, collapses 3+ repeated
 * letters, and joins spaced-out single letters (e.g., "f u c k").
 */
export function normalizeModerationText(text) {
  if (typeof text !== 'string') return '';
  let normalized = text
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .toLowerCase()
    .replace(/[013457@$]/g, ch => LEET_MAP[ch] ?? ch)
    .replace(/([a-z])\1{2,}/g, '$1$1')
    .replace(/\s+/g, ' ')
    .trim();

  // Join sequences of 3+ single letters separated by spaces/dots/underscores/hyphens.
  normalized = normalized.replace(
    /\b(?:[a-z][ ._-]+){2,}[a-z]\b/g,
    match => match.replace(/[ ._-]+/g, '')
  );

  return normalized;
}

/** Error thrown when required production moderation cannot be reached or configured. */
export class ModerationUnavailableError extends Error {
  constructor(message = 'Chat moderation service unavailable', details = {}) {
    super(message);
    this.name = 'ModerationUnavailableError';
    this.status = 503;
    this.code = 'MODERATION_UNAVAILABLE';
    this.reason = details.reason ?? 'provider_unavailable';
    this.providerStatus = details.providerStatus;
  }
}

function emitModerationLog(logger, level, event, details = {}) {
  try {
    logger?.[level]?.(JSON.stringify({ service: 'chat_moderation', event, ...details }));
  } catch {}
}

/** Check text against the deterministic local blocklist (not AI moderation). */
export function checkLocalBlocklist(text, patterns = DEFAULT_LOCAL_BLOCKLIST) {
  if (typeof text !== 'string') return { allowed: false, source: 'local-blocklist', reason: 'Invalid message' };
  const normalized = normalizeModerationText(text);
  const compact = normalized.replace(/([a-z])\1+/g, '$1');
  const blocked = patterns.some(pattern => pattern.test(text) || pattern.test(normalized) || pattern.test(compact));
  return blocked
    ? { allowed: false, source: 'local-blocklist', reason: 'Message rejected by moderation' }
    : { allowed: true, source: 'local-blocklist' };
}

/**
 * Create a chat moderation service enforcing environment-specific policies:
 * - MODERATION_MODE=local (non-production only): deterministic local blocklist (not AI).
 * - Production (default, including missing or invalid MODERATION_MODE): requires OpenAI
 *   moderation; fails closed with HTTP 503 if missing or unreachable.
 * - Development/test (default): uses OpenAI moderation when configured and falls back
 *   to the local blocklist on unavailability.
 */
export function createModerationService({
  apiKey = process.env.GEMINI_API_KEY,
  model = process.env.GEMINI_MODEL,
  mode = process.env.MODERATION_MODE ?? '',
  isProduction = process.env.NODE_ENV === 'production',
  fetcher = fetch,
  timeoutMs = 8000,
  patterns = DEFAULT_LOCAL_BLOCKLIST,
  logger = console
} = {}) {
  const keys = resolveGeminiKeys(apiKey);
  const models = resolveGeminiModels(model);
  const explicitLocalMode = typeof mode === 'string' && mode.trim().toLowerCase() === 'local';

  async function callGeminiModeration(text) {
    const { response } = await callGeminiWithFailover({
      keys,
      models,
      fetcher,
      timeoutMs,
      messages: [
        { role: 'system', content: 'You are a chat moderator. Flag hate speech, slurs, harassment, threats, or severe abuse. Allow normal cricket banter. Return JSON {"flagged": true} or {"flagged": false}.' },
        { role: 'user', content: text }
      ]
    });
    if (!response.ok) {
      throw new ModerationUnavailableError('Chat moderation service unavailable', {
        reason: 'http_error', providerStatus: response.status
      });
    }
    let payload;
    try { payload = await response.json(); }
    catch { throw new ModerationUnavailableError('Chat moderation service unavailable', { reason: 'invalid_response' }); }
    let parsed;
    if (payload?.results?.[0] && typeof payload.results[0].flagged === 'boolean') {
      parsed = payload.results[0];
    } else {
      parsed = parseGeminiJson(payload?.choices?.[0]?.message?.content);
      if (!parsed) {
        throw new ModerationUnavailableError('Chat moderation service unavailable', { reason: 'invalid_response' });
      }
    }
    if (parsed && typeof parsed.flagged === 'string') {
      if (parsed.flagged.toLowerCase() === 'true') parsed.flagged = true;
      else if (parsed.flagged.toLowerCase() === 'false') parsed.flagged = false;
    }
    if (typeof parsed?.flagged !== 'boolean') {
      throw new ModerationUnavailableError('Chat moderation service unavailable', { reason: 'invalid_response' });
    }
    emitModerationLog(logger, 'info', 'provider_result', {
      provider: 'gemini', outcome: parsed.flagged ? 'blocked' : 'allowed'
    });
    return parsed.flagged
      ? { allowed: false, source: 'gemini', reason: 'Message rejected by moderation' }
      : { allowed: true, source: 'gemini' };
  }

  return {
    async check(text) {
      if (explicitLocalMode && !isProduction) {
        return checkLocalBlocklist(text, patterns);
      }

      if (isProduction) {
        if (!keys.length) {
          emitModerationLog(logger, 'warn', 'provider_failure', { provider: 'openai', reason: 'missing_api_key' });
          throw new ModerationUnavailableError('Chat moderation service unavailable');
        }
        try {
          return await callGeminiModeration(text);
        } catch (error) {
          const reason = error instanceof ModerationUnavailableError
            ? error.reason
            : (error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'request_error');
          const providerStatus = error instanceof ModerationUnavailableError ? error.providerStatus : undefined;
          emitModerationLog(logger, 'warn', 'provider_failure', {
            provider: 'openai', reason,
            ...(Number.isInteger(providerStatus) ? { providerStatus } : {})
          });
          throw new ModerationUnavailableError('Chat moderation service unavailable', { reason, providerStatus });
        }
      }

      if (keys.length) {
        try {
          return await callGeminiModeration(text);
        } catch (error) {
          const reason = error instanceof ModerationUnavailableError
            ? error.reason
            : (error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'request_error');
          const providerStatus = error instanceof ModerationUnavailableError ? error.providerStatus : undefined;
          emitModerationLog(logger, 'warn', 'provider_failure', {
            provider: 'openai', reason,
            ...(Number.isInteger(providerStatus) ? { providerStatus } : {})
          });
          return checkLocalBlocklist(text, patterns);
        }
      }

      return checkLocalBlocklist(text, patterns);
    }
  };
}
