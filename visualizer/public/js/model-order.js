// The order of a model list: the newest first. No catalogue carries release dates, so the id says it: its version
// number (gpt-6.1, claude-opus-5-5, gemini-3.8), then the date of a snapshot (gpt-4o-2024-11-20, ...-20251001).
// An alias that names no version ("chat-latest", "gemini-pro-latest") points at whatever is newest and leads; an
// alias with a version ("gpt-5-chat-latest") leads its own version. What says nothing of its age keeps the
// catalogue's order among its equals, and an id without any number goes last.

// '2024-11-20' or '20251001' (a day), '04-2026' (a month) -> yyyymmdd; the id without it
function dated(id) {
  let m = id.match(/(?:^|-)(\d{4})-(\d{2})-(\d{2})(?=-|$)/) ?? id.match(/(?:^|-)(\d{4})(\d{2})(\d{2})(?=-|$)/);
  if (m) return { date: Number(`${m[1]}${m[2]}${m[3]}`), rest: id.replace(m[0], '') };
  m = id.match(/(?:^|-)(\d{2})-(\d{4})(?=-|$)/);
  if (m) return { date: Number(`${m[2]}${m[1]}00`), rest: id.replace(m[0], '') };
  return { date: 0, rest: id };
}

// -> { latest, major, minor, date }: how new an id says it is
export function modelAge(id) {
  const { date, rest } = dated(String(id ?? '').toLowerCase());
  // the first number is the version; a second one joined by '.' or '-' is its minor part unless it is a size or a
  // name ("gemma-4-26b": 4, "claude-opus-4-5": 4.5, "gpt-5.4-mini": 5.4)
  const v = rest.match(/(?<!\d)(\d+)(?:[.-](\d{1,2})(?![\da-z]))?/);
  return { latest: /(?:^|-)latest$/.test(rest), major: v ? Number(v[1]) : -1, minor: v?.[2] ? Number(v[2]) : 0, date };
}

// compare(a, b) for two ids: negative when a is newer
export function compareModels(a, b) {
  const x = modelAge(a);
  const y = modelAge(b);
  const lead = (m) => (m.latest && m.major < 0 ? 1 : 0);
  return lead(y) - lead(x) || y.major - x.major || y.minor - x.minor
    // within a version: its alias, then the version itself, then its snapshots, newest first
    || Number(y.latest) - Number(x.latest) || (y.date === 0) - (x.date === 0) || y.date - x.date;
}

// list: models; id(m): its id. -> a new list, the newest first (equals keep their order: sort is stable)
export function newestFirst(list, id = (m) => m.id) {
  return [...(list ?? [])].sort((a, b) => compareModels(id(a), id(b)));
}
