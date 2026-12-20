import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TtlCache } from '../src/api/cache.js';
import { ConnectWiseReadOnlyClient, redactInlineSecrets } from '../src/api/client.js';
import { cwDate, joinConditions } from '../src/api/conditions.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import { patchCodexTomlConfig } from '../src/cli/install-client.js';
import { normalizeBaseUrl, redactSecrets, type ConnectWiseConfig } from '../src/config/credentials.js';
import { LocalInsightsStore } from '../src/storage/snapshots.js';
import { tokenizeProduct } from '../src/tools/reconciliation.js';
import { createConnectWiseMcpServer } from '../src/tools/register.js';
import { serializeRowsToCsv, serializeRowsToMarkdown } from '../src/tools/utilities.js';
import { startHttpMcpServer } from '../src/transport/http.js';

const MOCK_CONFIG: ConnectWiseConfig = {
  baseUrl: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0',
  companyId: 'demo',
  publicKey: 'pub1234secret',
  privateKey: 'priv5678secret',
  clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  apiVersion: '2026.4',
  timeoutMs: 5000,
  profile: 'default',
  source: 'env',
};

function parseToolText(res: Awaited<ReturnType<Client['callTool']>>): any {
  const first = (res.content as Array<{ text: string }>)[0]!;
  return JSON.parse(first.text);
}

describe('v3.6.0 — Security hardening, performance upgrades & flagship MSP BI scorecards', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('blocks percent-encoded path traversal, sensitive/side-effecting GET endpoints, redirects, XSS dates, condition breakouts, and CSV/Markdown/TOML injection', async () => {
    const catalog = ConnectWiseCatalog.loadDefault();

    // 1. Percent-encoded path traversal & control chars blocked
    expect(() => catalog.resolveAllowedPath('/system/reports/%2e%2e/members')).toThrow(
      /Invalid endpoint path/i
    );
    expect(() =>
      catalog.resolveAllowedPath('/system/reports/{reportName}/columns', { reportName: '%2e%2e' })
    ).toThrow(/not allowed/i);
    expect(() =>
      catalog.resolveAllowedPath('/service/tickets/{id}', { id: 'abc' })
    ).toThrow(/Invalid integer pathParam/i);

    // 2. Side-effecting GET triggers & sensitive credential/SSO endpoints blocked
    expect(() => catalog.resolveAllowedPath('/system/quoteLinkSetup/testConnection')).toThrow(
      /blocked by read-only security policy/i
    );
    expect(() => catalog.resolveAllowedPath('/system/ssoConfigurations')).toThrow(
      /blocked by read-only security policy/i
    );
    expect(() => catalog.resolveAllowedPath('/system/office365/emailSetups')).toThrow(
      /blocked by read-only security policy/i
    );

    // 3. Strict ISO-8601 cwDate rejects RFC 2822 comment XSS
    expect(() => cwDate('Mon, 01 Dec 2026 00:00:00 GMT (<img onerror=alert(1)>)')).toThrow(
      /Invalid date/i
    );
    expect(cwDate('2026-12-01')).toBe('[2026-12-01T00:00:00Z]');

    // 4. Balanced parenthesis guard prevents extraConditions filter breakout
    expect(() => joinConditions(['closedFlag=false'], 'id=1) or (closedFlag=true')).toThrow(
      /unbalanced closing parenthesis/i
    );
    expect(() => joinConditions(['closedFlag=false'], 'summary="unterminated')).toThrow(
      /unclosed/i
    );

    // 5. CSV formula injection guard catches -, whitespace+formula, preserves negative numbers
    const csv = serializeRowsToCsv(
      [
        { a: '-cmd|calc', b: '  =1+1', c: '-42.50', d: '@SUM(A1)' },
      ],
      ['a', 'b', 'c', 'd']
    );
    expect(csv).toContain(`'-cmd|calc`);
    expect(csv).toContain(`'  =1+1`);
    expect(csv).toContain(',-42.50,');
    expect(csv).toContain(`'@SUM(A1)`);

    // 6. Markdown escaping strips title newlines & escapes HTML
    const md = serializeRowsToMarkdown([{ x: '<script>x</script>' }], ['x'], 'Title\n<script>');
    expect(md).not.toContain('<script>');
    expect(md).toContain('&lt;script&gt;');

    // 7. TOML escaping neutralizes newline injection & URL rejects embedded credentials
    const toml = patchCodexTomlConfig(null, 'cw', {
      command: '/usr/bin/node',
      args: ['dist/index.js'],
      env: { CONNECTWISE_PROFILE: 'prod\n[evil]' },
    });
    expect(toml).toContain('CONNECTWISE_PROFILE = "prod\\n[evil]"');
    expect(() => normalizeBaseUrl('https://user:pass@api-na.myconnectwise.net')).toThrow(
      /embedded credentials/i
    );

    // 8. Secret redaction covers URL-encoded secrets, Bearer tokens, and inline private keys
    expect(redactSecrets('Authorization: Bearer supersecret123', MOCK_CONFIG)).toBe(
      'Authorization: Bearer [REDACTED]'
    );
    expect(redactInlineSecrets('password=MySecretPassword123')).toContain('[REDACTED]');

    // 9. Prototype-key safety in product tokenizer
    expect(() => tokenizeProduct('constructor toString valueOf hasOwnProperty')).not.toThrow();

    // 10. HTTP 3xx redirects are rejected (`redirect: 'manual'`)
    const redirectFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      return new Response('', {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      });
    });
    const client = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: redirectFetch as unknown as typeof fetch,
    });
    await expect(client.get({ path: '/system/info' })).rejects.toThrow(/redirect/i);
  });

  it('prevents cross-tenant cache poisoning via TtlCache generation guard and hardens Streamable HTTP DNS rebinding & malformed requests', async () => {
    // 1. TtlCache generation guard: in-flight loader started before clear() must NOT write into cleared cache
    const cache = new TtlCache({ defaultTtlMs: 60_000 });
    let resolveSlow!: (v: string) => void;
    const slowPromise = cache.getOrSet(
      'k',
      () => new Promise<string>((r) => { resolveSlow = r; })
    );
    cache.clear(); // Simulates switchProfile()
    resolveSlow('tenant-A-data');
    await slowPromise;
    expect(cache.get('k')).toBeUndefined();

    // 2. Streamable HTTP server DNS rebinding guard, minimal /health, and shared SQLite store
    const catalog = ConnectWiseCatalog.loadDefault();
    const apiClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    const sharedStore = new LocalInsightsStore(':memory:');
    const running = await startHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      noAuth: true,
      catalog,
      client: apiClient,
      store: sharedStore,
      quiet: true,
    });
    cleanups.push(async () => {
      await running.close();
      sharedStore.close();
    });

    // Valid loopback health check succeeds with minimal non-sensitive payload
    const healthRes = await fetch(running.healthUrl);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    expect(healthJson.status).toBe('ok');
    expect(healthJson.toolCount).toBeUndefined();

    // Cross-origin browser request (DNS rebinding / CSRF) blocked with 403
    const evilOriginRes = await fetch(running.url, {
      method: 'POST',
      headers: {
        origin: 'http://evil-rebind.example:3333',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(evilOriginRes.status).toBe(403);
  });

  it('accelerates multi-page getAll() via parallel lastPage fetching and executes Portfolio Profitability Matrix + Service Scorecard strictly via GET', async () => {
    const methods: string[] = [];
    const requestedUrls: string[] = [];
    const today = new Date().toISOString().slice(0, 10);

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      methods.push(init?.method ?? 'GET');
      requestedUrls.push(url);

      // Parallel lastPage pagination check on /company/companies
      if (url.includes('/company/companies')) {
        const u = new URL(url);
        const page = Number(u.searchParams.get('page') ?? '1');
        return new Response(
          JSON.stringify([{ id: page * 10 + 1 }, { id: page * 10 + 2 }]),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              link:
                page < 3
                  ? `<https://api-na.myconnectwise.net/v4_6_release/apis/3.0/company/companies?page=${page + 1}&pageSize=2>; rel="next", <https://api-na.myconnectwise.net/v4_6_release/apis/3.0/company/companies?page=3&pageSize=2>; rel="last"`
                  : '',
            },
          }
        );
      }

      if (url.includes('/service/boards')) {
        return new Response(
          JSON.stringify([
            { id: 1, name: 'Help Desk', projectFlag: false },
            { id: 99, name: 'Centralized Services Alerts', projectFlag: false },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/system/members')) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              identifier: 'amorgan',
              firstName: 'Alex',
              lastName: 'Smith',
              dailyCapacity: 8,
              hourlyCost: 50,
              licenseClass: 'F',
              defaultDepartment: { name: 'Service' },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/finance/agreements/101/additions')) {
        return new Response(
          JSON.stringify([{ id: 1, extPrice: 2000, extCost: 400, billCustomer: 'Billable' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/finance/agreements/102/additions')) {
        return new Response(
          JSON.stringify([{ id: 2, extPrice: 500, extCost: 200, billCustomer: 'Billable' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/finance/agreements')) {
        return new Response(
          JSON.stringify([
            { id: 101, name: 'Star Managed Plan', company: { id: 10, name: 'Acme' }, type: { name: 'Managed' }, billAmount: 0 },
            { id: 102, name: 'Bleeding Plan', company: { id: 20, name: 'Beta' }, type: { name: 'Managed' }, billAmount: 0 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/time/entries')) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              agreement: { id: 101 },
              member: { identifier: 'amorgan' },
              timeStart: `${today}T10:00:00Z`,
              actualHours: 4,
              billableOption: 'Billable',
              notes: 'Resolved network routing issue',
              _info: { dateEntered: `${today}T11:00:00Z` },
            },
            {
              id: 2,
              agreement: { id: 102 },
              member: { identifier: 'amorgan' },
              timeStart: `${today}T14:00:00Z`,
              actualHours: 12,
              billableOption: 'Billable',
              notes: 'Emergency server recovery',
              _info: { dateEntered: `${today}T16:00:00Z` },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/service/tickets')) {
        return new Response(
          JSON.stringify([
            {
              id: 501,
              board: { name: 'Help Desk' },
              owner: { identifier: 'amorgan' },
              closedFlag: true,
              closedDate: `${today}T12:00:00Z`,
              isInSla: true,
              respondMinutes: 10,
              resolveMinutes: 45,
              actualHours: 0.75,
              budgetHours: 2,
              _info: { dateEntered: `${today}T11:15:00Z` },
            },
            {
              id: 502,
              board: { name: 'Help Desk' },
              owner: { identifier: 'amorgan' },
              closedFlag: true,
              closedDate: `${today}T18:00:00Z`,
              isInSla: true,
              respondMinutes: 20,
              resolveMinutes: 300,
              actualHours: 2,
              _info: { dateEntered: `${today}T13:00:00Z` },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const catalog = ConnectWiseCatalog.loadDefault();
    const apiClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // 1. Test parallel lastPage getAll()
    const allRes = await apiClient.getAll({ path: '/company/companies', pageSize: 2, maxPages: 5 });
    expect(allRes.data).toHaveLength(6);
    expect(allRes.pagination.pagesFetched).toBe(3);
    expect(allRes.pagination.truncated).toBe(false);

    // 2. Test indexed concrete path matcher speed
    const t0 = performance.now();
    for (let i = 0; i < 1000; i += 1) {
      catalog.resolveAllowedPath('/service/tickets/12345/notes');
    }
    expect(performance.now() - t0).toBeLessThan(100);

    // 3. Test Portfolio Profitability Matrix + Service Scorecard + 2 new prompts
    const store = new LocalInsightsStore(':memory:');
    const { server } = createConnectWiseMcpServer({ catalog, client: apiClient, store });
    const mcpClient = new Client({ name: 'vitest-v36', version: '3.6.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
      store.close();
    });

    const profCall = await mcpClient.callTool({
      name: 'cw_agreement_profitability_matrix',
      arguments: { dateFrom: '2026-12-01', dateTo: '2026-12-30', targetEhr: 125 },
    });
    const prof = parseToolText(profCall);
    expect((profCall.structuredContent as any)?._view).toBe('profitability_matrix');
    expect(prof.summary.agreementsEvaluated).toBe(2);
    expect(prof.summary.underwaterCount).toBe(1); // Beta: ~$500 rev - $200 cogs - $600 labor = -$300!
    expect(prof.summary.starCount).toBe(1); // Acme: ~$2000 rev - $400 cogs - $200 labor = +$1400 (70% margin, $400/h EHR)!
    expect(prof.agreements[0].companyName).toBe('Beta'); // Underwater ranked first!
    // Confirm default managed-only server-side filter skipped pure T&M Custom Rate agreements
    expect(
      requestedUrls.some((u) =>
        (new URL(u).searchParams.get('conditions') ?? '').includes('(billAmount>0 or billTime!="Billable")')
      )
    ).toBe(true);

    const scoreCall = await mcpClient.callTool({
      name: 'cw_service_scorecard',
      arguments: {
        dateFrom: '2026-12-01',
        dateTo: '2026-12-15',
        excludeBoards: ['Alerts'],
      },
    });
    const score = parseToolText(scoreCall);
    expect((scoreCall.structuredContent as any)?._view).toBe('service_scorecard');
    expect(score.summary.killRatePercent).toBe(100);
    expect(score.summary.sameDayResolutionPercent).toBe(100);
    expect(score.summary.fastTouchResolutionPercent).toBe(50);
    expect(score.summary.slaCompliancePercent).toBe(100);
    expect(score.summary.sameDayEntryHygienePercent).toBe(100);
    expect(score.technicians[0].identifier).toBe('amorgan');
    // Confirm server-side board/id not in (99) pushdown occurred!
    expect(
      requestedUrls.some((u) =>
        (new URL(u).searchParams.get('conditions') ?? '').includes('board/id not in (99)')
      )
    ).toBe(true);

    // 4. Verify 2 new prompts
    const p1 = await mcpClient.getPrompt({ name: 'portfolio-profitability-review', arguments: {} });
    expect((p1.messages[0]?.content as { text: string }).text).toContain('cw_agreement_profitability_matrix');
    const p2 = await mcpClient.getPrompt({ name: 'service-scorecard-review', arguments: {} });
    expect((p2.messages[0]?.content as { text: string }).text).toContain('cw_service_scorecard');

    expect(methods.every((m) => m === 'GET')).toBe(true);
  });

  it('fast-fails on long CloudFront 429 Retry-After without hammering upstream', async () => {
    const catalog = ConnectWiseCatalog.loadDefault();
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({ code: 'ConnectWiseApi', message: 'Too many requests. Please try again in 30 seconds.' }),
        {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '30' },
        }
      );
    };

    const client = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: mockFetch,
    });

    // First call hits 429 Retry-After: 30 and returns immediately without retrying 2x
    await expect(client.get({ path: '/system/info' })).rejects.toThrow(/429/);
    expect(fetchCalls).toBe(1);

    // Subsequent call during the 30s lockout short-circuits locally (0 extra network requests!)
    await expect(client.get({ path: '/service/boards' })).rejects.toThrow(/rate limit active/i);
    expect(fetchCalls).toBe(1);
    expect(client.getTelemetry().rateLimit429Count).toBe(1);
  });
});
