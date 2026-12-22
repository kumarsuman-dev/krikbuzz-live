/**
 * Create an in-memory sliding-window rate limiter with bounded key capacity.
 * Process-local only: multi-instance deployments require shared external state.
 */
export function createRateLimiter({ max = 10, windowMs = 60_000, maxKeys = 10_000, now = () => Date.now() } = {}) {
  if (!Number.isInteger(max) || max < 1) {
    throw new Error('Rate limiter max must be a positive integer');
  }
  if (!Number.isInteger(windowMs) || windowMs < 1) {
    throw new Error('Rate limiter windowMs must be a positive integer');
  }
  if (!Number.isInteger(maxKeys) || maxKeys < 1) {
    throw new Error('Rate limiter maxKeys must be a positive integer');
  }

  const hits = new Map();

  function pruneAll(cutoff) {
    for (const [key, timestamps] of hits) {
      const recent = timestamps.filter(ts => ts > cutoff);
      if (recent.length) hits.set(key, recent);
      else hits.delete(key);
    }
  }

  return {
    /** Consume one attempt for `key` and return `{ allowed, remaining, retryAfterMs }`. */
    consume(key) {
      const current = now();
      const cutoff = current - windowMs;

      if (!hits.has(key) && hits.size >= maxKeys) {
        pruneAll(cutoff);
        while (hits.size >= maxKeys) {
          const oldestKey = hits.keys().next().value;
          hits.delete(oldestKey);
        }
      } else if (hits.size > 1000) {
        pruneAll(cutoff);
      }

      const existing = hits.get(key);
      const recent = existing ? existing.filter(ts => ts > cutoff) : [];

      if (recent.length >= max) {
        hits.set(key, recent);
        const retryAfterMs = Math.max(1, recent[0] + windowMs - current);
        return { allowed: false, remaining: 0, retryAfterMs };
      }

      recent.push(current);
      // Refresh insertion order so active keys are not evicted first.
      if (hits.has(key)) hits.delete(key);
      hits.set(key, recent);
      return { allowed: true, remaining: max - recent.length, retryAfterMs: 0 };
    },

    size() {
      return hits.size;
    },

    reset() {
      hits.clear();
    }
  };
}
