import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyError, httpError } from '../../../src/core/llm/errors.js';
import { createLLM } from '../../../src/core/llm/index.js';
import { authFor, cases, context, model } from './helpers.js';

async function reject(status, hint, code, date = 'Tue, 15 Dec 2026 12:00:00 GMT') {
  const headers = { 'retry-after': hint, date };
  const error = typeof code === 'string' ? { code } : code;
  const body = JSON.stringify({ error: { message: 'SECRET RAW MESSAGE', ...error } });
  const result = classifyError(await httpError(new Response(body, { status, headers })));
  assert.doesNotMatch(JSON.stringify(result), /SECRET|GMT|RAW MESSAGE/i);
  assert.deepEqual(classifyError(result), result);
  return result;
}

test('rate limit hints are bounded numbers, apply only to transient HTTP failures and support a server clock', async () => {
  for (const status of [429, 503, 502, 408]) {
    assert.equal((await reject(status, ' 0045 ')).retryAfterMs, 45000);
    assert.equal((await reject(status, 'Tue, 15 Dec 2026 12:00:45 GMT')).retryAfterMs, 45000);
    assert.equal((await reject(status, 'Tue, 15 Dec 2026 11:59:59 GMT')).retryAfterMs, 0);
    assert.equal((await reject(status, '0')).retryAfterMs, 0);
    assert.equal((await reject(status, '2027')).retryAfterMs, 2027000);
    assert.equal((await reject(status, '9'.repeat(90))).retryAfterMs, Number.MAX_SAFE_INTEGER);
  }
  for (const value of ['4.1', '123junk', '-1', '+3', '1e6', '123, 53', 'NaN', 'Infinity', 'Feb 3', '']) {
    assert.equal((await reject(429, value)).retryAfterMs, undefined);
  }
  for (const status of [400, 401, 403, 404, 413]) assert.equal((await reject(status, '60')).retryAfterMs, undefined);
});

test('exhausted credit, usage and spend limits never start a rate-limit retry loop', async () => {
  for (const reason of ['credit_balance_exhausted', 'organization_spend_limit_exceeded', 'project_spend_limit_exceeded',
    'api_key_spend_limit_exceeded', 'organization_usage_limit_exceeded', 'insufficient_quota', { type: 'insufficient_quota' }, { code: 429, type: 'insufficient_quota' },
    { type: 'rate_limit_error', details: { error_code: 'enforced_spend_limit_reached' } }]) {
    const result = await reject(429, '5000', reason);
    assert.equal(result.transient, false);
    assert.equal(result.retryAfterMs, undefined);
    assert.match(result.message, /quota|spend|credit/i);
    assert.equal(result.code, 'PROVIDER_LIMIT_REACHED');
  }
  for (const reason of ['rate_limit_exceeded', 'rate_limit_error', 'RESOURCE_EXHAUSTED', 'unknown',
    { code: 'rate_limit_exceeded', type: 'insufficient_quota' }, { message: 'insufficient_quota' }]) {
    const result = await reject(429, '45', reason);
    assert.equal(result.transient, true);
    assert.equal(result.retryAfterMs, 45000);
  }
  assert.equal((await reject(503, '5', 'insufficient_quota')).transient, true);
});

test('a late or never-ending HTTP error body cannot stall the caller or expose arbitrary fields', { timeout: 4000 }, async () => {
  for (const n of [0, 100000]) {
    let cancelled = false;
    const body = new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('SECRET'.repeat(n))); },
      cancel() { cancelled = true; },
    });
    const error = classifyError(await httpError(new Response(body, { status: 429, headers: { 'Retry-After': '4' } })));
    assert.equal(cancelled, true);
    assert.equal(error.retryAfterMs, 4000);
    assert.doesNotMatch(JSON.stringify(error), /SECRET/);
  }
});

for (const [api] of cases) test(api + ' propagates a wait hint on the existing single completion', async () => {
  let calls = 0;
  const llm = createLLM({ resolveAuth: () => authFor(api), fetcher: () => {
    calls++;
    return new Response('secret note', { status: 429, headers: { 'Retry-After': '65' } });
  } });
  const result = await llm.complete(model(api, 'https://example.test'), context);
  assert.equal(result.stopReason, 'error');
  assert.equal(result.error.retryAfterMs, 65000);
  assert.doesNotMatch(JSON.stringify(result), /secret note/);
  assert.equal(calls, 1);
});
