/**
 * Dotted numeric version helpers for the update banner. Chrome manifest
 * versions are 1–4 dot-separated integers (e.g. "0.5.14"). Anything else
 * (empty, "unknown", prerelease suffixes) is treated as unknown and never
 * flags the install as outdated.
 */
export function parseVersion(raw: string | null | undefined): number[] | null {
  if (!raw || typeof raw !== "string") return null;
  const clean = raw.trim().replace(/^v/i, "");
  if (!/^\d+(\.\d+){0,3}$/.test(clean)) return null;
  return clean.split(".").map((part) => Number.parseInt(part, 10));
}

/** -1 / 0 / 1 comparison, or null when either side is not a clean version. */
export function compareVersions(
  a: string | null | undefined,
  b: string | null | undefined,
): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/** True only when both versions parse and `current` is older than `latest`. */
export function isVersionOutdated(
  current: string | null | undefined,
  latest: string | null | undefined,
): boolean {
  const cmp = compareVersions(current, latest);
  return cmp !== null && cmp < 0;
}
