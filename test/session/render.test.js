import test from 'node:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters } from 'node:util';
import { renderFrame, layoutInput } from '../../src/session/render.js';
import { visibleWidth } from '../../src/dashboard/text.js';

const header = { folder: '~/work/calc', project: 'calc', engine: 'Pipeline', chat: 'new chat' };
const base = (over = {}) => ({ header, lines: ['Scranton - ask for a change to this folder.', '/help lists the commands.'], scroll: 0,
  input: { text: '', cursor: 0, placeholder: 'Ask for a change, or type /help' }, status: {}, ...over });

function check(frame, width, height) {
  assert.equal(frame.length, height);
  for (const line of frame) assert.ok(visibleWidth(line) <= width, `fits ${width}: ${JSON.stringify(stripVTControlCharacters(line))}`);
  return frame.map((l) => stripVTControlCharacters(l)).join('\n');
}

test('active view and navigation fit beside an open completion list in the smallest session', () => {
  const frame = renderFrame(base({ tab: 'usage', input: { text: '/u', cursor: 2 },
    commands: { matches: ['/undo', '/usage'], selected: 1 } }), { width: 24, height: 7, color: false, ascii: true });
  const text = check(frame, 24, 7);
  assert.match(text, /^Scranton \/ Usage$/m);
  assert.match(text, /^> \/usage$/m);
  assert.deepEqual(frame.cursor, { row: 5, col: 6 });
});

test('idle frame shows the current view, project, composer and navigation', () => {
  const frame = renderFrame(base(), { width: 80, height: 12, color: true });
  const text = check(frame, 80, 12);
  assert.match(text, /^Scranton \/ Chat +Pipeline\ncalc · new chat$/m);
  assert.match(text, /^Message  ─+\n  › Ask for a change, or type \/help\nEnter to send · \/ commands +Ctrl\+P views$/m);
  assert.doesNotMatch(text, /F[1-4]|[╭╮╯╰]/);
  assert.deepEqual(frame.cursor, { row: 10, col: 4 });
  assert.match(frame[0], /\x1b\[1;38;5;216mScranton/);
  assert.match(frame[0], /\x1b\[38;5;183mPipeline/);
});

test('running frame shows the spinner, label, time and how to stop', () => {
  const text = check(renderFrame(base({ status: { running: { label: 'Team', elapsedMs: 75000, frame: 2 } } }), { width: 90, height: 12, color: false }), 90, 12);
  assert.match(text, /^⠹ Running Team · 1m 15s · Ctrl\+C stops · type to answer its prompts$/m);
  const stopping = check(renderFrame(base({ status: { running: { label: 'Team', elapsedMs: 1000, stopping: true } } }), { width: 90, height: 12, color: false }), 90, 12);
  assert.match(stopping, /Stopping Team · 1s · waiting for it to finish/);
});

test('scrolled up: older rows and a count of newer ones', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const frame = renderFrame(base({ lines, scroll: 5 }), { width: 60, height: 12, color: false });
  const text = check(frame, 60, 12);
  assert.match(text, /line 25\n/);
  assert.doesNotMatch(text, /line 26/);
  assert.match(text, /5 newer lines below · PgDn$/m);
  assert.equal(frame.maxScroll, 30 - 6);
  assert.equal(renderFrame(base({ lines, scroll: 999 }), { width: 60, height: 12, color: false }).scroll, 24, 'clamped');
});

test('multi-line input grows up to a third of the height and scrolls to the cursor', () => {
  const text = 'one\ntwo\nthree\nfour\nfive';
  const frame = renderFrame(base({ input: { text, cursor: text.length } }), { width: 40, height: 15, color: false });
  const shown = check(frame, 40, 15);
  assert.match(shown, /^ {4}four\n {4}five\nEnter to send/m);
  assert.doesNotMatch(shown, /one/);
  assert.equal(frame.cursor.row, 13);
  assert.equal(frame.cursor.col, 4 + 4);
  const small = renderFrame(base({ input: { text: 'ab', cursor: 2 } }), { width: 40, height: 15, color: false });
  assert.match(check(small, 40, 15), /^  › ab$/m);
});

test('wide characters wrap whole in the input and the cursor column counts cells', () => {
  assert.deepEqual(layoutInput('界界界', 3, 5), { rows: ['界界', '界'], cursorRow: 1, cursorCol: 2 });
  assert.deepEqual(layoutInput('abc', 3, 3), { rows: ['abc', ''], cursorRow: 1, cursorCol: 0 });
  const frame = renderFrame(base({ input: { text: '界'.repeat(40), cursor: 1 } }), { width: 30, height: 15, color: false });
  check(frame, 30, 15);
  assert.equal(frame.cursor.col, 6);
});

test('live command matches fit a small frame and leave the cursor in the input', () => {
  const input = { text: '/', cursor: 1 }, matches = ['/accounts', '/agent', '/agents', '/clear'];
  const state = base({ input, commands: { matches, selected: 3 } });
  const frame = renderFrame(state, { width: 24, height: 7, color: false, ascii: true });
  const text = check(frame, 24, 7);
  assert.match(text, /^> \/clear$/m);
  assert.doesNotMatch(text, /\/accounts/);
  assert.deepEqual(frame.cursor, { row: 5, col: 5 });
});

test('a window too small shows one line', () => {
  const frame = renderFrame(base(), { width: 20, height: 5, color: false });
  assert.equal(frame.length, 1);
  assert.ok(visibleWidth(frame[0]) <= 20);
  assert.match(frame[0], /^Window too small/);
  assert.equal(frame.cursor, null);
});

test('ASCII mode uses no box drawing or Unicode punctuation', () => {
  const frame = renderFrame(base({ status: { running: { label: 'Pipeline', elapsedMs: 0, frame: 1 } } }), { width: 60, height: 10, color: false, ascii: true });
  const text = check(frame, 60, 10);
  assert.match(text, /^Reply  -+\n  > Ask for a change/m);
  assert.match(text, /^\/ Running Pipeline \| 0s/m);
  assert.doesNotMatch(text, /[^\x20-\x7e\n]/);
});

// ---- The model selector panel
import { selectorView } from '../../src/session/selector.js';

const PROVIDERS = [{ id: 'openai', label: 'OpenAI', models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', reasoning: true }, { id: 'gpt-mini', name: 'GPT Mini', reasoning: false }] },
  { id: 'anthropic', label: 'Anthropic', models: Array.from({ length: 30 }, (_, i) => ({ id: `claude-${i + 1}`, name: `Claude ${i + 1}` })) }];
const ROLES = [
  { id: 'michael', name: 'Planner', step: 'plan', uses: 'Pipeline: plan · Team', model: null, thinking: null, modelPinned: null },
  { id: 'dwight', name: 'Developer', step: 'implement', uses: 'Pipeline: implement · Team', model: { provider: 'anthropic', model: 'claude-3' }, thinking: 'high', modelPinned: null },
  { id: 'oscar', name: 'Code Reviewer', step: null, uses: 'Team', model: null, thinking: null, modelPinned: null },
  { id: 'hank', name: 'Security Auditor', step: null, uses: 'Team', model: { provider: 'openai', model: 'gpt-mini' }, thinking: null, modelPinned: 'the environment' },
  { id: 'angela', name: 'QA Tester', step: 'review', uses: 'Pipeline: review · Team', model: null, thinking: null, modelPinned: null }];
export const CHOICES = { roles: ROLES, providers: PROVIDERS, automatic: { provider: 'openai', model: 'gpt-6.2-sol' }, signedIn: true };
const panelFrame = (panel, size = { width: 100, height: 30 }, opts = {}) => renderFrame({ ...base(), panel: selectorView(panel), status: {} }, { color: false, ...size, ...opts });

test('selector level 1: roles with where they run, the current model and the pinned row', () => {
  const frame = panelFrame({ level: 'roles', choices: CHOICES, selected: 2 });
  const text = check(frame, 100, 30);
  assert.match(text, /^Models: choose a role$/m);
  assert.match(text, /^ {2}All roles +Pipeline · Team +\[every role that is not pinned\]$/m);
  assert.match(text, /^ {2}Planner +Pipeline: plan · Team +Automatic \(now openai\/gpt-6\.2-sol\)$/m);
  assert.match(text, /^> Developer +Pipeline: implement · Team +anthropic\/claude-3, thinking high$/m);
  assert.match(text, /^ {2}Security Auditor +Team +openai\/gpt-mini +\[pinned by the environment\]$/m);
  assert.match(text, /Up\/Down move · Enter selects · Esc or Left goes back · Ctrl\+C closes$/);
  assert.equal(frame.cursor, null);
  assert.doesNotMatch(text, /╭/, 'the input box is hidden');
});

test('selector level 2: Automatic first, filtered and scrolled lists, no account', () => {
  const panel = { level: 'models', choices: CHOICES, selected: 0, filter: '', targetName: 'Developer' };
  const text = check(panelFrame(panel), 100, 30);
  assert.match(text, /^Model for Developer \(1 of 33\)\nFilter: ?\n> Automatic +\[now openai\/gpt-6\.2-sol\]\n {2}openai\/gpt-6\.2-sol +\[GPT-6\.2 Sol\]/m);
  const filtered = panelFrame({ ...panel, filter: 'mini' });
  assert.match(check(filtered, 100, 30), /^Filter: mini\n> openai\/gpt-mini +\[GPT Mini\]\n\n/m);
  assert.deepEqual(filtered.cursor, { row: 2, col: 12 });
  const scrolled = check(panelFrame({ ...panel, selected: 32 }), 100, 30);
  assert.match(scrolled, /\(33 of 33\)/);
  assert.match(scrolled, /^> anthropic\/claude-30/m);
  assert.doesNotMatch(scrolled, /Automatic/);
  const none = check(panelFrame({ ...panel, choices: { ...CHOICES, providers: [], automatic: null, signedIn: false } }), 100, 30);
  assert.match(none, /^> Automatic +\[no account signed in\]$/m);
  assert.match(none, /No account is signed in: only Automatic is offered\. Use \/login to add models\.$/m);
});

test('selector level 3, ASCII mode and small windows', () => {
  const panel = { level: 'thinking', choices: CHOICES, selected: 5, targetName: 'Developer', modelLabel: 'openai/gpt-6.2-sol' };
  const text = check(panelFrame(panel), 100, 30);
  assert.match(text, /^Thinking for Developer with openai\/gpt-6\.2-sol$/m);
  assert.match(text, /^ {2}Default +\[clears the thinking level\]\n {2}off\n {2}minimal\n {2}low\n {2}medium\n> high$/m);
  const ascii = check(panelFrame({ level: 'roles', choices: CHOICES, selected: 0 }, { width: 60, height: 14 }, { ascii: true }), 60, 14);
  assert.doesNotMatch(ascii, /[^\x20-\x7e\n]/);
  assert.match(ascii, /Pipeline: plan \| Team/);
  const small = panelFrame({ level: 'roles', choices: CHOICES, selected: 0 }, { width: 40, height: 7 });
  assert.equal(check(small, 40, 7).split('\n').filter(Boolean).length >= 4, true);
  assert.match(renderFrame({ ...base(), panel: selectorView({ level: 'models', choices: CHOICES, selected: 0, filter: '', targetName: 'x' }) }, { width: 40, height: 6, color: false })[0], /^Window too small/);
});

test('selector rows fit the width with long values', () => {
  const long = { ...CHOICES, roles: CHOICES.roles.map((r) => ({ ...r, model: { provider: 'a-very-long-provider-name', model: 'an-even-longer-model-identifier-for-testing' }, thinking: 'xhigh' })) };
  for (const width of [30, 60, 100]) check(panelFrame({ level: 'roles', choices: long, selected: 1 }, { width, height: 14 }), width, 14);
});
