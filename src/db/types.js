// PostgreSQL int8 values normally arrive as strings. Preserve nulls and reject rounding.
export function safeInteger(value) {
  if (value === null) return null;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError('Integer is outside the safe range');
    return value;
  }
  if (typeof value !== 'bigint' && (typeof value !== 'string' || !/^-?\d+$/.test(value))) {
    throw new TypeError('Expected an integer or null');
  }
  const integer = BigInt(value);
  if (integer > BigInt(Number.MAX_SAFE_INTEGER) || integer < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError('Integer is outside the safe range');
  }
  return Number(integer);
}
