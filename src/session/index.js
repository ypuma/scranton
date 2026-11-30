// The interactive session's full-screen terminal front end. The core (src/core/session.js) decides what
// a submitted line means; this module owns the terminal and runs commands with virtual streams.
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { PACKAGE_ROOT } from '../core/config.js';
import { createSession, modelRows, thinkingRows } from '../core/session.js';
import { selectorRows, selectorView } from './selector.js';
import { visibleWidth } from '../dashboard/text.js';
import { createEditor } from './editor.js';
import { createTranscript, wrapLines } from './transcript.js';
import { renderFrame } from './render.js';

export { renderFrame } from './render.js';

const ENTER = '\x1b[?1049h\x1b[2J\x1b[H\x1b[?2004h';
export const LEAVE = '\x1b[?2004l\x1b[?2026l\x1b[0m\x1b[?25h\x1b[?1049l';
const SYNC_BEGIN = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';
const SPIN_MS = 100;
const STYLE = { bold: '\x1b[1m', dim: '\x1b[2m', error: '\x1b[31m' };
const styled = (text, kind) => (STYLE[kind] ? `${STYLE[kind]}${text}\x1b[0m` : text);

function useColor(stdout, env) {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '' && env.FORCE_COLOR !== '0') return true;
  return Boolean(stdout.isTTY) && env.TERM !== 'dumb';
}

/** Commands run inside this process with virtual terminal streams; SCRANTON_SESSION=1 drops "how to continue" lines. */
function inProcessRunner({ env, cwd }) {
  return async (argv, streams) => {
    const { runCli } = await import('../core/cli.js');
    return runCli(argv, { ...streams, env: { ...env, SCRANTON_SESSION: '1' }, cwd });
  };
}

/** Sign-in commands need the real terminal (browser output, hidden key prompt). */
function childRunner({ env, cwd }) {
  return (argv) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(PACKAGE_ROOT, 'bin', 'scranton.js'), ...argv], { cwd, stdio: 'inherit', env: { ...env, SCRANTON_SESSION: '1' } });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? 128 + (os.constants.signals[signal] ?? 0)));
  });
}

/** A write-only stream that looks like a terminal to the command and appends to the transcript. */
function virtualTerminal(onWrite, columns) {
  const stream = new EventEmitter();
  Object.assign(stream, {
    isTTY: true, columns, rows: 24, writable: true,
    write(chunk, encoding, callback) {
      onWrite(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding : 'utf8'));
      (typeof encoding === 'function' ? encoding : callback)?.();
      return true;
    },
    end() {}
  });
  return stream;
}

// A chunk with a line break before its end is a paste from a terminal without paste markers.
const burstChunk = (chunk) => /[\r\n]/.test(String(chunk).replace(/(\r\n|\r|\n)$/, ''));
const shortHome = (dir) => { const home = os.homedir(); return dir === home ? '~' : dir.startsWith(home + path.sep) ? `~${dir.slice(home.length)}` : dir; };

export async function runSession({ values = {}, stdout = process.stdout, stderr = process.stderr, stdin = process.stdin, env = process.env, cwd = process.cwd(),
  runCommand, runInteractive, pipelineCheck, frameMs = 16, exit = (code) => process.exit(code), loadRunConfig, listModels, saveAgentSetting } = {}) {
  const session = createSession({ values, env, cwd, ...(pipelineCheck ? { pipelineCheck } : {}), ...(loadRunConfig ? { loadRunConfig } : {}), ...(listModels ? { listModels } : {}), ...(saveAgentSetting ? { saveAgentSetting } : {}) });
  runCommand ??= inProcessRunner({ env, cwd });
  runInteractive ??= childRunner({ env, cwd });
  const color = useColor(stdout, env), ascii = Boolean(values.ascii);
  const editor = createEditor(), transcript = createTranscript();
  for (const [text, kind] of session.welcome()) transcript.add(styled(text, kind));
  transcript.add('');

  let scroll = 0, lastTotal = 0, hint = null, exitArmed = false, running = null, busy = false, pasting = false, burst = false;
  let shown = null, timer = null, spin = null, closed = false, suspended = false, raw = false, waitingEnter = null, finish;
  const width = () => stdout.columns || 80, height = () => stdout.rows || 24;
  const finished = new Promise((resolve) => { finish = resolve; });

  const frameState = () => {
    const s = session.state;
    return {
      header: { folder: shortHome(s.folder), project: s.project ? s.project.name : null, engine: s.engineName, chat: s.chat ? `chat ${s.chat.id.slice(0, 8)} ${s.chat.title}` : 'new chat' },
      lines: transcript.lines(), scroll,
      input: { text: editor.text, cursor: editor.cursor, placeholder: running ? 'Answers for the running command go here; Enter sends' : 'Ask for a change, or type /help' },
      status: { running: running && { label: running.label, elapsedMs: Date.now() - running.started, stopping: running.stopping, frame: running.frame, hint: running.hint }, hint },
      panel: panel && panelView()
    };
  };

  // ---- The model selector: roles, then a model, then a thinking level.
  let panel = null;
  const panelRows = () => selectorRows(panel);
  const panelView = () => selectorView(panel);
  async function openModels() {
    panel = { level: 'roles', choices: null, selected: 0, filter: '' };
    hint = null;
    schedule();
    try { panel.choices = await session.modelChoices(); }
    catch (err) { panel = null; transcript.add(styled(`scranton: ${String(err?.message ?? err).split('\n')[0]}`, 'error')); }
    schedule();
  }
  function applyChoice(choice) {
    const target = panel.target;
    panel = null;
    for (const [text, kind] of session.applyModel(target, choice)) transcript.add(styled(text, kind === 'plain' ? null : kind));
    scroll = 0;
  }
  function panelBack() {
    hint = null;
    if (panel.level === 'thinking') { panel.level = 'models'; panel.selected = panel.modelIndex ?? 0; }
    else if (panel.level === 'models') { panel.level = 'roles'; panel.selected = panel.roleIndex ?? 0; panel.filter = ''; }
    else panel = null;
  }
  function panelKey(str, key) {
    const name = key.name;
    if (key.ctrl && name === 'c') { panel = null; hint = null; return; }
    if (!panel.choices) return;
    const rows = panelRows(), page = Math.max(1, height() - 8);
    if (name === 'escape' || name === 'left') { panelBack(); return; }
    hint = null;
    if (name === 'up') panel.selected = Math.max(0, panel.selected - 1);
    else if (name === 'down') panel.selected = Math.min(Math.max(0, rows.length - 1), panel.selected + 1);
    else if (name === 'pageup') panel.selected = Math.max(0, panel.selected - page);
    else if (name === 'pagedown') panel.selected = Math.min(Math.max(0, rows.length - 1), panel.selected + page);
    else if (name === 'return' || name === 'enter') {
      const row = rows[panel.selected];
      if (!row) return;
      if (panel.level === 'roles') {
        if (row.pinned) { hint = `${row.label}: the model is ${row.note}; change it there.`; return; }
        const role = panel.choices.roles.find((r) => r.id === row.value);
        Object.assign(panel, { level: 'models', target: row.value, targetName: row.label, role, roleIndex: panel.selected, filter: '' });
        const models = modelRows(panel.choices);
        panel.selected = Math.max(0, role?.model ? models.findIndex((m) => m.value && m.value.provider === role.model.provider && m.value.model === role.model.model) : 0);
      } else if (panel.level === 'models') {
        if (row.reasoning === false) { applyChoice({ model: row.value }); return; }
        Object.assign(panel, { level: 'thinking', model: row.value, modelLabel: row.label, modelIndex: panel.selected });
        panel.selected = Math.max(0, thinkingRows().findIndex((t) => t.value === (panel.role?.thinking ?? null)));
      } else applyChoice({ model: panel.model, thinking: row.value });
    } else if (panel.level === 'models' && name === 'backspace') { panel.filter = panel.filter.slice(0, -1); panel.selected = 0; }
    else if (panel.level === 'models' && str && !key.ctrl && !key.meta && !/^[\x00-\x1f\x7f]$/.test(str)) { panel.filter += str; panel.selected = 0; }
  }

  function draw() {
    clearTimeout(timer); timer = null;
    if (closed || suspended) return;
    const w = width(), h = height();
    // While scrolled up, new output must not move the view.
    const total = wrapLines(transcript.lines(), w).length;
    if (scroll > 0 && total > lastTotal) scroll += total - lastTotal;
    lastTotal = total;
    const frame = renderFrame(frameState(), { width: w, height: h, color, ascii });
    if (!panel) scroll = frame.scroll;
    let out = '';
    frame.forEach((line, i) => {
      if (shown && shown[i] === line) return;
      // EL right after a full-width line would erase its last cell on some terminals.
      out += `\x1b[${i + 1};1H${line}${visibleWidth(line) < w ? '\x1b[K' : ''}`;
    });
    if (frame.length < h && (!shown || frame.length < shown.length)) out += `\x1b[${frame.length + 1};1H\x1b[J`;
    shown = frame;
    out += frame.cursor ? `\x1b[${frame.cursor.row + 1};${frame.cursor.col + 1}H\x1b[?25h` : '\x1b[?25l';
    stdout.write(SYNC_BEGIN + '\x1b[?25l' + out + SYNC_END);
  }
  const schedule = () => { if (!timer && !closed) timer = setTimeout(draw, frameMs); };

  const ui = {
    notice(text, kind = 'dim') { transcript.add(styled(text, kind === 'plain' ? null : kind)); schedule(); },
    clear() { transcript.clear(); scroll = 0; schedule(); },
    openModels,
    async run(argv, label) {
      transcript.finish();
      const input = new PassThrough();
      input.isTTY = true;
      const streams = { stdout: virtualTerminal((t) => { transcript.write(t); schedule(); }, width()), stderr: virtualTerminal((t) => { transcript.write(t); schedule(); }, width()), stdin: input };
      running = { label, started: Date.now(), stopping: false, frame: 0, stdin: input, streams };
      spin = setInterval(() => { if (running) { running.frame++; schedule(); } }, SPIN_MS);
      schedule();
      try {
        const code = await runCommand(argv, streams);
        transcript.finish();
        if (code === 130) transcript.add(styled('Stopped.', 'dim'));
        return code;
      } catch (err) {
        transcript.finish();
        transcript.add(styled(`scranton: ${String(err?.message ?? err).split('\n')[0]}`, 'error'));
        return 1;
      } finally {
        clearInterval(spin); spin = null;
        running = null;
        input.end();
        schedule();
      }
    },
    async interactive(argv) {
      suspend();
      let code;
      try { code = await runInteractive(argv); }
      catch (err) { stderr.write(`scranton: ${err?.message ?? err}\n`); code = 1; }
      stdout.write(`\n${argv[0]} ended${code ? ` with exit code ${code}` : ''}. Press Enter to return to the session.\n`);
      await new Promise((resolve) => { waitingEnter = resolve; setRaw(true); stdin.resume(); });
      waitingEnter = null;
      resume();
      transcript.add(styled(`/${argv[0]} ${code ? `ended with exit code ${code}` : 'done'}.`, 'dim'));
      return code;
    }
  };

  function setRaw(on) {
    if (typeof stdin.setRawMode !== 'function') return;
    try { stdin.setRawMode(on); raw = on; } catch { /* stdin already closed */ }
  }
  function suspend() {
    suspended = true;
    stdout.write(LEAVE);
    setRaw(false);
    stdin.pause();
  }
  function resume() {
    suspended = false;
    shown = null;
    stdout.write(ENTER);
    setRaw(true);
    stdin.resume();
    draw();
  }

  async function submit() {
    if (running) {
      const text = editor.take();
      transcript.answer(text, styled(text, 'bold'));
      running.stdin.write(`${text}\n`);
      scroll = 0;
      schedule();
      return;
    }
    if (busy) return;
    const text = editor.text;
    if (!text.trim()) { editor.clear(); schedule(); return; }
    editor.take();
    transcript.add('');
    transcript.add(text.split('\n').map((line, i) => styled(`${i ? '  ' : '> '}${line}`, 'bold')).join('\n'));
    scroll = 0;
    busy = true;
    schedule();
    try {
      if (await session.submit(text, ui) === 'exit') finish(0);
    } catch (err) {
      transcript.add(styled(`scranton: ${String(err?.message ?? err).split('\n')[0]}`, 'error'));
    } finally { busy = false; schedule(); }
  }

  function interrupt() {
    if (running) {
      if (running.stopping) running.hint = 'Still stopping; Ctrl+\\ quits without waiting';
      running.stopping = true;
      // Commands stop through their own SIGINT handlers, exactly as on a real Ctrl+C.
      process.emit('SIGINT', 'SIGINT');
      schedule();
      return;
    }
    if (!editor.empty) { editor.clear(); exitArmed = false; hint = null; schedule(); return; }
    if (exitArmed) { finish(0); return; }
    exitArmed = true;
    hint = 'Press Ctrl+C again or Ctrl+D to exit';
    schedule();
  }

  function onData(chunk) { burst = burstChunk(chunk); }
  function onEnd() { if (!suspended) finish(0); }
  function onKey(str, key = {}) {
    if (closed) return;
    if (waitingEnter) { if (key.name === 'return' || key.name === 'enter') waitingEnter(); return; }
    if (panel && !running) { if (key.name !== 'paste-start' && key.name !== 'paste-end') panelKey(str, key); schedule(); return; }
    const name = key.name;
    if (name === 'paste-start') { pasting = true; return; }
    if (name === 'paste-end') { pasting = false; schedule(); return; }
    if (pasting || (burst && (name === 'return' || name === 'enter'))) {
      if (name === 'return' || name === 'enter') editor.newline();
      else if (str && !key.ctrl && !key.meta) editor.insert(str === '\t' ? '    ' : str);
      schedule();
      return;
    }
    if (key.ctrl && name === 'c') { interrupt(); return; }
    // Ctrl+\ (FS): leave even though the running command has not stopped. Idle it does nothing.
    if (key.sequence === '\x1c') { if (running) quit(); return; }
    exitArmed = false; hint = null;
    const page = Math.max(1, height() - 6);
    if (key.ctrl && name === 'd') { if (!running && !busy && editor.empty) finish(0); else editor.del(); }
    else if (name === 'return' && !key.meta) { if (!editor.continues()) { void submit(); return; } }
    else if (name === 'return' || name === 'enter' || (key.ctrl && name === 'j')) editor.newline();
    else if (name === 'backspace') editor.backspace();
    else if (name === 'delete') editor.del();
    else if (name === 'left' || (key.ctrl && name === 'b')) editor.left();
    else if (name === 'right' || (key.ctrl && name === 'f')) editor.right();
    else if (name === 'home' && key.ctrl) scroll = Number.MAX_SAFE_INTEGER;
    else if (name === 'end' && key.ctrl) scroll = 0;
    else if (name === 'home' || (key.ctrl && name === 'a')) editor.home();
    else if (name === 'end' || (key.ctrl && name === 'e')) editor.end();
    else if (key.ctrl && name === 'u') editor.killStart();
    else if (key.ctrl && name === 'k') editor.killEnd();
    else if (key.ctrl && name === 'w') editor.killWord();
    else if (key.meta && name === 'backspace') editor.killWord();
    else if (name === 'up') editor.up();
    else if (name === 'down') editor.down();
    else if (name === 'pageup') scroll += page;
    else if (name === 'pagedown') scroll = Math.max(0, scroll - page);
    else if (name === 'tab') {
      if (!running) {
        const matches = editor.complete((line) => session.completions(line));
        if (matches.length > 1) hint = matches.join('  ');
      }
    } else if (key.ctrl && name === 'l') shown = null;
    else if (str && !key.ctrl && !key.meta && !/^[\x00-\x1f\x7f]$/.test(str)) editor.insert(str);
    schedule();
  }

  function onResize() {
    shown = null;
    if (running) for (const s of [running.streams.stdout, running.streams.stderr]) s.columns = width();
    if (!suspended) stdout.write('\x1b[2J');
    draw();
  }
  // An external SIGINT while idle ends the session; one while a command runs is that command's.
  function onSigint() { if (!running && !suspended) finish(130); }
  let aborted = false;
  function onTerminate(signal) { restore(); aborted = true; const code = signal === 'SIGHUP' ? 129 : 143; exit(code); finish(code); }
  function quit() {
    restore();
    stdout.write(`Quit without waiting for the running command. To inspect a run left behind: ${session.recoverHint()}\n`);
    aborted = true;
    exit(131);
    finish(131);
  }
  // A crash in an in-process command must be readable on the normal screen, not lost in the alternate one.
  function onFatal(err) {
    restore();
    stderr.write(`scranton: unexpected error: ${err?.stack ?? err}\n`);
    aborted = true;
    exit(1);
    finish(1);
  }
  function restore() {
    if (closed) return;
    closed = true;
    clearTimeout(timer); clearInterval(spin);
    stdin.off('data', onData);
    stdin.off('keypress', onKey);
    stdin.off('end', onEnd);
    stdout.off?.('resize', onResize);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onTerminate);
    process.off('SIGHUP', onTerminate);
    process.off('exit', restore);
    process.off('uncaughtException', onFatal);
    process.off('unhandledRejection', onFatal);
    if (raw) setRaw(false);
    stdin.pause();
    // A command still waiting for an answer sees end of input (its prompts treat that as abort).
    running?.stdin.end();
    if (!suspended) stdout.write(LEAVE);
  }

  try {
    stdout.write(ENTER);
    process.on('exit', restore);
    process.on('uncaughtException', onFatal);
    process.on('unhandledRejection', onFatal);
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onTerminate);
    process.on('SIGHUP', onTerminate);
    stdout.on?.('resize', onResize);
    readline.emitKeypressEvents(stdin);
    stdin.on('data', onData);
    stdin.on('keypress', onKey);
    stdin.on('end', onEnd);
    setRaw(true);
    stdin.resume();
    draw();
    const code = await finished;
    restore();
    const resumeLine = aborted ? null : session.resumeLine();
    if (resumeLine) stdout.write(`Resume this chat: ${resumeLine}\n`);
    return code;
  } finally {
    restore();
  }
}
