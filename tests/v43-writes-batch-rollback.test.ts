import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectWiseReadOnlyClient } from '../src/api/client.js';
import { ConnectWiseWriteClient, parseWriteScopes } from '../src/api/write-client.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import type { ConnectWiseConfig } from '../src/config/credentials.js';
import { LocalInsightsStore } from '../src/storage/snapshots.js';
import { createConnectWiseMcpServer } from '../src/tools/register.js';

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

describe('v4.3.0 — Batch Reconciliation, Safe PATCH Rollback, Project/Schedule/Expense Writes & Write-Aware UI (100% offline mocked)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('supports batch reconciliation dry-run, tamper rejection, partial concurrency conflict, and one-click PATCH rollback', async () => {
    const catalog = ConnectWiseCatalog.loadDefault();
    const store = new LocalInsightsStore(':memory:');
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];

    let addition101Updated = '2026-12-19T10:00:00Z';
    let addition102Updated = '2026-12-19T10:00:00Z';
    let addition101Qty = 10;
    let addition101Price = 25;

    const mockFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const apiPath = url.pathname.replace('/v4_6_release/apis/3.0', '');
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: apiPath, body });

      if (method === 'GET') {
        if (apiPath === '/finance/agreements/500') {
          return new Response(
            JSON.stringify({
              id: 500,
              name: 'Managed IT Gold',
              company: { id: 10, name: 'Acme Corp' },
              cancelledFlag: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (apiPath === '/finance/agreements/500/additions/101') {
          return new Response(
            JSON.stringify({
              id: 101,
              product: { id: 901, identifier: 'M365-BP' },
              description: 'Microsoft 365 Business Premium',
              quantity: addition101Qty,
              unitCost: 18,
              unitPrice: addition101Price,
              billCustomer: 'Billable',
              _info: { lastUpdated: addition101Updated },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (apiPath === '/finance/agreements/500/additions/102') {
          return new Response(
            JSON.stringify({
              id: 102,
              product: { id: 902, identifier: 'S1-EDR' },
              description: 'SentinelOne EDR',
              quantity: 20,
              unitCost: 3,
              unitPrice: 6,
              billCustomer: 'Billable',
              _info: { lastUpdated: addition102Updated },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
      }

      if (method === 'PATCH' && apiPath === '/finance/agreements/500/additions/101') {
        for (const op of body as Array<{ path: string; value: unknown }>) {
          if (op.path === '/quantity') addition101Qty = Number(op.value);
          if (op.path === '/unitPrice') addition101Price = Number(op.value);
        }
        addition101Updated = '2026-12-19T10:15:00Z';
        return new Response(
          JSON.stringify({
            id: 101,
            quantity: addition101Qty,
            unitPrice: addition101Price,
            _info: { lastUpdated: addition101Updated },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (method === 'POST' && apiPath === '/finance/agreements/500/additions') {
        return new Response(
          JSON.stringify({ id: 103, ...(body as Record<string, unknown>) }),
          { status: 201, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ error: `Unhandled ${method} ${apiPath}` }), {
        status: 404,
      });
    });

    const readClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: mockFetch as unknown as typeof fetch,
      persistentStore: store,
    });
    const writeClient = new ConnectWiseWriteClient({
      scopes: parseWriteScopes('agreements'),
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
    const mcpClient = new Client({ name: 'test-v43-batch', version: '4.3.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
      store.close();
    });

    const batchUpdates = [
      {
        action: 'update_addition' as const,
        agreementId: 500,
        additionId: 101,
        quantity: 14, // +4 seats * $25 = +$100/mo, cost delta +4 * $18 = +$72/mo
        unitPrice: 28, // +$3 * 14 = +$42 => total rev delta: 14*28 - 10*25 = 392 - 250 = +$142/mo
      },
      {
        action: 'update_addition' as const,
        agreementId: 500,
        additionId: 102,
        quantity: 25, // +5 * $6 = +$30/mo, cost delta +$15/mo
      },
      {
        action: 'create_addition' as const,
        agreementId: 500,
        productIdentifier: 'HUNTRESS-MDR',
        quantity: 10,
        unitCost: 2,
        unitPrice: 5, // +$50/mo, cost +$20/mo
        description: 'Huntress MDR',
      },
    ];

    // 1. Dry-run preview: computes total monthly & annualized impact, sends 0 mutating calls
    const dry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_batch_reconciliation_update',
        arguments: { updates: batchUpdates },
      })
    );
    expect(dry.mode).toBe('dry_run_preview');
    expect(dry.confirmToken).toMatch(/^cwbatch_/);
    expect(dry.summary.itemCount).toBe(3);
    expect(dry.summary.totalMonthlyRevenueDelta).toBe(222); // 142 + 30 + 50
    expect(dry.summary.totalAnnualizedRevenueDelta).toBe(2664);
    expect(dry.summary.totalMonthlyCostDelta).toBe(107); // 72 + 15 + 20
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);

    // 2. Tamper test: altering quantity with same batch token MUST FAIL with 0 mutations
    const tampered = await mcpClient.callTool({
      name: 'cw_batch_reconciliation_update',
      arguments: {
        updates: [{ ...batchUpdates[0]!, quantity: 99 }, batchUpdates[1]!, batchUpdates[2]!],
        dryRun: false,
        confirmToken: dry.confirmToken,
      },
    });
    expect(tampered.isError).toBe(true);
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);

    // 3. Replay test: token was immediately consumed on tamper attempt
    const replay = await mcpClient.callTool({
      name: 'cw_batch_reconciliation_update',
      arguments: {
        updates: batchUpdates,
        dryRun: false,
        confirmToken: dry.confirmToken,
      },
    });
    expect(replay.isError).toBe(true);

    // 4. Fresh dry-run, then simulate a concurrent edit on addition 102 before confirm!
    const dry2 = parseToolText(
      await mcpClient.callTool({
        name: 'cw_batch_reconciliation_update',
        arguments: { updates: batchUpdates },
      })
    );
    addition102Updated = '2026-12-19T10:09:59Z'; // drifted in ConnectWise!

    const exec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_batch_reconciliation_update',
        arguments: {
          updates: batchUpdates,
          dryRun: false,
          confirmToken: dry2.confirmToken,
        },
      })
    );
    expect(exec.mode).toBe('executed');
    expect(exec.total).toBe(3);
    expect(exec.succeeded).toBe(2);
    expect(exec.conflicts).toBe(1);
    expect(exec.failed).toBe(0);
    expect(exec.results[0].status).toBe('executed');
    expect(exec.results[1].status).toBe('conflict');
    expect(exec.results[2].status).toBe('executed');
    expect(addition101Qty).toBe(14);
    expect(addition101Price).toBe(28);

    // 5. Inspect cw_write_audit_log: structuredContent._view === 'write_audit_log' & rollbackEligible flags
    const auditCall = await mcpClient.callTool({
      name: 'cw_write_audit_log',
      arguments: { limit: 20 },
    });
    expect((auditCall.structuredContent as any)?._view).toBe('write_audit_log');
    const auditData = parseToolText(auditCall);
    const patchEntry = auditData.entries.find(
      (e: any) => e.path === '/finance/agreements/500/additions/101' && e.status === 'executed'
    );
    const postEntry = auditData.entries.find(
      (e: any) => e.path === '/finance/agreements/500/additions' && e.status === 'executed'
    );
    expect(patchEntry).toBeDefined();
    expect(patchEntry.rollbackEligible).toBe(true);
    expect(postEntry).toBeDefined();
    expect(postEntry.rollbackEligible).toBe(false);

    // 6. Reject rolling back a POST audit entry
    const badRollback = await mcpClient.callTool({
      name: 'cw_rollback_write',
      arguments: { auditId: postEntry.id },
    });
    expect(badRollback.isError).toBe(true);

    // 7. One-Click Safe Rollback on the executed PATCH audit entry!
    const rbDry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_rollback_write',
        arguments: { auditId: patchEntry.id },
      })
    );
    expect(rbDry.mode).toBe('dry_run_preview');
    expect(rbDry.confirmToken).toMatch(/^cwconf_/);
    expect(rbDry.inversePatchOperations).toEqual([
      { op: 'replace', path: '/quantity', value: 10 },
      { op: 'replace', path: '/unitPrice', value: 25 },
    ]);

    const rbExec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_rollback_write',
        arguments: {
          auditId: patchEntry.id,
          dryRun: false,
          confirmToken: rbDry.confirmToken,
        },
      })
    );
    expect(rbExec.mode).toBe('executed');
    expect(rbExec.rolledBackAuditId).toBe(patchEntry.id);
    expect(addition101Qty).toBe(10);
    expect(addition101Price).toBe(25);

    // Never any DELETE or PUT anywhere
    expect(calls.some((c) => c.method === 'DELETE' || c.method === 'PUT')).toBe(false);
  });

  it('supports cw_update_project_ticket (with rollback), cw_create_schedule_entry (overlap check), cw_create_expense_entry, and write-aware dashboard metadata', async () => {
    const catalog = ConnectWiseCatalog.loadDefault();
    const store = new LocalInsightsStore(':memory:');
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];

    let projTicketStatus = { id: 1, name: 'In Progress' };
    let projTicketBudget = 12;
    let projTicketUpdated = '2026-12-19T12:00:00Z';

    const mockFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const apiPath = url.pathname.replace('/v4_6_release/apis/3.0', '');
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: apiPath, body });

      if (method === 'GET') {
        if (apiPath === '/system/members') {
          return new Response(
            JSON.stringify([{ id: 7, identifier: 'jsmith', firstName: 'Jane', lastName: 'Smith' }]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (apiPath === '/company/companies') {
          return new Response(
            JSON.stringify([{ id: 10, identifier: 'ACME', name: 'Acme Corp' }]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (apiPath === '/project/tickets/888') {
          return new Response(
            JSON.stringify({
              id: 888,
              summary: 'Cutover Core Switch',
              project: { id: 42, name: 'HQ Network Refresh' },
              status: projTicketStatus,
              owner: { id: 7, identifier: 'jsmith' },
              priority: { id: 2, name: 'Priority 2 - High' },
              budgetHours: projTicketBudget,
              _info: { lastUpdated: projTicketUpdated },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (apiPath === '/schedule/entries') {
          return new Response(
            JSON.stringify([
              {
                id: 5001,
                name: 'Existing Firewall Maintenance',
                objectId: 777,
                dateStart: '2026-12-20T15:30:00Z',
                dateEnd: '2026-12-20T17:00:00Z',
                doneFlag: false,
              },
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
      }

      if (method === 'PATCH' && apiPath === '/project/tickets/888') {
        for (const op of body as Array<{ path: string; value: any }>) {
          if (op.path === '/status') projTicketStatus = op.value;
          if (op.path === '/budgetHours') projTicketBudget = Number(op.value);
        }
        projTicketUpdated = '2026-12-19T12:10:00Z';
        return new Response(
          JSON.stringify({
            id: 888,
            status: projTicketStatus,
            budgetHours: projTicketBudget,
            _info: { lastUpdated: projTicketUpdated },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (method === 'POST' && apiPath === '/schedule/entries') {
        return new Response(
          JSON.stringify({ id: 5099, ...(body as Record<string, unknown>) }),
          { status: 201, headers: { 'content-type': 'application/json' } }
        );
      }

      if (method === 'POST' && apiPath === '/expense/entries') {
        return new Response(
          JSON.stringify({ id: 6099, ...(body as Record<string, unknown>) }),
          { status: 201, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ error: `Unhandled ${method} ${apiPath}` }), {
        status: 404,
      });
    });

    const readClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: mockFetch as unknown as typeof fetch,
      persistentStore: store,
    });

    // A) Verify default read-only cw_open_dashboard advertises writeMode.enabled = false
    const { server: roServer } = createConnectWiseMcpServer({
      catalog,
      client: readClient,
      store,
    });
    const roClient = new Client({ name: 'test-dash-ro', version: '4.3.0' });
    const [roCt, roSt] = InMemoryTransport.createLinkedPair();
    await Promise.all([roServer.connect(roSt), roClient.connect(roCt)]);
    cleanups.push(async () => {
      await roClient.close();
      await roServer.close();
    });

    const roDash = parseToolText(
      await roClient.callTool({ name: 'cw_open_dashboard', arguments: {} })
    );
    expect(roDash.writeMode).toEqual({ enabled: false });

    // B) Write-enabled server with tickets + schedule + expenses scopes
    const writeClient = new ConnectWiseWriteClient({
      scopes: parseWriteScopes('tickets,schedule,expenses'),
      writeProfile: 'sandbox',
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
    const mcpClient = new Client({ name: 'test-v43-all', version: '4.3.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
      store.close();
    });

    const rwDash = parseToolText(
      await mcpClient.callTool({ name: 'cw_open_dashboard', arguments: {} })
    );
    expect(rwDash.writeMode.enabled).toBe(true);
    expect(rwDash.writeMode.scopes).toEqual(['tickets', 'schedule', 'expenses']);

    // 1. cw_update_project_ticket: dry-run -> confirm -> rollback
    const ptDry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_update_project_ticket',
        arguments: {
          projectTicketId: 888,
          statusName: 'Completed',
          budgetHours: 16,
        },
      })
    );
    expect(ptDry.mode).toBe('dry_run_preview');
    expect(ptDry.diff.status).toEqual({ before: 'In Progress', after: 'Completed' });
    expect(ptDry.diff.budgetHours).toEqual({ before: 12, after: 16 });

    const ptExec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_update_project_ticket',
        arguments: {
          projectTicketId: 888,
          statusName: 'Completed',
          budgetHours: 16,
          dryRun: false,
          confirmToken: ptDry.confirmToken,
        },
      })
    );
    expect(ptExec.mode).toBe('executed');
    expect(projTicketBudget).toBe(16);

    // Roll back project ticket #888
    const ptRbDry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_rollback_write',
        arguments: { auditId: ptExec.auditId },
      })
    );
    const ptRbExec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_rollback_write',
        arguments: {
          auditId: ptExec.auditId,
          dryRun: false,
          confirmToken: ptRbDry.confirmToken,
        },
      })
    );
    expect(ptRbExec.mode).toBe('executed');
    expect(projTicketBudget).toBe(12);
    expect(projTicketStatus.name).toBe('In Progress');

    // 2. cw_create_schedule_entry: detects overlapping calendar booking during dry-run!
    const schedDry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_create_schedule_entry',
        arguments: {
          memberIdentifier: 'jsmith',
          objectId: 888,
          dateStart: '2026-12-20T15:00:00Z',
          dateEnd: '2026-12-20T16:00:00Z',
          name: 'Cutover Support',
        },
      })
    );
    expect(schedDry.mode).toBe('dry_run_preview');
    expect(schedDry.conflictWarning).toContain('overlapping');
    expect(schedDry.overlappingEntries).toHaveLength(1);
    expect(schedDry.overlappingEntries[0].id).toBe(5001);

    const schedExec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_create_schedule_entry',
        arguments: {
          memberIdentifier: 'jsmith',
          objectId: 888,
          dateStart: '2026-12-20T15:00:00Z',
          dateEnd: '2026-12-20T16:00:00Z',
          name: 'Cutover Support',
          dryRun: false,
          confirmToken: schedDry.confirmToken,
        },
      })
    );
    expect(schedExec.mode).toBe('executed');
    expect(schedExec.data.id).toBe(5099);

    // 3. cw_create_expense_entry: dry-run -> confirm
    const expDry = parseToolText(
      await mcpClient.callTool({
        name: 'cw_create_expense_entry',
        arguments: {
          memberIdentifier: 'jsmith',
          expenseTypeName: 'Mileage',
          amount: 42.5,
          date: '2026-12-19T00:00:00Z',
          companyName: 'Acme Corp',
          chargeToId: 888,
          chargeToType: 'ProjectTicket',
          notes: 'Onsite HQ network switch cutover mileage (63 miles)',
        },
      })
    );
    expect(expDry.mode).toBe('dry_run_preview');
    expect(expDry.payload.amount).toBe(42.5);
    expect(expDry.payload.billableOption).toBe('DoNotBill');
    expect(expDry.payload.company).toEqual({ id: 10, name: 'Acme Corp' });

    const expExec = parseToolText(
      await mcpClient.callTool({
        name: 'cw_create_expense_entry',
        arguments: {
          memberIdentifier: 'jsmith',
          expenseTypeName: 'Mileage',
          amount: 42.5,
          date: '2026-12-19T00:00:00Z',
          companyName: 'Acme Corp',
          chargeToId: 888,
          chargeToType: 'ProjectTicket',
          notes: 'Onsite HQ network switch cutover mileage (63 miles)',
          dryRun: false,
          confirmToken: expDry.confirmToken,
        },
      })
    );
    expect(expExec.mode).toBe('executed');
    expect(expExec.data.id).toBe(6099);

    // 4. Verify rollback refuses if the required scope ('tickets') is NOT enabled in another session
    const notesOnlyWriteClient = new ConnectWiseWriteClient({
      scopes: parseWriteScopes('notes'),
      writeProfile: 'sandbox',
      configLoader: () => MOCK_CONFIG,
      fetchImpl: mockFetch as unknown as typeof fetch,
      defaultApiVersion: catalog.apiVersion,
      store,
    });
    const { server: notesServer } = createConnectWiseMcpServer({
      catalog,
      client: readClient,
      writeClient: notesOnlyWriteClient,
      store,
    });
    const notesClient = new Client({ name: 'test-notes-only', version: '4.3.0' });
    const [nCt, nSt] = InMemoryTransport.createLinkedPair();
    await Promise.all([notesServer.connect(nSt), notesClient.connect(nCt)]);
    cleanups.push(async () => {
      await notesClient.close();
      await notesServer.close();
    });

    const scopeDeniedRb = await notesClient.callTool({
      name: 'cw_rollback_write',
      arguments: { auditId: ptExec.auditId },
    });
    expect(scopeDeniedRb.isError).toBe(true);
    expect((scopeDeniedRb.content as Array<{ text: string }>)[0]!.text).toMatch(
      /scope "tickets"/i
    );

    expect(calls.some((c) => c.method === 'DELETE' || c.method === 'PUT')).toBe(false);
  });
});
