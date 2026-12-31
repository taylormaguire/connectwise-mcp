import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectWiseReadOnlyClient } from '../src/api/client.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import {
  patchJsonMcpConfig,
  patchVsCodeMcpConfig,
  resolveClientConfigPath,
} from '../src/cli/install-client.js';
import {
  buildJobSpec,
  buildLaunchdPlistXml,
  launchdLabelForJob,
} from '../src/cli/install-schedule.js';
import type { ConnectWiseConfig } from '../src/config/credentials.js';
import { LocalInsightsStore } from '../src/storage/snapshots.js';
import { createConnectWiseMcpServer } from '../src/tools/register.js';

const MOCK_CONFIG: ConnectWiseConfig = {
  baseUrl: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0',
  companyId: 'demo',
  publicKey: 'pub_v41',
  privateKey: 'priv_v41',
  clientId: '22222222-3333-4444-5555-666666666666',
  apiVersion: '2026.4',
  timeoutMs: 5000,
  profile: 'default',
  source: 'env',
};

function parseToolText(res: Awaited<ReturnType<Client['callTool']>>): any {
  const first = (res.content as Array<{ text: string }>)[0]!;
  return JSON.parse(first.text);
}

describe('v4.1.0 — Internal Executive Board Pack, Cursor/Windsurf/VS Code installer & macOS launchd scheduler', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('generates a confidential printable Internal Executive Board Pack strictly via GET with live progress', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-boardpack-'));
    const origExportDir = process.env.CONNECTWISE_EXPORT_DIR;
    process.env.CONNECTWISE_EXPORT_DIR = tmpDir;
    cleanups.push(() => {
      if (origExportDir === undefined) delete process.env.CONNECTWISE_EXPORT_DIR;
      else process.env.CONNECTWISE_EXPORT_DIR = origExportDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const methods: string[] = [];
    const today = new Date().toISOString().slice(0, 10);
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      methods.push(init?.method ?? 'GET');
      const url = new URL(String(input));
      const p = url.pathname;

      if (p.endsWith('/service/boards')) {
        return new Response(
          JSON.stringify([
            { id: 1, name: 'Help Desk', projectFlag: false, inactiveFlag: false },
            { id: 99, name: 'Alerts', projectFlag: false, inactiveFlag: false },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/system/members')) {
        return new Response(
          JSON.stringify([{ id: 1, identifier: 'amorgan', firstName: 'Alex', lastName: 'Smith', hourlyCost: 50 }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/service/tickets/count')) {
        return new Response(JSON.stringify({ count: 25 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (p.endsWith('/service/tickets')) {
        return new Response(
          JSON.stringify([
            {
              id: 101,
              board: { id: 1, name: 'Help Desk' },
              closedDate: `${today}T15:00:00Z`,
              isInSla: true,
              _info: { dateEntered: `${today}T10:00:00Z` },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/time/entries')) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              company: { id: 10, name: 'Acme Corp' },
              member: { identifier: 'amorgan' },
              agreement: { id: 500 },
              chargeToType: 'ServiceTicket',
              actualHours: 10,
              hourlyCost: 50,
              billableOption: 'DoNotBill',
            },
            {
              id: 2,
              company: { id: 11, name: 'Freebie Inc' },
              member: { identifier: 'amorgan' },
              chargeToType: 'ServiceTicket',
              actualHours: 2,
              billableOption: 'DoNotBill',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/finance/agreements/500/additions')) {
        return new Response(
          JSON.stringify([{ id: 1, extPrice: 2000, extCost: 400, billCustomer: 'Billable' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/finance/agreements')) {
        return new Response(
          JSON.stringify([
            {
              id: 500,
              name: 'Managed Platinum',
              company: { id: 10, name: 'Acme Corp' },
              billAmount: 1000,
              billTime: 'DoNotBill',
              noEndingDateFlag: true,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/finance/invoices')) {
        return new Response(
          JSON.stringify([
            { id: 1, company: { name: 'SlowPay Co' }, dueDate: '2026-06-01T00:00:00Z', balance: 8500 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/project/projects')) {
        return new Response(
          JSON.stringify([
            {
              id: 300,
              name: 'Firewall Cutover',
              company: { name: 'Acme Corp' },
              manager: { identifier: 'amorgan' },
              budgetHours: 20,
              actualHours: 30,
              estimatedEnd: '2026-10-01T00:00:00Z',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (p.endsWith('/procurement/products')) {
        return new Response(
          JSON.stringify([{ id: 88, extPrice: 1200, ticket: { id: 101 } }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const catalog = ConnectWiseCatalog.loadDefault();
    const store = new LocalInsightsStore(':memory:');
    const apiClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: fetchMock as unknown as typeof fetch,
      persistentStore: store,
    });
    const { server } = createConnectWiseMcpServer({ catalog, client: apiClient, store });
    const mcpClient = new Client({ name: 'vitest-v41', version: '4.1.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
      store.close();
    });

    const progressEvents: number[] = [];
    const res = await mcpClient.callTool(
      {
        name: 'cw_executive_board_pack',
        arguments: {
          mspName: 'Acme MSP Leadership',
          excludeBoards: ['Alerts'],
          saveReport: true,
        },
      },
      undefined,
      { onprogress: (p) => progressEvents.push(p.progress) }
    );
    const data = parseToolText(res);
    expect((res.structuredContent as any)?._view).toBe('executive_board_pack');
    expect(data.audience).toBe('internal-leadership-confidential');
    expect(progressEvents.length).toBe(4);
    expect(data.headline.ar90Plus).toBe(8500);
    expect(data.headline.uninvoicedProductsExposure).toBe(1200);
    expect(data.headline.unagreedFreeWorkExposure).toBe(300);
    expect(data.headline.criticalProjectsCount).toBe(1);
    expect(data.profitability.grossProfit).toBeGreaterThan(1500);
    expect(data.filePath).toBeTruthy();

    const html = fs.readFileSync(data.filePath, 'utf8');
    expect(html).toContain('Internal Leadership Confidential');
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain('Acme MSP Leadership');
    expect(html).toContain('SlowPay Co');
    expect(fs.statSync(data.filePath).mode & 0o777).toBe(0o600);

    const prompt = await mcpClient.getPrompt({ name: 'monthly-board-pack', arguments: {} });
    expect((prompt.messages[0]?.content as { text: string }).text).toContain('cw_executive_board_pack');

    expect(methods.every((m) => m === 'GET')).toBe(true);
  });

  it('supports Cursor, Windsurf & VS Code in install-client and builds hardened macOS launchd plists', () => {
    expect(resolveClientConfigPath('cursor', { homeDir: '/home/u', cwd: '/proj' })).toEqual({
      filePath: '/home/u/.cursor/mcp.json',
      format: 'json',
    });
    expect(resolveClientConfigPath('cursor', { projectLocal: true, homeDir: '/home/u', cwd: '/proj' })).toEqual({
      filePath: '/proj/.cursor/mcp.json',
      format: 'json',
    });
    expect(resolveClientConfigPath('windsurf', { homeDir: '/home/u', cwd: '/proj' })).toEqual({
      filePath: '/home/u/.codeium/windsurf/mcp_config.json',
      format: 'json',
    });
    expect(resolveClientConfigPath('vscode', { projectLocal: true, homeDir: '/home/u', cwd: '/proj' })).toEqual({
      filePath: '/proj/.vscode/mcp.json',
      format: 'vscode-json',
    });

    const vsJson = JSON.parse(
      patchVsCodeMcpConfig(
        JSON.stringify({ servers: { existing: { type: 'stdio', command: 'echo', args: [] } } }),
        'connectwise',
        { command: '/opt/homebrew/bin/node', args: ['/app/dist/index.js'] }
      )
    );
    expect(vsJson.servers.existing.command).toBe('echo');
    expect(vsJson.servers.connectwise.type).toBe('stdio');
    expect(vsJson.servers.connectwise.command).toBe('/opt/homebrew/bin/node');

    const cursorJson = JSON.parse(
      patchJsonMcpConfig(null, 'connectwise', {
        command: '/opt/homebrew/bin/node',
        args: ['/app/dist/index.js', '--toolset=executive'],
      })
    );
    expect(cursorJson.mcpServers.connectwise.args).toContain('--toolset=executive');

    // launchd plist generation + XML escaping + webhook SSRF validation
    expect(launchdLabelForJob('digest-morning', 'default')).toBe('com.connectwise-mcp.digest-morning');
    expect(launchdLabelForJob('snapshot', 'sandbox')).toBe('com.connectwise-mcp.snapshot.sandbox');

    const spec = buildJobSpec({
      job: 'digest-morning',
      projectRoot: '/opt/connectwise-mcp',
      profile: 'default',
      excludeBoards: ['Alerts & Patching', 'Noise<1>'],
      webhookUrl: ['https://hooks.slack.com', 'services', 'T00', 'B00', 'XXX'].join('/'),
      homeDir: '/Users/demo',
      nodeBin: '/opt/homebrew/bin/node',
    });
    const plist = buildLaunchdPlistXml(spec);
    expect(plist).toContain('<string>com.connectwise-mcp.digest-morning</string>');
    expect(plist).toContain('Alerts &amp; Patching,Noise&lt;1&gt;');
    expect(plist).toContain('CONNECTWISE_WEBHOOK_URL');
    expect(plist).toContain('<key>Weekday</key>');

    // Reject insecure/internal webhook URLs in launchd scheduler
    expect(() =>
      buildJobSpec({
        job: 'snapshot',
        projectRoot: '/app',
        webhookUrl: 'http://127.0.0.1:9999/hook',
      })
    ).toThrow(/HTTPS/i);
  });
});
