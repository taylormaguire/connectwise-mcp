import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

interface FilterPreset {
  id: string;
  name: string;
  tab: string;
  builtin?: boolean;
  filters: Partial<DashboardState['filters']>;
}

interface DashboardState {
  homeData?: Record<string, any>;
  activeTab: string;
  activeGroup: string;
  sidebarCollapsed: boolean;
  standaloneMode: boolean;
  viewData?: Record<string, any>;
  loading: boolean;
  loadingLabel?: string;
  error?: string;
  toast?: string;
  tableFilter: string;
  sortKey?: string;
  sortDir: 'asc' | 'desc';
  cmdkOpen: boolean;
  cmdkQuery: string;
  presets: FilterPreset[];
  drawer?: {
    title: string;
    loading: boolean;
    error?: string;
    kind?: 'ticket' | 'agreement' | 'company' | 'opportunity' | 'project';
    data?: Record<string, any>;
  };
  drawerNoteText: string;
  drawerNotePreview?: {
    ticketId: number;
    confirmToken: string;
    expiresAt: string;
    text: string;
  };
  filters: {
    boardName: string;
    excludeBoards: string;
    memberSearch: string;
    companyName: string;
    projectId: string;
    agreementId: string;
    hourlyCost: string;
    dateFrom: string;
    dateTo: string;
    prevFrom: string;
    prevTo: string;
    staleDays: string;
    daysAhead: string;
    trendDays: string;
    reconVendor: string;
    reconProductSearch: string;
    reconCsv: string;
    qbrMspName: string;
    searchQuery: string;
  };
}

const PRESETS_STORAGE_KEY = 'cw-mcp-dashboard-presets-v1';

const BUILTIN_PRESETS: FilterPreset[] = [
  {
    id: 'builtin-no-alerts',
    name: 'Aging (No Alerts)',
    tab: 'ticket_aging',
    builtin: true,
    filters: { excludeBoards: 'Alerts, Patching' },
  },
  {
    id: 'builtin-14d-velocity',
    name: '14d Velocity',
    tab: 'kpi_trends',
    builtin: true,
    filters: { trendDays: '14', excludeBoards: 'Alerts, Patching' },
  },
  {
    id: 'builtin-pax8-m365',
    name: 'Pax8 / M365 Baseline',
    tab: 'license_reconciliation',
    builtin: true,
    filters: { reconVendor: 'pax8', reconProductSearch: '365' },
  },
];

interface WorkspaceGroup {
  id: string;
  label: string;
  tabs: Array<[string, string]>;
}

const WORKSPACE_GROUPS: WorkspaceGroup[] = [
  {
    id: 'executive',
    label: 'Executive',
    tabs: [
      ['overview', 'Overview'],
      ['executive_board_pack', 'Board Pack'],
      ['anomaly_alerts', 'Alerts'],
      ['profitability_matrix', 'Profitability'],
      ['kpi_trends', 'Trends'],
      ['compare_periods', 'Compare'],
      ['qbr_pack', 'QBR Pack'],
    ],
  },
  {
    id: 'service',
    label: 'Service Desk',
    tabs: [
      ['service_scorecard', 'Scorecard'],
      ['board_health', 'Board Health'],
      ['ticket_aging', 'Aging'],
      ['service_noise', 'Noise'],
      ['reopen_audit', 'Reopen & FCR'],
      ['daily_standup', 'Standup'],
      ['tech_workload', 'Workload'],
      ['sla', 'SLA'],
      ['csat', 'CSAT'],
    ],
  },
  {
    id: 'finance',
    label: 'Finance & Billing',
    tabs: [
      ['billing_leakage', 'Leakage'],
      ['license_reconciliation', 'Reconcile'],
      ['reconciliation_history', 'Recon History'],
      ['billing_wip', 'Billing WIP'],
      ['ar_aging', 'AR Aging'],
      ['expense_audit', 'Expenses'],
      ['agreement_ehr', 'Agreement EHR'],
      ['renewal_radar', 'Renewals'],
    ],
  },
  {
    id: 'projects',
    label: 'Projects & Assets',
    tabs: [
      ['project_portfolio', 'Proj Portfolio'],
      ['project_health', 'Project Detail'],
      ['asset_health', 'Assets'],
      ['sales_pipeline', 'Pipeline'],
      ['company_360', 'Company 360°'],
    ],
  },
  {
    id: 'team',
    label: 'Team & Search',
    tabs: [
      ['time_summary', 'Time & Util'],
      ['timesheet_audit', 'Timesheets'],
      ['time_hygiene', 'Hygiene'],
      ['team_availability', 'Team Avail'],
      ['client_risk', 'Client Risk'],
      ['search', 'Search'],
    ],
  },
];

/** The vendor names cw_reconcile_subscriptions has keyword presets for, plus one without. */
const RECON_VENDORS: Array<[string, string]> = [
  ['pax8', 'Pax8'],
  ['m365_gdap', 'Microsoft 365 (GDAP)'],
  ['sentinelone', 'SentinelOne'],
  ['huntress', 'Huntress'],
  ['datto_cove', 'Datto / Cove backup'],
  ['rmm_endpoints', 'RMM endpoints'],
  ['custom', 'Other vendor'],
];

const ALL_DASHBOARD_TABS: Array<[string, string]> = WORKSPACE_GROUPS.flatMap((g) => g.tabs);

function groupIdForTab(tabId: string): string {
  const g = WORKSPACE_GROUPS.find((grp) => grp.tabs.some(([id]) => id === tabId));
  return g?.id ?? 'executive';
}

const SIDEBAR_STORAGE_KEY = 'cw-mcp-sidebar-collapsed-v1';
function loadSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

const ALLOWED_PRESET_FILTER_KEYS = new Set<keyof DashboardState['filters']>([
  'boardName',
  'excludeBoards',
  'memberSearch',
  'companyName',
  'projectId',
  'agreementId',
  'hourlyCost',
  'dateFrom',
  'dateTo',
  'prevFrom',
  'prevTo',
  'staleDays',
  'daysAhead',
  'trendDays',
  'reconVendor',
  'reconProductSearch',
  'qbrMspName',
  'searchQuery',
]);

function loadSavedPresets(): FilterPreset[] {
  try {
    const raw = window.localStorage?.getItem(PRESETS_STORAGE_KEY);
    if (!raw) return [...BUILTIN_PRESETS];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...BUILTIN_PRESETS];
    const validTabIds = new Set(ALL_DASHBOARD_TABS.map(([id]) => id));
    const custom: FilterPreset[] = [];
    for (const p of parsed) {
      if (
        !p ||
        typeof p !== 'object' ||
        typeof p.id !== 'string' ||
        typeof p.name !== 'string' ||
        typeof p.tab !== 'string' ||
        p.builtin ||
        !validTabIds.has(p.tab)
      ) {
        continue;
      }
      const safeFilters: Partial<DashboardState['filters']> = {};
      if (p.filters && typeof p.filters === 'object' && !Array.isArray(p.filters)) {
        for (const [k, v] of Object.entries(p.filters)) {
          if (ALLOWED_PRESET_FILTER_KEYS.has(k as keyof DashboardState['filters']) && typeof v === 'string') {
            safeFilters[k as keyof DashboardState['filters']] = v.slice(0, 200);
          }
        }
      }
      custom.push({
        id: p.id.slice(0, 64),
        name: p.name.slice(0, 40),
        tab: p.tab,
        filters: safeFilters,
      });
    }
    return [...BUILTIN_PRESETS, ...custom.slice(0, 20)];
  } catch {
    return [...BUILTIN_PRESETS];
  }
}

function persistCustomPresets(presets: FilterPreset[]): void {
  try {
    const custom = presets.filter((p) => !p.builtin);
    window.localStorage?.setItem(PRESETS_STORAGE_KEY, JSON.stringify(custom));
  } catch {
    // Sandbox iframe may disallow localStorage — fail gracefully
  }
}

function defaultDates(): { from: string; to: string; prevFrom: string; prevTo: string } {
  const now = new Date();
  const to = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - 6 * 86_400_000).toISOString().slice(0, 10);
  const prevTo = new Date(now.getTime() - 7 * 86_400_000).toISOString().slice(0, 10);
  const prevFrom = new Date(now.getTime() - 13 * 86_400_000).toISOString().slice(0, 10);
  return { from, to, prevFrom, prevTo };
}

const initDates = defaultDates();

const state: DashboardState = {
  activeTab: 'overview',
  activeGroup: 'executive',
  sidebarCollapsed: loadSidebarCollapsed(),
  standaloneMode: false,
  loading: true,
  loadingLabel: 'Connecting to ConnectWise PSA…',
  tableFilter: '',
  sortDir: 'desc',
  cmdkOpen: false,
  cmdkQuery: '',
  drawerNoteText: '',
  presets: loadSavedPresets(),
  filters: {
    boardName: '',
    excludeBoards: '',
    memberSearch: '',
    companyName: '',
    projectId: '',
    agreementId: '',
    hourlyCost: '',
    dateFrom: initDates.from,
    dateTo: initDates.to,
    prevFrom: initDates.prevFrom,
    prevTo: initDates.prevTo,
    staleDays: '7',
    daysAhead: '90',
    trendDays: '14',
    reconVendor: 'pax8',
    reconProductSearch: '',
    reconCsv: '',
    qbrMspName: '',
    searchQuery: '',
  },
};

const app = new App({ name: 'ConnectWise PSA Dashboard', version: '4.4.3' }, {});
let canSendMessage = false;
let canUpdateContext = false;

function isWriteModeEnabled(): boolean {
  return Boolean(state.homeData?.writeMode?.enabled === true);
}

function getWriteScopes(): string[] {
  const s = state.homeData?.writeMode?.scopes;
  return Array.isArray(s) ? s.map(String) : [];
}

function hasWriteScope(scope: string): boolean {
  return isWriteModeEnabled() && getWriteScopes().includes(scope);
}

function getVisibleWorkspaceGroups(): WorkspaceGroup[] {
  if (!isWriteModeEnabled()) return WORKSPACE_GROUPS;
  return WORKSPACE_GROUPS.map((g) =>
    g.id === 'team' ? { ...g, tabs: [...g.tabs, ['write_audit_log', 'Write Audit']] } : g
  );
}

function esc(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(val: unknown, suffix = ''): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return `${val.toLocaleString('en-US', { maximumFractionDigits: 2 })}${suffix}`;
}

function fmtMoney(val: unknown): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return `$${val.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function fmtDate(val: unknown): string {
  if (typeof val !== 'string' || !val) return '—';
  return esc(val.slice(0, 10));
}

function parseExcludeBoards(): string[] | undefined {
  const items = state.filters.excludeBoards
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function extractResultPayload(result: any): Record<string, any> | undefined {
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as Record<string, any>;
  }
  const textBlock = Array.isArray(result?.content)
    ? result.content.find((c: any) => c?.type === 'text' && typeof c.text === 'string')
    : undefined;
  if (textBlock?.text) {
    try {
      const parsed = JSON.parse(textBlock.text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      return { rawText: textBlock.text };
    }
  }
  return undefined;
}

function filterAndSortRows<T extends Record<string, any>>(
  rows: T[],
  searchFields: string[]
): T[] {
  const q = state.tableFilter.trim().toLowerCase();
  let out = q
    ? rows.filter((r) =>
        searchFields.some((f) => {
          const v = r[f];
          if (v === null || v === undefined) return false;
          if (typeof v === 'object') return JSON.stringify(v).toLowerCase().includes(q);
          return String(v).toLowerCase().includes(q);
        })
      )
    : [...rows];

  if (state.sortKey) {
    const key = state.sortKey;
    const dir = state.sortDir === 'asc' ? 1 : -1;
    out.sort((a, b) => {
      const av = a[key];
      const bv = b[key];
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av ?? '').localeCompare(String(bv ?? '')) * dir;
    });
  }
  return out;
}

function sortTh(label: string, key: string, numeric = false): string {
  const arrow = state.sortKey === key ? (state.sortDir === 'asc' ? ' ▲' : ' ▼') : '';
  return `<th class="sortable${numeric ? ' cw-num' : ''}" data-sort-key="${esc(key)}">${esc(label)}${arrow}</th>`;
}

function filterBarHtml(placeholder = 'Filter table rows…'): string {
  return `<div class="cw-filter-row">
    <input class="cw-input" id="f-table-filter" type="text" placeholder="${esc(placeholder)}" value="${esc(state.tableFilter)}" style="min-width:200px;flex:0 1 260px" />
    ${state.tableFilter ? '<button class="cw-btn cw-btn-sm" id="btn-clear-filter">Clear filter</button>' : ''}
  </div>`;
}

function kpiCard(
  label: string,
  value: string,
  opts?: { sub?: string; tone?: 'info' | 'success' | 'warn' | 'danger' }
): string {
  const toneClass = opts?.tone ? ` cw-kpi-${opts.tone}` : '';
  return `
    <div class="cw-kpi${toneClass}">
      <div class="cw-kpi-label">${esc(label)}</div>
      <div class="cw-kpi-value">${esc(value)}</div>
      ${opts?.sub ? `<div class="cw-kpi-sub">${esc(opts.sub)}</div>` : ''}
    </div>
  `;
}

function svgGauge(
  percent: number | undefined,
  label: string,
  sub: string,
  tone: 'info' | 'success' | 'warn' | 'danger'
): string {
  const safePct =
    typeof percent === 'number' && Number.isFinite(percent)
      ? Math.max(0, Math.min(100, percent))
      : 0;
  const r = 22;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - safePct / 100);
  const display =
    typeof percent === 'number' && Number.isFinite(percent) ? `${Math.round(percent)}%` : '—';
  return `
    <div class="cw-gauge-card">
      <svg class="cw-gauge-svg" viewBox="0 0 56 56" aria-label="${esc(label)}">
        <circle class="cw-gauge-track" cx="28" cy="28" r="${r}" />
        <circle class="cw-gauge-arc ${tone}" cx="28" cy="28" r="${r}" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}" />
        <text class="cw-gauge-pct" x="28" y="28">${esc(display)}</text>
      </svg>
      <div>
        <div class="cw-kpi-label" style="margin-bottom:2px">${esc(label)}</div>
        <div class="cw-kpi-sub" style="margin:0">${esc(sub)}</div>
      </div>
    </div>
  `;
}

function isViewTruncated(d?: Record<string, any>): boolean {
  if (!d) return false;
  return Boolean(
    d.truncated ||
      d.pagination?.truncated ||
      d.summary?.truncated ||
      d.summary?.serviceTicketsTruncated ||
      d.summary?.ticketsTruncated ||
      d.summary?.timeTruncated ||
      d.summary?.agreementsTruncated ||
      d.serviceSummary?.ticketsTruncated ||
      d.assetSummary?.assetsTruncated ||
      d.profitability?.timeEntriesTruncated ||
      d.scheduleEntriesTruncated ||
      d.unbilledBillableTime?.truncated
  );
}

function svgVelocityChart(
  points: Array<{ date: string; opened: number; closed: number }>
): string {
  if (!points || points.length === 0) return '<div class="cw-empty">No ticket velocity data in this window.</div>';
  const W = 560;
  const H = 160;
  const padL = 32;
  const padR = 12;
  const padT = 14;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxVal = Math.max(...points.flatMap((p) => [p.opened, p.closed]), 1);
  const stepX = points.length > 1 ? plotW / (points.length - 1) : plotW;

  const xy = (idx: number, v: number) => ({
    x: padL + idx * stepX,
    y: padT + plotH - (v / maxVal) * plotH,
  });

  const openedPts = points.map((p, i) => xy(i, p.opened));
  const closedPts = points.map((p, i) => xy(i, p.closed));
  const toPath = (pts: Array<{ x: number; y: number }>) =>
    pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const openedArea = `${toPath(openedPts)} L${openedPts[openedPts.length - 1]!.x.toFixed(1)},${(padT + plotH).toFixed(1)} L${openedPts[0]!.x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;

  const tickStep = Math.max(1, Math.ceil(points.length / 7));

  return `
    <div class="cw-chart-legend">
      <span><span class="cw-legend-dot" style="background:var(--cw-warn)"></span>Opened</span>
      <span><span class="cw-legend-dot" style="background:var(--cw-success)"></span>Closed</span>
    </div>
    <div class="cw-chart-wrap">
      <svg viewBox="0 0 ${W} ${H}" width="100%" style="max-height:175px;display:block">
        ${[0, 0.5, 1]
          .map((frac) => {
            const y = padT + plotH * (1 - frac);
            const label = Math.round(maxVal * frac);
            return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--cw-border)" stroke-dasharray="3 3" />
              <text x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="var(--cw-faint)">${label}</text>`;
          })
          .join('')}
        <path d="${openedArea}" fill="var(--cw-warn)" opacity="0.12" />
        <path d="${toPath(openedPts)}" fill="none" stroke="var(--cw-warn)" stroke-width="2" />
        <path d="${toPath(closedPts)}" fill="none" stroke="var(--cw-success)" stroke-width="2" />
        ${points
          .map((p, i) => {
            const o = openedPts[i]!;
            const c = closedPts[i]!;
            const lbl =
              i % tickStep === 0 || i === points.length - 1
                ? `<text x="${o.x.toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="9" fill="var(--cw-faint)">${esc(p.date.slice(5))}</text>`
                : '';
            return `<circle cx="${o.x.toFixed(1)}" cy="${o.y.toFixed(1)}" r="2.8" fill="var(--cw-warn)"><title>${esc(p.date)}: ${p.opened} opened</title></circle>
              <circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="2.8" fill="var(--cw-success)"><title>${esc(p.date)}: ${p.closed} closed</title></circle>
              ${lbl}`;
          })
          .join('')}
      </svg>
    </div>
  `;
}

function svgDailyHoursChart(
  points: Array<{ date: string; billableHours: number; nonBillableHours: number; totalHours: number }>
): string {
  if (!points || points.length === 0) return '<div class="cw-empty">No time entries in this window.</div>';
  const W = 560;
  const H = 160;
  const padL = 32;
  const padR = 12;
  const padT = 14;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxVal = Math.max(...points.map((p) => p.totalHours), 1);
  const slotW = plotW / points.length;
  const barW = Math.max(4, Math.min(26, slotW * 0.68));
  const tickStep = Math.max(1, Math.ceil(points.length / 7));

  return `
    <div class="cw-chart-legend">
      <span><span class="cw-legend-dot" style="background:var(--cw-accent)"></span>Billable Hours</span>
      <span><span class="cw-legend-dot" style="background:var(--cw-faint)"></span>Non-Billable Hours</span>
    </div>
    <div class="cw-chart-wrap">
      <svg viewBox="0 0 ${W} ${H}" width="100%" style="max-height:175px;display:block">
        ${[0, 0.5, 1]
          .map((frac) => {
            const y = padT + plotH * (1 - frac);
            const label = `${Math.round(maxVal * frac)}h`;
            return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--cw-border)" stroke-dasharray="3 3" />
              <text x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="var(--cw-faint)">${label}</text>`;
          })
          .join('')}
        ${points
          .map((p, i) => {
            const cx = padL + i * slotW + slotW / 2;
            const x = cx - barW / 2;
            const billH = (p.billableHours / maxVal) * plotH;
            const nonH = (p.nonBillableHours / maxVal) * plotH;
            const yBill = padT + plotH - billH;
            const yNon = yBill - nonH;
            const lbl =
              i % tickStep === 0 || i === points.length - 1
                ? `<text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="9" fill="var(--cw-faint)">${esc(p.date.slice(5))}</text>`
                : '';
            return `<g>
              <title>${esc(p.date)}: ${p.billableHours}h billable + ${p.nonBillableHours}h non-billable (${p.totalHours}h total)</title>
              ${nonH > 0 ? `<rect x="${x.toFixed(1)}" y="${yNon.toFixed(1)}" width="${barW.toFixed(1)}" height="${nonH.toFixed(1)}" rx="2" fill="var(--cw-faint)" opacity="0.45" />` : ''}
              ${billH > 0 ? `<rect x="${x.toFixed(1)}" y="${yBill.toFixed(1)}" width="${barW.toFixed(1)}" height="${billH.toFixed(1)}" rx="2" fill="var(--cw-accent)" />` : ''}
              ${lbl}
            </g>`;
          })
          .join('')}
      </svg>
    </div>
  `;
}

function svgSparkCard(
  label: string,
  values: number[],
  displayValue: string,
  colorVar = 'var(--cw-accent)'
): string {
  const safeVals = values.length >= 2 ? values : [values[0] ?? 0, values[0] ?? 0];
  const min = Math.min(...safeVals);
  const max = Math.max(...safeVals);
  const span = max - min || 1;
  const W = 120;
  const H = 32;
  const pts = safeVals
    .map((v, i) => {
      const x = (i / (safeVals.length - 1)) * (W - 4) + 2;
      const y = H - 3 - ((v - min) / span) * (H - 6);
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return `<div class="cw-kpi">
    <div class="cw-kpi-label">${esc(label)}</div>
    <div style="display:flex;align-items:flex-end;justify-content:space-between;gap:8px">
      <div class="cw-kpi-value" style="font-size:17px">${esc(displayValue)}</div>
      <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><path d="${pts}" fill="none" stroke="${colorVar}" stroke-width="2" stroke-linecap="round" /></svg>
    </div>
  </div>`;
}

function barRows(
  items: Array<{ label: string; value: number; display?: string; tone?: string }>,
  maxVal?: number
): string {
  if (!items.length) return '<div class="cw-empty">No data</div>';
  const max = maxVal ?? Math.max(...items.map((i) => i.value), 1);
  return items
    .map((item) => {
      const width = Math.max(2, Math.min(100, Math.round((item.value / max) * 100)));
      const cls = item.tone ? ` ${item.tone}` : '';
      return `
        <div class="cw-bar-row">
          <div class="cw-bar-label" title="${esc(item.label)}">${esc(item.label)}</div>
          <div class="cw-bar-track"><div class="cw-bar-fill${cls}" style="width:${width}%"></div></div>
          <div class="cw-bar-val">${esc(item.display ?? fmtNum(item.value))}</div>
        </div>
      `;
    })
    .join('');
}

/**
 * Extracts exportable tabular columns + rows from the active view for one-click CSV/MD export.
 */
let lastExportSourceRef: Record<string, any> | undefined;
let lastExportCachedResult: { title: string; columns: string[]; rows: Array<Record<string, unknown>> } | null = null;

function extractExportableTableCached(
  d?: Record<string, any>
): { title: string; columns: string[]; rows: Array<Record<string, unknown>> } | null {
  if (d === lastExportSourceRef) return lastExportCachedResult;
  lastExportSourceRef = d;
  lastExportCachedResult = extractExportableTable(d);
  return lastExportCachedResult;
}

function extractExportableTable(
  d?: Record<string, any>
): { title: string; columns: string[]; rows: Array<Record<string, unknown>> } | null {
  if (!d?._view) return null;
  switch (d._view) {
    case 'board_health': {
      const rows = [
        ...(d.slaAtRiskTickets ?? []).map((t: any) => ({ ...t, flag: 'SLA Risk' })),
        ...(d.unassignedTickets ?? []).map((t: any) => ({ ...t, flag: 'Unassigned' })),
        ...(d.staleTickets ?? []).map((t: any) => ({ ...t, flag: 'Stale' })),
      ];
      return {
        title: `Board Health - ${d.board?.name ?? 'Board'}`,
        columns: ['id', 'flag', 'summary', 'company', 'status', 'priority', 'owner', 'lastUpdated'],
        rows,
      };
    }
    case 'service_noise_report':
      return {
        title: 'Service Noise - Top Companies',
        columns: ['name', 'tickets', 'ticketSharePercent', 'hours', 'hourSharePercent', 'openCount'],
        rows: d.byCompany ?? [],
      };
    case 'ticket_aging':
      return {
        title: 'Ticket Aging - Oldest Open Tickets',
        columns: ['id', 'summary', 'company', 'board', 'status', 'owner', 'ageDays', 'bucket', 'customerUpdatedFlag', 'actualHours'],
        rows: d.oldestTickets ?? [],
      };
    case 'ar_aging':
      return {
        title: 'AR Aging by Company',
        columns: ['companyName', 'invoiceCount', 'current', 'd1_30', 'd31_60', 'd61_90', 'd90Plus', 'totalBalance', 'oldestDaysPastDue'],
        rows: d.byCompany ?? [],
      };
    case 'sales_pipeline':
      return {
        title: 'Sales Pipeline Forecast',
        columns: ['id', 'name', 'company', 'stage', 'salesRep', 'probability', 'expectedCloseDate', 'totalRevenue', 'recurringRevenue', 'weightedRevenue'],
        rows: d.opportunities ?? [],
      };
    case 'asset_health':
      return {
        title: 'Asset Warranty Issues',
        columns: ['id', 'name', 'company', 'type', 'serialNumber', 'modelNumber', 'warrantyExpirationDate', 'state'],
        rows: d.warrantyIssues ?? [],
      };
    case 'member_daily_brief':
      return {
        title: `Daily Standup Tickets - ${d.member?.identifier ?? ''}`,
        columns: ['id', 'summary', 'company', 'board', 'status', 'priority', 'customerUpdatedFlag', 'isInSla'],
        rows: (d.openServiceTickets ?? []).map((t: any) => ({
          id: t.id,
          summary: t.summary,
          company: t.company?.name ?? '',
          board: t.board?.name ?? '',
          status: t.status?.name ?? '',
          priority: t.priority?.name ?? '',
          customerUpdatedFlag: t.customerUpdatedFlag ?? false,
          isInSla: t.isInSla,
        })),
      };
    case 'member_time_summary':
      return {
        title: 'Member Time Summary',
        columns: ['identifier', 'name', 'actualHours', 'billableHours', 'billablePercent', 'utilizationPercent', 'entryCount'],
        rows: d.byMember ?? [],
      };
    case 'timesheet_audit': {
      const rows = [
        ...(d.rejected ?? []),
        ...(d.stillOpen ?? []),
        ...(d.pendingApproval ?? []),
      ].map((s: any) => ({
        id: s.id,
        member: s.member?.identifier ?? s.member?.name ?? '',
        year: s.year,
        period: s.period,
        dateStart: s.dateStart,
        dateEnd: s.dateEnd,
        status: s.status,
        hours: s.hours,
      }));
      return {
        title: 'Timesheet Audit',
        columns: ['id', 'member', 'year', 'period', 'dateStart', 'dateEnd', 'status', 'hours'],
        rows,
      };
    }
    case 'time_entry_audit':
      return {
        title: 'Time Entry Hygiene - Short Notes',
        columns: ['id', 'member', 'company', 'chargeToId', 'timeStart', 'actualHours', 'billableOption', 'status', 'notesPreview'],
        rows: d.missingOrShortNotes ?? [],
      };
    case 'billing_wip':
      return {
        title: 'Unbilled WIP by Company',
        columns: ['company', 'hours', 'estimatedAmount', 'entries'],
        rows: d.unbilledBillableTime?.byCompany ?? [],
      };
    case 'team_availability':
      return {
        title: 'Team Availability',
        columns: ['identifier', 'name', 'department', 'totalCapacityHours', 'scheduledHours', 'availableHours', 'scheduledPercent'],
        rows: d.members ?? [],
      };
    case 'renewal_radar':
      return {
        title: 'Renewal Radar - Agreements',
        columns: ['id', 'name', 'company', 'endDate', 'daysRemaining', 'bucket', 'billAmount', 'additionsMonthlyPrice', 'monthlyRecurringRevenue'],
        rows: d.agreements ?? [],
      };
    case 'tech_workload':
      return {
        title: 'Technician Workload',
        columns: ['identifier', 'name', 'department', 'openServiceTickets', 'openProjectTickets', 'slaBreachedTickets', 'scheduledHours', 'loggedHours', 'loadScore'],
        rows: d.technicians ?? [],
      };
    case 'client_risk_radar':
      return {
        title: 'Client Risk Radar',
        columns: ['companyId', 'companyName', 'riskLevel', 'riskScore', 'openTickets', 'slaBreached', 'staleTickets', 'overdueInvoiceCount', 'overdueBalance'],
        rows: d.accounts ?? [],
      };
    case 'sla_performance':
      return {
        title: 'SLA Performance - Breached Tickets',
        columns: ['id', 'summary', 'company', 'board', 'priority', 'owner', 'respondMinutes', 'resolveMinutes', 'dateEntered'],
        rows: d.breachedTickets ?? [],
      };
    case 'survey_results':
      return {
        title: 'CSAT Survey Feedback',
        columns: ['id', 'surveyName', 'ticketId', 'company', 'contact', 'totalPoints', 'contactMeFlag', 'feedback'],
        rows: d.recentFeedback ?? [],
      };
    case 'company_overview':
      return {
        title: `Company Tickets - ${d.company?.name ?? 'Client'}`,
        columns: ['id', 'summary', 'board', 'status', 'priority', 'owner', 'actualHours'],
        rows: (d.serviceTickets?.recentOpen ?? []).map((t: any) => ({
          id: t.id,
          summary: t.summary,
          board: t.board?.name ?? '',
          status: t.status?.name ?? '',
          priority: t.priority?.name ?? '',
          owner: t.owner?.identifier ?? 'Unassigned',
          actualHours: t.actualHours ?? 0,
        })),
      };
    case 'project_overview':
      return {
        title: `Project Phases - ${d.project?.name ?? ''}`,
        columns: ['wbsCode', 'description', 'status', 'deadlineDate', 'actualHours', 'budgetHours'],
        rows: (d.phases?.items ?? []).map((p: any) => ({
          wbsCode: p.wbsCode ?? '',
          description: p.description ?? '',
          status: p.status?.name ?? '',
          deadlineDate: p.deadlineDate ?? '',
          actualHours: p.actualHours ?? 0,
          budgetHours: p.budgetHours ?? 0,
        })),
      };
    case 'agreement_profitability':
      return {
        title: `Agreement Labor - ${d.agreement?.name ?? ''}`,
        columns: ['identifier', 'hours', 'laborCost', 'entries'],
        rows: d.byMember ?? [],
      };
    case 'compare_periods': {
      const c = d.comparison ?? {};
      const rows = Object.entries(c).map(([metric, m]: [string, any]) => ({
        metric,
        current: m?.current,
        baseline: m?.baseline,
        delta: m?.delta,
        percentChange: m?.percentChange,
      }));
      return {
        title: 'Period Comparison',
        columns: ['metric', 'current', 'baseline', 'delta', 'percentChange'],
        rows,
      };
    }
    case 'kpi_trends': {
      const rows =
        Array.isArray(d.dailyTicketVelocity) && d.dailyTicketVelocity.length > 0
          ? d.dailyTicketVelocity
          : (d.snapshots ?? []);
      const cols =
        Array.isArray(d.dailyTicketVelocity) && d.dailyTicketVelocity.length > 0
          ? ['date', 'opened', 'closed', 'net']
          : ['dateKey', 'openTickets', 'clientsWaiting', 'slaCompliancePct', 'overdueArTotal', 'hours7d'];
      return { title: 'KPI Trends & Velocity', columns: cols, rows };
    }
    case 'qbr_pack':
      return {
        title: `QBR Asset Refresh — ${d.company?.name ?? 'Client'}`,
        columns: ['name', 'type', 'manufacturer', 'warrantyExpirationDate', 'state'],
        rows: d.assetRefreshList ?? [],
      };
    case 'license_reconciliation':
      return d.mode === 'baseline'
        ? {
            title: `CW Agreement Additions Baseline (${d.vendor ?? 'pax8'})`,
            columns: [
              'companyName',
              'agreementName',
              'productIdentifier',
              'description',
              'billedQuantity',
              'unitCost',
              'unitPrice',
              'extPrice',
            ],
            rows: d.baselineAdditions ?? [],
          }
        : {
            title: `License Reconciliation Discrepancies (${d.vendor ?? 'pax8'})`,
            columns: [
              'status',
              'companyName',
              'agreementName',
              'vendorProduct',
              'cwProductIdentifier',
              'vendorQty',
              'cwQty',
              'qtyDelta',
              'vendorUnitCost',
              'cwUnitCost',
              'cwUnitPrice',
              'monthlyLeakage',
              'monthlyOverbill',
              'reason',
            ],
            rows: d.discrepancies ?? [],
          };
    case 'profitability_matrix':
      return {
        title: 'Portfolio Agreement Profitability Matrix',
        columns: [
          'tier',
          'companyName',
          'agreementName',
          'monthlyRevenue',
          'periodRevenue',
          'toolCogs',
          'laborHours',
          'laborCost',
          'grossProfit',
          'grossMarginPercent',
          'effectiveHourlyRate',
        ],
        rows: d.agreements ?? [],
      };
    case 'service_scorecard':
      return {
        title: 'Service Desk Technician Scorecard',
        columns: [
          'tier',
          'identifier',
          'name',
          'department',
          'closedTickets',
          'slaMetPercent',
          'sameDayPercent',
          'avgResolveMinutes',
          'hoursLogged',
          'billablePercent',
          'utilizationPercent',
          'sameDayEntryPercent',
        ],
        rows: d.technicians ?? [],
      };
    case 'billing_leakage':
      return {
        title: 'Billing & Revenue Leakage Findings',
        columns: ['severity', 'category', 'companyName', 'reference', 'summary', 'hours', 'estimatedExposure', 'owner', 'detail'],
        rows: d.findings ?? [],
      };
    case 'project_portfolio':
      return {
        title: 'Project Portfolio Health & Burn',
        columns: [
          'tier',
          'projectId',
          'companyName',
          'name',
          'manager',
          'status',
          'budgetHours',
          'actualHours',
          'burnPercent',
          'overBudgetHours',
          'daysOverdue',
          'effectiveHourlyRate',
        ],
        rows: d.projects ?? [],
      };
    case 'reopen_audit':
      return {
        title: 'Ticket Reopen, FCR & Escalation Audit',
        columns: [
          'ticketId',
          'companyName',
          'board',
          'owner',
          'summary',
          'actualHours',
          'reopenCount',
          'boardHopCount',
          'ownerChangeCount',
          'isFcr',
        ],
        rows: d.flaggedTickets?.length ? d.flaggedTickets : d.allSampled ?? [],
      };
    case 'expense_audit':
      return {
        title: 'Expense & Reimbursement Audit',
        columns: ['id', 'date', 'member', 'companyName', 'type', 'amount', 'billableOption', 'status', 'issues'],
        rows: d.flaggedEntries ?? [],
      };
    case 'reconciliation_history':
      return {
        title: 'License Reconciliation History',
        columns: ['capturedAt', 'vendor', 'companyScope', 'matchedCount', 'underbilledCount', 'unbilledCount', 'overbilledCount', 'monthlyLeakage', 'monthlyOverbill'],
        rows: d.runs ?? [],
      };
    case 'anomaly_alerts':
      return {
        title: 'Proactive KPI Anomalies',
        columns: ['severity', 'kind', 'metric', 'currentValue', 'thresholdOrBaseline', 'deltaPercent', 'message', 'recommendedTool'],
        rows: d.anomalies ?? [],
      };
    case 'executive_board_pack':
      return {
        title: 'Executive Board Pack — Managed Agreement Profitability',
        columns: ['tier', 'companyName', 'agreementName', 'periodRevenue', 'toolCogs', 'laborHours', 'laborCost', 'grossProfit', 'grossMarginPercent', 'effectiveHourlyRate'],
        rows: d.profitability?.topAtRisk ?? [],
      };
    case 'write_audit_log':
      return {
        title: 'ConnectWise Opt-In Write Audit Log',
        columns: ['id', 'timestamp', 'profile', 'tool', 'scope', 'method', 'path', 'status', 'httpStatus', 'summary', 'error'],
        rows: d.entries ?? [],
      };
    default:
      return null;
  }
}

function renderExecutiveHome(d: Record<string, any>): string {
  const k = d.kpis ?? {};
  const boards = Array.isArray(d.boards) ? d.boards : [];
  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Open Service Tickets', fmtNum(k.openServiceTickets), { tone: 'info' })}
      ${kpiCard('Active Projects', fmtNum(k.activeProjects))}
      ${kpiCard('Active Agreements', fmtNum(k.activeAgreements))}
      ${kpiCard('Active Companies', fmtNum(k.activeCompanies))}
      ${kpiCard('7-Day Logged Hours', fmtNum(k.last7DaysHours, 'h'), {
        sub: k.last7DaysBillablePercent != null ? `${k.last7DaysBillablePercent}% billable` : undefined,
        tone: 'success',
      })}
      ${kpiCard('Active Staff / Boards', `${fmtNum(k.activeMembers)} / ${fmtNum(k.activeServiceBoards)}`)}
    </div>

    <div class="cw-card">
      <div class="cw-card-title">
        <span>Quick Launch Views</span>
        <div class="cw-actions">
          <button class="cw-btn cw-btn-sm" id="btn-diagnostics">Diagnostics &amp; Flush Cache</button>
          <span class="cw-badge cw-badge-success">Strictly Read-Only</span>
        </div>
      </div>
      <div class="cw-actions">
        <button class="cw-btn cw-btn-primary" data-switch-tab="board_health">Board Health</button>
        <button class="cw-btn" data-switch-tab="profitability_matrix">Profitability Matrix</button>
        <button class="cw-btn" data-switch-tab="service_scorecard">Scorecard</button>
        <button class="cw-btn" data-switch-tab="kpi_trends">Trends &amp; Velocity</button>
        <button class="cw-btn" data-switch-tab="license_reconciliation">Pax8 Reconcile</button>
        <button class="cw-btn" data-switch-tab="qbr_pack">QBR Pack</button>
        <button class="cw-btn" data-switch-tab="ticket_aging">Ticket Aging</button>
        <button class="cw-btn" data-switch-tab="service_noise">Service Noise</button>
        <button class="cw-btn" data-switch-tab="daily_standup">Daily Standup</button>
        <button class="cw-btn" data-switch-tab="company_360">Company 360°</button>
        <button class="cw-btn" data-switch-tab="project_health">Project Health</button>
        <button class="cw-btn" data-switch-tab="agreement_ehr">Agreement EHR</button>
        <button class="cw-btn" data-switch-tab="ar_aging">AR Aging</button>
        <button class="cw-btn" data-switch-tab="sales_pipeline">Sales Pipeline</button>
        <button class="cw-btn" data-switch-tab="asset_health">Asset Health</button>
        <button class="cw-btn" data-switch-tab="compare_periods">Compare Periods</button>
        <button class="cw-btn" data-switch-tab="time_summary">Time &amp; Utilization</button>
        <button class="cw-btn" data-switch-tab="timesheet_audit">Timesheets</button>
        <button class="cw-btn" data-switch-tab="time_hygiene">Time Hygiene</button>
        <button class="cw-btn" data-switch-tab="billing_wip">Billing WIP</button>
        <button class="cw-btn" data-switch-tab="team_availability">Team Avail</button>
        <button class="cw-btn" data-switch-tab="renewal_radar">Renewals</button>
        <button class="cw-btn" data-switch-tab="client_risk">Client Risk</button>
        <button class="cw-btn" data-switch-tab="tech_workload">Workload</button>
        <button class="cw-btn" data-switch-tab="sla">SLA</button>
        <button class="cw-btn" data-switch-tab="csat">CSAT</button>
        <button class="cw-btn" data-switch-tab="search">Global Search</button>
      </div>
    </div>

    ${
      boards.length > 0
        ? `<div class="cw-card">
            <div class="cw-card-title"><span>Active Service Boards (${boards.length}) — click to inspect</span></div>
            <div class="cw-actions">
              ${boards
                .slice(0, 24)
                .map(
                  (b: any) =>
                    `<button class="cw-btn cw-btn-sm" data-open-board="${esc(b.name)}">${esc(b.name)}</button>`
                )
                .join('')}
            </div>
          </div>`
        : ''
    }
  `;
}

function renderBoardHealth(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const byStatus = (d.byStatus ?? []).slice(0, 10).map((x: any) => ({ label: x.name, value: x.count }));
  const byOwner = (d.byOwner ?? []).slice(0, 10).map((x: any) => ({ label: x.name, value: x.count }));
  const rawTickets = [
    ...(d.slaAtRiskTickets ?? []).map((t: any) => ({ ...t, _flag: 'SLA Risk' })),
    ...(d.unassignedTickets ?? []).map((t: any) => ({ ...t, _flag: 'Unassigned' })),
    ...(d.staleTickets ?? []).map((t: any) => ({ ...t, _flag: `Stale (${s.staleThresholdDays ?? 7}d+)` })),
  ];
  const seen = new Set<number>();
  const deduped = filterAndSortRows(
    rawTickets.filter((t) => {
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      return true;
    }),
    ['id', 'summary', 'company', 'status', 'owner', '_flag']
  );

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Total Open', fmtNum(s.totalOpenCount), { tone: 'info' })}
      ${kpiCard('Unassigned', fmtNum(s.unassignedCount), { tone: s.unassignedCount > 0 ? 'warn' : 'success' })}
      ${kpiCard('SLA At Risk', fmtNum(s.slaAtRiskCount), { tone: s.slaAtRiskCount > 0 ? 'danger' : 'success' })}
      ${kpiCard(`Stale (${s.staleThresholdDays ?? 7}d+)`, fmtNum(s.staleCount), { tone: s.staleCount > 0 ? 'warn' : 'success' })}
    </div>

    <div class="cw-grid-2">
      <div class="cw-card">
        <div class="cw-card-title"><span>Queue by Status</span></div>
        ${barRows(byStatus)}
      </div>
      <div class="cw-card">
        <div class="cw-card-title"><span>Queue by Owner</span></div>
        ${barRows(byOwner)}
      </div>
    </div>

    <div class="cw-card">
      <div class="cw-card-title">
        <span>Priority Attention Tickets (${deduped.length})</span>
        <span class="cw-subtitle">Click header to sort · click row for notes</span>
      </div>
      ${filterBarHtml('Filter by ticket #, summary, company, owner…')}
      ${
        deduped.length === 0
          ? '<div class="cw-empty">No matching priority attention tickets.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('ID', 'id')}${sortTh('Flag', '_flag')}${sortTh('Summary', 'summary')}${sortTh('Company', 'company')}${sortTh('Status', 'status')}${sortTh('Owner', 'owner')}${sortTh('Updated', 'lastUpdated')}</tr></thead>
              <tbody>
                ${deduped
                  .slice(0, 40)
                  .map((t: any) => {
                    const bCls =
                      t._flag === 'SLA Risk'
                        ? 'cw-badge-danger'
                        : t._flag === 'Unassigned'
                          ? 'cw-badge-warn'
                          : 'cw-badge-neutral';
                    return `<tr class="clickable" data-inspect-ticket="${esc(t.id)}">
                      <td class="cw-mono">#${esc(t.id)}</td>
                      <td><span class="cw-badge ${bCls}">${esc(t._flag)}</span></td>
                      <td>${esc(t.summary)}</td>
                      <td>${esc(t.company)}</td>
                      <td>${esc(t.status)}</td>
                      <td>${esc(t.owner ?? 'Unassigned')}</td>
                      <td class="cw-mono">${fmtDate(t.lastUpdated)}</td>
                    </tr>`;
                  })
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderServiceNoise(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const byBoard = (d.byBoard ?? []).slice(0, 10).map((x: any) => ({
    label: x.name,
    value: x.tickets,
    display: `${x.tickets} (${x.ticketSharePercent ?? 0}%)`,
  }));
  const byCompany = (d.byCompany ?? []).slice(0, 10).map((x: any) => ({
    label: x.name,
    value: x.tickets,
    display: `${x.tickets} · ${fmtNum(x.hours, 'h')}`,
  }));
  const byCat = (d.byCategory ?? []).slice(0, 10).map((x: any) => ({
    label: x.name,
    value: x.tickets,
    display: `${x.tickets} (${x.ticketSharePercent ?? 0}%)`,
  }));
  const burners = filterAndSortRows(d.topHourBurners ?? [], ['id', 'summary', 'company', 'board', 'category', 'owner']);

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Tickets Analyzed', fmtNum(s.totalTickets), { sub: `${fmtNum(s.openTickets)} open`, tone: 'info' })}
      ${kpiCard('Total Hours', fmtNum(s.totalHours, 'h'), { sub: `Avg ${fmtNum(s.avgHoursPerTicket, 'h')}/ticket` })}
      ${kpiCard('Top 5 Clients Share', s.top5CompaniesTicketSharePercent != null ? `${s.top5CompaniesTicketSharePercent}%` : '—', { tone: 'warn' })}
      ${kpiCard('Over-Budget Tickets', fmtNum(s.overBudgetTicketCount), { tone: (s.overBudgetTicketCount ?? 0) > 0 ? 'danger' : 'success' })}
    </div>

    <div class="cw-grid-2">
      <div class="cw-card">
        <div class="cw-card-title"><span>Noisiest Boards</span></div>
        ${barRows(byBoard)}
      </div>
      <div class="cw-card">
        <div class="cw-card-title"><span>Top Clients (Tickets · Hours)</span></div>
        ${barRows(byCompany)}
      </div>
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Top Recurring Type / SubType / Item Categories</span></div>
      ${barRows(byCat)}
    </div>

    ${
      burners.length > 0
        ? `<div class="cw-card">
            <div class="cw-card-title"><span>Top Hour-Burner Tickets (${burners.length})</span><span class="cw-subtitle">Click row for notes</span></div>
            ${filterBarHtml('Filter hour burners…')}
            <div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('ID', 'id')}${sortTh('Summary', 'summary')}${sortTh('Company', 'company')}${sortTh('Category', 'category')}${sortTh('Hours', 'actualHours', true)}${sortTh('Budget', 'budgetHours', true)}</tr></thead>
              <tbody>
                ${burners
                  .slice(0, 25)
                  .map(
                    (t: any) => `<tr class="clickable" data-inspect-ticket="${esc(t.id)}">
                    <td class="cw-mono">#${esc(t.id)}</td>
                    <td>${esc(t.summary)}</td>
                    <td>${esc(t.company)}</td>
                    <td>${esc(t.category)}</td>
                    <td class="cw-num">${t.overBudget ? `<span class="cw-badge cw-badge-danger">${fmtNum(t.actualHours, 'h')}</span>` : fmtNum(t.actualHours, 'h')}</td>
                    <td class="cw-num">${fmtNum(t.budgetHours, 'h')}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>
          </div>`
        : ''
    }
  `;
}

function renderTimeSummary(d: Record<string, any>): string {
  const t = d.totals ?? {};
  const byDay = Array.isArray(d.byDay) ? d.byDay : [];
  const maxDay = Math.max(...byDay.map((x: any) => x.actualHours ?? 0), 1);
  const byCompany = (d.byCompany ?? []).slice(0, 10).map((c: any) => ({
    label: c.name,
    value: c.actualHours,
    display: `${fmtNum(c.actualHours, 'h')}`,
  }));
  const byMember = filterAndSortRows(d.byMember ?? [], ['identifier', 'name']);

  return `
    <div class="cw-gauges">
      ${svgGauge(t.billablePercent, 'Billable Ratio', `${fmtNum(t.billableHours, 'h')} billable of ${fmtNum(t.actualHours, 'h')}`, (t.billablePercent ?? 0) >= 75 ? 'success' : 'warn')}
      ${
        t.utilizationPercent != null
          ? svgGauge(t.utilizationPercent, 'Capacity Utilization', `${fmtNum(t.actualHours, 'h')} / ${fmtNum(t.expectedCapacityHours, 'h')} cap`, t.utilizationPercent >= 75 ? 'success' : 'warn')
          : ''
      }
    </div>
    <div class="cw-kpi-grid">
      ${kpiCard('Total Hours', fmtNum(t.actualHours, 'h'), { sub: `${fmtNum(t.entryCount)} entries`, tone: 'info' })}
      ${kpiCard('Billable Hours', fmtNum(t.billableHours, 'h'), { sub: t.billablePercent != null ? `${t.billablePercent}% of total` : undefined, tone: 'success' })}
      ${kpiCard('Do Not Bill / No Charge', `${fmtNum(t.doNotBillHours, 'h')} / ${fmtNum(t.noChargeHours, 'h')}`)}
      ${
        t.utilizationPercent != null
          ? kpiCard('Capacity Utilization', `${t.utilizationPercent}%`, {
              sub: `Cap: ${fmtNum(t.expectedCapacityHours, 'h')} (${d.dateRange?.businessDays ?? 0}d)`,
              tone: t.utilizationPercent >= 75 ? 'success' : 'warn',
            })
          : kpiCard('Hours Billed', fmtNum(t.hoursBilled, 'h'))
      }
    </div>

    <div class="cw-grid-2">
      <div class="cw-card">
        <div class="cw-card-title"><span>Daily Logged Hours</span></div>
        ${
          byDay.length === 0
            ? '<div class="cw-empty">No time entries in range.</div>'
            : `<div class="cw-day-bars">
                ${byDay
                  .slice(-14)
                  .map((day: any) => {
                    const hPct = Math.max(4, Math.round(((day.actualHours ?? 0) / maxDay) * 85));
                    return `<div class="cw-day-col" title="${esc(day.date)}: ${fmtNum(day.actualHours, 'h')}">
                      <div class="cw-day-num">${fmtNum(day.actualHours)}</div>
                      <div class="cw-day-bar" style="height:${hPct}px"></div>
                      <div class="cw-day-lbl">${esc(String(day.date).slice(5))}</div>
                    </div>`;
                  })
                  .join('')}
              </div>`
        }
      </div>
      <div class="cw-card">
        <div class="cw-card-title"><span>Top Companies by Hours</span></div>
        ${barRows(byCompany)}
      </div>
    </div>

    ${
      byMember.length > 0
        ? `<div class="cw-card">
            <div class="cw-card-title"><span>Breakdown by Member (${byMember.length})</span></div>
            ${filterBarHtml('Filter members…')}
            <div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Member', 'identifier')}${sortTh('Actual', 'actualHours', true)}${sortTh('Billable', 'billableHours', true)}${sortTh('Billable %', 'billablePercent', true)}${sortTh('Util %', 'utilizationPercent', true)}${sortTh('Entries', 'entryCount', true)}</tr></thead>
              <tbody>
                ${byMember
                  .slice(0, 35)
                  .map(
                    (m: any) => `<tr>
                    <td><strong>${esc(m.identifier)}</strong> ${m.name ? `<span class="cw-subtitle">${esc(m.name)}</span>` : ''}</td>
                    <td class="cw-num">${fmtNum(m.actualHours, 'h')}</td>
                    <td class="cw-num">${fmtNum(m.billableHours, 'h')}</td>
                    <td class="cw-num">${m.billablePercent != null ? `${m.billablePercent}%` : '—'}</td>
                    <td class="cw-num">${m.utilizationPercent != null ? `${m.utilizationPercent}%` : '—'}</td>
                    <td class="cw-num">${fmtNum(m.entryCount)}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>
          </div>`
        : ''
    }
  `;
}

function renderTimeEntryAudit(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const byMem = (d.byMemberIssueCount ?? []).slice(0, 10).map((x: any) => ({
    label: x.member,
    value: x.issueCount,
    tone: x.issueCount >= 10 ? 'danger' : 'warn',
  }));
  const shortNotes = filterAndSortRows(d.missingOrShortNotes ?? [], ['member', 'company', 'notesPreview', 'status']);
  const overlaps = d.overlaps ?? [];

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Entries Scanned', fmtNum(s.entriesScanned), { tone: 'info' })}
      ${kpiCard('Blank / Short Notes', fmtNum(s.missingOrShortNotesCount), { tone: (s.missingOrShortNotesCount ?? 0) > 0 ? 'warn' : 'success' })}
      ${kpiCard('Overlapping Pairs', fmtNum(s.overlappingPairsCount), { tone: (s.overlappingPairsCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Deducted Hours', fmtNum(s.deductedHoursCount), { tone: (s.deductedHoursCount ?? 0) > 0 ? 'warn' : 'success' })}
      ${kpiCard('Stale Unapproved', fmtNum(s.staleUnapprovedCount), { tone: (s.staleUnapprovedCount ?? 0) > 0 ? 'danger' : 'success' })}
    </div>

    <div class="cw-grid-2">
      <div class="cw-card">
        <div class="cw-card-title"><span>Flags by Technician</span></div>
        ${barRows(byMem)}
      </div>
      <div class="cw-card">
        <div class="cw-card-title"><span>Overlapping Time Blocks (${overlaps.length})</span></div>
        ${
          overlaps.length === 0
            ? '<div class="cw-empty">No overlapping entries detected.</div>'
            : `<div class="cw-table-wrap"><table class="cw-table">
                <thead><tr><th>Member</th><th class="cw-num">Overlap</th><th>Entry A / Entry B</th></tr></thead>
                <tbody>
                  ${overlaps
                    .slice(0, 15)
                    .map(
                      (o: any) => `<tr>
                      <td><strong>${esc(o.member)}</strong></td>
                      <td class="cw-num"><span class="cw-badge cw-badge-danger">${fmtNum(o.overlapMinutes, 'm')}</span></td>
                      <td class="cw-mono">#${esc(o.entryA?.id)} &amp; #${esc(o.entryB?.id)}</td>
                    </tr>`
                    )
                    .join('')}
                </tbody>
              </table></div>`
        }
      </div>
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Short / Blank Notes Sample (${shortNotes.length})</span></div>
      ${filterBarHtml('Filter by member, company, note…')}
      ${
        shortNotes.length === 0
          ? '<div class="cw-empty">All scanned entries have complete notes.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Member', 'member')}${sortTh('Company', 'company')}${sortTh('Date', 'timeStart')}${sortTh('Hours', 'actualHours', true)}<th>Notes Preview</th></tr></thead>
              <tbody>
                ${shortNotes
                  .slice(0, 25)
                  .map(
                    (e: any) => `<tr>
                    <td><strong>${esc(e.member)}</strong></td>
                    <td>${esc(e.company)}</td>
                    <td class="cw-mono">${fmtDate(e.timeStart)}</td>
                    <td class="cw-num">${fmtNum(e.actualHours, 'h')}</td>
                    <td>${esc(e.notesPreview)}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderBillingWip(d: Record<string, any>): string {
  const ut = d.unbilledBillableTime ?? {};
  const ue = d.unbilledBillableExpenses ?? {};
  const ui = d.unpostedInvoices ?? {};
  const uex = d.unpostedExpenses ?? {};
  const byComp = filterAndSortRows(ut.byCompany ?? [], ['company']);

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Unbilled Billable Time', fmtMoney(ut.estimatedAmount), { sub: `${fmtNum(ut.totalActualHours, 'h')} (${fmtNum(ut.entryCount)} entries)`, tone: 'info' })}
      ${kpiCard('Unbilled Expenses', fmtMoney(ue.totalBillAmount), { sub: `${fmtNum(ue.entryCount)} entries`, tone: 'warn' })}
      ${kpiCard('Unposted Invoices', ui.error ? 'No Access' : fmtMoney(ui.totalAmount), { sub: ui.count != null ? `${ui.count} invoices` : undefined, tone: (ui.count ?? 0) > 0 ? 'warn' : 'success' })}
      ${kpiCard('Unposted Expenses', uex.error ? 'No Access' : fmtMoney(uex.totalAmount), { sub: uex.count != null ? `${uex.count} items` : undefined })}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Unbilled Billable Time by Company (${byComp.length})</span></div>
      ${filterBarHtml('Filter companies…')}
      ${
        byComp.length === 0
          ? '<div class="cw-empty">No unbilled billable time found.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Company', 'company')}${sortTh('Hours', 'hours', true)}${sortTh('Est. Revenue', 'estimatedAmount', true)}${sortTh('Entries', 'entries', true)}</tr></thead>
              <tbody>
                ${byComp
                  .map(
                    (c: any) => `<tr>
                    <td><strong>${esc(c.company)}</strong></td>
                    <td class="cw-num">${fmtNum(c.hours, 'h')}</td>
                    <td class="cw-num"><strong>${fmtMoney(c.estimatedAmount)}</strong></td>
                    <td class="cw-num">${fmtNum(c.entries)}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderTeamAvailability(d: Record<string, any>): string {
  const members = filterAndSortRows(d.members ?? [], ['identifier', 'name', 'department']);
  const totalFree = members.reduce((s: number, m: any) => s + (m.availableHours ?? 0), 0);
  const overbooked = members.filter((m: any) => m.overbooked).length;

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Team Members', fmtNum(d.memberCount), { sub: `${d.dateRange?.businessDays ?? 0} business days`, tone: 'info' })}
      ${kpiCard('Total Free Capacity', fmtNum(totalFree, 'h'), { tone: 'success' })}
      ${kpiCard('Overbooked Staff', fmtNum(overbooked), { tone: overbooked > 0 ? 'danger' : 'success' })}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Dispatch Bandwidth (${esc(d.dateRange?.dateFrom ?? '')} → ${esc(d.dateRange?.dateTo ?? '')})</span></div>
      ${filterBarHtml('Filter staff or department…')}
      <div class="cw-table-wrap"><table class="cw-table">
        <thead><tr>${sortTh('Member', 'identifier')}${sortTh('Dept', 'department')}${sortTh('Capacity', 'totalCapacityHours', true)}${sortTh('Scheduled', 'scheduledHours', true)}${sortTh('Available', 'availableHours', true)}${sortTh('Booked %', 'scheduledPercent', true)}</tr></thead>
        <tbody>
          ${members
            .slice(0, 40)
            .map((m: any) => {
              const badge = m.overbooked
                ? 'cw-badge-danger'
                : (m.availableHours ?? 0) >= 8
                  ? 'cw-badge-success'
                  : 'cw-badge-warn';
              return `<tr>
                <td><strong>${esc(m.identifier)}</strong> ${m.name ? `<span class="cw-subtitle">${esc(m.name)}</span>` : ''}</td>
                <td>${esc(m.department ?? '—')}</td>
                <td class="cw-num">${fmtNum(m.totalCapacityHours, 'h')}</td>
                <td class="cw-num">${fmtNum(m.scheduledHours, 'h')}</td>
                <td class="cw-num"><span class="cw-badge ${badge}">${fmtNum(m.availableHours, 'h')}</span></td>
                <td class="cw-num">${m.scheduledPercent != null ? `${esc(m.scheduledPercent)}%` : '—'}</td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table></div>
    </div>
  `;
}

function renderSurveyResults(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const feedback = filterAndSortRows(d.recentFeedback ?? [], ['company', 'contact', 'feedback', 'surveyName']);
  const surveys = (d.surveys ?? []).map((x: any) => ({
    label: x.name ?? `Survey #${x.id}`,
    value: x.responseCount ?? 0,
    display: `${x.responseCount ?? 0} (avg ${fmtNum(x.avgPoints)})`,
  }));

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Responses', fmtNum(s.totalResponses), { sub: `${fmtNum(s.surveysChecked)} surveys`, tone: 'info' })}
      ${kpiCard('Avg Score', fmtNum(s.avgPoints), { sub: `Median: ${fmtNum(s.medianPoints)}`, tone: 'success' })}
      ${kpiCard('Contact-Me Requests', fmtNum(s.contactMeRequestedCount), { tone: (s.contactMeRequestedCount ?? 0) > 0 ? 'warn' : 'success' })}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Responses by Survey</span></div>
      ${barRows(surveys)}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Recent Client Feedback (${feedback.length})</span></div>
      ${filterBarHtml('Filter feedback or company…')}
      ${
        feedback.length === 0
          ? '<div class="cw-empty">No written client comments found.</div>'
          : feedback
              .slice(0, 20)
              .map(
                (f: any) => `<div class="cw-note">
                  <div class="cw-note-meta">
                    <span><strong>${esc(f.company || 'Client')}</strong> ${f.contact ? `· ${esc(f.contact)}` : ''} ${f.ticketId ? `· Ticket #${esc(f.ticketId)}` : ''}</span>
                    <span class="cw-badge cw-badge-info">${fmtNum(f.totalPoints)} pts</span>
                  </div>
                  <div>${esc(f.feedback)}</div>
                </div>`
              )
              .join('')
      }
    </div>
  `;
}

function renderTimesheetAudit(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const missing = d.missingTimesheets ?? [];
  const flagged = filterAndSortRows(
    [
      ...(d.rejected ?? []).map((x: any) => ({ ...x, _bucket: 'Rejected', _tone: 'danger', _member: x.member?.identifier ?? x.member?.name ?? '' })),
      ...(d.stillOpen ?? []).map((x: any) => ({ ...x, _bucket: 'Open', _tone: 'warn', _member: x.member?.identifier ?? x.member?.name ?? '' })),
      ...(d.pendingApproval ?? []).map((x: any) => ({ ...x, _bucket: 'Pending', _tone: 'info', _member: x.member?.identifier ?? x.member?.name ?? '' })),
    ],
    ['_member', 'status', '_bucket']
  );

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Missing Sheets', fmtNum(s.missingTimesheetCount), { tone: s.missingTimesheetCount > 0 ? 'danger' : 'success' })}
      ${kpiCard('Rejected', fmtNum(s.rejectedCount), { tone: s.rejectedCount > 0 ? 'danger' : 'success' })}
      ${kpiCard('Still Open', fmtNum(s.openCount), { tone: s.openCount > 0 ? 'warn' : 'success' })}
      ${kpiCard('Pending Approval', fmtNum(s.pendingApprovalCount), { tone: 'info' })}
      ${kpiCard('Total Hours', fmtNum(s.totalHours, 'h'), { sub: `${fmtNum(s.totalSheets)} sheets` })}
    </div>

    ${
      missing.length > 0
        ? `<div class="cw-card">
            <div class="cw-card-title"><span>Members Missing Timesheets (${missing.length})</span></div>
            <div class="cw-actions">
              ${missing
                .map(
                  (m: any) =>
                    `<span class="cw-badge cw-badge-danger">${esc(m.identifier)} (${esc(m.name || m.department || 'required')})</span>`
                )
                .join('')}
            </div>
          </div>`
        : ''
    }

    <div class="cw-card">
      <div class="cw-card-title"><span>Flagged Timesheets (${flagged.length})</span></div>
      ${filterBarHtml('Filter by member or status…')}
      ${
        flagged.length === 0
          ? '<div class="cw-empty">All timesheets are approved or billed.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Member', '_member')}<th>Period</th>${sortTh('Dates', 'dateStart')}${sortTh('Status', 'status')}${sortTh('Hours', 'hours', true)}</tr></thead>
              <tbody>
                ${flagged
                  .slice(0, 40)
                  .map(
                    (sh: any) => `<tr>
                    <td><strong>${esc(sh._member || '—')}</strong></td>
                    <td class="cw-mono">${esc(sh.year ?? '')} P${esc(sh.period ?? '')}</td>
                    <td class="cw-mono">${fmtDate(sh.dateStart)} → ${fmtDate(sh.dateEnd)}</td>
                    <td><span class="cw-badge cw-badge-${sh._tone}">${esc(sh.status)}</span></td>
                    <td class="cw-num">${fmtNum(sh.hours, 'h')}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderCompanyOverview(d: Record<string, any>): string {
  const c = d.company ?? {};
  const ag = d.agreements ?? {};
  const mrr = ag.totalMonthlyRecurringRevenue ?? ag.totalBillAmount;
  const tickets = d.serviceTickets?.recentOpen ?? [];
  const inv = d.invoices ?? {};
  const projects = d.activeProjects?.items ?? [];

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Active Agreements', fmtNum(ag.count), { sub: mrr != null ? `${fmtMoney(mrr)}/mo MRR` : undefined, tone: 'info' })}
      ${kpiCard('Open Service Tickets', fmtNum(d.serviceTickets?.openCount), { tone: (d.serviceTickets?.openCount ?? 0) > 10 ? 'warn' : 'success' })}
      ${kpiCard('Active Projects', fmtNum(d.activeProjects?.count))}
      ${kpiCard('Unpaid AR Balance', inv.error ? 'No Access' : fmtMoney(inv.unpaidBalance), { sub: inv.unpaidCount != null ? `${inv.unpaidCount} unpaid inv` : undefined, tone: (inv.unpaidBalance ?? 0) > 0 ? 'warn' : 'success' })}
      ${kpiCard('Active Configs', fmtNum(d.activeConfigurationsCount))}
    </div>

    <div class="cw-grid-2">
      <div class="cw-card">
        <div class="cw-card-title"><span>Active Agreements</span><span class="cw-subtitle">Click to inspect additions</span></div>
        ${
          Array.isArray(ag.items) && ag.items.length > 0
            ? `<div class="cw-table-wrap"><table class="cw-table">
                <thead><tr><th>Agreement</th><th>Type</th><th class="cw-num">MRR</th></tr></thead>
                <tbody>
                  ${ag.items
                    .map(
                      (a: any) => `<tr class="clickable" data-inspect-agreement="${esc(a.id)}">
                      <td><strong>${esc(a.name)}</strong></td>
                      <td>${esc(a.type?.name ?? '—')}</td>
                      <td class="cw-num">${fmtMoney(a.totalMonthlyRecurring ?? a.billAmount)}</td>
                    </tr>`
                    )
                    .join('')}
                </tbody>
              </table></div>`
            : '<div class="cw-empty">No active agreements</div>'
        }
      </div>

      <div class="cw-card">
        <div class="cw-card-title"><span>Active Projects (${projects.length})</span></div>
        ${
          projects.length > 0
            ? `<div class="cw-table-wrap"><table class="cw-table">
                <thead><tr><th>Project</th><th>Status</th><th class="cw-num">Hours</th></tr></thead>
                <tbody>
                  ${projects
                    .map(
                      (p: any) => `<tr class="clickable" data-open-project="${esc(p.id)}">
                      <td>#${esc(p.id)} <strong>${esc(p.name)}</strong></td>
                      <td>${esc(p.status?.name ?? '—')}</td>
                      <td class="cw-num">${fmtNum(p.actualHours)} / ${fmtNum(p.budgetHours)}h</td>
                    </tr>`
                    )
                    .join('')}
                </tbody>
              </table></div>`
            : '<div class="cw-empty">No active projects</div>'
        }
      </div>
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Recent Open Service Tickets (${Array.isArray(tickets) ? tickets.length : 0})</span><span class="cw-subtitle">Click row for notes</span></div>
      ${
        Array.isArray(tickets) && tickets.length > 0
          ? `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr><th>ID</th><th>Summary</th><th>Board</th><th>Status</th><th>Owner</th></tr></thead>
              <tbody>
                ${tickets
                  .map(
                    (t: any) => `<tr class="clickable" data-inspect-ticket="${esc(t.id)}">
                    <td class="cw-mono">#${esc(t.id)}</td>
                    <td>${esc(t.summary)}</td>
                    <td>${esc(t.board?.name ?? '—')}</td>
                    <td>${esc(t.status?.name ?? '—')}</td>
                    <td>${esc(t.owner?.identifier ?? 'Unassigned')}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
          : `<div class="cw-empty">${c.name ? 'No open tickets' : 'No ticket data'}</div>`
      }
    </div>
  `;
}

function renderAgreementProfitability(d: Record<string, any>): string {
  const r = d.revenue ?? {};
  const c = d.costs ?? {};
  const p = d.profitability ?? {};
  const margin = typeof p.grossMarginPercent === 'number' ? p.grossMarginPercent : 0;
  const marginTone = margin >= 45 ? 'success' : margin >= 20 ? 'warn' : 'danger';

  return `
    <div class="cw-gauges">
      ${svgGauge(p.grossMarginPercent, 'Gross Margin', `${fmtMoney(p.grossProfit)} profit on ${fmtMoney(r.estimatedPeriodRevenue)}`, marginTone)}
    </div>
    <div class="cw-kpi-grid">
      ${kpiCard('Monthly Recurring Rev', fmtMoney(r.monthlyRecurringRevenue), { sub: `Period est: ${fmtMoney(r.estimatedPeriodRevenue)}`, tone: 'info' })}
      ${kpiCard('Effective Hourly Rate', fmtMoney(p.effectiveHourlyRate), { sub: p.netEffectiveHourlyRate != null ? `Net EHR: ${fmtMoney(p.netEffectiveHourlyRate)}` : undefined })}
      ${kpiCard('Gross Profit', fmtMoney(p.grossProfit), { tone: marginTone })}
      ${kpiCard('Gross Margin', p.grossMarginPercent != null ? `${p.grossMarginPercent}%` : '—', { tone: marginTone })}
      ${kpiCard('Total Hours', fmtNum(p.totalHours, 'h'), { sub: `Labor cost: ${fmtMoney(c.laborCost)}` })}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Revenue vs. Costs Breakdown</span></div>
      ${barRows(
        [
          { label: 'Period Revenue', value: r.estimatedPeriodRevenue ?? 0, display: fmtMoney(r.estimatedPeriodRevenue), tone: 'info' },
          { label: 'Additions Cost', value: c.estimatedPeriodAdditionsCost ?? 0, display: fmtMoney(c.estimatedPeriodAdditionsCost), tone: 'warn' },
          { label: 'Labor Cost', value: c.laborCost ?? 0, display: fmtMoney(c.laborCost), tone: 'warn' },
          { label: 'Expense Cost', value: c.expenseCost ?? 0, display: fmtMoney(c.expenseCost), tone: 'warn' },
          { label: 'Gross Profit', value: Math.max(0, p.grossProfit ?? 0), display: fmtMoney(p.grossProfit), tone: marginTone },
        ],
        Math.max(r.estimatedPeriodRevenue ?? 1, c.totalPeriodCosts ?? 1)
      )}
    </div>

    ${
      Array.isArray(d.byMember) && d.byMember.length > 0
        ? `<div class="cw-card">
            <div class="cw-card-title"><span>Labor Breakdown by Member</span></div>
            <div class="cw-table-wrap"><table class="cw-table">
              <thead><tr><th>Member</th><th class="cw-num">Hours</th><th class="cw-num">Labor Cost</th><th class="cw-num">Entries</th></tr></thead>
              <tbody>
                ${d.byMember
                  .map(
                    (m: any) => `<tr>
                    <td><strong>${esc(m.identifier)}</strong></td>
                    <td class="cw-num">${fmtNum(m.hours, 'h')}</td>
                    <td class="cw-num">${fmtMoney(m.laborCost)}</td>
                    <td class="cw-num">${fmtNum(m.entries)}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>
          </div>`
        : ''
    }
  `;
}

function renderProjectOverview(d: Record<string, any>): string {
  const h = d.hoursHealth ?? {};
  const tk = d.tickets ?? {};
  const ph = d.phases ?? {};
  const burnTone = h.overBudget ? 'danger' : (h.burnPercent ?? 0) > 85 ? 'warn' : 'success';

  return `
    <div class="cw-gauges">
      ${svgGauge(h.burnPercent, 'Budget Hours Burn', `${fmtNum(h.actualHours)} / ${fmtNum(h.budgetHours || h.estimatedHours)}h`, burnTone)}
      ${svgGauge(tk.completionPercent, 'Ticket Completion', `${fmtNum(tk.closedTickets)} closed / ${fmtNum(tk.openTickets)} open`, 'info')}
    </div>
    <div class="cw-kpi-grid">
      ${kpiCard('Hours Burn', h.burnPercent != null ? `${h.burnPercent}%` : '—', { sub: `${fmtNum(h.actualHours)} / ${fmtNum(h.budgetHours || h.estimatedHours)}h`, tone: burnTone })}
      ${kpiCard('Ticket Completion', tk.completionPercent != null ? `${tk.completionPercent}%` : '—', { sub: `${fmtNum(tk.closedTickets)} closed / ${fmtNum(tk.openTickets)} open`, tone: 'info' })}
      ${kpiCard('Overdue Phases', fmtNum(ph.overduePhaseCount), { sub: `${fmtNum(ph.totalPhases)} total phases`, tone: (ph.overduePhaseCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Remaining Hours', fmtNum(h.remainingHours, 'h'), { tone: h.overBudget ? 'danger' : 'success' })}
    </div>

    ${
      Array.isArray(ph.items) && ph.items.length > 0
        ? `<div class="cw-card">
            <div class="cw-card-title"><span>Project Phases (${ph.items.length})</span></div>
            <div class="cw-table-wrap"><table class="cw-table">
              <thead><tr><th>WBS</th><th>Phase</th><th>Status</th><th>Deadline</th><th class="cw-num">Actual / Budget</th></tr></thead>
              <tbody>
                ${ph.items
                  .map(
                    (p: any) => `<tr>
                    <td class="cw-mono">${esc(p.wbsCode ?? '')}</td>
                    <td>${esc(p.description)}</td>
                    <td>${esc(p.status?.name ?? '—')}</td>
                    <td class="cw-mono">${fmtDate(p.deadlineDate)}</td>
                    <td class="cw-num">${fmtNum(p.actualHours)} / ${fmtNum(p.budgetHours)}h</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>
          </div>`
        : ''
    }
  `;
}

function renderSlaPerformance(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const compTone =
    (s.slaCompliancePercent ?? 100) >= 95
      ? 'success'
      : (s.slaCompliancePercent ?? 100) >= 85
        ? 'warn'
        : 'danger';

  const byPrio = (d.byPriority ?? []).map((p: any) => ({
    label: `${p.name} (${p.total})`,
    value: p.compliancePercent ?? 0,
    display: p.compliancePercent != null ? `${p.compliancePercent}%` : '—',
    tone: (p.compliancePercent ?? 100) >= 95 ? 'success' : (p.compliancePercent ?? 100) >= 85 ? 'warn' : 'danger',
  }));

  const breached = filterAndSortRows(d.breachedTickets ?? [], ['id', 'summary', 'company', 'priority', 'owner']);

  return `
    <div class="cw-gauges">
      ${svgGauge(s.slaCompliancePercent, 'SLA Compliance', `${fmtNum(s.inSlaCount)} met / ${fmtNum(s.breachedCount)} breached`, compTone)}
    </div>
    <div class="cw-kpi-grid">
      ${kpiCard('SLA Compliance', s.slaCompliancePercent != null ? `${s.slaCompliancePercent}%` : '—', { sub: `${fmtNum(s.inSlaCount)} met / ${fmtNum(s.breachedCount)} breached`, tone: compTone })}
      ${kpiCard('Tickets Analyzed', fmtNum(s.totalTickets), { sub: `${fmtNum(s.closedCount)} closed / ${fmtNum(s.openCount)} open`, tone: 'info' })}
      ${kpiCard('Avg Respond', fmtNum(s.avgRespondMinutes, 'm'), { sub: `Median: ${fmtNum(s.medianRespondMinutes, 'm')}` })}
      ${kpiCard('Avg Resolve', fmtNum(s.avgResolveMinutes, 'm'), { sub: `Median: ${fmtNum(s.medianResolveMinutes, 'm')}` })}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>SLA Compliance by Priority</span></div>
      ${barRows(byPrio, 100)}
    </div>

    ${
      breached.length > 0
        ? `<div class="cw-card">
            <div class="cw-card-title"><span>Breached Tickets (${breached.length})</span><span class="cw-subtitle">Click row to inspect</span></div>
            ${filterBarHtml('Filter breached tickets…')}
            <div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('ID', 'id')}${sortTh('Summary', 'summary')}${sortTh('Company', 'company')}${sortTh('Priority', 'priority')}${sortTh('Owner', 'owner')}${sortTh('Resolve (m)', 'resolveMinutes', true)}</tr></thead>
              <tbody>
                ${breached
                  .map(
                    (t: any) => `<tr class="clickable" data-inspect-ticket="${esc(t.id)}">
                    <td class="cw-mono">#${esc(t.id)}</td>
                    <td>${esc(t.summary)}</td>
                    <td>${esc(t.company)}</td>
                    <td>${esc(t.priority)}</td>
                    <td>${esc(t.owner)}</td>
                    <td class="cw-num">${fmtNum(t.resolveMinutes)}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>
          </div>`
        : ''
    }
  `;
}

function renderRenewalRadar(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const badgeFor = (bucket: string) =>
    bucket === 'expired'
      ? 'cw-badge-danger'
      : bucket === 'urgent_30d'
        ? 'cw-badge-warn'
        : 'cw-badge-info';

  const agreements = filterAndSortRows(Array.isArray(d.agreements) ? d.agreements : [], ['name', 'company', 'bucket']);
  const configs = Array.isArray(d.configurations) ? d.configurations : [];

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Expiring Agreements', fmtNum(s.expiringAgreementsCount), { sub: `${fmtMoney(s.atRiskAgreementRevenue)}/mo at-risk MRR`, tone: s.expiringAgreementsCount > 0 ? 'warn' : 'success' })}
      ${kpiCard('Expiring Warranties', fmtNum(s.expiringWarrantiesCount), { tone: 'info' })}
      ${kpiCard('Project Deadlines', fmtNum(s.upcomingProjectDeadlinesCount))}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Agreements Approaching End Date (${agreements.length})</span><span class="cw-subtitle">Click row for additions</span></div>
      ${filterBarHtml('Filter agreements or company…')}
      ${
        agreements.length === 0
          ? '<div class="cw-empty">No agreements expiring in this window.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Agreement', 'name')}${sortTh('Company', 'company')}${sortTh('End Date', 'endDate')}${sortTh('Days', 'daysRemaining', true)}${sortTh('MRR', 'monthlyRecurringRevenue', true)}</tr></thead>
              <tbody>
                ${agreements
                  .slice(0, 35)
                  .map(
                    (a: any) => `<tr class="clickable" data-inspect-agreement="${esc(a.id)}">
                    <td><strong>${esc(a.name)}</strong></td>
                    <td>${esc(a.company)}</td>
                    <td class="cw-mono">${fmtDate(a.endDate)}</td>
                    <td class="cw-num"><span class="cw-badge ${badgeFor(a.bucket)}">${a.daysRemaining < 0 ? `${Math.abs(a.daysRemaining)}d overdue` : `${a.daysRemaining}d left`}</span></td>
                    <td class="cw-num">${fmtMoney(a.monthlyRecurringRevenue ?? a.billAmount)}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>

    ${
      configs.length > 0
        ? `<div class="cw-card">
            <div class="cw-card-title"><span>Expiring Hardware / License Warranties (${configs.length})</span></div>
            <div class="cw-table-wrap"><table class="cw-table">
              <thead><tr><th>Asset</th><th>Company</th><th>Type</th><th>Serial</th><th>Expires</th></tr></thead>
              <tbody>
                ${configs
                  .slice(0, 25)
                  .map(
                    (c: any) => `<tr>
                    <td><strong>${esc(c.name)}</strong></td>
                    <td>${esc(c.company)}</td>
                    <td>${esc(c.type)}</td>
                    <td class="cw-mono">${esc(c.serialNumber ?? '—')}</td>
                    <td><span class="cw-badge ${badgeFor(c.bucket)}">${fmtDate(c.warrantyExpirationDate)}</span></td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>
          </div>`
        : ''
    }
  `;
}

function renderTechWorkload(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const techs = filterAndSortRows(Array.isArray(d.technicians) ? d.technicians : [], ['identifier', 'name', 'department']);

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Technicians', fmtNum(s.technicianCount), { tone: 'info' })}
      ${kpiCard('Open Tickets Analyzed', fmtNum(s.analyzedServiceTickets))}
      ${kpiCard('Unassigned Tickets', fmtNum(s.unassignedServiceTickets), { tone: (s.unassignedServiceTickets ?? 0) > 0 ? 'warn' : 'success' })}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Technician Load Distribution (${esc(d.window?.dateFrom ?? '')} → ${esc(d.window?.dateTo ?? '')})</span></div>
      ${filterBarHtml('Filter technicians or department…')}
      <div class="cw-table-wrap"><table class="cw-table">
        <thead><tr>${sortTh('Technician', 'identifier')}${sortTh('Dept', 'department')}${sortTh('Open Svc', 'openServiceTickets', true)}${sortTh('SLA Breach', 'slaBreachedTickets', true)}${sortTh('Scheduled', 'scheduledHours', true)}${sortTh('Logged', 'loggedHours', true)}${sortTh('Load', 'loadScore', true)}</tr></thead>
        <tbody>
          ${techs
            .slice(0, 40)
            .map(
              (t: any) => `<tr>
              <td><strong>${esc(t.identifier)}</strong> ${t.name ? `<span class="cw-subtitle">${esc(t.name)}</span>` : ''}</td>
              <td>${esc(t.department ?? '—')}</td>
              <td class="cw-num">${fmtNum(t.openServiceTickets)} ${t.openProjectTickets ? `(+${esc(t.openProjectTickets)}p)` : ''}</td>
              <td class="cw-num">${t.slaBreachedTickets > 0 ? `<span class="cw-badge cw-badge-danger">${esc(t.slaBreachedTickets)}</span>` : '0'}</td>
              <td class="cw-num">${fmtNum(t.scheduledHours, 'h')} ${t.scheduledPercent != null ? `(${esc(t.scheduledPercent)}%)` : ''}</td>
              <td class="cw-num">${fmtNum(t.loggedHours, 'h')}</td>
              <td class="cw-num"><strong>${fmtNum(t.loadScore)}</strong></td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table></div>
    </div>
  `;
}

function renderClientRiskRadar(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const accounts = filterAndSortRows(Array.isArray(d.accounts) ? d.accounts : [], ['companyName', 'riskLevel', 'riskFactors']);

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Companies Evaluated', fmtNum(s.companiesEvaluated), { tone: 'info' })}
      ${kpiCard('High Risk Accounts', fmtNum(s.highRiskCount), { tone: s.highRiskCount > 0 ? 'danger' : 'success' })}
      ${kpiCard('Medium Risk Accounts', fmtNum(s.mediumRiskCount), { tone: s.mediumRiskCount > 0 ? 'warn' : 'success' })}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Highest-Risk Accounts</span><span class="cw-subtitle">Click a row to open Company 360°</span></div>
      ${filterBarHtml('Filter accounts or risk signals…')}
      <div class="cw-table-wrap"><table class="cw-table">
        <thead><tr>${sortTh('Company', 'companyName')}${sortTh('Risk Score', 'riskScore', true)}${sortTh('Open', 'openTickets', true)}${sortTh('SLA', 'slaBreached', true)}${sortTh('Overdue AR', 'overdueBalance', true)}<th>Signals</th></tr></thead>
        <tbody>
          ${accounts
            .map((a: any) => {
              const tone =
                a.riskLevel === 'high' ? 'danger' : a.riskLevel === 'medium' ? 'warn' : 'neutral';
              return `<tr class="clickable" data-inspect-company-id="${esc(a.companyId ?? '')}" data-inspect-company-name="${esc(a.companyName)}">
                <td><strong>${esc(a.companyName)}</strong></td>
                <td class="cw-num"><span class="cw-badge cw-badge-${tone}">${esc(a.riskLevel)} (${fmtNum(a.riskScore)})</span></td>
                <td class="cw-num">${fmtNum(a.openTickets)}</td>
                <td class="cw-num">${fmtNum(a.slaBreached)}</td>
                <td class="cw-num">${fmtMoney(a.overdueBalance)}</td>
                <td>${esc((a.riskFactors ?? []).join(' · '))}</td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table></div>
    </div>
  `;
}

function renderComparePeriods(d: Record<string, any>): string {
  const c = d.comparison ?? {};
  const rows: Array<[string, any, string]> = [
    ['Tickets Created', c.ticketsCreated, ''],
    ['Tickets Closed', c.ticketsClosed, ''],
    ['SLA Compliance', c.slaCompliancePercent, '%'],
    ['Avg Resolve Time', c.avgResolveMinutes, 'm'],
    ['Total Hours Logged', c.totalHours, 'h'],
    ['Billable Hours', c.billableHours, 'h'],
    ['Billable %', c.billablePercent, '%'],
  ];

  return `
    <div class="cw-card">
      <div class="cw-card-title">
        <span>Period Comparison</span>
        <span class="cw-mono cw-subtitle">${esc(d.periods?.current?.from)}..${esc(d.periods?.current?.to)} vs ${esc(d.periods?.previous?.from)}..${esc(d.periods?.previous?.to)}</span>
      </div>
      <div class="cw-table-wrap"><table class="cw-table">
        <thead><tr><th>Metric</th><th class="cw-num">Current</th><th class="cw-num">Previous</th><th class="cw-num">Delta</th><th class="cw-num">% Change</th></tr></thead>
        <tbody>
          ${rows
            .filter(([, m]) => Boolean(m))
            .map(([label, m, unit]) => {
              const sign = m.delta > 0 ? '+' : '';
              return `<tr>
                <td><strong>${esc(label)}</strong></td>
                <td class="cw-num">${fmtNum(m.current, unit)}</td>
                <td class="cw-num">${fmtNum(m.baseline, unit)}</td>
                <td class="cw-num">${sign}${fmtNum(m.delta, unit)}</td>
                <td class="cw-num">${m.percentChange != null ? `${m.percentChange > 0 ? '+' : ''}${m.percentChange}%` : '—'}</td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table></div>
    </div>
  `;
}

function renderGlobalSearch(d: Record<string, any>): string {
  const res = d.results ?? {};
  const sections: Array<[string, string, (item: any) => string]> = [
    [
      'companies',
      'Companies',
      (x) =>
        `<tr class="clickable" data-inspect-company-id="${esc(x.id)}" data-inspect-company-name="${esc(x.name)}"><td class="cw-mono">#${esc(x.id)}</td><td><strong>${esc(x.name)}</strong></td><td>${esc(x.status?.name ?? '')}</td></tr>`,
    ],
    [
      'service_tickets',
      'Service Tickets',
      (x) =>
        `<tr class="clickable" data-inspect-ticket="${esc(x.id)}"><td class="cw-mono">#${esc(x.id)}</td><td>${esc(x.summary)}</td><td>${esc(x.company?.name ?? '')} · ${esc(x.status?.name ?? '')}</td></tr>`,
    ],
    [
      'projects',
      'Projects',
      (x) =>
        `<tr class="clickable" data-open-project="${esc(x.id)}"><td class="cw-mono">#${esc(x.id)}</td><td><strong>${esc(x.name)}</strong></td><td>${esc(x.company?.name ?? '')} · ${esc(x.status?.name ?? '')}</td></tr>`,
    ],
    [
      'configurations',
      'Configurations',
      (x) =>
        `<tr><td class="cw-mono">#${esc(x.id)}</td><td><strong>${esc(x.name)}</strong></td><td>${esc(x.company?.name ?? '')} · ${esc(x.serialNumber ?? x.ipAddress ?? '')}</td></tr>`,
    ],
    [
      'contacts',
      'Contacts',
      (x) =>
        `<tr><td class="cw-mono">#${esc(x.id)}</td><td>${esc(x.firstName)} ${esc(x.lastName)}</td><td>${esc(x.company?.name ?? '')}</td></tr>`,
    ],
  ];

  return `
    <div class="cw-card">
      <div class="cw-card-title"><span>Search results for "${esc(d.query)}" (${fmtNum(d.totalHits)} hits)</span></div>
      ${sections
        .map(([key, label, rowFn]) => {
          const items = Array.isArray(res[key]) ? res[key] : [];
          if (items.length === 0) return '';
          return `<h4 style="margin:10px 0 6px;font-size:12px;color:var(--cw-muted)">${label} (${items.length})</h4>
            <div class="cw-table-wrap"><table class="cw-table"><tbody>${items.map(rowFn).join('')}</tbody></table></div>`;
        })
        .join('') || '<div class="cw-empty">No matching ConnectWise records found.</div>'}
    </div>
  `;
}

function renderTicketAging(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const buckets = (d.byAgeBucket ?? []).map((b: any) => ({
    label: b.bucket,
    value: b.count,
    display: `${b.count} (${b.percent ?? 0}%)`,
    tone: b.bucket === '30d+' ? 'danger' : b.bucket === '15-30d' ? 'warn' : 'info',
  }));
  const waiting = d.customerUpdatedTickets ?? [];
  const oldest = filterAndSortRows(d.oldestTickets ?? [], ['id', 'summary', 'company', 'board', 'status', 'owner']);

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Open Tickets', fmtNum(s.totalOpenAnalyzed), { sub: `Avg ${fmtNum(s.avgAgeDays, 'd')} / Med ${fmtNum(s.medianAgeDays, 'd')}`, tone: 'info' })}
      ${kpiCard('Clients Waiting on Us', fmtNum(s.customerUpdatedCount), { tone: (s.customerUpdatedCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('30+ Days Old', fmtNum(s.over30DaysCount), { sub: `Oldest: ${fmtNum(s.oldestTicketDays, 'd')}`, tone: (s.over30DaysCount ?? 0) > 0 ? 'warn' : 'success' })}
      ${kpiCard('Over Budget / Zero Time', `${fmtNum(s.overBudgetCount)} / ${fmtNum(s.zeroTimeOver24hCount)}`, { tone: (s.overBudgetCount ?? 0) > 0 ? 'warn' : undefined })}
    </div>

    <div class="cw-grid-2">
      <div class="cw-card">
        <div class="cw-card-title"><span>Open Tickets by Age Bucket</span></div>
        ${barRows(buckets)}
      </div>
      <div class="cw-card">
        <div class="cw-card-title"><span>Clients Waiting on Us (${waiting.length})</span><span class="cw-subtitle">Click row for notes</span></div>
        ${
          waiting.length === 0
            ? '<div class="cw-empty">No open tickets flagged customerUpdatedFlag=true.</div>'
            : `<div class="cw-table-wrap"><table class="cw-table">
                <thead><tr><th>ID</th><th>Summary</th><th>Company</th><th class="cw-num">Age</th></tr></thead>
                <tbody>
                  ${waiting
                    .slice(0, 12)
                    .map(
                      (t: any) => `<tr class="clickable" data-inspect-ticket="${esc(t.id)}">
                      <td class="cw-mono">#${esc(t.id)}</td>
                      <td>${esc(t.summary)}</td>
                      <td>${esc(t.company)}</td>
                      <td class="cw-num">${fmtNum(t.ageDays, 'd')}</td>
                    </tr>`
                    )
                    .join('')}
                </tbody>
              </table></div>`
        }
      </div>
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Oldest Open Tickets (${oldest.length})</span><span class="cw-subtitle">Click row for notes</span></div>
      ${filterBarHtml('Filter oldest tickets…')}
      <div class="cw-table-wrap"><table class="cw-table">
        <thead><tr>${sortTh('ID', 'id')}${sortTh('Summary', 'summary')}${sortTh('Company', 'company')}${sortTh('Board', 'board')}${sortTh('Owner', 'owner')}${sortTh('Age (d)', 'ageDays', true)}${sortTh('Hours', 'actualHours', true)}</tr></thead>
        <tbody>
          ${oldest
            .slice(0, 30)
            .map(
              (t: any) => `<tr class="clickable" data-inspect-ticket="${esc(t.id)}">
              <td class="cw-mono">#${esc(t.id)}</td>
              <td>${esc(t.summary)} ${t.customerUpdatedFlag ? '<span class="cw-badge cw-badge-danger">Client Replied</span>' : ''}</td>
              <td>${esc(t.company)}</td>
              <td>${esc(t.board)}</td>
              <td>${esc(t.owner)}</td>
              <td class="cw-num"><strong>${fmtNum(t.ageDays, 'd')}</strong></td>
              <td class="cw-num">${fmtNum(t.actualHours, 'h')}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table></div>
    </div>
  `;
}

function renderArAging(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const overdueTone = (s.overduePercent ?? 0) >= 50 ? 'danger' : (s.overduePercent ?? 0) >= 25 ? 'warn' : 'success';
  const buckets = (d.buckets ?? []).map((b: any) => ({
    label: `${b.label} (${b.count})`,
    value: b.balance,
    display: fmtMoney(b.balance),
    tone: b.key === 'days_90_plus' ? 'danger' : b.key === 'days_61_90' || b.key === 'days_31_60' ? 'warn' : 'info',
  }));
  const companies = filterAndSortRows(d.byCompany ?? [], ['companyName']);

  return `
    <div class="cw-gauges">
      ${svgGauge(s.overduePercent, 'Overdue AR %', `${fmtMoney(s.totalOverdueBalance)} of ${fmtMoney(s.totalOpenBalance)}`, overdueTone)}
    </div>
    <div class="cw-kpi-grid">
      ${kpiCard('Total Open AR', fmtMoney(s.totalOpenBalance), { sub: `${fmtNum(s.unpaidInvoiceCount)} unpaid invoices`, tone: 'info' })}
      ${kpiCard('Total Overdue', fmtMoney(s.totalOverdueBalance), { sub: `${fmtNum(s.overdueInvoiceCount)} past-due`, tone: overdueTone })}
      ${kpiCard('90+ Days Past Due', fmtMoney(s.balance90Plus), { tone: (s.balance90Plus ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Companies w/ Balance', fmtNum(s.companiesWithBalance))}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Aging Buckets (as of ${esc(d.asOfDate)})</span></div>
      ${barRows(buckets)}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>AR Aging by Company (${companies.length})</span><span class="cw-subtitle">Click company for 360° view</span></div>
      ${filterBarHtml('Filter companies…')}
      <div class="cw-table-wrap"><table class="cw-table">
        <thead><tr>${sortTh('Company', 'companyName')}${sortTh('Current', 'current', true)}${sortTh('1-30d', 'd1_30', true)}${sortTh('31-60d', 'd31_60', true)}${sortTh('61-90d', 'd61_90', true)}${sortTh('90+d', 'd90Plus', true)}${sortTh('Total', 'totalBalance', true)}</tr></thead>
        <tbody>
          ${companies
            .slice(0, 35)
            .map(
              (c: any) => `<tr class="clickable" data-inspect-company-id="${esc(c.companyId ?? '')}" data-inspect-company-name="${esc(c.companyName)}">
              <td><strong>${esc(c.companyName)}</strong></td>
              <td class="cw-num">${fmtMoney(c.current)}</td>
              <td class="cw-num">${fmtMoney(c.d1_30)}</td>
              <td class="cw-num">${fmtMoney(c.d31_60)}</td>
              <td class="cw-num">${fmtMoney(c.d61_90)}</td>
              <td class="cw-num">${c.d90Plus > 0 ? `<span class="cw-badge cw-badge-danger">${fmtMoney(c.d90Plus)}</span>` : '$0'}</td>
              <td class="cw-num"><strong>${fmtMoney(c.totalBalance)}</strong></td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table></div>
    </div>
  `;
}

function renderSalesPipeline(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const stages = (d.byStage ?? []).slice(0, 10).map((x: any) => ({
    label: `${x.name} (${x.count})`,
    value: x.weightedRevenue || x.totalRevenue,
    display: `${fmtMoney(x.weightedRevenue)} wt / ${fmtMoney(x.totalRevenue)}`,
  }));
  const allMonths = Array.isArray(d.byCloseMonth) ? d.byCloseMonth : [];
  const activeMonths = allMonths.filter(
    (x: any) => (x.weightedRevenue ?? 0) > 0 || (x.totalRevenue ?? 0) > 0
  );
  const months = (activeMonths.length > 0 ? activeMonths.slice(-10) : allMonths.slice(-10)).map(
    (x: any) => ({
      label: `${x.name} (${x.count})`,
      value: x.weightedRevenue || x.totalRevenue,
      display: fmtMoney(x.weightedRevenue),
    })
  );
  const opps = filterAndSortRows(d.opportunities ?? [], ['name', 'company', 'stage', 'salesRep']);

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Weighted Pipeline', fmtMoney(s.weightedPipelineRevenue), { sub: `Unweighted: ${fmtMoney(s.totalPipelineRevenue)}`, tone: 'info' })}
      ${kpiCard('Recurring MRR Pipeline', fmtMoney(s.weightedRecurringRevenue), { sub: `Total MRR: ${fmtMoney(s.totalRecurringRevenue)}`, tone: 'success' })}
      ${kpiCard('Open Opportunities', fmtNum(s.openOpportunityCount), { sub: `Avg prob: ${fmtNum(s.avgProbability, '%')}` })}
      ${kpiCard('Past-Due Close Dates', fmtNum(s.pastDueCloseCount), { tone: (s.pastDueCloseCount ?? 0) > 0 ? 'warn' : 'success' })}
    </div>

    <div class="cw-grid-2">
      <div class="cw-card">
        <div class="cw-card-title"><span>Pipeline Funnel by Stage</span></div>
        ${barRows(stages)}
      </div>
      <div class="cw-card">
        <div class="cw-card-title"><span>Weighted Forecast by Close Month</span></div>
        ${barRows(months)}
      </div>
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Open Opportunities (${opps.length})</span><span class="cw-subtitle">Click row for forecast &amp; notes</span></div>
      ${filterBarHtml('Filter opportunities, company, stage, rep…')}
      <div class="cw-table-wrap"><table class="cw-table">
        <thead><tr>${sortTh('Opportunity', 'name')}${sortTh('Company', 'company')}${sortTh('Stage', 'stage')}${sortTh('Rep', 'salesRep')}${sortTh('Prob', 'probability', true)}${sortTh('Close', 'expectedCloseDate')}${sortTh('Weighted $', 'weightedRevenue', true)}</tr></thead>
        <tbody>
          ${opps
            .slice(0, 40)
            .map(
              (o: any) => `<tr class="clickable" data-inspect-opportunity="${esc(o.id)}">
              <td><strong>${esc(o.name)}</strong></td>
              <td>${esc(o.company)}</td>
              <td>${esc(o.stage)}</td>
              <td>${esc(o.salesRep)}</td>
              <td class="cw-num">${fmtNum(o.probability, '%')}</td>
              <td class="cw-mono">${o.pastDue ? `<span class="cw-badge cw-badge-warn">${fmtDate(o.expectedCloseDate)}</span>` : fmtDate(o.expectedCloseDate)}</td>
              <td class="cw-num"><strong>${fmtMoney(o.weightedRevenue)}</strong></td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table></div>
    </div>
  `;
}

function renderAssetHealth(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const byType = (d.byType ?? []).slice(0, 10).map((x: any) => ({ label: x.name, value: x.count }));
  const byOs = (d.byOs ?? []).slice(0, 10).map((x: any) => ({ label: x.name, value: x.count }));
  const warranties = filterAndSortRows(d.warrantyIssues ?? [], ['name', 'company', 'type', 'serialNumber', 'state']);
  const backups = d.backupIssues ?? [];

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Active Assets', fmtNum(s.totalAssetsAnalyzed), { tone: 'info' })}
      ${kpiCard('Expired Warranties', fmtNum(s.expiredWarrantyCount), { sub: `${fmtNum(s.expiringSoonCount)} expiring soon`, tone: (s.expiredWarrantyCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Missing Warranty Date', fmtNum(s.missingWarrantyCount))}
      ${kpiCard('Backup Failures / Stale', `${fmtNum(s.backupFailureCount)} / ${fmtNum(s.staleBackupCount)}`, { sub: `${fmtNum(s.backupMonitoredCount)} monitored`, tone: (s.backupFailureCount ?? 0) > 0 ? 'danger' : 'success' })}
    </div>

    <div class="cw-grid-2">
      <div class="cw-card">
        <div class="cw-card-title"><span>Assets by Type</span></div>
        ${barRows(byType)}
      </div>
      <div class="cw-card">
        <div class="cw-card-title"><span>Assets by Operating System</span></div>
        ${barRows(byOs)}
      </div>
    </div>

    ${
      backups.length > 0
        ? `<div class="cw-card">
            <div class="cw-card-title"><span>Backup Failures &amp; Stale Backups (${backups.length})</span></div>
            <div class="cw-table-wrap"><table class="cw-table">
              <thead><tr><th>Asset</th><th>Company</th><th>Last Backup</th><th class="cw-num">Failed / Inc</th></tr></thead>
              <tbody>
                ${backups
                  .slice(0, 20)
                  .map(
                    (b: any) => `<tr>
                    <td><strong>${esc(b.name)}</strong></td>
                    <td>${esc(b.company)}</td>
                    <td class="cw-mono">${fmtDate(b.lastBackupDate)}</td>
                    <td class="cw-num"><span class="cw-badge cw-badge-danger">${fmtNum(b.backupFailed)} / ${fmtNum(b.backupIncomplete)}</span></td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>
          </div>`
        : ''
    }

    <div class="cw-card">
      <div class="cw-card-title"><span>Warranty Risks (${warranties.length})</span></div>
      ${filterBarHtml('Filter assets, company, serial…')}
      ${
        warranties.length === 0
          ? '<div class="cw-empty">No expired or soon-expiring warranties found.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Asset', 'name')}${sortTh('Company', 'company')}${sortTh('Type', 'type')}${sortTh('Serial', 'serialNumber')}${sortTh('Expires', 'warrantyExpirationDate')}${sortTh('State', 'state')}</tr></thead>
              <tbody>
                ${warranties
                  .slice(0, 30)
                  .map(
                    (w: any) => `<tr>
                    <td><strong>${esc(w.name)}</strong></td>
                    <td>${esc(w.company)}</td>
                    <td>${esc(w.type)}</td>
                    <td class="cw-mono">${esc(w.serialNumber ?? '—')}</td>
                    <td class="cw-mono">${fmtDate(w.warrantyExpirationDate)}</td>
                    <td><span class="cw-badge ${w.state === 'expired' ? 'cw-badge-danger' : 'cw-badge-warn'}">${esc(w.state)}</span></td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderMemberDailyBrief(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const tickets = filterAndSortRows(
    (d.openServiceTickets ?? []).map((t: any) => ({
      ...t,
      _company: t.company?.name ?? '',
      _board: t.board?.name ?? '',
      _status: t.status?.name ?? '',
    })),
    ['id', 'summary', '_company', '_board', '_status']
  );
  const sched = d.upcomingSchedule ?? [];
  const timeEntries = d.recentTimeEntries ?? [];

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Today / Recent Hours', `${fmtNum(s.todayHours, 'h')} / ${fmtNum(s.recentWindowHours, 'h')}`, { tone: 'info' })}
      ${kpiCard('Clients Waiting', fmtNum(s.clientWaitingCount), { tone: (s.clientWaitingCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('SLA At Risk', fmtNum(s.slaAtRiskCount), { tone: (s.slaAtRiskCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Open Svc / Proj', `${fmtNum(s.openServiceTicketsCount)} / ${fmtNum(s.openProjectTicketsCount)}`)}
      ${kpiCard('Timesheet', String(s.currentTimesheetStatus ?? '—'), { sub: s.currentTimesheetHours != null ? `${fmtNum(s.currentTimesheetHours, 'h')} logged` : undefined })}
    </div>

    <div class="cw-grid-2">
      <div class="cw-card">
        <div class="cw-card-title"><span>Schedule (Today &amp; Tomorrow: ${sched.length})</span></div>
        ${
          sched.length === 0
            ? '<div class="cw-empty">No upcoming schedule entries.</div>'
            : `<div class="cw-table-wrap"><table class="cw-table">
                <thead><tr><th>Start</th><th>Item</th><th>Status</th></tr></thead>
                <tbody>
                  ${sched
                    .slice(0, 15)
                    .map(
                      (sc: any) => `<tr>
                      <td class="cw-mono">${esc(String(sc.dateStart ?? '').slice(0, 16).replace('T', ' '))}</td>
                      <td>${sc.objectId ? `#${esc(sc.objectId)} ` : ''}${esc(sc.name)}</td>
                      <td>${esc(sc.status?.name ?? '—')}</td>
                    </tr>`
                    )
                    .join('')}
                </tbody>
              </table></div>`
        }
      </div>

      <div class="cw-card">
        <div class="cw-card-title"><span>Recent Time Entries (${timeEntries.length})</span></div>
        ${
          timeEntries.length === 0
            ? '<div class="cw-empty">No recent time entries logged.</div>'
            : `<div class="cw-table-wrap"><table class="cw-table">
                <thead><tr><th>Date</th><th>Company</th><th class="cw-num">Hours</th></tr></thead>
                <tbody>
                  ${timeEntries
                    .slice(0, 15)
                    .map(
                      (te: any) => `<tr>
                      <td class="cw-mono">${fmtDate(te.timeStart)}</td>
                      <td>${esc(te.company?.name ?? '(Internal)')}</td>
                      <td class="cw-num">${fmtNum(te.actualHours, 'h')}</td>
                    </tr>`
                    )
                    .join('')}
                </tbody>
              </table></div>`
        }
      </div>
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Assigned Open Service Tickets (${tickets.length})</span><span class="cw-subtitle">Click row for notes</span></div>
      ${filterBarHtml('Filter assigned tickets…')}
      ${
        tickets.length === 0
          ? '<div class="cw-empty">No open service tickets assigned.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('ID', 'id')}${sortTh('Summary', 'summary')}${sortTh('Company', '_company')}${sortTh('Board', '_board')}${sortTh('Status', '_status')}</tr></thead>
              <tbody>
                ${tickets
                  .slice(0, 25)
                  .map(
                    (t: any) => `<tr class="clickable" data-inspect-ticket="${esc(t.id)}">
                    <td class="cw-mono">#${esc(t.id)}</td>
                    <td>${esc(t.summary)} ${t.customerUpdatedFlag ? '<span class="cw-badge cw-badge-danger">Client Replied</span>' : ''} ${t.isInSla === false ? '<span class="cw-badge cw-badge-warn">SLA</span>' : ''}</td>
                    <td>${esc(t._company)}</td>
                    <td>${esc(t._board)}</td>
                    <td>${esc(t._status)}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderKpiTrends(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const vel = Array.isArray(d.dailyTicketVelocity) ? d.dailyTicketVelocity : [];
  const hrs = Array.isArray(d.dailyHours) ? d.dailyHours : [];
  const snaps = Array.isArray(d.snapshots) ? d.snapshots : [];
  const latest = d.snapshot ?? snaps[snaps.length - 1];
  const netTone = (s.netBacklogChange ?? 0) > 0 ? 'warn' : 'success';

  return `
    <div class="cw-kpi-grid">
      ${
        vel.length > 0
          ? `${kpiCard('Opened / Closed', `${fmtNum(s.totalOpened)} / ${fmtNum(s.totalClosed)}`, { sub: `Avg ${fmtNum(s.avgDailyOpened)} / ${fmtNum(s.avgDailyClosed)} per day`, tone: 'info' })}
             ${kpiCard('Net Backlog Delta', `${(s.netBacklogChange ?? 0) > 0 ? '+' : ''}${fmtNum(s.netBacklogChange)}`, { sub: `${d.window?.days ?? 14}-day period`, tone: netTone })}
             ${kpiCard('Logged Hours', fmtNum(s.totalHours, 'h'), { sub: `${fmtNum(s.billableHours, 'h')} billable (${fmtNum(s.billablePercent, '%')})`, tone: 'success' })}`
          : latest
            ? `${kpiCard('Open Tickets', fmtNum(latest.openTickets), { sub: `Non-alert: ${fmtNum(latest.openNonAlertTickets)}`, tone: 'info' })}
               ${kpiCard('Clients Waiting', fmtNum(latest.clientsWaiting), { tone: latest.clientsWaiting > 0 ? 'danger' : 'success' })}
               ${kpiCard('Overdue AR', fmtMoney(latest.overdueArTotal), { sub: `90+d: ${fmtMoney(latest.ar90Plus)}`, tone: latest.overdueArTotal > 0 ? 'warn' : 'success' })}`
            : ''
      }
      ${kpiCard('Local Snapshots', fmtNum(snaps.length), { sub: latest ? `Latest: ${fmtDate(latest.capturedAt)}` : 'Click Capture Snapshot' })}
    </div>

    ${
      vel.length > 0 || hrs.length > 0
        ? `<div class="cw-grid-2">
            <div class="cw-card">
              <div class="cw-card-title"><span>Daily Ticket Velocity (Opened vs. Closed)</span><span class="cw-subtitle">${esc(d.window?.dateFrom)} → ${esc(d.window?.dateTo)}</span></div>
              ${svgVelocityChart(vel)}
            </div>
            <div class="cw-card">
              <div class="cw-card-title"><span>Daily Logged Hours (Billable vs. Non-Billable)</span><span class="cw-subtitle">${esc(d.window?.dateFrom)} → ${esc(d.window?.dateTo)}</span></div>
              ${svgDailyHoursChart(hrs)}
            </div>
          </div>`
        : ''
    }

    ${
      snaps.length >= 2
        ? `<div class="cw-kpi-grid">
            ${svgSparkCard('Open Backlog Trend', snaps.map((x: any) => x.openNonAlertTickets ?? x.openTickets ?? 0), fmtNum(latest?.openNonAlertTickets ?? latest?.openTickets), 'var(--cw-accent)')}
            ${svgSparkCard('Overdue AR Trend', snaps.map((x: any) => x.overdueArTotal ?? 0), fmtMoney(latest?.overdueArTotal), 'var(--cw-warn)')}
            ${svgSparkCard('30d SLA % Trend', snaps.map((x: any) => x.slaCompliancePct ?? 0), latest?.slaCompliancePct != null ? `${latest.slaCompliancePct}%` : '—', 'var(--cw-success)')}
            ${svgSparkCard('Expiring 90d MRR', snaps.map((x: any) => x.expiringMrr90d ?? 0), fmtMoney(latest?.expiringMrr90d), 'var(--cw-danger)')}
          </div>`
        : ''
    }

    <div class="cw-card">
      <div class="cw-card-title">
        <span>SQLite KPI Snapshot History (${snaps.length})</span>
        <button class="cw-btn cw-btn-primary cw-btn-sm" id="btn-capture-snapshot">Capture Snapshot Now</button>
      </div>
      ${
        snaps.length === 0
          ? '<div class="cw-empty">No historical snapshots saved yet. Click "Capture Snapshot Now" or run <code>npm run snapshot</code> daily via cron / <code>/schedule</code>.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr><th>Date</th><th class="cw-num">Open (Non-Alert)</th><th class="cw-num">Waiting</th><th class="cw-num">30d SLA</th><th class="cw-num">Overdue AR</th><th class="cw-num">90+d AR</th><th class="cw-num">7d Hrs</th></tr></thead>
              <tbody>
                ${[...snaps]
                  .reverse()
                  .slice(0, 30)
                  .map(
                    (x: any) => `<tr>
                    <td class="cw-mono">${esc(x.dateKey)}</td>
                    <td class="cw-num">${fmtNum(x.openTickets)} (${fmtNum(x.openNonAlertTickets)})</td>
                    <td class="cw-num">${fmtNum(x.clientsWaiting)}</td>
                    <td class="cw-num">${x.slaCompliancePct != null ? `${x.slaCompliancePct}%` : '—'}</td>
                    <td class="cw-num">${fmtMoney(x.overdueArTotal)}</td>
                    <td class="cw-num">${fmtMoney(x.ar90Plus)}</td>
                    <td class="cw-num">${fmtNum(x.hours7d, 'h')}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderQbrPack(d: Record<string, any>): string {
  const s = d.serviceSummary ?? {};
  const a = d.assetSummary ?? {};
  const compTone =
    (s.slaCompliancePercent ?? 100) >= 95
      ? 'success'
      : (s.slaCompliancePercent ?? 100) >= 85
        ? 'warn'
        : 'danger';
  const monthly = (d.monthlyVolume ?? []).map((m: any) => ({ label: m.month, value: m.count }));
  const cats = (d.topCategories ?? []).map((c: any) => ({ label: c.name, value: c.count }));
  const refresh = filterAndSortRows(d.assetRefreshList ?? [], ['name', 'type', 'manufacturer', 'state']);

  return `
    ${
      d.filePath
        ? `<div class="cw-toast">
            <span><strong>Client-Safe HTML/PDF Report Saved:</strong> ${esc(d.filePath)}</span>
            <button class="cw-btn cw-btn-primary cw-btn-sm" id="btn-open-qbr-file" data-file-path="${esc(d.filePath)}">Open Report</button>
          </div>`
        : ''
    }

    <div class="cw-gauges">
      ${svgGauge(s.slaCompliancePercent, 'Period SLA Attainment', `${fmtNum(s.totalTickets)} tickets (${fmtNum(s.closedTickets)} closed)`, compTone)}
    </div>

    <div class="cw-kpi-grid">
      ${kpiCard('Tickets Handled', fmtNum(s.totalTickets), { sub: `Avg Resp: ${fmtNum(s.avgRespondMinutes, 'm')} · Res: ${fmtNum(s.avgResolveMinutes, 'm')}`, tone: 'info' })}
      ${kpiCard('Managed Assets', fmtNum(a.totalActiveAssets), { sub: `${fmtNum(a.healthyWarrantyCount)} active warranty` })}
      ${kpiCard('Warranty Refresh', `${fmtNum(a.expiredWarrantyCount)} exp / ${fmtNum(a.expiringSoonCount)} soon`, { tone: (a.expiredWarrantyCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Agreements / Projects', `${fmtNum((d.agreements ?? []).length)} / ${fmtNum((d.projects ?? []).length)}`)}
    </div>

    <div class="cw-grid-2">
      <div class="cw-card">
        <div class="cw-card-title"><span>Monthly Ticket Volume</span></div>
        ${barRows(monthly)}
      </div>
      <div class="cw-card">
        <div class="cw-card-title"><span>Top Support Categories</span></div>
        ${barRows(cats)}
      </div>
    </div>

    ${
      Array.isArray(d.recommendations) && d.recommendations.length > 0
        ? `<div class="cw-card">
            <div class="cw-card-title"><span>Client-Safe Strategic Recommendations</span><span class="cw-badge cw-badge-success">Costs &amp; Internal Notes Redacted</span></div>
            <ul style="margin:0;padding-left:18px;font-size:12px">
              ${d.recommendations.map((r: string) => `<li style="margin:5px 0">${esc(r)}</li>`).join('')}
            </ul>
          </div>`
        : ''
    }

    <div class="cw-card">
      <div class="cw-card-title"><span>Hardware &amp; Warranty Refresh Candidates (${refresh.length})</span></div>
      ${filterBarHtml('Filter assets…')}
      ${
        refresh.length === 0
          ? '<div class="cw-empty">No expired or soon-expiring hardware warranties.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Asset', 'name')}${sortTh('Type', 'type')}${sortTh('Manufacturer', 'manufacturer')}${sortTh('Expires', 'warrantyExpirationDate')}${sortTh('State', 'state')}</tr></thead>
              <tbody>
                ${refresh
                  .map(
                    (it: any) => `<tr>
                    <td><strong>${esc(it.name)}</strong></td>
                    <td>${esc(it.type)}</td>
                    <td>${esc(it.manufacturer || '—')}</td>
                    <td class="cw-mono">${fmtDate(it.warrantyExpirationDate)}</td>
                    <td><span class="cw-badge ${it.state === 'expired' ? 'cw-badge-danger' : 'cw-badge-warn'}">${esc(it.state)}</span></td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>
  `;
}

/** Below a comparison it keeps the CSV that was used, so the next file or a correction can follow. */
function reconciliationInput(): string {
  return `
      <div class="cw-card">
        <div class="cw-card-title">
          <span>Pax8 / Vendor Reconciliation Input</span>
          <span class="cw-subtitle">Drag &amp; drop a vendor CSV or pair with Pax8 MCP in chat</span>
        </div>
        <div class="cw-dropzone" id="drop-recon-csv">
          <span>Drop a <strong>.csv</strong> export here (Pax8, M365 GDAP, SentinelOne, Huntress, Datto/Cove, RMM)</span>
          <label class="cw-btn cw-btn-sm" style="cursor:pointer">
            Choose CSV File
            <input type="file" id="f-recon-file" accept=".csv,.txt,text/csv" style="display:none" />
          </label>
        </div>
        <textarea class="cw-textarea" id="f-recon-csv" placeholder="Or paste CSV here (headers: Company Name, Product Name, Quantity, Unit Cost) then click Reconcile…">${esc(state.filters.reconCsv)}</textarea>
      </div>
    `;
}

function renderLicenseReconciliation(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const isDiff = d.mode === 'diff';

  if (!isDiff) {
    const rows = filterAndSortRows(d.baselineAdditions ?? [], [
      'companyName',
      'agreementName',
      'productIdentifier',
      'description',
    ]);
    return `
      <div class="cw-kpi-grid">
        ${kpiCard('Agreements Scanned', fmtNum(s.agreementsScanned), { sub: `${fmtNum(s.companiesWithAdditions)} companies`, tone: 'info' })}
        ${kpiCard('Active Additions', fmtNum(s.activeAdditionsCount))}
        ${kpiCard('Monthly Billed Price', fmtMoney(s.cwBaselineMonthlyPrice), { tone: 'success' })}
        ${kpiCard('Monthly Cost / Margin', fmtMoney(s.cwBaselineMonthlyCost), { sub: `Gross: ${fmtMoney(s.cwBaselineGrossMargin)}` })}
      </div>

      ${reconciliationInput()}

      <div class="cw-card">
        <div class="cw-card-title"><span>ConnectWise Active Recurring Additions Baseline (${rows.length})</span><span class="cw-subtitle">Click header to sort</span></div>
        ${filterBarHtml('Filter company, agreement, SKU, or product…')}
        ${
          rows.length === 0
            ? '<div class="cw-empty">No active ConnectWise additions matched this filter.</div>'
            : `<div class="cw-table-wrap"><table class="cw-table">
                <thead><tr>${sortTh('Company', 'companyName')}${sortTh('Agreement', 'agreementName')}${sortTh('SKU / Product', 'productIdentifier')}${sortTh('Description', 'description')}${sortTh('Qty', 'billedQuantity', true)}${sortTh('Unit Cost', 'unitCost', true)}${sortTh('Unit Price', 'unitPrice', true)}${sortTh('Ext Price', 'extPrice', true)}</tr></thead>
                <tbody>
                  ${rows
                    .slice(0, 80)
                    .map(
                      (r: any) => `<tr class="clickable" data-inspect-agreement="${esc(r.agreementId)}">
                      <td><strong>${esc(r.companyName)}</strong></td>
                      <td>${esc(r.agreementName)}</td>
                      <td class="cw-mono">${esc(r.productIdentifier || '—')}</td>
                      <td>${esc(r.description)}</td>
                      <td class="cw-num">${fmtNum(r.billedQuantity)}</td>
                      <td class="cw-num">${fmtMoney(r.unitCost)}</td>
                      <td class="cw-num">${fmtMoney(r.unitPrice)}</td>
                      <td class="cw-num"><strong>${fmtMoney(r.extPrice)}</strong></td>
                    </tr>`
                    )
                    .join('')}
                </tbody>
              </table></div>`
        }
      </div>
    `;
  }

  const badgeTone = (st: string) =>
    st === 'UNDERBILLED' || st === 'UNBILLED_IN_CW' || st === 'NEGATIVE_MARGIN'
      ? 'danger'
      : st === 'OVERBILLED' || st === 'ORPHANED_IN_CW' || st === 'COST_DRIFT'
        ? 'warn'
        : 'success';

  const disc = filterAndSortRows(d.discrepancies ?? [], [
    'status',
    'companyName',
    'cwCompanyName',
    'vendorProduct',
    'cwProductIdentifier',
    'cwDescription',
    'reason',
  ]);

  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Monthly Revenue Leakage', fmtMoney(s.monthlyRevenueLeakage), { sub: `${fmtMoney(s.annualizedRevenueLeakage)}/yr · Cost leak: ${fmtMoney(s.monthlyUnrecoveredCost)}`, tone: (s.monthlyRevenueLeakage ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Underbilled / Unbilled', `${fmtNum(s.underbilledCount)} / ${fmtNum(s.unbilledCount)}`, { tone: (s.underbilledCount ?? 0) + (s.unbilledCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Overbilling / Orphan Risk', fmtMoney(s.monthlyOverbilledAmount), { sub: `${fmtNum(s.overbilledCount)} over · ${fmtNum(s.orphanedCwCount)} orphaned`, tone: (s.monthlyOverbilledAmount ?? 0) > 0 ? 'warn' : 'success' })}
      ${kpiCard('Cost Drift / Neg Margin', `${fmtNum(s.costDriftCount)} / ${fmtNum(s.negativeMarginCount)}`, { tone: (s.negativeMarginCount ?? 0) > 0 ? 'danger' : (s.costDriftCount ?? 0) > 0 ? 'warn' : 'success' })}
      ${kpiCard('Cleanly Matched', fmtNum(s.matchedCount), { sub: `${fmtNum(s.vendorItemsEvaluated)} vendor items`, tone: 'success' })}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Reconciliation Discrepancies (${disc.length})</span><span class="cw-subtitle">Sorted by monthly dollar impact</span></div>
      ${filterBarHtml('Filter status, company, product…')}
      ${
        disc.length === 0
          ? '<div class="cw-empty">Zero discrepancies! Every vendor subscription matched ConnectWise billing cleanly.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Status', 'status')}${sortTh('Company', 'companyName')}${sortTh('Vendor Product', 'vendorProduct')}${sortTh('CW Addition', 'cwProductIdentifier')}${sortTh('Vendor Qty', 'vendorQty', true)}${sortTh('CW Qty', 'cwQty', true)}${sortTh('Leakage/mo', 'monthlyLeakage', true)}${sortTh('Overbill/mo', 'monthlyOverbill', true)}</tr></thead>
              <tbody>
                ${disc
                  .slice(0, 100)
                  .map(
                    (r: any) => `<tr ${r.agreementId ? `class="clickable" data-inspect-agreement="${esc(r.agreementId)}"` : ''}>
                    <td><span class="cw-badge cw-badge-${badgeTone(r.status)}">${esc(r.status)}</span></td>
                    <td><strong>${esc(r.cwCompanyName || r.companyName)}</strong></td>
                    <td>${esc(r.vendorProduct || '—')}</td>
                    <td>${esc(r.cwProductIdentifier || r.cwDescription || '—')}</td>
                    <td class="cw-num">${fmtNum(r.vendorQty)}</td>
                    <td class="cw-num">${fmtNum(r.cwQty)}</td>
                    <td class="cw-num">${r.monthlyLeakage ? `<strong>${fmtMoney(r.monthlyLeakage)}</strong>` : '—'}</td>
                    <td class="cw-num">${r.monthlyOverbill ? fmtMoney(r.monthlyOverbill) : '—'}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>

    ${/* A single result in chat has no toolbar, so no Reconcile button either. */ state.standaloneMode ? '' : reconciliationInput()}
  `;
}

function renderProfitabilityMatrix(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const marginTone =
    (s.portfolioMarginPercent ?? 0) >= 50
      ? 'success'
      : (s.portfolioMarginPercent ?? 0) >= 35
        ? 'warn'
        : 'danger';
  const rows = filterAndSortRows(d.agreements ?? [], [
    'companyName',
    'agreementName',
    'agreementType',
    'tier',
  ]);
  const tierTone = (tier: string) =>
    tier === 'underwater'
      ? 'danger'
      : tier === 'at_risk'
        ? 'warn'
        : tier === 'star'
          ? 'success'
          : 'info';

  return `
    <div class="cw-gauges">
      ${svgGauge(s.portfolioMarginPercent, 'Portfolio Gross Margin', `${fmtMoney(s.portfolioGrossProfit)} profit on ${fmtMoney(s.totalPeriodRevenue)}`, marginTone)}
    </div>
    <div class="cw-kpi-grid">
      ${kpiCard('Monthly Recurring Rev', fmtMoney(s.totalMonthlyRevenue), { sub: `${fmtNum(s.agreementsEvaluated)} agreements evaluated`, tone: 'info' })}
      ${kpiCard('Blended Portfolio EHR', fmtMoney(s.blendedEhr), { sub: `Target: ${fmtMoney(d.targets?.targetEhr)}/hr · ${fmtNum(s.totalLaborHours, 'h')}`, tone: (s.blendedEhr ?? 999) < (d.targets?.targetEhr ?? 125) ? 'warn' : 'success' })}
      ${kpiCard('Tool COGS + Labor', fmtMoney((s.totalToolCogs ?? 0) + (s.totalLaborCost ?? 0)), { sub: `COGS ${fmtMoney(s.totalToolCogs)} · Labor ${fmtMoney(s.totalLaborCost)}` })}
      ${kpiCard('Underwater / At Risk', `${fmtNum(s.underwaterCount)} / ${fmtNum(s.atRiskCount)}`, { sub: `${fmtNum(s.starCount)} star · ${fmtNum(s.healthyCount)} healthy`, tone: (s.underwaterCount ?? 0) > 0 ? 'danger' : (s.atRiskCount ?? 0) > 0 ? 'warn' : 'success' })}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Portfolio Agreement Leaderboard (${rows.length})</span><span class="cw-subtitle">Click row for additions &amp; EHR drill-down</span></div>
      ${filterBarHtml('Filter client, agreement, or tier (underwater, at_risk, star)…')}
      ${
        rows.length === 0
          ? '<div class="cw-empty">No recurring revenue or agreement labor found in this period.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Tier', 'tier')}${sortTh('Company', 'companyName')}${sortTh('Agreement', 'agreementName')}${sortTh('Period Rev', 'periodRevenue', true)}${sortTh('Tool COGS', 'toolCogs', true)}${sortTh('Hours', 'laborHours', true)}${sortTh('EHR $/h', 'effectiveHourlyRate', true)}${sortTh('Gross Profit', 'grossProfit', true)}${sortTh('Margin %', 'grossMarginPercent', true)}</tr></thead>
              <tbody>
                ${rows
                  .slice(0, 80)
                  .map(
                    (r: any) => `<tr class="clickable" data-inspect-agreement="${esc(r.agreementId)}">
                    <td><span class="cw-badge cw-badge-${tierTone(r.tier)}">${esc(r.tier)}</span></td>
                    <td><strong>${esc(r.companyName)}</strong></td>
                    <td>${esc(r.agreementName)}</td>
                    <td class="cw-num">${fmtMoney(r.periodRevenue)}</td>
                    <td class="cw-num">${fmtMoney(r.toolCogs)}</td>
                    <td class="cw-num">${fmtNum(r.laborHours, 'h')}</td>
                    <td class="cw-num"><strong>${r.effectiveHourlyRate != null ? fmtMoney(r.effectiveHourlyRate) : '—'}</strong></td>
                    <td class="cw-num">${fmtMoney(r.grossProfit)}</td>
                    <td class="cw-num">${r.grossMarginPercent != null ? `${esc(r.grossMarginPercent)}%` : '—'}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderServiceScorecard(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const killTone =
    (s.killRatePercent ?? 0) >= 100
      ? 'success'
      : (s.killRatePercent ?? 0) >= 90
        ? 'warn'
        : 'danger';
  const slaTone =
    (s.slaCompliancePercent ?? 100) >= 95
      ? 'success'
      : (s.slaCompliancePercent ?? 100) >= 85
        ? 'warn'
        : 'danger';
  const boards = (d.byBoard ?? []).slice(0, 10).map((b: any) => ({
    label: `${b.name} (${b.closed}/${b.opened})`,
    value: Math.min(150, b.killRatePercent ?? 0),
    display: b.killRatePercent != null ? `${b.killRatePercent}%` : '—',
    tone: (b.killRatePercent ?? 0) >= 100 ? 'success' : (b.killRatePercent ?? 0) >= 90 ? 'warn' : 'danger',
  }));
  const techs = filterAndSortRows(d.technicians ?? [], ['identifier', 'name', 'department', 'tier']);
  const tierTone = (tier: string) =>
    tier === 'top_performer' ? 'success' : tier === 'needs_coaching' ? 'warn' : 'info';

  return `
    <div class="cw-gauges">
      ${svgGauge(Math.min(100, s.killRatePercent ?? 0), 'Ticket Kill Rate', `${fmtNum(s.ticketsClosed)} closed / ${fmtNum(s.ticketsOpened)} opened (${fmtNum(s.killRatePercent, '%')})`, killTone)}
      ${svgGauge(s.slaCompliancePercent, 'SLA Attainment', `Avg resolve: ${fmtNum(s.avgResolveMinutes, 'm')} · Med: ${fmtNum(s.medianResolveMinutes, 'm')}`, slaTone)}
      ${svgGauge(s.sameDayResolutionPercent, 'Same-Day Resolution', `Fast-touch (≤60m): ${fmtNum(s.fastTouchResolutionPercent, '%')}`, 'info')}
      ${svgGauge(s.sameDayEntryHygienePercent, 'Same-Day Time Entry', `Billable: ${fmtNum(s.billablePercent, '%')} (${fmtNum(s.totalLoggedHours, 'h')})`, (s.sameDayEntryHygienePercent ?? 0) >= 80 ? 'success' : 'warn')}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Kill Rate by Service Board (Target ≥ 100%)</span></div>
      ${barRows(boards, 120)}
    </div>

    <div class="cw-card">
      <div class="cw-card-title"><span>Technician Performance Scorecard (${techs.length})</span><span class="cw-subtitle">${esc(d.period?.dateFrom)} → ${esc(d.period?.dateTo)} (${esc(d.period?.businessDays ?? 0)} workdays)</span></div>
      ${filterBarHtml('Filter technician, department, or tier…')}
      ${
        techs.length === 0
          ? '<div class="cw-empty">No technician activity recorded in this window.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Tier', 'tier')}${sortTh('Technician', 'identifier')}${sortTh('Closed', 'closedTickets', true)}${sortTh('SLA %', 'slaMetPercent', true)}${sortTh('Same-Day %', 'sameDayPercent', true)}${sortTh('Avg Res (m)', 'avgResolveMinutes', true)}${sortTh('Hours', 'hoursLogged', true)}${sortTh('Util %', 'utilizationPercent', true)}${sortTh('Entry Hyg %', 'sameDayEntryPercent', true)}</tr></thead>
              <tbody>
                ${techs
                  .slice(0, 50)
                  .map(
                    (t: any) => `<tr>
                    <td><span class="cw-badge cw-badge-${tierTone(t.tier)}">${esc(t.tier)}</span></td>
                    <td><strong>${esc(t.identifier)}</strong> ${t.name ? `<span class="cw-subtitle">${esc(t.name)}</span>` : ''}</td>
                    <td class="cw-num">${fmtNum(t.closedTickets)}</td>
                    <td class="cw-num">${t.slaMetPercent != null ? `${esc(t.slaMetPercent)}%` : '—'}</td>
                    <td class="cw-num">${t.sameDayPercent != null ? `${esc(t.sameDayPercent)}%` : '—'}</td>
                    <td class="cw-num">${fmtNum(t.avgResolveMinutes)}</td>
                    <td class="cw-num">${fmtNum(t.hoursLogged, 'h')}</td>
                    <td class="cw-num">${t.utilizationPercent != null ? `${esc(t.utilizationPercent)}%` : '—'}</td>
                    <td class="cw-num">${t.sameDayEntryPercent != null ? `${esc(t.sameDayEntryPercent)}%` : '—'}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderActiveViewBody(): string {
  if (state.loading) {
    return `<div class="cw-progress-wrap">
      <div class="cw-spinner"></div>
      <div style="font-size:12.5px;font-weight:500">${esc(state.loadingLabel || 'Loading live ConnectWise data…')}</div>
      <div class="cw-progress-bar"><div class="cw-progress-fill"></div></div>
    </div>`;
  }
  if (state.error) {
    return `<div class="cw-error">${esc(state.error)}</div>`;
  }
  const d = state.viewData;
  if (!d) {
    return '<div class="cw-empty">Select a tab or filter above to load ConnectWise data.</div>';
  }

  switch (d._view) {
    case 'executive_home':
      return renderExecutiveHome(d);
    case 'board_health':
      return renderBoardHealth(d);
    case 'service_noise_report':
      return renderServiceNoise(d);
    case 'ticket_aging':
      return renderTicketAging(d);
    case 'ar_aging':
      return renderArAging(d);
    case 'sales_pipeline':
      return renderSalesPipeline(d);
    case 'asset_health':
      return renderAssetHealth(d);
    case 'member_daily_brief':
      return renderMemberDailyBrief(d);
    case 'member_time_summary':
      return renderTimeSummary(d);
    case 'timesheet_audit':
      return renderTimesheetAudit(d);
    case 'time_entry_audit':
      return renderTimeEntryAudit(d);
    case 'billing_wip':
      return renderBillingWip(d);
    case 'team_availability':
      return renderTeamAvailability(d);
    case 'survey_results':
      return renderSurveyResults(d);
    case 'company_overview':
      return renderCompanyOverview(d);
    case 'agreement_profitability':
      return renderAgreementProfitability(d);
    case 'project_overview':
      return renderProjectOverview(d);
    case 'sla_performance':
      return renderSlaPerformance(d);
    case 'renewal_radar':
      return renderRenewalRadar(d);
    case 'tech_workload':
      return renderTechWorkload(d);
    case 'client_risk_radar':
      return renderClientRiskRadar(d);
    case 'compare_periods':
      return renderComparePeriods(d);
    case 'kpi_trends':
      return renderKpiTrends(d);
    case 'qbr_pack':
      return renderQbrPack(d);
    case 'license_reconciliation':
      return renderLicenseReconciliation(d);
    case 'profitability_matrix':
      return renderProfitabilityMatrix(d);
    case 'service_scorecard':
      return renderServiceScorecard(d);
    case 'billing_leakage':
      return renderBillingLeakage(d);
    case 'project_portfolio':
      return renderProjectPortfolio(d);
    case 'reopen_audit':
      return renderReopenAudit(d);
    case 'expense_audit':
      return renderExpenseAudit(d);
    case 'reconciliation_history':
      return renderReconciliationHistory(d);
    case 'anomaly_alerts':
      return renderAnomalyAlerts(d);
    case 'executive_board_pack':
      return renderExecutiveBoardPack(d);
    case 'write_audit_log':
      return renderWriteAuditLog(d);
    case 'global_search':
      return renderGlobalSearch(d);
    default:
      return `<div class="cw-card"><pre class="cw-mono" style="margin:0;overflow:auto;max-height:420px">${esc(JSON.stringify(d, null, 2))}</pre></div>`;
  }
}

function renderWriteAuditLog(d: Record<string, any>): string {
  const wm = d.writeMode ?? {};
  const entries = filterAndSortRows(d.entries ?? [], ['tool', 'scope', 'method', 'path', 'status', 'summary']);
  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Write Mode', wm.enabled ? 'OPT-IN ACTIVE' : 'DISABLED', { sub: `Scopes: ${(wm.scopes ?? []).join(', ') || 'none'}`, tone: wm.enabled ? 'warn' : 'info' })}
      ${kpiCard('Audit Entries', fmtNum(d.count), { sub: `Profile: ${wm.writeProfile ?? 'default'}` })}
      ${kpiCard('Pending Tokens', fmtNum(wm.pendingPlansCount), { sub: wm.allowedHosts ? `Locked: ${wm.allowedHosts.join(', ')}` : 'All configured CW hosts' })}
    </div>
    <div class="cw-card">
      <div class="cw-card-title"><span>Local SQLite Write Audit Log (${entries.length})</span><span class="cw-subtitle">Executed, conflicted &amp; failed opt-in writes</span></div>
      ${filterBarHtml('Filter tool, scope, path, or status…')}
      ${
        entries.length === 0
          ? '<div class="cw-empty">No write operations recorded yet for this profile.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('ID', 'id', true)}${sortTh('Time', 'timestamp')}${sortTh('Status', 'status')}${sortTh('Tool', 'tool')}${sortTh('Method', 'method')}${sortTh('Path', 'path')}${sortTh('Summary', 'summary')}</tr></thead>
              <tbody>${entries
                .map(
                  (e: any) => `<tr>
                  <td class="cw-mono">#${esc(e.id)}</td>
                  <td class="cw-mono">${fmtDate(e.timestamp)}</td>
                  <td><span class="cw-badge ${e.status === 'executed' ? 'cw-badge-success' : e.status === 'conflict' ? 'cw-badge-warn' : 'cw-badge-danger'}">${esc(e.status)}</span></td>
                  <td class="cw-mono">${esc(e.tool)}</td>
                  <td class="cw-mono">${esc(e.method)}</td>
                  <td class="cw-mono">${esc(e.path)}</td>
                  <td>${esc(e.summary)}${e.rollbackEligible ? ' <span class="cw-badge cw-badge-info">Rollback Eligible</span>' : ''}</td>
                </tr>`
                )
                .join('')}</tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderExecutiveBoardPack(d: Record<string, any>): string {
  const h = d.headline ?? {};
  const p = d.profitability ?? {};
  const arBuckets = Array.isArray(d.arBuckets) ? d.arBuckets : [];
  const profRows = Array.isArray(p.topAtRisk) ? p.topAtRisk : [];
  const projects = Array.isArray(d.criticalProjects) ? d.criticalProjects : [];
  const anomalies = Array.isArray(d.anomalies) ? d.anomalies : [];

  return `
    <div class="cw-conf-banner">Internal Leadership Confidential — Contains Margins, Labor Costs, AR &amp; Billing Leakage (Do Not Share Externally)</div>
    ${
      d.filePath
        ? `<div class="cw-toast">
            <span><strong>Printable HTML/PDF Board Pack Saved:</strong> ${esc(d.filePath)}</span>
            <button class="cw-btn cw-btn-primary cw-btn-sm" id="btn-open-qbr-file" data-file-path="${esc(d.filePath)}">Open Board Pack</button>
          </div>`
        : ''
    }
    <div class="cw-gauges">
      ${svgGauge(p.grossMarginPercent, 'Managed Gross Margin', `Profit ${fmtMoney(p.grossProfit)} · EHR ${p.blendedEhr != null ? `${fmtMoney(p.blendedEhr)}/h` : '—'}`, (p.grossMarginPercent ?? 0) >= 50 ? 'success' : 'warn')}
      ${svgGauge(h.killRatePercent, 'Service Kill Rate', `${fmtNum(h.closedInPeriod)} closed / ${fmtNum(h.openedInPeriod)} opened`, (h.killRatePercent ?? 0) >= 100 ? 'success' : 'warn')}
      ${svgGauge(h.slaCompliancePercent, 'SLA Attainment', `${fmtNum(h.clientsWaiting)} clients waiting`, (h.slaCompliancePercent ?? 100) >= 92 ? 'success' : 'danger')}
    </div>
    <div class="cw-kpi-grid">
      ${kpiCard('Identified Billing Leakage', fmtMoney((h.uninvoicedProductsExposure ?? 0) + (h.unagreedFreeWorkExposure ?? 0)), { sub: `${fmtNum(h.uninvoicedProductsCount)} uninvoiced prod · ${fmtNum(h.unagreedFreeWorkCount)} free work`, tone: (h.uninvoicedProductsExposure ?? 0) + (h.unagreedFreeWorkExposure ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('AR 90+ Days Past Due', fmtMoney(h.ar90Plus), { sub: `Total Unpaid: ${fmtMoney(h.unpaidArTotal)}`, tone: (h.ar90Plus ?? 0) >= 5000 ? 'danger' : 'info' })}
      ${kpiCard('Critical Projects', `${fmtNum(h.criticalProjectsCount)} / ${fmtNum(h.activeProjectsCount)}`, { sub: `${fmtNum(h.overBudgetProjectsCount)} over-budget · ${fmtNum(h.pastDueProjectsCount)} past-due`, tone: (h.criticalProjectsCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Expiring 90d MRR', `${fmtMoney(h.expiringMrr90d)}/mo`, { sub: `${fmtNum(h.expiringAgreements90dCount)} contracts · ${anomalies.length} alerts`, tone: (h.expiringMrr90d ?? 0) > 0 ? 'warn' : 'success' })}
    </div>
    <div class="cw-card">
      <div class="cw-card-title"><span>Portfolio Managed Profitability (${profRows.length})</span><span>Rev ${fmtMoney(p.periodRevenue)} · COGS ${fmtMoney(p.toolCogs)} · Labor ${fmtMoney(p.laborCost)}</span></div>
      <div class="cw-table-wrap"><table class="cw-table">
        <thead><tr><th>Tier</th><th>Company</th><th>Agreement</th><th class="cw-num">Period Rev</th><th class="cw-num">COGS</th><th class="cw-num">Hours</th><th class="cw-num">Profit</th><th class="cw-num">Margin</th><th class="cw-num">EHR</th></tr></thead>
        <tbody>${profRows
          .map(
            (r: any) => `<tr>
            <td><span class="cw-badge ${r.tier === 'underwater' ? 'cw-badge-danger' : r.tier === 'at_risk' ? 'cw-badge-warn' : 'cw-badge-success'}">${esc(r.tier)}</span></td>
            <td><strong>${esc(r.companyName)}</strong></td>
            <td>${esc(r.agreementName)}</td>
            <td class="cw-num">${fmtMoney(r.periodRevenue)}</td>
            <td class="cw-num">${fmtMoney(r.toolCogs)}</td>
            <td class="cw-num">${fmtNum(r.laborHours, 'h')}</td>
            <td class="cw-num"><strong>${fmtMoney(r.grossProfit)}</strong></td>
            <td class="cw-num">${r.grossMarginPercent != null ? `${r.grossMarginPercent}%` : '—'}</td>
            <td class="cw-num">${r.effectiveHourlyRate != null ? `${fmtMoney(r.effectiveHourlyRate)}/h` : '—'}</td>
          </tr>`
          )
          .join('')}</tbody>
      </table></div>
    </div>
    <div class="cw-grid-2">
      <div class="cw-card">
        <div class="cw-card-title"><span>AR Aging Buckets</span></div>
        ${barRows(arBuckets.map((b: any) => ({ label: `${b.bucket} (${b.invoiceCount})`, value: b.balance ?? 0 })))}
      </div>
      <div class="cw-card">
        <div class="cw-card-title"><span>Critical Projects (${projects.length})</span></div>
        ${
          projects.length === 0
            ? '<div class="cw-empty">No critical projects flagged.</div>'
            : `<div class="cw-table-wrap"><table class="cw-table">
                <thead><tr><th>Project</th><th>PM</th><th class="cw-num">Burn</th><th class="cw-num">Overdue</th></tr></thead>
                <tbody>${projects
                  .map(
                    (pr: any) => `<tr class="clickable" data-open-project="${esc(pr.projectId)}">
                    <td><strong>${esc(pr.companyName)}</strong> — ${esc(pr.name)}</td>
                    <td class="cw-mono">${esc(pr.manager)}</td>
                    <td class="cw-num">${fmtNum(pr.actualHours, 'h')}/${fmtNum(pr.budgetHours, 'h')}</td>
                    <td class="cw-num">${pr.daysOverdue > 0 ? `${pr.daysOverdue}d` : '—'}</td>
                  </tr>`
                  )
                  .join('')}</tbody>
              </table></div>`
        }
      </div>
    </div>
  `;
}

function renderBillingLeakage(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const cats = (d.byCategory ?? []).map((c: any) => ({
    label: `${String(c.category).replace(/_/g, ' ')} (${c.count})`,
    value: c.exposure ?? 0,
  }));
  const rows = filterAndSortRows(d.findings ?? [], ['category', 'severity', 'companyName', 'reference', 'summary', 'owner']);
  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Estimated Exposure', fmtMoney(s.totalEstimatedExposure), { sub: `${fmtNum(s.totalFindings)} findings (${fmtNum(s.highSeverityCount)} high)`, tone: (s.totalEstimatedExposure ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Unagreed Free Work', fmtNum(s.unagreedFreeWorkCount), { sub: `Zero-time billable: ${fmtNum(s.closedWithoutTimeCount)}`, tone: (s.unagreedFreeWorkCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('DoNotBill Cost Adds', fmtNum(s.unbilledCostAdditionsCount), { sub: `Expired agreements: ${fmtNum(s.expiredAgreementCount)}`, tone: (s.unbilledCostAdditionsCount ?? 0) > 0 ? 'warn' : 'success' })}
      ${kpiCard('Uninvoiced Products', fmtNum(s.uninvoicedProductsCount), { sub: `Retainer overages: ${fmtNum(s.retainerOveragesCount)}`, tone: (s.uninvoicedProductsCount ?? 0) > 0 ? 'warn' : 'success' })}
    </div>
    <div class="cw-card">
      <div class="cw-card-title"><span>Leakage Exposure by Category ($)</span></div>
      ${barRows(cats)}
    </div>
    <div class="cw-card">
      <div class="cw-card-title"><span>Ranked Revenue Leakage Findings (${rows.length})</span><span class="cw-subtitle">Sorted by estimated dollar exposure</span></div>
      ${filterBarHtml('Filter company, category, ticket, or owner…')}
      ${
        rows.length === 0
          ? '<div class="cw-empty">No billing leakage findings detected for this period.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Severity', 'severity')}${sortTh('Category', 'category')}${sortTh('Company', 'companyName')}${sortTh('Ref', 'reference')}${sortTh('Summary', 'summary')}${sortTh('Hours', 'hours', true)}${sortTh('Exposure', 'estimatedExposure', true)}</tr></thead>
              <tbody>
                ${rows
                  .slice(0, 80)
                  .map(
                    (r: any) => `<tr>
                    <td><span class="cw-badge ${r.severity === 'high' ? 'cw-badge-danger' : r.severity === 'medium' ? 'cw-badge-warn' : 'cw-badge-info'}">${esc(r.severity)}</span></td>
                    <td class="cw-mono">${esc(String(r.category ?? '').replace(/_/g, ' '))}</td>
                    <td><strong>${esc(r.companyName)}</strong></td>
                    <td class="cw-mono">${esc(r.reference)}</td>
                    <td>${esc(r.summary)}</td>
                    <td class="cw-num">${r.hours != null ? fmtNum(r.hours, 'h') : '—'}</td>
                    <td class="cw-num"><strong>${fmtMoney(r.estimatedExposure)}</strong></td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderProjectPortfolio(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const rows = filterAndSortRows(d.projects ?? [], ['tier', 'companyName', 'name', 'manager', 'status', 'board']);
  const mgrs = Array.isArray(d.byManager) ? d.byManager : [];
  return `
    <div class="cw-gauges">
      ${svgGauge(s.portfolioBurnPercent, 'Portfolio Hours Burn', `${fmtNum(s.totalActualHours, 'h')} / ${fmtNum(s.totalBudgetHours, 'h')}`, (s.portfolioBurnPercent ?? 0) > 100 ? 'danger' : (s.portfolioBurnPercent ?? 0) >= 80 ? 'warn' : 'success')}
    </div>
    <div class="cw-kpi-grid">
      ${kpiCard('Active Projects', fmtNum(s.totalActiveProjects), { sub: `${fmtNum(s.criticalCount)} critical · ${fmtNum(s.atRiskCount)} at-risk`, tone: (s.criticalCount ?? 0) > 0 ? 'danger' : 'info' })}
      ${kpiCard('Over Budget / Past Due', `${fmtNum(s.overBudgetCount)} / ${fmtNum(s.pastDueCount)}`, { sub: `${fmtNum(s.stalledCount)} stalled`, tone: (s.overBudgetCount ?? 0) + (s.pastDueCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Blended Project EHR', s.blendedProjectEhr != null ? `${fmtMoney(s.blendedProjectEhr)}/h` : '—', { sub: `Budget: ${fmtMoney(s.totalBudgetAmount)}`, tone: 'info' })}
      ${kpiCard('Est. Labor Cost', fmtMoney(s.totalEstimatedLaborCost), { sub: `${fmtNum(s.totalActualHours, 'h')} actual hrs` })}
    </div>
    <div class="cw-card">
      <div class="cw-card-title"><span>All Active Projects (${rows.length})</span><span class="cw-subtitle">Click a row to inspect full project detail</span></div>
      ${filterBarHtml('Filter company, project, PM, or status…')}
      ${
        rows.length === 0
          ? '<div class="cw-empty">No active projects found.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Tier', 'tier')}${sortTh('Company', 'companyName')}${sortTh('Project', 'name')}${sortTh('PM', 'manager')}${sortTh('Budget', 'budgetHours', true)}${sortTh('Actual', 'actualHours', true)}${sortTh('Burn %', 'burnPercent', true)}${sortTh('Due', 'estimatedEnd')}${sortTh('Overdue', 'daysOverdue', true)}</tr></thead>
              <tbody>
                ${rows
                  .slice(0, 80)
                  .map(
                    (p: any) => `<tr class="clickable" data-open-project="${esc(p.projectId)}">
                    <td><span class="cw-badge ${p.tier === 'critical' ? 'cw-badge-danger' : p.tier === 'at_risk' ? 'cw-badge-warn' : 'cw-badge-success'}">${esc(p.tier)}</span></td>
                    <td><strong>${esc(p.companyName)}</strong></td>
                    <td>${esc(p.name)}</td>
                    <td class="cw-mono">${esc(p.manager)}</td>
                    <td class="cw-num">${fmtNum(p.budgetHours, 'h')}</td>
                    <td class="cw-num">${fmtNum(p.actualHours, 'h')}</td>
                    <td class="cw-num">${p.burnPercent != null ? `${p.burnPercent}%` : '—'}</td>
                    <td class="cw-mono">${fmtDate(p.estimatedEnd)}</td>
                    <td class="cw-num">${p.daysOverdue > 0 ? `<span class="cw-badge cw-badge-danger">${p.daysOverdue}d</span>` : '—'}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }
    </div>
    ${
      mgrs.length > 0
        ? `<div class="cw-card">
            <div class="cw-card-title"><span>Project Manager Workload (${mgrs.length})</span></div>
            <div class="cw-table-wrap"><table class="cw-table">
              <thead><tr><th>Manager</th><th class="cw-num">Active</th><th class="cw-num">Critical</th><th class="cw-num">Over Budget</th><th class="cw-num">Past Due</th><th class="cw-num">Actual / Budget Hrs</th></tr></thead>
              <tbody>${mgrs
                .map(
                  (m: any) => `<tr>
                  <td class="cw-mono"><strong>${esc(m.manager)}</strong></td>
                  <td class="cw-num">${fmtNum(m.activeProjects)}</td>
                  <td class="cw-num">${fmtNum(m.criticalCount)}</td>
                  <td class="cw-num">${fmtNum(m.overBudgetCount)}</td>
                  <td class="cw-num">${fmtNum(m.pastDueCount)}</td>
                  <td class="cw-num">${fmtNum(m.totalActualHours, 'h')} / ${fmtNum(m.totalBudgetHours, 'h')}</td>
                </tr>`
                )
                .join('')}</tbody>
            </table></div>
          </div>`
        : ''
    }
  `;
}

function renderReopenAudit(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const rows = filterAndSortRows(
    (d.flaggedTickets?.length ? d.flaggedTickets : d.allSampled) ?? [],
    ['companyName', 'board', 'owner', 'summary']
  );
  return `
    <div class="cw-gauges">
      ${svgGauge(s.fcrRatePercent, 'First-Contact Resolution', `${fmtNum(s.fcrCount)} of ${fmtNum(s.ticketsSampled)} sampled`, (s.fcrRatePercent ?? 0) >= 65 ? 'success' : (s.fcrRatePercent ?? 0) >= 45 ? 'warn' : 'danger')}
      ${svgGauge(s.reopenRatePercent, 'Reopen Rate', `${fmtNum(s.reopenedCount)} reopened`, (s.reopenRatePercent ?? 0) <= 5 ? 'success' : (s.reopenRatePercent ?? 0) <= 12 ? 'warn' : 'danger')}
    </div>
    <div class="cw-kpi-grid">
      ${kpiCard('Tickets Sampled', fmtNum(s.ticketsSampled), { tone: 'info' })}
      ${kpiCard('Reopened Tickets', fmtNum(s.reopenedCount), { sub: `${s.reopenRatePercent ?? 0}% rate`, tone: (s.reopenedCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Board-Hop Escalations', fmtNum(s.escalatedCount), { sub: `${s.escalationRatePercent ?? 0}% rate`, tone: (s.escalatedCount ?? 0) > 0 ? 'warn' : 'success' })}
      ${kpiCard('Tech Ping-Pong', fmtNum(s.pingPongCount), { sub: `${s.pingPongRatePercent ?? 0}% rate`, tone: (s.pingPongCount ?? 0) > 0 ? 'warn' : 'success' })}
    </div>
    <div class="cw-card">
      <div class="cw-card-title"><span>Reopened / Escalated / Sampled Tickets (${rows.length})</span><span class="cw-subtitle">Click a row to inspect ticket</span></div>
      ${filterBarHtml('Filter company, board, owner, summary…')}
      ${
        rows.length === 0
          ? '<div class="cw-empty">No sampled tickets found in this period.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('ID', 'ticketId', true)}${sortTh('Company', 'companyName')}${sortTh('Board', 'board')}${sortTh('Owner', 'owner')}${sortTh('Summary', 'summary')}${sortTh('Reopens', 'reopenCount', true)}${sortTh('Hops', 'boardHopCount', true)}${sortTh('Reassigns', 'ownerChangeCount', true)}</tr></thead>
              <tbody>${rows
                .map(
                  (t: any) => `<tr class="clickable" data-inspect-ticket="${esc(t.ticketId)}">
                  <td class="cw-mono">#${esc(t.ticketId)}</td>
                  <td><strong>${esc(t.companyName)}</strong></td>
                  <td>${esc(t.board)}</td>
                  <td class="cw-mono">${esc(t.owner)}</td>
                  <td>${esc(t.summary)}</td>
                  <td class="cw-num">${t.reopenCount > 0 ? `<span class="cw-badge cw-badge-danger">${t.reopenCount}</span>` : '0'}</td>
                  <td class="cw-num">${fmtNum(t.boardHopCount)}</td>
                  <td class="cw-num">${fmtNum(t.ownerChangeCount)}</td>
                </tr>`
                )
                .join('')}</tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderExpenseAudit(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const pending = Array.isArray(d.pendingReports) ? d.pendingReports : [];
  const flagged = filterAndSortRows(d.flaggedEntries ?? [], ['member', 'companyName', 'type', 'status', 'issues']);
  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Total Expenses', fmtMoney(s.totalExpenseAmount), { sub: `${fmtNum(s.totalEntries)} entries`, tone: 'info' })}
      ${kpiCard('Pending Reports', fmtNum(s.pendingApprovalReportsCount), { sub: fmtMoney(s.pendingApprovalTotal), tone: (s.pendingApprovalReportsCount ?? 0) > 0 ? 'warn' : 'success' })}
      ${kpiCard('Uninvoiced Billable', fmtMoney(s.uninvoicedBillableTotal), { sub: `${fmtNum(s.uninvoicedBillableCount)} entries`, tone: (s.uninvoicedBillableCount ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Reimbursable Total', fmtMoney(s.reimbursableTotal), { sub: `High-val no notes: ${fmtNum(s.missingNotesHighValueCount)}` })}
    </div>
    ${
      pending.length > 0
        ? `<div class="cw-card">
            <div class="cw-card-title"><span>Unsubmitted / Pending Expense Reports (${pending.length})</span></div>
            <div class="cw-table-wrap"><table class="cw-table">
              <thead><tr><th>ID</th><th>Member</th><th>Period</th><th>Status</th><th class="cw-num">Total</th></tr></thead>
              <tbody>${pending
                .slice(0, 30)
                .map(
                  (r: any) => `<tr>
                  <td class="cw-mono">#${esc(r.id)}</td>
                  <td class="cw-mono"><strong>${esc(r.member)}</strong></td>
                  <td class="cw-mono">${esc(r.dateStart)} → ${esc(r.dateEnd)}</td>
                  <td><span class="cw-badge cw-badge-warn">${esc(r.status)}</span></td>
                  <td class="cw-num"><strong>${fmtMoney(r.total)}</strong></td>
                </tr>`
                )
                .join('')}</tbody>
            </table></div>
          </div>`
        : ''
    }
    <div class="cw-card">
      <div class="cw-card-title"><span>Flagged Expense Entries (${flagged.length})</span></div>
      ${filterBarHtml('Filter member, company, issue…')}
      ${
        flagged.length === 0
          ? '<div class="cw-empty">No flagged expense entries in this period.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr>${sortTh('Date', 'date')}${sortTh('Member', 'member')}${sortTh('Company', 'companyName')}${sortTh('Type', 'type')}${sortTh('Amount', 'amount', true)}${sortTh('Issues', 'issues')}</tr></thead>
              <tbody>${flagged
                .map(
                  (e: any) => `<tr>
                  <td class="cw-mono">${esc(e.date)}</td>
                  <td class="cw-mono"><strong>${esc(e.member)}</strong></td>
                  <td>${esc(e.companyName)}</td>
                  <td>${esc(e.type)}</td>
                  <td class="cw-num"><strong>${fmtMoney(e.amount)}</strong></td>
                  <td><span class="cw-badge cw-badge-danger">${esc(e.issues)}</span></td>
                </tr>`
                )
                .join('')}</tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderReconciliationHistory(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const runs = Array.isArray(d.runs) ? d.runs : [];
  const newlyDrifted = Array.isArray(d.newlyDrifted) ? d.newlyDrifted : [];
  const resolved = Array.isArray(d.resolvedSincePrevious) ? d.resolvedSincePrevious : [];
  return `
    <div class="cw-kpi-grid">
      ${kpiCard('Latest Monthly Leakage', fmtMoney(s.latestMonthlyLeakage), { sub: `${fmtNum(s.totalRuns)} saved runs`, tone: (s.latestMonthlyLeakage ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Monthly Leakage Recovered', fmtMoney(s.monthlyLeakageRecovered), { sub: `${fmtMoney(s.annualizedSavingsRecovered)}/yr annualized`, tone: (s.monthlyLeakageRecovered ?? 0) > 0 ? 'success' : 'info' })}
      ${kpiCard('Delta vs. Prior Run', s.deltaVsPreviousRun != null ? `${s.deltaVsPreviousRun >= 0 ? '+' : ''}${fmtMoney(s.deltaVsPreviousRun)}` : '—', { tone: (s.deltaVsPreviousRun ?? 0) > 0 ? 'danger' : 'success' })}
      ${kpiCard('Newly Drifted / Resolved', `${fmtNum(s.newlyDriftedCount)} / ${fmtNum(s.resolvedSincePreviousCount)}`, { tone: (s.newlyDriftedCount ?? 0) > 0 ? 'warn' : 'success' })}
    </div>
    ${
      runs.length >= 2
        ? `<div class="cw-spark-grid">${svgSparkCard('Monthly Leakage Trend', runs.map((r: any) => r.monthlyLeakage ?? 0), fmtMoney(s.latestMonthlyLeakage), 'var(--cw-danger)')}${svgSparkCard('Overbilling Trend', runs.map((r: any) => r.monthlyOverbill ?? 0), fmtMoney(s.latestMonthlyOverbill), 'var(--cw-warn)')}</div>`
        : ''
    }
    ${
      newlyDrifted.length > 0 || resolved.length > 0
        ? `<div class="cw-grid-2">
            <div class="cw-card"><div class="cw-card-title"><span>Newly Drifted Since Prior Run (${newlyDrifted.length})</span></div>
              ${newlyDrifted.length === 0 ? '<div class="cw-empty">None</div>' : newlyDrifted.map((x: any) => `<div style="font-size:12px;margin:4px 0"><span class="cw-badge cw-badge-danger">${esc(x.status)}</span> <strong>${esc(x.companyName)}</strong> — ${esc(x.product)} (${fmtMoney(x.monthlyLeakage || x.monthlyOverbill)})</div>`).join('')}
            </div>
            <div class="cw-card"><div class="cw-card-title"><span>Resolved Since Prior Run (${resolved.length})</span></div>
              ${resolved.length === 0 ? '<div class="cw-empty">None</div>' : resolved.map((x: any) => `<div style="font-size:12px;margin:4px 0"><span class="cw-badge cw-badge-success">FIXED</span> <strong>${esc(x.companyName)}</strong> — ${esc(x.product)}</div>`).join('')}
            </div>
          </div>`
        : ''
    }
    <div class="cw-card">
      <div class="cw-card-title"><span>Saved Reconciliation Run History (${runs.length})</span></div>
      ${
        runs.length === 0
          ? '<div class="cw-empty">No saved reconciliation runs yet. Run a Pax8/vendor diff in the Reconcile tab first.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr><th>Captured</th><th>Vendor</th><th>Scope</th><th class="cw-num">Matched</th><th class="cw-num">Under / Unbilled</th><th class="cw-num">Over / Orphan</th><th class="cw-num">Monthly Leakage</th></tr></thead>
              <tbody>${[...runs]
                .reverse()
                .map(
                  (r: any) => `<tr>
                  <td class="cw-mono">${fmtDate(r.capturedAt)}</td>
                  <td class="cw-mono">${esc(String(r.vendor ?? '').toUpperCase())}</td>
                  <td>${esc(r.companyScope || 'multi')}</td>
                  <td class="cw-num">${fmtNum(r.matchedCount)}</td>
                  <td class="cw-num">${fmtNum(r.underbilledCount)} / ${fmtNum(r.unbilledCount)}</td>
                  <td class="cw-num">${fmtNum(r.overbilledCount)} / ${fmtNum(r.orphanedCwCount)}</td>
                  <td class="cw-num"><strong>${fmtMoney(r.monthlyLeakage)}</strong></td>
                </tr>`
                )
                .join('')}</tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderAnomalyAlerts(d: Record<string, any>): string {
  const s = d.summary ?? {};
  const list = Array.isArray(d.anomalies) ? d.anomalies : [];
  return `
    <div class="cw-kpi-grid">
      ${kpiCard('System Status', String(s.status ?? 'healthy').toUpperCase(), { sub: `${fmtNum(s.criticalCount)} critical · ${fmtNum(s.warningCount)} warning`, tone: s.status === 'critical' ? 'danger' : s.status === 'warning' ? 'warn' : 'success' })}
      ${kpiCard('Open Non-Alert / Waiting', `${fmtNum(s.openNonAlertTickets)} / ${fmtNum(s.clientsWaiting)}`, { tone: (s.clientsWaiting ?? 0) >= 15 ? 'warn' : 'info' })}
      ${kpiCard('30d SLA Compliance', s.slaCompliancePct != null ? `${s.slaCompliancePct}%` : '—', { tone: (s.slaCompliancePct ?? 100) < 90 ? 'danger' : 'success' })}
      ${kpiCard('AR 90+ / Expiring MRR', `${fmtMoney(s.ar90Plus)}`, { sub: `Expiring <90d: ${fmtMoney(s.expiringMrr90d)}/mo · ${fmtNum(s.baselineSnapshotsUsed)} baseline snaps` })}
    </div>
    <div class="cw-card">
      <div class="cw-card-title"><span>Active KPI Anomalies &amp; Threshold Alerts (${list.length})</span></div>
      ${
        list.length === 0
          ? '<div class="cw-empty">All live KPIs are within thresholds and historical SQLite baselines.</div>'
          : `<div class="cw-table-wrap"><table class="cw-table">
              <thead><tr><th>Severity</th><th>Type</th><th>Metric</th><th class="cw-num">Current</th><th class="cw-num">Threshold / Base</th><th>Alert Detail</th><th>Next Tool</th></tr></thead>
              <tbody>${list
                .map(
                  (a: any) => `<tr>
                  <td><span class="cw-badge ${a.severity === 'critical' ? 'cw-badge-danger' : a.severity === 'warning' ? 'cw-badge-warn' : 'cw-badge-info'}">${esc(a.severity)}</span></td>
                  <td class="cw-mono">${esc(a.kind)}</td>
                  <td><strong>${esc(a.metric)}</strong></td>
                  <td class="cw-num">${esc(String(a.currentValue))}</td>
                  <td class="cw-num">${esc(String(a.thresholdOrBaseline))}</td>
                  <td>${esc(a.message)}</td>
                  <td class="cw-mono">${esc(a.recommendedTool)}</td>
                </tr>`
                )
                .join('')}</tbody>
            </table></div>`
      }
    </div>
  `;
}

function renderToolbar(): string {
  if (state.standaloneMode) return '';
  const boards = Array.isArray(state.homeData?.boards) ? state.homeData!.boards : [];
  const members = Array.isArray(state.homeData?.members) ? state.homeData!.members : [];
  const projects = Array.isArray(state.homeData?.projects) ? state.homeData!.projects : [];

  if (state.activeTab === 'profitability_matrix') {
    return `<div class="cw-toolbar">
      <label class="cw-field">From <input class="cw-input" id="f-from" type="date" value="${esc(state.filters.dateFrom)}" /></label>
      <label class="cw-field">To <input class="cw-input" id="f-to" type="date" value="${esc(state.filters.dateTo)}" /></label>
      <input class="cw-input" id="f-company" type="text" placeholder="Optional company filter…" style="width:170px" value="${esc(state.filters.companyName)}" />
      <label class="cw-field">Fallback Cost/hr <input class="cw-input" id="f-hourly-cost" type="number" min="0" style="width:76px" placeholder="e.g. 45" value="${esc(state.filters.hourlyCost)}" /></label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Run Portfolio EHR</button>
    </div>`;
  }

  if (state.activeTab === 'service_scorecard') {
    return `<div class="cw-toolbar">
      <label class="cw-field">From <input class="cw-input" id="f-from" type="date" value="${esc(state.filters.dateFrom)}" /></label>
      <label class="cw-field">To <input class="cw-input" id="f-to" type="date" value="${esc(state.filters.dateTo)}" /></label>
      <label class="cw-field">Exclude boards <input class="cw-input" id="f-exclude-boards" type="text" placeholder="e.g. Alerts, Patching" style="width:175px" value="${esc(state.filters.excludeBoards)}" /></label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Load Scorecard</button>
    </div>`;
  }

  if (state.activeTab === 'billing_leakage') {
    return `<div class="cw-toolbar">
      <label class="cw-field">From <input class="cw-input" id="f-from" type="date" value="${esc(state.filters.dateFrom)}" /></label>
      <label class="cw-field">To <input class="cw-input" id="f-to" type="date" value="${esc(state.filters.dateTo)}" /></label>
      <input class="cw-input" id="f-company" type="text" placeholder="Optional company filter…" style="width:170px" value="${esc(state.filters.companyName)}" />
      <label class="cw-field">Exclude boards <input class="cw-input" id="f-exclude-boards" type="text" placeholder="e.g. Alerts, Patching" style="width:160px" value="${esc(state.filters.excludeBoards)}" /></label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Run Leakage Audit</button>
    </div>`;
  }

  if (state.activeTab === 'project_portfolio') {
    return `<div class="cw-toolbar">
      <input class="cw-input" id="f-company" type="text" placeholder="Optional company filter…" style="width:180px" value="${esc(state.filters.companyName)}" />
      <label class="cw-field">Stalled days <input class="cw-input" id="f-stale" type="number" min="3" max="90" style="width:68px" value="${esc(state.filters.staleDays || '14')}" /></label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Load Portfolio</button>
    </div>`;
  }

  if (state.activeTab === 'reopen_audit') {
    return `<div class="cw-toolbar">
      <label class="cw-field">From <input class="cw-input" id="f-from" type="date" value="${esc(state.filters.dateFrom)}" /></label>
      <label class="cw-field">To <input class="cw-input" id="f-to" type="date" value="${esc(state.filters.dateTo)}" /></label>
      <label class="cw-field">Exclude boards <input class="cw-input" id="f-exclude-boards" type="text" placeholder="e.g. Alerts, Patching" style="width:175px" value="${esc(state.filters.excludeBoards)}" /></label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Run Reopen Audit</button>
    </div>`;
  }

  if (state.activeTab === 'expense_audit') {
    return `<div class="cw-toolbar">
      <label class="cw-field">From <input class="cw-input" id="f-from" type="date" value="${esc(state.filters.dateFrom)}" /></label>
      <label class="cw-field">To <input class="cw-input" id="f-to" type="date" value="${esc(state.filters.dateTo)}" /></label>
      <input class="cw-input" id="f-company" type="text" placeholder="Optional company filter…" style="width:175px" value="${esc(state.filters.companyName)}" />
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Audit Expenses</button>
    </div>`;
  }

  if (state.activeTab === 'reconciliation_history') {
    return `<div class="cw-toolbar">
      <label class="cw-field">Vendor <input class="cw-input" id="f-recon-vendor" type="text" placeholder="all or pax8 / m365_gdap" style="width:165px" value="${esc(state.filters.reconVendor)}" /></label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Load History</button>
    </div>`;
  }

  if (state.activeTab === 'anomaly_alerts') {
    return `<div class="cw-toolbar">
      <label class="cw-field">Exclude boards <input class="cw-input" id="f-exclude-boards" type="text" placeholder="e.g. Alerts, Patching" style="width:185px" value="${esc(state.filters.excludeBoards)}" /></label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Evaluate Anomalies</button>
    </div>`;
  }

  if (state.activeTab === 'executive_board_pack') {
    return `<div class="cw-toolbar">
      <label class="cw-field">From <input class="cw-input" id="f-from" type="date" value="${esc(state.filters.dateFrom)}" /></label>
      <label class="cw-field">To <input class="cw-input" id="f-to" type="date" value="${esc(state.filters.dateTo)}" /></label>
      <label class="cw-field">MSP Name <input class="cw-input" id="f-qbr-msp" type="text" placeholder="Leadership Brand" style="width:140px" value="${esc(state.filters.qbrMspName)}" /></label>
      <label class="cw-field">Exclude boards <input class="cw-input" id="f-exclude-boards" type="text" placeholder="Alerts, Patching" style="width:155px" value="${esc(state.filters.excludeBoards)}" /></label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Generate Board Pack (HTML/PDF)</button>
    </div>`;
  }

  if (state.activeTab === 'kpi_trends') {
    return `<div class="cw-toolbar">
      <label class="cw-field">Days
        <select class="cw-select" id="f-trend-days">
          ${['7', '14', '30', '60']
            .map((v) => `<option value="${v}" ${state.filters.trendDays === v ? 'selected' : ''}>${v} days</option>`)
            .join('')}
        </select>
      </label>
      <label class="cw-field">Exclude boards
        <input class="cw-input" id="f-exclude-boards" type="text" placeholder="e.g. Alerts, Patching" style="width:180px" value="${esc(state.filters.excludeBoards)}" />
      </label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Load Trends</button>
      <button class="cw-btn" id="btn-capture-snapshot">Capture Snapshot</button>
    </div>`;
  }

  if (state.activeTab === 'qbr_pack') {
    return `<div class="cw-toolbar">
      <input class="cw-input" id="f-company" type="text" placeholder="Client company name…" style="min-width:190px;flex:1" value="${esc(state.filters.companyName)}" />
      <label class="cw-field">From <input class="cw-input" id="f-from" type="date" value="${esc(state.filters.dateFrom)}" /></label>
      <label class="cw-field">To <input class="cw-input" id="f-to" type="date" value="${esc(state.filters.dateTo)}" /></label>
      <label class="cw-field">MSP Name <input class="cw-input" id="f-qbr-msp" type="text" placeholder="Optional brand" style="width:130px" value="${esc(state.filters.qbrMspName)}" /></label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Generate Client-Safe QBR</button>
    </div>`;
  }

  if (state.activeTab === 'license_reconciliation') {
    return `<div class="cw-toolbar">
      <label class="cw-field">Vendor
        <select class="cw-select" id="f-recon-vendor">
          ${RECON_VENDORS.map(
            ([v, label]) => `<option value="${v}" ${state.filters.reconVendor === v ? 'selected' : ''}>${label}</option>`
          ).join('')}
        </select>
      </label>
      <input class="cw-input" id="f-company" type="text" placeholder="Optional company filter…" style="width:170px" value="${esc(state.filters.companyName)}" />
      <input class="cw-input" id="f-recon-prod" type="text" placeholder="Product search (e.g. 365)…" style="width:170px" value="${esc(state.filters.reconProductSearch)}" />
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Reconcile / Baseline</button>
    </div>`;
  }

  if (state.activeTab === 'ticket_aging') {
    return `<div class="cw-toolbar">
      <label class="cw-field">Exclude boards
        <input class="cw-input" id="f-exclude-boards" type="text" placeholder="e.g. Alerts, Patching" style="width:190px" value="${esc(state.filters.excludeBoards)}" />
      </label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Load Aging</button>
    </div>`;
  }

  if (state.activeTab === 'daily_standup') {
    return `<div class="cw-toolbar">
      <label class="cw-field">Member
        <select class="cw-select" id="f-member">
          ${members
            .map(
              (m: any) =>
                `<option value="${esc(m.identifier)}" ${m.identifier === state.filters.memberSearch ? 'selected' : ''}>${esc(m.identifier)}${m.name ? ` — ${esc(m.name)}` : ''}</option>`
            )
            .join('')}
        </select>
      </label>
      <label class="cw-field">Date <input class="cw-input" id="f-to" type="date" value="${esc(state.filters.dateTo)}" /></label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Load Standup</button>
    </div>`;
  }

  if (state.activeTab === 'ar_aging' || state.activeTab === 'asset_health') {
    return `<div class="cw-toolbar">
      <input class="cw-input" id="f-company" type="text" placeholder="Optional company filter (blank = all)…" style="width:240px" value="${esc(state.filters.companyName)}" />
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Run Report</button>
    </div>`;
  }

  if (state.activeTab === 'sales_pipeline') {
    return `<div class="cw-toolbar">
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Refresh Pipeline</button>
    </div>`;
  }

  if (state.activeTab === 'company_360') {
    return `<div class="cw-toolbar">
      <input class="cw-input" id="f-company" type="text" placeholder="Enter company name (exact or partial)…" style="flex:1;min-width:220px" value="${esc(state.filters.companyName)}" />
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Load Company 360°</button>
    </div>`;
  }

  if (state.activeTab === 'project_health') {
    return `<div class="cw-toolbar">
      ${
        projects.length > 0
          ? `<label class="cw-field">Active Project
              <select class="cw-select" id="f-project-select" style="max-width:280px">
                <option value="">Select active project…</option>
                ${projects
                  .map(
                    (p: any) =>
                      `<option value="${esc(p.id)}" ${String(p.id) === state.filters.projectId ? 'selected' : ''}>#${esc(p.id)} ${esc(p.name)}${p.company ? ` (${esc(p.company)})` : ''}</option>`
                  )
                  .join('')}
              </select>
            </label>`
          : ''
      }
      <label class="cw-field">or Project ID
        <input class="cw-input" id="f-project-id" type="number" min="1" style="width:90px" placeholder="ID" value="${esc(state.filters.projectId)}" />
      </label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Load Project</button>
    </div>`;
  }

  if (state.activeTab === 'agreement_ehr') {
    return `<div class="cw-toolbar">
      <label class="cw-field">Agreement ID
        <input class="cw-input" id="f-agreement-id" type="number" min="1" style="width:96px" placeholder="ID" value="${esc(state.filters.agreementId)}" />
      </label>
      <label class="cw-field">From <input class="cw-input" id="f-from" type="date" value="${esc(state.filters.dateFrom)}" /></label>
      <label class="cw-field">To <input class="cw-input" id="f-to" type="date" value="${esc(state.filters.dateTo)}" /></label>
      <label class="cw-field">Fallback Cost/hr
        <input class="cw-input" id="f-hourly-cost" type="number" min="0" style="width:76px" placeholder="optional" value="${esc(state.filters.hourlyCost)}" />
      </label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Calculate EHR</button>
    </div>`;
  }

  if (state.activeTab === 'compare_periods') {
    return `<div class="cw-toolbar">
      <label class="cw-field">Current <input class="cw-input" id="f-from" type="date" value="${esc(state.filters.dateFrom)}" /> → <input class="cw-input" id="f-to" type="date" value="${esc(state.filters.dateTo)}" /></label>
      <label class="cw-field">Previous <input class="cw-input" id="f-prev-from" type="date" value="${esc(state.filters.prevFrom)}" /> → <input class="cw-input" id="f-prev-to" type="date" value="${esc(state.filters.prevTo)}" /></label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Compare</button>
    </div>`;
  }

  if (state.activeTab === 'board_health') {
    return `<div class="cw-toolbar">
      <label class="cw-field">Board
        <select class="cw-select" id="f-board">
          ${boards
            .map(
              (b: any) =>
                `<option value="${esc(b.name)}" ${b.name === state.filters.boardName ? 'selected' : ''}>${esc(b.name)}</option>`
            )
            .join('')}
        </select>
      </label>
      <label class="cw-field">Stale days
        <input class="cw-input" id="f-stale" type="number" min="1" max="180" style="width:68px" value="${esc(state.filters.staleDays)}" />
      </label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Refresh Board</button>
    </div>`;
  }

  if (
    state.activeTab === 'time_summary' ||
    state.activeTab === 'timesheet_audit' ||
    state.activeTab === 'time_hygiene' ||
    state.activeTab === 'team_availability' ||
    state.activeTab === 'sla' ||
    state.activeTab === 'service_noise'
  ) {
    const showExclude = state.activeTab === 'sla' || state.activeTab === 'service_noise';
    return `<div class="cw-toolbar">
      <label class="cw-field">From <input class="cw-input" id="f-from" type="date" value="${esc(state.filters.dateFrom)}" /></label>
      <label class="cw-field">To <input class="cw-input" id="f-to" type="date" value="${esc(state.filters.dateTo)}" /></label>
      ${
        state.activeTab === 'time_summary' || state.activeTab === 'time_hygiene'
          ? `<label class="cw-field">Member
              <select class="cw-select" id="f-member">
                <option value="">All Active Team</option>
                ${members
                  .map(
                    (m: any) =>
                      `<option value="${esc(m.identifier)}" ${m.identifier === state.filters.memberSearch ? 'selected' : ''}>${esc(m.identifier)}${m.name ? ` — ${esc(m.name)}` : ''}</option>`
                  )
                  .join('')}
              </select>
            </label>`
          : ''
      }
      ${
        showExclude
          ? `<label class="cw-field">Exclude boards
              <input class="cw-input" id="f-exclude-boards" type="text" placeholder="e.g. Alerts, Patching" style="width:165px" value="${esc(state.filters.excludeBoards)}" />
            </label>`
          : ''
      }
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Load</button>
    </div>`;
  }

  if (state.activeTab === 'renewal_radar') {
    return `<div class="cw-toolbar">
      <label class="cw-field">Lookahead days
        <input class="cw-input" id="f-days-ahead" type="number" min="7" max="365" style="width:76px" value="${esc(state.filters.daysAhead)}" />
      </label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Scan Renewals</button>
    </div>`;
  }

  if (state.activeTab === 'search') {
    return `<div class="cw-toolbar">
      <input class="cw-input" id="f-search" type="text" placeholder="Search ticket #, company, contact email, hostname, serial…" style="flex:1;min-width:220px" value="${esc(state.filters.searchQuery)}" />
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Search</button>
    </div>`;
  }

  if (state.activeTab === 'client_risk' || state.activeTab === 'tech_workload') {
    return `<div class="cw-toolbar">
      <label class="cw-field">Exclude boards
        <input class="cw-input" id="f-exclude-boards" type="text" placeholder="e.g. Alerts, Patching" style="width:185px" value="${esc(state.filters.excludeBoards)}" />
      </label>
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Refresh</button>
    </div>`;
  }

  if (state.activeTab === 'billing_wip' || state.activeTab === 'csat') {
    return `<div class="cw-toolbar">
      <button class="cw-btn cw-btn-primary" id="btn-run-tab">Refresh</button>
    </div>`;
  }

  return '';
}

function renderDrawer(): string {
  const dr = state.drawer;
  if (!dr) return '';

  let bodyHtml = '';
  if (dr.loading) {
    bodyHtml = '<div class="cw-loading"><div class="cw-spinner"></div><span>Loading details…</span></div>';
  } else if (dr.error) {
    bodyHtml = `<div class="cw-error">${esc(dr.error)}</div>`;
  } else if (dr.kind === 'ticket' && dr.data) {
    const tk = dr.data.ticket ?? {};
    const notes = Array.isArray(dr.data.notes?.data) ? dr.data.notes.data : [];
    const tasks = Array.isArray(dr.data.tasks?.data) ? dr.data.tasks.data : [];
    const configs = Array.isArray(dr.data.configurations?.data) ? dr.data.configurations.data : [];
    const docs = Array.isArray(dr.data.documents?.data) ? dr.data.documents.data : [];
    bodyHtml = `
      <div class="cw-kpi-grid" style="grid-template-columns:repeat(2,1fr)">
        ${kpiCard('Status', String(tk.status?.name ?? '—'))}
        ${kpiCard('Priority', String(tk.priority?.name ?? '—'))}
        ${kpiCard('Company', String(tk.company?.name ?? '—'))}
        ${kpiCard('Hours', `${fmtNum(tk.actualHours)} / ${fmtNum(tk.budgetHours)}h`)}
      </div>
      ${
        configs.length > 0
          ? `<h4 style="margin:10px 0 6px;font-size:12px">Attached Configurations (${configs.length})</h4>
            <div class="cw-pill-row">
              ${configs
                .slice(0, 12)
                .map(
                  (c: any) =>
                    `<span class="cw-badge cw-badge-info">${esc(c.name ?? c.deviceIdentifier ?? `#${c.id}`)}${c.type?.name ? ` · ${esc(c.type.name)}` : ''}</span>`
                )
                .join('')}
            </div>`
          : ''
      }
      ${
        docs.length > 0
          ? `<h4 style="margin:10px 0 6px;font-size:12px">Attached Documents (${docs.length})</h4>
            <div class="cw-pill-row">
              ${docs
                .slice(0, 10)
                .map(
                  (doc: any) =>
                    `<span class="cw-badge cw-badge-neutral">${esc(doc.fileName ?? doc.title ?? `#${doc.id}`)}</span>`
                )
                .join('')}
            </div>`
          : ''
      }
      ${
        tasks.length > 0
          ? `<h4 style="margin:10px 0 6px;font-size:12px">Tasks (${tasks.length})</h4>
            ${tasks
              .slice(0, 15)
              .map(
                (t: any) =>
                  `<div class="cw-note">${t.closedFlag ? '☑' : '☐'} ${esc(t.notes || t.summary)}</div>`
              )
              .join('')}`
          : ''
      }
      <h4 style="margin:12px 0 6px;font-size:12px">Notes (${notes.length})</h4>
      ${
        hasWriteScope('notes') && tk.id
          ? `<div class="cw-card" style="margin-bottom:10px;padding:10px">
              <div style="font-size:11px;font-weight:700;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center">
                <span>Add Internal-Only Note (Dry-Run &rarr; Confirm)</span>
                <span class="cw-badge cw-badge-warn">Internal Only · No Client Email</span>
              </div>
              <textarea class="cw-textarea" id="f-drawer-note" style="min-height:56px" placeholder="Draft internal analysis note for Ticket #${esc(tk.id)}…">${esc(state.drawerNoteText)}</textarea>
              ${
                state.drawerNotePreview && state.drawerNotePreview.ticketId === tk.id
                  ? `<div class="cw-banner-warn" style="margin-top:8px;margin-bottom:6px">
                      <strong>Dry-Run Staged</strong> (expires ${esc(state.drawerNotePreview.expiresAt.slice(11, 19))}Z). Review above before confirming.
                    </div>
                    <div style="display:flex;gap:6px">
                      <button class="cw-btn cw-btn-primary cw-btn-sm" id="btn-confirm-note" data-ticket-id="${esc(tk.id)}">Confirm &amp; Post Internal Note</button>
                      <button class="cw-btn cw-btn-sm" id="btn-cancel-note">Cancel</button>
                    </div>`
                  : `<div style="margin-top:6px"><button class="cw-btn cw-btn-sm" id="btn-stage-note" data-ticket-id="${esc(tk.id)}">Preview Dry-Run Note</button></div>`
              }
            </div>`
          : ''
      }
      ${
        notes.length === 0
          ? '<div class="cw-empty">No notes recorded.</div>'
          : notes
              .slice(0, 20)
              .map(
                (n: any) => `<div class="cw-note">
                  <div class="cw-note-meta"><span>${esc(n.member?.identifier ?? n.contact?.name ?? n.originalAuthor ?? 'System')}</span><span>${esc(n.noteType ?? '')}</span></div>
                  <div>${esc(n.text)}</div>
                </div>`
              )
              .join('')
      }
    `;
  } else if (dr.kind === 'agreement' && dr.data) {
    const ag = dr.data.agreement ?? {};
    const sum = dr.data.additionsSummary ?? {};
    const items = Array.isArray(dr.data.additions?.data) ? dr.data.additions.data : [];
    bodyHtml = `
      <div class="cw-kpi-grid" style="grid-template-columns:repeat(2,1fr)">
        ${kpiCard('Base Bill', fmtMoney(ag.billAmount))}
        ${kpiCard('Additions Price', fmtMoney(sum.totalExtPrice), { sub: `Cost: ${fmtMoney(sum.totalExtCost)}` })}
      </div>
      ${
        !state.standaloneMode && ag.id
          ? `<div style="margin-bottom:10px"><button class="cw-btn cw-btn-primary cw-btn-sm" data-analyze-agreement="${esc(ag.id)}">Analyze Profitability (EHR)</button></div>`
          : ''
      }
      <h4 style="margin:10px 0 6px;font-size:12px">Active Additions (${items.length})</h4>
      <div class="cw-table-wrap"><table class="cw-table">
        <thead><tr><th>Product</th><th class="cw-num">Qty</th><th class="cw-num">Ext Price</th></tr></thead>
        <tbody>
          ${items
            .slice(0, 30)
            .map(
              (i: any) => `<tr>
              <td>${esc(i.product?.identifier ?? i.description ?? '—')}</td>
              <td class="cw-num">${fmtNum(i.billedQuantity ?? i.quantity)}</td>
              <td class="cw-num">${fmtMoney(i.extPrice)}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table></div>
    `;
  } else if (dr.kind === 'company' && dr.data) {
    bodyHtml = renderCompanyOverview(dr.data);
  } else if (dr.kind === 'opportunity' && dr.data) {
    const opp = dr.data.opportunity ?? {};
    const rawFc = dr.data.forecast?.data;
    const fc = Array.isArray(rawFc) ? (rawFc[0] ?? {}) : (rawFc ?? {});
    const fcRev = (v: any) => (typeof v === 'number' ? v : typeof v?.revenue === 'number' ? v.revenue : undefined);
    const fcTotal =
      fcRev(fc.openRevenue) ?? fcRev(fc.forecastRevenueTotals) ?? fcRev(fc.inclusiveRevenueTotals) ?? fc.forecastTotalWithTaxes;
    const fcMargin =
      typeof fc.openRevenue?.margin === 'number'
        ? fc.openRevenue.margin
        : typeof fc.forecastRevenueTotals?.margin === 'number'
          ? fc.forecastRevenueTotals.margin
          : undefined;
    const items = Array.isArray(fc.forecastItems) ? fc.forecastItems : [];
    const notes = Array.isArray(dr.data.notes?.data) ? dr.data.notes.data : [];
    bodyHtml = `
      <div class="cw-kpi-grid" style="grid-template-columns:repeat(2,1fr)">
        ${kpiCard('Stage', String(opp.stage?.name ?? '—'))}
        ${kpiCard('Probability', String(opp.probability?.name ?? '—'))}
        ${kpiCard('Forecast Total', fmtMoney(fcTotal), { sub: fcMargin != null ? `Margin: ${fmtMoney(fcMargin)}` : undefined })}
        ${kpiCard('Recurring Total', fmtMoney(fc.recurringTotal ?? 0))}
      </div>
      ${
        items.length > 0
          ? `<h4 style="margin:12px 0 6px;font-size:12px">Forecast Line Items (${items.length})</h4>
             <div class="cw-table-wrap"><table class="cw-table">
               <thead><tr><th>Item</th><th>Type</th><th class="cw-num">Revenue</th><th class="cw-num">Margin</th></tr></thead>
               <tbody>
                 ${items
                   .slice(0, 20)
                   .map(
                     (it: any) => `<tr>
                     <td>${esc(it.catalogItem?.identifier ?? it.forecastDescription ?? '—')}</td>
                     <td>${esc(it.forecastType ?? '')}</td>
                     <td class="cw-num">${fmtMoney(it.revenue)}</td>
                     <td class="cw-num">${fmtMoney(it.margin)}</td>
                   </tr>`
                   )
                   .join('')}
               </tbody>
             </table></div>`
          : ''
      }
      <h4 style="margin:12px 0 6px;font-size:12px">Sales Notes (${notes.length})</h4>
      ${
        notes.length === 0
          ? '<div class="cw-empty">No sales notes recorded.</div>'
          : notes
              .slice(0, 20)
              .map(
                (n: any) => `<div class="cw-note">
                  <div class="cw-note-meta"><span>${esc(n.enteredBy ?? '')}</span><span>${esc(n.type?.name ?? '')}</span></div>
                  <div>${esc(n.text)}</div>
                </div>`
              )
              .join('')
      }
    `;
  } else if (dr.kind === 'project' && dr.data) {
    bodyHtml = renderProjectOverview(dr.data);
  }

  return `
    <div class="cw-drawer-backdrop" id="drawer-backdrop">
      <div class="cw-drawer">
        <div class="cw-drawer-head">
          <strong>${esc(dr.title)}</strong>
          <div class="cw-actions">
            ${
              canUpdateContext && !dr.loading && dr.data && (dr.kind === 'ticket' || dr.kind === 'company')
                ? '<button class="cw-btn cw-btn-sm" id="btn-pin-drawer">Pin to chat</button>'
                : ''
            }
            <button class="cw-btn cw-btn-sm" id="btn-close-drawer">Close</button>
          </div>
        </div>
        <div class="cw-drawer-body">${bodyHtml}</div>
      </div>
    </div>
  `;
}

function viewHeading(d?: Record<string, any>): { title: string; subtitle: string } {
  switch (d?._view) {
    case 'executive_home':
      return { title: 'ConnectWise PSA Dashboard', subtitle: 'Live read-only operations & finance overview' };
    case 'board_health':
      return { title: `Board Health — ${d.board?.name ?? 'Service Board'}`, subtitle: 'Queue depth, SLA risk, unassigned & stale tickets' };
    case 'service_noise_report':
      return { title: 'Service Desk Noise-Reduction Report', subtitle: `${d.filter?.dateFrom ?? ''} → ${d.filter?.dateTo ?? ''}` };
    case 'ticket_aging':
      return { title: 'Open Ticket Aging & Client-Waiting Report', subtitle: 'Age buckets, customer replies waiting, and over-budget queues' };
    case 'ar_aging':
      return { title: 'Accounts Receivable (AR) Aging Ledger', subtitle: `As of ${d.asOfDate ?? ''}` };
    case 'sales_pipeline':
      return { title: 'Sales Pipeline & Weighted Forecast', subtitle: 'Open opportunities, weighted revenue, recurring MRR & close months' };
    case 'asset_health':
      return { title: 'IT Asset, Warranty & Backup Health Audit', subtitle: 'Active configurations, warranty expirations, backup failures & OS mix' };
    case 'member_daily_brief':
      return { title: `Daily Standup — ${d.member?.name || d.member?.identifier || 'Member'}`, subtitle: `Date: ${d.date ?? ''}` };
    case 'member_time_summary':
      return { title: `Time & Utilization — ${d.scope?.identifier ?? 'Team'}`, subtitle: `${d.dateRange?.dateFrom ?? ''} → ${d.dateRange?.dateTo ?? ''}` };
    case 'timesheet_audit':
      return { title: 'Timesheet Compliance Audit', subtitle: 'Missing, rejected, open & pending approval sheets' };
    case 'time_entry_audit':
      return { title: 'Time Entry Hygiene Audit', subtitle: `${d.dateRange?.dateFrom ?? ''} → ${d.dateRange?.dateTo ?? ''}` };
    case 'billing_wip':
      return { title: 'Billing & Work-in-Progress (WIP)', subtitle: 'Unbilled billable time, expenses & unposted accounting batches' };
    case 'team_availability':
      return { title: 'Team Dispatch Availability', subtitle: `${d.dateRange?.dateFrom ?? ''} → ${d.dateRange?.dateTo ?? ''}` };
    case 'survey_results':
      return { title: 'CSAT Survey Results', subtitle: 'Satisfaction scores, follow-up requests & client comments' };
    case 'company_overview':
      return { title: `Company 360° — ${d.company?.name ?? 'Client'}`, subtitle: 'Agreements, open tickets, projects, AR & assets' };
    case 'agreement_profitability':
      return { title: `Agreement Profitability — ${d.agreement?.name ?? ''}`, subtitle: `${d.period?.dateFrom ?? ''} → ${d.period?.dateTo ?? ''}` };
    case 'project_overview':
      return { title: `Project Health — ${d.project?.name ?? ''}`, subtitle: 'Hours burn, phases, deadlines & ticket completion' };
    case 'sla_performance':
      return { title: 'SLA Performance Report', subtitle: `${d.filter?.dateFrom ?? ''} → ${d.filter?.dateTo ?? ''}` };
    case 'renewal_radar':
      return { title: 'Renewal & Expiration Radar', subtitle: `${d.window?.pastDate ?? ''} → ${d.window?.futureDate ?? ''}` };
    case 'tech_workload':
      return { title: 'Technician Workload Distribution', subtitle: 'Open service/project tickets, scheduled & logged hours' };
    case 'client_risk_radar':
      return { title: 'Client Risk & Account Health Radar', subtitle: 'Combined SLA breach, stale ticket & overdue AR score' };
    case 'compare_periods':
      return { title: 'Period-over-Period Comparison', subtitle: 'Volume, SLA compliance, resolution time & billable hours' };
    case 'kpi_trends':
      return { title: 'KPI Trends & Daily Velocity', subtitle: 'Tickets opened vs. closed, daily billable hours & SQLite snapshots' };
    case 'qbr_pack':
      return { title: `Client-Safe QBR Pack — ${d.company?.name ?? 'Client'}`, subtitle: `${d.period?.dateFrom ?? ''} → ${d.period?.dateTo ?? ''} (Costs & internal notes excluded)` };
    case 'license_reconciliation':
      return {
        title: `License Reconciliation (${String(d.vendor ?? 'pax8').toUpperCase()})`,
        subtitle: d.mode === 'diff' ? 'Vendor vs. ConnectWise Agreement Additions billing audit' : 'ConnectWise active recurring additions baseline',
      };
    case 'profitability_matrix':
      return {
        title: 'Portfolio Agreement Profitability Matrix',
        subtitle: `${d.period?.dateFrom ?? ''} → ${d.period?.dateTo ?? ''} · EHR, Tool COGS, Labor & Margin across all clients`,
      };
    case 'service_scorecard':
      return {
        title: 'Service Desk & Technician Scorecard',
        subtitle: `${d.period?.dateFrom ?? ''} → ${d.period?.dateTo ?? ''} · Kill Rate, Same-Day Resolution, SLA & Utilization`,
      };
    case 'billing_leakage':
      return {
        title: 'Billing & Revenue Leakage Audit',
        subtitle: `${d.period?.dateFrom ?? ''} → ${d.period?.dateTo ?? ''} · Unagreed free work, DoNotBill cost adds, expired agreements & uninvoiced products`,
      };
    case 'project_portfolio':
      return {
        title: 'Project Portfolio Health & Burn',
        subtitle: 'Active projects budget burn %, fixed-fee EHR, past-due & stalled detection',
      };
    case 'reopen_audit':
      return {
        title: 'Ticket Reopen, FCR & Escalation Audit',
        subtitle: `${d.period?.dateFrom ?? ''} → ${d.period?.dateTo ?? ''} · Audit-trail reopen rate, FCR % & ping-pong analysis`,
      };
    case 'expense_audit':
      return {
        title: 'Expense & Reimbursement Audit',
        subtitle: `${d.period?.dateFrom ?? ''} → ${d.period?.dateTo ?? ''} · Pending reports, reimbursables & uninvoiced billable expenses`,
      };
    case 'reconciliation_history':
      return {
        title: 'License Reconciliation History & Recovery',
        subtitle: `Vendor: ${String(d.vendorFilter ?? 'all').toUpperCase()} · Longitudinal leakage recovery & drift diff`,
      };
    case 'anomaly_alerts':
      return {
        title: 'Proactive KPI Anomaly & Threshold Alerts',
        subtitle: 'Live ConnectWise KPIs vs. executive thresholds & SQLite baseline',
      };
    case 'executive_board_pack':
      return {
        title: `Internal Executive Board Pack — ${d.mspName ?? 'Leadership'}`,
        subtitle: `${d.period?.dateFrom ?? ''} → ${d.period?.dateTo ?? ''} · Confidential Profitability, Leakage, Service & AR Rollup`,
      };
    case 'write_audit_log':
      return {
        title: 'Controlled Write Audit Log',
        subtitle: 'Local SQLite before/after audit log for opt-in ConnectWise writes',
      };
    case 'global_search':
      return { title: 'ConnectWise Global Search', subtitle: `Query: "${d.query ?? ''}"` };
    default:
      return { title: 'ConnectWise PSA', subtitle: 'Read-only MCP view' };
  }
}

function renderPresetBar(): string {
  if (state.standaloneMode) return '';
  return `<div class="cw-preset-bar">
    <span>Presets:</span>
    ${state.presets
      .map(
        (p) => `<span class="cw-preset-chip" data-apply-preset="${esc(p.id)}">
          <span>${esc(p.name)}</span>
          ${!p.builtin ? `<button class="cw-preset-del" data-del-preset="${esc(p.id)}" title="Delete preset">&times;</button>` : ''}
        </span>`
      )
      .join('')}
    <button class="cw-btn cw-btn-sm" id="btn-save-preset">+ Save View</button>
  </div>`;
}

function renderCommandPaletteListHtml(): string {
  const q = state.cmdkQuery.trim();
  const qLow = q.toLowerCase();
  const ticketMatch = /^#?(\d{3,9})$/.exec(q);

  const items: Array<{ label: string; meta: string; attrs: string }> = [];
  if (ticketMatch) {
    items.push({
      label: `Inspect Ticket #${ticketMatch[1]}`,
      meta: 'Ticket Drawer',
      attrs: `data-cmdk-ticket="${esc(ticketMatch[1])}"`,
    });
  }
  if (q.length >= 2 && !ticketMatch) {
    items.push({
      label: `Global Search "${q}"`,
      meta: 'Search all ConnectWise entities',
      attrs: `data-cmdk-search="${esc(q)}"`,
    });
    items.push({
      label: `Open Company 360° for "${q}"`,
      meta: 'Company 360°',
      attrs: `data-cmdk-company="${esc(q)}"`,
    });
  }

  for (const [id, label] of ALL_DASHBOARD_TABS) {
    if (!qLow || label.toLowerCase().includes(qLow) || id.toLowerCase().includes(qLow)) {
      items.push({
        label: `Go to ${label}`,
        meta: 'Tab',
        attrs: `data-cmdk-tab="${esc(id)}"`,
      });
    }
  }

  const actions: Array<[string, string, string]> = [
    ['Capture KPI Snapshot Now', 'SQLite History', 'snapshot'],
    ['Diagnostics & Flush Cache', 'Server Health', 'diagnostics'],
    ['Export Current View (CSV)', 'Download', 'export_csv'],
    ['Export Current View (Markdown)', 'Download', 'export_md'],
  ];
  for (const [label, meta, act] of actions) {
    if (!qLow || label.toLowerCase().includes(qLow) || meta.toLowerCase().includes(qLow)) {
      items.push({ label, meta, attrs: `data-cmdk-action="${act}"` });
    }
  }

  return items.length === 0
    ? '<div class="cw-empty">No matching commands.</div>'
    : items
        .slice(0, 14)
        .map(
          (it) => `<button class="cw-cmdk-item" ${it.attrs}>
            <span>${esc(it.label)}</span>
            <span class="cw-subtitle" style="margin:0">${esc(it.meta)}</span>
          </button>`
        )
        .join('');
}

function renderCommandPalette(): string {
  if (!state.cmdkOpen) return '';
  return `<div class="cw-cmdk-backdrop" id="cmdk-backdrop">
    <div class="cw-cmdk-modal">
      <input class="cw-cmdk-input" id="f-cmdk-input" type="text" placeholder="Jump to any tab, type #ticketID, company name, or action…" value="${esc(state.cmdkQuery)}" />
      <div class="cw-cmdk-list" id="cmdk-list">${renderCommandPaletteListHtml()}</div>
    </div>
  </div>`;
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;

  const heading = viewHeading(state.viewData);
  const exportable = !state.loading ? extractExportableTableCached(state.viewData) : null;
  const hasExportRows = Boolean(exportable && exportable.rows.length > 0);
  const visibleGroups = getVisibleWorkspaceGroups();
  const activeGrpObj =
    visibleGroups.find((g) => g.id === state.activeGroup) ?? visibleGroups[0]!;
  const activeProfileName = state.homeData?.activeProfile?.profile;
  const availProfiles: string[] = Array.isArray(state.homeData?.availableProfiles)
    ? state.homeData.availableProfiles
    : [];

  const showTruncatedBanner = !state.loading && isViewTruncated(state.viewData);

  const sidebarHtml = !state.standaloneMode
    ? `<aside class="cw-sidebar" aria-label="Dashboard Workspaces">
        ${visibleGroups.map(
          (g) => `<div>
            <div class="cw-nav-group-title">${esc(g.label)}</div>
            ${g.tabs
              .map(
                ([id, label]) =>
                  `<button class="cw-nav-item ${state.activeTab === id ? 'active' : ''}" data-switch-tab="${esc(id)}">${esc(label)}</button>`
              )
              .join('')}
          </div>`
        ).join('')}
      </aside>`
    : '';

  const compactNavHtml = !state.standaloneMode
    ? `<div class="cw-compact-nav">
        <div class="cw-group-pills">
          ${visibleGroups.map(
            (g) =>
              `<button class="cw-group-pill ${state.activeGroup === g.id ? 'active' : ''}" data-switch-group="${esc(g.id)}">${esc(g.label)}</button>`
          ).join('')}
        </div>
        <div class="cw-tabs">
          ${activeGrpObj.tabs
            .map(
              ([id, label]) =>
                `<button class="cw-tab ${state.activeTab === id ? 'active' : ''}" data-switch-tab="${esc(id)}">${esc(label)}</button>`
            )
            .join('')}
        </div>
      </div>`
    : '';

  root.innerHTML = `
    <div class="cw-shell">
      <div class="cw-header">
        <div>
          <div class="cw-title-group">
            ${
              !state.standaloneMode
                ? `<button class="cw-btn cw-btn-sm" id="btn-toggle-sidebar" title="Toggle workspace sidebar">${state.sidebarCollapsed ? '☰' : '«'}</button>`
                : ''
            }
            <h1 class="cw-title">${esc(heading.title)}</h1>
            ${
              isWriteModeEnabled()
                ? `<span class="cw-badge cw-badge-warn" title="Opt-in write tools active (dry-run -> confirm required)">Write Mode: ${esc(getWriteScopes().join(', '))}</span>`
                : '<span class="cw-badge cw-badge-neutral">Read-Only</span>'
            }
            ${
              availProfiles.length > 1
                ? `<select class="cw-select" id="f-profile-switch" title="Switch ConnectWise Keychain profile" style="padding:2px 6px;font-size:11px">
                    ${availProfiles
                      .map(
                        (p) =>
                          `<option value="${esc(p)}" ${p === activeProfileName ? 'selected' : ''}>Profile: ${esc(p)}</option>`
                      )
                      .join('')}
                  </select>`
                : activeProfileName
                  ? `<span class="cw-badge cw-badge-info">${esc(activeProfileName)}</span>`
                  : ''
            }
          </div>
          <div class="cw-subtitle">${esc(heading.subtitle)}</div>
        </div>
        <div class="cw-actions">
          ${
            !state.standaloneMode
              ? '<button class="cw-btn cw-btn-sm" id="btn-open-cmdk" title="Command Palette (⌘K)">Jump <span class="cw-kbd">⌘K</span></button>'
              : ''
          }
          ${
            hasExportRows
              ? '<button class="cw-btn cw-btn-sm" id="btn-export-csv">Export CSV</button><button class="cw-btn cw-btn-sm" id="btn-export-md">Export MD</button>'
              : ''
          }
          ${
            canUpdateContext && state.viewData && !state.loading
              ? '<button class="cw-btn cw-btn-sm" id="btn-pin-view">Pin to chat</button>'
              : ''
          }
          ${
            canSendMessage && state.viewData
              ? '<button class="cw-btn cw-btn-sm" id="btn-ask-chat">Analyze in chat</button>'
              : ''
          }
        </div>
      </div>

      ${
        state.toast
          ? `<div class="cw-toast"><span>${esc(state.toast)}</span><button class="cw-btn cw-btn-sm" id="btn-dismiss-toast">Dismiss</button></div>`
          : ''
      }

      ${
        showTruncatedBanner
          ? '<div class="cw-banner-warn"><strong>Partial dataset:</strong> Results hit the auto-pagination safety cap. Narrow your date range or exclude alert boards for complete totals.</div>'
          : ''
      }

      <div class="${state.standaloneMode ? '' : `cw-layout${state.sidebarCollapsed ? ' sidebar-collapsed' : ''}`}">
        ${sidebarHtml}
        <div style="min-width:0">
          ${compactNavHtml}
          ${renderPresetBar()}
          ${renderToolbar()}
          ${renderActiveViewBody()}
        </div>
      </div>
    </div>
    ${renderDrawer()}
    ${renderCommandPalette()}
  `;

  bindEvents();
}

async function exportCurrentView(format: 'csv' | 'markdown'): Promise<void> {
  const spec = extractExportableTable(state.viewData);
  if (!spec || spec.rows.length === 0) return;

  state.toast = `Exporting ${spec.rows.length} rows to ${format.toUpperCase()}…`;
  render();

  try {
    const res = await app.callServerTool({
      name: 'cw_app_export_table',
      arguments: {
        title: spec.title,
        format,
        columns: spec.columns,
        rows: spec.rows,
      },
    });
    if (res.isError) {
      state.toast = undefined;
      state.error = (res.content as any)?.[0]?.text ?? 'Export failed';
      render();
      return;
    }

    const data = extractResultPayload(res);
    state.toast = `Saved ${data?.rowCount ?? spec.rows.length} rows -> ${data?.filePath ?? ''}`;
    render();

    // Open exported file right in Antigravity's side pane when supported (gracefully ignored on other hosts)
    if (typeof data?.fileUri === 'string') {
      try {
        await app.request(
          {
            method: 'com.google.antigravity/toggle-aux-pane',
            params: { tabType: 'fileView', uri: data.fileUri },
          },
          z.object({ isError: z.boolean().optional() }).passthrough()
        );
      } catch {
        // Non-Antigravity host or global view without side pane
      }
    }
  } catch (err) {
    state.toast = undefined;
    state.error = err instanceof Error ? err.message : String(err);
    render();
  }
}

async function callToolAndRender(name: string, args: Record<string, unknown>, forceView?: string): Promise<void> {
  state.loading = true;
  state.loadingLabel = `Running ${name}…`;
  state.error = undefined;
  state.toast = undefined;
  state.tableFilter = '';
  state.sortKey = undefined;
  render();
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res.isError) {
      const errText = (res.content as any)?.[0]?.text ?? 'Tool call failed';
      state.error = errText;
    } else {
      const payload = extractResultPayload(res) ?? {};
      if (forceView && !payload._view) payload._view = forceView;
      state.viewData = payload;
    }
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    state.loading = false;
    state.loadingLabel = undefined;
    render();
  }
}

async function loadTab(tabId: string): Promise<void> {
  state.activeTab = tabId;
  state.activeGroup = groupIdForTab(tabId);
  state.error = undefined;
  state.toast = undefined;
  state.tableFilter = '';
  state.sortKey = undefined;

  const excl = parseExcludeBoards();

  if (tabId === 'overview') {
    if (state.homeData) {
      state.viewData = state.homeData;
      state.loading = false;
      render();
      return;
    }
    await callToolAndRender('cw_open_dashboard', { initialTab: 'overview' });
    return;
  }

  if (tabId === 'board_health') {
    const boardName = state.filters.boardName || state.homeData?.boards?.[0]?.name || '';
    state.filters.boardName = boardName;
    if (!boardName) {
      state.error = 'No active service boards available.';
      state.loading = false;
      render();
      return;
    }
    await callToolAndRender('cw_board_health', {
      boardName,
      staleDays: Number.parseInt(state.filters.staleDays, 10) || 7,
    });
    return;
  }

  if (tabId === 'service_noise') {
    await callToolAndRender('cw_service_noise_report', {
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
      ...(excl ? { excludeBoards: excl } : {}),
    });
    return;
  }

  if (tabId === 'profitability_matrix') {
    const hc = Number.parseFloat(state.filters.hourlyCost);
    await callToolAndRender('cw_agreement_profitability_matrix', {
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
      ...(state.filters.companyName.trim() ? { companyName: state.filters.companyName.trim() } : {}),
      ...(Number.isFinite(hc) && hc >= 0 ? { defaultHourlyCost: hc } : {}),
    });
    return;
  }

  if (tabId === 'service_scorecard') {
    await callToolAndRender('cw_service_scorecard', {
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
      ...(excl ? { excludeBoards: excl } : {}),
    });
    return;
  }

  if (tabId === 'billing_leakage') {
    await callToolAndRender('cw_billing_leakage_audit', {
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
      ...(state.filters.companyName.trim() ? { companyName: state.filters.companyName.trim() } : {}),
      ...(excl ? { excludeBoards: excl } : {}),
    });
    return;
  }

  if (tabId === 'project_portfolio') {
    await callToolAndRender('cw_project_portfolio_health', {
      ...(state.filters.companyName.trim() ? { companyName: state.filters.companyName.trim() } : {}),
      stalledDays: Math.max(3, Number.parseInt(state.filters.staleDays, 10) || 14),
    });
    return;
  }

  if (tabId === 'reopen_audit') {
    await callToolAndRender('cw_ticket_reopen_audit', {
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
      ...(excl ? { excludeBoards: excl } : {}),
    });
    return;
  }

  if (tabId === 'expense_audit') {
    await callToolAndRender('cw_expense_audit', {
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
      ...(state.filters.companyName.trim() ? { companyName: state.filters.companyName.trim() } : {}),
    });
    return;
  }

  if (tabId === 'reconciliation_history') {
    const v = state.filters.reconVendor.trim();
    await callToolAndRender('cw_reconciliation_history', {
      ...(v && v.toLowerCase() !== 'all' ? { vendor: v } : {}),
    });
    return;
  }

  if (tabId === 'anomaly_alerts') {
    await callToolAndRender('cw_anomaly_alerts', {
      ...(excl ? { excludeBoards: excl } : {}),
    });
    return;
  }

  if (tabId === 'executive_board_pack') {
    await callToolAndRender('cw_executive_board_pack', {
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
      ...(state.filters.qbrMspName.trim() ? { mspName: state.filters.qbrMspName.trim() } : {}),
      ...(excl ? { excludeBoards: excl } : {}),
      saveReport: true,
    });
    return;
  }

  if (tabId === 'write_audit_log') {
    await callToolAndRender('cw_write_audit_log', { limit: 50 });
    return;
  }

  if (tabId === 'kpi_trends') {
    await callToolAndRender('cw_kpi_trends', {
      days: Number.parseInt(state.filters.trendDays, 10) || 14,
      ...(excl ? { excludeBoards: excl } : {}),
    });
    return;
  }

  if (tabId === 'qbr_pack') {
    if (!state.filters.companyName.trim()) {
      state.viewData = undefined;
      state.loading = false;
      render();
      return;
    }
    await callToolAndRender('cw_generate_qbr_pack', {
      companyName: state.filters.companyName.trim(),
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
      ...(excl ? { excludeBoards: excl } : {}),
      ...(state.filters.qbrMspName.trim() ? { mspName: state.filters.qbrMspName.trim() } : {}),
      saveReport: true,
    });
    return;
  }

  if (tabId === 'license_reconciliation') {
    await callToolAndRender('cw_reconcile_subscriptions', {
      vendor: state.filters.reconVendor || 'pax8',
      ...(state.filters.companyName.trim() ? { companyName: state.filters.companyName.trim() } : {}),
      ...(state.filters.reconProductSearch.trim()
        ? { productSearch: state.filters.reconProductSearch.trim() }
        : {}),
      ...(state.filters.reconCsv.trim() ? { vendorCsv: state.filters.reconCsv.trim() } : {}),
    });
    return;
  }

  if (tabId === 'ticket_aging') {
    await callToolAndRender('cw_ticket_aging_report', {
      ...(excl ? { excludeBoards: excl } : {}),
    });
    return;
  }

  if (tabId === 'ar_aging') {
    await callToolAndRender('cw_ar_aging_report', {
      ...(state.filters.companyName.trim() ? { companyName: state.filters.companyName.trim() } : {}),
    });
    return;
  }

  if (tabId === 'sales_pipeline') {
    await callToolAndRender('cw_sales_pipeline', { includeForecast: true });
    return;
  }

  if (tabId === 'asset_health') {
    await callToolAndRender('cw_asset_health_audit', {
      ...(state.filters.companyName.trim() ? { companyName: state.filters.companyName.trim() } : {}),
    });
    return;
  }

  if (tabId === 'daily_standup') {
    const memberIdent = state.filters.memberSearch || state.homeData?.members?.[0]?.identifier || '';
    if (!memberIdent) {
      state.error = 'Select an active member to load their daily standup brief.';
      state.loading = false;
      render();
      return;
    }
    state.filters.memberSearch = memberIdent;
    await callToolAndRender('cw_member_daily_brief', {
      memberIdentifier: memberIdent,
      date: state.filters.dateTo,
    });
    return;
  }

  if (tabId === 'company_360') {
    if (!state.filters.companyName.trim()) {
      state.viewData = undefined;
      state.loading = false;
      render();
      return;
    }
    await callToolAndRender('cw_company_overview', {
      companyName: state.filters.companyName.trim(),
    });
    return;
  }

  if (tabId === 'project_health') {
    const pid =
      Number.parseInt(state.filters.projectId, 10) ||
      Number(state.homeData?.projects?.[0]?.id ?? 0);
    if (!Number.isFinite(pid) || pid <= 0) {
      state.viewData = undefined;
      state.loading = false;
      render();
      return;
    }
    state.filters.projectId = String(pid);
    await callToolAndRender('cw_get_project_overview', {
      projectId: pid,
      includeNotes: true,
      includeTickets: true,
    });
    return;
  }

  if (tabId === 'agreement_ehr') {
    const aid = Number.parseInt(state.filters.agreementId, 10);
    if (!Number.isFinite(aid) || aid <= 0) {
      state.viewData = undefined;
      state.loading = false;
      render();
      return;
    }
    const hc = Number.parseFloat(state.filters.hourlyCost);
    await callToolAndRender('cw_agreement_profitability', {
      agreementId: aid,
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
      ...(Number.isFinite(hc) && hc >= 0 ? { defaultHourlyCost: hc } : {}),
    });
    return;
  }

  if (tabId === 'compare_periods') {
    await callToolAndRender('cw_compare_periods', {
      currentFrom: state.filters.dateFrom,
      currentTo: state.filters.dateTo,
      previousFrom: state.filters.prevFrom,
      previousTo: state.filters.prevTo,
    });
    return;
  }

  if (tabId === 'time_summary') {
    await callToolAndRender('cw_member_time_summary', {
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
      ...(state.filters.memberSearch ? { memberIdentifier: state.filters.memberSearch } : {}),
    });
    return;
  }

  if (tabId === 'timesheet_audit') {
    await callToolAndRender('cw_timesheet_audit', {
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
    });
    return;
  }

  if (tabId === 'time_hygiene') {
    await callToolAndRender('cw_time_entry_audit', {
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
      ...(state.filters.memberSearch ? { memberSearch: state.filters.memberSearch } : {}),
    });
    return;
  }

  if (tabId === 'billing_wip') {
    await callToolAndRender('cw_billing_wip_summary', {});
    return;
  }

  if (tabId === 'team_availability') {
    await callToolAndRender('cw_team_availability', {
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
    });
    return;
  }

  if (tabId === 'renewal_radar') {
    await callToolAndRender('cw_renewal_radar', {
      daysAhead: Number.parseInt(state.filters.daysAhead, 10) || 90,
    });
    return;
  }

  if (tabId === 'client_risk') {
    await callToolAndRender('cw_client_risk_radar', {
      limit: 20,
      ...(excl ? { excludeBoards: excl } : {}),
    });
    return;
  }

  if (tabId === 'tech_workload') {
    await callToolAndRender('cw_tech_workload', {
      ...(excl ? { excludeBoards: excl } : {}),
    });
    return;
  }

  if (tabId === 'sla') {
    await callToolAndRender('cw_sla_performance', {
      dateFrom: state.filters.dateFrom,
      dateTo: state.filters.dateTo,
      ...(excl ? { excludeBoards: excl } : {}),
    });
    return;
  }

  if (tabId === 'csat') {
    await callToolAndRender('cw_survey_results', { pageSize: 50 });
    return;
  }

  if (tabId === 'search') {
    if (!state.filters.searchQuery.trim()) {
      state.viewData = undefined;
      state.loading = false;
      render();
      return;
    }
    await callToolAndRender(
      'cw_global_search',
      { query: state.filters.searchQuery.trim(), limitPerType: 8 },
      'global_search'
    );
  }
}

async function openTicketDrawer(ticketId: number): Promise<void> {
  state.drawer = { title: `Ticket #${ticketId}`, loading: true, kind: 'ticket' };
  render();
  try {
    const res = await app.callServerTool({
      name: 'cw_get_ticket',
      arguments: {
        ticketId,
        includeNotes: true,
        includeTasks: true,
        includeConfigurations: true,
        includeDocuments: true,
      },
    });
    if (res.isError) {
      state.drawer = {
        title: `Ticket #${ticketId}`,
        loading: false,
        error: (res.content as any)?.[0]?.text ?? 'Failed to load ticket',
      };
    } else {
      const data = extractResultPayload(res);
      state.drawer = {
        title: `Ticket #${ticketId} — ${data?.ticket?.summary ?? ''}`,
        loading: false,
        kind: 'ticket',
        data,
      };
    }
  } catch (err) {
    state.drawer = {
      title: `Ticket #${ticketId}`,
      loading: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  render();
}

async function openAgreementDrawer(agreementId: number): Promise<void> {
  state.drawer = { title: `Agreement #${agreementId}`, loading: true, kind: 'agreement' };
  render();
  try {
    const res = await app.callServerTool({
      name: 'cw_get_agreement',
      arguments: { agreementId, includeAdditions: true, includeWorkRoles: true },
    });
    const data = extractResultPayload(res);
    state.drawer = {
      title: `Agreement — ${data?.agreement?.name ?? `#${agreementId}`}`,
      loading: false,
      kind: 'agreement',
      data,
    };
  } catch (err) {
    state.drawer = {
      title: `Agreement #${agreementId}`,
      loading: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  render();
}

async function openCompanyDrawer(companyId: string, companyName: string): Promise<void> {
  state.drawer = { title: `Company 360° — ${companyName}`, loading: true, kind: 'company' };
  render();
  try {
    const args: Record<string, unknown> = companyId
      ? { companyId: Number.parseInt(companyId, 10) }
      : { companyName };
    const res = await app.callServerTool({ name: 'cw_company_overview', arguments: args });
    const data = extractResultPayload(res);
    state.drawer = {
      title: `Company 360° — ${data?.company?.name ?? companyName}`,
      loading: false,
      kind: 'company',
      data,
    };
  } catch (err) {
    state.drawer = {
      title: `Company 360° — ${companyName}`,
      loading: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  render();
}

async function openOpportunityDrawer(opportunityId: number): Promise<void> {
  state.drawer = { title: `Opportunity #${opportunityId}`, loading: true, kind: 'opportunity' };
  render();
  try {
    const res = await app.callServerTool({
      name: 'cw_list_opportunities',
      arguments: { opportunityId },
    });
    const data = extractResultPayload(res);
    state.drawer = {
      title: `Opportunity — ${data?.opportunity?.name ?? `#${opportunityId}`}`,
      loading: false,
      kind: 'opportunity',
      data,
    };
  } catch (err) {
    state.drawer = {
      title: `Opportunity #${opportunityId}`,
      loading: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  render();
}

/** For a single result in chat, which has no navigation to come back from the Project Health view. */
async function openProjectDrawer(projectId: number): Promise<void> {
  state.drawer = { title: `Project #${projectId}`, loading: true, kind: 'project' };
  render();
  try {
    const res = await app.callServerTool({
      name: 'cw_get_project_overview',
      arguments: { projectId, includeNotes: false, includeTickets: true },
    });
    if (res.isError) {
      state.drawer = {
        title: `Project #${projectId}`,
        loading: false,
        error: (res.content as any)?.[0]?.text ?? 'Failed to load project',
      };
    } else {
      const data = extractResultPayload(res);
      state.drawer = {
        title: `Project — ${data?.project?.name ?? `#${projectId}`}`,
        loading: false,
        kind: 'project',
        data,
      };
    }
  } catch (err) {
    state.drawer = {
      title: `Project #${projectId}`,
      loading: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  render();
}

async function runDiagnosticsAndFlush(): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: 'cw_server_diagnostics',
      arguments: { clearCache: true },
    });
    const d = extractResultPayload(res);
    const t = d?.apiTelemetry ?? {};
    state.toast = `Cache flushed · v${d?.version ?? '3.5.0'} · ${t.totalRequests ?? 0} GET reqs (avg ${t.avgLatencyMs ?? 0}ms, 429s: ${t.rateLimit429Count ?? 0})`;
    render();
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
    render();
  }
}

async function captureSnapshotNow(): Promise<void> {
  const excl = parseExcludeBoards();
  state.toast = 'Capturing ConnectWise KPI snapshot to SQLite…';
  render();
  try {
    const res = await app.callServerTool({
      name: 'cw_capture_snapshot',
      arguments: { ...(excl ? { excludeBoards: excl } : {}) },
    });
    if (res.isError) {
      state.toast = undefined;
      state.error = (res.content as any)?.[0]?.text ?? 'Snapshot failed';
      render();
      return;
    }
    const d = extractResultPayload(res);
    state.toast = `Snapshot #${d?.snapshot?.id ?? ''} saved (${d?.storeStats?.snapshotCount ?? 1} total in SQLite)`;
    await loadTab('kpi_trends');
  } catch (err) {
    state.toast = undefined;
    state.error = err instanceof Error ? err.message : String(err);
    render();
  }
}

async function switchTenantProfile(profile: string): Promise<void> {
  state.toast = `Switching to profile "${profile}"…`;
  render();
  try {
    const res = await app.callServerTool({
      name: 'cw_switch_profile',
      arguments: { action: 'switch', profile },
    });
    if (res.isError) {
      state.toast = undefined;
      state.error = (res.content as any)?.[0]?.text ?? 'Profile switch failed';
      render();
      return;
    }
    state.homeData = undefined;
    await callToolAndRender('cw_open_dashboard', { initialTab: 'overview' });
    state.toast = `Switched active ConnectWise profile to "${profile}".`;
    render();
  } catch (err) {
    state.toast = undefined;
    state.error = err instanceof Error ? err.message : String(err);
    render();
  }
}

async function openFileInAuxPane(filePath: string): Promise<void> {
  const trimmed = typeof filePath === 'string' ? filePath.trim() : '';
  const hasControlOrTraversal =
    !trimmed || /[\x00-\x1f\x7f]/.test(trimmed) || /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(trimmed);
  const isSafeLocalPath =
    !hasControlOrTraversal && (trimmed.startsWith('file:///') || trimmed.startsWith('/'));
  if (!isSafeLocalPath) {
    state.toast = 'Blocked opening non-local or unsafe file path.';
    render();
    return;
  }
  const uri = trimmed.startsWith('file:///') ? trimmed : `file://${encodeURI(trimmed)}`;
  try {
    await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
  } catch {
    state.toast = `Saved at ${trimmed}`;
    render();
  }
}

function applyPresetById(id: string): void {
  const p = state.presets.find((x) => x.id === id);
  if (!p) return;
  Object.assign(state.filters, p.filters);
  void loadTab(p.tab);
}

function saveCurrentViewPreset(): void {
  readToolbarInputs();
  const label = window.prompt('Name this saved view preset:', `${state.activeTab} preset`);
  if (!label || !label.trim()) return;
  const preset: FilterPreset = {
    id: `custom-${Date.now()}`,
    name: label.trim().slice(0, 32),
    tab: state.activeTab,
    filters: {
      boardName: state.filters.boardName,
      excludeBoards: state.filters.excludeBoards,
      companyName: state.filters.companyName,
      memberSearch: state.filters.memberSearch,
      trendDays: state.filters.trendDays,
      reconVendor: state.filters.reconVendor,
      reconProductSearch: state.filters.reconProductSearch,
    },
  };
  state.presets = [...state.presets, preset];
  persistCustomPresets(state.presets);
  state.toast = `Saved preset "${preset.name}".`;
  render();
}

function deletePresetById(id: string): void {
  state.presets = state.presets.filter((p) => p.id !== id || p.builtin);
  persistCustomPresets(state.presets);
  render();
}

function readToolbarInputs(): void {
  const b = document.getElementById('f-board') as HTMLSelectElement | null;
  if (b) state.filters.boardName = b.value;
  const ex = document.getElementById('f-exclude-boards') as HTMLInputElement | null;
  if (ex) state.filters.excludeBoards = ex.value;
  const co = document.getElementById('f-company') as HTMLInputElement | null;
  if (co) state.filters.companyName = co.value;
  const ps = document.getElementById('f-project-select') as HTMLSelectElement | null;
  const pi = document.getElementById('f-project-id') as HTMLInputElement | null;
  if (pi && pi.value.trim()) state.filters.projectId = pi.value.trim();
  else if (ps && ps.value) state.filters.projectId = ps.value;
  const ag = document.getElementById('f-agreement-id') as HTMLInputElement | null;
  if (ag) state.filters.agreementId = ag.value;
  const hc = document.getElementById('f-hourly-cost') as HTMLInputElement | null;
  if (hc) state.filters.hourlyCost = hc.value;
  const st = document.getElementById('f-stale') as HTMLInputElement | null;
  if (st) state.filters.staleDays = st.value;
  const fr = document.getElementById('f-from') as HTMLInputElement | null;
  if (fr) state.filters.dateFrom = fr.value;
  const to = document.getElementById('f-to') as HTMLInputElement | null;
  if (to) state.filters.dateTo = to.value;
  const pf = document.getElementById('f-prev-from') as HTMLInputElement | null;
  if (pf) state.filters.prevFrom = pf.value;
  const pt = document.getElementById('f-prev-to') as HTMLInputElement | null;
  if (pt) state.filters.prevTo = pt.value;
  const mem = document.getElementById('f-member') as HTMLSelectElement | null;
  if (mem) state.filters.memberSearch = mem.value;
  const da = document.getElementById('f-days-ahead') as HTMLInputElement | null;
  if (da) state.filters.daysAhead = da.value;
  const sq = document.getElementById('f-search') as HTMLInputElement | null;
  if (sq) state.filters.searchQuery = sq.value;
  const td = document.getElementById('f-trend-days') as HTMLSelectElement | null;
  if (td) state.filters.trendDays = td.value;
  const rv = document.getElementById('f-recon-vendor') as HTMLSelectElement | null;
  if (rv) state.filters.reconVendor = rv.value;
  const rp = document.getElementById('f-recon-prod') as HTMLInputElement | null;
  if (rp) state.filters.reconProductSearch = rp.value;
  const rc = document.getElementById('f-recon-csv') as HTMLTextAreaElement | null;
  if (rc) state.filters.reconCsv = rc.value;
  const qm = document.getElementById('f-qbr-msp') as HTMLInputElement | null;
  if (qm) state.filters.qbrMspName = qm.value;
}

async function pinCurrentViewToChat(): Promise<void> {
  if (!canUpdateContext || !state.viewData) return;
  const heading = viewHeading(state.viewData);
  const summaryPayload =
    state.viewData.summary ??
    state.viewData.totals ??
    state.viewData.kpis ??
    state.viewData.profitability ??
    state.viewData.comparison ??
    {};
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: `ConnectWise Dashboard Snapshot — ${heading.title} (${heading.subtitle}):\n${JSON.stringify(summaryPayload, null, 2)}`,
          _meta: { 'com.google.antigravity/ui': { label: heading.title } },
        },
      ],
    });
    state.toast = `Pinned "${heading.title}" to your next chat message.`;
    render();
  } catch {
    // Host does not support updateModelContext on this surface
  }
}

async function pinDrawerToChat(): Promise<void> {
  if (!canUpdateContext || !state.drawer?.data) return;
  const dr = state.drawer;
  try {
    if (dr.kind === 'ticket' && dr.data?.ticket?.id) {
      const tk = dr.data.ticket;
      await app.updateModelContext({
        content: [
          {
            type: 'resource_link',
            uri: `connectwise://ticket/${tk.id}`,
            name: `ticket-${tk.id}`,
            title: `CW Ticket #${tk.id}: ${tk.summary ?? ''}`.slice(0, 80),
            mimeType: 'application/json',
          },
        ],
      });
      state.toast = `Pinned Ticket #${tk.id} to your next chat message.`;
      render();
    } else if (dr.kind === 'company' && dr.data?.company?.id) {
      const co = dr.data.company;
      await app.updateModelContext({
        content: [
          {
            type: 'resource_link',
            uri: `connectwise://company/${co.id}`,
            name: `company-${co.id}`,
            title: `CW Company: ${co.name ?? `#${co.id}`}`,
            mimeType: 'application/json',
          },
        ],
      });
      state.toast = `Pinned Company "${co.name ?? co.id}" to your next chat message.`;
      render();
    }
  } catch {
    // Ignore if unavailable
  }
}

function bindEvents(): void {
  document.getElementById('btn-toggle-sidebar')?.addEventListener('click', () => {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, state.sidebarCollapsed ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
    render();
  });

  document.querySelectorAll<HTMLElement>('[data-switch-group]').forEach((el) => {
    el.addEventListener('click', () => {
      const grpId = el.dataset.switchGroup;
      if (!grpId) return;
      state.activeGroup = grpId;
      render();
    });
  });

  const handleCsvFile = (file: File | undefined) => {
    if (!file) return;
    readToolbarInputs(); // Loading a file must not reset a vendor that was just picked
    if (file.size > 250_000) {
      state.error = `CSV file "${file.name}" exceeds 250 KB limit. Filter by company or split into smaller batches.`;
      render();
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      state.filters.reconCsv = text;
      const rows = Math.max(0, text.split(/\r?\n/).filter((l) => l.trim()).length - 1);
      state.toast = `Loaded "${file.name}" (${rows} data rows). Click Reconcile to diff against ConnectWise.`;
      render();
    };
    reader.readAsText(file);
  };

  document.getElementById('f-recon-file')?.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    handleCsvFile(input.files?.[0]);
  });

  const dropEl = document.getElementById('drop-recon-csv');
  if (dropEl) {
    dropEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropEl.classList.add('dragover');
    });
    dropEl.addEventListener('dragleave', () => dropEl.classList.remove('dragover'));
    dropEl.addEventListener('drop', (e) => {
      e.preventDefault();
      dropEl.classList.remove('dragover');
      handleCsvFile(e.dataTransfer?.files?.[0]);
    });
  }

  document.getElementById('btn-cancel-note')?.addEventListener('click', () => {
    state.drawerNotePreview = undefined;
    render();
  });

  document.getElementById('btn-stage-note')?.addEventListener('click', async (e) => {
    const ticketId = Number.parseInt((e.currentTarget as HTMLElement).dataset.ticketId ?? '', 10);
    const ta = document.getElementById('f-drawer-note') as HTMLTextAreaElement | null;
    const text = (ta?.value ?? state.drawerNoteText).trim();
    state.drawerNoteText = text;
    if (!Number.isFinite(ticketId) || !text) {
      state.toast = 'Enter internal note text before staging dry-run.';
      render();
      return;
    }
    try {
      const res = await app.callServerTool({
        name: 'cw_add_ticket_note',
        arguments: {
          ticketId,
          text,
          internalAnalysisFlag: true,
          detailDescriptionFlag: false,
          processNotifications: false,
          dryRun: true,
        },
      });
      const payload = extractResultPayload(res);
      if (res.isError || !payload?.confirmToken) {
        state.error = (res.content as any)?.[0]?.text ?? 'Failed to stage internal note dry-run.';
      } else {
        state.drawerNotePreview = {
          ticketId,
          confirmToken: String(payload.confirmToken),
          expiresAt: String(payload.expiresAt ?? ''),
          text,
        };
      }
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
    }
    render();
  });

  document.getElementById('btn-confirm-note')?.addEventListener('click', async () => {
    const prev = state.drawerNotePreview;
    if (!prev) return;
    try {
      const res = await app.callServerTool({
        name: 'cw_add_ticket_note',
        arguments: {
          ticketId: prev.ticketId,
          text: prev.text,
          internalAnalysisFlag: true,
          detailDescriptionFlag: false,
          processNotifications: false,
          dryRun: false,
          confirmToken: prev.confirmToken,
        },
      });
      state.drawerNotePreview = undefined;
      if (res.isError) {
        state.error = (res.content as any)?.[0]?.text ?? 'Failed to post internal note.';
        render();
      } else {
        state.drawerNoteText = '';
        state.toast = `Posted internal note to Ticket #${prev.ticketId} (logged to SQLite write_audit_log).`;
        void openTicketDrawer(prev.ticketId);
      }
    } catch (err) {
      state.drawerNotePreview = undefined;
      state.error = err instanceof Error ? err.message : String(err);
      render();
    }
  });

  document.querySelectorAll<HTMLElement>('[data-switch-tab]').forEach((el) => {
    el.addEventListener('click', () => {
      const tab = el.dataset.switchTab;
      if (tab) void loadTab(tab);
    });
  });

  document.querySelectorAll<HTMLElement>('[data-open-board]').forEach((el) => {
    el.addEventListener('click', () => {
      state.filters.boardName = el.dataset.openBoard ?? '';
      void loadTab('board_health');
    });
  });

  document.querySelectorAll<HTMLElement>('[data-inspect-ticket]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = Number.parseInt(el.dataset.inspectTicket ?? '', 10);
      if (Number.isFinite(id)) void openTicketDrawer(id);
    });
  });

  document.querySelectorAll<HTMLElement>('[data-inspect-agreement]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = Number.parseInt(el.dataset.inspectAgreement ?? '', 10);
      if (Number.isFinite(id)) void openAgreementDrawer(id);
    });
  });

  document.querySelectorAll<HTMLElement>('[data-inspect-company-name]').forEach((el) => {
    el.addEventListener('click', () => {
      void openCompanyDrawer(
        el.dataset.inspectCompanyId ?? '',
        el.dataset.inspectCompanyName ?? ''
      );
    });
  });

  document.querySelectorAll<HTMLElement>('[data-inspect-opportunity]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = Number.parseInt(el.dataset.inspectOpportunity ?? '', 10);
      if (Number.isFinite(id)) void openOpportunityDrawer(id);
    });
  });

  document.getElementById('btn-diagnostics')?.addEventListener('click', () => {
    void runDiagnosticsAndFlush();
  });

  document.getElementById('btn-capture-snapshot')?.addEventListener('click', () => {
    readToolbarInputs();
    void captureSnapshotNow();
  });

  document.getElementById('btn-open-qbr-file')?.addEventListener('click', (e) => {
    const fp = (e.currentTarget as HTMLElement).dataset.filePath;
    if (fp) void openFileInAuxPane(fp);
  });

  document.getElementById('f-profile-switch')?.addEventListener('change', (e) => {
    const prof = (e.target as HTMLSelectElement).value;
    if (prof) void switchTenantProfile(prof);
  });

  document.getElementById('btn-save-preset')?.addEventListener('click', () => {
    saveCurrentViewPreset();
  });

  document.querySelectorAll<HTMLElement>('[data-apply-preset]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-del-preset]')) return;
      const id = el.dataset.applyPreset;
      if (id) applyPresetById(id);
    });
  });

  document.querySelectorAll<HTMLElement>('[data-del-preset]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = el.dataset.delPreset;
      if (id) deletePresetById(id);
    });
  });

  document.getElementById('btn-open-cmdk')?.addEventListener('click', () => {
    state.cmdkOpen = true;
    state.cmdkQuery = '';
    render();
    (document.getElementById('f-cmdk-input') as HTMLInputElement | null)?.focus();
  });

  document.getElementById('cmdk-backdrop')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).id === 'cmdk-backdrop') {
      state.cmdkOpen = false;
      render();
    }
  });

  const bindCmdkItems = () => {
    document.querySelectorAll<HTMLElement>('[data-cmdk-tab]').forEach((el) => {
      el.addEventListener('click', () => {
        const tab = el.dataset.cmdkTab;
        state.cmdkOpen = false;
        if (tab) void loadTab(tab);
      });
    });

    document.querySelectorAll<HTMLElement>('[data-cmdk-ticket]').forEach((el) => {
      el.addEventListener('click', () => {
        const id = Number.parseInt(el.dataset.cmdkTicket ?? '', 10);
        state.cmdkOpen = false;
        render();
        if (Number.isFinite(id)) void openTicketDrawer(id);
      });
    });

    document.querySelectorAll<HTMLElement>('[data-cmdk-search]').forEach((el) => {
      el.addEventListener('click', () => {
        state.filters.searchQuery = el.dataset.cmdkSearch ?? '';
        state.cmdkOpen = false;
        void loadTab('search');
      });
    });

    document.querySelectorAll<HTMLElement>('[data-cmdk-company]').forEach((el) => {
      el.addEventListener('click', () => {
        state.filters.companyName = el.dataset.cmdkCompany ?? '';
        state.cmdkOpen = false;
        void loadTab('company_360');
      });
    });

    document.querySelectorAll<HTMLElement>('[data-cmdk-action]').forEach((el) => {
      el.addEventListener('click', () => {
        const act = el.dataset.cmdkAction;
        state.cmdkOpen = false;
        render();
        if (act === 'snapshot') void captureSnapshotNow();
        else if (act === 'diagnostics') void runDiagnosticsAndFlush();
        else if (act === 'export_csv') void exportCurrentView('csv');
        else if (act === 'export_md') void exportCurrentView('markdown');
      });
    });
  };
  bindCmdkItems();

  const cmdkInput = document.getElementById('f-cmdk-input') as HTMLInputElement | null;
  if (cmdkInput) {
    cmdkInput.addEventListener('input', () => {
      state.cmdkQuery = cmdkInput.value;
      // Targeted update of ONLY the command list — zero full-page DOM teardown or focus loss!
      const listEl = document.getElementById('cmdk-list');
      if (listEl) {
        listEl.innerHTML = renderCommandPaletteListHtml();
        bindCmdkItems();
      }
    });
    cmdkInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const first = document.querySelector<HTMLButtonElement>('.cw-cmdk-item');
        if (first) first.click();
      }
    });
  }

  document.querySelectorAll<HTMLElement>('[data-open-project]').forEach((el) => {
    el.addEventListener('click', () => {
      const pid = el.dataset.openProject;
      if (pid && state.standaloneMode) {
        void openProjectDrawer(Number.parseInt(pid, 10));
      } else if (pid) {
        state.drawer = undefined;
        state.filters.projectId = pid;
        void loadTab('project_health');
      }
    });
  });

  document.querySelectorAll<HTMLElement>('[data-analyze-agreement]').forEach((el) => {
    el.addEventListener('click', () => {
      const aid = el.dataset.analyzeAgreement;
      if (aid) {
        state.drawer = undefined;
        state.filters.agreementId = aid;
        void loadTab('agreement_ehr');
      }
    });
  });

  document.getElementById('f-project-select')?.addEventListener('change', (e) => {
    const val = (e.target as HTMLSelectElement).value;
    const pi = document.getElementById('f-project-id') as HTMLInputElement | null;
    if (pi && val) pi.value = val;
  });

  document.getElementById('f-company')?.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') {
      readToolbarInputs();
      void loadTab(state.activeTab);
    }
  });

  document.querySelectorAll<HTMLElement>('[data-sort-key]').forEach((el) => {
    el.addEventListener('click', () => {
      const key = el.dataset.sortKey;
      if (!key) return;
      if (state.sortKey === key) {
        state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      } else {
        state.sortKey = key;
        state.sortDir = 'desc';
      }
      render();
    });
  });

  const filterInput = document.getElementById('f-table-filter') as HTMLInputElement | null;
  if (filterInput) {
    filterInput.addEventListener('input', () => {
      const pos = filterInput.selectionStart ?? filterInput.value.length;
      readToolbarInputs(); // Preserve any unsaved toolbar edits while filtering table
      state.tableFilter = filterInput.value;
      render();
      const refocused = document.getElementById('f-table-filter') as HTMLInputElement | null;
      if (refocused) {
        refocused.focus();
        refocused.setSelectionRange(pos, pos);
      }
    });
  }

  document.getElementById('btn-clear-filter')?.addEventListener('click', () => {
    state.tableFilter = '';
    render();
  });

  document.getElementById('btn-run-tab')?.addEventListener('click', () => {
    readToolbarInputs();
    void loadTab(state.activeTab);
  });

  document.getElementById('f-search')?.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') {
      readToolbarInputs();
      void loadTab('search');
    }
  });

  document.getElementById('btn-close-drawer')?.addEventListener('click', () => {
    state.drawer = undefined;
    render();
  });

  document.getElementById('drawer-backdrop')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).id === 'drawer-backdrop') {
      state.drawer = undefined;
      render();
    }
  });

  document.getElementById('btn-dismiss-toast')?.addEventListener('click', () => {
    state.toast = undefined;
    render();
  });

  document.getElementById('btn-export-csv')?.addEventListener('click', () => {
    void exportCurrentView('csv');
  });

  document.getElementById('btn-export-md')?.addEventListener('click', () => {
    void exportCurrentView('markdown');
  });

  document.getElementById('btn-pin-view')?.addEventListener('click', () => {
    void pinCurrentViewToChat();
  });

  document.getElementById('btn-pin-drawer')?.addEventListener('click', () => {
    void pinDrawerToChat();
  });

  document.getElementById('btn-ask-chat')?.addEventListener('click', () => {
    const heading = viewHeading(state.viewData);
    void app.sendMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: `Analyze the "${heading.title}" ConnectWise results above and highlight the top 3 actionable priorities.`,
        },
      ],
    });
  });
}

function applyThemeContext(ctx: any): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

// Register handlers BEFORE connect() so no initial notification is missed.
app.ontoolinput = () => {
  state.loading = true;
  state.error = undefined;
  state.toast = undefined;
  render();
};

app.ontoolresult = (result) => {
  const payload = extractResultPayload(result);
  state.loading = false;
  state.tableFilter = '';
  state.sortKey = undefined;
  if (result.isError) {
    state.error = (result.content as any)?.[0]?.text ?? 'Error loading data';
    render();
    return;
  }

  if (payload?._view === 'executive_home') {
    state.homeData = payload;
    state.standaloneMode = false;
    state.viewData = payload;
    if (payload.defaultDateRange?.dateFrom) state.filters.dateFrom = payload.defaultDateRange.dateFrom;
    if (payload.defaultDateRange?.dateTo) state.filters.dateTo = payload.defaultDateRange.dateTo;
    if (!state.filters.boardName && payload.boards?.[0]?.name) {
      state.filters.boardName = payload.boards[0].name;
    }
    const targetTab = typeof payload.initialTab === 'string' ? payload.initialTab : 'overview';
    if (targetTab !== 'overview') {
      void loadTab(targetTab);
      return;
    }
    state.activeTab = 'overview';
  } else {
    state.standaloneMode = true;
    state.viewData = payload;
  }

  render();
};

app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

async function bootstrap(): Promise<void> {
  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      if (!state.standaloneMode) {
        e.preventDefault();
        state.cmdkOpen = !state.cmdkOpen;
        state.cmdkQuery = '';
        render();
        if (state.cmdkOpen) {
          (document.getElementById('f-cmdk-input') as HTMLInputElement | null)?.focus();
        }
      }
      return;
    }
    if (e.key === 'Escape') {
      if (state.cmdkOpen) {
        state.cmdkOpen = false;
        render();
        return;
      }
      if (state.drawer) {
        state.drawer = undefined;
        render();
        return;
      }
    }
    if (
      e.key === '/' &&
      !state.cmdkOpen &&
      document.activeElement?.tagName !== 'INPUT' &&
      document.activeElement?.tagName !== 'SELECT' &&
      document.activeElement?.tagName !== 'TEXTAREA'
    ) {
      const filterEl = document.getElementById('f-table-filter') as HTMLInputElement | null;
      if (filterEl) {
        e.preventDefault();
        filterEl.focus();
      }
    }
  });
  render();
  await app.connect();
  applyThemeContext(app.getHostContext());
  const caps = app.getHostCapabilities();
  canSendMessage = Boolean(caps?.message);
  canUpdateContext = Boolean(caps?.updateModelContext);
  render();
}

void bootstrap();
