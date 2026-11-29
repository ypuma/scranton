// Long text made readable (js/long-text.js): counting lines, what is a payload, the code block whose wrapped lines
// keep their indent, the path that wraps between its folders, and the control that folds a long text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  countLines, isFoldable, foldWord, jsonPayload, looksStructured, richBlocks, codeLines, pathParts,
  FOLD_LINES, FOLD_SLACK, WRAP_CHARS,
} from '../../visualizer/public/js/long-text.js';

const read = (file) => readFileSync(new URL(`../../visualizer/public/${file}`, import.meta.url), 'utf8');
const LINES = (n) => Array.from({ length: n }, (_, i) => `Line ${i + 1}`).join('\n');

test('lines: the text\'s own, and the ones a long line wraps to in the reading column', () => {
  assert.deepEqual([FOLD_LINES, FOLD_SLACK, WRAP_CHARS], [12, 4, 68]);
  assert.deepEqual([countLines(''), countLines(null), countLines('one'), countLines('a\nb\n\nd')], [1, 1, 1, 4]);
  assert.equal(countLines('x'.repeat(WRAP_CHARS)), 1);
  assert.equal(countLines('x'.repeat(WRAP_CHARS + 1)), 2);
  assert.equal(countLines(`${'x'.repeat(WRAP_CHARS * 3)}\nshort`), 4, 'a paragraph on one line counts as the lines it takes');
  assert.equal(countLines('x'.repeat(250), 100), 3);
  // folding hides nothing worth a button until the text is clearly longer than the fold
  assert.deepEqual([isFoldable(12), isFoldable(16), isFoldable(17), isFoldable(28, 24), isFoldable(29, 24)], [false, false, true, false, true]);
  assert.deepEqual([foldWord(false, 30), foldWord(true, 30)], ['Show all (30 lines)', 'Show less']);
});

test('a payload: text that is one JSON object or array; anything else is prose', () => {
  const plan = { milestones: [{ id: 'm1', title: 'Storage' }] };
  assert.equal(jsonPayload(JSON.stringify(plan)), JSON.stringify(plan, null, 2), 'one line of JSON is laid out');
  assert.equal(jsonPayload(`  ${JSON.stringify(plan)}\n`), JSON.stringify(plan, null, 2));
  const pretty = JSON.stringify(plan, null, 4);
  assert.equal(jsonPayload(pretty), pretty, 'JSON that already has its lines is kept as it was written');
  // what would not come back the same is not laid out again: no digit of the model is touched
  const odd = '{"n":1.0,"big":12345678901234567890}';
  assert.equal(jsonPayload(odd), odd);
  assert.equal(jsonPayload('[1,2]'), '[\n  1,\n  2\n]');
  for (const text of ['', null, 'I planned three milestones.', '[PLAN_READY]', '{"milestones": oops}', '{ not json }', '"a string"', '42', 'Result: {"a":1}', '{"a":1} and more']) {
    assert.equal(jsonPayload(text), null, String(text));
  }
  // a text still being written cannot be parsed: how it starts decides
  for (const text of ['{', '{\n  "milestones": [', '[\n  {', '{"a', '[{"id":', '```json\n{', '  ```']) assert.equal(looksStructured(text), true, text);
  for (const text of ['', 'The plan', '[PLAN_READY]', '[three] steps', '{curly} prose', 'Use `code` here']) assert.equal(looksStructured(text), false, text);
  assert.deepEqual(richBlocks('{"a":1}'), [{ type: 'code', lang: 'json', text: '{\n  "a": 1\n}' }]);
  assert.deepEqual(richBlocks('Text\n```js\nx()\n```').map((b) => b.type), ['p', 'code'], 'anything else is the Markdown subset');
});

test('code lines: every line with the columns of its indent, a tab as two, a very deep one capped', () => {
  assert.deepEqual(codeLines('a\n  b\n\tc\n \t d\n'), [
    { indent: 0, text: 'a' }, { indent: 2, text: '  b' }, { indent: 2, text: '\tc' }, { indent: 4, text: ' \t d' }, { indent: 0, text: '' },
  ]);
  assert.equal(codeLines(`${' '.repeat(80)}deep`)[0].indent, 24, 'the text keeps most of the line');
  assert.deepEqual(codeLines(''), [{ indent: 0, text: '' }]);
});



test('a path wraps after a separator, never in the middle of a name, and says itself whole in its title', () => {
  assert.deepEqual(pathParts('C:\\Users\\me\\Project_Scranton'), ['C:\\', 'Users\\', 'me\\', 'Project_Scranton']);
  assert.deepEqual(pathParts('/home/me/ws/'), ['/', 'home/', 'me/', 'ws/']);
  assert.deepEqual(pathParts('\\\\server\\share\\x'), ['\\\\', 'server\\', 'share\\', 'x']);
  assert.deepEqual([pathParts('todo.js'), pathParts(''), pathParts(null)], [['todo.js'], [''], ['']]);
  // drawn by the islands' PathText: shared-text-island.test.js
});


test('stylesheet and module: the shared rules exist, and the module touches no DOM', () => {
  const css = read('styles.css');
  assert.match(css, /\[data-clamp="closed"\] \{\s*max-height: var\(--clamp-h, 19\.2em\);\s*overflow: hidden;\s*-webkit-mask-image:/);
  assert.match(css, /\.code-block \{[^}]*padding: var\(--s3\) var\(--s4\);[^}]*font: var\(--fs-s\)\/1\.55 var\(--mono\);/);
  assert.match(css, /\.path \{ overflow-wrap: anywhere; \}/, 'a name longer than the line still breaks, as the last resort');
  const js = read('js/long-text.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  assert.doesNotMatch(js, /document|createElement|innerHTML|outerHTML|insertAdjacentHTML|DOMParser|\.href\b|\.src\b/);
});

