import crypto from 'node:crypto';
import { loadConfig, redactSecrets, type ConnectWiseConfig } from '../config/credentials.js';
import type { LocalInsightsStore } from '../storage/snapshots.js';
import { TokenBucketPacer } from './client.js';
import { pruneResponseData } from './prune.js';

/**
 * Rejects outbound write payloads containing invisible ASCII-smuggling Unicode Tags,
 * Variation Selectors Supplement (emoji steganography), BiDi Trojan-Source overrides,
 * or ANSI escape sequences so ConnectWise PSA cannot be used as an AI-worm carrier.
 */
const OUTBOUND_SMUGGLING_RE =
  /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}\u202A-\u202E\u2066-\u2069\x1B]/u;

const MAX_PAYLOAD_DEPTH = 32;

function assertNoOutboundSmuggling(value: unknown, fieldPath = 'payload', depth = 0): void {
  if (depth > MAX_PAYLOAD_DEPTH) {
    throw new Error(`Refusing outbound write: ${fieldPath} exceeds maximum nesting depth (${MAX_PAYLOAD_DEPTH}).`);
  }
  if (typeof value === 'string') {
    if (OUTBOUND_SMUGGLING_RE.test(value)) {
      throw new Error(
        `Refusing outbound write: ${fieldPath} contains hidden Unicode Tag smuggling, Variation Selector steganography, BiDi override, or ANSI escape sequences.`
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoOutboundSmuggling(value[i], `${fieldPath}[${i}]`, depth + 1);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertNoOutboundSmuggling(v, `${fieldPath}.${k}`, depth + 1);
    }
  }
}

export type WriteScope = 'notes' | 'time' | 'tickets' | 'agreements' | 'schedule' | 'expenses';
export type AllowedWriteMethod = 'POST' | 'PATCH';

export const VALID_WRITE_SCOPES: readonly WriteScope[] = [
  'notes',
  'time',
  'tickets',
  'agreements',
  'schedule',
  'expenses',
];

/**
 * Default scopes when `--enable-writes` is passed without `--write-scopes`:
 * strictly the lowest-risk additive scopes (`notes` + `time`).
 * Unlocking `tickets` or `agreements` requires explicitly listing them or `--write-scopes=all`.
 */
export const DEFAULT_WRITE_SCOPES: readonly WriteScope[] = ['notes', 'time'];

export interface WriteRouteRule {
  method: AllowedWriteMethod;
  template: string;
  scope: WriteScope;
  description: string;
}

/**
 * Hardcoded allowlist of permitted non-destructive write routes.
 * ZERO `DELETE` or `PUT` routes exist anywhere in this codebase, and admin/security/SSO/
 * member/invoice-deletion endpoints are permanently excluded.
 */
export const ALLOWED_WRITE_ROUTES: readonly WriteRouteRule[] = [
  {
    method: 'POST',
    template: '/service/tickets/{parentId}/notes',
    scope: 'notes',
    description: 'Add a note to a service ticket',
  },
  {
    method: 'POST',
    template: '/project/projects/{parentId}/notes',
    scope: 'notes',
    description: 'Add a note to a project',
  },
  {
    method: 'POST',
    template: '/time/entries',
    scope: 'time',
    description: 'Create a time entry',
  },
  {
    method: 'POST',
    template: '/service/tickets',
    scope: 'tickets',
    description: 'Create a service ticket',
  },
  {
    method: 'PATCH',
    template: '/service/tickets/{id}',
    scope: 'tickets',
    description: 'Update safe operational fields on a service ticket (JSON Patch)',
  },
  {
    method: 'PATCH',
    template: '/finance/agreements/{parentId}/additions/{id}',
    scope: 'agreements',
    description: 'Update quantity, unitCost, unitPrice, description, or billCustomer on an agreement addition',
  },
  {
    method: 'POST',
    template: '/finance/agreements/{parentId}/additions',
    scope: 'agreements',
    description: 'Add a missing recurring product addition to an agreement',
  },
  {
    method: 'PATCH',
    template: '/project/tickets/{id}',
    scope: 'tickets',
    description: 'Update safe operational fields on a project ticket (JSON Patch)',
  },
  {
    method: 'POST',
    template: '/schedule/entries',
    scope: 'schedule',
    description: 'Dispatch / schedule a technician onto a ticket or calendar entry',
  },
  {
    method: 'POST',
    template: '/expense/entries',
    scope: 'expenses',
    description: 'Log an expense or mileage entry',
  },
];

export function parseWriteScopes(raw?: string): Set<WriteScope> {
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (!trimmed) {
    return new Set(DEFAULT_WRITE_SCOPES);
  }
  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return new Set(DEFAULT_WRITE_SCOPES);
  if (parts.includes('all') || parts.includes('*')) {
    return new Set(VALID_WRITE_SCOPES);
  }
  const out = new Set<WriteScope>();
  for (const part of parts) {
    if ((VALID_WRITE_SCOPES as readonly string[]).includes(part)) {
      out.add(part as WriteScope);
    } else {
      throw new Error(
        `Unknown write scope "${part}". Valid write scopes: ${VALID_WRITE_SCOPES.join(', ')}, or "all".`
      );
    }
  }
  return out;
}

export interface WriteClientOptions {
  /** Explicit enabled write scopes. Must be non-empty. */
  scopes: Set<WriteScope>;
  /** Optional dedicated Keychain profile for write credentials (defaults to active profile). */
  writeProfile?: string;
  /** Optional host allowlist (e.g. staging.myconnectwise.net) restricting where writes may go. */
  allowedHosts?: string[];
  configLoader?: (profile?: string) => ConnectWiseConfig;
  fetchImpl?: typeof fetch;
  defaultApiVersion: string;
  store?: LocalInsightsStore;
  maxRpm?: number;
  /** Hard sliding-window ceiling on executed writes per 60 seconds (default 12 live; 0 disables). */
  maxWritesPerMinute?: number;
  /** Cumulative ceiling on executed writes per server session (default 100 live; 0 disables). */
  maxWritesPerSession?: number;
  /** Opt-in human-review cooldown (ms) required between dryRun=true and confirmToken execution (default 0). */
  minConfirmDelayMs?: number;
  /** Opt-in hard lock blocking client-visible notes & email notifications even when write mode is enabled. */
  internalNotesOnly?: boolean;
  planTtlMs?: number;
}

export interface BatchWriteOperation {
  key: string;
  method: AllowedWriteMethod;
  routeTemplate: string;
  pathParams?: Record<string, number>;
  payload: unknown;
  summary: string;
  before?: unknown;
  expectedLastUpdated?: string;
}

export interface PendingBatchWritePlan {
  token: string;
  tool: string;
  scope: WriteScope;
  profile: string;
  payloadHash: string;
  itemCount: number;
  items: Array<BatchWriteOperation & { resolvedPath: string }>;
  createdAt: string;
  createdAtMs: number;
  expiresAt: string;
  expiresAtMs: number;
  prematureAttempts: number;
}

export interface PendingWritePlan {
  token: string;
  tool: string;
  scope: WriteScope;
  method: AllowedWriteMethod;
  routeTemplate: string;
  resolvedPath: string;
  profile: string;
  payloadHash: string;
  expectedLastUpdated?: string;
  summary: string;
  before?: unknown;
  payload: unknown;
  createdAt: string;
  createdAtMs: number;
  expiresAt: string;
  expiresAtMs: number;
  prematureAttempts: number;
}

const MAX_PENDING_PLANS = 100;
const DEFAULT_PLAN_TTL_MS = 5 * 60_000; // 5 minutes
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_MAX_WRITES_PER_MINUTE = 12;
const DEFAULT_MAX_WRITES_PER_SESSION = 100;
const MAX_CONFIRM_DELAY_MS = 60_000;
const MAX_PREMATURE_CONFIRM_ATTEMPTS = 3;

async function readBoundedWriteResponse(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`ConnectWise write response exceeded ${maxBytes} byte limit.`);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

function canonicalJsonHash(value: unknown): string {
  const normalize = (v: unknown, depth: number): unknown => {
    if (depth > MAX_PAYLOAD_DEPTH) {
      throw new Error(`Write payload exceeds maximum nesting depth (${MAX_PAYLOAD_DEPTH}).`);
    }
    if (Array.isArray(v)) return v.map((item) => normalize(item, depth + 1));
    if (v && typeof v === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        const val = (v as Record<string, unknown>)[k];
        if (val !== undefined) sorted[k] = normalize(val, depth + 1);
      }
      return sorted;
    }
    return v;
  };
  return crypto.createHash('sha256').update(JSON.stringify(normalize(value, 0))).digest('hex');
}

function resolveRoutePath(
  template: string,
  pathParams?: Record<string, number>
): string {
  let resolved = template;
  if (pathParams) {
    for (const [k, v] of Object.entries(pathParams)) {
      if (!Number.isInteger(v) || v <= 0) {
        throw new Error(`Invalid integer path parameter "${k}": ${String(v)}.`);
      }
      resolved = resolved.replace(`{${k}}`, String(v));
    }
  }
  if (/\{[^}]+\}/.test(resolved)) {
    throw new Error(`Unresolved path placeholder in write route "${resolved}".`);
  }
  if (resolved.includes('..') || resolved.includes('?') || resolved.includes('#')) {
    throw new Error(`Unsafe write path "${resolved}".`);
  }
  return resolved;
}

function assertSafeTargetUrl(url: string, config: ConnectWiseConfig, allowedHosts?: Set<string>): void {
  const base = new URL(config.baseUrl);
  const target = new URL(url);
  const basePath = base.pathname.replace(/\/+$/, '');
  if (target.origin !== base.origin || !target.pathname.startsWith(`${basePath}/`)) {
    throw new Error(
      `Refusing outbound write outside configured ConnectWise base URL (${base.origin}${basePath}).`
    );
  }
  if (allowedHosts && allowedHosts.size > 0 && !allowedHosts.has(target.hostname.toLowerCase())) {
    throw new Error(
      `Refusing outbound write to host "${target.hostname}" — not in CONNECTWISE_WRITE_ALLOWED_HOSTS (${[...allowedHosts].join(', ')}).`
    );
  }
}

/**
 * Isolated, opt-in ConnectWise PSA write client.
 *
 * Security invariants:
 *  1. Never instantiated unless `--enable-writes` / `CONNECTWISE_ENABLE_WRITES=true` is explicitly set.
 *  2. Strictly restricted to `ALLOWED_WRITE_ROUTES` (`POST` & `PATCH` ONLY — zero `DELETE` or `PUT`).
 *  3. Enforces two-phase Dry-Run → Single-Use HMAC-Signed Confirmation Token bound to the exact
 *     (tool, scope, method, resolvedPath, profile, canonical payload SHA-256 hash).
 *  4. Enforces `redirect: 'manual'`, origin/basePath pinning, optional `CONNECTWISE_WRITE_ALLOWED_HOSTS`
 *     lock, secret redaction, and full SQLite `write_audit_log` persistence.
 */
export class ConnectWiseWriteClient {
  readonly scopes: ReadonlySet<WriteScope>;
  readonly writeProfile?: string;
  readonly internalNotesOnly: boolean;
  readonly maxWritesPerMinute: number;
  readonly maxWritesPerSession: number;
  readonly minConfirmDelayMs: number;
  private readonly allowedHosts?: Set<string>;
  private readonly configLoader: (profile?: string) => ConnectWiseConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly store?: LocalInsightsStore;
  private readonly pacer: TokenBucketPacer;
  private readonly planTtlMs: number;
  private readonly hmacKey: Buffer;
  private readonly pendingPlans = new Map<string, PendingWritePlan>();
  private readonly pendingBatchPlans = new Map<string, PendingBatchWritePlan>();
  private readonly recentWriteTimestamps: number[] = [];
  private executedWritesInSession = 0;

  constructor(options: WriteClientOptions) {
    if (options.scopes.size === 0) {
      throw new Error('ConnectWiseWriteClient requires at least one enabled write scope.');
    }
    this.scopes = new Set(options.scopes);
    this.writeProfile = options.writeProfile?.trim() || undefined;
    this.internalNotesOnly =
      options.internalNotesOnly === true ||
      (options.internalNotesOnly !== false &&
        process.env.CONNECTWISE_INTERNAL_NOTES_ONLY?.trim().toLowerCase() === 'true');

    const envMaxWpm = process.env.CONNECTWISE_MAX_WRITES_PER_MINUTE
      ? Number.parseInt(process.env.CONNECTWISE_MAX_WRITES_PER_MINUTE, 10)
      : NaN;
    this.maxWritesPerMinute =
      options.maxWritesPerMinute !== undefined
        ? Math.max(0, Math.floor(options.maxWritesPerMinute))
        : Number.isFinite(envMaxWpm) && envMaxWpm >= 0
          ? Math.floor(envMaxWpm)
          : options.fetchImpl
            ? 0
            : DEFAULT_MAX_WRITES_PER_MINUTE;

    const envMaxSession = process.env.CONNECTWISE_MAX_WRITES_PER_SESSION
      ? Number.parseInt(process.env.CONNECTWISE_MAX_WRITES_PER_SESSION, 10)
      : NaN;
    this.maxWritesPerSession =
      options.maxWritesPerSession !== undefined
        ? Math.max(0, Math.floor(options.maxWritesPerSession))
        : Number.isFinite(envMaxSession) && envMaxSession >= 0
          ? Math.floor(envMaxSession)
          : options.fetchImpl
            ? 0
            : DEFAULT_MAX_WRITES_PER_SESSION;

    const envMinDelay = process.env.CONNECTWISE_WRITE_MIN_DELAY_MS
      ? Number.parseInt(process.env.CONNECTWISE_WRITE_MIN_DELAY_MS, 10)
      : NaN;
    const rawMinDelay =
      options.minConfirmDelayMs !== undefined
        ? options.minConfirmDelayMs
        : Number.isFinite(envMinDelay) && envMinDelay >= 0
          ? envMinDelay
          : 0;
    this.minConfirmDelayMs = Math.min(MAX_CONFIRM_DELAY_MS, Math.max(0, Math.floor(rawMinDelay)));

    const rawEnvHosts = process.env.CONNECTWISE_WRITE_ALLOWED_HOSTS?.trim();
    const hostList =
      options.allowedHosts ??
      (rawEnvHosts
        ? rawEnvHosts
            .split(',')
            .map((h) => h.trim().toLowerCase())
            .filter(Boolean)
        : undefined);
    this.allowedHosts = hostList && hostList.length > 0 ? new Set(hostList) : undefined;
    this.configLoader =
      options.configLoader ??
      ((profile?: string) =>
        loadConfig({
          profile: profile ?? this.writeProfile,
          defaultApiVersion: options.defaultApiVersion,
        }));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.store = options.store;
    this.planTtlMs = options.planTtlMs ?? DEFAULT_PLAN_TTL_MS;
    this.hmacKey = crypto.randomBytes(32);

    const envRpm = process.env.CONNECTWISE_MAX_RPM
      ? Number.parseInt(process.env.CONNECTWISE_MAX_RPM, 10)
      : NaN;
    const rpm =
      options.maxRpm !== undefined
        ? options.maxRpm
        : Number.isFinite(envRpm) && envRpm >= 0
          ? envRpm
          : options.fetchImpl
            ? 0
            : 30;
    this.pacer = new TokenBucketPacer(rpm, 6);
  }

  hasScope(scope: WriteScope): boolean {
    return this.scopes.has(scope);
  }

  private assertWriteRateBudget(requestedCount = 1): void {
    if (
      this.maxWritesPerSession > 0 &&
      this.executedWritesInSession + requestedCount > this.maxWritesPerSession
    ) {
      throw new Error(
        `Session write ceiling reached (${this.executedWritesInSession}/${this.maxWritesPerSession} executed writes in this session). ` +
          'Restart the server or raise CONNECTWISE_MAX_WRITES_PER_SESSION after auditing recent changes.'
      );
    }
    if (this.maxWritesPerMinute <= 0) return;
    const cutoff = Date.now() - 60_000;
    while (this.recentWriteTimestamps.length > 0 && this.recentWriteTimestamps[0]! < cutoff) {
      this.recentWriteTimestamps.shift();
    }
    if (this.recentWriteTimestamps.length + requestedCount > this.maxWritesPerMinute) {
      throw new Error(
        `Write rate ceiling reached (${this.recentWriteTimestamps.length}/${this.maxWritesPerMinute} executed writes in the last 60s). ` +
          'Wait before executing additional ConnectWise mutations (configurable via CONNECTWISE_MAX_WRITES_PER_MINUTE).'
      );
    }
  }

  getStatus(): {
    enabled: true;
    scopes: WriteScope[];
    writeProfile: string;
    allowedHosts: string[] | null;
    internalNotesOnly: boolean;
    maxWritesPerMinute: number;
    maxWritesPerSession: number;
    executedWritesInSession: number;
    minConfirmDelayMs: number;
    pendingPlansCount: number;
  } {
    this.pruneExpiredPlans();
    return {
      enabled: true,
      scopes: [...this.scopes],
      writeProfile: this.writeProfile ?? process.env.CONNECTWISE_PROFILE ?? 'default',
      allowedHosts: this.allowedHosts ? [...this.allowedHosts] : null,
      internalNotesOnly: this.internalNotesOnly,
      maxWritesPerMinute: this.maxWritesPerMinute,
      maxWritesPerSession: this.maxWritesPerSession,
      executedWritesInSession: this.executedWritesInSession,
      minConfirmDelayMs: this.minConfirmDelayMs,
      pendingPlansCount: this.pendingPlans.size + this.pendingBatchPlans.size,
    };
  }

  private getWriteConfig(activeProfileFallback?: string): ConnectWiseConfig {
    return this.configLoader(this.writeProfile ?? activeProfileFallback);
  }

  private assertAllowedRoute(method: AllowedWriteMethod, template: string): WriteRouteRule {
    const rule = ALLOWED_WRITE_ROUTES.find(
      (r) => r.method === method && r.template === template
    );
    if (!rule) {
      throw new Error(
        `Write operation ${method} ${template} is not in the ConnectWise MCP write allowlist.`
      );
    }
    if (!this.scopes.has(rule.scope)) {
      throw new Error(
        `Write scope "${rule.scope}" is disabled. Restart with --write-scopes including "${rule.scope}".`
      );
    }
    return rule;
  }

  private pruneExpiredPlans(): void {
    const now = Date.now();
    for (const [token, plan] of this.pendingPlans.entries()) {
      if (plan.expiresAtMs <= now) {
        this.pendingPlans.delete(token);
      }
    }
    for (const [token, plan] of this.pendingBatchPlans.entries()) {
      if (plan.expiresAtMs <= now) {
        this.pendingBatchPlans.delete(token);
      }
    }
  }

  /**
   * Stage 1 (Dry-Run): Validates route, scope, host lock, and computes a payload-bound
   * single-use HMAC confirmation token without sending any mutating HTTP request.
   */
  stagePlan(input: {
    tool: string;
    method: AllowedWriteMethod;
    routeTemplate: string;
    pathParams?: Record<string, number>;
    payload: unknown;
    summary: string;
    before?: unknown;
    expectedLastUpdated?: string;
    activeProfile?: string;
  }): PendingWritePlan {
    const rule = this.assertAllowedRoute(input.method, input.routeTemplate);
    assertNoOutboundSmuggling(input.payload, `${input.tool}.payload`);
    const resolvedPath = resolveRoutePath(input.routeTemplate, input.pathParams);
    const config = this.getWriteConfig(input.activeProfile);
    assertSafeTargetUrl(`${config.baseUrl}${resolvedPath}`, config, this.allowedHosts);

    this.pruneExpiredPlans();
    if (this.pendingPlans.size >= MAX_PENDING_PLANS) {
      const oldest = this.pendingPlans.keys().next().value;
      if (oldest) this.pendingPlans.delete(oldest);
    }

    const payloadHash = canonicalJsonHash(input.payload);
    const nonce = crypto.randomBytes(12).toString('hex');
    const sig = crypto
      .createHmac('sha256', this.hmacKey)
      .update(`${nonce}:${input.tool}:${input.method}:${resolvedPath}:${config.profile}:${payloadHash}`)
      .digest('hex')
      .slice(0, 24);
    const token = `cwconf_${nonce}_${sig}`;

    const nowMs = Date.now();
    const plan: PendingWritePlan = {
      token,
      tool: input.tool,
      scope: rule.scope,
      method: input.method,
      routeTemplate: input.routeTemplate,
      resolvedPath,
      profile: config.profile,
      payloadHash,
      expectedLastUpdated: input.expectedLastUpdated,
      summary: input.summary,
      before: input.before,
      payload: input.payload,
      createdAt: new Date(nowMs).toISOString(),
      createdAtMs: nowMs,
      expiresAt: new Date(nowMs + this.planTtlMs).toISOString(),
      expiresAtMs: nowMs + this.planTtlMs,
      prematureAttempts: 0,
    };

    this.pendingPlans.set(token, plan);
    return plan;
  }

  /**
   * Stage 2 (Confirmed Execution): Consumes the single-use confirmation token, verifies
   * the exact route/profile/payload hash (preventing tampering or replay), checks optional
   * optimistic concurrency timestamp, executes the allowlisted POST/PATCH, and writes an
   * audit record to local SQLite.
   */
  async executeConfirmed<T = Record<string, unknown>>(input: {
    confirmToken: string;
    tool: string;
    method: AllowedWriteMethod;
    routeTemplate: string;
    pathParams?: Record<string, number>;
    payload: unknown;
    activeProfile?: string;
    verifyConcurrency?: () => Promise<string | undefined>;
  }): Promise<{
    executed: true;
    auditId?: number;
    method: AllowedWriteMethod;
    resolvedPath: string;
    profile: string;
    status: number;
    data: T;
  }> {
    return this.executeConfirmedInternal<T>(input, false);
  }

  private async executeConfirmedInternal<T = Record<string, unknown>>(
    input: {
      confirmToken: string;
      tool: string;
      method: AllowedWriteMethod;
      routeTemplate: string;
      pathParams?: Record<string, number>;
      payload: unknown;
      activeProfile?: string;
      verifyConcurrency?: () => Promise<string | undefined>;
    },
    skipConfirmDelay: boolean
  ): Promise<{
    executed: true;
    auditId?: number;
    method: AllowedWriteMethod;
    resolvedPath: string;
    profile: string;
    status: number;
    data: T;
  }> {
    const rule = this.assertAllowedRoute(input.method, input.routeTemplate);
    assertNoOutboundSmuggling(input.payload, `${input.tool}.payload`);
    const resolvedPath = resolveRoutePath(input.routeTemplate, input.pathParams);
    const config = this.getWriteConfig(input.activeProfile);
    const url = `${config.baseUrl}${resolvedPath}`;
    assertSafeTargetUrl(url, config, this.allowedHosts);

    this.pruneExpiredPlans();
    const token = input.confirmToken.trim();
    const plan = this.pendingPlans.get(token);
    if (!plan) {
      throw new Error(
        'Invalid, expired, or already-used confirmToken. Re-run with dryRun=true to preview changes and obtain a fresh confirmToken.'
      );
    }

    // Opt-in human-review cooldown blocks sub-second autonomous dryRun -> confirm loops
    if (!skipConfirmDelay && this.minConfirmDelayMs > 0) {
      const elapsedMs = Date.now() - plan.createdAtMs;
      if (elapsedMs < this.minConfirmDelayMs) {
        plan.prematureAttempts += 1;
        if (plan.prematureAttempts >= MAX_PREMATURE_CONFIRM_ATTEMPTS) {
          this.pendingPlans.delete(token);
          throw new Error(
            'confirmToken revoked after repeated premature confirmation attempts during the human-review cooldown window. Re-run with dryRun=true.'
          );
        }
        const waitSec = ((this.minConfirmDelayMs - elapsedMs) / 1000).toFixed(1);
        throw new Error(
          `Human-review cooldown active (${this.minConfirmDelayMs}ms minimum between dryRun and confirm). Wait ${waitSec}s and ensure explicit human approval before re-confirming.`
        );
      }
    }

    // Enforce dedicated sliding-window write ceiling BEFORE consuming token or hitting ConnectWise
    this.assertWriteRateBudget(1);

    // Consume immediately (strictly single-use — prevents any replay or double-submit)
    this.pendingPlans.delete(token);

    const actualHash = canonicalJsonHash(input.payload);
    const hashMatches =
      plan.payloadHash.length === actualHash.length &&
      crypto.timingSafeEqual(Buffer.from(plan.payloadHash), Buffer.from(actualHash));

    if (
      plan.tool !== input.tool ||
      plan.method !== input.method ||
      plan.resolvedPath !== resolvedPath ||
      plan.profile !== config.profile ||
      !hashMatches
    ) {
      throw new Error(
        'confirmToken does not match the requested tool, target path, profile, or payload. ' +
          'Re-run with dryRun=true whenever any write parameter changes.'
      );
    }

    // Optional optimistic concurrency guard (detects mid-flight edits by another technician)
    if (plan.expectedLastUpdated && input.verifyConcurrency) {
      const currentLastUpdated = await input.verifyConcurrency();
      if (currentLastUpdated && currentLastUpdated !== plan.expectedLastUpdated) {
        this.store?.recordWriteAudit({
          timestamp: new Date().toISOString(),
          profile: config.profile,
          tool: input.tool,
          scope: rule.scope,
          method: input.method,
          path: resolvedPath,
          status: 'conflict',
          summary: plan.summary,
          before: plan.before,
          after: input.payload,
          error: `Record modified since dry-run (expected ${plan.expectedLastUpdated}, current ${currentLastUpdated}).`,
        });
        throw new Error(
          `Optimistic concurrency conflict: target record changed since dry-run preview ` +
            `(expected lastUpdated="${plan.expectedLastUpdated}", current="${currentLastUpdated}"). ` +
            `Re-run with dryRun=true to inspect the latest state.`
        );
      }
    }

    const basicAuth = Buffer.from(
      `${config.companyId}+${config.publicKey}:${config.privateKey}`,
      'utf8'
    ).toString('base64');

    await this.pacer.acquire();
    this.executedWritesInSession += 1;
    if (this.maxWritesPerMinute > 0) {
      this.recentWriteTimestamps.push(Date.now());
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: input.method,
        redirect: 'manual',
        headers: {
          Authorization: `Basic ${basicAuth}`,
          clientId: config.clientId,
          Accept: `application/vnd.connectwise.com+json; version=${config.apiVersion}`,
          'Content-Type': 'application/json',
          'User-Agent': 'connectwise-mcp-write/4.2',
        },
        body: JSON.stringify(input.payload),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch (err) {
      const msg = redactSecrets(
        `Network error executing ConnectWise ${input.method} ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`,
        config
      );
      this.store?.recordWriteAudit({
        timestamp: new Date().toISOString(),
        profile: config.profile,
        tool: input.tool,
        scope: rule.scope,
        method: input.method,
        path: resolvedPath,
        status: 'failed',
        summary: plan.summary,
        before: plan.before,
        after: input.payload,
        error: msg,
      });
      throw new Error(msg);
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      const errMsg = `Refusing HTTP ${response.status} redirect on ${input.method} ${resolvedPath}.`;
      this.store?.recordWriteAudit({
        timestamp: new Date().toISOString(),
        profile: config.profile,
        tool: input.tool,
        scope: rule.scope,
        method: input.method,
        path: resolvedPath,
        status: 'failed',
        httpStatus: response.status,
        summary: plan.summary,
        before: plan.before,
        after: input.payload,
        error: errMsg,
      });
      throw new Error(errMsg);
    }

    const rawBody = await readBoundedWriteResponse(response, MAX_RESPONSE_BYTES);

    if (!response.ok) {
      const errMsg = redactSecrets(
        `ConnectWise API HTTP ${response.status} on ${input.method} ${resolvedPath}: ${rawBody.slice(0, 500)}`,
        config
      );
      this.store?.recordWriteAudit({
        timestamp: new Date().toISOString(),
        profile: config.profile,
        tool: input.tool,
        scope: rule.scope,
        method: input.method,
        path: resolvedPath,
        status: 'failed',
        httpStatus: response.status,
        summary: plan.summary,
        before: plan.before,
        after: input.payload,
        error: errMsg,
      });
      throw new Error(errMsg);
    }

    let parsedData: T;
    try {
      parsedData = pruneResponseData((rawBody.trim() ? JSON.parse(rawBody) : {}) as T);
    } catch {
      parsedData = pruneResponseData({ raw: rawBody.slice(0, 1000) }) as T;
    }

    const savedAudit = this.store?.recordWriteAudit({
      timestamp: new Date().toISOString(),
      profile: config.profile,
      tool: input.tool,
      scope: rule.scope,
      method: input.method,
      path: resolvedPath,
      status: 'executed',
      httpStatus: response.status,
      summary: plan.summary,
      before: plan.before,
      after: parsedData,
    });

    return {
      executed: true,
      auditId: savedAudit?.id,
      method: input.method,
      resolvedPath,
      profile: config.profile,
      status: response.status,
      data: parsedData,
    };
  }

  /**
   * Stages a multi-item batch write plan (up to 25 allowlisted POST/PATCH operations)
   * bound to ONE single-use HMAC confirmation token.
   */
  stageBatchPlan(input: {
    tool: string;
    scope: WriteScope;
    operations: BatchWriteOperation[];
    activeProfile?: string;
  }): PendingBatchWritePlan {
    if (!this.scopes.has(input.scope)) {
      throw new Error(
        `Write scope "${input.scope}" is disabled. Restart with --write-scopes including "${input.scope}".`
      );
    }
    if (input.operations.length === 0 || input.operations.length > 25) {
      throw new Error('Batch write plan must contain between 1 and 25 operations.');
    }

    const config = this.getWriteConfig(input.activeProfile);
    const resolvedItems = input.operations.map((op) => {
      const rule = this.assertAllowedRoute(op.method, op.routeTemplate);
      if (rule.scope !== input.scope) {
        throw new Error(`Batch item "${op.key}" requires scope "${rule.scope}" (expected "${input.scope}").`);
      }
      const resolvedPath = resolveRoutePath(op.routeTemplate, op.pathParams);
      assertNoOutboundSmuggling(op.payload, `${input.tool}.${op.key}`);
      assertSafeTargetUrl(`${config.baseUrl}${resolvedPath}`, config, this.allowedHosts);
      return { ...op, resolvedPath };
    });

    this.pruneExpiredPlans();
    if (this.pendingBatchPlans.size >= 30) {
      const oldest = this.pendingBatchPlans.keys().next().value;
      if (oldest) this.pendingBatchPlans.delete(oldest);
    }

    const hashBasis = resolvedItems.map((it) => ({
      key: it.key,
      method: it.method,
      resolvedPath: it.resolvedPath,
      payload: it.payload,
    }));
    const payloadHash = canonicalJsonHash(hashBasis);
    const nonce = crypto.randomBytes(12).toString('hex');
    const sig = crypto
      .createHmac('sha256', this.hmacKey)
      .update(`batch:${nonce}:${input.tool}:${config.profile}:${payloadHash}`)
      .digest('hex')
      .slice(0, 24);
    const token = `cwbatch_${nonce}_${sig}`;

    const nowMs = Date.now();
    const plan: PendingBatchWritePlan = {
      token,
      tool: input.tool,
      scope: input.scope,
      profile: config.profile,
      payloadHash,
      itemCount: resolvedItems.length,
      items: resolvedItems,
      createdAt: new Date(nowMs).toISOString(),
      createdAtMs: nowMs,
      expiresAt: new Date(nowMs + this.planTtlMs).toISOString(),
      expiresAtMs: nowMs + this.planTtlMs,
      prematureAttempts: 0,
    };
    this.pendingBatchPlans.set(token, plan);
    return plan;
  }

  /**
   * Executes a confirmed batch plan sequentially with per-item optimistic concurrency
   * and per-item SQLite write_audit_log recording.
   */
  async executeConfirmedBatch(input: {
    confirmToken: string;
    tool: string;
    operations: BatchWriteOperation[];
    activeProfile?: string;
    verifyItemConcurrency?: (
      item: BatchWriteOperation & { resolvedPath: string }
    ) => Promise<string | undefined>;
  }): Promise<{
    profile: string;
    total: number;
    succeeded: number;
    conflicts: number;
    failed: number;
    results: Array<{
      key: string;
      status: 'executed' | 'conflict' | 'failed';
      auditId?: number;
      method: AllowedWriteMethod;
      path: string;
      httpStatus?: number;
      error?: string;
    }>;
  }> {
    this.pruneExpiredPlans();
    const token = input.confirmToken.trim();
    const plan = this.pendingBatchPlans.get(token);
    if (!plan) {
      throw new Error(
        'Invalid, expired, or already-used batch confirmToken. Re-run with dryRun=true to generate a fresh batch token.'
      );
    }
    if (this.minConfirmDelayMs > 0) {
      const elapsedMs = Date.now() - plan.createdAtMs;
      if (elapsedMs < this.minConfirmDelayMs) {
        plan.prematureAttempts += 1;
        if (plan.prematureAttempts >= MAX_PREMATURE_CONFIRM_ATTEMPTS) {
          this.pendingBatchPlans.delete(token);
          throw new Error(
            'Batch confirmToken revoked after repeated premature confirmation attempts during the human-review cooldown window. Re-run with dryRun=true.'
          );
        }
        const waitSec = ((this.minConfirmDelayMs - elapsedMs) / 1000).toFixed(1);
        throw new Error(
          `Human-review cooldown active (${this.minConfirmDelayMs}ms minimum between dryRun and confirm). Wait ${waitSec}s and ensure explicit human approval before re-confirming.`
        );
      }
    }
    this.assertWriteRateBudget(plan.items.length);
    // Single-use immediate consumption
    this.pendingBatchPlans.delete(token);

    const config = this.getWriteConfig(input.activeProfile);
    const resolvedOps = input.operations.map((op) => ({
      ...op,
      resolvedPath: resolveRoutePath(op.routeTemplate, op.pathParams),
    }));
    const actualHash = canonicalJsonHash(
      resolvedOps.map((it) => ({
        key: it.key,
        method: it.method,
        resolvedPath: it.resolvedPath,
        payload: it.payload,
      }))
    );
    const hashMatches =
      plan.payloadHash.length === actualHash.length &&
      crypto.timingSafeEqual(Buffer.from(plan.payloadHash), Buffer.from(actualHash));

    if (plan.tool !== input.tool || plan.profile !== config.profile || !hashMatches) {
      throw new Error(
        'Batch confirmToken does not match the requested operations or profile. Re-run with dryRun=true.'
      );
    }

    const results: Array<{
      key: string;
      status: 'executed' | 'conflict' | 'failed';
      auditId?: number;
      method: AllowedWriteMethod;
      path: string;
      httpStatus?: number;
      error?: string;
    }> = [];

    for (const item of plan.items) {
      // Stage and immediately execute an internal single-item plan to reuse every security/audit guard
      const single = this.stagePlan({
        tool: input.tool,
        method: item.method,
        routeTemplate: item.routeTemplate,
        pathParams: item.pathParams,
        payload: item.payload,
        summary: item.summary,
        before: item.before,
        expectedLastUpdated: item.expectedLastUpdated,
        activeProfile: input.activeProfile,
      });
      try {
        const res = await this.executeConfirmedInternal(
          {
            confirmToken: single.token,
            tool: input.tool,
            method: item.method,
            routeTemplate: item.routeTemplate,
            pathParams: item.pathParams,
            payload: item.payload,
            activeProfile: input.activeProfile,
            verifyConcurrency: input.verifyItemConcurrency
              ? () => input.verifyItemConcurrency!(item)
              : undefined,
          },
          true
        );
        results.push({
          key: item.key,
          status: 'executed',
          auditId: res.auditId,
          method: item.method,
          path: item.resolvedPath,
          httpStatus: res.status,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isConflict = msg.toLowerCase().includes('concurrency conflict');
        results.push({
          key: item.key,
          status: isConflict ? 'conflict' : 'failed',
          method: item.method,
          path: item.resolvedPath,
          error: msg,
        });
      }
    }

    return {
      profile: config.profile,
      total: results.length,
      succeeded: results.filter((r) => r.status === 'executed').length,
      conflicts: results.filter((r) => r.status === 'conflict').length,
      failed: results.filter((r) => r.status === 'failed').length,
      results,
    };
  }
}
