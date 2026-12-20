import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ReadOnlyAuditLogger } from '../src/api/audit-log.js';
import { TtlCache } from '../src/api/cache.js';
import { ConnectWiseReadOnlyClient } from '../src/api/client.js';
import { pruneResponseData } from '../src/api/prune.js';
import { ConnectWiseEntityResolver } from '../src/api/resolver.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import type { ConnectWiseConfig } from '../src/config/credentials.js';
import { countBusinessDays } from '../src/tools/analytics.js';
import { formatConnectWiseReport } from '../src/tools/domains.js';

const TEST_CONFIG: ConnectWiseConfig = {
  baseUrl: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0',
  companyId: 'demo',
  publicKey: 'pub_key_1234',
  privateKey: 'priv_secret_5678',
  clientId: '11111111-2222-3333-4444-555555555555',
  apiVersion: '2026.4',
  timeoutMs: 5000,
  profile: 'default',
  source: 'env',
};

describe('TtlCache', () => {
  it('caches values, tracks hits/misses, respects TTL, and evicts oldest entry', async () => {
    const cache = new TtlCache({ defaultTtlMs: 60_000, maxEntries: 2 });
    expect(cache.get('a')).toBeUndefined();

    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1); // refreshes 'a'
    cache.set('c', 3); // evicts 'b'

    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe(1);
    expect(cache.get('c')).toBe(3);

    cache.set('short', 'bye', 1);
    await new Promise((r) => setTimeout(r, 10));
    expect(cache.get('short')).toBeUndefined();

    const stats = cache.stats();
    expect(stats.hits).toBe(3);
    expect(stats.misses).toBe(3);
  });

  it('coalesces concurrent cold-cache getOrSet calls into one loader invocation', async () => {
    const cache = new TtlCache({ defaultTtlMs: 60_000 });
    let loaderCalls = 0;
    const loader = async () => {
      loaderCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return 'fresh-data';
    };

    const [a, b, c] = await Promise.all([
      cache.getOrSet('shared-key', loader),
      cache.getOrSet('shared-key', loader),
      cache.getOrSet('shared-key', loader),
    ]);

    expect(loaderCalls).toBe(1);
    expect(a.value).toBe('fresh-data');
    expect(b.value).toBe('fresh-data');
    expect(c.value).toBe('fresh-data');
    expect(cache.stats().coalesced).toBe(2);
  });
});

describe('pruneResponseData', () => {
  it('strips nulls, empty strings, *_href URLs inside _info, empty nested objects, and optionally _info', () => {
    const input = {
      id: 10,
      summary: 'Help',
      closedDate: null,
      notes: '',
      nestedEmpty: { a: null, b: '' },
      company: {
        id: 5,
        name: 'Acme',
        extra: null,
        _info: { company_href: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0/company/companies/5' },
      },
      _info: {
        lastUpdated: '2026-12-01T00:00:00Z',
        notes_href: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0/service/tickets/10/notes',
        tasks_href: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0/service/tickets/10/tasks',
      },
    };

    const stripped = pruneResponseData(input, { stripNulls: true, omitInfo: false });
    expect(stripped).toEqual({
      id: 10,
      summary: 'Help',
      company: { id: 5, name: 'Acme' },
      _info: { lastUpdated: '2026-12-01T00:00:00Z' },
    });

    const noInfo = pruneResponseData(input, { stripNulls: true, omitInfo: true });
    expect(noInfo).toEqual({
      id: 10,
      summary: 'Help',
      company: { id: 5, name: 'Acme' },
    });
  });
});

describe('ReadOnlyAuditLogger & getAll auto-pagination', () => {
  const catalog = ConnectWiseCatalog.loadDefault();

  it('auto-paginates across multiple pages and honors maxPages truncation cap', async () => {
    const tmpFile = path.join(os.tmpdir(), `cw-audit-test-${Date.now()}.jsonl`);
    const auditLogger = new ReadOnlyAuditLogger(tmpFile);

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const u = new URL(typeof input === 'string' ? input : input.toString());
      const page = Number(u.searchParams.get('page') ?? '1');
      const items = [
        { id: page * 10 + 1 },
        { id: page * 10 + 2 },
      ];
      const nextHeader =
        page < 4
          ? `<https://api-na.myconnectwise.net/v4_6_release/apis/3.0/service/tickets?page=${page + 1}&pageSize=2>; rel="next", <https://api-na.myconnectwise.net/v4_6_release/apis/3.0/service/tickets?page=4&pageSize=2>; rel="last"`
          : '';
      return new Response(JSON.stringify(items), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          ...(nextHeader ? { link: nextHeader } : {}),
        },
      });
    });

    const client = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => TEST_CONFIG,
      fetchImpl: fetchMock as unknown as typeof fetch,
      auditLogger,
    });

    const truncatedRes = await client.getAll<{ id: number }>({
      path: '/service/tickets',
      pageSize: 2,
      maxPages: 2,
    });
    expect(truncatedRes.data).toHaveLength(4);
    expect(truncatedRes.pagination.pagesFetched).toBe(2);
    expect(truncatedRes.pagination.truncated).toBe(true);
    expect(truncatedRes.pagination.hasNextPage).toBe(true);
    expect(truncatedRes.pagination.nextPage).toBe(3);

    const fullRes = await client.getAll<{ id: number }>({
      path: '/service/tickets',
      pageSize: 2,
      maxPages: 10,
    });
    expect(fullRes.data).toHaveLength(8);
    expect(fullRes.pagination.pagesFetched).toBe(4);
    expect(fullRes.pagination.truncated).toBe(false);
    expect(fullRes.pagination.hasNextPage).toBe(false);

    // Audit log wrote JSONL entries and contains zero secrets
    const logContent = fs.readFileSync(tmpFile, 'utf8');
    const lines = logContent.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.length).toBe(6);
    expect(lines.every((l) => l.method === 'GET' && l.status === 200)).toBe(true);
    expect(logContent).not.toContain(TEST_CONFIG.privateKey);
    expect(logContent).not.toContain(TEST_CONFIG.clientId);

    fs.rmSync(tmpFile, { force: true });
  });

  it('enforces maxConcurrent semaphore limit and records live API telemetry', async () => {
    let inFlight = 0;
    let peakInFlight = 0;

    const fetchMock = vi.fn(async () => {
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return new Response(JSON.stringify({ count: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => TEST_CONFIG,
      fetchImpl: fetchMock as unknown as typeof fetch,
      maxConcurrent: 2,
    });

    await Promise.all(
      Array.from({ length: 6 }, () => client.count({ path: '/service/tickets' }))
    );

    expect(peakInFlight).toBeLessThanOrEqual(2);
    const telemetry = client.getTelemetry();
    expect(telemetry.totalRequests).toBe(6);
    expect(telemetry.successfulRequests).toBe(6);
    expect(telemetry.failedRequests).toBe(0);
    expect(telemetry.maxConcurrent).toBe(2);
    expect(telemetry.avgLatencyMs).toBeGreaterThanOrEqual(10);
  });
});

describe('ConnectWiseEntityResolver & helpers', () => {
  const catalog = ConnectWiseCatalog.loadDefault();

  it('caches boards/members and resolves partial names cleanly while catching ambiguity', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/service/boards')) {
        return new Response(
          JSON.stringify([
            { id: 1, name: 'Help Desk', projectFlag: false },
            { id: 2, name: 'Network Operations', projectFlag: false },
            { id: 3, name: 'Help Desk - VIP', projectFlag: false },
            { id: 4, name: 'Implementations', projectFlag: true },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/system/members')) {
        return new Response(
          JSON.stringify([
            { id: 10, identifier: 'amorgan', firstName: 'Alex', lastName: 'Smith', dailyCapacity: 8 },
            { id: 11, identifier: 'jdoe', firstName: 'Jane', lastName: 'Doe', dailyCapacity: 8 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => TEST_CONFIG,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const resolver = new ConnectWiseEntityResolver(client);

    const exactBoard = await resolver.resolveBoard({ boardName: 'Help Desk', projectFlag: false });
    expect(exactBoard.id).toBe(1);

    const partialBoard = await resolver.resolveBoard({ boardName: 'Network', projectFlag: false });
    expect(partialBoard.id).toBe(2);

    // Second call used cache — only 1 fetch for /service/boards
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(
      resolver.resolveBoard({ boardName: 'Help', projectFlag: false })
    ).rejects.toThrow(/Multiple boards match/i);

    const mem = await resolver.resolveMember({ memberSearch: 'Alex' });
    expect(mem.identifier).toBe('amorgan');
  });

  it('counts business days and zips ConnectWise report data cleanly', () => {
    // Mon 2026-12-07 through Sun 2026-12-13 = 5 weekdays
    expect(countBusinessDays('2026-12-07', '2026-12-13')).toBe(5);
    // Single Saturday = 0 weekdays
    expect(countBusinessDays('2026-12-05', '2026-12-05')).toBe(0);

    const formatted = formatConnectWiseReport('Service', {
      column_definitions: [{ TicketNbr: { type: 'Numeric' } }, { Company_Name: { type: 'Text' } }],
      row_values: [
        [1001, 'Acme Corp'],
        [1002, ''],
      ],
    });
    expect(formatted).toEqual({
      reportName: 'Service',
      columns: ['TicketNbr', 'Company_Name'],
      rowCount: 2,
      rows: [{ TicketNbr: 1001, Company_Name: 'Acme Corp' }, { TicketNbr: 1002 }],
    });
  });
});
