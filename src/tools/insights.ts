import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import { cwDate, cwDateRange, cwEquals, joinConditions } from '../api/conditions.js';
import { pruneResponseData } from '../api/prune.js';
import type { ConnectWiseEntityResolver } from '../api/resolver.js';
import { listKeychainProfiles } from '../config/keychain.js';
import type { KpiSnapshotRecord, LocalInsightsStore } from '../storage/snapshots.js';
import {
  DASHBOARD_TOOL_META,
  LOCAL_WRITE_ANNOTATIONS,
  READ_ONLY_API_ANNOTATIONS,
  runSafeTool,
} from './helpers.js';

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function pct(num: number, den: number): number | undefined {
  if (!Number.isFinite(den) || den <= 0) return undefined;
  return round2((num / den) * 100);
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function revAmount(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v && typeof v === 'object') {
    const rev = (v as Record<string, unknown>).revenue;
    if (typeof rev === 'number' && Number.isFinite(rev)) return rev;
  }
  return 0;
}

function refName(obj: unknown, fallback = 'Unknown'): string {
  if (obj && typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    if (typeof rec.name === 'string' && rec.name.trim()) return rec.name.trim();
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

function matchesExcludedBoard(boardName: string, excludePatterns?: string[]): boolean {
  if (!excludePatterns || excludePatterns.length === 0) return false;
  const lower = boardName.toLowerCase();
  return excludePatterns.some((pat) => {
    const p = pat.trim().toLowerCase();
    return Boolean(p) && lower.includes(p);
  });
}

function isoDateDaysAgo(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
}

function isoDateDaysAhead(daysAhead: number): string {
  return new Date(Date.now() + daysAhead * 86_400_000).toISOString().slice(0, 10);
}

function buildDateSpine(dateFrom: string, dateTo: string): string[] {
  const out: string[] = [];
  const startMs = Date.parse(`${dateFrom}T00:00:00Z`);
  const endMs = Date.parse(`${dateTo}T00:00:00Z`);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || startMs > endMs) return out;
  for (let ms = startMs; ms <= endMs && out.length < 90; ms += 86_400_000) {
    out.push(new Date(ms).toISOString().slice(0, 10));
  }
  return out;
}

export interface CaptureSnapshotResult {
  snapshot: KpiSnapshotRecord;
  previousSnapshot: KpiSnapshotRecord | null;
  deltas?: Record<string, number | undefined>;
}

/**
 * Collects a fast, strictly read-only ConnectWise KPI pulse and stores it in local SQLite.
 * Shared by both `cw_capture_snapshot` MCP tool and headless `npm run snapshot` / `npm run digest`.
 */
export async function captureKpiSnapshot(
  client: ConnectWiseReadOnlyClient,
  store: LocalInsightsStore,
  options: { excludeBoards?: string[]; save?: boolean; resolver?: ConnectWiseEntityResolver } = {}
): Promise<CaptureSnapshotResult> {
  const profile = client.getActiveProfileInfo().profile || 'default';
  const todayStr = new Date().toISOString().slice(0, 10);
  const nowMs = Date.parse(`${todayStr}T00:00:00Z`);
  const date30Ago = isoDateDaysAgo(30);
  const date7Ago = isoDateDaysAgo(7);
  const date90Ahead = isoDateDaysAhead(90);

  const previousSnapshot = store.getLatestSnapshot(profile);
  const excludeBoardCond =
    options.resolver && options.excludeBoards?.length
      ? await options.resolver.buildExcludeBoardCondition(options.excludeBoards)
      : undefined;

  const coreErrors: string[] = [];
  const captureCoreErr = (err: unknown) => {
    coreErrors.push(err instanceof Error ? err.message : String(err));
  };

  const [
    openTicketsCountRes,
    openNonAlertCountRes,
    clientsWaitingCountRes,
    slaTicketsRes,
    unpaidInvoicesRes,
    activeProjectsCountRes,
    time7dRes,
    recentOppsRes,
    expiringAgreementsRes,
  ] = await Promise.all([
    client
      .get<{ count?: number }>({ path: '/service/tickets/count', conditions: 'closedFlag=false' })
      .catch((err) => {
        captureCoreErr(err);
        return { data: { count: 0 } };
      }),
    excludeBoardCond
      ? client
          .get<{ count?: number }>({
            path: '/service/tickets/count',
            conditions: joinConditions(['closedFlag=false', excludeBoardCond]),
          })
          .catch(() => ({ data: { count: 0 } }))
      : Promise.resolve(null),
    client
      .get<{ count?: number }>({
        path: '/service/tickets/count',
        conditions: joinConditions(['closedFlag=false', 'customerUpdatedFlag=true', excludeBoardCond]),
      })
      .catch((err) => {
        captureCoreErr(err);
        return { data: { count: 0 } };
      }),
    client
      .getAll<Record<string, unknown>>({
        path: '/service/tickets',
        conditions: joinConditions([
          excludeBoardCond,
          ...cwDateRange('_info/dateEntered', date30Ago, todayStr),
        ]),
        fields: 'id,board,isInSla',
        orderBy: 'id desc',
        pageSize: 500,
        maxPages: 2,
      })
      .catch(() => ({ data: [] as Array<Record<string, unknown>> })),
    client
      .getAll<Record<string, unknown>>({
        path: '/finance/invoices',
        conditions: 'balance > 0',
        fields: 'id,dueDate,date,balance',
        pageSize: 500,
        maxPages: 4,
      })
      .catch(() => ({ data: [] as Array<Record<string, unknown>> })),
    client
      .get<{ count?: number }>({ path: '/project/projects/count', conditions: 'closedFlag=false' })
      .catch(() => ({ data: { count: 0 } })),
    client
      .getAll<Record<string, unknown>>({
        path: '/time/entries',
        conditions: joinConditions(cwDateRange('timeStart', date7Ago, todayStr)),
        fields: 'id,actualHours,billableOption',
        pageSize: 500,
        maxPages: 3,
      })
      .catch(() => ({ data: [] as Array<Record<string, unknown>> })),
    client
      .get<Array<Record<string, unknown>>>({
        path: '/sales/opportunities',
        conditions: 'closedDate=null',
        fields: 'id,probability,expectedCloseDate',
        orderBy: 'id desc',
        pageSize: 15,
      })
      .catch(() => ({ data: [] as Array<Record<string, unknown>> })),
    client
      .get<Array<Record<string, unknown>>>({
        path: '/finance/agreements',
        conditions: joinConditions([
          'cancelledFlag=false',
          'noEndingDateFlag=false',
          `endDate >= ${cwDate(todayStr, false)}`,
          `endDate <= ${cwDate(date90Ahead, true)}`,
        ]),
        fields: 'id,billAmount',
        pageSize: 25,
      })
      .catch(() => ({ data: [] as Array<Record<string, unknown>> })),
  ]);

  // Refuse to record or evaluate a poisoned all-zeros snapshot if core ConnectWise endpoints failed (e.g. 429 / auth error)
  if (coreErrors.length >= 2) {
    throw new Error(`Unable to capture live KPI snapshot: ${coreErrors[0]}`);
  }

  const openTickets = num(openTicketsCountRes.data?.count);
  const clientsWaiting = num(clientsWaitingCountRes.data?.count);
  const openNonAlertTickets = openNonAlertCountRes
    ? num(openNonAlertCountRes.data?.count)
    : openTickets;

  // 30d SLA compliance
  let inSla = 0;
  let breached = 0;
  for (const t of slaTicketsRes.data) {
    if (matchesExcludedBoard(refName(t.board, ''), options.excludeBoards)) continue;
    if (t.isInSla === true) inSla += 1;
    else if (t.isInSla === false) breached += 1;
  }
  const slaCompliancePct = pct(inSla, inSla + breached);

  // AR aging totals
  let unpaidArTotal = 0;
  let overdueArTotal = 0;
  let ar90Plus = 0;
  for (const inv of unpaidInvoicesRes.data) {
    const bal = num(inv.balance);
    if (bal <= 0) continue;
    unpaidArTotal += bal;
    const dueStr =
      typeof inv.dueDate === 'string' && inv.dueDate
        ? inv.dueDate
        : typeof inv.date === 'string'
          ? inv.date
          : todayStr;
    const dueMs = Date.parse(dueStr);
    const daysPast = !Number.isNaN(dueMs) ? Math.floor((nowMs - dueMs) / 86_400_000) : 0;
    if (daysPast > 0) overdueArTotal += bal;
    if (daysPast > 90) ar90Plus += bal;
  }

  // 7-day hours & billable %
  let hours7d = 0;
  let billableHours7d = 0;
  for (const te of time7dRes.data) {
    const hrs = num(te.actualHours);
    hours7d += hrs;
    if (te.billableOption === 'Billable') billableHours7d += hrs;
  }
  const billablePct7d = pct(billableHours7d, hours7d);

  // Run Wave-2 pipeline /forecast + expiring agreement /additions concurrently (single Promise.all!)
  let openPipelineTotal = 0;
  let weightedPipelineTotal = 0;
  let expiringMrr90d = 0;

  await Promise.all([
    ...(recentOppsRes.data ?? []).slice(0, 10).map(async (opp) => {
      const id = typeof opp.id === 'number' ? opp.id : undefined;
      if (id === undefined) return;
      const probName = (opp.probability as { name?: string } | undefined)?.name ?? '';
      const prob = Number.parseFloat(probName.replace(/[^0-9.]/g, ''));
      const weight = Number.isFinite(prob) ? Math.min(100, Math.max(0, prob)) / 100 : 0;
      try {
        const fcRes = await client.get<Record<string, unknown>>({
          path: '/sales/opportunities/{parentId}/forecast',
          pathParams: { parentId: id },
          cacheTtlMs: 60_000,
        });
        const fc = Array.isArray(fcRes.data) ? (fcRes.data[0] ?? {}) : (fcRes.data ?? {});
        const rev =
          revAmount(fc.openRevenue) ||
          revAmount(fc.forecastRevenueTotals) ||
          num(fc.forecastTotalWithTaxes);
        openPipelineTotal += rev;
        weightedPipelineTotal += rev * weight;
      } catch {
        // Skip restricted forecast
      }
    }),
    ...(expiringAgreementsRes.data ?? []).slice(0, 15).map(async (ag) => {
      const baseBill = num(ag.billAmount);
      if (baseBill > 0) {
        expiringMrr90d += baseBill;
        return;
      }
      if (typeof ag.id === 'number') {
        try {
          const addRes = await client.get<Array<Record<string, unknown>>>({
            path: '/finance/agreements/{parentId}/additions',
            pathParams: { parentId: ag.id },
            conditions: 'cancelledDate=null',
            fields: 'extPrice',
            pageSize: 1000,
            cacheTtlMs: 60_000,
          });
          for (const a of addRes.data ?? []) {
            expiringMrr90d += num(a.extPrice);
          }
        } catch {
          // Non-fatal
        }
      }
    }),
  ]);

  const record: KpiSnapshotRecord = {
    capturedAt: new Date().toISOString(),
    dateKey: todayStr,
    profile,
    openTickets,
    openNonAlertTickets,
    clientsWaiting,
    slaCompliancePct,
    unpaidArTotal: round2(unpaidArTotal),
    overdueArTotal: round2(overdueArTotal),
    ar90Plus: round2(ar90Plus),
    openPipelineTotal: round2(openPipelineTotal),
    weightedPipelineTotal: round2(weightedPipelineTotal),
    expiringMrr90d: round2(expiringMrr90d),
    activeProjects: num(activeProjectsCountRes.data?.count),
    hours7d: round2(hours7d),
    billablePct7d,
  };

  const saved = options.save !== false ? store.saveSnapshot(record) : record;

  const deltas = previousSnapshot
    ? {
        openTickets: saved.openTickets - previousSnapshot.openTickets,
        openNonAlertTickets: saved.openNonAlertTickets - previousSnapshot.openNonAlertTickets,
        clientsWaiting: saved.clientsWaiting - previousSnapshot.clientsWaiting,
        slaCompliancePct:
          saved.slaCompliancePct !== undefined && previousSnapshot.slaCompliancePct !== undefined
            ? round2(saved.slaCompliancePct - previousSnapshot.slaCompliancePct)
            : undefined,
        unpaidArTotal: round2(saved.unpaidArTotal - previousSnapshot.unpaidArTotal),
        overdueArTotal: round2(saved.overdueArTotal - previousSnapshot.overdueArTotal),
        ar90Plus: round2(saved.ar90Plus - previousSnapshot.ar90Plus),
        weightedPipelineTotal: round2(
          saved.weightedPipelineTotal - previousSnapshot.weightedPipelineTotal
        ),
        hours7d: round2(saved.hours7d - previousSnapshot.hours7d),
      }
    : undefined;

  return { snapshot: saved, previousSnapshot, deltas };
}

export interface KpiAnomalyThresholds {
  slaFloorPercent?: number;
  clientsWaitingThreshold?: number;
  ar90PlusThreshold?: number;
  expiringMrrThreshold?: number;
  monthlyLeakageThreshold?: number;
  baselineSpikePercent?: number;
}

export interface KpiAnomaly {
  severity: 'critical' | 'warning' | 'info';
  kind: 'threshold' | 'baseline_drift';
  metric: string;
  currentValue: number;
  thresholdOrBaseline: number;
  deltaPercent?: number;
  message: string;
  recommendedTool: string;
}

export function evaluateKpiAnomalies(
  current: KpiSnapshotRecord,
  history: KpiSnapshotRecord[],
  latestRecon: { vendor: string; monthlyLeakage: number; capturedAt: string } | undefined,
  thresholds: KpiAnomalyThresholds = {}
): KpiAnomaly[] {
  const slaFloor = thresholds.slaFloorPercent ?? 90;
  const waitingMax = thresholds.clientsWaitingThreshold ?? 15;
  const ar90Max = thresholds.ar90PlusThreshold ?? 5000;
  const expiringMax = thresholds.expiringMrrThreshold ?? 5000;
  const leakageMax = thresholds.monthlyLeakageThreshold ?? 250;
  const spikePct = thresholds.baselineSpikePercent ?? 20;

  const anomalies: KpiAnomaly[] = [];

  // 1. Static executive guardrails
  if (current.slaCompliancePct !== undefined && current.slaCompliancePct < slaFloor) {
    anomalies.push({
      severity: current.slaCompliancePct < slaFloor - 10 ? 'critical' : 'warning',
      kind: 'threshold',
      metric: '30d SLA Compliance %',
      currentValue: current.slaCompliancePct,
      thresholdOrBaseline: slaFloor,
      deltaPercent: round2(current.slaCompliancePct - slaFloor),
      message: `SLA compliance dropped to ${current.slaCompliancePct}% (below ${slaFloor}% target).`,
      recommendedTool: 'cw_sla_performance',
    });
  }

  if (current.clientsWaiting >= waitingMax) {
    anomalies.push({
      severity: current.clientsWaiting >= waitingMax * 2 ? 'critical' : 'warning',
      kind: 'threshold',
      metric: 'Clients Waiting on Us',
      currentValue: current.clientsWaiting,
      thresholdOrBaseline: waitingMax,
      message: `${current.clientsWaiting} open tickets have client replies waiting on your team (threshold: ${waitingMax}).`,
      recommendedTool: 'cw_ticket_aging_report',
    });
  }

  if (current.ar90Plus >= ar90Max) {
    anomalies.push({
      severity: current.ar90Plus >= ar90Max * 4 ? 'critical' : 'warning',
      kind: 'threshold',
      metric: 'AR 90+ Days Past Due',
      currentValue: current.ar90Plus,
      thresholdOrBaseline: ar90Max,
      message: `90+ day overdue AR stands at $${current.ar90Plus.toLocaleString('en-US', { minimumFractionDigits: 2 })} (threshold: $${ar90Max.toLocaleString('en-US')}).`,
      recommendedTool: 'cw_ar_aging_report',
    });
  }

  if (current.expiringMrr90d >= expiringMax) {
    anomalies.push({
      severity: 'warning',
      kind: 'threshold',
      metric: 'Expiring MRR (<90d)',
      currentValue: current.expiringMrr90d,
      thresholdOrBaseline: expiringMax,
      message: `$${current.expiringMrr90d.toLocaleString('en-US', { minimumFractionDigits: 2 })}/mo in recurring agreements expires within 90 days.`,
      recommendedTool: 'cw_renewal_radar',
    });
  }

  if (latestRecon && latestRecon.monthlyLeakage >= leakageMax) {
    anomalies.push({
      severity: latestRecon.monthlyLeakage >= leakageMax * 4 ? 'critical' : 'warning',
      kind: 'threshold',
      metric: `${latestRecon.vendor.toUpperCase()} License Leakage`,
      currentValue: latestRecon.monthlyLeakage,
      thresholdOrBaseline: leakageMax,
      message: `Latest ${latestRecon.vendor.toUpperCase()} reconciliation (${latestRecon.capturedAt.slice(0, 10)}) shows $${latestRecon.monthlyLeakage.toFixed(2)}/mo revenue leakage.`,
      recommendedTool: 'cw_reconciliation_history',
    });
  }

  // 2. Historical rolling baseline drift (exclude current snapshot id if already saved)
  const prior = history.filter((h) => h.id !== current.id);
  if (prior.length >= 2) {
    const mean = (vals: number[]) =>
      vals.length > 0 ? round2(vals.reduce((s, v) => s + v, 0) / vals.length) : 0;

    const avgBacklog = mean(prior.map((h) => h.openNonAlertTickets));
    if (avgBacklog >= 10) {
      const backlogDeltaPct = round2(((current.openNonAlertTickets - avgBacklog) / avgBacklog) * 100);
      if (backlogDeltaPct >= spikePct) {
        anomalies.push({
          severity: backlogDeltaPct >= spikePct * 2 ? 'critical' : 'warning',
          kind: 'baseline_drift',
          metric: 'Non-Alert Ticket Backlog',
          currentValue: current.openNonAlertTickets,
          thresholdOrBaseline: avgBacklog,
          deltaPercent: backlogDeltaPct,
          message: `Open non-alert backlog (${current.openNonAlertTickets}) jumped +${backlogDeltaPct}% above ${prior.length}-snapshot average (${avgBacklog}).`,
          recommendedTool: 'cw_service_scorecard',
        });
      }
    }

    const avgAr90 = mean(prior.map((h) => h.ar90Plus));
    if (avgAr90 > 0) {
      const arDeltaPct = round2(((current.ar90Plus - avgAr90) / avgAr90) * 100);
      if (arDeltaPct >= spikePct && current.ar90Plus - avgAr90 >= 1000) {
        anomalies.push({
          severity: arDeltaPct >= 50 ? 'critical' : 'warning',
          kind: 'baseline_drift',
          metric: 'AR 90+ Drift vs. Baseline',
          currentValue: current.ar90Plus,
          thresholdOrBaseline: avgAr90,
          deltaPercent: arDeltaPct,
          message: `AR 90+ ($${current.ar90Plus.toFixed(2)}) spiked +${arDeltaPct}% over baseline ($${avgAr90.toFixed(2)}).`,
          recommendedTool: 'cw_ar_aging_report',
        });
      }
    }

    const priorSla = prior
      .map((h) => h.slaCompliancePct)
      .filter((v): v is number => v !== undefined);
    if (priorSla.length >= 2 && current.slaCompliancePct !== undefined) {
      const avgSla = mean(priorSla);
      const drop = round2(avgSla - current.slaCompliancePct);
      if (drop >= 5) {
        anomalies.push({
          severity: drop >= 10 ? 'critical' : 'warning',
          kind: 'baseline_drift',
          metric: 'SLA Compliance Drift',
          currentValue: current.slaCompliancePct,
          thresholdOrBaseline: avgSla,
          deltaPercent: round2(-drop),
          message: `SLA compliance (${current.slaCompliancePct}%) fell ${drop} pts below ${priorSla.length}-snapshot average (${avgSla}%).`,
          recommendedTool: 'cw_sla_performance',
        });
      }
    }
  }

  const order = { critical: 0, warning: 1, info: 2 };
  return anomalies.sort((a, b) => order[a.severity] - order[b.severity]);
}

export function registerInsightsTools(
  server: McpServer,
  client: ConnectWiseReadOnlyClient,
  resolver: ConnectWiseEntityResolver,
  store: LocalInsightsStore,
  options: { allowProfileSwitch?: boolean } = {}
): void {
  const allowProfileSwitch = options.allowProfileSwitch !== false;

  // 1. Capture KPI Snapshot into Local SQLite History
  server.registerTool(
    'cw_capture_snapshot',
    {
      title: 'Capture ConnectWise KPI Snapshot (Local SQLite History)',
      description:
        'Captures a timestamped read-only ConnectWise KPI snapshot (open tickets, clients waiting, 30d SLA %, ' +
        'unpaid/overdue/90+d AR, recent sales pipeline, expiring 90d MRR, active projects, 7d logged & billable hours) ' +
        'and saves it to local SQLite (~/.connectwise-mcp/history.sqlite) for longitudinal trend tracking and delta reporting.',
      inputSchema: {
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Optional board name substrings to exclude from non-alert backlog & SLA metrics (e.g. ["Alerts", "Patching"]).'),
      },
      annotations: LOCAL_WRITE_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const result = await captureKpiSnapshot(client, store, {
            excludeBoards: args.excludeBoards,
            save: true,
            resolver,
          });
          const profile = client.getActiveProfileInfo().profile || 'default';
          const snapshots = store.listSnapshots({ profile, limit: 60 });
          return pruneResponseData({
            _view: 'kpi_trends',
            capturedNow: true,
            profile,
            snapshot: result.snapshot,
            previousSnapshot: result.previousSnapshot,
            deltas: result.deltas,
            snapshots,
            storeStats: store.getStats(),
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 2. Historical KPI Trends & Live Daily Velocity (Tickets Opened vs Closed + Daily Hours)
  server.registerTool(
    'cw_kpi_trends',
    {
      title: 'KPI Trends & Daily Ticket / Hours Velocity',
      description:
        'Combines live ConnectWise daily ticket inflow vs. closed velocity and daily billable vs. non-billable hours ' +
        'with local SQLite historical KPI snapshots (backlog, AR, SLA, MRR trendlines). Powers SVG time-series charts ' +
        'even on day 1 before snapshots accumulate.',
      inputSchema: {
        days: z
          .number()
          .int()
          .min(7)
          .max(60)
          .optional()
          .default(14)
          .describe('Trailing days for live daily ticket velocity & hours charts (default 14, max 60).'),
        boardName: z.string().optional().describe('Optional single service board filter.'),
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Optional board name substrings to exclude (e.g. ["Alerts", "Patching"]).'),
        snapshotLimit: z.number().int().min(1).max(365).optional().default(90),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const profile = client.getActiveProfileInfo().profile || 'default';
          const dateTo = new Date().toISOString().slice(0, 10);
          const dateFrom = isoDateDaysAgo(args.days - 1);

          let boardId: number | undefined;
          if (args.boardName) {
            const b = await resolver.resolveBoard({ boardName: args.boardName, projectFlag: false });
            boardId = b.id;
          }

          const boardClause = boardId !== undefined ? cwEquals('board/id', boardId) : undefined;
          const excludeBoardCond =
            boardId === undefined
              ? await resolver.buildExcludeBoardCondition(args.excludeBoards)
              : undefined;

          const [openedRes, closedRes, timeRes] = await Promise.all([
            client.getAll<Record<string, unknown>>({
              path: '/service/tickets',
              conditions: joinConditions([
                boardClause,
                excludeBoardCond,
                ...cwDateRange('_info/dateEntered', dateFrom, dateTo),
              ]),
              fields: 'id,board,_info',
              orderBy: 'id desc',
              pageSize: 500,
              maxPages: 4,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/service/tickets',
              conditions: joinConditions([
                boardClause,
                excludeBoardCond,
                ...cwDateRange('closedDate', dateFrom, dateTo),
              ]),
              fields: 'id,board,closedDate',
              orderBy: 'id desc',
              pageSize: 500,
              maxPages: 4,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/time/entries',
              conditions: joinConditions(cwDateRange('timeStart', dateFrom, dateTo)),
              fields: 'id,timeStart,actualHours,billableOption',
              orderBy: 'timeStart desc',
              pageSize: 500,
              maxPages: 5,
            }),
          ]);

          const spine = buildDateSpine(dateFrom, dateTo);
          const velMap = new Map<string, { opened: number; closed: number }>(
            spine.map((d) => [d, { opened: 0, closed: 0 }])
          );
          const hrsMap = new Map<string, { billableHours: number; nonBillableHours: number }>(
            spine.map((d) => [d, { billableHours: 0, nonBillableHours: 0 }])
          );

          let totalOpened = 0;
          for (const t of openedRes.data) {
            if (matchesExcludedBoard(refName(t.board, ''), args.excludeBoards)) continue;
            const d = infoDate(t, 'dateEntered')?.slice(0, 10);
            if (d && velMap.has(d)) {
              velMap.get(d)!.opened += 1;
              totalOpened += 1;
            }
          }

          let totalClosed = 0;
          for (const t of closedRes.data) {
            if (matchesExcludedBoard(refName(t.board, ''), args.excludeBoards)) continue;
            const d = typeof t.closedDate === 'string' ? t.closedDate.slice(0, 10) : undefined;
            if (d && velMap.has(d)) {
              velMap.get(d)!.closed += 1;
              totalClosed += 1;
            }
          }

          let totalHours = 0;
          let billableHours = 0;
          for (const te of timeRes.data) {
            const d = typeof te.timeStart === 'string' ? te.timeStart.slice(0, 10) : undefined;
            const hrs = num(te.actualHours);
            if (d && hrsMap.has(d)) {
              const slot = hrsMap.get(d)!;
              if (te.billableOption === 'Billable') {
                slot.billableHours += hrs;
                billableHours += hrs;
              } else {
                slot.nonBillableHours += hrs;
              }
              totalHours += hrs;
            }
          }

          const dailyTicketVelocity = spine.map((date) => {
            const v = velMap.get(date)!;
            return { date, opened: v.opened, closed: v.closed, net: v.opened - v.closed };
          });

          const dailyHours = spine.map((date) => {
            const h = hrsMap.get(date)!;
            return {
              date,
              billableHours: round2(h.billableHours),
              nonBillableHours: round2(h.nonBillableHours),
              totalHours: round2(h.billableHours + h.nonBillableHours),
            };
          });

          const snapshots = store.listSnapshots({ profile, limit: args.snapshotLimit });

          return pruneResponseData({
            _view: 'kpi_trends',
            profile,
            window: { dateFrom, dateTo, days: args.days },
            filter: { boardName: args.boardName, excludeBoards: args.excludeBoards },
            summary: {
              totalOpened,
              totalClosed,
              netBacklogChange: totalOpened - totalClosed,
              avgDailyOpened: round2(totalOpened / Math.max(1, spine.length)),
              avgDailyClosed: round2(totalClosed / Math.max(1, spine.length)),
              totalHours: round2(totalHours),
              billableHours: round2(billableHours),
              billablePercent: pct(billableHours, totalHours) ?? 0,
              snapshotCount: snapshots.length,
              latestSnapshot: snapshots[snapshots.length - 1] ?? null,
              ticketsTruncated: openedRes.pagination.truncated || closedRes.pagination.truncated,
              timeTruncated: timeRes.pagination.truncated,
            },
            dailyTicketVelocity,
            dailyHours,
            snapshots,
            storeStats: store.getStats(),
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 3. Multi-Profile Keychain Switcher (Production / Sandbox / Multi-Tenant — Read-Only)
  server.registerTool(
    'cw_switch_profile',
    {
      title: 'List or Switch ConnectWise Credential Profiles',
      description:
        'Lists configured macOS Keychain ConnectWise profiles (without exposing any secrets) or switches ' +
        'the active ConnectWise tenant/sandbox profile in-session and flushes cached lookups so data never mixes.',
      inputSchema: {
        action: z.enum(['list', 'switch']).describe('"list" configured profiles or "switch" to a named profile.'),
        profile: z
          .string()
          .optional()
          .describe('Target Keychain profile name (e.g. "default", "sandbox", "production"). Required for action="switch".'),
      },
      // Switching active tenant credentials mutates session state — never mark readOnlyHint=true
      annotations: LOCAL_WRITE_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const availableProfiles = listKeychainProfiles();
        const active = client.getActiveProfileInfo();
        const mergedProfiles = [...new Set([...availableProfiles, active.profile])].sort();

        if (args.action === 'list') {
          return {
            activeProfile: active,
            availableProfiles: mergedProfiles,
            profileSwitchingLocked: !allowProfileSwitch,
            hint: 'Add additional profiles via `npm run setup-credentials -- --profile sandbox`.',
          };
        }

        if (!allowProfileSwitch) {
          throw new Error(
            'In-session profile switching is locked (--lock-profile / CONNECTWISE_LOCK_PROFILE=true or shared HTTP mode) to prevent cross-tenant pivoting. Start a separate instance with --profile instead.'
          );
        }
        if (!args.profile?.trim()) {
          throw new Error('Pass "profile" when action="switch".');
        }
        const switched = client.switchProfile(args.profile);
        return {
          switched: true,
          ...switched,
          availableProfiles: [...new Set([...mergedProfiles, switched.profile])].sort(),
        };
      })
  );

  // 4. Proactive KPI Anomaly & Threshold Alert Engine (Read-Only CW + SQLite Historical Baseline)
  server.registerTool(
    'cw_anomaly_alerts',
    {
      title: 'Proactive KPI Anomaly & Threshold Alerts',
      description:
        'Evaluates live ConnectWise operational and financial KPIs against configurable executive ' +
        'thresholds AND your rolling local SQLite snapshot baseline to surface SLA drops, backlog ' +
        'spikes, clients waiting, AR 90+ jumps, expiring MRR, and license reconciliation leakage.',
      inputSchema: {
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Optional board name substrings to exclude (e.g. ["Alerts", "Patching"]). Pushed server-side.'),
        saveSnapshot: z
          .boolean()
          .optional()
          .default(false)
          .describe('Also save this live KPI sample as a new SQLite snapshot (default false).'),
        slaFloorPercent: z.number().min(50).max(100).optional().default(90),
        clientsWaitingThreshold: z.number().int().min(1).max(500).optional().default(15),
        ar90PlusThreshold: z.number().min(0).optional().default(5000),
        expiringMrrThreshold: z.number().min(0).optional().default(5000),
        monthlyLeakageThreshold: z.number().min(0).optional().default(250),
        baselineSpikePercent: z.number().min(5).max(200).optional().default(20),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const snapRes = await captureKpiSnapshot(client, store, {
            excludeBoards: args.excludeBoards,
            save: args.saveSnapshot,
            resolver,
          });
          const profile = snapRes.snapshot.profile;
          const history = store.listSnapshots({ profile, limit: 30 });
          const latestRecon = store.listReconciliationRuns({ profile, limit: 1 })[0];

          const anomalies = evaluateKpiAnomalies(snapRes.snapshot, history, latestRecon, {
            slaFloorPercent: args.slaFloorPercent,
            clientsWaitingThreshold: args.clientsWaitingThreshold,
            ar90PlusThreshold: args.ar90PlusThreshold,
            expiringMrrThreshold: args.expiringMrrThreshold,
            monthlyLeakageThreshold: args.monthlyLeakageThreshold,
            baselineSpikePercent: args.baselineSpikePercent,
          });

          const criticalCount = anomalies.filter((a) => a.severity === 'critical').length;
          const warningCount = anomalies.filter((a) => a.severity === 'warning').length;
          const status =
            criticalCount > 0 ? 'critical' : warningCount > 0 ? 'warning' : 'healthy';

          return pruneResponseData({
            _view: 'anomaly_alerts',
            profile,
            evaluatedAt: snapRes.snapshot.capturedAt,
            summary: {
              status,
              totalAnomalies: anomalies.length,
              criticalCount,
              warningCount,
              baselineSnapshotsUsed: history.filter((h) => h.id !== snapRes.snapshot.id).length,
              snapshotSaved: args.saveSnapshot,
              openNonAlertTickets: snapRes.snapshot.openNonAlertTickets,
              clientsWaiting: snapRes.snapshot.clientsWaiting,
              slaCompliancePct: snapRes.snapshot.slaCompliancePct ?? null,
              ar90Plus: snapRes.snapshot.ar90Plus,
              expiringMrr90d: snapRes.snapshot.expiringMrr90d,
            },
            anomalies,
            currentSnapshot: snapRes.snapshot,
            deltas: snapRes.deltas ?? null,
          });
        },
        { includeStructuredContent: true }
      )
  );
}
