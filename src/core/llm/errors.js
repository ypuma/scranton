import { errorText } from '../redact.js';

const diagnostic = (value, env = process.env) => errorText(value, env).replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);

export function protocolError(message = 'Invalid provider stream') {
  return Object.assign(new Error(message), { code: 'PROTOCOL_ERROR', detail: diagnostic(message) });
}

export function streamError(error = {}, env = process.env) {
  const raw = error?.status ?? error?.code ?? (error?.type === 'error' ? undefined : error?.type);
  const code = typeof raw === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(raw) ? diagnostic(raw, env) : Number.isInteger(raw) ? String(raw) : 'unknown';
  const providerMessage = diagnostic(error?.message ?? '', env);
  return Object.assign(new Error('Provider stream error'), { code, providerMessage, streamError: true });
}

export function incompleteStream(message) {
  return Object.assign(protocolError(message), { code: 'INCOMPLETE_STREAM' });
}

const credentialErrors = {
  SCRANTON_OAUTH_TEMPORARY: [true, 'Sign-in renewal is temporarily unavailable; retry shortly'],
  SCRANTON_CREDENTIAL_LOCKED: [true, 'Credential store is busy; retry shortly'],
  SCRANTON_AUTH_MISSING: [false, 'Provider credentials are missing; sign in or configure an API key'],
  SCRANTON_OAUTH_REJECTED: [false, 'Sign-in renewal was rejected; sign in again'],
  SCRANTON_CREDENTIAL_INVALID: [false, 'Provider credentials are invalid; sign in again or configure an API key'],
  SCRANTON_CREDENTIAL_STORE: [false, 'Cannot read or write the credential store; check its permissions and contents'],
  SCRANTON_AUTH_ABORTED: [false, 'Credential operation cancelled'],
  SCRANTON_AUTH_LOGIN: [false, 'Sign-in failed; try signing in again'],
  SCRANTON_AUTH_URL: [false, 'Invalid sign-in URL; start sign-in again'],
  SCRANTON_AUTH_BROWSER: [false, 'Could not open the browser; open the sign-in URL manually'],
  SCRANTON_OAUTH_DENIED: [false, 'Sign-in declined; sign in again'],
  SCRANTON_PROVIDER_INVALID: [false, 'Provider configuration is invalid; check its settings'],
  SCRANTON_PROVIDER_CONFLICT: [false, 'Provider already exists; check its settings']
};

// RFC 9110 §10.2.3. Never expose the raw header. A response Date accounts
// for skew between the provider and a laptop coming out of sleep.
function httpDate(value) {
  if (!value || value.length > 40 || !/^(?:\w{3}, \d{2} \w{3} \d{4}|\w{6,9}, \d{2}-\w{3}-\d{2}) \d{2}:\d{2}:\d{2} GMT$|^\w{3} \w{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/.test(value)) return;
  const time = Date.parse(value.endsWith('GMT') ? value : value + ' GMT');
  if (Number.isFinite(time)) return time;
}

function retryHint(headers) {
  const value = headers?.get?.('retry-after')?.trim();
  if (!value) return;
  if (/^\d+$/.test(value)) return Math.min(Number.MAX_SAFE_INTEGER, Number(value) * 1000);
  const target = httpDate(value);
  if (target !== undefined) return Math.max(0, target - (httpDate(headers.get('date')) ?? Date.now()));
}

const hardLimits = new Set(['credit_balance_exhausted', 'organization_spend_limit_exceeded', 'project_spend_limit_exceeded',
  'api_key_spend_limit_exceeded', 'organization_usage_limit_exceeded', 'insufficient_quota', 'enforced_spend_limit_reached']);

async function boundedDiagnostic(body) {
  if (!body?.getReader) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let remaining = 65536, text = '';
  const cancel = () => { void reader.cancel().catch(() => {}); };
  // A server can send the status line and never finish its diagnostic.
  const timer = setTimeout(cancel, 1000);
  try {
    while (remaining > 0) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.byteLength;
    }
    return text + decoder.decode();
  } catch { return ''; }
  finally { clearTimeout(timer); cancel(); reader.releaseLock(); }
}

export async function httpError(response) {
  const retryAfterMs = retryHint(response.headers);
  let text = '';
  if (response.status === 400 || response.status === 429) text = await boundedDiagnostic(response.body);
  else if (response.body) void response.body.cancel().catch(() => {});
  const overflow = response.status === 413 || response.status === 400 &&
    /context[_ -](?:length|window)[_ -]exceeded|prompt is too long|input token count exceeds (?:the )?maximum|maximum context length|context window (?:is )?exceeded|(?:tokens|input|prompt)[^\n]{0,80}exceeds?[^\n]{0,40}(?:context (?:window|length)|token limit)|exceed[^\n]{0,40}(?:context window|context length)/i.test(text);
  let provider;
  try { provider = JSON.parse(text).error; } catch {}
  const specific = typeof provider?.code === 'string' && provider.code && provider.code !== '429' ? provider.code : null;
  const hard = response.status === 429 &&
    hardLimits.has(specific ?? provider?.details?.error_code ?? provider?.type);
  const code = hard ? 'PROVIDER_LIMIT_REACHED' : overflow ? 'CONTEXT_WINDOW_EXCEEDED'
    : response.status === 400 && provider?.code === 'model_not_found' ? 'MODEL_NOT_AVAILABLE' : undefined;
  return Object.assign(new Error('Provider rejected request'), { status: response.status,
    ...(code && { code }), ...(retryAfterMs !== undefined && { retryAfterMs }) });
}

export function classifyError(error) {
  const status = Number.isInteger(error?.status) ? error.status : null;
  const code = error?.name === 'TimeoutError' ? 'TIMEOUT' : error?.name === 'AbortError' ? 'ABORTED'
    : String(error?.code ?? error?.cause?.code ?? (error instanceof TypeError ? 'NETWORK_ERROR' : 'PROVIDER_ERROR'));
  if (error?.streamError) {
    const context = /^(context_(length|window)_exceeded|prompt_too_long|input_too_long|413)$/.test(code.toLowerCase()) ||
      /prompt is too long|maximum context length|context window (?:is )?exceeded|input token count exceeds (?:the )?maximum/i.test(error.providerMessage ?? '');
    if (context) return { transient: false, status, code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Provider context window exceeded' };
    const permanent = /quota|billing|payment|credit|plan|usage_limit|spend_limit|invalid|policy|blocked|safety|permission|unauth|forbidden|not_found|unsupported|content_filter|access_denied|authentication|request_too_large|failed_precondition/i.test(code) || /^(400|401|402|403|404|413|422)$/.test(code);
    const providerMessage = diagnostic(error.providerMessage);
    return { transient: !permanent, status, code, streamError: true, providerMessage,
      message: `Provider stream error (${code}): ${providerMessage || 'No provider message'}` };
  }
  if (code === 'INCOMPLETE_STREAM') return { transient: true, status, code, detail: diagnostic(error.detail), message: `Provider stream ended early: ${diagnostic(error.detail)}` };
  if (code === 'PROTOCOL_ERROR' && error.detail) return { transient: false, status, code, detail: diagnostic(error.detail), message: `Provider stream is invalid: ${diagnostic(error.detail)}` };
  if (Object.hasOwn(credentialErrors, code)) {
    const [transient, message] = credentialErrors[code];
    return { transient, status, code, message };
  }
  if (status === 429 && code === 'PROVIDER_LIMIT_REACHED')
    return { transient: false, status, code, message: 'Provider credit, quota or spend limit reached. Check the account limits before retrying.' };
  if (code === 'MODEL_NOT_AVAILABLE') return { transient: false, status, code, message: 'Model unavailable; select a model offered for your signed-in account or configure an API key with model access' };
  if (code === 'CONTEXT_WINDOW_EXCEEDED') return { transient: false, status, code, message: 'Provider context window exceeded' };
  const transient = status !== null ? status === 408 || status === 429 || status >= 500 && status <= 599
    : /^(TIMEOUT|NETWORK_ERROR|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_)/.test(code);
  const message = status !== null ? `Provider request failed (HTTP ${status})`
    : code === 'ABORTED' ? 'Request aborted' : transient ? 'Provider connection failed or timed out'
      : code === 'AUTH_REQUIRED' ? 'Provider credentials are missing or invalid' : 'Provider request or stream is invalid';
  const hint = error?.retryAfterMs;
  return { transient, status, code, message,
    ...(transient && status && Number.isSafeInteger(hint) && hint >= 0 && { retryAfterMs: hint }) };
}
