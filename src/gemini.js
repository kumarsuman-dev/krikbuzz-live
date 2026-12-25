export const GEMINI_CHAT_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';

function splitList(values) {
  const out = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    for (const part of value.split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return [...new Set(out)];
}

export function resolveGeminiKeys(explicitKey, env = process.env) {
  if (explicitKey !== undefined) {
    if (typeof explicitKey !== 'string' || !explicitKey.trim()) return [];
    const fromExplicit = splitList([explicitKey]);
    if (explicitKey === env.GEMINI_API_KEY) {
      return [...new Set([
        ...fromExplicit,
        ...splitList([env.GEMINI_API_KEY_2, env.GEMINI_API_KEY_3, env.GEMINI_API_KEY_4])
      ])];
    }
    return fromExplicit;
  }
  return splitList([
    env.GEMINI_API_KEY,
    env.GEMINI_API_KEY_2,
    env.GEMINI_API_KEY_3,
    env.GEMINI_API_KEY_4
  ]);
}

export function resolveGeminiModels(explicitModel, env = process.env) {
  if (explicitModel !== undefined) {
    const fromExplicit = splitList([explicitModel]);
    if (explicitModel === env.GEMINI_MODEL) {
      const extras = splitList([env.GEMINI_MODEL_2, 'gemini-2.5-flash', 'gemini-2.0-flash']);
      return [...new Set([...fromExplicit, ...extras])];
    }
    return fromExplicit.length ? fromExplicit : ['gemini-2.5-flash'];
  }
  const configured = splitList([env.GEMINI_MODEL, env.GEMINI_MODEL_2]);
  return [...new Set([...configured, 'gemini-2.5-flash', 'gemini-2.0-flash'])];
}

export function parseGeminiJson(content) {
  if (typeof content !== 'string') return null;
  let cleaned = content.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

const FAILOVER_STATUSES = new Set([400, 401, 403, 404, 429]);

/**
 * Calls Gemini's OpenAI-compatible chat completions endpoint with automatic
 * rotation across configured API keys and fallback models.
 */
export async function callGeminiWithFailover({
  keys,
  models,
  messages,
  responseFormat = { type: 'json_object' },
  fetcher = fetch,
  timeoutMs = 8000,
  endpoint = GEMINI_CHAT_ENDPOINT
}) {
  const keyList = Array.isArray(keys) ? keys.filter(Boolean) : [];
  const modelList = Array.isArray(models) && models.length ? models.filter(Boolean) : ['gemini-2.5-flash'];
  if (!keyList.length) {
    const err = new Error('GEMINI_API_KEY is not configured');
    err.code = 'MISSING_API_KEY';
    throw err;
  }

  // Try each (key, model) pair; rotate key first on quota/auth errors, model on 404/400.
  const pairs = [];
  for (const model of modelList) {
    for (const key of keyList) {
      pairs.push({ key, model });
    }
  }

  let lastResponse = null;
  let lastError = null;
  for (const { key, model } of pairs) {
    try {
      const response = await fetcher(endpoint, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          authorization: 'Bearer ' + key,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model,
          ...(responseFormat ? { response_format: responseFormat } : {}),
          messages
        })
      });
      if (response.ok) return { response, model };
      lastResponse = response;
      if (FAILOVER_STATUSES.has(response.status) || response.status >= 500) {
        continue;
      }
      return { response, model };
    } catch (error) {
      lastError = error;
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        // Still allow a fallback key/model if more than one pair is configured
        if (pairs.length > 1) continue;
      }
    }
  }

  if (lastResponse) return { response: lastResponse, model: modelList[0] };
  throw lastError ?? new Error('Gemini request failed');
}
