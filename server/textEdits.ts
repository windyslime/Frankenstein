/** Bind either the historical single replacement or a batch for one path.
 * Both the provider boundary and local tool execution validate the shape. */
interface TextEdit {
  target: string;
  replacement: string;
}

function validPair(value: unknown): value is TextEdit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const pair = value as Record<string, unknown>;
  return (
    Object.keys(pair).length === 2 &&
    Object.hasOwn(pair, 'target') &&
    typeof pair.target === 'string' &&
    !!pair.target &&
    Object.hasOwn(pair, 'replacement') &&
    typeof pair.replacement === 'string'
  );
}

export function textEdits(args: Record<string, unknown>): TextEdit[] | undefined {
  const { path, ...body } = args;
  if (typeof path !== 'string' || !path.trim()) return;
  if (validPair(body)) return [body];
  if (Object.keys(body).length !== 1 || !Object.hasOwn(body, 'edits')) return;
  const { edits } = body;
  if (Array.isArray(edits) && edits.length && edits.every(validPair)) return edits;
}

/** Resolve every range on the same snapshot. No output is written until
 * every target is unique and the ranges are disjoint. Keep replacements
 * literal, including dollar signs and the file's original newline style. */
export function applyTextEdits(original: string, edits: TextEdit[]) {
  const crlf = original.includes('\r\n') && !/(?<!\r)\n/.test(original);
  const normalize = (s: string) => (crlf ? s.replace(/\r?\n/g, '\r\n') : s);
  const spans: { start: number; end: number; text: string; number: number }[] = [];
  const errors: string[] = [];
  for (const [index, edit] of edits.entries()) {
    const target = normalize(edit.target);
    const start = original.indexOf(target);
    const number = index + 1;
    if (start < 0) errors.push('第 ' + number + ' 处没有匹配，请核对最新原文');
    else if (original.indexOf(target, start + 1) !== -1)
      errors.push('第 ' + number + ' 处存在多处匹配，请包含唯一的相邻上下文');
    else spans.push({ start, end: start + target.length, text: normalize(edit.replacement), number });
  }
  spans.sort((a, b) => a.start - b.start);
  let end = 0;
  const chunks: string[] = [];
  for (const [i, span] of spans.entries()) {
    if (span.start < end) errors.push('第 ' + spans[i - 1].number + '、' + span.number + ' 处重叠，请合并片段');
    chunks.push(original.slice(end, span.start), span.text);
    end = span.end;
  }
  if (errors.length) return { ok: false as const, reason: errors.join('。') };
  chunks.push(original.slice(end));
  return { ok: true as const, text: chunks.join('') };
}
