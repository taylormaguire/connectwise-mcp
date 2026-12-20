import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectWiseReadOnlyClient } from '../src/api/client.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import type { ConnectWiseConfig } from '../src/config/credentials.js';
import { LocalInsightsStore } from '../src/storage/snapshots.js';
import {
  normalizeCompanyName,
  parseVendorCsv,
  productSimilarity,
  tokenizeProduct,
} from '../src/tools/reconciliation.js';
import { createConnectWiseMcpServer } from '../src/tools/register.js';

function makeConfig(profile = 'default', companyId = 'demo'): ConnectWiseConfig {
  return {
    baseUrl: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0',
    companyId,
    publicKey: 'pub1234',
    privateKey: 'priv5678',
    clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    apiVersion: '2026.4',
    timeoutMs: 5000,
    profile,
    source: 'env',
  };
}

function parseToolText(res: Awaited<ReturnType<Client['callTool']>>): any {
  const first = (res.content as Array<{ text: string }>)[0]!;
  return JSON.parse(first.text);
}

describe('v3.5.0 — Pax8 reconciliation, client-safe QBR pack, SQLite KPI trends & multi-profile switching', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('normalizes company names, matches Pax8 M365 shorthand products, and parses Pax8 CSV cleanly', () => {
    expect(normalizeCompanyName('Acme Holdings, Inc.')).toBe('acme');
    expect(normalizeCompanyName('Beta Tech LLC')).toBe('beta tech');
    expect(tokenizeProduct('M365 Bus Prem [New Commerce Experience]')).toEqual(
      expect.arrayContaining(['microsoft', '365', 'business', 'premium'])
    );
    expect(
      productSimilarity(
        'Microsoft 365 Business Premium [New Commerce Experience]',
        'M365 Bus Prem'
      )
    ).toBeGreaterThanOrEqual(0.8);

    const csv = [
      'Company Name,Product Name,SKU,Quantity,Unit Cost,Status',
      '"Acme, Inc.",Microsoft 365 Business Premium,MS-BP-NCE,15,$18.40,Active',
      'Beta LLC,Exchange Online Plan 1,MS-EXO1,10,3.20,Active',
    ].join('\n');
    const parsed = parseVendorCsv(csv);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      companyName: 'Acme, Inc.',
      productName: 'Microsoft 365 Business Premium',
      vendorSku: 'MS-BP-NCE',
      quantity: 15,
      unitCost: 18.4,
      status: 'Active',
    });
  });

  it('executes Pax8 reconciliation (all discrepancy classes + saved mappings), client-safe QBR, SQLite trends, and profile switching strictly via GET', async () => {
    const methods: string[] = [];
    const today = new Date().toISOString().slice(0, 10);
    const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
    const daysAhead = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      methods.push(init?.method ?? 'GET');

      if (url.includes('/company/companies/10')) {
        return new Response(
          JSON.stringify({ id: 10, identifier: 'ACME', name: 'Acme Corporation', status: { name: 'Active' } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/company/companies')) {
        return new Response(
          JSON.stringify([
            { id: 10, identifier: 'ACME', name: 'Acme Corporation', status: { name: 'Active' } },
            { id: 20, identifier: 'BETA', name: 'Beta Systems Ltd', status: { name: 'Active' } },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/finance/agreements/100/additions/count')) {
        return new Response(JSON.stringify({ count: 5 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.includes('/finance/agreements/100/additions')) {
        return new Response(
          JSON.stringify([
            // 1. UNDERBILLED: CW bills 12, Pax8 has 15 -> 3 unbilled seats @ $22 = $66/mo leakage
            {
              id: 1001,
              product: { identifier: 'M365-BP' },
              description: 'M365 Bus Prem',
              billedQuantity: 12,
              unitPrice: 22,
              unitCost: 18,
              extPrice: 264,
              extCost: 216,
            },
            // 2. OVERBILLED: CW bills 10, Pax8 has 8 -> 2 excess seats @ $5 = $10/mo overbill
            {
              id: 1002,
              product: { identifier: 'EXO-P1' },
              description: 'Exchange Online Plan 1',
              billedQuantity: 10,
              unitPrice: 5,
              unitCost: 3.2,
              extPrice: 50,
              extCost: 32,
            },
            // 3. COST_DRIFT: qty matches (5), CW cost $6 vs Pax8 $7.50
            {
              id: 1003,
              product: { identifier: 'DEF-BUS' },
              description: 'Microsoft Defender for Business',
              billedQuantity: 5,
              unitPrice: 9,
              unitCost: 6,
              extPrice: 45,
              extCost: 30,
            },
            // 4. NEGATIVE_MARGIN: qty matches (4), CW price $3 < Pax8 cost $4.50
            {
              id: 1004,
              product: { identifier: 'BACKUP-PRO' },
              description: 'Dropsuite Cloud Backup',
              billedQuantity: 4,
              unitPrice: 3,
              unitCost: 2.5,
              extPrice: 12,
              extCost: 10,
            },
            // 5. ORPHANED_IN_CW: Active CW cloud license not in Pax8
            {
              id: 1005,
              product: { identifier: 'M365-COPILOT' },
              description: 'Microsoft 365 Copilot License',
              billedQuantity: 2,
              unitPrice: 30,
              unitCost: 25,
              extPrice: 60,
              extCost: 50,
            },
            // 6. MATCHED cleanly via saved mapping
            {
              id: 1006,
              product: { identifier: 'S1-CTRL' },
              description: 'Managed EDR Endpoint',
              billedQuantity: 20,
              unitPrice: 6,
              unitCost: 3.5,
              extPrice: 120,
              extCost: 70,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/finance/agreements')) {
        return new Response(
          JSON.stringify([
            {
              id: 100,
              name: 'Acme Managed Cloud',
              company: { id: 10, name: 'Acme Corporation' },
              type: { name: 'Managed Cloud' },
              startDate: '2025-01-01',
              endDate: daysAhead(45),
              billAmount: 0,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/service/tickets/count')) {
        return new Response(JSON.stringify({ count: 42 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.includes('/service/tickets')) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              summary: 'Outlook sync error',
              board: { name: 'Help Desk' },
              status: { name: 'Closed' },
              type: { name: 'Email & M365' },
              closedFlag: true,
              closedDate: `${today}T16:00:00Z`,
              isInSla: true,
              respondMinutes: 15,
              resolveMinutes: 60,
              _info: { dateEntered: `${today}T12:00:00Z` },
            },
            {
              id: 2,
              summary: 'Alert noise',
              board: { name: 'Alerts' },
              status: { name: 'New' },
              closedFlag: false,
              isInSla: false,
              _info: { dateEntered: `${today}T10:00:00Z` },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/project/projects/count')) {
        return new Response(JSON.stringify({ count: 3 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.includes('/project/projects')) {
        return new Response(
          JSON.stringify([
            { id: 77, name: 'Zero Trust Rollout', status: { name: 'In Progress' }, percentComplete: 0.6 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/company/configurations')) {
        return new Response(
          JSON.stringify([
            {
              id: 500,
              name: 'SRV-SQL01',
              type: { name: 'Server' },
              manufacturer: { name: 'Dell' },
              warrantyExpirationDate: daysAgo(10),
              backupFailed: 0,
              backupIncomplete: 0,
            },
            {
              id: 501,
              name: 'FW-MAIN',
              type: { name: 'Firewall' },
              manufacturer: { name: 'Sophos' },
              warrantyExpirationDate: daysAhead(30),
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/finance/invoices')) {
        return new Response(
          JSON.stringify([
            { id: 800, dueDate: daysAgo(120).slice(0, 10), balance: 1500 },
            { id: 801, dueDate: daysAgo(15).slice(0, 10), balance: 500 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/time/entries')) {
        return new Response(
          JSON.stringify([
            { id: 900, timeStart: `${today}T14:00:00Z`, actualHours: 3.5, billableOption: 'Billable' },
            { id: 901, timeStart: `${today}T17:00:00Z`, actualHours: 1.5, billableOption: 'DoNotBill' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/sales/opportunities/55/forecast')) {
        return new Response(
          JSON.stringify({ id: 55, openRevenue: { revenue: 10000 } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/sales/opportunities')) {
        return new Response(
          JSON.stringify([{ id: 55, probability: { name: '75' }, expectedCloseDate: daysAhead(10) }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const store = new LocalInsightsStore(':memory:');
    const catalog = ConnectWiseCatalog.loadDefault();
    const apiClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: (profile) =>
        profile === 'sandbox' ? makeConfig('sandbox', 'demo_sbx') : makeConfig('default', 'demo'),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const { server } = createConnectWiseMcpServer({ catalog, client: apiClient, store });
    const mcpClient = new Client({ name: 'vitest-v35', version: '3.5.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
      store.close();
    });

    // 1. Save a local Pax8 -> ConnectWise alias mapping & list it
    const setMap = parseToolText(
      await mcpClient.callTool({
        name: 'cw_manage_reconciliation_mappings',
        arguments: {
          action: 'set',
          vendor: 'pax8',
          kind: 'product',
          vendorKey: 'SentinelOne Control',
          cwValue: 'S1-CTRL',
          notes: 'Pax8 S1 -> CW Managed EDR',
        },
      })
    );
    expect(setMap.saved).toBe(true);

    // 2. Run Pax8 reconciliation in baseline mode first
    const baseline = parseToolText(
      await mcpClient.callTool({
        name: 'cw_reconcile_subscriptions',
        arguments: { vendor: 'pax8', companyId: 10 },
      })
    );
    expect(baseline.mode).toBe('baseline');
    expect(baseline.summary.activeAdditionsCount).toBe(6);

    // 3. Run Pax8 full deterministic diff reconciliation across all 7 statuses
    const reconCall = await mcpClient.callTool({
      name: 'cw_reconcile_subscriptions',
      arguments: {
        vendor: 'pax8',
        vendorItems: [
          {
            companyName: 'Acme Corp., Inc.',
            productName: 'Microsoft 365 Business Premium [New Commerce Experience]',
            quantity: 15,
            unitCost: 18,
          },
          {
            companyName: 'Acme Corp., Inc.',
            productName: 'Exchange Online Plan 1',
            quantity: 8,
            unitCost: 3.2,
          },
          {
            companyName: 'Acme Corp., Inc.',
            productName: 'Microsoft Defender for Business',
            quantity: 5,
            unitCost: 7.5,
          },
          {
            companyName: 'Acme Corp., Inc.',
            productName: 'Dropsuite Cloud Backup',
            quantity: 4,
            unitCost: 4.5,
          },
          {
            companyName: 'Acme Corp., Inc.',
            productName: 'SentinelOne Control',
            quantity: 20,
            unitCost: 3.5,
          },
          {
            companyName: 'Acme Corp., Inc.',
            productName: 'Adobe Acrobat Pro for Teams',
            quantity: 3,
            unitCost: 20,
          },
        ],
      },
    });
    const recon = parseToolText(reconCall);
    expect(recon.mode).toBe('diff');
    expect((reconCall.structuredContent as any)?._view).toBe('license_reconciliation');
    expect(recon.summary.underbilledCount).toBe(1); // M365 BP: 3 * $22 = $66
    expect(recon.summary.unbilledCount).toBe(1); // Adobe: 3 * $20 = $60
    expect(recon.summary.overbilledCount).toBe(1); // EXO: 2 * $5 = $10
    expect(recon.summary.costDriftCount).toBe(1); // Defender
    expect(recon.summary.negativeMarginCount).toBe(1); // Dropsuite: ($4.50 - $3) * 4 = $6
    expect(recon.summary.orphanedCwCount).toBe(1); // Copilot: $60
    expect(recon.summary.matchedCount).toBe(1); // SentinelOne via saved_map!
    expect(recon.summary.monthlyRevenueLeakage).toBe(132); // 66 + 60 + 6
    expect(recon.summary.monthlyOverbilledAmount).toBe(70); // 10 + 60
    expect(recon.matched[0].matchMethod).toBe('saved_map');
    expect(recon.recentRuns).toHaveLength(1);

    // 4. Generate strictly client-safe QBR HTML report
    const qbrCall = await mcpClient.callTool({
      name: 'cw_generate_qbr_pack',
      arguments: {
        companyId: 10,
        excludeBoards: ['Alerts'],
        mspName: 'Northstar MSP',
        saveReport: true,
      },
    });
    const qbr = parseToolText(qbrCall);
    expect(qbr.clientSafe).toBe(true);
    expect(qbr.serviceSummary.totalTickets).toBe(1); // Alerts excluded
    expect(qbr.serviceSummary.slaCompliancePercent).toBe(100);
    expect(qbr.assetSummary.expiredWarrantyCount).toBe(1);
    expect(qbr.assetSummary.expiringSoonCount).toBe(1);
    expect(typeof qbr.filePath).toBe('string');
    const html = fs.readFileSync(qbr.filePath, 'utf8');
    expect(html).toContain('Northstar MSP');
    expect(html).toContain('Acme Corporation');
    expect(html).not.toContain('unitCost');
    expect(html).not.toContain('extCost');
    fs.rmSync(qbr.filePath, { force: true });

    // 5. Capture KPI snapshots twice (verifying SQLite history + deltas) & fetch daily velocity trends
    const snap1 = parseToolText(
      await mcpClient.callTool({
        name: 'cw_capture_snapshot',
        arguments: { excludeBoards: ['Alerts'] },
      })
    );
    expect(snap1.snapshot.openTickets).toBe(42);
    expect(snap1.snapshot.unpaidArTotal).toBe(2000);
    expect(snap1.snapshot.ar90Plus).toBe(1500);
    expect(snap1.snapshot.weightedPipelineTotal).toBe(7500);
    expect(snap1.snapshot.hours7d).toBe(5);
    expect(snap1.snapshot.billablePct7d).toBe(70);

    const snap2 = parseToolText(
      await mcpClient.callTool({
        name: 'cw_capture_snapshot',
        arguments: { excludeBoards: ['Alerts'] },
      })
    );
    expect(snap2.deltas.openTickets).toBe(0);
    expect(snap2.snapshots).toHaveLength(2);

    const trendsCall = await mcpClient.callTool({
      name: 'cw_kpi_trends',
      arguments: { days: 7, excludeBoards: ['Alerts'] },
    });
    const trends = parseToolText(trendsCall);
    expect((trendsCall.structuredContent as any)?._view).toBe('kpi_trends');
    expect(trends.dailyTicketVelocity).toHaveLength(7);
    expect(trends.dailyHours).toHaveLength(7);
    expect(trends.summary.totalOpened).toBe(1);
    expect(trends.summary.totalClosed).toBe(1);
    expect(trends.summary.totalHours).toBe(5);
    expect(trends.summary.billableHours).toBe(3.5);
    expect(trends.snapshots).toHaveLength(2);

    // 6. Multi-profile switching flushes cache and switches tenant cleanly
    const sw = parseToolText(
      await mcpClient.callTool({
        name: 'cw_switch_profile',
        arguments: { action: 'switch', profile: 'sandbox' },
      })
    );
    expect(sw.switched).toBe(true);
    expect(sw.previousProfile).toBe('default');
    expect(sw.profile).toBe('sandbox');
    expect(sw.companyId).toBe('demo_sbx');
    expect(sw.cacheCleared).toBe(true);

    // 7. Verify all 3 new prompts
    const pPax8 = await mcpClient.getPrompt({ name: 'pax8-billing-reconciliation', arguments: {} });
    expect((pPax8.messages[0]?.content as { text: string }).text).toContain('cw_reconcile_subscriptions');
    const pQbr = await mcpClient.getPrompt({ name: 'qbr-executive-pack', arguments: { company: 'Acme' } });
    expect((pQbr.messages[0]?.content as { text: string }).text).toContain('cw_generate_qbr_pack');
    const pDig = await mcpClient.getPrompt({ name: 'executive-digest', arguments: {} });
    expect((pDig.messages[0]?.content as { text: string }).text).toContain('cw_capture_snapshot');

    // Strict GET-only invariant against ConnectWise API!
    expect(methods.length).toBeGreaterThan(20);
    expect(methods.every((m) => m === 'GET')).toBe(true);
  });
});
