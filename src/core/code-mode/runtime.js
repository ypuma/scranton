// Runs entirely inside the isolated JS realm. All cross-realm data is serialized.
export function scriptRuntime({ values, catalog }, createApi) {
  // V8's heap cap does not cover external buffers. Script I/O is limited to JSON.
  for (const key of Object.getOwnPropertyNames(globalThis)) {
    if (/^(?:ArrayBuffer|SharedArrayBuffer|DataView|Atomics|(?:Big)?(?:U?Int|Uint|Float)\d+(?:Clamped)?Array)$/.test(key)) delete globalThis[key];
  }
  const saved = new Map(values), out = [], requests = [], stop = Symbol();
  let chars = 0, final, active = [], count = 0;
  function text(value) {
    const line = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
    chars += line.length + 1;
    if (chars > 262144 || out.length >= 4096) throw new Error('Script output limit exceeded');
    out.push(line);
  }
  function log(...args) {
    text(args.map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' '));
  }
  function store(key, value) {
    if (typeof key !== 'string' || !key || key.length > 200) throw new Error('Expected a 1–200 character key');
    if (value === undefined) return saved.delete(key);
    const json = JSON.stringify(value);
    if (json === undefined || json.length > 65536) throw new Error('Store value limit exceeded');
    saved.set(key, JSON.parse(json));
    if (saved.size > 256 || JSON.stringify([...saved]).length > 262144) throw new Error('Store limit exceeded');
  }
  function load(key) { return saved.has(key) ? JSON.parse(JSON.stringify(saved.get(key))) : undefined; }
  function call(name, args) {
    if (++count > 32) throw new Error('MCP call limit exceeded');
    const json = JSON.stringify({ name, args });
    if (json.length > 65536) throw new Error('MCP argument limit exceeded');
    return new Promise((resolve, reject) => requests.push({ data: JSON.parse(json), resolve, reject }));
  }
  Object.assign(globalThis, createApi(catalog, call), {
    text, store, load, exit() { throw stop; }, console: { log, info: log, warn: log, debug: log, error: log },
  });
  async function start(fn) {
    try {
      const result = await fn();
      if (result !== undefined) text(result);
    } catch (error) {
      if (error !== stop) {
        final = { error: String(error).slice(0, 2048) || 'Unknown script error' };
        return;
      }
    }
    final = { values: [...saved] };
  }
  function receive(replies) {
    for (const [index, call] of active.entries()) {
      const { result, error } = replies[index];
      if (error) call.reject(new Error(error));
      else call.resolve(result);
    }
    active = [];
  }
  function flush() {
    if (final) return JSON.stringify({ ...final, output: out.join('\n') });
    if (!requests.length) return JSON.stringify({ error: 'Script is waiting on a promise with no pending MCP calls', output: out.join('\n') });
    active = requests.splice(0, 4);
    return JSON.stringify({ calls: active.map(item => item.data) });
  }
  return { start, receive, flush };
}

// This bootstrap is passed to the OS-isolated process as static source. User code arrives on stdin.
export function childMain(runtime, api) {
  const vm = require('node:vm');
  const lines = require('node:readline').createInterface({ input: process.stdin });
  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate',
  });
  let compiling;
  const evaluate = source => {
    compiling = true;
    const script = new vm.Script(source, { displayErrors: false, filename: 'codemode.js' });
    compiling = false;
    return script.runInContext(context, { timeout: 10000, displayErrors: false });
  };
  let first = true;
  process.on('unhandledRejection', () => {});
  lines.on('line', line => {
    try {
      const data = JSON.parse(line);
      if (first) {
        first = false;
        const { code, ...start } = data;
        evaluate('const __runtime = (' + runtime + ')(JSON.parse(' + JSON.stringify(JSON.stringify(start)) + '), (' + api + '));');
        evaluate('void __runtime.start(async () => {\n' + code + '\n});');
      } else {
        evaluate('void __runtime.receive(JSON.parse(' + JSON.stringify(line) + '));');
      }
      const result = evaluate('__runtime.flush()');
      if (typeof result !== 'string') throw Error();
      process.stdout.write(result + '\n');
    } catch {
      // Do not stringify exceptions or run user-supplied accessors outside the realm.
      const message = compiling ? 'Syntax error in Code Mode JavaScript' : 'Script failed or exceeded its CPU limit';
      process.stdout.write(JSON.stringify({ error: message, output: '' }) + '\n');
    }
  });
}
