import { describe, expect, it } from 'vitest';
import { WorkspaceInventory } from '../../server/workspace';
import { jointFiles } from '../../server/jointEdit';
import { fieldDocument, citesField } from '../../server/jsonField';

describe('existing suite identity', () => {
  const index = new WorkspaceInventory();
  index.files.push('a.js', 'b.js', 'a.test.js', 'rules.md');
  const joint = (input: string) => jointFiles('Follow rules.md and fix a.js and b.js. ' + input, index);
  it.each([
    'Run node --test to check both.',
    '运行 node --test 核对结果。',
    'Use ' + '\x60node --test\x60' + ' to verify.',
  ])('requires an exact invocation decision when embedded · %s', (input) => {
    expect(joint(input)).toMatchObject({ command: 'node --test', embedded: true });
  });
  it.each([
    'Run ./node --test',
    'Run node --test a.test.js',
    'Run node --test --watch',
    'Run node --test | cat',
    'Run node --test && echo ok',
    'Run node --test:unit',
    'Run node --test/t',
    'Run node --test > out',
    'Run node --test; node --test',
    'echo node --test',
    'Run node --test --',
    'Run node --test foo',
    'Run node --test \x60foo\x60',
    'Run node --test $file',
  ])('never shortens another command to the full suite · %s', (input) => {
    expect(joint(input)).toBeUndefined();
  });
});

describe('grounding a field against stored JSON and original words', () => {
  it.each(['{"f":1,"f":2}', '{"f":1,"\\u0066":0}', '{"f":1e999}', '{"x":[9007199254740993]}'])(
    'declines ambiguous inputs · %s',
    (text) => expect(() => fieldDocument(text)).toThrow(),
  );
  it('counts structural separators only', () => {
    expect(fieldDocument('{"a:b":{"a:b":["key\\":3"]}}').keys).toEqual(new Set(['a:b']));
  });
  it('does not invent a branch from the filename or a different sentence', () => {
    const { keys } = fieldDocument('{"printer":{"dpi":90}}');
    const text = 'printer.json 中 dpi 换成 200。';
    expect(citesField(text, text, 'printer.json', 'printer.dpi', '200', keys)).toBe(false);
    expect(citesField('printer\n' + text, text, 'printer.json', 'printer.dpi', '200', keys)).toBe(false);
  });
  it('allows quoted values even if the string names a different key', () => {
    const { keys } = fieldDocument('{"main":{"mode":"light"},"auto":false}');
    const text = 'Set "mode" under main in view.json to "auto".';
    expect(citesField(text, text, 'view.json', 'main.mode', '"auto"', keys)).toBe(false);
    const phrase = 'view.json 中 main 下 "mode" 使用 "auto"。';
    expect(citesField(phrase, phrase, 'view.json', 'main.mode', '"auto"', keys)).toBe(true);
  });
});
