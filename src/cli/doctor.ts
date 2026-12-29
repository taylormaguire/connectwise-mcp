#!/usr/bin/env node
/**
 * Health & ConnectWise API permission diagnostic CLI.
 *
 * Checks:
 *  1. Node runtime, compiled dist/index.js, and GET-only OpenAPI catalog
 *  2. Keychain / environment credential configuration (never prints secrets)
 *  3. Connectivity & auth via read-only GET /system/info
 *  4. Read-permission probe via harmless GET .../count across all 12 ConnectWise domains
 *
 * Usage:
 *   npm run doctor
 *   npm run doctor -- --profile sandbox
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConnectWiseReadOnlyClient } from '../api/client.js';
import { ConnectWiseCatalog } from '../catalog/index.js';
import { inspectCredentialStatus, loadConfig } from '../config/credentials.js';
import { isSupportedNode, MIN_NODE_VERSION } from '../config/node-version.js';

export interface PermissionProbe {
  domain: string;
  label: string;
  path: string;
}

export const DOMAIN_PERMISSION_PROBES: readonly PermissionProbe[] = [
  { domain: 'system', label: 'Members', path: '/system/members/count' },
  { domain: 'service', label: 'Service Tickets', path: '/service/tickets/count' },
  { domain: 'time', label: 'Time Entries', path: '/time/entries/count' },
  { domain: 'project', label: 'Projects', path: '/project/projects/count' },
  { domain: 'company', label: 'Companies', path: '/company/companies/count' },
  { domain: 'company', label: 'Configurations', path: '/company/configurations/count' },
  { domain: 'finance', label: 'Agreements', path: '/finance/agreements/count' },
  { domain: 'finance', label: 'Invoices', path: '/finance/invoices/count' },
  { domain: 'sales', label: 'Opportunities', path: '/sales/opportunities/count' },
  { domain: 'schedule', label: 'Schedule Entries', path: '/schedule/entries/count' },
  { domain: 'expense', label: 'Expense Entries', path: '/expense/entries/count' },
  { domain: 'procurement', label: 'Purchase Orders', path: '/procurement/purchaseorders/count' },
  { domain: 'marketing', label: 'Campaigns', path: '/marketing/campaigns/count' },
  { domain: 'company', label: 'Config Types', path: '/company/configurations/types/count' },
];

export interface ProbeResult {
  domain: string;
  label: string;
  path: string;
  ok: boolean;
  durationMs: number;
  count?: number;
  error?: string;
}

export async function runPermissionProbes(
  client: ConnectWiseReadOnlyClient,
  probes: readonly PermissionProbe[] = DOMAIN_PERMISSION_PROBES
): Promise<ProbeResult[]> {
  return Promise.all(
    probes.map(async (probe): Promise<ProbeResult> => {
      const t0 = Date.now();
      try {
        const res = await client.count({ path: probe.path });
        return {
          domain: probe.domain,
          label: probe.label,
          path: probe.path,
          ok: true,
          durationMs: Date.now() - t0,
          count: res.count,
        };
      } catch (err) {
        return {
          domain: probe.domain,
          label: probe.label,
          path: probe.path,
          ok: false,
          durationMs: Date.now() - t0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    })
  );
}

function parseProfile(argv: string[]): string {
  let profile = process.env.CONNECTWISE_PROFILE?.trim() || 'default';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--profile' && argv[i + 1]) {
      profile = argv[++i]!;
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length);
    }
  }
  return profile;
}

async function main(): Promise<void> {
  const profile = parseProfile(process.argv.slice(2));
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const projectRoot = path.resolve(__dirname, '../..');
  const distIndex = path.join(projectRoot, 'dist/index.js');
  const distCatalog = path.join(projectRoot, 'dist/generated/catalog.json');

  console.log('\nConnectWise PSA Read-Only MCP — Doctor\n');

  // 1. Environment & build checks
  const nodeOk = isSupportedNode();
  console.log(
    `[${nodeOk ? 'OK' : 'WARN'}] Node.js runtime: v${process.versions.node}${nodeOk ? '' : ` (${MIN_NODE_VERSION} or newer is needed)`}`
  );
  console.log(
    `[${fs.existsSync(distIndex) ? 'OK' : 'WARN'}] Built entrypoint: ${distIndex}${fs.existsSync(distIndex) ? '' : ' (run "npm run build")'}`
  );
  console.log(
    `[${fs.existsSync(distCatalog) ? 'OK' : 'WARN'}] Built catalog: ${distCatalog}`
  );

  const catalog = ConnectWiseCatalog.loadDefault();
  console.log(
    `[OK] Catalog loaded: ${catalog.endpointCount} GET-only endpoints across ${catalog.listDomains().length} domains (${catalog.schemaCount} schemas, API v${catalog.apiVersion})`
  );

  // 2. Credentials check
  const status = inspectCredentialStatus({ profile });
  if (!status.configured) {
    console.log(`\n[FAIL] Credentials not configured for profile "${status.profile}".`);
    console.log(`       Missing: ${status.missingFields.join(', ')}`);
    console.log('       Run "npm run setup-credentials" to store them securely in macOS Keychain.\n');
    process.exit(1);
  }

  console.log(
    `[OK] Credentials configured (profile="${status.profile}", source=${status.source}, baseUrl=${status.masked.baseUrl}, companyId=${status.masked.companyId})`
  );

  // 3. Connectivity check (/system/info)
  const config = loadConfig({ profile, defaultApiVersion: catalog.apiVersion });
  const client = new ConnectWiseReadOnlyClient({ catalog, configLoader: () => config });

  console.log('\nChecking ConnectWise API connectivity (GET /system/info)...');
  try {
    const info = await client.get<Record<string, unknown>>({ path: '/system/info' });
    const ver = typeof info.data?.version === 'string' ? info.data.version : 'unknown';
    const isCloud = typeof info.data?.isCloud === 'boolean' ? info.data.isCloud : 'unknown';
    console.log(`[OK] Connected! ConnectWise Manage version ${ver} (cloud=${String(isCloud)})`);
  } catch (err) {
    console.log(`[FAIL] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }

  // 4. Domain permission probes
  console.log('\nProbing read permissions across all 12 ConnectWise API domains...');
  const probeStart = Date.now();
  const results = await runPermissionProbes(client);
  const totalElapsed = Date.now() - probeStart;
  let passed = 0;
  for (const r of results) {
    if (r.ok) {
      passed += 1;
      console.log(
        `  [OK]   ${r.domain.padEnd(15)} ${r.label.padEnd(18)} count=${String(r.count).padEnd(9)} (${r.durationMs}ms)`
      );
    } else {
      console.log(
        `  [DENY] ${r.domain.padEnd(15)} ${r.label.padEnd(18)} (${r.durationMs}ms) ${r.error}`
      );
    }
  }

  const telemetry = client.getTelemetry();
  console.log(
    `\nSummary: ${passed}/${results.length} module read probes succeeded in ${totalElapsed}ms ` +
      `(avg=${telemetry.avgLatencyMs}ms, max=${telemetry.maxLatencyMs}ms, retries=${telemetry.retries}, 429s=${telemetry.rateLimit429Count}).`
  );
  if (passed < results.length) {
    console.log(
      'Tip: Any [DENY] module usually means your ConnectWise API Member Security Role lacks Inquire=All for that section.'
    );
  }
  console.log('');
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error(`Doctor failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
