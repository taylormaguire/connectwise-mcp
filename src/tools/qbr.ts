import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import { cwDateRange, cwEquals, joinConditions, normalizeIsoDateOnly } from '../api/conditions.js';
import { pruneResponseData, sanitizeUntrustedString } from '../api/prune.js';
import type { ConnectWiseEntityResolver } from '../api/resolver.js';
import {
  isEphemeralMode,
  resolveExportDir,
  resolveSafeFileInDir,
  writeSecureFileSync,
} from '../config/fs-safe.js';
import {
  createProgressReporter,
  DASHBOARD_TOOL_META,
  LOCAL_WRITE_ANNOTATIONS,
  runSafeTool,
} from './helpers.js';

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function pct(num: number, den: number): number | undefined {
  if (!Number.isFinite(den) || den <= 0) return undefined;
  return round2((num / den) * 100);
}

function avg(vals: number[]): number | undefined {
  if (vals.length === 0) return undefined;
  return round2(vals.reduce((s, v) => s + v, 0) / vals.length);
}

function escHtml(v: unknown): string {
  return sanitizeUntrustedString(String(v ?? ''))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'client';
}

function matchesExcludedBoard(boardName: string, excludePatterns?: string[]): boolean {
  if (!excludePatterns || excludePatterns.length === 0) return false;
  const lower = boardName.toLowerCase();
  return excludePatterns.some((pat) => {
    const p = pat.trim().toLowerCase();
    return Boolean(p) && lower.includes(p);
  });
}

function refName(obj: unknown, fallback = 'Unspecified'): string {
  if (obj && typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    if (typeof rec.name === 'string' && rec.name.trim()) return rec.name.trim();
    if (typeof rec.identifier === 'string' && rec.identifier.trim()) return rec.identifier.trim();
  }
  return fallback;
}

function infoDate(obj: Record<string, unknown>, key: string): string | undefined {
  const direct = obj[key];
  if (typeof direct === 'string' && direct.trim()) return direct;
  const info = obj._info;
  if (info && typeof info === 'object') {
    const nested = (info as Record<string, unknown>)[key];
    if (typeof nested === 'string' && nested.trim()) return nested;
  }
  return undefined;
}

function buildSlaGaugeSvg(value: number | undefined, accent: string): string {
  const v = value !== undefined && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
  const r = 42;
  const circ = 2 * Math.PI * r;
  const dash = (v / 100) * circ;
  const color = v >= 95 ? '#15803d' : v >= 85 ? '#b45309' : '#b91c1c';
  return `<svg width="112" height="112" viewBox="0 0 112 112" aria-label="SLA Compliance ${v}%">
    <circle cx="56" cy="56" r="${r}" fill="none" stroke="#e2e8f0" stroke-width="10"/>
    <circle cx="56" cy="56" r="${r}" fill="none" stroke="${value !== undefined ? color : accent}" stroke-width="10"
      stroke-dasharray="${dash.toFixed(1)} ${circ.toFixed(1)}" stroke-linecap="round" transform="rotate(-90 56 56)"/>
    <text x="56" y="54" text-anchor="middle" font-size="20" font-weight="700" fill="#0f172a">${value !== undefined ? `${v.toFixed(1)}%` : 'N/A'}</text>
    <text x="56" y="72" text-anchor="middle" font-size="10" fill="#64748b">SLA Met</text>
  </svg>`;
}

function buildBarChartSvg(
  rows: Array<{ label: string; value: number }>,
  accent: string
): string {
  if (rows.length === 0) return '<p class="muted">No data for this period.</p>';
  const maxVal = Math.max(...rows.map((r) => r.value), 1);
  const rowH = 28;
  const height = rows.length * rowH + 8;
  return `<svg width="100%" viewBox="0 0 540 ${height}" style="max-width:540px;display:block">
    ${rows
      .map((r, i) => {
        const y = i * rowH + 6;
        const barW = Math.max(4, Math.round((r.value / maxVal) * 280));
        return `<g transform="translate(0,${y})">
          <text x="0" y="14" font-size="12" fill="#334155">${escHtml(r.label.slice(0, 28))}</text>
          <rect x="200" y="3" width="280" height="14" rx="4" fill="#f1f5f9"/>
          <rect x="200" y="3" width="${barW}" height="14" rx="4" fill="${accent}"/>
          <text x="488" y="14" font-size="12" font-weight="600" fill="#0f172a">${r.value}</text>
        </g>`;
      })
      .join('')}
  </svg>`;
}

function renderClientSafeQbrHtml(payload: {
  mspName: string;
  preparedBy?: string;
  accentColor: string;
  generatedAt: string;
  period: { dateFrom: string; dateTo: string };
  company: { name: string; status?: string; city?: string; state?: string; website?: string };
  serviceSummary: {
    totalTickets: number;
    closedTickets: number;
    openTickets: number;
    slaCompliancePercent?: number;
    avgRespondMinutes?: number;
    avgResolveMinutes?: number;
  };
  monthlyVolume: Array<{ month: string; count: number }>;
  topCategories: Array<{ name: string; count: number }>;
  agreements: Array<{ name: string; type?: string; startDate?: string; endDate?: string; activeServicesCount: number }>;
  projects: Array<{ name: string; status?: string; estimatedEnd?: string; percentComplete?: number }>;
  assetSummary: {
    totalActiveAssets: number;
    healthyWarrantyCount: number;
    expiringSoonCount: number;
    expiredWarrantyCount: number;
    missingWarrantyCount: number;
    backupMonitoredCount: number;
    backupIssueCount: number;
  };
  assetRefreshList: Array<{ name: string; type: string; manufacturer?: string; warrantyExpirationDate?: string; state: string }>;
  recommendations: string[];
}): string {
  const accent = /^#[0-9a-fA-F]{6}$/.test(payload.accentColor) ? payload.accentColor : '#2563eb';
  const s = payload.serviceSummary;
  const a = payload.assetSummary;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; object-src 'none';" />
  <title>Quarterly Business Review — ${escHtml(payload.company.name)}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: 32px; background: #f8fafc; color: #0f172a;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .page {
      max-width: 960px; margin: 0 auto; background: #ffffff;
      border: 1px solid #e2e8f0; border-radius: 14px; overflow: hidden;
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.06);
    }
    .cover {
      background: linear-gradient(135deg, #0f172a 0%, ${accent} 100%);
      color: #ffffff; padding: 36px 40px;
    }
    .cover .eyebrow { font-size: 12px; text-transform: uppercase; letter-spacing: 0.12em; opacity: 0.85; }
    .cover h1 { margin: 6px 0 8px; font-size: 28px; line-height: 1.2; }
    .cover .meta { display: flex; flex-wrap: wrap; gap: 18px; font-size: 13px; opacity: 0.9; margin-top: 14px; }
    .body { padding: 32px 40px; }
    h2 { font-size: 17px; margin: 28px 0 12px; padding-bottom: 6px; border-bottom: 2px solid #e2e8f0; color: #0f172a; }
    h2:first-child { margin-top: 0; }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 14px; margin-bottom: 20px; }
    .kpi { border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 16px; background: #f8fafc; }
    .kpi .label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: #64748b; }
    .kpi .val { font-size: 24px; font-weight: 700; color: #0f172a; margin-top: 4px; }
    .kpi .sub { font-size: 12px; color: #475569; margin-top: 2px; }
    .split { display: grid; grid-template-columns: 140px 1fr; gap: 24px; align-items: center; margin: 16px 0; }
    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid #e2e8f0; }
    th { background: #f8fafc; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #475569; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
    .badge-red { background: #fee2e2; color: #b91c1c; }
    .badge-amber { background: #fef3c7; color: #b45309; }
    .badge-green { background: #dcfce7; color: #15803d; }
    .recs { margin: 0; padding-left: 20px; }
    .recs li { margin: 8px 0; color: #1e293b; }
    .muted { color: #64748b; font-size: 13px; }
    .footer { padding: 18px 40px; background: #f8fafc; border-top: 1px solid #e2e8f0; font-size: 12px; color: #64748b; display: flex; justify-content: space-between; }
    @media print {
      body { background: #ffffff; padding: 0; }
      .page { box-shadow: none; border: none; max-width: 100%; }
      h2 { break-after: avoid; }
      table, .kpi-grid, .split { break-inside: avoid; }
    }
  </style>
</head>
<body>
  <div class="page">
    <header class="cover">
      <div class="eyebrow">${escHtml(payload.mspName)} · Technology &amp; Service Review</div>
      <h1>${escHtml(payload.company.name)}</h1>
      <div class="meta">
        <span><strong>Review Period:</strong> ${escHtml(payload.period.dateFrom)} to ${escHtml(payload.period.dateTo)}</span>
        ${payload.preparedBy ? `<span><strong>Prepared By:</strong> ${escHtml(payload.preparedBy)}</span>` : ''}
        <span><strong>Generated:</strong> ${escHtml(payload.generatedAt.slice(0, 10))}</span>
      </div>
    </header>

    <main class="body">
      <h2>1. Executive Service Desk Summary</h2>
      <div class="split">
        <div>${buildSlaGaugeSvg(s.slaCompliancePercent, accent)}</div>
        <div class="kpi-grid" style="margin-bottom:0">
          <div class="kpi"><div class="label">Tickets Handled</div><div class="val">${s.totalTickets}</div><div class="sub">${s.closedTickets} resolved · ${s.openTickets} open</div></div>
          <div class="kpi"><div class="label">Avg Response</div><div class="val">${s.avgRespondMinutes != null ? `${s.avgRespondMinutes}m` : '—'}</div><div class="sub">Initial technician response</div></div>
          <div class="kpi"><div class="label">Avg Resolution</div><div class="val">${s.avgResolveMinutes != null ? `${s.avgResolveMinutes}m` : '—'}</div><div class="sub">Mean time to resolve</div></div>
        </div>
      </div>

      <div class="grid-2">
        <div>
          <h2>2. Monthly Ticket Volume</h2>
          ${buildBarChartSvg(payload.monthlyVolume.map((m) => ({ label: m.month, value: m.count })), accent)}
        </div>
        <div>
          <h2>3. Top Support Categories</h2>
          ${buildBarChartSvg(payload.topCategories.map((c) => ({ label: c.name, value: c.count })), accent)}
        </div>
      </div>

      <h2>4. Technology Asset &amp; Warranty Lifecycle</h2>
      <div class="kpi-grid">
        <div class="kpi"><div class="label">Active Managed Assets</div><div class="val">${a.totalActiveAssets}</div></div>
        <div class="kpi"><div class="label">Active Warranty</div><div class="val">${a.healthyWarrantyCount}</div></div>
        <div class="kpi"><div class="label">Expiring (&lt;90 Days)</div><div class="val">${a.expiringSoonCount}</div></div>
        <div class="kpi"><div class="label">Expired Warranty</div><div class="val">${a.expiredWarrantyCount}</div></div>
      </div>
      ${
        payload.assetRefreshList.length > 0
          ? `<table>
              <thead><tr><th>Asset Name</th><th>Type</th><th>Manufacturer</th><th>Warranty Date</th><th>Status</th></tr></thead>
              <tbody>
                ${payload.assetRefreshList
                  .map(
                    (it) => `<tr>
                    <td><strong>${escHtml(it.name)}</strong></td>
                    <td>${escHtml(it.type)}</td>
                    <td>${escHtml(it.manufacturer ?? '—')}</td>
                    <td>${escHtml((it.warrantyExpirationDate ?? '').slice(0, 10) || '—')}</td>
                    <td><span class="badge ${it.state === 'expired' ? 'badge-red' : 'badge-amber'}">${escHtml(it.state === 'expired' ? 'Expired' : 'Expiring Soon')}</span></td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table>`
          : '<p class="muted">No expired or soon-expiring hardware warranties detected in this period.</p>'
      }

      <h2>5. Active Managed Agreements</h2>
      ${
        payload.agreements.length > 0
          ? `<table>
              <thead><tr><th>Agreement</th><th>Type</th><th>Start Date</th><th>Renewal / End</th><th class="num">Covered Items</th></tr></thead>
              <tbody>
                ${payload.agreements
                  .map(
                    (ag) => `<tr>
                    <td><strong>${escHtml(ag.name)}</strong></td>
                    <td>${escHtml(ag.type ?? 'Managed Service')}</td>
                    <td>${escHtml((ag.startDate ?? '').slice(0, 10) || '—')}</td>
                    <td>${escHtml((ag.endDate ?? '').slice(0, 10) || 'Ongoing')}</td>
                    <td class="num">${ag.activeServicesCount}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table>`
          : '<p class="muted">No active agreements listed.</p>'
      }

      <h2>6. Strategic Projects &amp; Initiatives</h2>
      ${
        payload.projects.length > 0
          ? `<table>
              <thead><tr><th>Project</th><th>Status</th><th>Target Completion</th><th class="num">Progress</th></tr></thead>
              <tbody>
                ${payload.projects
                  .map(
                    (p) => `<tr>
                    <td><strong>${escHtml(p.name)}</strong></td>
                    <td>${escHtml(p.status ?? 'Active')}</td>
                    <td>${escHtml((p.estimatedEnd ?? '').slice(0, 10) || '—')}</td>
                    <td class="num">${p.percentComplete != null ? `${Math.round(p.percentComplete * 100)}%` : '—'}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table>`
          : '<p class="muted">No active projects currently scheduled.</p>'
      }

      <h2>7. Strategic Recommendations &amp; Next Quarter Priorities</h2>
      <ul class="recs">
        ${payload.recommendations.map((r) => `<li>${escHtml(r)}</li>`).join('')}
      </ul>
    </main>

    <footer class="footer">
      <span>Prepared exclusively for ${escHtml(payload.company.name)} · Client-Safe Summary (Internal costs &amp; notes excluded)</span>
      <span>${escHtml(payload.mspName)}</span>
    </footer>
  </div>
</body>
</html>`;
}

export function registerQbrTools(
  server: McpServer,
  client: ConnectWiseReadOnlyClient,
  resolver: ConnectWiseEntityResolver,
  options?: { ephemeral?: boolean }
): void {
  server.registerTool(
    'cw_generate_qbr_pack',
    {
      title: 'Generate Client-Safe QBR / Executive Review Report (HTML / Print-to-PDF)',
      description:
        'Compiles a strictly client-safe Quarterly Business Review (QBR) pack for a ConnectWise company: ' +
        '90-day service volume, SLA compliance gauge, top support categories, active agreements, projects, ' +
        'and hardware/warranty refresh schedule. Automatically strips internal notes, labor costs, unit costs, ' +
        'and EHR margins. Saves a self-contained printable HTML report to ~/Downloads/connectwise-exports/.',
      inputSchema: {
        companyId: z.number().int().positive().optional().describe('Exact ConnectWise company ID.'),
        companyName: z.string().optional().describe('Company name search (e.g. "Acme Corp").'),
        dateFrom: z
          .string()
          .optional()
          .describe('Start date YYYY-MM-DD (defaults to 90 days ago).'),
        dateTo: z
          .string()
          .optional()
          .describe('End date YYYY-MM-DD (defaults to today).'),
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Board name substrings to exclude from client QBR metrics (e.g. ["Alerts", "Patching"]).'),
        mspName: z
          .string()
          .optional()
          .default('IT Managed Services Team')
          .describe('Your MSP brand name shown on the cover header.'),
        preparedBy: z.string().optional().describe('Optional account manager / vCIO name.'),
        accentColor: z
          .string()
          .optional()
          .default('#2563eb')
          .describe('Optional hex brand accent color (e.g. "#2563eb").'),
        saveReport: z
          .boolean()
          .optional()
          .default(true)
          .describe('Write printable HTML file to ~/Downloads/connectwise-exports/ (default true).'),
      },
      annotations: LOCAL_WRITE_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args, extra) =>
      runSafeTool(
        async () => {
          const progress = createProgressReporter(extra);
          await progress.report(1, 3, 'Resolving company and fetching QBR tickets, agreements, projects & assets...');
          const company = await resolver.resolveCompany({
            companyId: args.companyId,
            companyName: args.companyName,
          });

          const todayStr = new Date().toISOString().slice(0, 10);
          const dateTo = args.dateTo?.trim() ? normalizeIsoDateOnly(args.dateTo) : todayStr;
          const dateFrom = args.dateFrom?.trim()
            ? normalizeIsoDateOnly(args.dateFrom)
            : new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);

          const excludeBoardCond = await resolver.buildExcludeBoardCondition(args.excludeBoards);

          const [ticketsRes, agreementsRes, projectsRes, configsRes] = await Promise.all([
            client.getAll<Record<string, unknown>>({
              path: '/service/tickets',
              conditions: joinConditions([
                cwEquals('company/id', company.id),
                excludeBoardCond,
                ...cwDateRange('_info/dateEntered', dateFrom, dateTo),
              ]),
              fields:
                'id,board,status,type,subType,priority,closedFlag,isInSla,respondMinutes,resolveMinutes,_info',
              orderBy: 'id desc',
              pageSize: 500,
              maxPages: 4,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/finance/agreements',
              conditions: joinConditions([
                cwEquals('company/id', company.id),
                cwEquals('cancelledFlag', false),
              ]),
              fields: 'id,name,type,startDate,endDate,noEndingDateFlag',
              pageSize: 100,
              maxPages: 2,
            }),
            client.get<Array<Record<string, unknown>>>({
              path: '/project/projects',
              conditions: joinConditions([
                cwEquals('company/id', company.id),
                cwEquals('closedFlag', false),
              ]),
              fields: 'id,name,status,estimatedStart,estimatedEnd,percentComplete',
              orderBy: 'estimatedEnd asc',
              pageSize: 50,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/company/configurations',
              conditions: joinConditions([
                cwEquals('company/id', company.id),
                cwEquals('activeFlag', true),
              ]),
              fields:
                'id,name,type,manufacturer,osType,osInfo,warrantyExpirationDate,needsRenewalFlag,lastBackupDate,backupFailed,backupIncomplete',
              pageSize: 250,
              maxPages: 4,
            }),
          ]);

          // Filter out automated noise boards if specified
          await progress.report(2, 3, 'Computing client-safe SLA, warranty, backup & project KPIs...');
          const tickets = ticketsRes.data.filter(
            (t) => !matchesExcludedBoard(refName(t.board, 'General'), args.excludeBoards)
          );

          let closedTickets = 0;
          let openTickets = 0;
          let inSla = 0;
          let breached = 0;
          const respondMins: number[] = [];
          const resolveMins: number[] = [];
          const byMonth = new Map<string, number>();
          const byCategory = new Map<string, number>();

          for (const t of tickets) {
            if (t.closedFlag === true) closedTickets += 1;
            else openTickets += 1;
            if (t.isInSla === true) inSla += 1;
            else if (t.isInSla === false) breached += 1;

            if (typeof t.respondMinutes === 'number' && t.respondMinutes >= 0) {
              respondMins.push(t.respondMinutes);
            }
            if (typeof t.resolveMinutes === 'number' && t.resolveMinutes >= 0) {
              resolveMins.push(t.resolveMinutes);
            }

            const entered = infoDate(t, 'dateEntered');
            if (entered) {
              const mk = entered.slice(0, 7);
              byMonth.set(mk, (byMonth.get(mk) ?? 0) + 1);
            }

            // Never fall back to internal service board names in client-facing QBR categories
            const cat = refName(t.type, 'General Support');
            byCategory.set(cat, (byCategory.get(cat) ?? 0) + 1);
          }

          // Count active additions per agreement WITHOUT ever returning internal costs/prices
          const agreementsClientSafe = await Promise.all(
            agreementsRes.data.map(async (ag) => {
              let activeServicesCount = 0;
              if (typeof ag.id === 'number') {
                try {
                  const cnt = await client.get<{ count?: number }>({
                    path: '/finance/agreements/{parentId}/additions/count',
                    pathParams: { parentId: ag.id },
                    conditions: 'cancelledDate=null',
                  });
                  activeServicesCount = typeof cnt.data?.count === 'number' ? cnt.data.count : 0;
                } catch {
                  activeServicesCount = 0;
                }
              }
              return {
                id: ag.id,
                name: String(ag.name ?? ''),
                type: refName(ag.type, 'Managed Service'),
                startDate: typeof ag.startDate === 'string' ? ag.startDate : undefined,
                endDate: typeof ag.endDate === 'string' ? ag.endDate : undefined,
                activeServicesCount,
              };
            })
          );

          // Asset & warranty lifecycle summary (client-safe)
          const nowMs = Date.now();
          const soonMs = nowMs + 90 * 86_400_000;
          let healthyWarrantyCount = 0;
          let expiringSoonCount = 0;
          let expiredWarrantyCount = 0;
          let missingWarrantyCount = 0;
          let backupMonitoredCount = 0;
          let backupIssueCount = 0;
          const refreshCandidates: Array<{
            expMs: number;
            name: string;
            type: string;
            manufacturer?: string;
            warrantyExpirationDate?: string;
            state: string;
          }> = [];

          for (const cfg of configsRes.data) {
            const expStr =
              typeof cfg.warrantyExpirationDate === 'string' ? cfg.warrantyExpirationDate : '';
            if (!expStr) {
              missingWarrantyCount += 1;
            } else {
              const expMs = Date.parse(expStr);
              if (!Number.isNaN(expMs)) {
                if (expMs < nowMs) {
                  expiredWarrantyCount += 1;
                  refreshCandidates.push({
                    expMs,
                    name: String(cfg.name ?? ''),
                    type: refName(cfg.type, 'Asset'),
                    manufacturer: refName(cfg.manufacturer, ''),
                    warrantyExpirationDate: expStr,
                    state: 'expired',
                  });
                } else if (expMs <= soonMs) {
                  expiringSoonCount += 1;
                  refreshCandidates.push({
                    expMs,
                    name: String(cfg.name ?? ''),
                    type: refName(cfg.type, 'Asset'),
                    manufacturer: refName(cfg.manufacturer, ''),
                    warrantyExpirationDate: expStr,
                    state: 'expiring_soon',
                  });
                } else {
                  healthyWarrantyCount += 1;
                }
              }
            }
            const bFail = typeof cfg.backupFailed === 'number' ? cfg.backupFailed : 0;
            const bInc = typeof cfg.backupIncomplete === 'number' ? cfg.backupIncomplete : 0;
            if (cfg.lastBackupDate || bFail > 0 || bInc > 0) {
              backupMonitoredCount += 1;
              if (bFail > 0 || bInc > 0) backupIssueCount += 1;
            }
          }
          refreshCandidates.sort((a, b) => a.expMs - b.expMs);

          const monthlyVolume = [...byMonth.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([month, count]) => ({ month, count }));
          const topCategories = [...byCategory.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8)
            .map(([name, count]) => ({ name, count }));

          const slaCompliancePercent = pct(inSla, inSla + breached);

          // Auto-generate practical, client-safe strategic recommendations
          const recommendations: string[] = [];
          if (expiredWarrantyCount > 0 || expiringSoonCount > 0) {
            recommendations.push(
              `Hardware Lifecycle: ${expiredWarrantyCount} managed asset(s) have expired warranties and ${expiringSoonCount} expire within 90 days — prioritize replacement budgeting for next quarter.`
            );
          }
          if (topCategories[0] && tickets.length >= 5) {
            const topShare = pct(topCategories[0].count, tickets.length);
            recommendations.push(
              `Top Support Driver: "${topCategories[0].name}" accounted for ${topCategories[0].count} tickets (${topShare ?? 0}%) — review root-cause automation or end-user training opportunities.`
            );
          }
          if (slaCompliancePercent !== undefined && slaCompliancePercent < 95) {
            recommendations.push(
              `Service Level Review: Period SLA attainment was ${slaCompliancePercent}% — align escalation workflows and after-hours coverage targets.`
            );
          } else if (slaCompliancePercent !== undefined) {
            recommendations.push(
              `Strong Service Attainment: Achieved ${slaCompliancePercent}% SLA compliance across ${tickets.length} support requests during this period.`
            );
          }
          if (backupIssueCount > 0) {
            recommendations.push(
              `Business Continuity: Verify remediation on ${backupIssueCount} monitored backup asset(s) reporting recent incomplete/failed jobs.`
            );
          }
          if (projectsRes.data.length > 0) {
            recommendations.push(
              `Active Roadmap: Track ${projectsRes.data.length} in-flight project(s) toward scheduled target completion dates.`
            );
          }
          if (recommendations.length === 0) {
            recommendations.push(
              'Environment health is steady — continue scheduled patching, security reviews, and proactive lifecycle monitoring.'
            );
          }

          const projectsSafe = projectsRes.data.map((p) => ({
            id: p.id,
            name: String(p.name ?? ''),
            status: refName(p.status, 'Active'),
            estimatedEnd: typeof p.estimatedEnd === 'string' ? p.estimatedEnd : undefined,
            percentComplete: typeof p.percentComplete === 'number' ? p.percentComplete : undefined,
          }));

          const generatedAt = new Date().toISOString();
          const serviceSummary = {
            totalTickets: tickets.length,
            closedTickets,
            openTickets,
            slaCompliancePercent,
            avgRespondMinutes: avg(respondMins),
            avgResolveMinutes: avg(resolveMins),
            ticketsTruncated: ticketsRes.pagination.truncated,
          };
          const assetSummary = {
            totalActiveAssets: configsRes.data.length,
            healthyWarrantyCount,
            expiringSoonCount,
            expiredWarrantyCount,
            missingWarrantyCount,
            backupMonitoredCount,
            backupIssueCount,
            assetsTruncated: configsRes.pagination.truncated,
          };
          const assetRefreshList = refreshCandidates
            .slice(0, 25)
            .map(({ expMs: _ignore, ...rest }) => rest);

          const ephemeralActive =
            options?.ephemeral === true || (options?.ephemeral !== false && isEphemeralMode());
          let filePath: string | undefined;
          let ephemeralSkippedFile = false;
          if (args.saveReport && !ephemeralActive) {
            const outDir = resolveExportDir();
            filePath = resolveSafeFileInDir(
              outDir,
              `qbr-${slugify(company.name)}-${todayStr}`,
              `qbr-${slugify(company.name)}-${todayStr}`,
              '.html'
            );
            const html = renderClientSafeQbrHtml({
              mspName: args.mspName,
              preparedBy: args.preparedBy,
              accentColor: args.accentColor,
              generatedAt,
              period: { dateFrom, dateTo },
              company: {
                name: company.name,
              },
              serviceSummary,
              monthlyVolume,
              topCategories,
              agreements: agreementsClientSafe,
              projects: projectsSafe,
              assetSummary,
              assetRefreshList,
              recommendations,
            });
            writeSecureFileSync(filePath, html);
          } else if (args.saveReport && ephemeralActive) {
            ephemeralSkippedFile = true;
          }

          return pruneResponseData({
            _view: 'qbr_pack',
            clientSafe: true,
            ...(ephemeralSkippedFile
              ? {
                  ephemeralMode: true,
                  fileSaved: false,
                  ephemeralNote:
                    'HTML file export was skipped because --ephemeral (zero-disk) mode is active.',
                }
              : {}),
            redactedFields: [
              'internalNotes',
              'internalBoardNames',
              'companyStatus',
              'hourlyCost',
              'unitCost',
              'extCost',
              'agreementEhr',
              'margins',
            ],
            generatedAt,
            filePath,
            period: { dateFrom, dateTo },
            company: {
              id: company.id,
              name: company.name,
            },
            serviceSummary,
            monthlyVolume,
            topCategories,
            agreements: agreementsClientSafe,
            projects: projectsSafe,
            assetSummary,
            assetRefreshList,
            recommendations,
          });
        },
        { includeStructuredContent: true }
      )
  );
}
