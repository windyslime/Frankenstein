// A semantic action nominates a field. Only the original request and the
// existing document can supply its path and scalar, even in the fast lane.
const quoted = /"(?:[^"\\]|\\.)*"/g;

export function fieldDocument(text: string) {
  const value = JSON.parse(text);
  const keys = new Set<string>();
  const pending: unknown[] = [value];
  let members = 0;
  while (pending.length) {
    const next = pending.pop();
    if (
      typeof next === 'number' &&
      (!Number.isFinite(next) || (Number.isInteger(next) && !Number.isSafeInteger(next)))
    )
      throw Error('不能无损核对数字');
    if (!next || typeof next !== 'object') continue;
    for (const [key, item] of Object.entries(next)) {
      if (!Array.isArray(next)) {
        keys.add(key);
        members++;
      }
      pending.push(item);
    }
  }
  // JSON.parse silently discards shadowed properties. Count structural
  // colons in the valid JSON, skipping all quoted strings including escapes.
  if (text.replace(quoted, '').split(':').length - 1 !== members) throw Error('存在重复字段');
  return { value, keys };
}

export function citesField(
  request: string,
  evidence: string,
  file: string,
  field: string,
  literal: string,
  keys: ReadonlySet<string>,
) {
  const parts = field.split('.');
  if (parts.some((part) => !keys.has(part)) || (parts.length > 1 && keys.has(field))) return false;
  const start = request.indexOf(evidence);
  if (start < 0 || !evidence) return false;
  let next = 0,
    found = false;
  // Keep dotted words, paths, numbers and quoted literals whole. Plain
  // words between the keys may be prose in any language.
  for (const match of request.matchAll(/"(?:[^"\\]|\\.)*"|[\w+./-]+/g)) {
    const token = match[0].replace(/\.$/, '');
    if (!token || token === file || token === './' + file) continue;
    const quotedToken = token.startsWith('"');
    const word = quotedToken ? JSON.parse(token) : token;
    const segments = word.split('.');
    const cited = match.index >= start && match.index + token.length <= start + evidence.length;
    if (next === parts.length && token === literal) {
      if (!cited || found) return false;
      found = true;
    } else if (segments.some((key: string) => keys.has(key))) {
      if (!cited || found || segments.some((key: string) => key !== parts[next++])) return false;
    } else if (quotedToken || /^(?:[+.-]?\d|true$|false$|null$)/.test(token)) return false;
  }
  return found;
}
