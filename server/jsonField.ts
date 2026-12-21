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

// This parser only nominates an operand. Authorization, repository rules,
// the old value and the complete resulting document are checked separately.
const scalar = String.raw`("(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)`;
const fileField = String.raw`([\p{L}\p{N}_.\/-]+\.json)\s*(?:中|里)?的?\s*([a-zA-Z_][\w-]*(?:\.[a-zA-Z_][\w-]*)*)`;
const fieldRequest = new RegExp(
  String.raw`^(?:请)?(?:把|将|修改|更新)?\s*` + fileField +
  String.raw`\s*(?:从\s*` + scalar + String.raw`\s*)?(?:改成|改为|修改为|更新为|调整为)\s*` + scalar +
  String.raw`\s*(?:[，,]\s*(?:保留(?:其他|其余)字段|(?:其他|其余)字段(?:保持原值|(?:保持)?不变)))?[。.]?$`, 'u',
);
export function parseFieldEdit(request:string) {
  const match=fieldRequest.exec(request);
  if(match)return {file:match[1],field:match[2],before:match[3],after:match[4]};
}
