#!/usr/bin/env node
import { ConnectWiseReadOnlyClient } from '../api/client.js';
import { ConnectWiseEntityResolver } from '../api/resolver.js';
import { ConnectWiseCatalog } from '../catalog/index.js';
import { loadConfig } from '../config/credentials.js';
import { isEphemeralMode } from '../config/fs-safe.js';
import { LocalInsightsStore } from '../storage/snapshots.js';
import { captureKpiSnapshot, evaluateKpiAnomalies } from '../tools/insights.js';
import { sendDigestWebhook } from './webhook.js';

function parseArgs(argv: string[]): {
  profile?: string;
  excludeBoards?: string[];
  json: boolean;
  webhookUrl?: string;
  dryRunWebhook: boolean;
  alertsOnly: boolean;
} {
  let profile: string | undefined;
  let excludeBoards: string[] | undefined;
  let json = false;
  let webhookUrl = process.env.CONNECTWISE_WEBHOOK_URL?.trim() || undefined;
  let dryRunWebhook = false;
  let alertsOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--dry-run-webhook') dryRunWebhook = true;
    else if (arg === '--alerts-only') alertsOnly = true;
    else if (arg === '--webhook-url' && argv[i + 1]) webhookUrl = argv[++i];
    else if (arg.startsWith('--webhook-url=')) webhookUrl = arg.slice('--webhook-url='.length);
    else if (arg === '--profile' && argv[i + 1]) profile = argv[++i];
    else if (arg.startsWith('--profile=')) profile = arg.slice('--profile='.length);
    else if (arg === '--exclude-boards' && argv[i + 1]) {
      excludeBoards = argv[++i]!.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--exclude-boards=')) {
      excludeBoards = arg.slice('--exclude-boards='.length).split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return { profile, excludeBoards, json, webhookUrl, dryRunWebhook, alertsOnly };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const catalog = ConnectWiseCatalog.loadDefault();
  const client = new ConnectWiseReadOnlyClient({
    catalog,
    configLoader: (p) =>
      loadConfig({
        profile: p ?? args.profile,
        defaultApiVersion: catalog.apiVersion,
      }),
  });
  const store = new LocalInsightsStore();
  const disableL2 =
    isEphemeralMode() ||
    process.env.CONNECTWISE_DISABLE_L2_CACHE?.trim().toLowerCase() === 'true';
  if (!disableL2) {
    client.attachPersistentStore(store);
  }

  try {
    const resolver = new ConnectWiseEntityResolver(client);
    const res = await captureKpiSnapshot(client, store, {
      excludeBoards: args.excludeBoards,
      save: true,
      resolver,
    });
    const history = store.listSnapshots({ profile: res.snapshot.profile, limit: 30 });
    const latestRecon = store.listReconciliationRuns({ profile: res.snapshot.profile, limit: 1 })[0];
    const anomalies = evaluateKpiAnomalies(res.snapshot, history, latestRecon);

    if (args.webhookUrl && (!args.alertsOnly || anomalies.length > 0)) {
      const s = res.snapshot;
      const wh = await sendDigestWebhook(
        args.webhookUrl,
        {
          title: `ConnectWise KPI Snapshot (${s.dateKey})`,
          subtitle: `profile=${s.profile} · ${anomalies.length} alert(s)`,
          fields: [
            { label: 'Open Tickets (Non-Alert)', value: String(s.openNonAlertTickets) },
            { label: 'Clients Waiting', value: String(s.clientsWaiting) },
            { label: '30d SLA Compliance', value: s.slaCompliancePct != null ? `${s.slaCompliancePct}%` : 'N/A' },
            { label: 'AR 90+ Days', value: `$${s.ar90Plus.toFixed(2)}` },
            { label: 'Expiring MRR (<90d)', value: `$${s.expiringMrr90d.toFixed(2)}/mo` },
            { label: '7d Hours', value: `${s.hours7d}h` },
          ],
          anomalies: anomalies.map((a) => ({
            severity: a.severity,
            metric: a.metric,
            message: a.message,
          })),
          footer: 'ConnectWise Read-Only MCP v4.0',
        },
        { dryRun: args.dryRunWebhook }
      );
      if (!args.json) {
        console.error(
          wh.dryRun
            ? `[webhook dry-run (${wh.provider})] ${JSON.stringify(wh.payload)}`
            : `Delivered ${wh.provider} snapshot webhook (HTTP ${wh.status}).`
        );
      }
    }

    if (args.json) {
      console.log(JSON.stringify({ ...res, anomalies, storeStats: store.getStats() }, null, 2));
      return;
    }

    const s = res.snapshot;
    const d = res.deltas;
    const fmtDelta = (val: number | undefined, suffix = '') =>
      val === undefined ? '' : ` (${val >= 0 ? '+' : ''}${val}${suffix})`;

    console.log(`\nConnectWise KPI Snapshot Captured (#${s.id} · profile="${s.profile}" · ${s.dateKey})`);
    console.log(`  Open Tickets:         ${s.openTickets}${fmtDelta(d?.openTickets)} (non-alert: ${s.openNonAlertTickets}${fmtDelta(d?.openNonAlertTickets)})`);
    console.log(`  Clients Waiting:      ${s.clientsWaiting}${fmtDelta(d?.clientsWaiting)}`);
    console.log(`  30d SLA Compliance:   ${s.slaCompliancePct != null ? `${s.slaCompliancePct}%` : 'N/A'}${fmtDelta(d?.slaCompliancePct, '%')}`);
    console.log(`  Unpaid / Overdue AR:  $${s.unpaidArTotal.toFixed(2)}${fmtDelta(d?.unpaidArTotal)} / $${s.overdueArTotal.toFixed(2)} (90+d: $${s.ar90Plus.toFixed(2)})`);
    console.log(`  Weighted Pipeline:    $${s.weightedPipelineTotal.toFixed(2)}${fmtDelta(d?.weightedPipelineTotal)} (open top-10: $${s.openPipelineTotal.toFixed(2)})`);
    console.log(`  Expiring 90d MRR:     $${s.expiringMrr90d.toFixed(2)}/mo`);
    console.log(`  Active Projects:      ${s.activeProjects}`);
    console.log(`  7d Hours Logged:      ${s.hours7d}h${fmtDelta(d?.hours7d, 'h')} (${s.billablePct7d != null ? `${s.billablePct7d}% billable` : 'N/A'})`);
    console.log(`  Stored in SQLite:     ${store.dbPath} (${store.getStats().snapshotCount} total snapshots)\n`);
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error(`Snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
