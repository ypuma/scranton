// Contract v1. A run's net integrated paths at finish time. Empty is different from unavailable.
// A file hint, never permission to open a path. Catch-all routes such
// as app/[...slug]/page.tsx have dots within a component.
export const isRelativeFile = value => typeof value === 'string' && Boolean(value)
  && !/^(?:[A-Za-z]:|\/|\\)|(?:^|[\\/])\.\.[. ]*(?:[\\/]|$)|[\x00-\x1f\x7f\u2028\u2029]/.test(value);

export function projectChanges(record) {
  if (!Array.isArray(record?.paths) || !Number.isSafeInteger(record.total) || record.total < record.paths.length) return null;
  const paths = new Set();
  for (const name of record.paths) {
    if (name?.length <= 240 && isRelativeFile(name)) paths.add(name);
    if (paths.size >= 30) break;
  }
  return { total: record.total, paths: [...paths] };
}
