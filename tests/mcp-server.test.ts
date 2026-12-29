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

describe('ConnectWise Read-Only MCP Server (end-to-end protocol)', () => {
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
    const mcpClient = new Client({ name: 'vitest-client', version: '1.0.0' });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
    });

    return { mcpClient };
  }

  it('advertises all 69 strictly CW-read-only tools (incl. 1 app-only), 21 prompts, 6 resources, and 6 templates', async () => {
    const { mcpClient } = await setup(vi.fn() as unknown as typeof fetch);

    const { tools } = await mcpClient.listTools();
    expect(tools).toHaveLength(69);

    const localWriteTools = new Set([
      'cw_export_data',
      'cw_app_export_table',
      'cw_generate_qbr_pack',
      'cw_executive_board_pack',
      'cw_capture_snapshot',
      'cw_manage_reconciliation_mappings',
      'cw_switch_profile',
    ]);

    for (const tool of tools) {
      expect(tool.annotations?.destructiveHint).toBe(false);
      if (localWriteTools.has(tool.name)) {
        expect(tool.annotations?.readOnlyHint).toBe(false);
      } else {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }
    }

    const { prompts } = await mcpClient.listPrompts();
    expect(prompts).toHaveLength(21);

    const { resources } = await mcpClient.listResources();
    expect(resources).toHaveLength(6);
    expect(resources.some((r) => r.uri === 'connectwise://query-guide')).toBe(true);
    expect(resources.some((r) => r.uri === 'ui://connectwise/dashboard.html')).toBe(true);

    const { resourceTemplates } = await mcpClient.listResourceTemplates();
    expect(resourceTemplates).toHaveLength(6);

    const guide = await mcpClient.readResource({ uri: 'connectwise://query-guide' });
    const text = guide.contents[0] && 'text' in guide.contents[0] ? guide.contents[0].text : '';
    expect(text).toContain('strictly read-only');
  });

  it('executes discovery, curated time entries, get ticket, and notes tools cleanly', async () => {
    const recordedRequests: Array<{ method: string; url: string }> = [];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      recordedRequests.push({ method: init?.method ?? 'GET', url });

      if (url.includes('/time/entries')) {
        return new Response(
          JSON.stringify([
            { id: 1, actualHours: 1.5, hoursBilled: 1.5, notes: 'Fixed firewall' },
            { id: 2, actualHours: 2.25, hoursBilled: 2.0, notes: 'Updated switch' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/service/tickets/999/allNotes')) {
        return new Response(JSON.stringify([{ id: 10, text: 'Initial triage note' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/service/tickets/999/tasks')) {
        return new Response(JSON.stringify([{ id: 20, notes: 'Verify backup' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/service/tickets/999/configurations')) {
        return new Response(JSON.stringify([{ id: 40, name: 'FW-HQ-01' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/system/documents')) {
        return new Response(JSON.stringify([{ id: 50, fileName: 'diagram.pdf' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/service/tickets/999')) {
        return new Response(JSON.stringify({ id: 999, summary: 'VPN outage' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/project/projects/55/notes')) {
        return new Response(JSON.stringify([{ id: 30, text: 'Kickoff completed' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const { mcpClient } = await setup(fetchMock as unknown as typeof fetch);

    // 1. Discovery
    const domainsRes = await mcpClient.callTool({ name: 'cw_list_domains', arguments: {} });
    const domainsJson = JSON.parse((domainsRes.content as Array<{ text: string }>)[0]!.text);
    expect(domainsJson.totalGetEndpoints).toBe(1734);

    // 2. Time entries + page hours summary
    const timeRes = await mcpClient.callTool({
      name: 'cw_list_time_entries',
      arguments: { memberIdentifier: 'amorgan', dateFrom: '2026-12-01', dateTo: '2026-12-06' },
    });
    const timeJson = JSON.parse((timeRes.content as Array<{ text: string }>)[0]!.text);
    expect(timeJson.pageHoursSummary.actualHours).toBe(3.75);
    expect(timeJson.pageHoursSummary.hoursBilled).toBe(3.5);

    // 3. Single ticket with parallel allNotes + tasks + configurations + documents
    const ticketRes = await mcpClient.callTool({
      name: 'cw_get_ticket',
      arguments: {
        ticketId: 999,
        includeNotes: true,
        includeTasks: true,
        includeConfigurations: true,
        includeDocuments: true,
      },
    });
    const ticketJson = JSON.parse((ticketRes.content as Array<{ text: string }>)[0]!.text);
    expect(ticketJson.ticket.summary).toBe('VPN outage');
    expect(ticketJson.notes.data[0].text).toBe('Initial triage note');
    expect(ticketJson.tasks.data[0].notes).toBe('Verify backup');
    expect(ticketJson.configurations.data[0].name).toBe('FW-HQ-01');
    expect(ticketJson.documents.data[0].fileName).toBe('diagram.pdf');

    // 4. Unified notes tool for project
    const notesRes = await mcpClient.callTool({
      name: 'cw_get_notes',
      arguments: { entityType: 'project', entityId: 55 },
    });
    const notesJson = JSON.parse((notesRes.content as Array<{ text: string }>)[0]!.text);
    expect(notesJson.data[0].text).toBe('Kickoff completed');

    // 5. Rejects non-allowlisted endpoint gracefully with isError=true
    const badRes = await mcpClient.callTool({
      name: 'cw_get',
      arguments: { path: '/service/tickets/search' },
    });
    expect(badRes.isError).toBe(true);

    // Verify EVERY outgoing HTTP request was strictly GET
    expect(recordedRequests.length).toBeGreaterThanOrEqual(5);
    expect(recordedRequests.every((r) => r.method === 'GET')).toBe(true);
  });
});
