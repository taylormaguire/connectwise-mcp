/**
 * Safe ConnectWise PSA `conditions` query builder.
 *
 * ConnectWise Manage REST API condition syntax examples:
 *   company/name="Acme Corp" and closedFlag=false
 *   timeStart >= [2026-12-01T00:00:00Z] and timeStart <= [2026-12-07T23:59:59Z]
 *   summary like "%server%" and status/name in ("New", "In Progress")
 */

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const STRICT_ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Formats a string literal safely for ConnectWise `conditions`.
 * Strips control characters, neutralizes trailing backslashes that could escape
 * closing quotes, and chooses the appropriate quote delimiter.
 */
export function cwString(value: string): string {
  const cleaned = value
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\\+$/g, '')
    .trim();
  if (!cleaned.includes('"')) {
    return `"${cleaned}"`;
  }
  if (!cleaned.includes("'")) {
    return `'${cleaned}'`;
  }
  // Fallback when both quote types appear: strip double quotes AND any newly exposed trailing backslashes
  return `"${cleaned.replace(/"/g, '').replace(/\\+$/g, '')}"`;
}

/**
 * Formats a ConnectWise `like` pattern. Adds `%...%` wildcards automatically
 * unless the caller already included `%`.
 */
export function cwLike(field: string, value: string): string {
  const trimmed = value.replace(CONTROL_CHARS_RE, ' ').trim();
  const pattern = trimmed.includes('%') ? trimmed : `%${trimmed}%`;
  return `${field} like ${cwString(pattern)}`;
}

export function cwEquals(field: string, value: string | number | boolean): string {
  if (typeof value === 'boolean') {
    return `${field}=${String(value)}`;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid numeric value for condition "${field}".`);
    }
    return `${field}=${String(value)}`;
  }
  return `${field}=${cwString(value)}`;
}

export function cwNotEquals(field: string, value: string | number | boolean): string {
  if (typeof value === 'boolean') {
    return `${field}!=${String(value)}`;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid numeric value for condition "${field}".`);
    }
    return `${field}!=${String(value)}`;
  }
  return `${field}!=${cwString(value)}`;
}

export function cwIn(field: string, values: Array<string | number>): string {
  if (values.length === 0) {
    throw new Error(`Condition "${field} in (...)" requires at least one value.`);
  }
  const formatted = values.map((v) => {
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new Error(`Invalid numeric value in "${field} in (...)".`);
      return String(v);
    }
    return cwString(v);
  });
  return `${field} in (${formatted.join(', ')})`;
}

export function cwNotIn(field: string, values: Array<string | number>): string {
  if (values.length === 0) {
    throw new Error(`Condition "${field} not in (...)" requires at least one value.`);
  }
  const formatted = values.map((v) => {
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new Error(`Invalid numeric value in "${field} not in (...)".`);
      return String(v);
    }
    return cwString(v);
  });
  return `${field} not in (${formatted.join(', ')})`;
}

/**
 * Formats a strict YYYY-MM-DD or ISO-8601 timestamp into ConnectWise's `[YYYY-MM-DDTHH:MM:SSZ]`
 * bracket format. Rejects free-form RFC 2822 strings/comments to prevent injection.
 */
export function cwDate(input: string, endOfDay = false): string {
  const trimmed = input.trim();
  if (/^\[\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z?)?\]$/.test(trimmed)) {
    return trimmed;
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const check = new Date(`${trimmed}T00:00:00Z`);
    if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== trimmed) {
      throw new Error(
        `Invalid calendar date "${input}". Use YYYY-MM-DD or ISO-8601 format (e.g. "2026-12-01").`
      );
    }
    const suffix = endOfDay ? 'T23:59:59Z' : 'T00:00:00Z';
    return `[${trimmed}${suffix}]`;
  }

  if (!STRICT_ISO_DATE_RE.test(trimmed)) {
    throw new Error(
      `Invalid date "${input}". Use strict YYYY-MM-DD or ISO-8601 format (e.g. "2026-12-01" or "2026-12-01T15:30:00Z").`
    );
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(
      `Invalid date "${input}". Use YYYY-MM-DD or ISO-8601 format (e.g. "2026-12-01" or "2026-12-01T15:30:00Z").`
    );
  }

  // ConnectWise prefers ISO UTC without fractional milliseconds
  const iso = parsed.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `[${iso}]`;
}

/**
 * Validates and normalizes a date input to bare `YYYY-MM-DD` for safe echoing in tool responses.
 */
export function normalizeIsoDateOnly(input: string): string {
  const bracketed = cwDate(input, false);
  return bracketed.slice(1, 11);
}

export function cwDateRange(
  field: string,
  from?: string,
  to?: string
): string[] {
  const clauses: string[] = [];
  if (from?.trim()) {
    clauses.push(`${field} >= ${cwDate(from, false)}`);
  }
  if (to?.trim()) {
    clauses.push(`${field} <= ${cwDate(to, true)}`);
  }
  return clauses;
}

/**
 * Quote-aware balanced-parenthesis validator preventing caller-supplied
 * `extraConditions` from breaking out of `(...)` wrappers to bypass enforced clauses.
 */
export function assertBalancedCondition(raw: string): string {
  const trimmed = raw.replace(CONTROL_CHARS_RE, ' ').trim();
  let depth = 0;
  let inQuote: '"' | "'" | null = null;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inQuote) {
      if (ch === '\\' && i + 1 < trimmed.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
      }
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) {
        throw new Error('Invalid extraConditions: unbalanced closing parenthesis ")".');
      }
    }
  }

  if (inQuote !== null) {
    throw new Error(`Invalid extraConditions: unclosed ${inQuote} string literal.`);
  }
  if (depth !== 0) {
    throw new Error('Invalid extraConditions: unbalanced opening parenthesis "(".');
  }
  return trimmed;
}

/**
 * Joins structured condition clauses and an optional raw `extraConditions` string
 * using ` and `. Validates balanced parentheses and wraps raw conditions so internal
 * `or` operators cannot alter precedence or escape enforced filters.
 */
export function joinConditions(
  clauses: Array<string | undefined | null | false>,
  extraConditions?: string
): string | undefined {
  const parts = clauses.filter((c): c is string => Boolean(c && c.trim()));
  if (extraConditions?.trim()) {
    const safeExtra = assertBalancedCondition(extraConditions);
    parts.push(`(${safeExtra})`);
  }
  return parts.length > 0 ? parts.join(' and ') : undefined;
}
