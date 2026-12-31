import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectWiseReadOnlyClient, TokenBucketPacer } from '../src/api/client.js';
import { ConnectWiseEntityResolver } from '../src/api/resolver.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import {
  buildWebhookBody,
  detectWebhookProvider,
  sendDigestWebhook,
  validateWebhookUrl,
} from '../src/cli/webhook.js';
import type { ConnectWiseConfig } from '../src/config/credentials.js';
import { LocalInsightsStore } from '../src/storage/snapshots.js';
import { parseVendorCsv } from '../src/tools/reconciliation.js';
import { createConnectWiseMcpServer } from '../src/tools/register.js';

const MOCK_CONFIG: ConnectWiseConfig = {
  baseUrl: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0',
  companyId: 'demo',
  publicKey: 'pub_v4',
  privateKey: 'priv_v4',
  clientId: '11111111-2222-3333-4444-555555555555',
  apiVersion: '2026.4',
  timeoutMs: 5000,
  profile: 'default',
  source: 'env',
};

function parseToolText(res: Awaited<ReturnType<Client['callTool']>>): any {
  const first = (res.content as Array<{ text: string }>)[0]!;
  return JSON.parse(first.text);
}

describe('v4.0.0 — Audits, L2 SQLite Cache, Token-Bucket Pacer, Multi-Vendor Recon, Anomalies, Webhooks & MCP Protocol', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('persists resolver metadata in SQLite L2 cache across cold starts and paces bursts smoothly via TokenBucketPacer', async () => {
    const store = new LocalInsightsStore(':memory:');
    cleanups.push(() => store.close());

    const catalog = ConnectWiseCatalog.loadDefault();
    let apiCalls = 0;
    const mockFetch: typeof fetch = async () => {
      apiCalls += 1;
      return new Response(
        JSON.stringify([{ id: 1, name: 'Help Desk', projectFlag: false, inactiveFlag: false }]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    // Cold client #1 populates L2 cache
    const client1 = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: mockFetch,
      persistentStore: store,
    });
    const r1 = new ConnectWiseEntityResolver(client1);
    const boards1 = await r1.getActiveBoards();
    expect(boards1).toHaveLength(1);
    expect(apiCalls).toBe(1);
    expect(store.getStats().l2CacheEntries).toBeGreaterThanOrEqual(1);

    // Cold client #2 (empty L1 memory) hits L2 SQLite cache with ZERO network calls!
    const client2 = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: mockFetch,
      persistentStore: store,
    });
    const r2 = new ConnectWiseEntityResolver(client2);
    const boards2 = await r2.getActiveBoards();
    expect(boards2[0]?.name).toBe('Help Desk');
    expect(apiCalls).toBe(1);
    expect(client2.getTelemetry().l2CacheHits).toBe(1);

    // Clearing caches flushes both L1 and L2
    const cleared = client2.clearAllCaches();
    expect(cleared.l2ClearedCount).toBeGreaterThanOrEqual(1);
    expect(store.getStats().l2CacheEntries).toBe(0);

    // TokenBucketPacer: burst capacity granted immediately, next token incurs smooth wait
    const pacer = new TokenBucketPacer(1200, 2); // 20 tokens/sec -> 50ms per token after 2-token burst
    const t0 = Date.now();
    await pacer.acquire();
    await pacer.acquire();
    expect(pacer.totalWaitMs).toBe(0);
    await pacer.acquire();
    expect(pacer.totalWaitMs).toBeGreaterThanOrEqual(30);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
  });

  it('validates webhook URLs against SSRF/ConnectWise targets and formats Slack, Teams & Discord alerts', async () => {
    // Reject insecure or internal/ConnectWise targets
    expect(() => validateWebhookUrl(['http://hooks.slack.com', 'services', 'T', 'B', 'X'].join('/'))).toThrow(/HTTPS/i);
    expect(() => validateWebhookUrl('https://127.0.0.1/hook')).toThrow(/private\/loopback/i);
    expect(() => validateWebhookUrl('https://169.254.169.254/latest/meta-data')).toThrow(
      /private\/loopback/i
    );
    expect(() => validateWebhookUrl('https://10.0.0.5/hook')).toThrow(/private\/loopback/i);
    expect(() => validateWebhookUrl('https://localhost/hook')).toThrow(/private\/loopback/i);
    expect(() => validateWebhookUrl('https://user:pass@hooks.slack.com/x')).toThrow(/credentials/i);
    expect(() =>
      validateWebhookUrl('https://api-na.myconnectwise.net/v4_6_release/apis/3.0/service/tickets')
    ).toThrow(/ConnectWise/i);

    const sample = {
      title: 'Morning Ops Digest',
      subtitle: '2026-12-19 · default',
      fields: [{ label: 'Open Tickets', value: '42' }],
      anomalies: [{ severity: 'critical' as const, metric: 'SLA %', message: 'Dropped to 78%' }],
    };

    const fakeSlackHook = ['https://hooks.slack.com', 'services', 'T00', 'B00', 'XXX'].join('/');
    const fakeDiscordHook = ['https://discord.com', 'api/webhooks', '123', 'abc'].join('/');

    const slackUrl = validateWebhookUrl(fakeSlackHook);
    expect(detectWebhookProvider(slackUrl)).toBe('slack');
    const slackBody = buildWebhookBody('slack', sample);
    expect(Array.isArray(slackBody.blocks)).toBe(true);

    const teamsUrl = validateWebhookUrl('https://tenant.webhook.office.com/webhookb2/abc');
    expect(detectWebhookProvider(teamsUrl)).toBe('teams');
    const teamsBody = buildWebhookBody('teams', sample);
    expect(teamsBody.type).toBe('message');

    const discordUrl = validateWebhookUrl(fakeDiscordHook);
    expect(detectWebhookProvider(discordUrl)).toBe('discord');
    const discordBody = buildWebhookBody('discord', sample);
    expect(Array.isArray(discordBody.embeds)).toBe(true);

    const dry = await sendDigestWebhook(fakeSlackHook, sample, {
      dryRun: true,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.provider).toBe('slack');
  });

  it('executes all 6 new v4 tools, multi-vendor RMM reconciliation + history, MCP progress, completions & agreement template strictly via GET', async () => {
    const methods: string[] = [];
    const today = new Date().toISOString().slice(0, 10);

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      methods.push(init?.method ?? 'GET');
      const url = new URL(String(input));
      const p = url.pathname;
      const cond = url.searchParams.get('conditions') ?? '';

      if (p.endsWith('/service/boards')) {
        return new Response(
          JSON.stringify([
            { id: 1, name: 'Help Desk', projectFlag: false, inactiveFlag: false },
            { id: 99, name: 'RMM Alerts', projectFlag: false, inactiveFlag: false },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/system/members')) {
        return new Response(
          JSON.stringify([
            {
              id: 10,
              identifier: 'amorgan',
              firstName: 'Alex',
              lastName: 'Smith',
              hourlyCost: 50,
              dailyCapacity: 8,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/company/companies')) {
        return new Response(
          JSON.stringify([
            { id: 100, identifier: 'ACME', name: 'Acme Corp', status: { name: 'Active' } },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/company/configurations')) {
        return new Response(
          JSON.stringify([
            { id: 1, company: { id: 100, name: 'Acme Corp' }, activeFlag: true },
            { id: 2, company: { id: 100, name: 'Acme Corp' }, activeFlag: true },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/finance/agreements/501/additions')) {
        if (cond.includes('DoNotBill')) {
          return new Response(
            JSON.stringify([
              {
                id: 9001,
                product: { identifier: 'S1-EDR' },
                description: 'SentinelOne Complete',
                quantity: 10,
                unitCost: 5,
                extCost: 50,
                billCustomer: 'DoNotBill',
              },
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify([
            {
              id: 9002,
              product: { identifier: 'RMM-AGENT' },
              description: 'NinjaOne RMM Endpoint',
              quantity: 5,
              billedQuantity: 5,
              unitPrice: 12,
              unitCost: 3,
              extPrice: 60,
              extCost: 15,
              billCustomer: 'Billable',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/finance/agreements/501')) {
        return new Response(
          JSON.stringify({
            id: 501,
            name: 'Managed Gold',
            company: { id: 100, name: 'Acme Corp' },
            billAmount: 1500,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/finance/agreements')) {
        return new Response(
          JSON.stringify([
            {
              id: 501,
              name: 'Managed Gold',
              company: { id: 100, name: 'Acme Corp' },
              type: { name: 'Managed' },
              billAmount: 1500,
              billTime: 'DoNotBill',
              noEndingDateFlag: false,
              endDate: '2025-01-01T00:00:00Z', // Expired!
              applicationUnlimitedFlag: false,
              applicationUnits: 'Hours',
              applicationLimit: 2,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/procurement/products')) {
        return new Response(
          JSON.stringify([
            {
              id: 777,
              description: 'Meraki Firewall MX68',
              company: { id: 100, name: 'Acme Corp' },
              ticket: { id: 4001 },
              quantity: 1,
              extPrice: 950,
              extCost: 650,
              billableOption: 'Billable',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/service/tickets/count')) {
        return new Response(JSON.stringify({ count: 80 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (p.endsWith('/service/tickets')) {
        return new Response(
          JSON.stringify([
            {
              id: 4001,
              summary: 'VPN keeps dropping',
              company: { id: 100, name: 'Acme Corp' },
              board: { id: 1, name: 'Help Desk' },
              owner: { identifier: 'amorgan' },
              billTime: 'Billable',
              actualHours: 0,
              isInSla: false,
              closedFlag: true,
              closedDate: `${today}T16:00:00Z`,
              _info: { dateEntered: `${today}T12:00:00Z` },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/system/audittrail')) {
        return new Response(
          JSON.stringify([
            {
              enteredDate: `${today}T12:30:00Z`,
              enteredBy: 'amorgan',
              text: 'Board changed from "Triage" to "Help Desk"',
            },
            {
              enteredDate: `${today}T13:00:00Z`,
              enteredBy: 'amorgan',
              text: 'Status changed from "In Progress" to "Closed"',
            },
            {
              enteredDate: `${today}T14:00:00Z`,
              enteredBy: 'jdoe',
              text: 'Status changed from "Closed" to "Re-Opened"',
            },
            {
              enteredDate: `${today}T14:10:00Z`,
              enteredBy: 'jdoe',
              text: 'Owner changed from "amorgan" to "jdoe"',
            },
            {
              enteredDate: `${today}T14:20:00Z`,
              enteredBy: 'admin',
              text: 'Owner changed from "jdoe" to "amorgan"',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/time/entries')) {
        return new Response(
          JSON.stringify([
            {
              id: 801,
              company: { id: 100, name: 'Acme Corp' },
              member: { identifier: 'amorgan' },
              chargeToId: 4002,
              chargeToType: 'ServiceTicket',
              actualHours: 3,
              billableOption: 'DoNotBill',
              timeStart: `${today}T10:00:00Z`,
            },
            {
              id: 802,
              company: { id: 100, name: 'Acme Corp' },
              member: { identifier: 'amorgan' },
              agreement: { id: 501 },
              chargeToId: 4003,
              chargeToType: 'ServiceTicket',
              actualHours: 4,
              billableOption: 'DoNotBill',
              timeStart: `${today}T11:00:00Z`,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/project/projects/count')) {
        return new Response(JSON.stringify({ count: 3 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (p.endsWith('/project/projects')) {
        return new Response(
          JSON.stringify([
            {
              id: 900,
              name: 'M365 Tenant Migration',
              company: { id: 100, name: 'Acme Corp' },
              board: { name: 'Projects' },
              status: { name: 'In Progress' },
              manager: { identifier: 'amorgan' },
              billingMethod: 'FixedFee',
              billingAmount: 5000,
              budgetHours: 40,
              actualHours: 50, // Over budget!
              estimatedEnd: '2026-10-01T00:00:00Z', // Past due!
              percentComplete: 0.75,
              _info: { lastUpdated: '2026-10-15T00:00:00Z' },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/expense/entries')) {
        return new Response(
          JSON.stringify([
            {
              id: 601,
              company: { id: 100, name: 'Acme Corp' },
              member: { identifier: 'amorgan' },
              type: { name: 'Travel' },
              classification: { name: 'Reimbursable' },
              amount: 320,
              billableOption: 'Billable',
              date: `${today}T09:00:00Z`,
              notes: '',
              status: 'Open',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/expense/reports')) {
        return new Response(
          JSON.stringify([
            {
              id: 701,
              member: { identifier: 'amorgan' },
              dateStart: `${today}T00:00:00Z`,
              dateEnd: `${today}T00:00:00Z`,
              status: 'Open',
              total: 320,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/finance/invoices')) {
        return new Response(
          JSON.stringify([
            {
              id: 3001,
              balance: 12000,
              dueDate: '2026-06-01T00:00:00Z', // > 90 days overdue
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/sales/opportunities')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const catalog = ConnectWiseCatalog.loadDefault();
    const store = new LocalInsightsStore(':memory:');
    // Seed 2 historical snapshots so anomaly baseline drift triggers cleanly
    store.saveSnapshot({
      capturedAt: '2026-12-10T12:00:00Z',
      dateKey: '2026-12-10',
      profile: 'default',
      openTickets: 30,
      openNonAlertTickets: 30,
      clientsWaiting: 5,
      slaCompliancePct: 97,
      unpaidArTotal: 2000,
      overdueArTotal: 1000,
      ar90Plus: 1000,
      openPipelineTotal: 0,
      weightedPipelineTotal: 0,
      expiringMrr90d: 0,
      activeProjects: 2,
      hours7d: 40,
      billablePct7d: 75,
    });
    store.saveSnapshot({
      capturedAt: '2026-12-15T12:00:00Z',
      dateKey: '2026-12-15',
      profile: 'default',
      openTickets: 32,
      openNonAlertTickets: 32,
      clientsWaiting: 6,
      slaCompliancePct: 96,
      unpaidArTotal: 2500,
      overdueArTotal: 1200,
      ar90Plus: 1200,
      openPipelineTotal: 0,
      weightedPipelineTotal: 0,
      expiringMrr90d: 0,
      activeProjects: 2,
      hours7d: 42,
      billablePct7d: 76,
    });

    const apiClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: fetchMock as unknown as typeof fetch,
      persistentStore: store,
    });

    const { server } = createConnectWiseMcpServer({ catalog, client: apiClient, store });
    const mcpClient = new Client({ name: 'vitest-v4', version: '4.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
      store.close();
    });

    // 1. Billing Leakage Audit with live MCP notifications/progress!
    const progressEvents: Array<{ progress: number; total?: number; message?: string }> = [];
    const leakRes = await mcpClient.callTool(
      {
        name: 'cw_billing_leakage_audit',
        arguments: { excludeBoards: ['Alerts'], defaultHourlyRate: 150 },
      },
      undefined,
      {
        onprogress: (p) => progressEvents.push(p),
      }
    );
    const leak = parseToolText(leakRes);
    expect((leakRes.structuredContent as any)?._view).toBe('billing_leakage');
    expect(progressEvents.length).toBeGreaterThanOrEqual(3);
    expect(leak.summary.unagreedFreeWorkCount).toBe(1);
    expect(leak.summary.closedWithoutTimeCount).toBe(1);
    expect(leak.summary.unbilledCostAdditionsCount).toBe(1);
    expect(leak.summary.expiredAgreementCount).toBe(1);
    expect(leak.summary.uninvoicedProductsCount).toBe(1);
    expect(leak.summary.retainerOveragesCount).toBe(1);
    expect(leak.summary.totalEstimatedExposure).toBeGreaterThan(2000);

    // 2. Project Portfolio Health
    const projRes = await mcpClient.callTool({
      name: 'cw_project_portfolio_health',
      arguments: { stalledDays: 14 },
    });
    const proj = parseToolText(projRes);
    expect((projRes.structuredContent as any)?._view).toBe('project_portfolio');
    expect(proj.summary.overBudgetCount).toBe(1);
    expect(proj.summary.pastDueCount).toBe(1);
    expect(proj.summary.criticalCount).toBe(1);
    expect(proj.projects[0].effectiveHourlyRate).toBe(100);

    // 3. Ticket Reopen, FCR & Escalation Audit
    const reopenRes = await mcpClient.callTool({
      name: 'cw_ticket_reopen_audit',
      arguments: { excludeBoards: ['Alerts'], sampleSize: 10 },
    });
    const reopen = parseToolText(reopenRes);
    expect((reopenRes.structuredContent as any)?._view).toBe('reopen_audit');
    expect(reopen.summary.reopenedCount).toBe(1);
    expect(reopen.summary.escalatedCount).toBe(1);
    expect(reopen.summary.pingPongCount).toBe(1);
    expect(reopen.summary.fcrCount).toBe(0);

    // 4. Expense Audit
    const expRes = await mcpClient.callTool({
      name: 'cw_expense_audit',
      arguments: { highValueThreshold: 250 },
    });
    const exp = parseToolText(expRes);
    expect((expRes.structuredContent as any)?._view).toBe('expense_audit');
    expect(exp.summary.pendingApprovalReportsCount).toBe(1);
    expect(exp.summary.uninvoicedBillableCount).toBe(1);
    expect(exp.summary.missingNotesHighValueCount).toBe(1);

    // 5. Multi-vendor RMM CSV reconciliation + CW Config count audit + History recovery trend
    const rmmCsv1 = 'Organization Name,Service,Endpoints,Unit Cost\nAcme Corp,NinjaOne RMM Endpoint,10,3.00\n';
    expect(parseVendorCsv(rmmCsv1)[0]?.quantity).toBe(10);
    const rec1Res = await mcpClient.callTool({
      name: 'cw_reconcile_subscriptions',
      arguments: { vendor: 'rmm_endpoints', vendorCsv: rmmCsv1 },
    });
    const rec1 = parseToolText(rec1Res);
    expect(rec1.summary.underbilledCount).toBe(1);
    expect(rec1.configurationAudit?.[0]?.status).toBe('MISSING_IN_CW_CONFIGS');
    expect(rec1.configurationAudit?.[0]?.delta).toBe(8); // 10 RMM endpoints vs 2 CW configs!

    // Run 2 with reduced leakage -> verify cw_reconciliation_history computes recovery!
    const rmmCsv2 = 'Organization Name,Service,Endpoints,Unit Cost\nAcme Corp,NinjaOne RMM Endpoint,5,3.00\n';
    await mcpClient.callTool({
      name: 'cw_reconcile_subscriptions',
      arguments: { vendor: 'rmm_endpoints', vendorCsv: rmmCsv2 },
    });
    const histRes = await mcpClient.callTool({
      name: 'cw_reconciliation_history',
      arguments: { vendor: 'rmm_endpoints' },
    });
    const hist = parseToolText(histRes);
    expect((histRes.structuredContent as any)?._view).toBe('reconciliation_history');
    expect(hist.summary.totalRuns).toBe(2);
    expect(hist.summary.monthlyLeakageRecovered).toBe(60); // $60/mo recovered!
    expect(hist.summary.resolvedSincePreviousCount).toBe(1);

    // 6. Proactive KPI Anomaly Alerts (triggers static + rolling SQLite baseline drift!)
    const anomRes = await mcpClient.callTool({
      name: 'cw_anomaly_alerts',
      arguments: { excludeBoards: ['Alerts'] },
    });
    const anom = parseToolText(anomRes);
    expect((anomRes.structuredContent as any)?._view).toBe('anomaly_alerts');
    expect(anom.summary.status).toBe('critical');
    expect(anom.anomalies.some((a: any) => a.kind === 'baseline_drift')).toBe(true);
    expect(anom.anomalies.some((a: any) => a.metric === 'AR 90+ Days Past Due')).toBe(true);

    // 7. MCP Prompt Completions + Resource Template Completions + connectwise://agreement/{id}
    const compPrompt = await mcpClient.complete({
      ref: { type: 'ref/prompt', name: 'weekly-time-review' },
      argument: { name: 'member', value: 'am' },
    });
    expect(compPrompt.completion.values).toContain('amorgan');

    const compCompany = await mcpClient.complete({
      ref: { type: 'ref/prompt', name: 'client-qbr-prep' },
      argument: { name: 'company', value: 'Ac' },
    });
    expect(compCompany.completion.values).toContain('Acme Corp');

    const compResTemplate = await mcpClient.complete({
      ref: { type: 'ref/resource', uri: 'connectwise://board/{id}/statuses' },
      argument: { name: 'id', value: 'Help' },
    });
    expect(compResTemplate.completion.values).toContain('1');

    const agRes = await mcpClient.readResource({ uri: 'connectwise://agreement/501' });
    const agJson = JSON.parse((agRes.contents[0] as { text: string }).text);
    expect(agJson.agreement.name).toBe('Managed Gold');

    // 8. Verify 3 new prompts
    for (const [name, expectedTool] of [
      ['billing-leakage-sweep', 'cw_billing_leakage_audit'],
      ['project-portfolio-review', 'cw_project_portfolio_health'],
      ['weekly-anomaly-triage', 'cw_anomaly_alerts'],
    ] as const) {
      const p = await mcpClient.getPrompt({ name, arguments: {} });
      expect((p.messages[0]?.content as { text: string }).text).toContain(expectedTool);
    }

    // Strict GET-only invariant across every single API call
    expect(methods.length).toBeGreaterThan(15);
    expect(methods.every((m) => m === 'GET')).toBe(true);
  });
});
