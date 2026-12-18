import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessCard } from '../../visualizer/public/js/access.js';
import { parseApprovals, askedText, callView } from '../../visualizer/public/js/approvals.js';
import { reviewRequest, reviewPage, PAGE_SIZE } from '../../visualizer/public/js/approval-review.js';

function request(tool, args) {
  const [a] = parseApprovals({ approvals: [{ workflowId: 'w', callId: 'c', step: 'tool:3:0', tool, args }] });
  return { a, ...reviewRequest(a, callView(a), null) };
}

test('show every proposed replacement, including empty deletions and legacy edit arguments', () => {
  const edits = [{ oldText: 'old', newText: 'fresh' }, { oldText: 'delete', newText: '' }];
  const item = request('edit', { path: 'example', edits });
  assert.equal(item.target, 'example');
  assert.deepEqual(item.edits, edits);
  assert.deepEqual(request('edit', { path: 'example', ...edits[0] }).edits, [edits[0]]);
  assert.doesNotMatch(askedText(item.a), /old|fresh|delete/);
});

test('reviewing a write distinguishes empty content from missing content and keeps it out of announcements', () => {
  const content = 'private text <b>literal</b>\n';
  const item = request('write', { path: 'target', content });
  assert.equal(item.content, content);
  assert.equal(request('write', { path: 'test', content: '' }).content, '');
  assert.equal(request('write', { path: 'test' }).content, undefined);
  assert.doesNotMatch(askedText(item.a), /private|literal/);
});

test('a command tail is reachable, Unicode pairs stay intact, page count and memory are bounded', () => {
  const prefix = 'a'.repeat(PAGE_SIZE - 1) + '🪶';
  const command = prefix + 'b'.repeat(PAGE_SIZE * 5 + 2) + '\nfinal line';
  for (const tool of ['bash', 'powershell']) {
    const { target } = request(tool, { command });
    const first = reviewPage(target, 0);
    assert.equal(first.pages, 7);
    const pages = Array.from({ length: first.pages }, (_, index) => reviewPage(target, index).text);
    assert.ok(pages.every(s => s.isWellFormed() && s.length <= PAGE_SIZE + 1));
    assert.equal(pages.join(''), command);
    assert.equal(reviewPage(target, 99).text, pages.at(-1));
    assert.equal(reviewPage(target, -1).text, pages[0]);
  }
});

test('hidden characters are made visible, distinct from literal escapes, with no executable markup', () => {
  const command = '\\u{202e}\u202e<code>\u200b\u001b\r\n';
  const page = reviewPage(request('bash', { command }).target);
  assert.equal(page.escaped, true);
  assert.equal(page.text, '\\\\u{202e}\\u{202e}<code>\\u{200b}\\u{1b}\\u{d}\n');
  assert.equal(reviewPage('test\n').escaped, false);
  assert.equal(reviewPage('').pages, 1);
});

test('a newer absolute access target wins over the previous request from the same instance', () => {
  const state = { access: [{ instanceId: 'dev', status: 'pending', mode: 'read', path: '/old', protected: 'credentials' }] };
  const path = '/current\u200b';
  const a = { instanceId: 'dev', tool: 'request_access', args: { path, mode: 'read', reason: 'r'.repeat(4099) } };
  const access = accessCard(a, state);
  assert.notEqual(access.path, '/old');
  assert.equal(access.protected, null);
  const review = reviewRequest(a, callView(a), access);
  assert.equal(review.target, path);
  assert.equal(review.reason, a.args.reason);
  assert.equal(reviewPage(review.target).escaped, true);
});

test('approval title, announcement and review distinguish deliberate replacement of unseen content', () => {
  const content = 'private text';
  const review = request('write', { path: 'example', content, replaceUnread: true });
  assert.equal(review.replaceUnread, true);
  assert.match(callView(review.a).title, /unread/);
  assert.match(askedText(review.a), /unread/);
  assert.doesNotMatch(askedText(review.a), /private/);
  assert.equal(review.content, content);
  for (const replaceUnread of [false, 'false', undefined]) {
    const normal = request('write', { path: 'example', content, replaceUnread });
    assert.equal(normal.replaceUnread, undefined);
    assert.doesNotMatch(callView(normal.a).title, /unread/);
  }
});
