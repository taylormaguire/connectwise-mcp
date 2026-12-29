import type { ConnectWiseCatalog } from '../catalog/index.js';
import type { CatalogEndpoint } from '../catalog/types.js';
import {
  loadConfig,
  redactSecrets,
  type ConnectWiseConfig,
} from '../config/credentials.js';
import { validateProfileName } from '../config/keychain.js';
import type { LocalInsightsStore } from '../storage/snapshots.js';
import { ReadOnlyAuditLogger } from './audit-log.js';
import { TtlCache } from './cache.js';
import { stripHiddenUnicode } from './prune.js';

export interface ConnectWiseGetOptions {
  path: string;
  pathParams?: Record<string, string | number>;
  conditions?: string;
  childConditions?: string;
  customFieldConditions?: string;
  orderBy?: string;
  fields?: string;
  page?: number;
  pageSize?: number;
  pageId?: number;
  extraQueryParams?: Record<string, string | number | boolean>;
  /** Optional read-through short-TTL cache duration in milliseconds (profile-scoped). */
  cacheTtlMs?: number;
}

export interface ConnectWiseGetAllOptions extends ConnectWiseGetOptions {
  maxPages?: number;
  maxItems?: number;
}

export interface PaginationInfo {
  page: number;
  pageSize: number;
  itemCount: number;
  hasNextPage: boolean;
  nextPage?: number;
  lastPage?: number;
}

export interface AutoPaginationInfo {
  startPage: number;
  pagesFetched: number;
  pageSize: number;
  itemCount: number;
  truncated: boolean;
  hasNextPage: boolean;
  nextPage?: number;
  lastPage?: number;
}

export interface ConnectWiseGetResult<T = unknown> {
  endpoint: string;
  resolvedPath: string;
  data: T;
  pagination?: PaginationInfo;
  binary?: {
    contentType: string;
    contentLength?: number;
    filename?: string;
    note: string;
  };
}

export interface ConnectWiseGetAllResult<T = Record<string, unknown>> {
  endpoint: string;
  resolvedPath: string;
  data: T[];
  pagination: AutoPaginationInfo;
}

export interface ClientTelemetry {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  retries: number;
  rateLimit429Count: number;
  avgLatencyMs: number;
  maxLatencyMs: number;
  inFlight: number;
  queued: number;
  maxConcurrent: number;
  rpmLimit: number;
  pacerWaitMs: number;
  l2CacheHits: number;
}

export interface ConnectWiseClientOptions {
  catalog: ConnectWiseCatalog;
  configLoader?: (profile?: string) => ConnectWiseConfig;
  fetchImpl?: typeof fetch;
  cache?: TtlCache;
  auditLogger?: ReadOnlyAuditLogger;
  maxConcurrent?: number;
  /** Max requests per minute for smooth token-bucket pacing (0 disables; defaults to 40 in live mode). */
  maxRpm?: number;
  /** Optional local SQLite store for persistent L2 metadata caching across cold restarts. */
  persistentStore?: LocalInsightsStore;
}

const MAX_RETRIES = 2;
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const DEFAULT_AUTO_MAX_PAGES = 5;
const HARD_MAX_PAGES = 20;
const DEFAULT_AUTO_MAX_ITEMS = 1000;
const HARD_MAX_ITEMS = 5000;
const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_MAX_RPM = 40;
const MAX_RETRYABLE_COOLDOWN_MS = 8000;
const MAX_JSON_RESPONSE_BYTES = 16 * 1024 * 1024; // 16 MiB safety cap

/**
 * Smooth Token-Bucket rate pacer preventing bursts from tripping ConnectWise CloudFront's
 * 5-minute WAF rate-based rule (~50 req burst wall) while keeping interactive bursts instant.
 */
export class TokenBucketPacer {
  readonly rpm: number;
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private tokens: number;
  private lastRefillMs: number;
  private chain: Promise<void> = Promise.resolve();
  totalWaitMs = 0;

  constructor(rpm: number, burstCapacity?: number) {
    this.rpm = Math.max(0, Math.floor(rpm));
    this.capacity =
      this.rpm > 0
        ? Math.max(1, burstCapacity ?? Math.min(14, Math.max(4, Math.floor(this.rpm / 3))))
        : 0;
    this.refillPerMs = this.rpm / 60_000;
    this.tokens = this.capacity;
    this.lastRefillMs = Date.now();
  }

  async acquire(): Promise<void> {
    if (this.rpm <= 0) return;
    // Serialize token reservation so concurrent callers never grab the same fractional token
    let release!: () => void;
    const prev = this.chain;
    this.chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      const now = Date.now();
      const elapsed = Math.max(0, now - this.lastRefillMs);
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
      this.lastRefillMs = now;

      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }

      const needed = 1 - this.tokens;
      const waitMs = Math.ceil(needed / this.refillPerMs);
      this.tokens = 0;
      this.totalWaitMs += waitMs;
      await sleep(waitMs);
      this.lastRefillMs = Date.now();
    } finally {
      release();
    }
  }
}

class ConcurrencyLimiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  readonly limit: number;

  constructor(limit: number) {
    this.limit = Math.min(25, Math.max(1, Math.floor(limit)));
  }

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.queue.length;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) {
        // Atomically transfer the active slot to the next queued caller (zero over-admission window)
        next();
      } else {
        this.active -= 1;
      }
    }
  }
}

/**
 * Strictly READ-ONLY ConnectWise PSA REST API client.
 *
 * Security invariants:
 *  1. Only HTTP GET exists in this class (no POST, PUT, PATCH, or DELETE codepath).
 *  2. Every request path is validated against the compiled GET-only OpenAPI allowlist.
 *  3. Outbound redirects are disabled (`redirect: 'manual'`) to prevent SSRF/downgrade/clientId leaks.
 *  4. Final URLs are verified to remain strictly inside the configured ConnectWise origin & base path.
 *  5. Secrets and auth headers are never logged or returned in errors.
 */
export class ConnectWiseReadOnlyClient {
  readonly cache: TtlCache;
  private readonly catalog: ConnectWiseCatalog;
  private readonly configLoader: (profile?: string) => ConnectWiseConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly auditLogger: ReadOnlyAuditLogger;
  private readonly limiter: ConcurrencyLimiter;
  private readonly pacer: TokenBucketPacer;
  private persistentStore?: LocalInsightsStore;
  private cachedConfig?: ConnectWiseConfig;
  private cachedAuthHeaders?: Record<string, string>;
  private cachedBaseUrlParts?: { origin: string; pathname: string };
  private activeProfileOverride?: string;
  private rateLimitUntilMs = 0;
  private metrics = {
    totalRequests: 0,
    successfulRequests: 0,
    failedRequests: 0,
    retries: 0,
    rateLimit429Count: 0,
    totalLatencyMs: 0,
    maxLatencyMs: 0,
    l2CacheHits: 0,
  };

  constructor(options: ConnectWiseClientOptions) {
    this.catalog = options.catalog;
    this.configLoader =
      options.configLoader ??
      ((profile?: string) =>
        loadConfig({
          ...(profile ? { profile } : {}),
          defaultApiVersion: options.catalog.apiVersion,
        }));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.cache = options.cache ?? new TtlCache();
    this.auditLogger = options.auditLogger ?? new ReadOnlyAuditLogger();
    this.persistentStore = options.persistentStore;
    const envConc = process.env.CONNECTWISE_MAX_CONCURRENCY
      ? Number.parseInt(process.env.CONNECTWISE_MAX_CONCURRENCY, 10)
      : NaN;
    const maxConc =
      options.maxConcurrent ??
      (Number.isFinite(envConc) && envConc >= 1 ? envConc : DEFAULT_MAX_CONCURRENT);
    this.limiter = new ConcurrencyLimiter(maxConc);

    const envRpm = process.env.CONNECTWISE_MAX_RPM
      ? Number.parseInt(process.env.CONNECTWISE_MAX_RPM, 10)
      : NaN;
    // Default 40 RPM in live production mode; 0 (disabled) when a mocked fetchImpl is injected unless explicitly set
    const resolvedRpm =
      options.maxRpm !== undefined
        ? options.maxRpm
        : Number.isFinite(envRpm) && envRpm >= 0
          ? envRpm
          : options.fetchImpl
            ? 0
            : DEFAULT_MAX_RPM;
    this.pacer = new TokenBucketPacer(resolvedRpm);
  }

  attachPersistentStore(store: LocalInsightsStore): void {
    this.persistentStore = store;
  }

  clearAllCaches(profileOnly = false): { l1Cleared: boolean; l2ClearedCount: number } {
    this.cache.clear();
    const profile = profileOnly ? this.getActiveProfileInfo().profile : undefined;
    const l2ClearedCount = this.persistentStore ? this.persistentStore.clearCache(profile) : 0;
    return { l1Cleared: true, l2ClearedCount };
  }

  getActiveProfileInfo(): {
    profile: string;
    companyId?: string;
    baseUrl?: string;
    source?: string;
  } {
    try {
      const cfg = this.getConfig();
      return {
        profile: cfg.profile,
        companyId: cfg.companyId,
        baseUrl: cfg.baseUrl,
        source: cfg.source,
      };
    } catch {
      return {
        profile: this.activeProfileOverride ?? process.env.CONNECTWISE_PROFILE ?? 'default',
      };
    }
  }

  /**
   * Switches the active ConnectWise credential profile in-session and flushes cached lookups
   * so records from one tenant never mix with another.
   */
  switchProfile(profile: string): {
    previousProfile: string;
    profile: string;
    companyId: string;
    baseUrl: string;
    source: string;
    cacheCleared: boolean;
  } {
    const trimmed = validateProfileName(profile);
    const previousProfile =
      this.cachedConfig?.profile ??
      this.activeProfileOverride ??
      process.env.CONNECTWISE_PROFILE ??
      'default';
    const nextConfig = this.configLoader(trimmed);
    this.activeProfileOverride = trimmed;
    this.cachedConfig = nextConfig;
    this.cachedAuthHeaders = undefined;
    this.cachedBaseUrlParts = undefined;
    this.rateLimitUntilMs = 0;
    this.cache.clear();
    return {
      previousProfile,
      profile: nextConfig.profile,
      companyId: nextConfig.companyId,
      baseUrl: nextConfig.baseUrl,
      source: nextConfig.source,
      cacheCleared: true,
    };
  }

  getTelemetry(): ClientTelemetry {
    const completed = this.metrics.successfulRequests + this.metrics.failedRequests;
    return {
      totalRequests: this.metrics.totalRequests,
      successfulRequests: this.metrics.successfulRequests,
      failedRequests: this.metrics.failedRequests,
      retries: this.metrics.retries,
      rateLimit429Count: this.metrics.rateLimit429Count,
      avgLatencyMs:
        completed > 0 ? Math.round(this.metrics.totalLatencyMs / completed) : 0,
      maxLatencyMs: this.metrics.maxLatencyMs,
      inFlight: this.limiter.inFlight,
      queued: this.limiter.queued,
      maxConcurrent: this.limiter.limit,
      rpmLimit: this.pacer.rpm,
      pacerWaitMs: this.pacer.totalWaitMs,
      l2CacheHits: this.metrics.l2CacheHits,
    };
  }

  private getConfig(): ConnectWiseConfig {
    if (!this.cachedConfig) {
      this.cachedConfig = this.configLoader(this.activeProfileOverride);
      this.cachedAuthHeaders = undefined;
      this.cachedBaseUrlParts = undefined;
    }
    return this.cachedConfig;
  }

  private getAuthHeaders(config: ConnectWiseConfig, acceptOverride?: string): Record<string, string> {
    if (!this.cachedAuthHeaders) {
      const basicAuth = Buffer.from(
        `${config.companyId}+${config.publicKey}:${config.privateKey}`,
        'utf8'
      ).toString('base64');
      this.cachedAuthHeaders = {
        Authorization: `Basic ${basicAuth}`,
        clientId: config.clientId,
        Accept: `application/vnd.connectwise.com+json; version=${config.apiVersion}`,
        'User-Agent': 'connectwise-mcp-readonly/4.0',
      };
    }
    return acceptOverride ? { ...this.cachedAuthHeaders, Accept: acceptOverride } : this.cachedAuthHeaders;
  }

  private assertUrlWithinBase(url: string, config: ConnectWiseConfig): void {
    if (!this.cachedBaseUrlParts) {
      const base = new URL(config.baseUrl);
      this.cachedBaseUrlParts = {
        origin: base.origin,
        pathname: base.pathname.replace(/\/+$/, ''),
      };
    }
    const target = new URL(url);
    if (
      target.origin !== this.cachedBaseUrlParts.origin ||
      !target.pathname.startsWith(`${this.cachedBaseUrlParts.pathname}/`)
    ) {
      throw new Error(
        `Refusing outbound GET outside configured ConnectWise base URL (${this.cachedBaseUrlParts.origin}${this.cachedBaseUrlParts.pathname}).`
      );
    }
  }

  /**
   * Executes a strictly GET-only request against an allowlisted ConnectWise endpoint.
   */
  async get<T = unknown>(options: ConnectWiseGetOptions): Promise<ConnectWiseGetResult<T>> {
    const { endpoint, resolvedPath } = this.catalog.resolveAllowedPath(
      options.path,
      options.pathParams
    );
    const config = this.getConfig();
    const searchParams = this.buildQueryParams(endpoint, options);
    const qs = searchParams.toString();

    if (options.cacheTtlMs && options.cacheTtlMs > 0) {
      const cacheKey = `http:${config.profile}:${resolvedPath}${qs ? `?${qs}` : ''}`;
      const { value } = await this.getCached(
        cacheKey,
        () => this.executeGet<T>(endpoint, resolvedPath, qs, options, config),
        { ttlMs: options.cacheTtlMs }
      );
      return value;
    }

    return this.executeGet<T>(endpoint, resolvedPath, qs, options, config);
  }

  private async executeGet<T>(
    endpoint: CatalogEndpoint,
    resolvedPath: string,
    qs: string,
    options: ConnectWiseGetOptions,
    config: ConnectWiseConfig
  ): Promise<ConnectWiseGetResult<T>> {
    const startedAt = Date.now();
    const url = `${config.baseUrl}${resolvedPath}${qs ? `?${qs}` : ''}`;
    this.assertUrlWithinBase(url, config);
    const headers = this.getAuthHeaders(config);

    let response: Response;
    try {
      response = await this.fetchGetWithRetry(url, headers, config);
    } catch (err) {
      this.auditLogger.record({
        endpoint: endpoint.path,
        resolvedPath,
        status: 0,
        durationMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }

    const contentType = response.headers.get('content-type') ?? '';

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      const errMsg = `ConnectWise API returned redirect HTTP ${response.status} on GET ${resolvedPath}. Automatic redirects are disabled for security.`;
      this.auditLogger.record({
        endpoint: endpoint.path,
        resolvedPath,
        status: response.status,
        durationMs: Date.now() - startedAt,
        error: errMsg,
      });
      throw new Error(errMsg);
    }

    if (!response.ok) {
      const bodyText = await safeReadText(response, 2000);
      const formattedErr = formatHttpError(response.status, resolvedPath, bodyText, config);
      this.auditLogger.record({
        endpoint: endpoint.path,
        resolvedPath,
        status: response.status,
        durationMs: Date.now() - startedAt,
        error: formattedErr,
      });
      throw new Error(formattedErr);
    }

    // Handle binary/non-JSON responses safely instead of dumping binary noise or unredacted secrets into LLM context
    if (endpoint.isBinary || (!contentType.toLowerCase().includes('json') && contentType !== '')) {
      const dispFilename = extractDispositionFilename(response.headers.get('content-disposition'));

      if (contentType.toLowerCase().startsWith('text/')) {
        if (isSensitiveDocumentFilename(dispFilename)) {
          await response.body?.cancel().catch(() => {});
          throw new Error(
            `Refusing text preview for sensitive credential/key filename "${dispFilename ?? 'unknown'}".`
          );
        }
        const rawTextBody = await safeReadText(response, 64_000);
        const safeTextBody = stripHiddenUnicode(redactInlineSecrets(rawTextBody)).text;
        this.auditLogger.record({
          endpoint: endpoint.path,
          resolvedPath,
          status: response.status,
          durationMs: Date.now() - startedAt,
        });
        return {
          endpoint: endpoint.path,
          resolvedPath,
          data: safeTextBody as T,
        };
      }

      const contentLengthHeader = response.headers.get('content-length');
      await response.body?.cancel().catch(() => {});

      const meta = {
        contentType: contentType || endpoint.contentType || 'application/octet-stream',
        contentLength: contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : undefined,
        filename: dispFilename,
        note: 'This endpoint returns binary content; raw bytes are omitted from MCP output.',
      };

      this.auditLogger.record({
        endpoint: endpoint.path,
        resolvedPath,
        status: response.status,
        durationMs: Date.now() - startedAt,
      });

      return {
        endpoint: endpoint.path,
        resolvedPath,
        data: meta as T,
        binary: meta,
      };
    }

    const rawText = await readBoundedText(response, MAX_JSON_RESPONSE_BYTES);
    let parsed: unknown;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      throw new Error(
        `Unexpected non-JSON response from GET ${resolvedPath} (content-type: ${contentType || 'unknown'}).`
      );
    }

    let pagination: PaginationInfo | undefined;
    if (Array.isArray(parsed)) {
      const linkMeta = parseLinkHeader(response.headers.get('link'));
      const page = options.page ?? 1;
      const pageSize = options.pageSize ?? 25;
      pagination = {
        page,
        pageSize,
        itemCount: parsed.length,
        hasNextPage: linkMeta.nextPage !== undefined,
        ...(linkMeta.nextPage !== undefined ? { nextPage: linkMeta.nextPage } : {}),
        ...(linkMeta.lastPage !== undefined ? { lastPage: linkMeta.lastPage } : {}),
      };
    }

    this.auditLogger.record({
      endpoint: endpoint.path,
      resolvedPath,
      status: response.status,
      durationMs: Date.now() - startedAt,
      itemCount: Array.isArray(parsed) ? parsed.length : 1,
    });

    return {
      endpoint: endpoint.path,
      resolvedPath,
      data: parsed as T,
      ...(pagination ? { pagination } : {}),
    };
  }

  /**
   * Auto-paginates a collection GET endpoint up to safe bounds (`maxPages`, `maxItems`).
   * Uses parallel page prefetching whenever ConnectWise returns `Link: rel="last"` on page 1.
   */
  async getAll<T = Record<string, unknown>>(
    options: ConnectWiseGetAllOptions
  ): Promise<ConnectWiseGetAllResult<T>> {
    const startPage = Math.max(1, Math.floor(options.page ?? 1));
    const pageSize = Math.min(1000, Math.max(1, Math.floor(options.pageSize ?? 100)));
    const maxPages = Math.min(
      HARD_MAX_PAGES,
      Math.max(1, Math.floor(options.maxPages ?? DEFAULT_AUTO_MAX_PAGES))
    );
    // Respect explicit maxPages * pageSize instead of silently capping at 1,000 items
    const computedDefaultMaxItems =
      options.maxPages !== undefined
        ? Math.min(HARD_MAX_ITEMS, maxPages * pageSize)
        : DEFAULT_AUTO_MAX_ITEMS;
    const maxItems = Math.min(
      HARD_MAX_ITEMS,
      Math.max(1, Math.floor(options.maxItems ?? computedDefaultMaxItems))
    );

    const firstRes = await this.get<T[] | T>({
      ...options,
      page: startPage,
      pageSize,
    });

    const endpoint = firstRes.endpoint;
    const resolvedPath = firstRes.resolvedPath;

    if (!Array.isArray(firstRes.data)) {
      const single = firstRes.data !== null && firstRes.data !== undefined ? [firstRes.data] : [];
      return {
        endpoint,
        resolvedPath,
        data: single,
        pagination: {
          startPage,
          pagesFetched: 1,
          pageSize,
          itemCount: single.length,
          truncated: false,
          hasNextPage: false,
        },
      };
    }

    const items: T[] = [];
    let pagesFetched = 1;
    let lastHasNext = false;
    let nextPage: number | undefined;
    let lastPage = firstRes.pagination?.lastPage;
    let truncated = false;

    if (firstRes.data.length > maxItems) {
      items.push(...firstRes.data.slice(0, maxItems));
      return {
        endpoint,
        resolvedPath,
        data: items,
        pagination: {
          startPage,
          pagesFetched: 1,
          pageSize,
          itemCount: items.length,
          truncated: true,
          hasNextPage: true,
          nextPage: firstRes.pagination?.nextPage ?? startPage + 1,
          ...(lastPage !== undefined ? { lastPage } : {}),
        },
      };
    }

    items.push(...firstRes.data);

    const firstHasNext = Boolean(firstRes.pagination?.hasNextPage) && firstRes.data.length >= pageSize;
    if (!firstHasNext) {
      return {
        endpoint,
        resolvedPath,
        data: items,
        pagination: {
          startPage,
          pagesFetched: 1,
          pageSize,
          itemCount: items.length,
          truncated: false,
          hasNextPage: false,
          ...(lastPage !== undefined ? { lastPage } : {}),
        },
      };
    }

    if (maxPages <= 1 || items.length >= maxItems) {
      return {
        endpoint,
        resolvedPath,
        data: items,
        pagination: {
          startPage,
          pagesFetched: 1,
          pageSize,
          itemCount: items.length,
          truncated: true,
          hasNextPage: true,
          nextPage: firstRes.pagination?.nextPage ?? startPage + 1,
          ...(lastPage !== undefined ? { lastPage } : {}),
        },
      };
    }

    // Fast path: when ConnectWise reports `lastPage` via Link header, fetch remaining pages in parallel!
    if (lastPage !== undefined && lastPage > startPage) {
      const remainingPageBudget = maxPages - 1;
      const maxPagesNeededForItems = Math.ceil((maxItems - items.length) / pageSize);
      const totalExtraAvailable = lastPage - startPage;
      const pagesToFetchCount = Math.min(
        remainingPageBudget,
        maxPagesNeededForItems,
        totalExtraAvailable
      );

      const pageNums: number[] = [];
      for (let i = 1; i <= pagesToFetchCount; i += 1) {
        pageNums.push(startPage + i);
      }

      const parallelResults = await Promise.all(
        pageNums.map((p) => this.get<T[]>({ ...options, page: p, pageSize }))
      );

      pagesFetched += parallelResults.length;
      for (let idx = 0; idx < parallelResults.length; idx += 1) {
        const pageRes = parallelResults[idx]!;
        const rows = Array.isArray(pageRes.data) ? pageRes.data : [];
        const remaining = maxItems - items.length;
        if (rows.length > remaining) {
          items.push(...rows.slice(0, remaining));
          truncated = true;
          lastHasNext = true;
          nextPage = pageNums[idx]! + 1;
          break;
        }
        items.push(...rows);
      }

      const lastFetchedPage = pageNums[pageNums.length - 1] ?? startPage;
      if (!truncated && lastFetchedPage < lastPage) {
        truncated = true;
        lastHasNext = true;
        nextPage = lastFetchedPage + 1;
      }

      return {
        endpoint,
        resolvedPath,
        data: items,
        pagination: {
          startPage,
          pagesFetched,
          pageSize,
          itemCount: items.length,
          truncated,
          hasNextPage: lastHasNext,
          ...(nextPage !== undefined ? { nextPage } : {}),
          ...(lastPage !== undefined ? { lastPage } : {}),
        },
      };
    }

    // Sequential fallback when upstream omits `rel="last"`
    let currentPage = firstRes.pagination?.nextPage ?? startPage + 1;
    while (pagesFetched < maxPages && items.length < maxItems) {
      const res = await this.get<T[] | T>({
        ...options,
        page: currentPage,
        pageSize,
      });

      pagesFetched += 1;

      if (!Array.isArray(res.data)) {
        if (res.data !== null && res.data !== undefined) {
          items.push(res.data);
        }
        lastHasNext = false;
        nextPage = undefined;
        break;
      }

      const remaining = maxItems - items.length;
      if (res.data.length > remaining) {
        items.push(...res.data.slice(0, remaining));
        truncated = true;
        lastHasNext = true;
        nextPage = res.pagination?.nextPage ?? currentPage + 1;
        lastPage = res.pagination?.lastPage;
        break;
      }

      items.push(...res.data);
      lastPage = res.pagination?.lastPage;

      const linkIndicatesNext = Boolean(res.pagination?.hasNextPage);
      const reachedEnd = res.data.length < pageSize;

      if (!linkIndicatesNext || reachedEnd) {
        lastHasNext = false;
        nextPage = undefined;
        break;
      }

      nextPage = res.pagination?.nextPage ?? currentPage + 1;
      lastHasNext = true;

      if (pagesFetched >= maxPages || items.length >= maxItems) {
        truncated = true;
        break;
      }

      currentPage = nextPage;
    }

    return {
      endpoint,
      resolvedPath,
      data: items,
      pagination: {
        startPage,
        pagesFetched,
        pageSize,
        itemCount: items.length,
        truncated,
        hasNextPage: lastHasNext,
        ...(nextPage !== undefined ? { nextPage } : {}),
        ...(lastPage !== undefined ? { lastPage } : {}),
      },
    };
  }

  /**
   * Cached wrapper for lookup queries (boards, active members, report lists, etc.).
   * Automatically scopes cache keys by active profile so tenants never cross-contaminate.
   * When `persistentTtlMs` is provided and an L2 SQLite store is attached, lookup metadata
   * persists safely across cold starts and CLI runs to save API quota and cut latency.
   */
  async getCached<T>(
    cacheKey: string,
    loader: () => Promise<T>,
    options?: { ttlMs?: number; persistentTtlMs?: number; bypassCache?: boolean }
  ): Promise<{ value: T; cached: boolean; l2Hit?: boolean }> {
    const startedAt = Date.now();
    const profile = this.getActiveProfileInfo().profile || 'default';
    const scopedKey = cacheKey.startsWith(`p:${profile}:`) ? cacheKey : `p:${profile}:${cacheKey}`;
    let l2Hit = false;

    const wrappedLoader = async (): Promise<T> => {
      if (
        !options?.bypassCache &&
        options?.persistentTtlMs &&
        options.persistentTtlMs > 0 &&
        this.persistentStore
      ) {
        const persisted = this.persistentStore.getCacheEntry<T>(profile, scopedKey);
        if (persisted !== undefined) {
          this.metrics.l2CacheHits += 1;
          l2Hit = true;
          return persisted;
        }
      }
      const fresh = await loader();
      if (options?.persistentTtlMs && options.persistentTtlMs > 0 && this.persistentStore) {
        this.persistentStore.setCacheEntry(profile, scopedKey, fresh, options.persistentTtlMs);
      }
      return fresh;
    };

    const res = await this.cache.getOrSet(scopedKey, wrappedLoader, options);
    if (res.cached || l2Hit) {
      this.auditLogger.record({
        endpoint: cacheKey,
        resolvedPath: cacheKey,
        status: 200,
        durationMs: Date.now() - startedAt,
        cached: true,
      });
    }
    return { value: res.value, cached: res.cached || l2Hit, ...(l2Hit ? { l2Hit: true } : {}) };
  }

  /**
   * Calls a ConnectWise `/count` GET endpoint and returns the numeric count.
   * Automatically appends `/count` if the caller passed the collection path (e.g. `/service/tickets`).
   */
  async count(
    options: Omit<ConnectWiseGetOptions, 'orderBy' | 'fields' | 'page' | 'pageSize' | 'pageId'>
  ): Promise<{ endpoint: string; resolvedPath: string; count: number }> {
    const normalizedPath = options.path.trim().replace(/\/+$/, '');
    const countPath = normalizedPath.endsWith('/count')
      ? normalizedPath
      : `${normalizedPath}/count`;

    const res = await this.get<{ count?: number }>({
      path: countPath,
      pathParams: options.pathParams,
      conditions: options.conditions,
      childConditions: options.childConditions,
      customFieldConditions: options.customFieldConditions,
      extraQueryParams: options.extraQueryParams,
      cacheTtlMs: options.cacheTtlMs,
    });

    const countVal = typeof res.data?.count === 'number' ? res.data.count : 0;
    return {
      endpoint: res.endpoint,
      resolvedPath: res.resolvedPath,
      count: countVal,
    };
  }

  /**
   * Safely downloads a bounded UTF-8 text preview for an allowlisted document ID
   * via strictly GET `/system/documents/{id}/download`. Streams chunks and cancels
   * immediately once `maxBytes + 1` or a NUL byte is encountered (never buffers huge files).
   */
  async getDocumentTextPreview(
    documentId: number,
    maxBytes = 65_536
  ): Promise<{
    resolvedPath: string;
    contentType: string;
    byteLength: number;
    truncated: boolean;
    text: string;
    securityNotice?: string;
  }> {
    const startedAt = Date.now();
    const { endpoint, resolvedPath } = this.catalog.resolveAllowedPath(
      '/system/documents/{id}/download',
      { id: documentId }
    );
    const config = this.getConfig();
    const url = `${config.baseUrl}${resolvedPath}`;
    this.assertUrlWithinBase(url, config);
    const headers = this.getAuthHeaders(config, '*/*');

    const response = await this.fetchGetWithRetry(url, headers, config);
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Refusing HTTP ${response.status} redirect on document download #${documentId}.`);
    }
    if (!response.ok) {
      const bodyText = await safeReadText(response, 1000);
      const formattedErr = formatHttpError(response.status, resolvedPath, bodyText, config);
      this.auditLogger.record({
        endpoint: endpoint.path,
        resolvedPath,
        status: response.status,
        durationMs: Date.now() - startedAt,
        error: formattedErr,
      });
      throw new Error(formattedErr);
    }

    const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
    const dispFilename = extractDispositionFilename(response.headers.get('content-disposition'));
    if (isSensitiveDocumentFilename(dispFilename)) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `Document #${documentId} ("${dispFilename}") matches a sensitive key/credential filename pattern and is blocked from text preview.`
      );
    }
    const contentLengthHeader = response.headers.get('content-length');
    const declaredLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : NaN;

    const { buffer, truncated, hasNul } = await readBoundedBytesStream(response, maxBytes);

    if (hasNul) {
      this.auditLogger.record({
        endpoint: endpoint.path,
        resolvedPath,
        status: response.status,
        durationMs: Date.now() - startedAt,
      });
      throw new Error(
        `Document #${documentId} appears to be binary (${contentType}); text preview is only available for plain-text documents.`
      );
    }

    this.auditLogger.record({
      endpoint: endpoint.path,
      resolvedPath,
      status: response.status,
      durationMs: Date.now() - startedAt,
    });

    const redactedText = redactInlineSecrets(buffer.toString('utf8'));
    const { text: sanitizedText, strippedCount } = stripHiddenUnicode(redactedText);
    return {
      resolvedPath,
      contentType,
      byteLength: Number.isFinite(declaredLength) ? declaredLength : buffer.length,
      truncated,
      text: sanitizedText,
      ...(strippedCount > 0
        ? {
            securityNotice: `Stripped ${strippedCount} hidden Unicode tag, BiDi override, or terminal escape sequence(s) from untrusted document text.`,
          }
        : {}),
    };
  }

  private buildQueryParams(
    endpoint: CatalogEndpoint,
    options: ConnectWiseGetOptions
  ): URLSearchParams {
    const params = new URLSearchParams();

    const MAX_QUERY_PARAM_CHARS = 8192;
    const setBoundedParam = (name: string, raw: string | undefined): void => {
      const trimmed = raw?.trim();
      if (!trimmed) return;
      if (trimmed.length > MAX_QUERY_PARAM_CHARS) {
        throw new Error(
          `Query parameter "${name}" exceeds maximum length (${MAX_QUERY_PARAM_CHARS} characters). Narrow your filter.`
        );
      }
      params.set(name, trimmed);
    };

    if (endpoint.hasStandardQueryParams) {
      setBoundedParam('conditions', options.conditions);
      setBoundedParam('childConditions', options.childConditions);
      setBoundedParam('customFieldConditions', options.customFieldConditions);
      setBoundedParam('orderBy', options.orderBy);
      setBoundedParam('fields', options.fields);
      if (options.page !== undefined) {
        const page = Math.max(1, Math.floor(options.page));
        params.set('page', String(page));
      }
      if (options.pageSize !== undefined) {
        const pageSize = Math.min(1000, Math.max(1, Math.floor(options.pageSize)));
        params.set('pageSize', String(pageSize));
      }
      if (options.pageId !== undefined) {
        params.set('pageId', String(Math.floor(options.pageId)));
      }
    }

    if (options.extraQueryParams) {
      const allowedExtra = new Set(endpoint.extraQueryParams.map((p) => p.name));
      for (const [k, v] of Object.entries(options.extraQueryParams)) {
        if (!allowedExtra.has(k)) {
          throw new Error(
            `Query parameter "${k}" is not declared for GET ${endpoint.path}. ` +
              `Allowed extra query parameters: ${[...allowedExtra].join(', ') || 'none'}.`
          );
        }
        params.set(k, String(v));
      }
    }

    return params;
  }

  private async fetchGetWithRetry(
    url: string,
    headers: Record<string, string>,
    config: ConnectWiseConfig
  ): Promise<Response> {
    const reqStart = Date.now();
    this.metrics.totalRequests += 1;
    let lastError: unknown;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      // Honor shared 429 cooldown window BEFORE claiming a concurrency slot.
      // If upstream issued a long lockout (e.g. CloudFront Retry-After: 30s), fail fast
      // without firing extra requests that would extend the rate-limit penalty window.
      const cooldownWait = this.rateLimitUntilMs - Date.now();
      if (cooldownWait > MAX_RETRYABLE_COOLDOWN_MS) {
        this.metrics.failedRequests += 1;
        throw new Error(
          `ConnectWise API rate limit active (HTTP 429). Please retry in ~${Math.ceil(cooldownWait / 1000)} seconds.`
        );
      }
      if (cooldownWait > 0) {
        await sleep(cooldownWait);
      }

      // Smooth token-bucket pacing prevents bursts from tripping CloudFront WAF 429 limits
      await this.pacer.acquire();

      let retryDelayMs: number | undefined;
      try {
        // Hold concurrency slot ONLY during active HTTP I/O — release before any retry sleep!
        const response = await this.limiter.run(() =>
          // HARDCODED HTTP GET + redirect: 'manual' — no mutation or off-origin redirect possible.
          this.fetchImpl(url, {
            method: 'GET',
            headers,
            redirect: 'manual',
            signal: AbortSignal.timeout(config.timeoutMs),
          })
        );

        let longRateLimit = false;
        if (response.status === 429) {
          this.metrics.rateLimit429Count += 1;
          const retryAfter = parseRetryAfterMs(response.headers.get('retry-after')) ?? 1000;
          this.rateLimitUntilMs = Math.max(
            this.rateLimitUntilMs,
            Date.now() + Math.min(retryAfter, 60_000)
          );
          if (retryAfter > MAX_RETRYABLE_COOLDOWN_MS) {
            longRateLimit = true;
          }
        }

        if (RETRYABLE_STATUS.has(response.status) && !longRateLimit && attempt < MAX_RETRIES) {
          this.metrics.retries += 1;
          const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'));
          const baseDelay = retryAfter ?? 500 * Math.pow(2, attempt);
          retryDelayMs = Math.min(
            Math.round(baseDelay * (0.75 + Math.random() * 0.5)),
            MAX_RETRYABLE_COOLDOWN_MS
          );
          await response.body?.cancel().catch(() => {});
        } else {
          const elapsed = Date.now() - reqStart;
          this.metrics.totalLatencyMs += elapsed;
          if (elapsed > this.metrics.maxLatencyMs) this.metrics.maxLatencyMs = elapsed;
          if (response.ok) this.metrics.successfulRequests += 1;
          else this.metrics.failedRequests += 1;
          return response;
        }
      } catch (err: unknown) {
        lastError = err;
        const isAbort =
          err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        if (attempt < MAX_RETRIES && !isAbort) {
          this.metrics.retries += 1;
          retryDelayMs = Math.round(400 * Math.pow(2, attempt) * (0.75 + Math.random() * 0.5));
        } else {
          const elapsed = Date.now() - reqStart;
          this.metrics.totalLatencyMs += elapsed;
          if (elapsed > this.metrics.maxLatencyMs) this.metrics.maxLatencyMs = elapsed;
          this.metrics.failedRequests += 1;
          const message = err instanceof Error ? err.message : String(err);
          throw new Error(
            redactSecrets(`Network error calling ConnectWise GET: ${message}`, config)
          );
        }
      }

      if (retryDelayMs !== undefined) {
        await sleep(retryDelayMs);
      }
    }

    this.metrics.failedRequests += 1;
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(redactSecrets(`ConnectWise GET failed after retries: ${message}`, config));
  }
}

export function parseLinkHeader(header: string | null): {
  nextPage?: number;
  lastPage?: number;
} {
  if (!header) return {};
  const result: { nextPage?: number; lastPage?: number } = {};

  for (const part of header.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="([^"]+)"/i.exec(part.trim());
    if (!match) continue;
    const [, linkUrl, rel] = match;
    if (!linkUrl || !rel) continue;
    try {
      const u = new URL(linkUrl);
      const pageParam = u.searchParams.get('page');
      if (!pageParam) continue;
      const pageNum = Number.parseInt(pageParam, 10);
      if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > 100_000) continue;
      if (rel === 'next') result.nextPage = pageNum;
      if (rel === 'last') result.lastPage = pageNum;
    } catch {
      // Ignore malformed link header entries
    }
  }

  return result;
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number.parseFloat(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(header);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

async function readBoundedBytesStream(
  response: Response,
  maxBytes: number
): Promise<{ buffer: Buffer; truncated: boolean; hasNul: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = Buffer.from(await response.arrayBuffer());
    const slice = buf.subarray(0, Math.min(buf.length, maxBytes));
    return { buffer: slice, truncated: buf.length > maxBytes, hasNul: slice.includes(0) };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  let hasNul = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = maxBytes - total;
      if (remaining <= 0) {
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }

      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      if (slice.includes(0)) {
        hasNul = true;
        await reader.cancel().catch(() => {});
        break;
      }

      chunks.push(slice);
      total += slice.byteLength;

      if (value.byteLength > remaining) {
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }

  return {
    buffer: Buffer.concat(chunks, total),
    truncated,
    hasNul,
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `Response body (${declared} bytes) exceeded safe limit (${maxBytes} bytes). Add \`fields\` or narrow \`pageSize\`.`
      );
    }
  }
  const { buffer, truncated } = await readBoundedBytesStream(response, maxBytes);
  if (truncated) {
    throw new Error(
      `Response body exceeded safe limit (${maxBytes} bytes). Add \`fields\` or narrow \`pageSize\`.`
    );
  }
  return buffer.toString('utf8');
}

async function safeReadText(response: Response, maxChars: number): Promise<string> {
  try {
    const { buffer, truncated } = await readBoundedBytesStream(response, maxChars * 4);
    const text = buffer.toString('utf8');
    return text.length > maxChars || truncated ? `${text.slice(0, maxChars)}…` : text;
  } catch {
    return '';
  }
}

const SENSITIVE_FILENAME_PATTERNS: readonly RegExp[] = [
  /\.env(?:\.[^/]+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|kdbx|ppk|ovpn|der|crt\.key)$/i,
  /(?:^|\/)(?:id_rsa|id_dsa|id_ecdsa|id_ed25519|authorized_keys|known_hosts|\.?netrc|\.?npmrc|\.?pypirc|shadow|passwd)(?:\.[^/]+)?$/i,
  /(?:^|[/._-])(?:secrets?|credentials?|passwords?|keychain|vault|private[_-]?key)(?:\.[^/]+)?$/i,
];

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function extractDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  // Prefer RFC 5987 filename*=UTF-8''... over plain filename="..."
  const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;\r\n]+)/i.exec(header);
  if (starMatch?.[1]) {
    const cleaned = starMatch[1].trim().replace(/^["']|["']$/g, '');
    return safeDecodeUriComponent(cleaned);
  }
  const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(header);
  if (plainMatch?.[1]) {
    return safeDecodeUriComponent(plainMatch[1].trim());
  }
  return undefined;
}

/**
 * Returns true if a document filename looks like a credential, private key, or `.env` file
 * that should never be previewed into LLM context. Decodes percent-encoding first to block
 * RFC 5987 smuggling like `prod%2Eenv%2Etxt`.
 */
export function isSensitiveDocumentFilename(fileName: string | undefined): boolean {
  if (!fileName) return false;
  const decoded = safeDecodeUriComponent(fileName);
  const base = decoded.replace(/\\/g, '/').split('/').pop()?.trim() ?? '';
  if (!base) return false;
  return SENSITIVE_FILENAME_PATTERNS.some((re) => re.test(base));
}

export function redactInlineSecrets(text: string): string {
  return text
    .replace(
      /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g,
      '[REDACTED PRIVATE KEY]'
    )
    .replace(/(Authorization:\s*(?:Bearer|Basic)\s+)[^\s\r\n"']+/gi, '$1[REDACTED]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED AWS KEY]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{22,})\b/g, '[REDACTED GITHUB TOKEN]')
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[REDACTED SLACK TOKEN]')
    .replace(/\b[sr]k_(?:live|test)_[0-9A-Za-z]{20,}\b/g, '[REDACTED STRIPE KEY]')
    .replace(/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/g, '[REDACTED API KEY]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED JWT]')
    .replace(
      /((?:["']?)(?:api[_-]?key|apikey|private[_-]?key|privatekey|client[_-]?secret|clientsecret|access[_-]?token|accesstoken|refresh[_-]?token|refreshtoken|sharedaccesskey|accountkey|connection[_-]?string|password|passwd|pwd|secret|token)(?:["']?)\s*[:=]\s*["']?)[^\s"'\r\n;,}]{6,}/gi,
      '$1[REDACTED]'
    );
}

function formatHttpError(
  status: number,
  resolvedPath: string,
  bodyText: string,
  config: ConnectWiseConfig
): string {
  let detail = bodyText.trim();
  try {
    const parsed = JSON.parse(bodyText) as {
      code?: string;
      message?: string;
      errors?: Array<{ message?: string; field?: string }>;
    };
    const parts: string[] = [];
    if (parsed.code) parts.push(parsed.code);
    if (parsed.message) parts.push(parsed.message);
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      parts.push(
        parsed.errors
          .map((e) => (e.field ? `${e.field}: ${e.message}` : e.message))
          .filter(Boolean)
          .join('; ')
      );
    }
    if (parts.length > 0) detail = parts.join(' - ');
  } catch {
    // Keep raw text detail
  }

  let hint = '';
  if (status === 401) {
    hint =
      ' Check Company ID, API Public/Private Keys, and Client ID (`npm run credentials -- test`).';
  } else if (status === 403) {
    hint =
      ' Your ConnectWise API Member Security Role may not have Inquire/Read permission for this module.';
  } else if (status === 400) {
    hint =
      ' Check `conditions`, `orderBy`, or `fields` syntax (use cw_describe_endpoint to verify exact field names).';
  }

  return redactSecrets(
    `ConnectWise API HTTP ${status} on GET ${resolvedPath}${detail ? `: ${detail}` : ''}.${hint}`,
    config
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
