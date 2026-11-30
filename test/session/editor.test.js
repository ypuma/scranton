import test from 'node:test';
import assert from 'node:assert/strict';
import { createEditor } from '../../src/session/editor.js';
import { COMMANDS } from '../../src/core/session.js';

const at = (e) => [e.text, e.cursor];

test('insert, delete, move and kill', () => {
  const e = createEditor();
  e.insert('hello world');
  e.left(); e.left();
  assert.deepEqual(at(e), ['hello world', 9]);
  e.backspace();
  assert.deepEqual(at(e), ['hello wold', 8]);
  e.del();
  assert.deepEqual(at(e), ['hello wod', 8]);
  e.home();
  assert.equal(e.cursor, 0);
  e.right();
  e.end();
  assert.equal(e.cursor, 9);
  e.killWord();
  assert.deepEqual(at(e), ['hello ', 6]);
  e.home(); e.right();
  e.killEnd();
  assert.deepEqual(at(e), ['h', 1]);
  e.killStart();
  assert.deepEqual(at(e), ['', 0]);
  e.backspace(); e.del(); e.left();
  assert.deepEqual(at(e), ['', 0]);
});

test('surrogate pairs and wide characters move as one character', () => {
  const e = createEditor();
  e.insert('a\u{1F600}界b');
  e.left(); e.left();
  assert.equal(e.cursor, 3);
  e.left();
  assert.equal(e.cursor, 1);
  e.del();
  assert.equal(e.text, 'a界b');
  e.right(); e.backspace();
  assert.deepEqual(at(e), ['ab', 1]);
});

test('multi-line: newline, Home/End and Ctrl+U/K act on the current line, Up/Down keep the column', () => {
  const e = createEditor();
  e.insert('first line');
  e.newline();
  e.insert('界2');
  e.up();
  assert.equal(e.cursor, 3, 'column 3 (a wide character and one more) on the line above');
  e.end();
  assert.equal(e.cursor, 10);
  e.down();
  assert.equal(e.cursor, e.text.length);
  e.home();
  assert.equal(e.cursor, 11);
  e.end(); e.killStart();
  assert.equal(e.text, 'first line\n');
  e.up(); e.home(); e.killEnd();
  assert.equal(e.text, '\n');
});

test('history: Up and Down walk sent inputs and restore the draft', () => {
  const e = createEditor();
  e.insert('one'); assert.equal(e.take(), 'one');
  e.insert('two'); e.take();
  e.insert('two'); e.take();
  e.insert('draft');
  e.up();
  assert.equal(e.text, 'two');
  e.up();
  assert.equal(e.text, 'one');
  e.up();
  assert.equal(e.text, 'one');
  e.down(); e.down();
  assert.equal(e.text, 'draft');
  assert.deepEqual(e.history, ['one', 'two']);
});

test('a trailing backslash continues the input instead of sending it', () => {
  const e = createEditor();
  e.insert('a \\');
  assert.equal(e.continues(), true);
  assert.equal(e.text, 'a \n');
  assert.equal(e.continues(), false);
});

test('Tab completes slash commands', () => {
  const candidates = (line) => COMMANDS.filter((c) => line.startsWith('/') && c.startsWith(line));
  const e = createEditor();
  e.insert('/res');
  assert.deepEqual(e.complete(candidates), ['/resume']);
  assert.equal(e.text, '/resume ');
  e.clear(); e.insert('/p');
  assert.deepEqual(e.complete(candidates), ['/pipeline', '/projects', '/provider']);
  assert.equal(e.text, '/p');
  e.clear(); e.insert('/lo');
  e.complete(candidates);
  assert.equal(e.text, '/log');
  e.left();
  assert.deepEqual(e.complete(candidates), [], 'only at the end of the input');
});
