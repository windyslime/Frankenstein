// Match the default read and grep windows from the local Pi CLI. A window
// controls one tool result. It does not limit model output or file size.
export const textPageBytes = 50 * 1024;
export const textPageLines = 2000;
export const searchPageMatches = 100;
const searchWidth = 500;

export interface TextCursor {
  startLine: number;
  startColumn: number;
}

export interface TextRange extends TextCursor {
  endLine: number;
}

function columnIndex(line: string, start: number) {
  if (start === 1) return 0;
  let index = 0;
  for (const point of line) {
    index += point.length;
    if (--start === 1) return index;
  }
  return -1;
}

/** Always return whole lines unless a single line cannot fit. Columns
 * count Unicode code points in the already redacted line, starting at one.
 * A continuation can neither skip a suffix nor prove a full-file read. */
export function textWindow(lines: string[], range: TextRange, redact: (s: string) => string) {
  const { startLine, startColumn } = range;
  if (startLine < 1 || startLine > lines.length || range.endLine < startLine || startColumn < 1) return;
  const last = Math.min(lines.length, range.endLine, startLine + textPageLines - 1);
  let available = textPageBytes;
  const rendered: string[] = [];
  let next: TextCursor | undefined;
  let partialLastLine = false;
  for (let number = startLine; number <= last; number++) {
    const safe = redact(lines[number - 1]);
    const index = number === startLine ? columnIndex(safe, startColumn) : 0;
    if (index < 0 || (index && index >= safe.length)) return;
    const prefix = number + ': ';
    const line = safe.slice(index);
    const bytes = Buffer.byteLength(prefix) + Buffer.byteLength(line) + (rendered.length ? 1 : 0);
    if (bytes <= available) {
      rendered.push(prefix + line);
      available -= bytes;
      continue;
    }
    if (!rendered.length) {
      let end = 0;
      let column = startColumn;
      available -= Buffer.byteLength(prefix);
      for (const point of line) {
        available -= Buffer.byteLength(point);
        if (available < 0) break;
        end += point.length;
        column++;
      }
      rendered.push(prefix + line.slice(0, end));
      partialLastLine = true;
      next = { startLine: number, startColumn: column };
    }
    break;
  }
  const endLine = startLine + rendered.length - 1;
  if (!next && endLine < lines.length) next = { startLine: endLine + 1, startColumn: 1 };
  return {
    endLine,
    partialLastLine,
    body: rendered.join('\n'),
    next,
    complete: startLine === 1 && startColumn === 1 && !next,
  };
}

export function searchSnippet(line: string, position: number) {
  let start = Math.max(0, Math.min(position - 96, line.length - searchWidth));
  // JS regexp offsets are UTF-16 units. Keep both ends on scalar boundaries.
  if (start && /[\uDC00-\uDFFF]/.test(line[start])) start--;
  let end = start + searchWidth;
  if (end < line.length && /[\uDC00-\uDFFF]/.test(line[end])) end--;
  return (start ? '…' : '') + line.slice(start, end) + (end < line.length ? '…' : '');
}

/** Compiler summaries and tracebacks are usually at the end. If the last
 * line alone is larger than a page, return its largest valid UTF-8 suffix. */
export function terminalWindow(lines: string[]) {
  let free = textPageBytes;
  let start = lines.length;
  while (start > 0 && lines.length - start < textPageLines) {
    const bytes = Buffer.byteLength(lines[start - 1]) + (start === lines.length ? 0 : 1);
    if (bytes > free) break;
    free -= bytes;
    start--;
  }
  if (start === 0) return lines;
  if (start === lines.length) {
    const buffer = Buffer.from(lines[start - 1]);
    let offset = buffer.byteLength - textPageBytes;
    while ((buffer[offset] & 0xc0) === 0x80) offset++;
    return ['[末行过长，仅显示最后 50 KiB 以内的内容]', buffer.toString('utf8', offset)];
  }
  return ['[已省略前 ' + start + ' 行，以下为末尾输出]', ...lines.slice(start)];
}
