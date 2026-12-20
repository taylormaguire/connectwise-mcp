export interface PruneOptions {
  stripNulls?: boolean;
  omitInfo?: boolean;
  /**
   * Removes noisy `*_href` REST links inside `_info` blocks (keeping useful
   * audit timestamps like `dateEntered`, `lastUpdated`, `enteredBy`, `updatedBy`).
   * Cuts ConnectWise payload sizes by ~60-80%. Defaults to true.
   */
  stripHrefs?: boolean;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Recursively strips null/undefined/empty-string fields, noisy `*_href` URLs inside `_info`,
 * and/or entire `_info` blocks from ConnectWise responses to drastically reduce token overhead
 * without losing meaningful business data.
 *
 * Uses `for..in` with `Object.hasOwn` and emptiness flag (zero `Object.entries` tuple allocations)
 * and blocks prototype-pollution keys.
 */
export function pruneResponseData<T>(value: T, options: PruneOptions = {}): T {
  const { stripNulls = true, omitInfo = false, stripHrefs = true } = options;
  if (!stripNulls && !omitInfo && !stripHrefs) return value;
  return pruneInternal(value, stripNulls, omitInfo, stripHrefs, false) as T;
}

function isEmptyPlainObject(val: unknown): boolean {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) return false;
  for (const k in val as Record<string, unknown>) {
    if (Object.hasOwn(val, k)) return false;
  }
  return true;
}

function pruneInternal(
  value: unknown,
  stripNulls: boolean,
  omitInfo: boolean,
  stripHrefs: boolean,
  insideInfo: boolean
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    const len = value.length;
    const arr = new Array<unknown>(len);
    for (let i = 0; i < len; i += 1) {
      arr[i] = pruneInternal(value[i], stripNulls, omitInfo, stripHrefs, insideInfo);
    }
    return arr;
  }

  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key in src) {
    if (!Object.hasOwn(src, key) || FORBIDDEN_KEYS.has(key)) continue;
    if (omitInfo && key === '_info') continue;
    if (stripHrefs && insideInfo && key.endsWith('_href')) continue;

    const raw = src[key];
    if (stripNulls && (raw === null || raw === undefined || raw === '')) continue;

    const pruned =
      raw !== null && typeof raw === 'object'
        ? pruneInternal(raw, stripNulls, omitInfo, stripHrefs, insideInfo || key === '_info')
        : raw;

    if ((stripNulls || (stripHrefs && key === '_info')) && isEmptyPlainObject(pruned)) {
      continue;
    }

    out[key] = pruned;
  }
  return out;
}
