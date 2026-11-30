import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

/** Fake TTY streams plus a tiny screen model of what the session drew (cursor moves, EL, ED, text). */
export function fakeTerminal({ columns = 100, rows = 30 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.rawModes = [];
  stdin.setRawMode = (on) => { stdin.isRaw = on; stdin.rawModes.push(on); return stdin; };
  const stdout = new EventEmitter();
  let raw = '', grid = blank(), row = 0, col = 0;
  function blank() { return Array.from({ length: rows }, () => []); }
  function feed(text) {
    for (let i = 0; i < text.length;) {
      if (text[i] === '\x1b') {
        const m = /^\x1b\[([?0-9;]*)([A-Za-z~])/.exec(text.slice(i));
        if (m) {
          const [, args, op] = m;
          if (op === 'H') { const [r = 1, c = 1] = args.split(';').map(Number); row = r - 1; col = c - 1; }
          else if (op === 'K') grid[row].length = Math.min(grid[row].length, col);
          else if (op === 'J') { if (args === '2') grid = blank(); else { grid[row].length = Math.min(grid[row].length, col); for (let r = row + 1; r < rows; r++) grid[r] = []; } }
          i += m[0].length;
          continue;
        }
        i++;
        continue;
      }
      const ch = String.fromCodePoint(text.codePointAt(i));
      if (ch === '\n') { row = Math.min(rows - 1, row + 1); col = 0; }
      else if (row < rows) { while (grid[row].length < col) grid[row].push(' '); grid[row][col++] = ch; }
      i += ch.length;
    }
  }
  Object.assign(stdout, {
    isTTY: true, columns, rows,
    write(chunk) { const text = String(chunk); raw += text; feed(stripSgr(text)); return true; }
  });
  const screen = () => grid.map((r) => r.join('').trimEnd()).join('\n');
  return {
    stdin, stdout,
    stderr: { isTTY: true, text: '', write(s) { this.text += s; return true; } },
    get raw() { return raw; },
    get plain() { return stripVTControlCharacters(raw); },
    screen,
    /** Waits until the drawn screen matches; fails with the screen after 10 seconds. */
    async until(pattern, what = String(pattern)) {
      for (const end = Date.now() + 10000; ;) {
        if (typeof pattern === 'function' ? pattern() : pattern.test(screen())) return;
        if (Date.now() > end) throw new Error(`Timed out waiting for ${what}; screen:\n${screen()}`);
        await sleep(5);
      }
    },
    type(text) { stdin.write(text); },
    resize(c, r) { stdout.columns = c; stdout.rows = r; columns = c; rows = r; grid = blank(); stdout.emit('resize'); }
  };
}

const stripSgr = (text) => text.replace(/\x1b\[[0-9;]*m/g, '');
