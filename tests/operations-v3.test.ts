import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectWiseReadOnlyClient } from '../src/api/client.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import type { ConnectWiseConfig } from '../src/config/credentials.js';
import { createConnectWiseMcpServer } from '../src/tools/register.js';

const MOCK_CONFIG: ConnectWiseConfig = {
  baseUrl: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0',
  companyId: 'demo',
  publicKey: 'pub1234',
  privateKey: 'priv5678',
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

describe('Operations v3.0.0 tools (ticket aging, AR aging, sales pipeline, asset health, daily standup)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setup(fetchImpl: typeof fetch) {
    const catalog = ConnectWiseCatalog.loadDefault();
    const apiClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl,
    });
    const { server } = createConnectWiseMcpServer({ catalog, client: apiClient });
    const mcpClient = new Client({ name: 'vitest-v30', version: '3.0.0' });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
    });

    return { mcpClient };
  }

  it('computes accurate metrics across all 5 v3.0.0 tools & 3 new prompts strictly via GET', async () => {
    const methods: string[] = [];
    const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
    const daysAhead = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      methods.push(init?.method ?? 'GET');

      if (url.includes('/service/tickets')) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              summary: 'Client replied urgent',
              board: { name: 'Help Desk' },
              status: { name: 'In Progress' },
              company: { name: 'Acme Corp' },
              owner: { identifier: 'amorgan' },
              customerUpdatedFlag: true,
              isInSla: false,
              actualHours: 6,
              budgetHours: 4,
              _info: { dateEntered: daysAgo(40), lastUpdated: daysAgo(1) },
            },
            {
              id: 2,
              summary: 'Fresh ticket zero time',
              board: { name: 'Help Desk' },
              status: { name: 'New' },
              company: { name: 'Beta LLC' },
              owner: { identifier: 'amorgan' },
              customerUpdatedFlag: false,
              isInSla: true,
              actualHours: 0,
              _info: { dateEntered: daysAgo(2), lastUpdated: daysAgo(2) },
            },
            {
              id: 3,
              summary: 'Automated patch alert',
              board: { name: 'Alerts' },
              status: { name: 'New' },
              company: { name: 'Beta LLC' },
              _info: { dateEntered: daysAgo(10), lastUpdated: daysAgo(10) },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/finance/invoices')) {
        return new Response(
          JSON.stringify([
            { id: 10, invoiceNumber: 'INV-1', company: { id: 1, name: 'Acme Corp' }, dueDate: '2026-12-20', total: 1000, balance: 1000 },
            { id: 11, invoiceNumber: 'INV-2', company: { id: 1, name: 'Acme Corp' }, dueDate: '2026-11-25', total: 500, balance: 500 },
            { id: 12, invoiceNumber: 'INV-3', company: { id: 2, name: 'Beta LLC' }, dueDate: '2026-08-01', total: 2000, balance: 2000 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/sales/opportunities/50/forecast')) {
        return new Response(
          JSON.stringify({
            id: 50,
            openRevenue: { id: 50, revenue: 10000, cost: 6000, margin: 4000, percentage: 40 },
            forecastRevenueTotals: { id: 50, revenue: 10000, cost: 6000, margin: 4000, percentage: 40 },
            recurringTotal: 2000,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/sales/opportunities')) {
        return new Response(
          JSON.stringify([
            {
              id: 50,
              name: 'Managed Security Upgrade',
              company: { id: 1, name: 'Acme Corp' },
              stage: { name: 'Proposal' },
              probability: { name: '50%' },
              primarySalesRep: { identifier: 'amorgan' },
              expectedCloseDate: '2026-11-01T00:00:00Z',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/company/configurations')) {
        return new Response(
          JSON.stringify([
            {
              id: 100,
              name: 'SRV-DC01',
              type: { name: 'Managed Server' },
              company: { name: 'Acme Corp' },
              manufacturer: { name: 'Dell' },
              osInfo: 'Windows Server 2019',
              warrantyExpirationDate: daysAgo(15),
              lastBackupDate: daysAgo(10),
              backupFailed: 2,
              backupIncomplete: 0,
              backupSuccesses: 5,
            },
            {
              id: 101,
              name: 'FW-EDGE',
              type: { name: 'Firewall' },
              company: { name: 'Acme Corp' },
              manufacturer: { name: 'Meraki' },
              warrantyExpirationDate: daysAhead(30),
              needsRenewalFlag: true,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/system/members')) {
        return new Response(
          JSON.stringify([
            { id: 1, identifier: 'amorgan', firstName: 'Alex', lastName: 'Smith', dailyCapacity: 8, title: 'Senior Engineer' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/time/entries')) {
        return new Response(
          JSON.stringify([
            { id: 1, company: { name: 'Acme Corp' }, timeStart: '2026-12-10T09:00:00Z', actualHours: 3.5 },
            { id: 2, company: { name: 'Beta LLC' }, timeStart: '2026-12-09T14:00:00Z', actualHours: 2.0 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/schedule/entries')) {
        return new Response(
          JSON.stringify([{ id: 1, objectId: 1, name: 'Fix VPN', dateStart: '2026-12-10T10:00:00Z' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/project/tickets')) {
        return new Response(
          JSON.stringify([{ id: 300, summary: 'Deploy switch', company: { name: 'Acme Corp' } }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/time/sheets')) {
        return new Response(
          JSON.stringify([{ id: 7, status: 'Open', hours: 24 }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const { mcpClient } = await setup(fetchMock as unknown as typeof fetch);

    // 1. cw_ticket_aging_report (with excludeBoards)
    const agingCall = await mcpClient.callTool({
      name: 'cw_ticket_aging_report',
      arguments: { excludeBoards: ['Alerts'] },
    });
    const aging = parseToolText(agingCall);
    expect(aging.summary.totalOpenAnalyzed).toBe(2);
    expect(aging.summary.customerUpdatedCount).toBe(1);
    expect(aging.summary.over30DaysCount).toBe(1);
    expect(aging.summary.overBudgetCount).toBe(1);
    expect(aging.summary.zeroTimeOver24hCount).toBe(1);
    expect((agingCall.structuredContent as any)?._view).toBe('ticket_aging');

    // 2. cw_ar_aging_report (asOfDate = 2026-12-10)
    const arCall = await mcpClient.callTool({
      name: 'cw_ar_aging_report',
      arguments: { asOfDate: '2026-12-10' },
    });
    const ar = parseToolText(arCall);
    expect(ar.summary.totalOpenBalance).toBe(3500);
    expect(ar.summary.totalOverdueBalance).toBe(2500);
    expect(ar.summary.balance90Plus).toBe(2000);
    expect(ar.byCompany[0].companyName).toBe('Beta LLC');
    expect((arCall.structuredContent as any)?._view).toBe('ar_aging');

    // 3. cw_sales_pipeline (50% of $10,000 = $5,000 weighted, $1,000 weighted recurring)
    const pipeCall = await mcpClient.callTool({
      name: 'cw_sales_pipeline',
      arguments: { includeForecast: true },
    });
    const pipe = parseToolText(pipeCall);
    expect(pipe.summary.totalPipelineRevenue).toBe(10000);
    expect(pipe.summary.weightedPipelineRevenue).toBe(5000);
    expect(pipe.summary.weightedRecurringRevenue).toBe(1000);
    expect(pipe.summary.pastDueCloseCount).toBe(1);
    expect((pipeCall.structuredContent as any)?._view).toBe('sales_pipeline');

    // 4. cw_asset_health_audit
    const assetCall = await mcpClient.callTool({
      name: 'cw_asset_health_audit',
      arguments: { warrantySoonDays: 90, staleBackupDays: 7 },
    });
    const assets = parseToolText(assetCall);
    expect(assets.summary.totalAssetsAnalyzed).toBe(2);
    expect(assets.summary.expiredWarrantyCount).toBe(1);
    expect(assets.summary.expiringSoonCount).toBe(1);
    expect(assets.summary.backupFailureCount).toBe(1);
    expect(assets.summary.staleBackupCount).toBe(1);
    expect((assetCall.structuredContent as any)?._view).toBe('asset_health');

    // 5. cw_member_daily_brief
    const standupCall = await mcpClient.callTool({
      name: 'cw_member_daily_brief',
      arguments: { memberSearch: 'Alex', date: '2026-12-10' },
    });
    const standup = parseToolText(standupCall);
    expect(standup.summary.todayHours).toBe(3.5);
    expect(standup.summary.recentWindowHours).toBe(5.5);
    expect(standup.summary.clientWaitingCount).toBe(1);
    expect(standup.summary.slaAtRiskCount).toBe(1);
    expect(standup.summary.currentTimesheetStatus).toBe('Open');
    expect((standupCall.structuredContent as any)?._view).toBe('member_daily_brief');

    // 6. Verify 3 new MCP prompts
    const p1 = await mcpClient.getPrompt({ name: 'daily-standup', arguments: { member: 'amorgan' } });
    expect((p1.messages[0]?.content as { text: string }).text).toContain('cw_member_daily_brief');
    const p2 = await mcpClient.getPrompt({ name: 'ar-collections-review', arguments: {} });
    expect((p2.messages[0]?.content as { text: string }).text).toContain('cw_ar_aging_report');
    const p3 = await mcpClient.getPrompt({ name: 'sales-pipeline-review', arguments: {} });
    expect((p3.messages[0]?.content as { text: string }).text).toContain('cw_sales_pipeline');

    expect(methods.length).toBeGreaterThan(10);
    expect(methods.every((m) => m === 'GET')).toBe(true);
  });
});
