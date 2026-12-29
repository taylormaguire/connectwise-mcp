import { pathToFileURL } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import {
  cwDateRange,
  cwEquals,
  joinConditions,
  normalizeIsoDateOnly,
} from '../api/conditions.js';
import { pruneResponseData, sanitizeUntrustedString } from '../api/prune.js';
import type { ConnectWiseEntityResolver } from '../api/resolver.js';
import {
  isEphemeralMode,
  resolveExportDir,
  resolveSafeFileInDir,
  writeSecureFileSync,
} from '../config/fs-safe.js';
import type { LocalInsightsStore } from '../storage/snapshots.js';
import {
  createProgressReporter,
  DASHBOARD_TOOL_META,
  LOCAL_WRITE_ANNOTATIONS,
  runSafeTool,
} from './helpers.js';
import { evaluateKpiAnomalies } from './insights.js';

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function pct(num: number, den: number): number | undefined {
  if (!Number.isFinite(den) || den <= 0) return undefined;
  return round2((num / den) * 100);
}

function parseNum(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number.parseFloat(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function refName(obj: unknown, fallback = 'Unknown'): string {
  if (obj && typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    if (typeof rec.name === 'string' && rec.name.trim()) return rec.name.trim();
    if (typeof rec.identifier === 'string' && rec.identifier.trim()) return rec.identifier.trim();
  }
  return fallback;
}

function refIdentifier(obj: unknown, fallback = 'Unassigned'): string {
  if (obj && typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    if (typeof rec.identifier === 'string' && rec.identifier.trim()) return rec.identifier.trim();
    if (typeof rec.name === 'string' && rec.name.trim()) return rec.name.trim();
  }
  return fallback;
}

function escHtml(raw: unknown): string {
  return sanitizeUntrustedString(String(raw ?? ''))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtMoney(n: number | undefined): string {
  const val = typeof n === 'number' && Number.isFinite(n) ? n : 0;
  return `$${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export interface ExecutiveBoardPackData {
  mspName: string;
  profile: string;
  generatedAt: string;
  period: { dateFrom: string; dateTo: string; days: number };
  headline: {
    openTicketsTotal: number;
    openNonAlertTickets: number;
    clientsWaiting: number;
    openedInPeriod: number;
    closedInPeriod: number;
    killRatePercent?: number;
    slaCompliancePercent?: number;
    sameDayResolutionPercent?: number;
    loggedHours: number;
    billablePercent?: number;
    unpaidArTotal: number;
    overdueArTotal: number;
    ar90Plus: number;
    expiringMrr90d: number;
    expiringAgreements90dCount: number;
    activeProjectsCount: number;
    criticalProjectsCount: number;
    overBudgetProjectsCount: number;
    pastDueProjectsCount: number;
    uninvoicedProductsExposure: number;
    uninvoicedProductsCount: number;
    unagreedFreeWorkExposure: number;
    unagreedFreeWorkCount: number;
    latestReconMonthlyLeakage?: number;
    latestReconVendor?: string;
    anomalyCount: number;
    criticalAnomalyCount: number;
  };
  profitability: {
    agreementsEvaluated: number;
    periodRevenue: number;
    toolCogs: number;
    laborCost: number;
    grossProfit: number;
    grossMarginPercent?: number;
    blendedEhr?: number;
    underwaterCount: number;
    atRiskCount: number;
    starCount: number;
    topAtRisk: Array<{
      companyName: string;
      agreementName: string;
      periodRevenue: number;
      toolCogs: number;
      laborHours: number;
      laborCost: number;
      grossProfit: number;
      grossMarginPercent?: number;
      effectiveHourlyRate?: number;
      tier: string;
    }>;
    topStars: Array<{
      companyName: string;
      agreementName: string;
      periodRevenue: number;
      grossProfit: number;
      grossMarginPercent?: number;
      effectiveHourlyRate?: number;
    }>;
  };
  arBuckets: Array<{ bucket: string; invoiceCount: number; balance: number }>;
  topPastDueAccounts: Array<{ companyName: string; balance: number; oldestDueDate: string; invoiceCount: number }>;
  criticalProjects: Array<{
    projectId: number;
    companyName: string;
    name: string;
    manager: string;
    budgetHours: number;
    actualHours: number;
    burnPercent?: number;
    daysOverdue: number;
  }>;
  expiringAgreements: Array<{
    agreementId: number;
    companyName: string;
    agreementName: string;
    endDate: string;
    monthlyRevenue: number;
  }>;
  topBoards: Array<{ board: string; opened: number; closed: number; killRatePercent?: number }>;
  anomalies: Array<{ severity: string; metric: string; message: string; recommendedTool: string }>;
  truncationFlags: {
    ticketsTruncated: boolean;
    timeTruncated: boolean;
    agreementsTruncated: boolean;
    invoicesTruncated: boolean;
    productsTruncated: boolean;
    projectsTruncated: boolean;
  };
}

export function renderExecutiveBoardPackHtml(d: ExecutiveBoardPackData): string {
  const h = d.headline;
  const p = d.profitability;
  const anyTruncated = Object.values(d.truncationFlags).some(Boolean);
  const statusPill = (cond: boolean, goodText: string, badText: string) =>
    `<span class="badge ${cond ? 'badge-green' : 'badge-red'}">${escHtml(cond ? goodText : badText)}</span>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; object-src 'none';" />
<title>${escHtml(d.mspName)} — Internal Executive Board Pack (${escHtml(d.period.dateFrom)} to ${escHtml(d.period.dateTo)})</title>
<style>
  :root { --bg:#f8fafc; --card:#ffffff; --fg:#0f172a; --muted:#475569; --border:#e2e8f0; --accent:#1d4ed8; --green:#15803d; --amber:#b45309; --red:#b91c1c; }
  * { box-sizing:border-box; }
  body { margin:0; padding:28px; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; background:var(--bg); color:var(--fg); line-height:1.45; }
  .wrap { max-width:1060px; margin:0 auto; }
  .confidential { background:#7f1d1d; color:#fef2f2; text-align:center; font-size:11px; font-weight:700; letter-spacing:1.2px; padding:7px 14px; border-radius:8px; margin-bottom:16px; text-transform:uppercase; }
  .hero { background:linear-gradient(135deg,#0f172a,#1e3a8a); color:#fff; padding:26px 30px; border-radius:14px; margin-bottom:20px; display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:14px; }
  .hero h1 { margin:0 0 4px; font-size:24px; }
  .hero .sub { opacity:.85; font-size:13px; }
  .meta-right { text-align:right; font-size:12px; opacity:.9; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(195px,1fr)); gap:12px; margin-bottom:18px; }
  .kpi { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px 16px; }
  .kpi .lbl { font-size:11px; font-weight:600; color:var(--muted); text-transform:uppercase; letter-spacing:.4px; }
  .kpi .val { font-size:22px; font-weight:700; margin-top:4px; }
  .kpi .sub { font-size:11px; color:var(--muted); margin-top:3px; }
  .kpi.danger .val { color:var(--red); }
  .kpi.warn .val { color:var(--amber); }
  .kpi.good .val { color:var(--green); }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:18px 20px; margin-bottom:16px; page-break-inside:avoid; }
  h2 { margin:0 0 12px; font-size:15px; border-bottom:1px solid var(--border); padding-bottom:7px; display:flex; justify-content:space-between; align-items:center; }
  .two-col { display:grid; grid-template-columns:1fr 1fr; gap:16px; }
  table { width:100%; border-collapse:collapse; font-size:12px; }
  th, td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--border); }
  th { font-size:11px; color:var(--muted); text-transform:uppercase; background:#f8fafc; }
  .num { text-align:right; font-variant-numeric:tabular-nums; }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11px; }
  .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:10px; font-weight:700; text-transform:uppercase; }
  .badge-red { background:#fee2e2; color:#991b1b; }
  .badge-amber { background:#fef3c7; color:#92400e; }
  .badge-green { background:#dcfce7; color:#166534; }
  .note-warn { background:#fffbeb; border:1px solid #fcd34d; color:#92400e; padding:10px 14px; border-radius:8px; font-size:12px; margin-bottom:16px; }
  .footer { text-align:center; color:var(--muted); font-size:11px; margin-top:20px; padding-top:12px; border-top:1px solid var(--border); }
  @media print { body { background:#fff; padding:10px; } .card { box-shadow:none; } .two-col { grid-template-columns:1fr; } }
</style>
</head>
<body>
<div class="wrap">
  <div class="confidential">Internal Leadership Confidential — Contains Margins, Labor Costs, AR &amp; Revenue Leakage (Do Not Share Externally)</div>
  <div class="hero">
    <div>
      <h1>${escHtml(d.mspName)} — Executive Leadership Board Pack</h1>
      <div class="sub">Period: ${escHtml(d.period.dateFrom)} → ${escHtml(d.period.dateTo)} (${d.period.days} days) · Profile: ${escHtml(d.profile)}</div>
    </div>
    <div class="meta-right">
      <div>Generated: ${escHtml(d.generatedAt.slice(0, 19).replace('T', ' '))} UTC</div>
      <div>Source: ConnectWise PSA (Read-Only MCP v4.1)</div>
    </div>
  </div>

  ${
    anyTruncated
      ? `<div class="note-warn"><strong>Partial Dataset Notice:</strong> One or more large ConnectWise collections hit the safety page cap (${escHtml(
          Object.entries(d.truncationFlags)
            .filter(([, v]) => v)
            .map(([k]) => k)
            .join(', ')
        )}). Use <code>cw_export_data</code> or narrower date filters for exhaustive line-level exports.</div>`
      : ''
  }

  <div class="grid">
    <div class="kpi ${p.grossMarginPercent != null && p.grossMarginPercent >= 50 ? 'good' : 'warn'}">
      <div class="lbl">Managed Gross Margin</div>
      <div class="val">${p.grossMarginPercent != null ? `${p.grossMarginPercent}%` : '—'}</div>
      <div class="sub">Profit ${fmtMoney(p.grossProfit)} · EHR ${p.blendedEhr != null ? `${fmtMoney(p.blendedEhr)}/h` : '—'}</div>
    </div>
    <div class="kpi ${(h.killRatePercent ?? 0) >= 100 ? 'good' : 'warn'}">
      <div class="lbl">Service Desk Kill Rate</div>
      <div class="val">${h.killRatePercent != null ? `${h.killRatePercent}%` : '—'}</div>
      <div class="sub">${h.closedInPeriod} closed / ${h.openedInPeriod} opened · SLA ${h.slaCompliancePercent != null ? `${h.slaCompliancePercent}%` : '—'}</div>
    </div>
    <div class="kpi ${h.uninvoicedProductsExposure + h.unagreedFreeWorkExposure > 0 ? 'danger' : 'good'}">
      <div class="lbl">Identified Billing Leakage</div>
      <div class="val">${fmtMoney(h.uninvoicedProductsExposure + h.unagreedFreeWorkExposure)}</div>
      <div class="sub">${h.uninvoicedProductsCount} uninvoiced prod · ${h.unagreedFreeWorkCount} unagreed free</div>
    </div>
    <div class="kpi ${h.ar90Plus >= 5000 ? 'danger' : h.overdueArTotal > 0 ? 'warn' : 'good'}">
      <div class="lbl">AR 90+ Days Past Due</div>
      <div class="val">${fmtMoney(h.ar90Plus)}</div>
      <div class="sub">Total Unpaid: ${fmtMoney(h.unpaidArTotal)} · Overdue: ${fmtMoney(h.overdueArTotal)}</div>
    </div>
    <div class="kpi ${h.criticalProjectsCount > 0 ? 'danger' : 'good'}">
      <div class="lbl">Project Portfolio Risk</div>
      <div class="val">${h.criticalProjectsCount} / ${h.activeProjectsCount}</div>
      <div class="sub">${h.overBudgetProjectsCount} over-budget · ${h.pastDueProjectsCount} past-due</div>
    </div>
    <div class="kpi ${h.expiringMrr90d > 0 ? 'warn' : 'good'}">
      <div class="lbl">Expiring MRR (&lt;90d)</div>
      <div class="val">${fmtMoney(h.expiringMrr90d)}/mo</div>
      <div class="sub">${h.expiringAgreements90dCount} expiring contracts · ${h.clientsWaiting} clients waiting</div>
    </div>
  </div>

  ${
    d.anomalies.length > 0
      ? `<div class="card">
          <h2><span>1. Active Executive Alerts &amp; Baseline Anomalies</span><span class="badge ${h.criticalAnomalyCount > 0 ? 'badge-red' : 'badge-amber'}">${d.anomalies.length} active</span></h2>
          <table>
            <thead><tr><th>Severity</th><th>Metric</th><th>Alert Detail</th><th>Drill-Down Tool</th></tr></thead>
            <tbody>${d.anomalies
              .map(
                (a) => `<tr>
                <td><span class="badge ${a.severity === 'critical' ? 'badge-red' : 'badge-amber'}">${escHtml(a.severity)}</span></td>
                <td><strong>${escHtml(a.metric)}</strong></td>
                <td>${escHtml(a.message)}</td>
                <td class="mono">${escHtml(a.recommendedTool)}</td>
              </tr>`
              )
              .join('')}</tbody>
          </table>
        </div>`
      : ''
  }

  <div class="card">
    <h2><span>2. Portfolio Agreement Profitability (Top ${p.agreementsEvaluated} Active Managed Contracts)</span><span>Revenue ${fmtMoney(p.periodRevenue)} · COGS ${fmtMoney(p.toolCogs)} · Labor ${fmtMoney(p.laborCost)}</span></h2>
    <table>
      <thead><tr><th>Tier</th><th>Company</th><th>Agreement</th><th class="num">Period Rev</th><th class="num">Tool COGS</th><th class="num">Labor Hrs</th><th class="num">Gross Profit</th><th class="num">Margin %</th><th class="num">EHR</th></tr></thead>
      <tbody>${
        p.topAtRisk.length === 0
          ? '<tr><td colspan="9">No active managed agreements evaluated in this window.</td></tr>'
          : p.topAtRisk
              .map(
                (a) => `<tr>
                <td><span class="badge ${a.tier === 'underwater' ? 'badge-red' : a.tier === 'at_risk' ? 'badge-amber' : 'badge-green'}">${escHtml(a.tier)}</span></td>
                <td><strong>${escHtml(a.companyName)}</strong></td>
                <td>${escHtml(a.agreementName)}</td>
                <td class="num">${fmtMoney(a.periodRevenue)}</td>
                <td class="num">${fmtMoney(a.toolCogs)}</td>
                <td class="num">${a.laborHours.toFixed(1)}h</td>
                <td class="num"><strong>${fmtMoney(a.grossProfit)}</strong></td>
                <td class="num">${a.grossMarginPercent != null ? `${a.grossMarginPercent}%` : '—'}</td>
                <td class="num">${a.effectiveHourlyRate != null ? `${fmtMoney(a.effectiveHourlyRate)}/h` : '—'}</td>
              </tr>`
              )
              .join('')
      }</tbody>
    </table>
  </div>

  <div class="two-col">
    <div class="card">
      <h2><span>3. Service Desk Kill Rate by Board</span>${statusPill((h.killRatePercent ?? 0) >= 100, 'Backlog Shrinking', 'Backlog Growing')}</h2>
      <table>
        <thead><tr><th>Board</th><th class="num">Opened</th><th class="num">Closed</th><th class="num">Kill Rate</th></tr></thead>
        <tbody>${d.topBoards
          .map(
            (b) => `<tr>
            <td><strong>${escHtml(b.board)}</strong></td>
            <td class="num">${b.opened}</td>
            <td class="num">${b.closed}</td>
            <td class="num">${b.killRatePercent != null ? `${b.killRatePercent}%` : '—'}</td>
          </tr>`
          )
          .join('')}</tbody>
      </table>
    </div>
    <div class="card">
      <h2><span>4. Accounts Receivable Aging</span><span>Total ${fmtMoney(h.unpaidArTotal)}</span></h2>
      <table>
        <thead><tr><th>Aging Bucket</th><th class="num">Invoices</th><th class="num">Open Balance</th></tr></thead>
        <tbody>${d.arBuckets
          .map(
            (b) => `<tr>
            <td><strong>${escHtml(b.bucket)}</strong></td>
            <td class="num">${b.invoiceCount}</td>
            <td class="num"><strong>${fmtMoney(b.balance)}</strong></td>
          </tr>`
          )
          .join('')}</tbody>
      </table>
    </div>
  </div>

  <div class="two-col">
    <div class="card">
      <h2><span>5. Critical / Over-Budget / Past-Due Projects</span><span class="badge ${h.criticalProjectsCount > 0 ? 'badge-red' : 'badge-green'}">${h.criticalProjectsCount} critical</span></h2>
      <table>
        <thead><tr><th>Company &amp; Project</th><th>PM</th><th class="num">Burn</th><th class="num">Overdue</th></tr></thead>
        <tbody>${
          d.criticalProjects.length === 0
            ? '<tr><td colspan="4">No critical projects flagged.</td></tr>'
            : d.criticalProjects
                .map(
                  (pr) => `<tr>
                  <td><strong>${escHtml(pr.companyName)}</strong> — ${escHtml(pr.name)}</td>
                  <td class="mono">${escHtml(pr.manager)}</td>
                  <td class="num">${pr.actualHours}h / ${pr.budgetHours}h ${pr.burnPercent != null ? `(${pr.burnPercent}%)` : ''}</td>
                  <td class="num">${pr.daysOverdue > 0 ? `${pr.daysOverdue}d` : '—'}</td>
                </tr>`
                )
                .join('')
        }</tbody>
      </table>
    </div>
    <div class="card">
      <h2><span>6. Top Past-Due AR Accounts &amp; Renewals</span><span>90d Expiring: ${fmtMoney(h.expiringMrr90d)}/mo</span></h2>
      <table>
        <thead><tr><th>Past-Due Account</th><th class="num">Invoices</th><th>Oldest Due</th><th class="num">Balance</th></tr></thead>
        <tbody>${
          d.topPastDueAccounts.length === 0
            ? '<tr><td colspan="4">No past-due accounts.</td></tr>'
            : d.topPastDueAccounts
                .map(
                  (a) => `<tr>
                  <td><strong>${escHtml(a.companyName)}</strong></td>
                  <td class="num">${a.invoiceCount}</td>
                  <td class="mono">${escHtml(a.oldestDueDate)}</td>
                  <td class="num"><strong>${fmtMoney(a.balance)}</strong></td>
                </tr>`
                )
                .join('')
        }</tbody>
      </table>
    </div>
  </div>

  <div class="footer">
    Internal Leadership Report generated strictly read-only via ConnectWise PSA MCP Server v4.1 · Print to PDF (Cmd/Ctrl+P) for board meetings.
  </div>
</div>
</body>
</html>`;
}

export function registerBoardPackTool(
  server: McpServer,
  client: ConnectWiseReadOnlyClient,
  resolver: ConnectWiseEntityResolver,
  store: LocalInsightsStore,
  options?: { ephemeral?: boolean }
): void {
  server.registerTool(
    'cw_executive_board_pack',
    {
      title: 'Generate Internal Monthly Executive Board Pack (HTML/PDF)',
      description:
        'Generates a single printable INTERNAL leadership HTML/PDF board pack combining Portfolio Agreement ' +
        'Profitability (EHR, COGS, Margin %), Billing Leakage, Service Desk Kill Rate & SLA, Project Portfolio ' +
        'Risk, AR Aging, Expiring MRR, Reconciliation Recovery, and Proactive KPI Anomalies. Clearly stamped ' +
        'INTERNAL CONFIDENTIAL (unlike client-safe cw_generate_qbr_pack). Strictly read-only against ConnectWise.',
      inputSchema: {
        dateFrom: z.string().optional().describe('Period start YYYY-MM-DD (defaults to 30 days ago).'),
        dateTo: z.string().optional().describe('Period end YYYY-MM-DD (defaults to today).'),
        mspName: z.string().optional().default('MSP Leadership').describe('MSP brand name for report header.'),
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Board name substrings to exclude (e.g. ["Alerts", "Patching"]). Pushed server-side.'),
        defaultHourlyCost: z.number().min(0).max(500).optional().default(50),
        defaultHourlyRate: z.number().min(10).max(1000).optional().default(150),
        maxAgreements: z.number().int().min(5).max(30).optional().default(12),
        saveReport: z
          .boolean()
          .optional()
          .default(true)
          .describe('Save printable HTML file into ~/Downloads/connectwise-exports/ (mode 0600; default true).'),
        filename: z.string().optional().describe('Optional custom output filename (without extension).'),
      },
      annotations: LOCAL_WRITE_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args, extra) =>
      runSafeTool(
        async () => {
          const progress = createProgressReporter(extra);
          const now = new Date();
          const dateTo = args.dateTo?.trim()
            ? normalizeIsoDateOnly(args.dateTo)
            : now.toISOString().slice(0, 10);
          const dateFrom = args.dateFrom?.trim()
            ? normalizeIsoDateOnly(args.dateFrom)
            : new Date(now.getTime() - 29 * 86_400_000).toISOString().slice(0, 10);
          const startMs = Date.parse(`${dateFrom}T00:00:00Z`);
          const endMs = Date.parse(`${dateTo}T23:59:59Z`);
          const days = Math.max(1, Math.round((endMs - startMs) / 86_400_000) + 1);
          const monthFactor = days / 30.4375;
          const todayIso = now.toISOString().slice(0, 10);
          const date90Ahead = new Date(now.getTime() + 90 * 86_400_000).toISOString().slice(0, 10);
          const profile = client.getActiveProfileInfo().profile || 'default';

          await progress.report(1, 4, 'Resolving filters & fetching service, finance, project & AR data...');
          const excludeBoardCond = args.excludeBoards?.length
            ? await resolver.buildExcludeBoardCondition(args.excludeBoards)
            : undefined;

          const [
            members,
            openTotalRes,
            openNonAlertRes,
            waitingRes,
            openedRes,
            closedRes,
            timeRes,
            agreementsRes,
            invoicesRes,
            projectsRes,
            productsRes,
          ] = await Promise.all([
            resolver.getActiveMembers(),
            client.get<{ count?: number }>({
              path: '/service/tickets/count',
              conditions: 'closedFlag=false',
            }),
            excludeBoardCond
              ? client.get<{ count?: number }>({
                  path: '/service/tickets/count',
                  conditions: joinConditions(['closedFlag=false', excludeBoardCond]),
                })
              : Promise.resolve(null),
            client.get<{ count?: number }>({
              path: '/service/tickets/count',
              conditions: joinConditions(['closedFlag=false', 'customerUpdatedFlag=true', excludeBoardCond]),
            }),
            client.getAll<Record<string, unknown>>({
              path: '/service/tickets',
              conditions: joinConditions([
                excludeBoardCond,
                ...cwDateRange('_info/dateEntered', dateFrom, dateTo),
              ]),
              fields: 'id,board',
              orderBy: 'id desc',
              pageSize: 1000,
              maxPages: 3,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/service/tickets',
              conditions: joinConditions([
                excludeBoardCond,
                ...cwDateRange('closedDate', dateFrom, dateTo),
              ]),
              fields: 'id,board,closedDate,isInSla,_info',
              orderBy: 'id desc',
              pageSize: 1000,
              maxPages: 3,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/time/entries',
              conditions: joinConditions(cwDateRange('timeStart', dateFrom, dateTo)),
              fields: 'id,company,member,agreement,chargeToType,actualHours,hourlyCost,hourlyRate,billableOption',
              orderBy: 'timeStart desc',
              pageSize: 1000,
              maxPages: 3,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/finance/agreements',
              conditions: joinConditions([
                cwEquals('cancelledFlag', false),
                '(billAmount>0 or billTime!="Billable")',
              ]),
              fields: 'id,name,company,type,billAmount,billTime,endDate,noEndingDateFlag',
              orderBy: 'billAmount desc',
              pageSize: 1000,
              maxPages: 2,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/finance/invoices',
              conditions: 'balance > 0',
              fields: 'id,company,dueDate,balance',
              orderBy: 'dueDate asc',
              pageSize: 500,
              maxPages: 2,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/project/projects',
              conditions: cwEquals('closedFlag', false),
              fields: 'id,name,company,manager,budgetHours,estimatedHours,actualHours,estimatedEnd',
              orderBy: 'estimatedEnd asc',
              pageSize: 500,
              maxPages: 1,
            }),
            client
              .getAll<Record<string, unknown>>({
                path: '/procurement/products',
                conditions: joinConditions([
                  cwEquals('cancelledFlag', false),
                  cwEquals('billableOption', 'Billable'),
                  'invoice/id=null',
                ]),
                fields: 'id,extPrice,ticket,project',
                pageSize: 500,
                maxPages: 2,
              })
              .catch(() => ({
                data: [] as Record<string, unknown>[],
                pagination: { truncated: false },
              })),
          ]);

          await progress.report(2, 4, 'Computing service kill rate, AR aging, projects & billing leakage...');

          // Service Desk Kill Rate & SLA
          const boardMap = new Map<string, { board: string; opened: number; closed: number }>();
          for (const t of openedRes.data) {
            const b = refName(t.board, 'Unknown');
            const cur = boardMap.get(b) ?? { board: b, opened: 0, closed: 0 };
            cur.opened += 1;
            boardMap.set(b, cur);
          }
          let inSla = 0;
          let breached = 0;
          let sameDayCount = 0;
          let sameDayDenom = 0;
          for (const t of closedRes.data) {
            const b = refName(t.board, 'Unknown');
            const cur = boardMap.get(b) ?? { board: b, opened: 0, closed: 0 };
            cur.closed += 1;
            boardMap.set(b, cur);
            if (t.isInSla === true) inSla += 1;
            else if (t.isInSla === false) breached += 1;
            const info = t._info as Record<string, unknown> | undefined;
            const entered = typeof info?.dateEntered === 'string' ? info.dateEntered.slice(0, 10) : '';
            const closed = typeof t.closedDate === 'string' ? t.closedDate.slice(0, 10) : '';
            if (entered && closed) {
              sameDayDenom += 1;
              if (entered === closed) sameDayCount += 1;
            }
          }

          // Time, labor cost & unagreed free-work leakage
          const memberCostMap = new Map<string, number>();
          for (const m of members) {
            if (typeof m.hourlyCost === 'number' && Number.isFinite(m.hourlyCost)) {
              memberCostMap.set(m.identifier.toLowerCase(), m.hourlyCost);
            }
          }

          let loggedHours = 0;
          let billableHours = 0;
          let unagreedFreeWorkExposure = 0;
          let unagreedFreeWorkCount = 0;
          const laborByAgreement = new Map<
            number,
            { hours: number; laborCost: number; billableTimeRevenue: number }
          >();

          for (const te of timeRes.data) {
            const hrs = parseNum(te.actualHours);
            if (hrs <= 0) continue;
            loggedHours += hrs;
            const billOpt = String(te.billableOption ?? '');
            if (billOpt === 'Billable') billableHours += hrs;
            const agId = (te.agreement as { id?: number } | undefined)?.id;
            const memIdent = refIdentifier(te.member, '').toLowerCase();
            const costRate =
              (typeof te.hourlyCost === 'number' ? te.hourlyCost : undefined) ??
              memberCostMap.get(memIdent) ??
              args.defaultHourlyCost;
            const billRate = parseNum(te.hourlyRate);

            if (typeof agId === 'number') {
              const cur = laborByAgreement.get(agId) ?? {
                hours: 0,
                laborCost: 0,
                billableTimeRevenue: 0,
              };
              cur.hours += hrs;
              cur.laborCost += hrs * costRate;
              if (billOpt === 'Billable' && billRate > 0) cur.billableTimeRevenue += hrs * billRate;
              laborByAgreement.set(agId, cur);
            } else if (
              (billOpt === 'DoNotBill' || billOpt === 'NoCharge') &&
              (te.chargeToType === 'ServiceTicket' || te.chargeToType === 'ProjectTicket')
            ) {
              unagreedFreeWorkCount += 1;
              unagreedFreeWorkExposure += hrs * (billRate > 0 ? billRate : args.defaultHourlyRate);
            }
          }

          // Uninvoiced billable products attached to ticket/project
          let uninvoicedProductsCount = 0;
          let uninvoicedProductsExposure = 0;
          for (const prod of productsRes.data) {
            const ep = parseNum(prod.extPrice);
            if (ep > 0 && (prod.ticket || prod.project)) {
              uninvoicedProductsCount += 1;
              uninvoicedProductsExposure += ep;
            }
          }

          // AR Aging Buckets & Top Past-Due Accounts
          const nowDayMs = Date.parse(`${todayIso}T00:00:00Z`);
          const bucketTotals = {
            Current: { count: 0, balance: 0 },
            '1–30 Days': { count: 0, balance: 0 },
            '31–60 Days': { count: 0, balance: 0 },
            '61–90 Days': { count: 0, balance: 0 },
            '90+ Days': { count: 0, balance: 0 },
          };
          const pastDueByCo = new Map<
            string,
            { companyName: string; balance: number; oldestDueDate: string; invoiceCount: number }
          >();
          let unpaidArTotal = 0;
          let overdueArTotal = 0;
          let ar90Plus = 0;

          for (const inv of invoicesRes.data) {
            const bal = parseNum(inv.balance);
            if (bal <= 0) continue;
            unpaidArTotal += bal;
            const dueStr = typeof inv.dueDate === 'string' ? inv.dueDate.slice(0, 10) : '';
            const dueMs = dueStr ? Date.parse(`${dueStr}T00:00:00Z`) : NaN;
            const daysPast = Number.isFinite(dueMs)
              ? Math.floor((nowDayMs - dueMs) / 86_400_000)
              : 0;
            if (daysPast <= 0) {
              bucketTotals.Current.count += 1;
              bucketTotals.Current.balance += bal;
            } else {
              overdueArTotal += bal;
              const bKey =
                daysPast <= 30
                  ? '1–30 Days'
                  : daysPast <= 60
                    ? '31–60 Days'
                    : daysPast <= 90
                      ? '61–90 Days'
                      : '90+ Days';
              bucketTotals[bKey].count += 1;
              bucketTotals[bKey].balance += bal;
              if (daysPast > 90) ar90Plus += bal;

              const coName = refName(inv.company, 'Unknown');
              const cur = pastDueByCo.get(coName) ?? {
                companyName: coName,
                balance: 0,
                oldestDueDate: dueStr || '—',
                invoiceCount: 0,
              };
              cur.balance = round2(cur.balance + bal);
              cur.invoiceCount += 1;
              if (dueStr && (cur.oldestDueDate === '—' || dueStr < cur.oldestDueDate)) {
                cur.oldestDueDate = dueStr;
              }
              pastDueByCo.set(coName, cur);
            }
          }

          // Projects Risk
          let overBudgetProjectsCount = 0;
          let pastDueProjectsCount = 0;
          const criticalProjects: ExecutiveBoardPackData['criticalProjects'] = [];
          for (const p of projectsRes.data) {
            const pid = parseNum(p.id);
            if (!pid) continue;
            const bHrs = round2(parseNum(p.budgetHours) || parseNum(p.estimatedHours));
            const aHrs = round2(parseNum(p.actualHours));
            const endStr = typeof p.estimatedEnd === 'string' ? p.estimatedEnd.slice(0, 10) : '';
            const endMs = endStr ? Date.parse(`${endStr}T23:59:59Z`) : NaN;
            const overdue =
              Number.isFinite(endMs) && endMs < Date.now()
                ? Math.floor((Date.now() - endMs) / 86_400_000)
                : 0;
            const isOver = bHrs > 0 && aHrs > bHrs;
            if (isOver) overBudgetProjectsCount += 1;
            if (overdue > 0) pastDueProjectsCount += 1;
            if (isOver || overdue >= 14) {
              criticalProjects.push({
                projectId: pid,
                companyName: refName(p.company, 'Unknown'),
                name: String(p.name ?? `Project #${pid}`),
                manager: refIdentifier(p.manager, 'Unassigned'),
                budgetHours: bHrs,
                actualHours: aHrs,
                burnPercent: bHrs > 0 ? pct(aHrs, bHrs) : undefined,
                daysOverdue: overdue,
              });
            }
          }
          criticalProjects.sort((a, b) => b.daysOverdue - a.daysOverdue || (b.burnPercent ?? 0) - (a.burnPercent ?? 0));

          // Expiring agreements (<90d)
          const end90Ms = Date.parse(`${date90Ahead}T23:59:59Z`);
          const expiringAgreements: ExecutiveBoardPackData['expiringAgreements'] = [];
          let expiringMrr90d = 0;
          for (const ag of agreementsRes.data) {
            if (!ag.noEndingDateFlag && typeof ag.endDate === 'string' && ag.endDate) {
              const eMs = Date.parse(ag.endDate);
              if (Number.isFinite(eMs) && eMs >= nowDayMs && eMs <= end90Ms) {
                const mrr = round2(parseNum(ag.billAmount));
                expiringMrr90d += mrr;
                expiringAgreements.push({
                  agreementId: parseNum(ag.id),
                  companyName: refName(ag.company, 'Unknown'),
                  agreementName: String(ag.name ?? 'Agreement'),
                  endDate: ag.endDate.slice(0, 10),
                  monthlyRevenue: mrr,
                });
              }
            }
          }

          // Stage 3: Enrich top managed agreements with additions (true MRR + Tool COGS)
          await progress.report(
            3,
            4,
            `Enriching top ${args.maxAgreements} managed agreements with recurring additions MRR & Tool COGS...`
          );

          const prioritizedAgreements = [...agreementsRes.data]
            .filter((ag) => typeof ag.id === 'number')
            .sort((a, b) => {
              const ha = laborByAgreement.get(a.id as number)?.hours ?? 0;
              const hb = laborByAgreement.get(b.id as number)?.hours ?? 0;
              if (hb !== ha) return hb - ha;
              return parseNum(b.billAmount) - parseNum(a.billAmount);
            })
            .slice(0, args.maxAgreements);

          const profRows = await Promise.all(
            prioritizedAgreements.map(async (ag) => {
              const agId = ag.id as number;
              const baseBill = parseNum(ag.billAmount);
              let addPrice = 0;
              let addCost = 0;
              try {
                const addRes = await client.getAll<Record<string, unknown>>({
                  path: '/finance/agreements/{parentId}/additions',
                  pathParams: { parentId: agId },
                  conditions: 'cancelledDate=null',
                  fields: 'id,extPrice,extCost,billCustomer',
                  pageSize: 500,
                  maxPages: 1,
                  cacheTtlMs: 60_000,
                });
                for (const item of addRes.data) {
                  if (item.billCustomer !== 'DoNotBill') addPrice += parseNum(item.extPrice);
                  addCost += parseNum(item.extCost);
                }
              } catch {
                // Fallback to base billAmount
              }
              const labor = laborByAgreement.get(agId) ?? {
                hours: 0,
                laborCost: 0,
                billableTimeRevenue: 0,
              };
              const periodRevenue = round2(
                (baseBill + addPrice) * monthFactor + labor.billableTimeRevenue
              );
              const toolCogs = round2(addCost * monthFactor);
              const laborHours = round2(labor.hours);
              const laborCost = round2(labor.laborCost);
              const grossProfit = round2(periodRevenue - toolCogs - laborCost);
              const grossMarginPercent = pct(grossProfit, periodRevenue);
              const effectiveHourlyRate =
                laborHours > 0 ? round2((periodRevenue - toolCogs) / laborHours) : undefined;
              const tier =
                grossProfit < 0 || (effectiveHourlyRate !== undefined && effectiveHourlyRate < 75)
                  ? 'underwater'
                  : (grossMarginPercent !== undefined && grossMarginPercent < 45) ||
                      (effectiveHourlyRate !== undefined && effectiveHourlyRate < 125)
                    ? 'at_risk'
                    : (grossMarginPercent ?? 0) >= 65
                      ? 'star'
                      : 'healthy';
              return {
                companyName: refName(ag.company, 'Unknown'),
                agreementName: String(ag.name ?? `Agreement #${agId}`),
                periodRevenue,
                toolCogs,
                laborHours,
                laborCost,
                grossProfit,
                grossMarginPercent,
                effectiveHourlyRate,
                tier,
              };
            })
          );

          const totalPeriodRev = round2(profRows.reduce((s, r) => s + r.periodRevenue, 0));
          const totalCogs = round2(profRows.reduce((s, r) => s + r.toolCogs, 0));
          const totalLaborCost = round2(profRows.reduce((s, r) => s + r.laborCost, 0));
          const totalLaborHrs = round2(profRows.reduce((s, r) => s + r.laborHours, 0));
          const totalGrossProfit = round2(totalPeriodRev - totalCogs - totalLaborCost);

          const slaCompliancePercent = pct(inSla, inSla + breached);
          const openTicketsTotal = parseNum(openTotalRes.data?.count);
          const openNonAlertTickets = openNonAlertRes
            ? parseNum(openNonAlertRes.data?.count)
            : openTicketsTotal;
          const clientsWaiting = parseNum(waitingRes.data?.count);

          // Evaluate Proactive Anomalies using SQLite history + latest recon run
          const history = store.listSnapshots({ profile, limit: 30 });
          const latestRecon = store.listReconciliationRuns({ profile, limit: 1 })[0];
          const anomalies = evaluateKpiAnomalies(
            {
              capturedAt: now.toISOString(),
              dateKey: todayIso,
              profile,
              openTickets: openTicketsTotal,
              openNonAlertTickets,
              clientsWaiting,
              slaCompliancePct: slaCompliancePercent,
              unpaidArTotal: round2(unpaidArTotal),
              overdueArTotal: round2(overdueArTotal),
              ar90Plus: round2(ar90Plus),
              openPipelineTotal: 0,
              weightedPipelineTotal: 0,
              expiringMrr90d: round2(expiringMrr90d),
              activeProjects: projectsRes.data.length,
              hours7d: round2(loggedHours),
              billablePct7d: pct(billableHours, loggedHours),
            },
            history,
            latestRecon
          );

          await progress.report(4, 4, 'Rendering printable Internal Executive Board Pack HTML...');

          const tierOrder: Record<string, number> = { underwater: 0, at_risk: 1, healthy: 2, star: 3 };
          const sortedProf = [...profRows].sort(
            (a, b) =>
              (tierOrder[a.tier] ?? 2) - (tierOrder[b.tier] ?? 2) ||
              a.grossProfit - b.grossProfit
          );

          const packData: ExecutiveBoardPackData = {
            mspName: args.mspName.trim() || 'MSP Leadership',
            profile,
            generatedAt: now.toISOString(),
            period: { dateFrom, dateTo, days },
            headline: {
              openTicketsTotal,
              openNonAlertTickets,
              clientsWaiting,
              openedInPeriod: openedRes.data.length,
              closedInPeriod: closedRes.data.length,
              killRatePercent: pct(closedRes.data.length, openedRes.data.length),
              slaCompliancePercent,
              sameDayResolutionPercent: pct(sameDayCount, sameDayDenom),
              loggedHours: round2(loggedHours),
              billablePercent: pct(billableHours, loggedHours),
              unpaidArTotal: round2(unpaidArTotal),
              overdueArTotal: round2(overdueArTotal),
              ar90Plus: round2(ar90Plus),
              expiringMrr90d: round2(expiringMrr90d),
              expiringAgreements90dCount: expiringAgreements.length,
              activeProjectsCount: projectsRes.data.length,
              criticalProjectsCount: criticalProjects.length,
              overBudgetProjectsCount,
              pastDueProjectsCount,
              uninvoicedProductsExposure: round2(uninvoicedProductsExposure),
              uninvoicedProductsCount,
              unagreedFreeWorkExposure: round2(unagreedFreeWorkExposure),
              unagreedFreeWorkCount,
              ...(latestRecon
                ? {
                    latestReconMonthlyLeakage: round2(latestRecon.monthlyLeakage),
                    latestReconVendor: latestRecon.vendor,
                  }
                : {}),
              anomalyCount: anomalies.length,
              criticalAnomalyCount: anomalies.filter((a) => a.severity === 'critical').length,
            },
            profitability: {
              agreementsEvaluated: profRows.length,
              periodRevenue: totalPeriodRev,
              toolCogs: totalCogs,
              laborCost: totalLaborCost,
              grossProfit: totalGrossProfit,
              grossMarginPercent: pct(totalGrossProfit, totalPeriodRev),
              blendedEhr:
                totalLaborHrs > 0 ? round2((totalPeriodRev - totalCogs) / totalLaborHrs) : undefined,
              underwaterCount: profRows.filter((r) => r.tier === 'underwater').length,
              atRiskCount: profRows.filter((r) => r.tier === 'at_risk').length,
              starCount: profRows.filter((r) => r.tier === 'star').length,
              topAtRisk: sortedProf.slice(0, 10),
              topStars: [...profRows]
                .filter((r) => r.tier === 'star' || (r.grossMarginPercent ?? 0) >= 60)
                .sort((a, b) => b.grossProfit - a.grossProfit)
                .slice(0, 5),
            },
            arBuckets: Object.entries(bucketTotals).map(([bucket, val]) => ({
              bucket,
              invoiceCount: val.count,
              balance: round2(val.balance),
            })),
            topPastDueAccounts: [...pastDueByCo.values()]
              .sort((a, b) => b.balance - a.balance)
              .slice(0, 10),
            criticalProjects: criticalProjects.slice(0, 10),
            expiringAgreements: expiringAgreements.slice(0, 10),
            topBoards: [...boardMap.values()]
              .map((b) => ({
                ...b,
                killRatePercent: pct(b.closed, b.opened),
              }))
              .sort((a, b) => b.opened - a.opened)
              .slice(0, 10),
            anomalies: anomalies.map((a) => ({
              severity: a.severity,
              metric: a.metric,
              message: a.message,
              recommendedTool: a.recommendedTool,
            })),
            truncationFlags: {
              ticketsTruncated: openedRes.pagination.truncated || closedRes.pagination.truncated,
              timeTruncated: timeRes.pagination.truncated,
              agreementsTruncated: agreementsRes.pagination.truncated,
              invoicesTruncated: invoicesRes.pagination.truncated,
              productsTruncated: productsRes.pagination.truncated,
              projectsTruncated: projectsRes.pagination.truncated,
            },
          };

          const ephemeralActive =
            options?.ephemeral === true || (options?.ephemeral !== false && isEphemeralMode());
          let filePath: string | undefined;
          let fileUri: string | undefined;
          let ephemeralSkippedFile = false;
          if (args.saveReport && !ephemeralActive) {
            const html = renderExecutiveBoardPackHtml(packData);
            const outDir = resolveExportDir();
            filePath = resolveSafeFileInDir(
              outDir,
              args.filename,
              `executive-board-pack-${dateTo}`,
              '.html'
            );
            writeSecureFileSync(filePath, html);
            fileUri = pathToFileURL(filePath).href;
          } else if (args.saveReport && ephemeralActive) {
            ephemeralSkippedFile = true;
          }

          return pruneResponseData({
            _view: 'executive_board_pack',
            audience: 'internal-leadership-confidential',
            ...(ephemeralSkippedFile
              ? {
                  ephemeralMode: true,
                  fileSaved: false,
                  ephemeralNote:
                    'HTML file export was skipped because --ephemeral (zero-disk) mode is active.',
                }
              : {}),
            ...(filePath ? { filePath, fileUri } : {}),
            ...packData,
          });
        },
        { includeStructuredContent: true }
      )
  );
}
