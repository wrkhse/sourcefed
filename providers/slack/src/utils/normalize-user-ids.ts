/**
 * User ids as a monitor is created with them: trimmed, `<@ID|label>` unwrapped,
 * duplicates dropped, sorted, so the same set always builds the same source.
 */
export function normalizeUserIds(values: string[] | undefined): string[] {
  const ids = new Set<string>();
  for (const value of values ?? []) {
    const unwrapped = value.trim().replace(/^<@([^>|]+)(?:\|[^>]*)?>$/, "$1");
    if (unwrapped) ids.add(unwrapped);
  }
  return [...ids].sort();
}
