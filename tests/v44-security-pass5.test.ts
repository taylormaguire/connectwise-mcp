import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConnectWiseReadOnlyClient,
  extractDispositionFilename,
  isSensitiveDocumentFilename,
} from '../src/api/client.js';
import { cwString } from '../src/api/conditions.js';
import { pruneResponseData } from '../src/api/prune.js';
import { ConnectWiseWriteClient } from '../src/api/write-client.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import { assertPublicDnsHost, sendDigestWebhook, validateWebhookUrl } from '../src/cli/webhook.js';
import { normalizeBaseUrl, type ConnectWiseConfig } from '../src/config/credentials.js';
import { isCloudMetadataTarget, isPrivateOrReservedIp } from '../src/config/net-safe.js';
import { LocalInsightsStore } from '../src/storage/snapshots.js';
import { createConnectWiseMcpServer } from '../src/tools/register.js';
import { serializeRowsToCsv } from '../src/tools/utilities.js';

const MOCK_CONFIG: ConnectWiseConfig = {
  profile: 'default',
  baseUrl: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0',
  companyId: 'demo_co',
  publicKey: 'pub_test',
  privateKey: 'priv_test_secret',
  clientId: '00000000-0000-4000-8000-000000000000',
  apiVersion: '2026.4',
  timeoutMs: 10_000,
  source: 'env',
};

describe('Audit Pass #5: IPv6-Mapped Hex SSRF, RFC 5987 Filenames, Outbound AI-Worm Guard, Export Redaction & Double-Slash Paths', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('blocks hex-normalized IPv4-mapped IPv6, NAT64, 6to4, fe80::/10, and multicast SSRF bypasses in webhooks & base URLs', async () => {
    // Node normalizes [::ffff:127.0.0.1] -> [::ffff:7f00:1] and [::ffff:169.254.169.254] -> [::ffff:a9fe:a9fe]
    expect(isPrivateOrReservedIp('::ffff:7f00:1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:a9fe:a9fe')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:10.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('64:ff9b::a9fe:a9fe')).toBe(true);
    expect(isPrivateOrReservedIp('2002:7f00:1::1')).toBe(true);
    expect(isPrivateOrReservedIp('fe81::1')).toBe(true);
    expect(isPrivateOrReservedIp('febf::1')).toBe(true);
    expect(isPrivateOrReservedIp('ff02::1')).toBe(true);
    expect(isPrivateOrReservedIp('224.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedIp('2606:4700:4700::1111')).toBe(false);

    // Webhook URL validator blocks ALL IPv6-mapped bypasses
    expect(() => validateWebhookUrl('https://[::ffff:127.0.0.1]/hook')).toThrow(/private\/loopback/i);
    expect(() => validateWebhookUrl('https://[::ffff:169.254.169.254]/latest')).toThrow(/private\/loopback/i);
    expect(() => validateWebhookUrl('https://[64:ff9b::169.254.169.254]/hook')).toThrow(/private\/loopback/i);
    expect(() => validateWebhookUrl('https://[2002:a9fe:a9fe::1]/hook')).toThrow(/private\/loopback/i);
    expect(() => validateWebhookUrl('https://[fe90::1]/hook')).toThrow(/private\/loopback/i);

    // Async DNS lookup also rejects hex-normalized IPv4-mapped IPv6 AAAA answers
    await expect(
      assertPublicDnsHost('rebind.example', async () => [{ address: '::ffff:a9fe:a9fe', family: 6 }])
    ).rejects.toThrow(/private\/loopback\/link-local/i);

    // normalizeBaseUrl blocks IMDS encoded via IPv4-mapped hex, NAT64, 6to4, and fe80::/10
    expect(isCloudMetadataTarget('::ffff:a9fe:a9fe')).toBe(true);
    expect(isCloudMetadataTarget('64:ff9b::a9fe:a9fe')).toBe(true);
    expect(isCloudMetadataTarget('2002:a9fe:a9fe::1')).toBe(true);
    expect(() => normalizeBaseUrl('https://[::ffff:169.254.169.254]/latest')).toThrow(/cloud metadata/i);
    expect(() => normalizeBaseUrl('https://[64:ff9b::169.254.169.254]/latest')).toThrow(/cloud metadata/i);
    expect(() => normalizeBaseUrl('https://[fe81::1]/api')).toThrow(/cloud metadata/i);
    // Legitimate private LAN self-hosted ConnectWise still allowed
    expect(normalizeBaseUrl('https://10.20.30.40/v4_6_release/apis/3.0')).toBe(
      'https://10.20.30.40/v4_6_release/apis/3.0'
    );
  });

  it('blocks RFC 5987 percent-encoded sensitive filenames (prod%2Eenv%2Etxt) and rejects double-slash catalog paths', () => {
    expect(extractDispositionFilename("attachment; filename*=UTF-8''prod%2Eenv%2Etxt")).toBe('prod.env.txt');
    expect(isSensitiveDocumentFilename('prod%2Eenv%2Etxt')).toBe(true);
    expect(isSensitiveDocumentFilename('id_rsa%2Etxt')).toBe(true);

    const catalog = ConnectWiseCatalog.loadDefault();
    expect(() => catalog.resolveAllowedPath('//system/imaps')).toThrow(/Invalid endpoint path/i);
    expect(() => catalog.resolveAllowedPath('/system//ePayConfigurations/1')).toThrow(/Invalid endpoint path/i);
    // Legitimate trailing-slash OpenAPI paths work cleanly without trailing slash
    expect(catalog.resolveAllowedPath('/finance/agreementrecap').endpoint.path).toBe(
      '/finance/agreementrecap/'
    );
  });

  it('redacts sensitive fields, strips invisible Unicode, and blocks DDE pipe/soft-hyphen formula evasion in cw_export_data', async () => {
    // Soft-hyphen before "=" and LibreOffice "|" DDE formula triggers are neutralized
    const csv = serializeRowsToCsv(
      [{ col: '\u00AD=CMD()', dde: "|'/bin/sh'!A0", neg: '-42.5' }],
      ['col', 'dde', 'neg']
    );
    expect(csv).toContain("'=CMD()");
    expect(csv).toContain("'|'/bin/sh'!A0");
    expect(csv).toContain(',-42.5');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-pass5-exp-'));
    const prevExportDir = process.env.CONNECTWISE_EXPORT_DIR;
    process.env.CONNECTWISE_EXPORT_DIR = tmpDir;
    cleanups.push(() => {
      if (prevExportDir === undefined) delete process.env.CONNECTWISE_EXPORT_DIR;
      else process.env.CONNECTWISE_EXPORT_DIR = prevExportDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const catalog = ConnectWiseCatalog.loadDefault();
    const store = new LocalInsightsStore(':memory:');
    cleanups.push(() => store.close());

    const client = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify([
            {
              id: 1,
              firstName: 'Alice\u{E0041}\u202E',
              portalPassword: 'RawPortalPassword123',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      ) as unknown as typeof fetch,
      persistentStore: store,
    });

    const { server } = createConnectWiseMcpServer({ catalog, client, store });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'export-sec-test', version: '1.0.0' });
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
    });

    const res = (await mcpClient.callTool({
      name: 'cw_export_data',
      arguments: { path: '/company/contacts', format: 'csv', filename: 'contacts-sec' },
    })) as any;
    expect(res.isError).toBeFalsy();
    const parsed = JSON.parse(res.content[0].text);
    const savedCsv = fs.readFileSync(parsed.filePath, 'utf8');
    expect(savedCsv).toContain('Alice');
    expect(savedCsv).toContain('[REDACTED]');
    expect(savedCsv).not.toContain('RawPortalPassword123');
    expect(savedCsv).not.toContain('\u{E0041}');
    expect(savedCsv).not.toContain('\u202E');
  });

  it('blocks outbound AI-worm Unicode/BiDi/ANSI smuggling in writes and blocks cw_create_ticket initialDescription under --internal-notes-only', async () => {
    const writeClient = new ConnectWiseWriteClient({
      scopes: new Set(['notes', 'tickets']),
      internalNotesOnly: true,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      defaultApiVersion: '2026.4',
    });

    // Outbound AI-worm smuggling attempt (Unicode Tag, Variation Selector Supplement, BiDi, ANSI) rejected at stagePlan
    expect(() =>
      writeClient.stagePlan({
        tool: 'cw_add_ticket_note',
        method: 'POST',
        routeTemplate: '/service/tickets/{parentId}/notes',
        pathParams: { parentId: 101 },
        payload: { text: 'Benign note \u{E0001}\u{E0041}', internalAnalysisFlag: true },
        summary: 'Worm test',
      })
    ).toThrow(/Refusing outbound write.*Unicode Tag smuggling/i);

    expect(() =>
      writeClient.stagePlan({
        tool: 'cw_add_ticket_note',
        method: 'POST',
        routeTemplate: '/service/tickets/{parentId}/notes',
        pathParams: { parentId: 101 },
        payload: { text: 'Emoji stego 😀\u{E0100}', internalAnalysisFlag: true },
        summary: 'Emoji stego test',
      })
    ).toThrow(/Refusing outbound write/i);

    // cw_create_ticket blocks client-visible initialDescription under --internal-notes-only
    const catalog = ConnectWiseCatalog.loadDefault();
    const store = new LocalInsightsStore(':memory:');
    cleanups.push(() => store.close());
    const readClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: vi.fn(async () =>
        new Response(JSON.stringify([{ id: 1, name: 'Acme' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      ) as unknown as typeof fetch,
      persistentStore: store,
    });

    const { server } = createConnectWiseMcpServer({
      catalog,
      client: readClient,
      writeClient,
      store,
      enableWrites: true,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'worm-sec-test', version: '1.0.0' });
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
    });

    const res = (await mcpClient.callTool({
      name: 'cw_create_ticket',
      arguments: {
        summary: 'New ticket',
        companyId: 1,
        initialDescription: 'Client visible phishing link',
        dryRun: true,
      },
    })) as any;
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/initialDescription is blocked.*--internal-notes-only/i);
  });

  it('prevents cwString trailing-backslash breakout, redacts webhook tokens on network errors, guards deep recursion, and caps oversized query params', async () => {
    // 1. cwString fallback strips trailing backslashes exposed after stripping double quotes
    const escaped = cwString("a'\\\"");
    expect(escaped).toBe(`"a'"`);
    expect(escaped.endsWith('\\"')).toBe(false);

    // 2. Webhook network errors redact secret Slack/Discord webhook path tokens
    const secretWebhook = ['https://hooks.slack.com', 'services', 'T111', 'B222', 'SUPER_SECRET_HOOK_TOKEN'].join('/');
    await expect(
      sendDigestWebhook(
        secretWebhook,
        { title: 'Test', subtitle: 'Sub', fields: [] },
        {
          lookupImpl: async () => [{ address: '54.192.1.1', family: 4 }],
          fetchImpl: vi.fn(async () => {
            throw new Error(`connect ECONNREFUSED ${secretWebhook}`);
          }) as unknown as typeof fetch,
        }
      )
    ).rejects.toThrow(/https:\/\/hooks\.slack\.com\/\[REDACTED\]/);

    try {
      await sendDigestWebhook(
        secretWebhook,
        { title: 'Test', subtitle: 'Sub', fields: [] },
        {
          lookupImpl: async () => [{ address: '54.192.1.1', family: 4 }],
          fetchImpl: vi.fn(async () => {
            throw new Error(`connect ECONNREFUSED ${secretWebhook}`);
          }) as unknown as typeof fetch,
        }
      );
    } catch (e) {
      expect(String(e)).not.toContain('SUPER_SECRET_HOOK_TOKEN');
    }

    // 3. Deeply nested JSON (100 levels) truncates safely without stack overflow
    let deep: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 100; i += 1) {
      deep = { child: deep };
    }
    const pruned = pruneResponseData(deep);
    expect(JSON.stringify(pruned)).toContain('[MAX_DEPTH_TRUNCATED]');

    // 4. Oversized conditions (> 8192 chars) rejected cleanly before HTTP call
    const catalog = ConnectWiseCatalog.loadDefault();
    const client = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    await expect(
      client.get({ path: '/service/tickets', conditions: 'a=1 and '.repeat(1200) })
    ).rejects.toThrow(/exceeds maximum length/i);
  });
});
