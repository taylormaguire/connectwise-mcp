#!/usr/bin/env node
import { ConnectWiseReadOnlyClient } from '../api/client.js';
import { sanitizeUntrustedString } from '../api/prune.js';
import { ConnectWiseEntityResolver } from '../api/resolver.js';
import { ConnectWiseCatalog } from '../catalog/index.js';
import { loadConfig } from '../config/credentials.js';
import {
  assertDiskExportAllowed,
  isEphemeralMode,
  resolveExportDir,
  resolveSafeFileInDir,
  writeSecureFileSync,
} from '../config/fs-safe.js';
import { LocalInsightsStore } from '../storage/snapshots.js';
import { captureKpiSnapshot, evaluateKpiAnomalies } from '../tools/insights.js';
import { sendDigestWebhook } from './webhook.js';

type DigestMode = 'morning' | 'weekly' | 'ar';

function parseArgs(argv: string[]): {
  mode: DigestMode;
  profile?: string;
  excludeBoards?: string[];
  save: boolean;
  noSnapshot: boolean;
  webhookUrl?: string;
  dryRunWebhook: boolean;
} {
  let mode: DigestMode = 'morning';
  let profile: string | undefined;
  let excludeBoards: string[] | undefined;
  let save = false;
  let noSnapshot = false;
  let webhookUrl = process.env.CONNECTWISE_WEBHOOK_URL?.trim() || undefined;
  let dryRunWebhook = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--save') save = true;
    else if (arg === '--no-snapshot') noSnapshot = true;
    else if (arg === '--dry-run-webhook') dryRunWebhook = true;
    else if (arg === '--webhook-url' && argv[i + 1]) webhookUrl = argv[++i];
    else if (arg.startsWith('--webhook-url=')) webhookUrl = arg.slice('--webhook-url='.length);
    else if (arg === '--mode' && argv[i + 1]) {
      const m = argv[++i]!.toLowerCase();
      if (m === 'morning' || m === 'weekly' || m === 'ar') mode = m;
    } else if (arg.startsWith('--mode=')) {
      const m = arg.slice('--mode='.length).toLowerCase();
      if (m === 'morning' || m === 'weekly' || m === 'ar') mode = m;
    } else if (arg === '--profile' && argv[i + 1]) profile = argv[++i];
    else if (arg.startsWith('--profile=')) profile = arg.slice('--profile='.length);
    else if (arg === '--exclude-boards' && argv[i + 1]) {
      excludeBoards = argv[++i]!.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--exclude-boards=')) {
      excludeBoards = arg.slice('--exclude-boards='.length).split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return { mode, profile, excludeBoards, save, noSnapshot, webhookUrl, dryRunWebhook };
}

function fmtMoney(n: number): string {
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDelta(n: number | undefined, isMoney = false, suffix = ''): string {
  if (n === undefined) return '—';
  const sign = n > 0 ? '+' : n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return isMoney ? `${sign}${fmtMoney(abs)}` : `${sign}${abs}${suffix}`;
}

function safeMdInline(raw: unknown, maxLen = 160): string {
  return sanitizeUntrustedString(String(raw ?? ''))
    .replace(/[\r\n]+/g, ' ')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim()
    .slice(0, maxLen);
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
    const snap = await captureKpiSnapshot(client, store, {
      excludeBoards: args.excludeBoards,
      save: !args.noSnapshot,
      resolver,
    });
    const s = snap.snapshot;
    const d = snap.deltas;

    // Fetch targeted highlights based on digest mode
    const [waitingTickets, oldestInvoices, openSheets] = await Promise.all([
      args.mode !== 'ar'
        ? client
            .get<Array<Record<string, unknown>>>({
              path: '/service/tickets',
              conditions: 'closedFlag=false and customerUpdatedFlag=true',
              fields: 'id,summary,company,board,owner,priority',
              orderBy: 'id desc',
              pageSize: 10,
            })
            .then((r) => r.data)
            .catch(() => [])
        : Promise.resolve([]),
      args.mode !== 'morning'
        ? client
            .get<Array<Record<string, unknown>>>({
              path: '/finance/invoices',
              conditions: 'balance > 0',
              fields: 'id,invoiceNumber,company,dueDate,balance',
              orderBy: 'dueDate asc',
              pageSize: 10,
            })
            .then((r) => r.data)
            .catch(() => [])
        : Promise.resolve([]),
      args.mode === 'weekly'
        ? client
            .get<Array<Record<string, unknown>>>({
              path: '/time/sheets',
              conditions: 'status in ("Open", "Rejected")',
              fields: 'id,member,dateStart,dateEnd,status,hours',
              orderBy: 'dateStart desc',
              pageSize: 15,
            })
            .then((r) => r.data)
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const titleMap: Record<DigestMode, string> = {
      morning: 'Morning Operations & Dispatch Digest',
      weekly: 'Weekly Executive & Service Digest',
      ar: 'Accounts Receivable & Collections Digest',
    };

    const lines: string[] = [
      `# ConnectWise PSA — ${titleMap[args.mode]}`,
      `> **Date:** ${s.dateKey} · **Profile:** \`${s.profile}\`${args.excludeBoards?.length ? ` · **Excluded Boards:** ${args.excludeBoards.join(', ')}` : ''}`,
      '',
      '## Key Performance Indicators',
      '| Metric | Current | Change vs. Prior Snapshot |',
      '| --- | ---: | ---: |',
      `| Open Tickets (Total / Non-Alert) | ${s.openTickets} / ${s.openNonAlertTickets} | ${fmtDelta(d?.openTickets)} / ${fmtDelta(d?.openNonAlertTickets)} |`,
      `| Clients Waiting on Us | **${s.clientsWaiting}** | ${fmtDelta(d?.clientsWaiting)} |`,
      `| 30-Day SLA Compliance | ${s.slaCompliancePct != null ? `${s.slaCompliancePct}%` : 'N/A'} | ${fmtDelta(d?.slaCompliancePct, false, '%')} |`,
      `| Unpaid / Overdue AR | ${fmtMoney(s.unpaidArTotal)} / ${fmtMoney(s.overdueArTotal)} | ${fmtDelta(d?.unpaidArTotal, true)} |`,
      `| AR 90+ Days Past Due | **${fmtMoney(s.ar90Plus)}** | ${fmtDelta(d?.ar90Plus, true)} |`,
      `| Weighted Pipeline (Top 10 Recent) | ${fmtMoney(s.weightedPipelineTotal)} | ${fmtDelta(d?.weightedPipelineTotal, true)} |`,
      `| Agreements Expiring (<90d MRR) | ${fmtMoney(s.expiringMrr90d)}/mo | — |`,
      `| Active Projects | ${s.activeProjects} | — |`,
      `| 7-Day Hours Logged (Billable %) | ${s.hours7d}h (${s.billablePct7d != null ? `${s.billablePct7d}%` : 'N/A'}) | ${fmtDelta(d?.hours7d, false, 'h')} |`,
      '',
    ];

    if (waitingTickets.length > 0) {
      lines.push(`## Clients Waiting on Us (Top ${waitingTickets.length})`);
      for (const t of waitingTickets) {
        const comp = safeMdInline((t.company as { name?: string } | undefined)?.name ?? 'Unknown', 80);
        const owner = safeMdInline((t.owner as { identifier?: string } | undefined)?.identifier ?? 'Unassigned', 60);
        const summary = safeMdInline(t.summary ?? '', 140);
        lines.push(`- **#${t.id}** [${comp}] ${summary} *(Owner: ${owner})*`);
      }
      lines.push('');
    }

    if (oldestInvoices.length > 0) {
      lines.push(`## Oldest Unpaid Invoices (Top ${oldestInvoices.length})`);
      for (const inv of oldestInvoices) {
        const comp = safeMdInline((inv.company as { name?: string } | undefined)?.name ?? 'Unknown', 80);
        const invNum = safeMdInline(inv.invoiceNumber ?? inv.id, 40);
        const due = typeof inv.dueDate === 'string' ? inv.dueDate.slice(0, 10) : 'N/A';
        const bal = typeof inv.balance === 'number' ? fmtMoney(inv.balance) : '$0.00';
        lines.push(`- **Invoice ${invNum}** — ${comp} · Due ${due} · Balance **${bal}**`);
      }
      lines.push('');
    }

    if (openSheets.length > 0) {
      lines.push(`## Unsubmitted / Rejected Timesheets (Recent ${openSheets.length})`);
      for (const sh of openSheets) {
        const mem = safeMdInline((sh.member as { identifier?: string } | undefined)?.identifier ?? 'Unknown', 60);
        const period = `${String(sh.dateStart ?? '').slice(0, 10)} → ${String(sh.dateEnd ?? '').slice(0, 10)}`;
        lines.push(`- **${mem}** (${period}): ${safeMdInline(sh.status, 40)} · ${sh.hours ?? 0}h`);
      }
      lines.push('');
    }

    const reconRuns = store.listReconciliationRuns({ profile: s.profile, limit: 1 });
    if (reconRuns[0]) {
      const rr = reconRuns[0];
      lines.push('## Latest License Reconciliation Run');
      lines.push(
        `- **${rr.vendor.toUpperCase()}** (${rr.capturedAt.slice(0, 10)}): ${rr.underbilledCount} underbilled, ${rr.unbilledCount} unbilled, ${rr.overbilledCount} overbilled — Monthly Leakage: **${fmtMoney(rr.monthlyLeakage)}**`
      );
      lines.push('');
    }

    const history = store.listSnapshots({ profile: s.profile, limit: 30 });
    const anomalies = evaluateKpiAnomalies(s, history, reconRuns[0]);
    if (anomalies.length > 0) {
      lines.push(`## Proactive Alerts (${anomalies.length})`);
      for (const a of anomalies) {
        lines.push(`- **[${a.severity.toUpperCase()}] ${a.metric}:** ${a.message}`);
      }
      lines.push('');
    }

    const markdown = lines.join('\n');
    if (args.save) {
      assertDiskExportAllowed('digest --save');
      const outDir = resolveExportDir();
      const filePath = resolveSafeFileInDir(
        outDir,
        `digest-${args.mode}-${s.dateKey}`,
        `digest-${args.mode}-${s.dateKey}`,
        '.md'
      );
      writeSecureFileSync(filePath, markdown);
      console.log(`Saved digest (mode 0600) -> ${filePath}\n`);
    }

    if (args.webhookUrl) {
      const wh = await sendDigestWebhook(
        args.webhookUrl,
        {
          title: `ConnectWise PSA — ${titleMap[args.mode]}`,
          subtitle: `${s.dateKey} · profile=${s.profile}`,
          fields: [
            { label: 'Open Tickets (Non-Alert)', value: `${s.openNonAlertTickets} (${fmtDelta(d?.openNonAlertTickets)})` },
            { label: 'Clients Waiting', value: `${s.clientsWaiting} (${fmtDelta(d?.clientsWaiting)})` },
            { label: '30d SLA Compliance', value: s.slaCompliancePct != null ? `${s.slaCompliancePct}%` : 'N/A' },
            { label: 'AR 90+ Days', value: fmtMoney(s.ar90Plus) },
            { label: 'Expiring MRR (<90d)', value: `${fmtMoney(s.expiringMrr90d)}/mo` },
            { label: '7d Hours (Billable %)', value: `${s.hours7d}h (${s.billablePct7d != null ? `${s.billablePct7d}%` : 'N/A'})` },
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
      console.error(
        wh.dryRun
          ? `[webhook dry-run (${wh.provider})] ${JSON.stringify(wh.payload)}`
          : `Delivered ${wh.provider} webhook alert (HTTP ${wh.status}).`
      );
    }
    console.log(markdown);
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error(`Digest failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
