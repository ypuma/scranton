import test from 'node:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters } from 'node:util';
import { createTranscript, sanitizeOutput, wrapAnsi, wrapLines } from '../../src/session/transcript.js';
import { visibleWidth } from '../../src/dashboard/text.js';

const RED = '\x1b[31m', BOLD = '\x1b[1m', RESET = '\x1b[0m';

test('wrapping keeps the color on every wrapped row and closes it at each row end', () => {
  const rows = wrapAnsi(`ok ${RED}abcdefghij${RESET} end`, 6);
  assert.deepEqual(rows.map(stripVTControlCharacters), ['ok', 'abcdef', 'ghij', 'end']);
  assert.equal(rows[0], 'ok');
  assert.equal(rows[1], `${RED}abcdef${RESET}`);
  assert.equal(rows[2], `${RED}ghij${RESET}`);
  assert.equal(rows[3], 'end');
  const spread = wrapAnsi(`${RED}one two three${RESET}`, 8);
  assert.deepEqual(spread, [`${RED}one two${RESET}`, `${RED}three${RESET}`]);
  for (const row of [...rows, ...spread]) assert.ok(visibleWidth(row) <= 8);
});

test('prose wraps at the last space that fits; a long token without spaces still hard-wraps', () => {
  const prose = 'Ctrl+C stops a run; at the prompt it clears the input.';
  const rows = wrapAnsi(prose, 30);
  assert.deepEqual(rows, ['Ctrl+C stops a run; at the', 'prompt it clears the input.']);
  for (const width of [6, 9, 13, 20, 31]) {
    const wrapped = wrapAnsi(prose, width);
    for (const row of wrapped) assert.ok(visibleWidth(row) <= width, `${width}: ${row}`);
    assert.equal(wrapped.join(' ').replace(/ +/g, ' '), prose, 'no word is lost or split where a space allows a break');
  }
  const path = 'see /home/luan/projects/calc/src/very/long/path/to/file.js now';
  const hard = wrapAnsi(path, 12);
  assert.deepEqual(hard.slice(0, 3), ['see', '/home/luan/p', 'rojects/calc']);
  for (const row of hard) assert.ok(visibleWidth(row) <= 12);
  assert.equal(hard.join('').replace(/ /g, ''), path.replace(/ /g, ''));
  assert.deepEqual(wrapAnsi('hello world', 5), ['hello', 'world']);
});

test('wrapping never splits an escape sequence or a wide character', () => {
  const line = `${BOLD}${RED}界界界${RESET}x界`;
  for (let width = 1; width <= 8; width++) {
    const rows = wrapAnsi(line, width);
    assert.equal(rows.map(stripVTControlCharacters).join(''), '界界界x界', `width ${width}`);
    for (const row of rows) {
      assert.ok(visibleWidth(row) <= Math.max(width, 2), `row fits at width ${width}`);
      assert.doesNotMatch(row.replace(/\x1b\[[0-9;]*m/g, ''), /\x1b|\[[0-9;]*m/, 'no broken escape');
    }
  }
  assert.deepEqual(wrapAnsi('a界', 2).map(stripVTControlCharacters), ['a', '界']);
  assert.deepEqual(wrapLines(['', 'abc'], 2), ['', 'ab', 'c']);
});

test('captured output keeps only SGR colors and printable text', () => {
  assert.equal(sanitizeOutput(`a\r\nb\x1b[2K\x1b[1G${RED}c${RESET}\x07\x1b]0;title\x07\td\u202e`), `a\nb${RED}c${RESET}    d`);
});

test('the unfinished last line is visible, an escape cut between writes is kept, and the transcript is bounded', () => {
  const t = createTranscript({ limit: 3 });
  t.write('Approve? ');
  assert.deepEqual(t.lines(), ['Approve? ']);
  t.write('\x1b[3');
  t.write('1mred\x1b[0m\n');
  assert.deepEqual(t.lines(), [`Approve? ${RED}red${RESET}`]);
  for (const n of [1, 2, 3, 4]) t.write(`line ${n}\n`);
  assert.deepEqual(t.lines(), ['line 2', 'line 3', 'line 4']);
  t.add('notice');
  assert.deepEqual(t.lines(), ['line 3', 'line 4', 'notice']);
});

test('an answer shows once on the prompt line; a terminal-mode echo of it is dropped', () => {
  const t = createTranscript();
  t.write('   > ');
  t.answer('f');
  // readline in terminal mode echoes the typed characters and then CR LF.
  t.write('f');
  t.write('\r\n');
  t.write('   Feedback: ');
  assert.deepEqual(t.lines(), ['   > f', '   Feedback: ']);
  // A reader that does not echo: the next output is not swallowed.
  t.answer('yes');
  t.write('yeah, approved\n');
  assert.deepEqual(t.lines().slice(-2), ['   Feedback: yes', 'yeah, approved']);
});
