import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectWiseReadOnlyClient } from '../src/api/client.js';
import {
  ConnectWiseWriteClient,
  parseWriteScopes,
} from '../src/api/write-client.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import type { ConnectWiseConfig } from '../src/config/credentials.js';
import { LocalInsightsStore } from '../src/storage/snapshots.js';
import { createConnectWiseMcpServer } from '../src/tools/register.js';
import { startHttpMcpServer } from '../src/transport/http.js';

const MOCK_CONFIG: ConnectWiseConfig = {
  baseUrl: 'https://staging.myconnectwise.net/v4_6_release/apis/3.0',
  companyId: 'sandbox_demo',
  publicKey: 'pub_sandbox',
  privateKey: 'priv_sandbox',
  clientId: '33333333-4444-5555-6666-777777777777',
  apiVersion: '2026.4',
  timeoutMs: 5000,
  profile: 'sandbox',
  source: 'env',
};

function parseToolText(res: Awaited<ReturnType<Client['callTool']>>): any {
  const first = (res.content as Array<{ text: string }>)[0]!;
  return JSON.parse(first.text);
}

describe('v4.2.0 — Default-OFF Opt-In Controlled Write Mode (100% offline mocked, zero live calls)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    delete process.env.CONNECTWISE_ENABLE_WRITES;
    delete process.env.CONNECTWISE_WRITE_SCOPES;
    delete process.env.CONNECTWISE_WRITE_ALLOWED_HOSTS;
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('keeps writes strictly OFF by default (0 write tools advertised) and gates scopes cleanly', async () => {
    const catalog = ConnectWiseCatalog.loadDefault();
    const store = new LocalInsightsStore(':memory:');
    const readClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      persistentStore: store,
    });

    // 1. Default server -> strictly read-only (69 tools, 0 write tools)
    const { server: roServer } = createConnectWiseMcpServer({
      catalog,
      client: readClient,
      store,
    });
    const roClient = new Client({ name: 'test-ro', version: '4.2.0' });
    const [roCt, roSt] = InMemoryTransport.createLinkedPair();
    await Promise.all([roServer.connect(roSt), roClient.connect(roCt)]);
    cleanups.push(async () => {
      await roClient.close();
      await roServer.close();
    });

    const roTools = (await roClient.listTools()).tools.map((t) => t.name);
    expect(roTools).toHaveLength(69);
    expect(roTools).not.toContain('cw_add_ticket_note');
    expect(roTools).not.toContain('cw_create_time_entry');
    expect(roTools).not.toContain('cw_update_ticket');
    expect(roTools).not.toContain('cw_apply_reconciliation_update');
    expect(roTools).not.toContain('cw_write_audit_log');
    expect(roTools).not.toContain('cw_rollback_write');
    expect(roTools).not.toContain('cw_batch_reconciliation_update');
    expect(roTools).not.toContain('cw_create_schedule_entry');
    expect(roTools).not.toContain('cw_create_expense_entry');

    const roDiag = parseToolText(await roClient.callTool({ name: 'cw_server_diagnostics', arguments: {} }));
    expect(roDiag.mode).toBe('strictly-read-only');
    expect(roDiag.writeMode.enabled).toBe(false);

    // 2. Default opt-in scopes (no --write-scopes) -> ONLY notes + time (+ audit reader = 4 tools)
    const defaultWriteClient = new ConnectWiseWriteClient({
      scopes: parseWriteScopes(undefined),
      configLoader: () => MOCK_CONFIG,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      defaultApiVersion: catalog.apiVersion,
      store,
    });
    const { server: scopedServer } = createConnectWiseMcpServer({
      catalog,
      client: readClient,
      writeClient: defaultWriteClient,
      store,
    });
    const scopedClient = new Client({ name: 'test-scoped', version: '4.2.0' });
    const [sCt, sSt] = InMemoryTransport.createLinkedPair();
    await Promise.all([scopedServer.connect(sSt), scopedClient.connect(sCt)]);
    cleanups.push(async () => {
      await scopedClient.close();
      await scopedServer.close();
      store.close();
    });

    const scopedTools = (await scopedClient.listTools()).tools.map((t) => t.name);
    expect(scopedTools).toHaveLength(74); // 69 + 5 (audit_log, rollback_write, ticket_note, project_note, time_entry)
    expect(scopedTools).toContain('cw_add_ticket_note');
    expect(scopedTools).toContain('cw_create_time_entry');
    expect(scopedTools).toContain('cw_rollback_write');
    expect(scopedTools).not.toContain('cw_create_ticket');
    expect(scopedTools).not.toContain('cw_update_ticket');
    expect(scopedTools).not.toContain('cw_update_project_ticket');
    expect(scopedTools).not.toContain('cw_apply_reconciliation_update');
    expect(scopedTools).not.toContain('cw_batch_reconciliation_update');
    expect(scopedTools).not.toContain('cw_create_schedule_entry');
    expect(scopedTools).not.toContain('cw_create_expense_entry');

    // 3. HTTP mode refuses --enable-writes with --no-auth
    await expect(
      startHttpMcpServer({
        host: '127.0.0.1',
        port: 0,
        noAuth: true,
        enableWrites: true,
        quiet: true,
      })
    ).rejects.toThrow(/Bearer authentication is mandatory/i);
  });

  it('enforces dry-run preview, single-use HMAC confirmation tokens, tamper/replay/expiry rejection, optimistic concurrency, host lock & SQLite write audit log', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    let currentTicketLastUpdated = '2026-12-19T10:00:00Z';

    const mockFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });

      // Never allow DELETE or PUT
      expect(method).not.toBe('DELETE');
      expect(method).not.toBe('PUT');

      if (method === 'GET' && url.pathname.endsWith('/service/tickets/123')) {
        return new Response(
          JSON.stringify({
            id: 123,
            summary: 'VPN drops on remote laptop',
            company: { id: 10, name: 'Acme Corp' },
            board: { id: 1, name: 'Help Desk' },
            status: { id: 1, name: 'New' },
            owner: { id: 5, identifier: 'amorgan' },
            priority: { id: 3, name: 'Priority 3 - Normal' },
            budgetHours: 2,
            _info: { lastUpdated: currentTicketLastUpdated },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (method === 'GET' && url.pathname.endsWith('/project/projects/456')) {
        return new Response(
          JSON.stringify({
            id: 456,
            name: 'Firewall Cutover',
            company: { id: 10, name: 'Acme Corp' },
            status: { name: 'In Progress' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (method === 'GET' && url.pathname.endsWith('/system/members')) {
        return new Response(
          JSON.stringify([
            { id: 5, identifier: 'amorgan', firstName: 'Alex', lastName: 'Smith' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (method === 'GET' && url.pathname.endsWith('/service/boards')) {
        return new Response(
          JSON.stringify([
            { id: 1, name: 'Help Desk', projectFlag: false, inactiveFlag: false },
            { id: 2, name: 'Escalations', projectFlag: false, inactiveFlag: false },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (method === 'GET' && url.pathname.endsWith('/company/companies')) {
        return new Response(
          JSON.stringify([{ id: 10, identifier: 'ACME', name: 'Acme Corp' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (method === 'GET' && url.pathname.endsWith('/finance/agreements/500/additions/900')) {
        return new Response(
          JSON.stringify({
            id: 900,
            product: { identifier: 'M365-BP' },
            description: 'Microsoft 365 Business Premium',
            quantity: 10,
            unitCost: 18,
            unitPrice: 22,
            billCustomer: 'Billable',
            _info: { lastUpdated: '2026-12-19T09:00:00Z' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (method === 'GET' && url.pathname.endsWith('/finance/agreements/500')) {
        return new Response(
          JSON.stringify({
            id: 500,
            name: 'Managed Gold',
            company: { id: 10, name: 'Acme Corp' },
            cancelledFlag: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (method === 'GET' && url.pathname.endsWith('/finance/agreements/501')) {
        return new Response(
          JSON.stringify({
            id: 501,
            name: 'Old Cancelled',
            company: { id: 10, name: 'Acme Corp' },
            cancelledFlag: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (method === 'POST' || method === 'PATCH') {
        return new Response(JSON.stringify({ id: 7777, ok: true, echoed: body }), {
          status: method === 'POST' ? 201 : 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const catalog = ConnectWiseCatalog.loadDefault();
    const store = new LocalInsightsStore(':memory:');
    const readClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: mockFetch as unknown as typeof fetch,
      persistentStore: store,
    });
    const writeClient = new ConnectWiseWriteClient({
      scopes: parseWriteScopes('all'),
      writeProfile: 'sandbox',
      allowedHosts: ['staging.myconnectwise.net'],
      configLoader: () => MOCK_CONFIG,
      fetchImpl: mockFetch as unknown as typeof fetch,
      defaultApiVersion: catalog.apiVersion,
      store,
    });

    const { server } = createConnectWiseMcpServer({
      catalog,
      client: readClient,
      writeClient,
      store,
    });
    const mcpClient = new Client({ name: 'test-write-all', version: '4.2.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
      store.close();
    });

    // All 81 tools registered (69 read-only + 10 write + 1 rollback + 1 write audit log)
    expect((await mcpClient.listTools()).tools).toHaveLength(81);

    // 1. cw_add_ticket_note: Dry-run defaults to internal-only, 0 POST calls sent
    const noteDry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_add_ticket_note',
        arguments: { ticketId: 123, text: 'Checked VPN gateway logs.' },
      })
    );
    expect(noteDry.mode).toBe('dry_run_preview');
    expect(noteDry.visibility).toBe('INTERNAL-ONLY');
    expect(noteDry.payload.internalAnalysisFlag).toBe(true);
    expect(noteDry.payload.detailDescriptionFlag).toBe(false);
    expect(noteDry.payload.processNotifications).toBe(false);
    expect(noteDry.confirmToken).toMatch(/^cwconf_/);
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);

    // 1b. Tamper test: changing text with same token MUST FAIL without sending POST
    const tampered = await mcpClient.callTool({
      name: 'cw_add_ticket_note',
      arguments: {
        ticketId: 123,
        text: 'TAMPERED PAYLOAD!',
        dryRun: false,
        confirmToken: noteDry.confirmToken,
      },
    });
    expect(tampered.isError).toBe(true);
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);

    // 1c. Replay test: even original payload now fails because token was consumed on tamper attempt!
    const replayed = await mcpClient.callTool({
      name: 'cw_add_ticket_note',
      arguments: {
        ticketId: 123,
        text: 'Checked VPN gateway logs.',
        dryRun: false,
        confirmToken: noteDry.confirmToken,
      },
    });
    expect(replayed.isError).toBe(true);

    // 1d. Fresh dry-run + confirmed execution succeeds & logs to SQLite write_audit_log!
    const noteDry2 = parseToolText(
      await mcpClient.callTool({
        name: 'cw_add_ticket_note',
        arguments: { ticketId: 123, text: 'Checked VPN gateway logs.' },
      })
    );
    const noteExec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_add_ticket_note',
        arguments: {
          ticketId: 123,
          text: 'Checked VPN gateway logs.',
          dryRun: false,
          confirmToken: noteDry2.confirmToken,
        },
      })
    );
    expect(noteExec.mode).toBe('executed');
    expect(noteExec.status).toBe(201);
    expect(noteExec.auditId).toBeGreaterThanOrEqual(1);

    // 2. Optimistic Concurrency Conflict on cw_update_ticket
    const updDry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_update_ticket',
        arguments: { ticketId: 123, statusName: 'In Progress', boardName: 'Escalations' },
      })
    );
    expect(updDry.diff.board.after).toBe('Escalations');
    // Simulate another technician editing ticket #123 before confirm!
    currentTicketLastUpdated = '2026-12-19T10:05:00Z';
    const updConflict = await mcpClient.callTool({
      name: 'cw_update_ticket',
      arguments: {
        ticketId: 123,
        statusName: 'In Progress',
        boardName: 'Escalations',
        dryRun: false,
        confirmToken: updDry.confirmToken,
      },
    });
    expect(updConflict.isError).toBe(true);
    expect((updConflict.content as Array<{ text: string }>)[0]?.text).toContain('concurrency conflict');

    // Re-preview with latest timestamp -> confirmed PATCH succeeds!
    const updDry2 = parseToolText(
      await mcpClient.callTool({
        name: 'cw_update_ticket',
        arguments: { ticketId: 123, statusName: 'In Progress', budgetHours: 4 },
      })
    );
    const updExec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_update_ticket',
        arguments: {
          ticketId: 123,
          statusName: 'In Progress',
          budgetHours: 4,
          dryRun: false,
          confirmToken: updDry2.confirmToken,
        },
      })
    );
    expect(updExec.mode).toBe('executed');
    expect(updExec.method).toBe('PATCH');

    // 3. cw_create_time_entry (emails forced OFF) + cw_add_project_note + cw_create_ticket
    const teDry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_create_time_entry',
        arguments: {
          chargeToId: 123,
          memberIdentifier: 'amorgan',
          timeStart: '2026-12-19T14:00:00Z',
          actualHours: 1.25,
          internalNotes: 'Diagnosed IPSec tunnel timeout.',
        },
      })
    );
    expect(teDry.payload.emailContactFlag).toBe(false);
    const teExec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_create_time_entry',
        arguments: {
          chargeToId: 123,
          memberIdentifier: 'amorgan',
          timeStart: '2026-12-19T14:00:00Z',
          actualHours: 1.25,
          internalNotes: 'Diagnosed IPSec tunnel timeout.',
          dryRun: false,
          confirmToken: teDry.confirmToken,
        },
      })
    );
    expect(teExec.mode).toBe('executed');

    const pnDry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_add_project_note',
        arguments: { projectId: 456, text: 'Cutover scheduled for Friday 6 PM.' },
      })
    );
    const pnExec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_add_project_note',
        arguments: {
          projectId: 456,
          text: 'Cutover scheduled for Friday 6 PM.',
          dryRun: false,
          confirmToken: pnDry.confirmToken,
        },
      })
    );
    expect(pnExec.mode).toBe('executed');

    const ctDry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_create_ticket',
        arguments: { summary: 'Replace core switch PSU', companyName: 'Acme Corp', boardName: 'Help Desk' },
      })
    );
    const ctExec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_create_ticket',
        arguments: {
          summary: 'Replace core switch PSU',
          companyName: 'Acme Corp',
          boardName: 'Help Desk',
          dryRun: false,
          confirmToken: ctDry.confirmToken,
        },
      })
    );
    expect(ctExec.mode).toBe('executed');

    // 4. cw_apply_reconciliation_update (update_addition + cancelled agreement refusal + create_addition)
    const cancelledRes = await mcpClient.callTool({
      name: 'cw_apply_reconciliation_update',
      arguments: { action: 'update_addition', agreementId: 501, additionId: 900, quantity: 12 },
    });
    expect(cancelledRes.isError).toBe(true);
    expect((cancelledRes.content as Array<{ text: string }>)[0]?.text).toContain('cancelled Agreement');

    const recDry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_apply_reconciliation_update',
        arguments: {
          action: 'update_addition',
          agreementId: 500,
          additionId: 900,
          quantity: 14,
          unitCost: 19,
        },
      })
    );
    expect(recDry.financialImpact.monthlyRevenueDelta).toBe(88); // +4 seats * $22
    const recExec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_apply_reconciliation_update',
        arguments: {
          action: 'update_addition',
          agreementId: 500,
          additionId: 900,
          quantity: 14,
          unitCost: 19,
          dryRun: false,
          confirmToken: recDry.confirmToken,
        },
      })
    );
    expect(recExec.mode).toBe('executed');

    const addDry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_apply_reconciliation_update',
        arguments: {
          action: 'create_addition',
          agreementId: 500,
          productIdentifier: 'HUNTRESS-EDR',
          quantity: 25,
          unitCost: 3.5,
          unitPrice: 6,
        },
      })
    );
    const addExec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_apply_reconciliation_update',
        arguments: {
          action: 'create_addition',
          agreementId: 500,
          productIdentifier: 'HUNTRESS-EDR',
          quantity: 25,
          unitCost: 3.5,
          unitPrice: 6,
          dryRun: false,
          confirmToken: addDry.confirmToken,
        },
      })
    );
    expect(addExec.mode).toBe('executed');

    // 5. Inspect SQLite write_audit_log (6 executed + 1 conflict = 7 entries!)
    const auditLog = parseToolText(
      await mcpClient.callTool({ name: 'cw_write_audit_log', arguments: { limit: 20 } })
    );
    expect(auditLog.count).toBe(8); // 7 executed + 1 conflict
    expect(auditLog.entries.some((e: any) => e.status === 'conflict')).toBe(true);
    expect(auditLog.writeMode.allowedHosts).toEqual(['staging.myconnectwise.net']);

    // 6. Host lock rejects production host when CONNECTWISE_WRITE_ALLOWED_HOSTS restricts to staging
    const prodBlockedClient = new ConnectWiseWriteClient({
      scopes: parseWriteScopes('notes'),
      allowedHosts: ['staging.myconnectwise.net'],
      configLoader: () => ({
        ...MOCK_CONFIG,
        baseUrl: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0',
      }),
      fetchImpl: mockFetch as unknown as typeof fetch,
      defaultApiVersion: catalog.apiVersion,
    });
    expect(() =>
      prodBlockedClient.stagePlan({
        tool: 'cw_add_ticket_note',
        method: 'POST',
        routeTemplate: '/service/tickets/{parentId}/notes',
        pathParams: { parentId: 123 },
        payload: { text: 'test' },
        summary: 'test',
      })
    ).toThrow(/CONNECTWISE_WRITE_ALLOWED_HOSTS/);
  });
});
