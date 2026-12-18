const normalize = text => text.includes('\\') ? text.replaceAll('\\', '/') : text;
const normalizedPattern = pattern => normalize(pattern).replace(/^(?:\.\/)+/, '');
const segment = c => c !== '/';
const any = c => /./.test(c);

function simpleLeaf(pattern) {
  const leaf = pattern.startsWith('**/') ? pattern.slice(3) : pattern;
  if (/[/?[{}]/.test(leaf) || leaf.indexOf('*') !== leaf.lastIndexOf('*')) return;
  return leaf;
}

// fd can deliver thousands of paths in a single event-loop turn. Keep long
// state machines in the cancellable walker, even when fd is available.
export function workerGlob(pattern) {
  return pattern.length > 32 && (pattern.length > 4096 || simpleLeaf(normalizedPattern(pattern)) === undefined);
}

// Common filename patterns need only one star between two literal strings.
// It cannot cross a separator, so candidate segments never overlap.
function simple(pattern, basename, nocase) {
  const leaf = simpleLeaf(pattern);
  if (leaf === undefined) return;
  const recursive = leaf !== pattern;
  const prefix = basename || recursive ? '(?:.*/)?' : '';
  const body = leaf.split('*').map(RegExp.escape).join('[^/]*');
  const match = new RegExp('^' + prefix + body + '$', nocase ? 'i' : '');
  return name => match.test(normalize(name));
}

// One state per literal or wildcard, with empty transitions for alternatives.
// Unlike a backtracking expression, each state is visited at most once per
// UTF-16 position, even for nested braces and overlapping star matches.
export function globMatcher(pattern, { nocase = false, basename = true } = {}) {
  pattern = normalizedPattern(pattern);
  const fast = simple(pattern, basename, nocase);
  if (fast) return fast;
  const states = [], groups = [];
  function state() {
    states.push({ empty: [], accepts: null, target: -1 });
    return states.length - 1;
  }
  let at = state();
  function consume(accepts, repeat = false) {
    const next = state();
    const current = states[at];
    current.accepts = accepts;
    current.target = repeat ? at : next;
    if (repeat) current.empty.push(next);
    at = next;
  }
  function directories() {
    // **/ may skip everything or stop directly after a slash.
    const start = at;
    alternative(start);
    consume(any, true);
    consume(c => c === '/');
    states[start].empty.push(at);
  }
  function alternative(from) {
    at = state();
    states[from].empty.push(at);
  }
  function literal(c) {
    if (!nocase || c.toUpperCase() === c.toLowerCase()) return value => value === c;
    const letter = new RegExp(c, 'i');
    return value => letter.test(value);
  }
  if (basename && !pattern.includes('/')) directories();
  const last = pattern.lastIndexOf(']');
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      const first = i;
      while (pattern[i + 1] === '*') i++;
      if (first === i) consume(segment, true);
      else if (pattern[i + 1] === '/') { i++; directories(); }
      else consume(any, true);
    } else if (c === '?') consume(segment);
    else if (c === '[' && i < last) {
      const end = pattern.indexOf(']', i + 1);
      const body = pattern.slice(i + 1, end).replace(/^!/, '^');
      const chars = new RegExp('[' + body + ']', nocase ? 'i' : '');
      consume(value => segment(value) && chars.test(value));
      i = end;
    } else if (c === '{') {
      groups.push({ from: at, join: state() });
      alternative(at);
    } else if (groups.length && c === ',') {
      const group = groups.at(-1);
      states[at].empty.push(group.join);
      alternative(group.from);
    } else if (groups.length && c === '}') {
      const { join } = groups.pop();
      states[at].empty.push(join);
      at = join;
    } else consume(literal(c));
  }
  if (groups.length) throw Error('Invalid glob: unclosed brace');

  const seen = new Uint32Array(states.length);
  let generation = 0, active = [], next = [];
  function enqueue(index) {
    if (seen[index] === generation) return;
    seen[index] = generation;
    next.push(index);
  }
  function advance() {
    // Process the growing queue iteratively. Brace depth cannot overflow
    // the call stack, and common continuations are shared across branches.
    for (let i = 0; i < next.length; i++) {
      const edges = states[next[i]].empty;
      for (let e = 0; e < edges.length; e++) enqueue(edges[e]);
    }
    const previous = active;
    active = next;
    next = previous;
    next.length = 0;
  }
  return input => {
    const name = normalize(input);
    if (generation + name.length + 1 > 0xffffffff) { seen.fill(0); generation = 0; }
    generation++;
    enqueue(0);
    advance();
    for (let i = 0; i < name.length; i++) {
      generation++;
      for (let k = 0; k < active.length; k++) {
        const node = states[active[k]];
        if (node.accepts?.(name[i])) enqueue(node.target);
      }
      if (!next.length) return false;
      advance();
    }
    return seen[at] === generation;
  };
}
