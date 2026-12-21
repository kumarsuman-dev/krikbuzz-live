// Keep provider labels in API payloads while matching common S1 / 1 labels
// for calculations. Unknown labels remain unmatched.
export function inningsKey(value) {
  if (value == null) return null;
  const text=String(value).trim();
  const numbered=/^(?:S)?(\d+)$/i.exec(text);
  return numbered ? String(Number(numbered[1])) : text;
}
