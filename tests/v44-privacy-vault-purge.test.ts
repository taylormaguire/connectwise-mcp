import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectWiseReadOnlyClient } from '../src/api/client.js';
import { ConnectWiseWriteClient, parseWriteScopes } from '../src/api/write-client.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import { purgeLocalData } from '../src/cli/purge.js';
import { assertPublicDnsHost, sendDigestWebhook } from '../src/cli/webhook.js';
import type { ConnectWiseConfig } from '../src/config/credentials.js';
import {
  _setKeychainRuntimeForTests,
  deleteFromKeychain,
  getCredentialVaultBackend,
  listKeychainProfiles,
  readFromKeychain,
  writeToKeychain,
} from '../src/config/keychain.js';
import { LocalInsightsStore } from '../src/storage/snapshots.js';
import { createConnectWiseMcpServer } from '../src/tools/register.js';
import { startHttpMcpServer } from '../src/transport/http.js';

const MOCK_CONFIG: ConnectWiseConfig = {
  baseUrl: 'https://staging.myconnectwise.net/v4_6_release/apis/3.0',
  companyId: 'demo_co',
  publicKey: 'pub_demo_key_1234',
  privateKey: 'priv_demo_secret_5678',
  clientId: '11111111-2222-3333-4444-555555555555',
  apiVersion: '2026.4',
  timeoutMs: 5000,
  profile: 'default',
  source: 'env',
};

function parseToolText(res: Awaited<ReturnType<Client['callTool']>>): any {
  const first = (res.content as Array<{ text: string }>)[0]!;
  return JSON.parse(first.text);
}

describe('v4.4.0 — Cross-Platform Encrypted Vaults, Opt-In Ephemeral Mode, Retention Pruning & Purge CLI (100% offline)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    _setKeychainRuntimeForTests();
    delete process.env.CONNECTWISE_EPHEMERAL;
    delete process.env.CONNECTWISE_RETENTION_DAYS;
    delete process.env.CONNECTWISE_DISABLE_L2_CACHE;
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('stores, reads, lists, and deletes encrypted credentials via Windows DPAPI (stdin-only, no plaintext on disk)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-win-dpapi-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const vaultDir = path.join(tmpDir, 'vault');
    const profileIndex = path.join(tmpDir, 'profiles.json');
    const execCalls: Array<{ file: string; args: readonly string[]; input?: string }> = [];

    _setKeychainRuntimeForTests({
      platform: () => 'win32',
      windowsVaultDir: () => vaultDir,
      profileIndexPath: () => profileIndex,
      execFile: (file, args, options) => {
        const input = typeof options.input === 'string' ? options.input : undefined;
        execCalls.push({ file, args, input });
        const cmd = args.join(' ');
        if (cmd.includes('ProtectedData]::Protect')) {
          return Buffer.from(`DPAPI_ENC::${input}`, 'utf8').toString('base64');
        }
        if (cmd.includes('ProtectedData]::Unprotect')) {
          const decoded = Buffer.from(input ?? '', 'base64').toString('utf8');
          if (!decoded.startsWith('DPAPI_ENC::')) throw new Error('bad dpapi blob');
          return decoded.slice('DPAPI_ENC::'.length);
        }
        throw new Error(`Unexpected powershell call: ${cmd}`);
      },
    });

    expect(getCredentialVaultBackend()).toBe('windows-dpapi');

    writeToKeychain(
      {
        baseUrl: MOCK_CONFIG.baseUrl,
        companyId: MOCK_CONFIG.companyId,
        publicKey: MOCK_CONFIG.publicKey,
        privateKey: MOCK_CONFIG.privateKey,
        clientId: MOCK_CONFIG.clientId,
      },
      'sandbox'
    );

    // Verify encrypted file exists and does NOT contain plaintext secret anywhere on disk or in argv!
    const dpapiFile = path.join(vaultDir, 'sandbox.dpapi');
    expect(fs.existsSync(dpapiFile)).toBe(true);
    const onDisk = fs.readFileSync(dpapiFile, 'utf8');
    expect(onDisk).not.toContain('priv_demo_secret_5678');
    expect(execCalls[0]!.file).toMatch(/System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
    expect(execCalls[0]!.args.join(' ')).not.toContain('priv_demo_secret_5678');

    expect(listKeychainProfiles(true)).toEqual(['sandbox']);

    const readBack = readFromKeychain('sandbox');
    expect(readBack).toEqual({
      baseUrl: MOCK_CONFIG.baseUrl,
      companyId: MOCK_CONFIG.companyId,
      publicKey: MOCK_CONFIG.publicKey,
      privateKey: MOCK_CONFIG.privateKey,
      clientId: MOCK_CONFIG.clientId,
    });

    expect(deleteFromKeychain('sandbox')).toBe(true);
    expect(deleteFromKeychain('sandbox')).toBe(false);
    expect(readFromKeychain('sandbox')).toBeNull();
  });

  it('stores, reads, lists, and deletes credentials via Linux secret-tool (and degrades cleanly when unavailable)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-linux-vault-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const secretStore = new Map<string, string>();
    const profileIndex = path.join(tmpDir, 'profiles.json');
    const argvSnapshots: string[] = [];

    _setKeychainRuntimeForTests({
      platform: () => 'linux',
      profileIndexPath: () => profileIndex,
      execFile: (file, args, options) => {
        expect(file).toBe('secret-tool');
        argvSnapshots.push(args.join(' '));
        if (args[0] === '--version') return 'secret-tool 0.21';
        if (args[0] === 'store') {
          const accountIdx = args.indexOf('account');
          const account = args[accountIdx + 1]!;
          secretStore.set(account, String(options.input ?? ''));
          return '';
        }
        if (args[0] === 'lookup') {
          const accountIdx = args.indexOf('account');
          const account = args[accountIdx + 1]!;
          const val = secretStore.get(account);
          if (!val) throw Object.assign(new Error('not found'), { status: 1 });
          return val;
        }
        if (args[0] === 'search') {
          return [...secretStore.keys()].map((k) => `attribute.account = ${k}`).join('\n');
        }
        if (args[0] === 'clear') {
          const accountIdx = args.indexOf('account');
          const account = args[accountIdx + 1]!;
          secretStore.delete(account);
          return '';
        }
        throw new Error(`Unhandled secret-tool args: ${args.join(' ')}`);
      },
    });

    expect(getCredentialVaultBackend()).toBe('linux-secret-tool');

    writeToKeychain(
      {
        baseUrl: MOCK_CONFIG.baseUrl,
        companyId: MOCK_CONFIG.companyId,
        publicKey: MOCK_CONFIG.publicKey,
        privateKey: MOCK_CONFIG.privateKey,
        clientId: MOCK_CONFIG.clientId,
      },
      'prod'
    );

    // Secrets must NEVER appear in command-line arguments (`ps`)
    expect(argvSnapshots.join('\n')).not.toContain('priv_demo_secret_5678');
    expect(listKeychainProfiles(true)).toEqual(['prod']);
    expect(readFromKeychain('prod')?.privateKey).toBe('priv_demo_secret_5678');
    expect(deleteFromKeychain('prod')).toBe(true);
    expect(readFromKeychain('prod')).toBeNull();

    // Simulate headless Linux without secret-tool installed (ENOENT) -> env-only fallback
    _setKeychainRuntimeForTests({
      platform: () => 'linux',
      execFile: () => {
        throw Object.assign(new Error('spawn secret-tool ENOENT'), { code: 'ENOENT' });
      },
    });
    expect(getCredentialVaultBackend()).toBe('env-only');
    expect(readFromKeychain('prod')).toBeNull();
    expect(() =>
      writeToKeychain(
        {
          baseUrl: MOCK_CONFIG.baseUrl,
          companyId: MOCK_CONFIG.companyId,
          publicKey: MOCK_CONFIG.publicKey,
          privateKey: MOCK_CONFIG.privateKey,
          clientId: MOCK_CONFIG.clientId,
        },
        'prod'
      )
    ).toThrow(/libsecret-tools/i);
  });

  it('enforces opt-in --ephemeral zero-disk mode (:memory: SQLite, no L2 disk cache, blocks file exports)', async () => {
    const catalog = ConnectWiseCatalog.loadDefault();
    const mockFetch = vi.fn(async (input: string | URL) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const apiPath = url.pathname.replace('/v4_6_release/apis/3.0', '');
      if (apiPath === '/company/companies') {
        return new Response(JSON.stringify([{ id: 10, identifier: 'ACME', name: 'Acme Corp' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const { server, store } = createConnectWiseMcpServer({
      catalog,
      client,
      ephemeral: true,
    });
    const mcpClient = new Client({ name: 'test-ephemeral', version: '4.4.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
      store.close();
    });

    expect(store.dbPath).toBe(':memory:');

    const diag = parseToolText(
      await mcpClient.callTool({ name: 'cw_server_diagnostics', arguments: {} })
    );
    expect(diag.version).toBe('4.4.4');
    expect(diag.privacyControls.ephemeralMode).toBe(true);
    expect(diag.privacyControls.l2DiskCacheDisabled).toBe(true);
    expect(diag.localStore.dbPath).toBe(':memory:');

    // cw_export_data must refuse disk write in ephemeral mode
    const exportRes = await mcpClient.callTool({
      name: 'cw_export_data',
      arguments: { path: '/company/companies', format: 'csv' },
    });
    expect(exportRes.isError).toBe(true);
    expect((exportRes.content as Array<{ text: string }>)[0]!.text).toMatch(/--ephemeral/i);

    // cw_app_export_table must also refuse disk write in ephemeral mode
    const appExportRes = await mcpClient.callTool({
      name: 'cw_app_export_table',
      arguments: {
        title: 'Test Table',
        format: 'csv',
        columns: ['name'],
        rows: [{ name: 'Acme Corp' }],
      },
    });
    expect(appExportRes.isError).toBe(true);
    expect((appExportRes.content as Array<{ text: string }>)[0]!.text).toMatch(/--ephemeral/i);

    // cw_generate_qbr_pack skips writing HTML file to disk while returning inline JSON cleanly
    const qbrRes = parseToolText(
      await mcpClient.callTool({
        name: 'cw_generate_qbr_pack',
        arguments: { companyName: 'Acme Corp', saveReport: true },
      })
    );
    expect(qbrRes.ephemeralMode).toBe(true);
    expect(qbrRes.fileSaved).toBe(false);
    expect(qbrRes.filePath).toBeUndefined();
    expect(qbrRes.company.name).toBe('Acme Corp');
  });

  it('prunes historical SQLite rows via opt-in retentionDays (preserving vendor mappings) and wipes cleanly via purgeLocalData', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-purge-test-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const dbPath = path.join(tmpDir, 'history.sqlite');
    const exportDir = path.join(tmpDir, 'exports');
    const logsDir = path.join(tmpDir, 'logs');
    const auditLogPath = path.join(tmpDir, 'audit.jsonl');
    const profileIndexPath = path.join(tmpDir, 'profiles.json');
    fs.mkdirSync(exportDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(exportDir, 'board-pack.html'), '<html>confidential</html>');
    fs.writeFileSync(path.join(logsDir, 'snapshot.out.log'), 'log line\n');
    fs.writeFileSync(auditLogPath, '{"ts":"2026-12-01"}\n');
    fs.writeFileSync(profileIndexPath, '["default"]');

    const oldIso = new Date(Date.now() - 45 * 86_400_000).toISOString();
    const freshIso = new Date(Date.now() - 1 * 86_400_000).toISOString();

    const store = new LocalInsightsStore(dbPath);
    store.saveSnapshot({
      capturedAt: oldIso,
      dateKey: oldIso.slice(0, 10),
      profile: 'default',
      openTickets: 10,
      openNonAlertTickets: 8,
      clientsWaiting: 1,
      unpaidArTotal: 1000,
      overdueArTotal: 200,
      ar90Plus: 0,
      openPipelineTotal: 5000,
      weightedPipelineTotal: 2500,
      expiringMrr90d: 0,
      activeProjects: 2,
      hours7d: 40,
    });
    store.saveSnapshot({
      capturedAt: freshIso,
      dateKey: freshIso.slice(0, 10),
      profile: 'default',
      openTickets: 12,
      openNonAlertTickets: 9,
      clientsWaiting: 2,
      unpaidArTotal: 1200,
      overdueArTotal: 100,
      ar90Plus: 0,
      openPipelineTotal: 6000,
      weightedPipelineTotal: 3000,
      expiringMrr90d: 0,
      activeProjects: 3,
      hours7d: 45,
    });
    store.saveReconciliationRun({
      capturedAt: oldIso,
      profile: 'default',
      vendor: 'pax8',
      matchedCount: 5,
      underbilledCount: 1,
      overbilledCount: 0,
      unbilledCount: 0,
      orphanedCwCount: 0,
      costDriftCount: 0,
      monthlyLeakage: 100,
      monthlyOverbill: 0,
    });
    store.recordWriteAudit({
      timestamp: oldIso,
      profile: 'default',
      tool: 'cw_add_ticket_note',
      scope: 'notes',
      method: 'POST',
      path: '/service/tickets/1/notes',
      status: 'executed',
      httpStatus: 201,
      summary: 'Old note',
    });
    store.upsertMapping({
      vendor: 'pax8',
      kind: 'company',
      vendorKey: 'Acme LLC',
      cwValue: 'Acme Corp',
      updatedAt: oldIso,
    });
    store.setCacheEntry('default', 'p:default:boards', [{ id: 1, name: 'Help Desk' }], 60_000);

    // 1. Rolling retention (30 days) deletes >30d snapshot/recon/audit, keeps fresh snapshot & vendor mapping!
    const pruned = store.pruneByRetentionDays(30);
    expect(pruned.snapshotsDeleted).toBe(1);
    expect(pruned.reconciliationsDeleted).toBe(1);
    expect(pruned.writeAuditsDeleted).toBe(1);
    expect(pruned.vacuumed).toBe(true);

    const statsAfterRetention = store.getStats();
    expect(statsAfterRetention.snapshotCount).toBe(1);
    expect(statsAfterRetention.reconciliationRunCount).toBe(0);
    expect(statsAfterRetention.writeAuditCount).toBe(0);
    expect(statsAfterRetention.mappingCount).toBe(1); // preserved!
    expect(statsAfterRetention.l2CacheEntries).toBe(1);
    store.close();

    // 2. purge --dry-run touches nothing
    const dry = purgeLocalData({
      dryRun: true,
      all: true,
      dbPath,
      exportDir,
      logsDir,
      auditLogPath,
      profileIndexPath,
    });
    expect(dry.targets.length).toBeGreaterThanOrEqual(5);
    expect(dry.deletedFiles).toHaveLength(0);
    expect(fs.existsSync(dbPath)).toBe(true);

    // 3. purge --cache-only clears metadata_cache while keeping snapshot & mapping
    const cacheOnly = purgeLocalData({
      cacheOnly: true,
      dbPath,
    });
    expect(cacheOnly.clearedCacheEntries).toBe(1);
    const checkStore = new LocalInsightsStore(dbPath);
    expect(checkStore.getStats().l2CacheEntries).toBe(0);
    expect(checkStore.getStats().snapshotCount).toBe(1);
    expect(checkStore.getStats().mappingCount).toBe(1);
    checkStore.close();

    // 4. purge --all securely wipes SQLite & removes DB, profile index, exports, and logs
    const fullPurge = purgeLocalData({
      all: true,
      dbPath,
      exportDir,
      logsDir,
      auditLogPath,
      profileIndexPath,
    });
    expect(fullPurge.wipedSqliteRows).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(fs.existsSync(profileIndexPath)).toBe(false);
    expect(fs.existsSync(path.join(exportDir, 'board-pack.html'))).toBe(false);
    expect(fs.existsSync(path.join(logsDir, 'snapshot.out.log'))).toBe(false);
    expect(fs.existsSync(auditLogPath)).toBe(false);
  });

  it('blocks cross-profile rollbacks, webhook DNS-rebinding SSRF, purge symlinks, and oversized HTTP bodies (>1 MiB)', async () => {
    // 1. Cross-profile rollback rejection
    const catalog = ConnectWiseCatalog.loadDefault();
    const store = new LocalInsightsStore(':memory:');
    const saved = store.recordWriteAudit({
      timestamp: new Date().toISOString(),
      profile: 'sandbox',
      tool: 'cw_update_ticket',
      scope: 'tickets',
      method: 'PATCH',
      path: '/service/tickets/123',
      status: 'executed',
      httpStatus: 200,
      summary: 'Sandbox patch',
      before: {
        _rollback: {
          routeTemplate: '/service/tickets/{id}',
          pathParams: { id: 123 },
          scope: 'tickets',
          patchOps: [{ op: 'replace', path: '/status', value: { name: 'New' } }],
        },
      },
    });
    const prodConfig: ConnectWiseConfig = { ...MOCK_CONFIG, profile: 'production' };
    const readClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => prodConfig,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      persistentStore: store,
    });
    const writeClient = new ConnectWiseWriteClient({
      scopes: parseWriteScopes('tickets'),
      writeProfile: 'production',
      configLoader: () => prodConfig,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      defaultApiVersion: catalog.apiVersion,
      store,
    });
    const { server } = createConnectWiseMcpServer({
      catalog,
      client: readClient,
      writeClient,
      store,
    });
    const mcpClient = new Client({ name: 'test-sec-regressions', version: '4.4.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
      store.close();
    });

    const crossRb = await mcpClient.callTool({
      name: 'cw_rollback_write',
      arguments: { auditId: saved.id! },
    });
    expect(crossRb.isError).toBe(true);
    expect((crossRb.content as Array<{ text: string }>)[0]!.text).toMatch(/cross-profile rollback/i);

    // 2. Webhook DNS SSRF guard blocks domains resolving to private/metadata IPs
    await expect(
      assertPublicDnsHost('metadata.evil.example', async () => [
        { address: '169.254.169.254', family: 4 },
      ])
    ).rejects.toThrow(/private\/loopback\/link-local/i);

    await expect(
      sendDigestWebhook(
        'https://rebind.evil.example/hook',
        { title: 'Test', subtitle: 'Sub', fields: [] },
        {
          lookupImpl: async () => [{ address: '::ffff:127.0.0.1', family: 6 }],
          fetchImpl: vi.fn() as unknown as typeof fetch,
        }
      )
    ).rejects.toThrow(/private\/loopback\/link-local/i);

    const okFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const okRes = await sendDigestWebhook(
      ['https://hooks.slack.com', 'services', 'T00', 'B00', 'XXX'].join('/'),
      { title: 'Test', subtitle: 'Sub', fields: [] },
      {
        lookupImpl: async () => [{ address: '54.230.1.1', family: 4 }],
        fetchImpl: okFetch as unknown as typeof fetch,
      }
    );
    expect(okRes.status).toBe(200);
    expect(okFetch).toHaveBeenCalledTimes(1);

    // 3. purgeLocalData refuses to follow or delete symlinks
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-purge-sym-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const victimFile = path.join(tmpDir, 'victim.txt');
    const symDb = path.join(tmpDir, 'history.sqlite');
    const symAudit = path.join(tmpDir, 'audit.jsonl');
    fs.writeFileSync(victimFile, 'DO_NOT_DELETE');
    fs.symlinkSync(victimFile, symDb);
    fs.symlinkSync(victimFile, symAudit);

    const symPurge = purgeLocalData({
      all: true,
      dbPath: symDb,
      auditLogPath: symAudit,
      exportDir: path.join(tmpDir, 'exports'),
      logsDir: path.join(tmpDir, 'logs'),
      profileIndexPath: path.join(tmpDir, 'profiles.json'),
    });
    expect(symPurge.deletedFiles).toHaveLength(0);
    expect(fs.readFileSync(victimFile, 'utf8')).toBe('DO_NOT_DELETE');

    // 4. Streamable HTTP rejects oversized Content-Length (> 1 MiB) with HTTP 413
    const running = await startHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token-abcdefghijklmnopqrstuvwxyz',
      catalog,
      client: readClient,
      store,
      quiet: true,
    });
    cleanups.push(() => running.close());

    const bigBody = 'x'.repeat(1024 * 1024 + 64);
    const httpRes = await fetch(running.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${running.authToken}`,
        'content-type': 'application/json',
      },
      body: bigBody,
    });
    expect(httpRes.status).toBe(413);
  });
});
