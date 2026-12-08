import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Speakable } from '../src/view/speakable.ts';

const said = (pieces: readonly string[]): string[] => {
  const speakable = new Speakable();
  return [...pieces.map((piece) => speakable.push(piece)), speakable.end()];
};

test('words are handed on as each ends, before the line does, and a line ends as a sentence', () => {
  assert.deepEqual(said(['The build ', 'fin', 'ished and every', ' test passed\n']), ['The build ', '', 'finished and ', 'every test passed.\n', '']);
  assert.deepEqual(said(['Done!\nNext']), ['Done!\n', 'Next.\n']);
});

test('a code block, a table and a rule are not said; a heading, a bullet and a number lose their marks', () => {
  const text = '# Plan\n\n- **Fix** the `login` race\n1. Run it\n```ts\nconst a = 1;\n```\n| a | b |\n|---|---|\n---\nAll _good_ now.\n';
  assert.equal(said([text]).join(''), 'Plan.\nFix the login race.\nRun it.\nAll good now.\n');
  assert.equal(said([...text]).join(''), 'Plan.\nFix the login race.\nRun it.\nAll good now.\n');
});

test('a link is said by its words and a bare address as a link; one still open waits for its close; snake_case stays', () => {
  assert.equal(said(['See [the docs](https://example.com/a b) and https://example.com/x for read_file.\n']).join(''), 'See the docs and a link for read_file.\n');
  const speakable = new Speakable();
  assert.equal(speakable.push('See [the full '), '');
  assert.equal(speakable.push('docs](https://exa'), '');
  assert.equal(speakable.push('mple.com) now '), 'See the full docs now ');
});
