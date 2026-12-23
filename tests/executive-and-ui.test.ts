import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectWiseReadOnlyClient } from '../src/api/client.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import type { ConnectWiseConfig } from '../src/config/credentials.js';
import { createConnectWiseMcpServer } from '../src/tools/register.js';
import { resolveAllowedTools } from '../src/tools/toolsets.js';
import {
  flattenRecordForExport,
  serializeRowsToCsv,
  serializeRowsToMarkdown,
} from '../src/tools/utilities.js';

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

describe('Executive analytics, CSV/MD export, MCP App UI & resources (v2.0.0)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setup(fetchImpl: typeof fetch, toolset?: string) {
    const catalog = ConnectWiseCatalog.loadDefault();
    const apiClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl,
    });
    const { server } = createConnectWiseMcpServer({ catalog, client: apiClient, toolset });
    const mcpClient = new Client({ name: 'vitest-v20', version: '2.0.0' });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
    });

    return { mcpClient };
  }

  it('serves the self-contained MCP App HTML resource and advertises UI metadata + entrypoints', async () => {
    const { mcpClient } = await setup(vi.fn() as unknown as typeof fetch);

    const { tools } = await mcpClient.listTools();
    const dashTool = tools.find((t) => t.name === 'cw_open_dashboard');
    expect(dashTool).toBeDefined();
    expect((dashTool?._meta as any)?.ui?.resourceUri).toBe('ui://connectwise/dashboard.html');
    expect((dashTool?._meta as any)?.['com.google.antigravity/ui']?.entrypoints).toHaveLength(2);

    const boardTool = tools.find((t) => t.name === 'cw_board_health');
    expect((boardTool?._meta as any)?.ui?.resourceUri).toBe('ui://connectwise/dashboard.html');

    const uiRes = await mcpClient.readResource({ uri: 'ui://connectwise/dashboard.html' });
    const first = uiRes.contents[0] as { mimeType?: string; text?: string };
    expect(first.mimeType).toBe('text/html;profile=mcp-app');
    expect(first.text).toContain('<!doctype html>');
    expect(first.text).toContain('Content-Security-Policy');
    expect(first.text).toContain('<style>');
    expect(first.text).toContain('<script>');
    // Strictly self-contained (no external CDN script tags)
    expect(first.text).not.toMatch(/<script[^>]+src=/i);
    expect(Buffer.byteLength(first.text ?? '', 'utf8')).toBeLessThan(600 * 1024);
  });

  it('runs all 7 executive tools, dashboard entrypoint, diagnostics, custom fields, and board statuses strictly via GET', async () => {
    const methods: string[] = [];
    const soonIso = new Date(Date.now() + 12 * 86_400_000).toISOString();
    const pastIso = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const staleIso = new Date(Date.now() - 25 * 86_400_000).toISOString();

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      methods.push(init?.method ?? 'GET');

      if (url.includes('/service/boards/5/statuses')) {
        return new Response(
          JSON.stringify([{ id: 1, name: 'New', sortOrder: 1 }, { id: 2, name: 'Closed', closedStatus: true }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/service/boards')) {
        return new Response(
          JSON.stringify([{ id: 5, name: 'Help Desk', projectFlag: false }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/system/members')) {
        return new Response(
          JSON.stringify([
            { id: 1, identifier: 'amorgan', firstName: 'Alex', lastName: 'Smith', dailyCapacity: 8, licenseClass: 'F', defaultDepartment: { name: 'Service' } },
            { id: 2, identifier: 'jdoe', firstName: 'Jane', lastName: 'Doe', dailyCapacity: 8, licenseClass: 'F', defaultDepartment: { name: 'Service' } },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/system/userDefinedFields')) {
        return new Response(
          JSON.stringify([
            { id: 10, caption: 'Account Tier', screenId: 'Company', fieldTypeIdentifier: 'Text' },
            { id: 11, caption: 'VIP SLA', screenId: 'Ticket', fieldTypeIdentifier: 'Checkbox' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/service/tickets/count')) {
        return new Response(JSON.stringify({ count: 25 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/service/tickets')) {
        return new Response(
          JSON.stringify([
            {
              id: 1001,
              summary: 'Server down',
              board: { name: 'Help Desk' },
              company: { id: 10, name: 'Acme Corp' },
              priority: { name: 'Priority 1 - Urgent' },
              status: { name: 'Open' },
              owner: { identifier: 'amorgan' },
              closedFlag: false,
              isInSla: false,
              respondMinutes: 45,
              resolveMinutes: 180,
              _info: { lastUpdated: staleIso, dateEntered: staleIso },
            },
            {
              id: 1002,
              summary: 'Password reset',
              board: { name: 'Help Desk' },
              company: { id: 10, name: 'Acme Corp' },
              priority: { name: 'Priority 3 - Normal' },
              status: { name: 'Closed' },
              owner: { identifier: 'amorgan' },
              closedFlag: true,
              isInSla: true,
              respondMinutes: 10,
              resolveMinutes: 30,
              _info: { lastUpdated: new Date().toISOString(), dateEntered: new Date().toISOString() },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/project/tickets')) {
        return new Response(
          JSON.stringify([{ id: 2001, owner: { identifier: 'amorgan' }, closedFlag: false }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/project/projects/count')) {
        return new Response(JSON.stringify({ count: 4 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/project/projects')) {
        return new Response(
          JSON.stringify([{ id: 42, name: 'Cloud Cutover', company: { name: 'Acme Corp' }, estimatedEnd: soonIso, percentComplete: 60 }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/finance/agreements/count')) {
        return new Response(JSON.stringify({ count: 12 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/finance/agreements/77/additions')) {
        return new Response(
          JSON.stringify([{ id: 1, extPrice: 1200, billCustomer: 'Billable' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/finance/agreements')) {
        return new Response(
          JSON.stringify([
            { id: 77, name: 'Managed Gold', company: { id: 10, name: 'Acme Corp' }, endDate: soonIso, billAmount: 0 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/company/companies/count')) {
        return new Response(JSON.stringify({ count: 80 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/company/configurations')) {
        return new Response(
          JSON.stringify([
            { id: 300, name: 'FW-01', company: { name: 'Acme Corp' }, warrantyExpirationDate: pastIso, serialNumber: 'SN1' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/finance/invoices')) {
        return new Response(
          JSON.stringify([
            { id: 500, company: { id: 10, name: 'Acme Corp' }, invoiceNumber: 'INV-500', dueDate: pastIso, balance: 2500 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/schedule/entries')) {
        return new Response(
          JSON.stringify([
            { id: 1, member: { id: 1, identifier: 'amorgan' }, dateStart: '2026-12-07T09:00:00Z', dateEnd: '2026-12-07T13:00:00Z' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/time/entries')) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              member: { id: 1, identifier: 'amorgan' },
              company: { name: 'Acme Corp' },
              timeStart: '2026-12-01T09:00:00Z',
              timeEnd: '2026-12-01T11:00:00Z',
              actualHours: 2,
              hoursDeduct: 0.5,
              billableOption: 'Billable',
              status: 'Open',
              notes: 'Short',
            },
            {
              id: 2,
              member: { id: 1, identifier: 'amorgan' },
              company: { name: 'Acme Corp' },
              timeStart: '2026-12-01T10:00:00Z',
              timeEnd: '2026-12-01T12:00:00Z',
              actualHours: 2,
              hoursDeduct: 0,
              billableOption: 'Billable',
              status: 'Billed',
              notes: 'Investigated firewall VPN tunnel outage and applied patch.',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/service/surveys/1/results')) {
        return new Response(
          JSON.stringify([
            { id: 90, ticketId: 1002, company: { name: 'Acme Corp' }, totalPoints: 10, contactMeFlag: false, footerResponse: 'Great job!' },
            { id: 91, ticketId: 1001, company: { name: 'Acme Corp' }, totalPoints: 2, contactMeFlag: true, footerResponse: 'Took too long' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/service/surveys')) {
        return new Response(JSON.stringify([{ id: 1, name: 'Default CSAT' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const { mcpClient } = await setup(fetchMock as unknown as typeof fetch);

    // 1. cw_open_dashboard with empty {} (entrypoint launch)
    const dashCall = await mcpClient.callTool({ name: 'cw_open_dashboard', arguments: {} });
    expect((dashCall.structuredContent as any)?._view).toBe('executive_home');
    expect((dashCall.structuredContent as any)?.kpis?.openServiceTickets).toBe(25);
    expect((dashCall.structuredContent as any)?.projects).toHaveLength(1);

    // 2. cw_sla_performance
    const slaCall = await mcpClient.callTool({
      name: 'cw_sla_performance',
      arguments: { dateFrom: '2026-12-01', dateTo: '2026-12-10' },
    });
    const sla = parseToolText(slaCall);
    expect(sla.summary.slaCompliancePercent).toBe(50);
    expect(sla.summary.avgRespondMinutes).toBe(27.5);
    expect(sla.breachedTickets).toHaveLength(1);
    expect((slaCall.structuredContent as any)?._view).toBe('sla_performance');

    // 3. cw_renewal_radar (captures true additions MRR even when billAmount=0!)
    const ren = parseToolText(
      await mcpClient.callTool({ name: 'cw_renewal_radar', arguments: { daysAhead: 90 } })
    );
    expect(ren.summary.expiringAgreementsCount).toBe(1);
    expect(ren.summary.atRiskAgreementRevenue).toBe(1200);
    expect(ren.agreements[0].monthlyRecurringRevenue).toBe(1200);
    expect(ren.agreements[0].bucket).toBe('urgent_30d');
    expect(ren.configurations[0].bucket).toBe('expired');

    // 4. cw_tech_workload
    const wl = parseToolText(
      await mcpClient.callTool({
        name: 'cw_tech_workload',
        arguments: { dateFrom: '2026-12-07', dateTo: '2026-12-11' },
      })
    );
    expect(wl.technicians[0].identifier).toBe('amorgan');
    expect(wl.technicians[0].openServiceTickets).toBe(2);
    expect(wl.technicians[0].openProjectTickets).toBe(1);
    expect(wl.technicians[0].slaBreachedTickets).toBe(1);

    // 5. cw_time_entry_audit (detects short note, deducted hours, overlap, stale unapproved)
    const tea = parseToolText(
      await mcpClient.callTool({
        name: 'cw_time_entry_audit',
        arguments: { dateFrom: '2026-12-01', dateTo: '2026-12-10', staleUnapprovedDays: 3 },
      })
    );
    expect(tea.summary.missingOrShortNotesCount).toBe(1);
    expect(tea.summary.deductedHoursCount).toBe(1);
    expect(tea.summary.overlappingPairsCount).toBe(1);
    expect(tea.overlaps[0].overlapMinutes).toBe(60);

    // 6. cw_survey_results
    const csat = parseToolText(
      await mcpClient.callTool({
        name: 'cw_survey_results',
        arguments: { lowScoreThreshold: 5 },
      })
    );
    expect(csat.summary.totalResponses).toBe(2);
    expect(csat.summary.avgPoints).toBe(6);
    expect(csat.summary.contactMeRequestedCount).toBe(1);
    expect(csat.summary.lowScoreCount).toBe(1);

    // 7. cw_client_risk_radar
    const risk = parseToolText(
      await mcpClient.callTool({ name: 'cw_client_risk_radar', arguments: { limit: 10 } })
    );
    expect(risk.accounts[0].companyName).toBe('Acme Corp');
    expect(risk.accounts[0].overdueBalance).toBe(2500);
    expect(risk.accounts[0].slaBreached).toBe(1);

    // 8. cw_compare_periods
    const cmp = parseToolText(
      await mcpClient.callTool({
        name: 'cw_compare_periods',
        arguments: {
          currentFrom: '2026-12-01',
          currentTo: '2026-12-10',
          previousFrom: '2026-11-01',
          previousTo: '2026-11-10',
        },
      })
    );
    expect(cmp.comparison.ticketsCreated.current).toBe(25);
    expect(cmp.comparison.totalHours.current).toBe(4);

    // 8b. cw_service_noise_report + excludeBoards
    const noiseCall = await mcpClient.callTool({
      name: 'cw_service_noise_report',
      arguments: { dateFrom: '2026-12-01', dateTo: '2026-12-10' },
    });
    const noise = parseToolText(noiseCall);
    expect(noise.summary.totalTickets).toBe(2);
    expect(noise.byBoard[0].name).toBe('Help Desk');
    expect((noiseCall.structuredContent as any)?._view).toBe('service_noise_report');

    const noiseExcluded = parseToolText(
      await mcpClient.callTool({
        name: 'cw_service_noise_report',
        arguments: { dateFrom: '2026-12-01', dateTo: '2026-12-10', excludeBoards: ['Help'] },
      })
    );
    expect(noiseExcluded.summary.totalTickets).toBe(0);

    // 9. cw_server_diagnostics + cache flush + live telemetry
    const diag = parseToolText(
      await mcpClient.callTool({ name: 'cw_server_diagnostics', arguments: { clearCache: true } })
    );
    expect(diag.version).toBe('4.4.0');
    expect(diag.registeredToolsCount).toBe(69);
    expect(diag.cacheCleared).toBe(true);
    expect(diag.apiTelemetry.totalRequests).toBeGreaterThan(10);
    expect(diag.apiTelemetry.maxConcurrent).toBeGreaterThanOrEqual(1);

    // 10. Custom fields resource & board statuses template + new prompts
    const cfRes = await mcpClient.readResource({ uri: 'connectwise://custom-fields' });
    const cfJson = JSON.parse((cfRes.contents[0] as { text: string }).text);
    expect(cfJson.count).toBe(2);
    expect(cfJson.byScreen.Company).toHaveLength(1);

    const bsRes = await mcpClient.readResource({ uri: 'connectwise://board/5/statuses' });
    const bsJson = JSON.parse((bsRes.contents[0] as { text: string }).text);
    expect(bsJson.count).toBe(2);

    const dispatchPrompt = await mcpClient.getPrompt({
      name: 'morning-dispatch-brief',
      arguments: { board: 'Help Desk' },
    });
    expect((dispatchPrompt.messages[0]?.content as { text: string }).text).toContain('cw_tech_workload');

    // Executive toolset filter check
    const execSet = resolveAllowedTools('executive');
    expect(execSet?.has('cw_sla_performance')).toBe(true);
    expect(execSet?.has('cw_open_dashboard')).toBe(true);

    expect(methods.length).toBeGreaterThan(20);
    expect(methods.every((m) => m === 'GET')).toBe(true);
  });

  it('exports CSV and Markdown safely with formula-injection neutralization', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-export-test-'));
    const prevDir = process.env.CONNECTWISE_EXPORT_DIR;
    process.env.CONNECTWISE_EXPORT_DIR = tmpDir;
    cleanups.push(async () => {
      if (prevDir === undefined) delete process.env.CONNECTWISE_EXPORT_DIR;
      else process.env.CONNECTWISE_EXPORT_DIR = prevDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // Unit checks on flattening + CSV neutralization
    const flat = flattenRecordForExport({
      id: 1,
      summary: '=SUM(A1:A2)',
      company: { id: 10, name: 'Acme, Inc.' },
      delta: -5.25,
    });
    const csv = serializeRowsToCsv([flat], ['id', 'summary', 'company', 'delta']);
    expect(csv).toContain(`'=SUM(A1:A2)`);
    expect(csv).toContain(`"Acme, Inc."`);
    expect(csv).toContain('-5.25');

    const md = serializeRowsToMarkdown([flat], ['id', 'company'], 'Test Export');
    expect(md).toContain('# Test Export');
    expect(md).toContain('| 1 | Acme, Inc. |');

    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify([
          { id: 101, summary: 'VPN down', company: { name: 'Acme' } },
          { id: 102, summary: 'Printer jam', company: { name: 'Beta' } },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const { mcpClient } = await setup(fetchMock as unknown as typeof fetch);

    const exportRes = parseToolText(
      await mcpClient.callTool({
        name: 'cw_export_data',
        arguments: {
          path: '/service/tickets',
          format: 'csv',
          filename: '../escape-attempt/tickets',
        },
      })
    );
    expect(exportRes.exported).toBe(true);
    expect(exportRes.rowCount).toBe(2);
    expect(exportRes.filePath.startsWith(fs.realpathSync(tmpDir))).toBe(true);
    expect(fs.existsSync(exportRes.filePath)).toBe(true);
    const written = fs.readFileSync(exportRes.filePath, 'utf8');
    expect(written).toContain('VPN down');

    // Also test app-only cw_app_export_table (visibility: ["app"])
    const appExport = await mcpClient.callTool({
      name: 'cw_app_export_table',
      arguments: {
        title: 'Board Health Snapshot',
        format: 'markdown',
        columns: ['id', 'summary'],
        rows: [{ id: 101, summary: 'VPN down' }],
      },
    });
    const appData = parseToolText(appExport);
    expect(appData.exported).toBe(true);
    expect(appData.fileUri).toMatch(/^file:\/\//);
    expect(fs.existsSync(appData.filePath)).toBe(true);
  });
});
