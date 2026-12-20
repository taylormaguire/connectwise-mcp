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

describe('Expanded ConnectWise MCP (domain tools, 360° analytics, prompts, dynamic resources)', () => {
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
    const mcpClient = new Client({ name: 'vitest-expanded', version: '1.0.0' });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
    });

    return { mcpClient };
  }

  it('runs domain tools (agreements, invoices, expenses, configs, opportunities, reports, audittrail) strictly via GET', async () => {
    const methods: string[] = [];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      methods.push(init?.method ?? 'GET');

      if (url.includes('/finance/agreements/77/additions')) {
        return new Response(
          JSON.stringify([
            { id: 1, product: { identifier: 'M365' }, billedQuantity: 20, extPrice: 400, extCost: 250 },
            { id: 2, product: { identifier: 'EDR' }, billedQuantity: 20, extPrice: 200, extCost: 80 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/finance/agreements/77/workroles')) {
        return new Response(JSON.stringify([{ id: 9, workRole: { name: 'Engineer' }, rate: 150 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/finance/agreements/77')) {
        return new Response(JSON.stringify({ id: 77, name: 'Managed IT', billAmount: 3500 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/finance/invoices/500/payments')) {
        return new Response(JSON.stringify([{ id: 1, amount: 500, paymentDate: '2026-12-02' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/finance/invoices/500')) {
        return new Response(JSON.stringify({ id: 500, invoiceNumber: 'INV-500', total: 1000, balance: 500 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/expense/entries')) {
        return new Response(
          JSON.stringify([{ id: 1, amount: 45.5 }, { id: 2, amount: 14.5 }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/company/configurations')) {
        return new Response(JSON.stringify([{ id: 300, name: 'FW-01', serialNumber: 'SN123' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/sales/opportunities/88/forecast')) {
        return new Response(JSON.stringify([{ id: 1, recurringTotal: 12000 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/sales/opportunities/88/notes')) {
        return new Response(JSON.stringify([{ id: 2, text: 'Proposal sent' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/sales/opportunities/88')) {
        return new Response(JSON.stringify({ id: 88, name: 'Cloud Migration' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/system/reports/Service')) {
        return new Response(
          JSON.stringify({
            column_definitions: [{ TicketNbr: { type: 'Numeric' } }, { Status: { type: 'Text' } }],
            row_values: [[1234, 'Open']],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/system/reports')) {
        return new Response(JSON.stringify([{ name: 'Service' }, { name: 'Time' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/system/audittrail')) {
        return new Response(
          JSON.stringify([{ text: 'Status changed to Closed', enteredBy: 'amorgan', enteredDate: '2026-12-05T10:00:00Z' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const { mcpClient } = await setup(fetchMock as unknown as typeof fetch);

    // 1. cw_get_agreement
    const ag = parseToolText(
      await mcpClient.callTool({ name: 'cw_get_agreement', arguments: { agreementId: 77 } })
    );
    expect(ag.additionsSummary.totalExtPrice).toBe(600);
    expect(ag.additionsSummary.totalExtCost).toBe(330);
    expect(ag.additionsSummary.totalGrossProfit).toBe(270);

    // 2. cw_list_invoices (single invoice deep fetch)
    const inv = parseToolText(
      await mcpClient.callTool({ name: 'cw_list_invoices', arguments: { invoiceId: 500 } })
    );
    expect(inv.invoice.invoiceNumber).toBe('INV-500');
    expect(inv.payments.data[0].amount).toBe(500);

    // 3. cw_list_expenses
    const exp = parseToolText(
      await mcpClient.callTool({ name: 'cw_list_expenses', arguments: { recordType: 'entries' } })
    );
    expect(exp.pageTotalAmount).toBe(60);

    // 4. cw_list_configurations
    const cfg = parseToolText(
      await mcpClient.callTool({
        name: 'cw_list_configurations',
        arguments: { managedIdentifier: 'rmm-123' },
      })
    );
    expect(cfg.data[0].name).toBe('FW-01');

    // 5. cw_list_opportunities (single deep fetch)
    const opp = parseToolText(
      await mcpClient.callTool({ name: 'cw_list_opportunities', arguments: { opportunityId: 88 } })
    );
    expect(opp.forecast.data[0].recurringTotal).toBe(12000);
    expect(opp.notes.data[0].text).toBe('Proposal sent');

    // 6. cw_run_report (list + run)
    const repList = parseToolText(
      await mcpClient.callTool({ name: 'cw_run_report', arguments: { action: 'list' } })
    );
    expect(repList.reports).toEqual(['Service', 'Time']);

    const repRun = parseToolText(
      await mcpClient.callTool({
        name: 'cw_run_report',
        arguments: { action: 'run', reportName: 'Service' },
      })
    );
    expect(repRun.rows).toEqual([{ TicketNbr: 1234, Status: 'Open' }]);

    // 7. cw_get_audit_trail
    const audit = parseToolText(
      await mcpClient.callTool({
        name: 'cw_get_audit_trail',
        arguments: { type: 'Ticket', id: 1234 },
      })
    );
    expect(audit.data[0].enteredBy).toBe('amorgan');

    expect(methods.length).toBeGreaterThan(8);
    expect(methods.every((m) => m === 'GET')).toBe(true);
  });

  it('computes accurate metrics across all 5 composite analytics tools + prompts + dynamic resources', async () => {
    const methods: string[] = [];
    let boardsFetchCount = 0;

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      methods.push(init?.method ?? 'GET');

      if (url.includes('/system/members')) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              identifier: 'amorgan',
              firstName: 'Alex',
              lastName: 'Smith',
              dailyCapacity: 8,
              licenseClass: 'F',
              requireTimeSheetEntryFlag: true,
              defaultDepartment: { name: 'Service' },
            },
            {
              id: 2,
              identifier: 'jdoe',
              firstName: 'Jane',
              lastName: 'Doe',
              dailyCapacity: 8,
              licenseClass: 'F',
              requireTimeSheetEntryFlag: true,
              defaultDepartment: { name: 'Service' },
            },
            {
              id: 3,
              identifier: 'api-bot',
              firstName: 'API',
              lastName: 'User',
              licenseClass: 'A',
              requireTimeSheetEntryFlag: true,
            },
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
              company: { id: 10, name: 'Acme Corp' },
              chargeToType: 'ServiceTicket',
              workType: { name: 'Regular' },
              timeStart: '2026-12-07T09:00:00Z',
              actualHours: 6,
              hoursDeduct: 0,
              hoursBilled: 6,
              billableOption: 'Billable',
            },
            {
              id: 2,
              member: { id: 1, identifier: 'amorgan' },
              company: { id: 10, name: 'Acme Corp' },
              chargeToType: 'ServiceTicket',
              workType: { name: 'Internal' },
              timeStart: '2026-12-08T10:00:00Z',
              actualHours: 2,
              hoursDeduct: 0,
              hoursBilled: 0,
              billableOption: 'DoNotBill',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/time/sheets')) {
        return new Response(
          JSON.stringify([
            {
              id: 100,
              member: { id: 1, identifier: 'amorgan', name: 'Alex Morgan' },
              year: 2026,
              period: 49,
              dateStart: '2026-12-07',
              dateEnd: '2026-12-13',
              status: 'Open',
              hours: 32,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/company/companies/10')) {
        return new Response(JSON.stringify({ id: 10, name: 'Acme Corp', identifier: 'ACME' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/company/companies')) {
        return new Response(JSON.stringify([{ id: 10, name: 'Acme Corp', identifier: 'ACME' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/finance/agreements')) {
        return new Response(JSON.stringify([{ id: 77, name: 'Managed IT', billAmount: 5000 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/finance/invoices')) {
        // Simulate partial 403 permission error on invoices — company overview must still succeed!
        return new Response(JSON.stringify({ message: 'Forbidden' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/company/configurations/count')) {
        return new Response(JSON.stringify({ count: 48 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/company/contacts')) {
        return new Response(JSON.stringify([{ id: 200, firstName: 'Bob', lastName: 'Boss' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/service/boards/5/statuses')) {
        return new Response(
          JSON.stringify([{ id: 1, name: 'New' }, { id: 2, name: 'In Progress' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/service/boards')) {
        boardsFetchCount += 1;
        return new Response(
          JSON.stringify([
            { id: 5, name: 'Help Desk', projectFlag: false },
            { id: 6, name: 'Projects', projectFlag: true },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/service/tickets/count')) {
        return new Response(JSON.stringify({ count: 2 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/service/tickets')) {
        return new Response(
          JSON.stringify([
            {
              id: 501,
              summary: 'Stale unassigned ticket',
              company: { name: 'Acme Corp' },
              status: { name: 'New' },
              priority: { name: 'Priority 2' },
              isInSla: false,
              slaStatus: 'Breached',
              _info: { lastUpdated: '2026-10-01T00:00:00Z', dateEntered: '2026-09-25T00:00:00Z' },
            },
            {
              id: 502,
              summary: 'Active assigned ticket',
              company: { name: 'Acme Corp' },
              status: { name: 'In Progress' },
              priority: { name: 'Priority 3' },
              owner: { identifier: 'amorgan' },
              isInSla: true,
              _info: { lastUpdated: new Date().toISOString(), dateEntered: new Date().toISOString() },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/project/projects/42/phases')) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              wbsCode: '1',
              description: 'Discovery',
              status: { name: 'In Progress' },
              deadlineDate: '2026-01-01T00:00:00Z',
              markAsMilestoneFlag: true,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/project/projects/42/teamMembers')) {
        return new Response(JSON.stringify([{ id: 1, member: { identifier: 'amorgan' } }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/project/projects/42/notes')) {
        return new Response(JSON.stringify([{ id: 1, text: 'On track' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/project/projects/42')) {
        return new Response(
          JSON.stringify({ id: 42, name: 'M365 Cutover', budgetHours: 20, actualHours: 25 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/project/projects')) {
        return new Response(JSON.stringify([{ id: 42, name: 'M365 Cutover' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/project/tickets')) {
        return new Response(
          JSON.stringify([
            { id: 901, summary: 'Prep tenant', status: { name: 'Closed' }, closedFlag: true, owner: { identifier: 'amorgan' } },
            { id: 902, summary: 'Migrate mail', status: { name: 'Open' }, closedFlag: false, owner: { identifier: 'amorgan' } },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/system/reports')) {
        return new Response(JSON.stringify([{ name: 'Service' }, { name: 'Time' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const { mcpClient } = await setup(fetchMock as unknown as typeof fetch);

    // 1. cw_member_time_summary (Mon Dec 7 - Fri Dec 11 = 5 business days * 8h = 40h capacity)
    const timeSum = parseToolText(
      await mcpClient.callTool({
        name: 'cw_member_time_summary',
        arguments: { memberSearch: 'Alex', dateFrom: '2026-12-07', dateTo: '2026-12-11' },
      })
    );
    expect(timeSum.totals.actualHours).toBe(8);
    expect(timeSum.totals.billableHours).toBe(6);
    expect(timeSum.totals.doNotBillHours).toBe(2);
    expect(timeSum.totals.billablePercent).toBe(75);
    expect(timeSum.totals.expectedCapacityHours).toBe(40);
    expect(timeSum.totals.utilizationPercent).toBe(20);
    expect(timeSum.totals.billableUtilizationPercent).toBe(15);

    // 2. cw_timesheet_audit (jdoe missing, api-bot excluded, amorgan open & under 40h)
    const tsAudit = parseToolText(
      await mcpClient.callTool({
        name: 'cw_timesheet_audit',
        arguments: { dateFrom: '2026-12-07', dateTo: '2026-12-13', minExpectedHours: 40 },
      })
    );
    expect(tsAudit.summary.missingTimesheetCount).toBe(1);
    expect(tsAudit.missingTimesheets[0].identifier).toBe('jdoe');
    expect(tsAudit.summary.openCount).toBe(1);
    expect(tsAudit.summary.underExpectedHoursCount).toBe(1);
    expect(tsAudit.underExpectedHours[0].hoursShort).toBe(8);

    // 3. cw_company_overview (partial 403 on invoices isolated cleanly)
    const co = parseToolText(
      await mcpClient.callTool({
        name: 'cw_company_overview',
        arguments: { companyName: 'Acme' },
      })
    );
    expect(co.company.id).toBe(10);
    expect(co.agreements.totalBillAmount).toBe(5000);
    expect(co.serviceTickets.openCount).toBe(2);
    expect(co.activeConfigurationsCount).toBe(48);
    expect(co.invoices.error).toMatch(/HTTP 403/);

    // 4. cw_get_project_overview
    const proj = parseToolText(
      await mcpClient.callTool({
        name: 'cw_get_project_overview',
        arguments: { projectId: 42 },
      })
    );
    expect(proj.hoursHealth.burnPercent).toBe(125);
    expect(proj.hoursHealth.overBudget).toBe(true);
    expect(proj.phases.overduePhaseCount).toBe(1);
    expect(proj.tickets.completionPercent).toBe(50);

    // 5. cw_board_health
    const board = parseToolText(
      await mcpClient.callTool({
        name: 'cw_board_health',
        arguments: { boardName: 'Help', staleDays: 7 },
      })
    );
    expect(board.board.id).toBe(5);
    expect(board.summary.unassignedCount).toBe(1);
    expect(board.summary.slaAtRiskCount).toBe(1);
    expect(board.summary.staleCount).toBe(1);

    // 6. Dynamic Resources (boards should hit cache from cw_board_health!)
    const boardsRes = await mcpClient.readResource({ uri: 'connectwise://boards' });
    const boardsJson = JSON.parse((boardsRes.contents[0] as { text: string }).text);
    expect(boardsJson.serviceBoards).toHaveLength(1);
    expect(boardsJson.projectBoards).toHaveLength(1);
    expect(boardsFetchCount).toBe(1); // Verified TTL cache hit!

    const membersRes = await mcpClient.readResource({ uri: 'connectwise://members/active' });
    const membersJson = JSON.parse((membersRes.contents[0] as { text: string }).text);
    expect(membersJson.count).toBe(3);

    const reportsRes = await mcpClient.readResource({ uri: 'connectwise://reports' });
    const reportsJson = JSON.parse((reportsRes.contents[0] as { text: string }).text);
    expect(reportsJson.reports).toEqual(['Service', 'Time']);

    // 7. MCP Prompts
    const promptRes = await mcpClient.getPrompt({
      name: 'client-qbr-prep',
      arguments: { company: 'Acme Corp', daysBack: '90' },
    });
    expect(promptRes.messages[0]?.content.type).toBe('text');
    expect((promptRes.messages[0]?.content as { text: string }).text).toContain('cw_company_overview');

    const triagePrompt = await mcpClient.getPrompt({
      name: 'ticket-triage',
      arguments: { board: 'Help Desk' },
    });
    expect((triagePrompt.messages[0]?.content as { text: string }).text).toContain('cw_board_health');

    // Every single HTTP call was strictly GET
    expect(methods.length).toBeGreaterThan(15);
    expect(methods.every((m) => m === 'GET')).toBe(true);
  });
});
