import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectWiseReadOnlyClient } from '../src/api/client.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import { runPermissionProbes } from '../src/cli/doctor.js';
import {
  patchCodexTomlConfig,
  patchJsonMcpConfig,
} from '../src/cli/install-client.js';
import type { ConnectWiseConfig } from '../src/config/credentials.js';
import { createConnectWiseMcpServer } from '../src/tools/register.js';
import { resolveAllowedTools } from '../src/tools/toolsets.js';
import { startHttpMcpServer } from '../src/transport/http.js';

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

describe('Intelligence tools, Resource Templates, Toolsets, HTTP Transport & CLIs', () => {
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
    const mcpClient = new Client({ name: 'vitest-v12', version: '1.2.0' });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
    });

    return { mcpClient, apiClient };
  }

  it('runs all 8 new intelligence/ops tools + 4 resource templates strictly via GET', async () => {
    const methods: string[] = [];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      methods.push(init?.method ?? 'GET');

      // Global search & company/project/ticket endpoints
      if (url.includes('/company/companies/10')) {
        return new Response(JSON.stringify({ id: 10, name: 'Acme Corp' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/company/companies')) {
        return new Response(JSON.stringify([{ id: 10, name: 'Acme Corp' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/company/contacts')) {
        return new Response(JSON.stringify([{ id: 20, firstName: 'Alice', lastName: 'Acme' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/company/configurations')) {
        return new Response(JSON.stringify([{ id: 30, name: 'ACME-FW01', serialNumber: 'SN999' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/service/tickets/count')) {
        return new Response(JSON.stringify({ count: 3 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/service/tickets/101/allNotes')) {
        return new Response(JSON.stringify([{ id: 1, text: 'Root cause found' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/service/tickets/101/tasks')) {
        return new Response(JSON.stringify([{ id: 2, notes: 'Confirm fix' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/service/tickets/101')) {
        return new Response(JSON.stringify({ id: 101, summary: 'Acme VPN issue' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/service/tickets')) {
        return new Response(JSON.stringify([{ id: 101, summary: 'Acme VPN issue' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/project/tickets')) {
        return new Response(JSON.stringify([{ id: 201, summary: 'Acme Firewall Cutover' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/project/projects/42/phases')) {
        return new Response(JSON.stringify([{ id: 1, wbsCode: '1', description: 'Build' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/project/projects/42/teamMembers')) {
        return new Response(JSON.stringify([{ id: 1, member: { identifier: 'amorgan' } }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/project/projects/42/notes')) {
        return new Response(JSON.stringify([{ id: 1, text: 'Kickoff done' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/project/projects/42')) {
        return new Response(JSON.stringify({ id: 42, name: 'Acme Refresh' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/project/projects')) {
        return new Response(JSON.stringify([{ id: 42, name: 'Acme Refresh' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      // Agreement profitability
      if (url.includes('/finance/agreements/77/additions')) {
        return new Response(
          JSON.stringify([
            { id: 1, extPrice: 1000, extCost: 400, billCustomer: 'Billable' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/finance/agreements/77')) {
        return new Response(
          JSON.stringify({ id: 77, name: 'Managed Gold', billAmount: 3000 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/finance/agreements')) {
        return new Response(JSON.stringify([{ id: 77, name: 'Managed Gold', billAmount: 3000 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/time/entries')) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              member: { identifier: 'amorgan' },
              company: { name: 'Acme Corp' },
              workType: { name: 'Support' },
              actualHours: 10,
              hoursBilled: 10,
              hourlyCost: '50',
              hourlyRate: 150,
              extendedInvoiceAmount: 1500,
              billableOption: 'Billable',
              status: 'Open',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/time/sheets')) {
        return new Response(JSON.stringify([{ id: 9, status: 'Open', hours: 16 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/expense/entries')) {
        return new Response(
          JSON.stringify([{ id: 1, amount: 100, billAmount: 120, company: { name: 'Acme Corp' } }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/finance/accounting/unpostedinvoices')) {
        return new Response(JSON.stringify([{ id: 1, invoiceNumber: 'UNP-1', total: 2500 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/finance/accounting/unpostedexpenses')) {
        return new Response(JSON.stringify([{ id: 1, total: 75 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      // Team availability
      if (url.includes('/system/members')) {
        return new Response(
          JSON.stringify([
            { id: 1, identifier: 'amorgan', firstName: 'Alex', lastName: 'Smith', dailyCapacity: 8, hourlyCost: 50, licenseClass: 'F' },
            { id: 2, identifier: 'jdoe', firstName: 'Jane', lastName: 'Doe', dailyCapacity: 8, hourlyCost: 60, licenseClass: 'F' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/schedule/entries')) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              member: { id: 1, identifier: 'amorgan' },
              dateStart: '2026-12-07T09:00:00Z',
              dateEnd: '2026-12-07T13:00:00Z', // 4 hours scheduled
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      // KB
      if (url.includes('/service/knowledgeBaseArticles')) {
        return new Response(
          JSON.stringify([{ id: 1, title: 'VPN Reset SOP', resolution: 'Restart tunnel' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/service/knowledgeBaseCategories')) {
        return new Response(JSON.stringify([{ id: 1, name: 'Networking' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      // Documents (text + binary refusal)
      if (url.includes('/system/documents/701/download')) {
        return new Response('hostname=fw01\nuptime=99.9%\n', {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }
      if (url.includes('/system/documents/701')) {
        return new Response(
          JSON.stringify({ id: 701, title: 'Firewall log', fileName: 'fw.log', imageFlag: false }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/system/documents/702')) {
        return new Response(
          JSON.stringify({ id: 702, title: 'Diagram', fileName: 'network.png', imageFlag: true }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      // Procurement
      if (url.includes('/procurement/products/801/pickingShippingDetails')) {
        return new Response(
          JSON.stringify([{ id: 1, quantity: 2, shippedQuantity: 1, trackingNumber: '1Z999' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/procurement/products/801')) {
        return new Response(JSON.stringify({ id: 801, description: 'Meraki MX85' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/sales/orders')) {
        return new Response(JSON.stringify([{ id: 1, total: 4200 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/procurement/purchaseorders')) {
        return new Response(JSON.stringify([{ id: 2, poNumber: 'PO-100', closedFlag: false }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/procurement/products')) {
        return new Response(JSON.stringify([{ id: 801, needToPurchaseFlag: true }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      // Workflows
      if (url.includes('/system/workflows/99/events/5/actions')) {
        return new Response(
          JSON.stringify([{ id: 1, notifyType: { name: 'Email' }, subject: 'Stale ticket alert' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/system/workflows/99/events')) {
        return new Response(
          JSON.stringify([{ id: 5, name: 'Stale 7d', eventCondition: 'Age > 7' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/system/workflows/99')) {
        return new Response(JSON.stringify({ id: 99, name: 'Auto-Escalate', activateFlag: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const { mcpClient } = await setup(fetchMock as unknown as typeof fetch);

    // 1. cw_global_search
    const gs = parseToolText(
      await mcpClient.callTool({ name: 'cw_global_search', arguments: { query: 'Acme' } })
    );
    expect(gs.totalHits).toBe(6);

    // 2. cw_agreement_profitability
    const prof = parseToolText(
      await mcpClient.callTool({
        name: 'cw_agreement_profitability',
        arguments: { agreementId: 77, dateFrom: '2026-12-01', dateTo: '2026-12-31' },
      })
    );
    expect(prof.revenue.monthlyRecurringRevenue).toBe(4000);
    expect(prof.costs.laborCost).toBe(500);
    expect(prof.costs.expenseCost).toBe(100);
    expect(prof.profitability.totalHours).toBe(10);
    expect(prof.profitability.grossMarginPercent).toBeGreaterThan(70);

    // 3. cw_billing_wip_summary
    const wip = parseToolText(
      await mcpClient.callTool({ name: 'cw_billing_wip_summary', arguments: {} })
    );
    expect(wip.unbilledBillableTime.estimatedAmount).toBe(1500);
    expect(wip.unbilledBillableExpenses.totalBillAmount).toBe(120);
    expect(wip.unpostedInvoices.totalAmount).toBe(2500);
    expect(wip.unpostedExpenses.totalAmount).toBe(75);

    // 4. cw_team_availability (single Monday = 8h cap: jdoe has 8h free, amorgan has 4h free)
    const avail = parseToolText(
      await mcpClient.callTool({
        name: 'cw_team_availability',
        arguments: { dateFrom: '2026-12-07', dateTo: '2026-12-07' },
      })
    );
    expect(avail.members[0].identifier).toBe('jdoe');
    expect(avail.members[0].availableHours).toBe(8);
    expect(avail.members[1].identifier).toBe('amorgan');
    expect(avail.members[1].scheduledHours).toBe(4);
    expect(avail.members[1].availableHours).toBe(4);

    // 5. cw_search_knowledge_base
    const kb = parseToolText(
      await mcpClient.callTool({
        name: 'cw_search_knowledge_base',
        arguments: { query: 'VPN', includeCategories: true },
      })
    );
    expect(kb.data[0].title).toBe('VPN Reset SOP');
    expect(kb.categories[0].name).toBe('Networking');

    // 6. cw_list_documents (text preview + binary image refusal)
    const docTxt = parseToolText(
      await mcpClient.callTool({
        name: 'cw_list_documents',
        arguments: { documentId: 701, previewText: true },
      })
    );
    expect(docTxt.textPreview.text).toContain('hostname=fw01');

    const docImg = parseToolText(
      await mcpClient.callTool({
        name: 'cw_list_documents',
        arguments: { documentId: 702, previewText: true },
      })
    );
    expect(docImg.textPreview.skipped).toBe(true);

    // 7. cw_procurement_tracker
    const procProd = parseToolText(
      await mcpClient.callTool({
        name: 'cw_procurement_tracker',
        arguments: { productId: 801 },
      })
    );
    expect(procProd.pickingShippingDetails.data[0].trackingNumber).toBe('1Z999');

    // 8. cw_inspect_workflows
    const wf = parseToolText(
      await mcpClient.callTool({
        name: 'cw_inspect_workflows',
        arguments: { workflowId: 99 },
      })
    );
    expect(wf.events[0].actions[0].subject).toBe('Stale ticket alert');

    // 9. Resource templates + completion
    const tRes = await mcpClient.readResource({ uri: 'connectwise://ticket/101' });
    expect(JSON.parse((tRes.contents[0] as { text: string }).text).notes[0].text).toBe(
      'Root cause found'
    );

    const cRes = await mcpClient.readResource({ uri: 'connectwise://company/10' });
    expect(JSON.parse((cRes.contents[0] as { text: string }).text).openServiceTicketsCount).toBe(3);

    const pRes = await mcpClient.readResource({ uri: 'connectwise://project/42' });
    expect(JSON.parse((pRes.contents[0] as { text: string }).text).phases[0].description).toBe(
      'Build'
    );

    const mRes = await mcpClient.readResource({ uri: 'connectwise://member/amorgan' });
    expect(JSON.parse((mRes.contents[0] as { text: string }).text).recentTimesheets[0].id).toBe(9);

    const comp = await mcpClient.complete({
      ref: { type: 'ref/resource', uri: 'connectwise://member/{identifier}' },
      argument: { name: 'identifier', value: 'am' },
    });
    expect(comp.completion.values).toContain('amorgan');

    expect(methods.length).toBeGreaterThan(20);
    expect(methods.every((m) => m === 'GET')).toBe(true);
  });

  it('filters tools accurately by --toolset profile', async () => {
    const coreSet = resolveAllowedTools('core');
    expect(coreSet?.size).toBe(14);
    expect(() => resolveAllowedTools('nonexistent')).toThrow(/Unknown toolset/i);

    const { mcpClient } = await setup(vi.fn() as unknown as typeof fetch, 'core');
    const { tools } = await mcpClient.listTools();
    expect(tools).toHaveLength(14);
    expect(tools.some((t) => t.name === 'cw_global_search')).toBe(true);
    expect(tools.some((t) => t.name === 'cw_inspect_workflows')).toBe(false);
  });

  it('serves Streamable HTTP with Bearer auth, /health, and MCP client calls', async () => {
    const catalog = ConnectWiseCatalog.loadDefault();
    const apiClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });

    await expect(
      startHttpMcpServer({ host: '0.0.0.0', noAuth: true, quiet: true, catalog, client: apiClient })
    ).rejects.toThrow(/Refusing --no-auth/i);

    const running = await startHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'super-secret-bearer',
      toolset: 'core',
      quiet: true,
      catalog,
      client: apiClient,
    });
    cleanups.push(() => running.close());

    // /health check
    const healthRes = await fetch(running.healthUrl);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { status: string; mode: string; toolCount?: number };
    expect(healthJson.status).toBe('ok');
    expect(healthJson.mode).toBe('read-only');
    expect(healthJson.toolCount).toBeUndefined();

    // Reject unauthenticated POST
    const unauthRes = await fetch(running.url, { method: 'POST', body: '{}' });
    expect(unauthRes.status).toBe(401);

    // Authenticated StreamableHTTPClientTransport call
    const transport = new StreamableHTTPClientTransport(new URL(running.url), {
      requestInit: {
        headers: { Authorization: 'Bearer super-secret-bearer' },
      },
    });
    const httpClient = new Client({ name: 'vitest-http-client', version: '1.0.0' });
    await httpClient.connect(transport);
    cleanups.push(async () => {
      await httpClient.close();
    });

    const { tools } = await httpClient.listTools();
    expect(tools).toHaveLength(14);

    const domains = parseToolText(
      await httpClient.callTool({ name: 'cw_list_domains', arguments: {} })
    );
    expect(domains.totalGetEndpoints).toBe(1734);
  });

  it('runs doctor permission probes and patches JSON/TOML client configs safely', async () => {
    const catalog = ConnectWiseCatalog.loadDefault();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/finance/invoices/count')) {
        return new Response(JSON.stringify({ message: 'No access' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ count: 12 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const apiClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const probes = await runPermissionProbes(apiClient);
    expect(probes).toHaveLength(14);
    expect(probes.filter((p) => p.ok)).toHaveLength(13);
    expect(probes.find((p) => p.path === '/finance/invoices/count')?.ok).toBe(false);

    // JSON config patch preserves existing servers
    const jsonOut = patchJsonMcpConfig(
      JSON.stringify({ mcpServers: { other: { command: 'foo', args: [] } }, theme: 'dark' }),
      'connectwise',
      { command: '/opt/homebrew/bin/node', args: ['/app/dist/index.js', '--toolset=core'] }
    );
    const parsedJson = JSON.parse(jsonOut);
    expect(parsedJson.theme).toBe('dark');
    expect(parsedJson.mcpServers.other.command).toBe('foo');
    expect(parsedJson.mcpServers.connectwise.args).toContain('--toolset=core');

    // TOML config patch preserves other sections and idempotently replaces existing connectwise block
    const existingToml = `model = "gpt-5"\n\n[mcp_servers.connectwise]\ncommand = "old"\nargs = ["old"]\n\n[mcp_servers.other]\ncommand = "keep"\n`;
    const tomlOut = patchCodexTomlConfig(existingToml, 'connectwise', {
      command: '/opt/homebrew/bin/node',
      args: ['/app/dist/index.js'],
      env: { CONNECTWISE_PROFILE: 'sandbox' },
    });
    expect(tomlOut).toContain('model = "gpt-5"');
    expect(tomlOut).toContain('[mcp_servers.other]');
    expect(tomlOut).not.toContain('command = "old"');
    expect(tomlOut).toContain('[mcp_servers.connectwise]');
    expect(tomlOut).toContain('[mcp_servers.connectwise.env]');
    expect(tomlOut).toContain('CONNECTWISE_PROFILE = "sandbox"');
  });
});
