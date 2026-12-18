// Keep only short, validated fields. Cap the record count and combined
// string length. Prune unseen keys only on a finished pass so interruption
// preserves both new and previously warmed entries.
export function createBriefCache(limit, maxChars) {
  const previous = new Map();
  let chars = 0, generation = 0;
  function drop(key, entry) {
    previous.delete(key);
    chars -= entry.length;
  }
  return function begin() {
    const current = ++generation;
    function retain(key, entry) {
      entry.seen = Math.max(entry.seen ?? 0, current);
      const prior = previous.get(key);
      if (prior === entry) return;
      if (prior?.seen > current) return;
      if (prior) drop(key, prior);
      if (previous.size >= limit || key.length > 2048) return;
      let length = key.length + entry.signature.length;
      if (entry.run) for (const value of Object.values(entry.run)) {
        if (value != null && (typeof value !== 'string' || value.length > 128)) return;
        length += value?.length ?? 0;
      }
      if (chars + length > maxChars) return;
      chars += length;
      entry.length = length;
      previous.set(key, entry);
    }
    function *complete() {
      let count = 0;
      for (const [key, entry] of previous) {
        if (entry.seen < current) drop(key, entry);
        if (++count % 512 === 0) yield;
      }
    }
    return { previous, retain, complete };
  };
}
