export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export interface CacheStats {
  size: number;
  hits: number;
  misses: number;
  coalesced: number;
  defaultTtlMs: number;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_MAX_ENTRIES = 200;

/**
 * Bounded in-memory TTL cache with in-flight promise coalescing so concurrent
 * cold-cache lookups share a single upstream ConnectWise API call.
 */
export class TtlCache {
  private readonly store = new Map<string, CacheEntry<unknown>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly defaultTtlMs: number;
  private readonly maxEntries: number;
  private generation = 0;
  private hits = 0;
  private misses = 0;
  private coalesced = 0;

  constructor(options?: { defaultTtlMs?: number; maxEntries?: number }) {
    const envTtl = process.env.CONNECTWISE_CACHE_TTL_MS
      ? Number.parseInt(process.env.CONNECTWISE_CACHE_TTL_MS, 10)
      : NaN;
    this.defaultTtlMs =
      options?.defaultTtlMs ??
      (Number.isFinite(envTtl) && envTtl >= 0 ? envTtl : DEFAULT_TTL_MS);
    this.maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      this.misses += 1;
      return undefined;
    }
    // Refresh insertion order for basic LRU eviction
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits += 1;
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlMs?: number): void {
    const effectiveTtl = ttlMs ?? this.defaultTtlMs;
    if (effectiveTtl <= 0) return;

    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }

    this.store.set(key, {
      value,
      expiresAt: Date.now() + effectiveTtl,
    });
  }

  async getOrSet<T>(
    key: string,
    loader: () => Promise<T>,
    options?: { ttlMs?: number; bypassCache?: boolean }
  ): Promise<{ value: T; cached: boolean }> {
    if (!options?.bypassCache) {
      const existing = this.get<T>(key);
      if (existing !== undefined) {
        return { value: existing, cached: true };
      }

      const pending = this.inflight.get(key);
      if (pending) {
        this.coalesced += 1;
        const value = (await pending) as T;
        return { value, cached: true };
      }
    }

    const startGen = this.generation;
    const promise = loader()
      .then((value) => {
        if (this.generation === startGen) {
          this.set(key, value, options?.ttlMs);
        }
        return value;
      })
      .finally(() => {
        if (this.inflight.get(key) === promise) {
          this.inflight.delete(key);
        }
      });

    if (!options?.bypassCache) {
      this.inflight.set(key, promise);
    }

    const value = await promise;
    return { value, cached: false };
  }

  clear(): void {
    this.generation += 1;
    this.store.clear();
    this.inflight.clear();
  }

  stats(): CacheStats {
    return {
      size: this.store.size,
      hits: this.hits,
      misses: this.misses,
      coalesced: this.coalesced,
      defaultTtlMs: this.defaultTtlMs,
    };
  }
}
