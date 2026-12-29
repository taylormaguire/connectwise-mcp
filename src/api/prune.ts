export interface PruneOptions {
  stripNulls?: boolean;
  omitInfo?: boolean;
  /**
   * Removes noisy `*_href` REST links inside `_info` blocks (keeping useful
   * audit timestamps like `dateEntered`, `lastUpdated`, `enteredBy`, `updatedBy`).
   * Cuts ConnectWise payload sizes by ~60-80%. Defaults to true.
   */
  stripHrefs?: boolean;
  /**
   * Strips invisible Unicode Tag smuggling (`U+E0000-U+E007F`), BiDi Trojan-Source
   * overrides (`U+202A-U+202E`, `U+2066-U+2069`), zero-width obfuscators, and ANSI
   * terminal escape sequences from untrusted PSA strings. Defaults to true.
   */
  sanitizeUnicode?: boolean;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Fast O(N) pre-check so 99.99% of clean strings return with zero allocations. */
const QUICK_UNSAFE_STR_RE =
  /[\u{E0000}-\u{E007F}\u202A-\u202E\u2066-\u2069\u200B-\u200F\u2060-\u2064\uFEFF\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u;

/** Bounded linear-time ANSI CSI / OSC terminal escape matcher (prevents terminal & OSC-8 link spoofing). */
const ANSI_ESCAPE_RE =
  /\x1B(?:\[[0-9;?]{0,32}[ -/]{0,4}[@-~]|\][^\x07\x1B]{0,256}(?:\x07|\x1B\\))/g;

/**
 * Strips:
 *  - Unicode Tag characters (`U+E0000..U+E007F`) — primary ASCII-smuggling prompt-injection vector
 *  - BiDi override/isolate controls (`U+202A..U+202E`, `U+2066..U+2069`) — Trojan Source visual spoofing
 *  - Zero-width space/marks/word-joiners (`U+200B`, `U+200E`, `U+200F`, `U+2060..U+2064`, `U+FEFF`)
 *  - C0 control bytes (excluding `\t`, `\n`, `\r`) and DEL (`0x7F`)
 * Preserves legitimate emoji ZWJ ligatures and non-Latin scripts.
 */
const HIDDEN_UNICODE_RE =
  /[\u{E0000}-\u{E007F}\u202A-\u202E\u2066-\u2069\u200B\u200E\u200F\u2060-\u2064\uFEFF\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/gu;

/** Strips ZWJ/ZWNJ inserted between ASCII alphanumerics to split keywords & evade prompt filters. */
const ASCII_EMBEDDED_ZWJ_RE = /(?<=[A-Za-z0-9])[\u200C\u200D]+(?=[A-Za-z0-9])/g;

/**
 * Sanitizes untrusted strings from ConnectWise tickets, notes, KB articles, and documents
 * against ASCII smuggling (Unicode Tag block), BiDi overrides, and ANSI terminal escapes.
 */
export function stripHiddenUnicode(value: string): { text: string; strippedCount: number } {
  if (!QUICK_UNSAFE_STR_RE.test(value)) {
    return { text: value, strippedCount: 0 };
  }
  let strippedCount = 0;
  let cleaned = value.replace(ANSI_ESCAPE_RE, () => {
    strippedCount += 1;
    return '';
  });
  cleaned = cleaned.replace(HIDDEN_UNICODE_RE, () => {
    strippedCount += 1;
    return '';
  });
  cleaned = cleaned.replace(ASCII_EMBEDDED_ZWJ_RE, (m) => {
    strippedCount += m.length;
    return '';
  });
  return { text: cleaned, strippedCount };
}

export function sanitizeUntrustedString(value: string): string {
  return stripHiddenUnicode(value).text;
}

/**
 * Recursively strips null/undefined/empty-string fields, noisy `*_href` URLs inside `_info`,
 * entire `_info` blocks, and invisible Unicode prompt-injection smuggling sequences from
 * ConnectWise responses to reduce token overhead and defend against ASCII smuggling.
 *
 * Uses `for..in` with `Object.hasOwn` and emptiness flag (zero `Object.entries` tuple allocations)
 * and blocks prototype-pollution keys.
 */
export function pruneResponseData<T>(value: T, options: PruneOptions = {}): T {
  const {
    stripNulls = true,
    omitInfo = false,
    stripHrefs = true,
    sanitizeUnicode = true,
  } = options;
  if (!stripNulls && !omitInfo && !stripHrefs && !sanitizeUnicode) return value;
  return pruneInternal(value, stripNulls, omitInfo, stripHrefs, sanitizeUnicode, false) as T;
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
  sanitizeUnicode: boolean,
  insideInfo: boolean
): unknown {
  if (typeof value === 'string') {
    return sanitizeUnicode ? sanitizeUntrustedString(value) : value;
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    const len = value.length;
    const arr = new Array<unknown>(len);
    for (let i = 0; i < len; i += 1) {
      arr[i] = pruneInternal(
        value[i],
        stripNulls,
        omitInfo,
        stripHrefs,
        sanitizeUnicode,
        insideInfo
      );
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
      typeof raw === 'string'
        ? sanitizeUnicode
          ? sanitizeUntrustedString(raw)
          : raw
        : raw !== null && typeof raw === 'object'
          ? pruneInternal(
              raw,
              stripNulls,
              omitInfo,
              stripHrefs,
              sanitizeUnicode,
              insideInfo || key === '_info'
            )
          : raw;

    if (stripNulls && pruned === '') continue;
    if ((stripNulls || (stripHrefs && key === '_info')) && isEmptyPlainObject(pruned)) {
      continue;
    }

    out[key] = pruned;
  }
  return out;
}
