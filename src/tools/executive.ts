import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import {
  cwDate,
  cwDateRange,
  cwEquals,
  cwLike,
  joinConditions,
  normalizeIsoDateOnly,
} from '../api/conditions.js';
import { pruneResponseData } from '../api/prune.js';
import type { CachedMember, ConnectWiseEntityResolver } from '../api/resolver.js';
import { countBusinessDays } from './analytics.js';
import {
  DASHBOARD_TOOL_META,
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

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return round2(sorted[mid]!);
  return round2((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function avg(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  return round2(values.reduce((s, v) => s + v, 0) / values.length);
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

function infoDate(obj: Record<string, unknown>, key: string): string | undefined {
  const direct = obj[key];
  if (typeof direct === 'string' && direct.trim()) return direct;
  const info = obj._info;
  if (info && typeof info === 'object') {
    const v = (info as Record<string, unknown>)[key];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

function daysBetween(isoDate: string, nowMs: number): number | undefined {
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) return undefined;
  return Math.floor((ts - nowMs) / (1000 * 60 * 60 * 24));
}

function currentWeekRange(): { dateFrom: string; dateTo: string } {
  const now = new Date();
  const utcDay = now.getUTCDay(); // 0 Sun..6 Sat
  const diffToMon = utcDay === 0 ? -6 : 1 - utcDay;
  const mon = new Date(now.getTime() + diffToMon * 24 * 60 * 60 * 1000);
  const fri = new Date(mon.getTime() + 4 * 24 * 60 * 60 * 1000);
  return {
    dateFrom: mon.toISOString().slice(0, 10),
    dateTo: fri.toISOString().slice(0, 10),
  };
}

function overlapHours(
  startIso: string,
  endIso: string,
  winStartMs: number,
  winEndMs: number
): number {
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (Number.isNaN(s) || Number.isNaN(e) || e <= s) return 0;
  const cs = Math.max(s, winStartMs);
  const ce = Math.min(e, winEndMs);
  return ce > cs ? (ce - cs) / (1000 * 60 * 60) : 0;
}

async function safeSection<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn();
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function deltaStat(current: number, baseline: number): {
  current: number;
  baseline: number;
  delta: number;
  percentChange?: number;
} {
  const delta = round2(current - baseline);
  const percentChange =
    baseline !== 0 ? round2(((current - baseline) / Math.abs(baseline)) * 100) : undefined;
  return {
    current: round2(current),
    baseline: round2(baseline),
    delta,
    ...(percentChange !== undefined ? { percentChange } : {}),
  };
}

function matchesExcludedBoard(boardName: string, excludePatterns?: string[]): boolean {
  if (!excludePatterns || excludePatterns.length === 0) return false;
  const lower = boardName.toLowerCase();
  return excludePatterns.some((pat) => {
    const p = pat.trim().toLowerCase();
    return Boolean(p) && lower.includes(p);
  });
}

export function registerExecutiveTools(
  server: McpServer,
  client: ConnectWiseReadOnlyClient,
  resolver: ConnectWiseEntityResolver
): void {
  // 1. SLA Performance & Response/Resolution Report
  server.registerTool(
    'cw_sla_performance',
    {
      title: 'ConnectWise SLA Performance & Response/Resolution Report',
      description:
        'Analyzes service ticket SLA compliance across a date range (optional board/company filter): ' +
        'computes SLA meet/breach %, average & median respond/resplan/resolve minutes, breakdowns by ' +
        'priority, company, and board, and surfaces breached tickets.',
      inputSchema: {
        dateFrom: z.string().describe('Start date inclusive on _info/dateEntered (YYYY-MM-DD or ISO-8601).'),
        dateTo: z.string().describe('End date inclusive on _info/dateEntered (YYYY-MM-DD or ISO-8601).'),
        boardId: z.number().int().positive().optional().describe('Optional service board ID.'),
        boardName: z.string().optional().describe('Optional service board name (auto-resolved).'),
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Optional board name substrings to exclude (e.g. ["Alerts", "Patching"]).'),
        companyId: z.number().int().positive().optional().describe('Optional numeric company ID.'),
        companyName: z.string().optional().describe('Optional company name substring filter.'),
        includeOpen: z
          .boolean()
          .optional()
          .default(true)
          .describe('Include still-open tickets alongside closed tickets (default true).'),
        maxPages: z.number().int().min(1).max(15).optional().default(8),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const safeFrom = normalizeIsoDateOnly(args.dateFrom);
          const safeTo = normalizeIsoDateOnly(args.dateTo);
          const clauses: Array<string | undefined> = [
            ...cwDateRange('_info/dateEntered', safeFrom, safeTo),
          ];

          let resolvedBoardName: string | undefined;
          if (args.boardId !== undefined || args.boardName) {
            const b = await resolver.resolveBoard({
              boardId: args.boardId,
              boardName: args.boardName,
              projectFlag: false,
            });
            clauses.push(cwEquals('board/id', b.id));
            resolvedBoardName = b.name;
          } else if (args.excludeBoards?.length) {
            const exclCond = await resolver.buildExcludeBoardCondition(args.excludeBoards);
            if (exclCond) clauses.push(exclCond);
          }
          if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
          if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
          if (!args.includeOpen) clauses.push(cwEquals('closedFlag', true));

          const res = await client.getAll<Record<string, unknown>>({
            path: '/service/tickets',
            conditions: joinConditions(clauses),
            fields: [
              'id',
              'summary',
              'board',
              'status',
              'company',
              'priority',
              'owner',
              'closedFlag',
              'closedDate',
              'respondMinutes',
              'resPlanMinutes',
              'resolveMinutes',
              'isInSla',
              'slaStatus',
              'sla',
              '_info',
            ].join(','),
            orderBy: 'id desc',
            pageSize: 500,
            maxPages: args.maxPages,
          });

          let closedCount = 0;
          let openCount = 0;
          let inSlaCount = 0;
          let breachedCount = 0;
          let unevaluatedCount = 0;

          const respondMins: number[] = [];
          const resPlanMins: number[] = [];
          const resolveMins: number[] = [];

          interface Bucket {
            total: number;
            inSla: number;
            breached: number;
            respond: number[];
            resolve: number[];
          }

          const byPriorityMap = new Map<string, Bucket>();
          const byCompanyMap = new Map<string, Bucket>();
          const byBoardMap = new Map<string, Bucket>();
          const breachedTickets: Array<Record<string, unknown>> = [];

          const touchBucket = (
            map: Map<string, Bucket>,
            key: string,
            inSla: boolean | undefined,
            respMin: number | undefined,
            resMin: number | undefined
          ) => {
            const b = map.get(key) ?? {
              total: 0,
              inSla: 0,
              breached: 0,
              respond: [],
              resolve: [],
            };
            b.total += 1;
            if (inSla === true) b.inSla += 1;
            else if (inSla === false) b.breached += 1;
            if (respMin !== undefined) b.respond.push(respMin);
            if (resMin !== undefined) b.resolve.push(resMin);
            map.set(key, b);
          };

          for (const t of res.data) {
            const board = refName(t.board, 'Unknown');
            if (matchesExcludedBoard(board, args.excludeBoards)) continue;

            if (t.closedFlag === true) closedCount += 1;
            else openCount += 1;

            const isInSla = typeof t.isInSla === 'boolean' ? t.isInSla : undefined;
            if (isInSla === true) inSlaCount += 1;
            else if (isInSla === false) breachedCount += 1;
            else unevaluatedCount += 1;

            const respMin =
              typeof t.respondMinutes === 'number' && t.respondMinutes >= 0
                ? t.respondMinutes
                : undefined;
            const planMin =
              typeof t.resPlanMinutes === 'number' && t.resPlanMinutes >= 0
                ? t.resPlanMinutes
                : undefined;
            const resMin =
              typeof t.resolveMinutes === 'number' && t.resolveMinutes >= 0
                ? t.resolveMinutes
                : undefined;

            if (respMin !== undefined) respondMins.push(respMin);
            if (planMin !== undefined) resPlanMins.push(planMin);
            if (resMin !== undefined) resolveMins.push(resMin);

            const prio = refName(t.priority, 'Unspecified');
            const comp = refName(t.company, 'Unknown');

            touchBucket(byPriorityMap, prio, isInSla, respMin, resMin);
            touchBucket(byCompanyMap, comp, isInSla, respMin, resMin);
            touchBucket(byBoardMap, board, isInSla, respMin, resMin);

            if (isInSla === false && breachedTickets.length < 30) {
              breachedTickets.push(
                pruneResponseData({
                  id: t.id,
                  summary: t.summary,
                  company: comp,
                  board,
                  priority: prio,
                  status: refName(t.status, 'Unknown'),
                  owner: refIdentifier(t.owner, 'Unassigned'),
                  slaStatus: t.slaStatus,
                  respondMinutes: respMin,
                  resolveMinutes: resMin,
                  dateEntered: infoDate(t, 'dateEntered'),
                })
              );
            }
          }

          const formatBuckets = (map: Map<string, Bucket>, limit = 20) =>
            [...map.entries()]
              .map(([name, b]) => {
                const evaluated = b.inSla + b.breached;
                return pruneResponseData({
                  name,
                  total: b.total,
                  inSla: b.inSla,
                  breached: b.breached,
                  compliancePercent: pct(b.inSla, evaluated),
                  avgRespondMinutes: avg(b.respond),
                  avgResolveMinutes: avg(b.resolve),
                });
              })
              .sort((a, b) => (b.breached as number) - (a.breached as number) || (b.total as number) - (a.total as number))
              .slice(0, limit);

          const evaluatedTotal = inSlaCount + breachedCount;

          return pruneResponseData({
            _view: 'sla_performance',
            filter: {
              dateFrom: args.dateFrom,
              dateTo: args.dateTo,
              board: resolvedBoardName,
              companyName: args.companyName,
              companyId: args.companyId,
              includeOpen: args.includeOpen,
            },
            summary: {
              totalTickets: closedCount + openCount,
              closedCount,
              openCount,
              slaEvaluatedCount: evaluatedTotal,
              inSlaCount,
              breachedCount,
              unevaluatedCount,
              slaCompliancePercent: pct(inSlaCount, evaluatedTotal),
              avgRespondMinutes: avg(respondMins),
              medianRespondMinutes: median(respondMins),
              avgResPlanMinutes: avg(resPlanMins),
              avgResolveMinutes: avg(resolveMins),
              medianResolveMinutes: median(resolveMins),
              truncated: res.pagination.truncated,
            },
            byPriority: formatBuckets(byPriorityMap, 15),
            byBoard: formatBuckets(byBoardMap, 15),
            byCompany: formatBuckets(byCompanyMap, 20),
            breachedTickets,
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 2. Renewal & Expiration Radar (Agreements + Warranties + Project Deadlines)
  server.registerTool(
    'cw_renewal_radar',
    {
      title: 'ConnectWise Renewal & Expiration Radar',
      description:
        'Scans upcoming (and recently passed) expirations across active agreements, hardware/license ' +
        'configuration warranties, and open project estimated end dates over the next N days.',
      inputSchema: {
        daysAhead: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .default(90)
          .describe('Lookahead horizon in days (default 90).'),
        includePastDueDays: z
          .number()
          .int()
          .min(0)
          .max(365)
          .optional()
          .default(30)
          .describe('Also include items expired within the past N days (default 30).'),
        companyId: z.number().int().positive().optional(),
        companyName: z.string().optional(),
        includeAgreements: z.boolean().optional().default(true),
        includeAdditionsMrr: z
          .boolean()
          .optional()
          .default(true)
          .describe(
            'Inspect active /additions for up to 20 expiring agreements to capture true MRR when header billAmount is 0 (default true).'
          ),
        includeConfigurations: z.boolean().optional().default(true),
        includeProjects: z.boolean().optional().default(true),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const nowMs = Date.now();
          const pastDate = new Date(nowMs - args.includePastDueDays * 86_400_000)
            .toISOString()
            .slice(0, 10);
          const futureDate = new Date(nowMs + args.daysAhead * 86_400_000)
            .toISOString()
            .slice(0, 10);

          const compClauses: Array<string | undefined> = [];
          if (args.companyId !== undefined) compClauses.push(cwEquals('company/id', args.companyId));
          if (args.companyName) compClauses.push(cwLike('company/name', args.companyName));

          const [agreementsRes, configsRes, projectsRes] = await Promise.all([
            args.includeAgreements
              ? safeSection(async () => {
                  const r = await client.getAll<Record<string, unknown>>({
                    path: '/finance/agreements',
                    conditions: joinConditions([
                      cwEquals('cancelledFlag', false),
                      cwEquals('noEndingDateFlag', false),
                      `endDate >= ${cwDate(pastDate, false)}`,
                      `endDate <= ${cwDate(futureDate, true)}`,
                      ...compClauses,
                    ]),
                    fields: 'id,name,type,company,endDate,billAmount,billingCycle,startDate',
                    orderBy: 'endDate asc',
                    pageSize: 200,
                    maxPages: 5,
                  });
                  const enriched = await Promise.all(
                    r.data.map(async (ag, idx) => {
                      const endDate = typeof ag.endDate === 'string' ? ag.endDate : '';
                      const daysRemaining = daysBetween(endDate, nowMs);
                      const baseBill = typeof ag.billAmount === 'number' ? ag.billAmount : 0;
                      let additionsPrice = 0;
                      const agId = typeof ag.id === 'number' ? ag.id : undefined;
                      if (args.includeAdditionsMrr && agId !== undefined && idx < 20) {
                        try {
                          const addRes = await client.getAll<Record<string, unknown>>({
                            path: '/finance/agreements/{parentId}/additions',
                            pathParams: { parentId: agId },
                            conditions: 'cancelledDate=null',
                            fields: 'id,extPrice,billCustomer',
                            pageSize: 1000,
                            maxPages: 1,
                            cacheTtlMs: 60_000,
                          });
                          for (const item of addRes.data) {
                            if (
                              item.billCustomer !== 'DoNotBill' &&
                              typeof item.extPrice === 'number'
                            ) {
                              additionsPrice += item.extPrice;
                            }
                          }
                        } catch {
                          // Fallback to header billAmount if additions cannot be read
                        }
                      }
                      const monthlyRecurringRevenue = round2(baseBill + additionsPrice);
                      return pruneResponseData({
                        id: ag.id,
                        name: ag.name,
                        company: refName(ag.company),
                        type: refName(ag.type, ''),
                        endDate,
                        daysRemaining,
                        bucket:
                          daysRemaining === undefined
                            ? 'unknown'
                            : daysRemaining < 0
                              ? 'expired'
                              : daysRemaining <= 30
                                ? 'urgent_30d'
                                : daysRemaining <= 60
                                  ? 'upcoming_60d'
                                  : 'horizon',
                        billAmount: baseBill,
                        additionsMonthlyPrice: round2(additionsPrice),
                        monthlyRecurringRevenue,
                        billingCycle: refName(ag.billingCycle, ''),
                      });
                    })
                  );
                  return enriched;
                })
              : Promise.resolve(undefined),
            args.includeConfigurations
              ? safeSection(async () => {
                  const r = await client.getAll<Record<string, unknown>>({
                    path: '/company/configurations',
                    conditions: joinConditions([
                      cwEquals('activeFlag', true),
                      'warrantyExpirationDate != null',
                      `warrantyExpirationDate >= ${cwDate(pastDate, false)}`,
                      `warrantyExpirationDate <= ${cwDate(futureDate, true)}`,
                      ...compClauses,
                    ]),
                    fields:
                      'id,name,type,company,serialNumber,modelNumber,manufacturer,warrantyExpirationDate,needsRenewalFlag',
                    orderBy: 'warrantyExpirationDate asc',
                    pageSize: 200,
                    maxPages: 5,
                  });
                  return r.data.map((cfg) => {
                    const exp =
                      typeof cfg.warrantyExpirationDate === 'string'
                        ? cfg.warrantyExpirationDate
                        : '';
                    const daysRemaining = daysBetween(exp, nowMs);
                    return pruneResponseData({
                      id: cfg.id,
                      name: cfg.name,
                      company: refName(cfg.company),
                      type: refName(cfg.type, ''),
                      serialNumber: cfg.serialNumber,
                      modelNumber: cfg.modelNumber,
                      warrantyExpirationDate: exp,
                      daysRemaining,
                      bucket:
                        daysRemaining === undefined
                          ? 'unknown'
                          : daysRemaining < 0
                            ? 'expired'
                            : daysRemaining <= 30
                              ? 'urgent_30d'
                              : daysRemaining <= 60
                                ? 'upcoming_60d'
                                : 'horizon',
                    });
                  });
                })
              : Promise.resolve(undefined),
            args.includeProjects
              ? safeSection(async () => {
                  const r = await client.getAll<Record<string, unknown>>({
                    path: '/project/projects',
                    conditions: joinConditions([
                      cwEquals('closedFlag', false),
                      'estimatedEnd != null',
                      `estimatedEnd >= ${cwDate(pastDate, false)}`,
                      `estimatedEnd <= ${cwDate(futureDate, true)}`,
                      ...compClauses,
                    ]),
                    fields:
                      'id,name,company,board,status,manager,estimatedEnd,percentComplete,budgetHours,actualHours',
                    orderBy: 'estimatedEnd asc',
                    pageSize: 200,
                    maxPages: 4,
                  });
                  return r.data.map((p) => {
                    const end = typeof p.estimatedEnd === 'string' ? p.estimatedEnd : '';
                    const daysRemaining = daysBetween(end, nowMs);
                    return pruneResponseData({
                      id: p.id,
                      name: p.name,
                      company: refName(p.company),
                      status: refName(p.status, ''),
                      manager: refIdentifier(p.manager, 'Unassigned'),
                      estimatedEnd: end,
                      daysRemaining,
                      percentComplete: p.percentComplete,
                      budgetHours: p.budgetHours,
                      actualHours: p.actualHours,
                      bucket:
                        daysRemaining === undefined
                          ? 'unknown'
                          : daysRemaining < 0
                            ? 'expired'
                            : daysRemaining <= 30
                              ? 'urgent_30d'
                              : daysRemaining <= 60
                                ? 'upcoming_60d'
                                : 'horizon',
                    });
                  });
                })
              : Promise.resolve(undefined),
          ]);

          let atRiskAgreementRevenue = 0;
          if (Array.isArray(agreementsRes)) {
            for (const ag of agreementsRes) {
              if (typeof ag.monthlyRecurringRevenue === 'number') {
                atRiskAgreementRevenue += ag.monthlyRecurringRevenue;
              } else if (typeof ag.billAmount === 'number') {
                atRiskAgreementRevenue += ag.billAmount;
              }
            }
          }

          return pruneResponseData({
            _view: 'renewal_radar',
            window: {
              pastDate,
              futureDate,
              daysAhead: args.daysAhead,
              includePastDueDays: args.includePastDueDays,
            },
            summary: {
              expiringAgreementsCount: Array.isArray(agreementsRes) ? agreementsRes.length : 0,
              atRiskAgreementRevenue: round2(atRiskAgreementRevenue),
              expiringWarrantiesCount: Array.isArray(configsRes) ? configsRes.length : 0,
              upcomingProjectDeadlinesCount: Array.isArray(projectsRes) ? projectsRes.length : 0,
            },
            ...(agreementsRes !== undefined
              ? {
                  agreements: Array.isArray(agreementsRes)
                    ? agreementsRes.slice(0, 60)
                    : agreementsRes,
                }
              : {}),
            ...(configsRes !== undefined
              ? {
                  configurations: Array.isArray(configsRes)
                    ? configsRes.slice(0, 60)
                    : configsRes,
                }
              : {}),
            ...(projectsRes !== undefined
              ? {
                  projects: Array.isArray(projectsRes) ? projectsRes.slice(0, 60) : projectsRes,
                }
              : {}),
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 3. Tech Workload & Ticket Distribution
  server.registerTool(
    'cw_tech_workload',
    {
      title: 'Technician Workload & Ticket Distribution',
      description:
        'Combines open service tickets, open project tickets, scheduled hours, and logged time entries ' +
        'per active technician so service managers can spot overloaded techs and rebalance queues.',
      inputSchema: {
        departmentName: z.string().optional().describe('Optional filter by member defaultDepartment/name.'),
        boardName: z.string().optional().describe('Optional single service board filter (auto-resolved).'),
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Optional board name substrings to exclude (e.g. ["Alerts", "Patching"]).'),
        dateFrom: z
          .string()
          .optional()
          .describe('Start of week/window for schedule & logged hours (defaults to Monday of current week).'),
        dateTo: z
          .string()
          .optional()
          .describe('End of week/window for schedule & logged hours (defaults to Friday of current week).'),
        includeProjectTickets: z.boolean().optional().default(true),
        maxPages: z.number().int().min(1).max(12).optional().default(6),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const defWeek = currentWeekRange();
          const dateFrom = args.dateFrom?.trim() ? normalizeIsoDateOnly(args.dateFrom) : defWeek.dateFrom;
          const dateTo = args.dateTo?.trim() ? normalizeIsoDateOnly(args.dateTo) : defWeek.dateTo;

          const allMembers = await resolver.getActiveMembers();
          const deptFilter = args.departmentName?.trim().toLowerCase();
          const members = allMembers.filter((m) => {
            if (m.licenseClass === 'A') return false;
            if (deptFilter && m.defaultDepartment?.name?.toLowerCase() !== deptFilter) return false;
            return true;
          });

          let boardFilterId: number | undefined;
          let excludeBoardCond: string | undefined;
          if (args.boardName) {
            const b = await resolver.resolveBoard({ boardName: args.boardName, projectFlag: false });
            boardFilterId = b.id;
          } else if (args.excludeBoards?.length) {
            excludeBoardCond = await resolver.buildExcludeBoardCondition(args.excludeBoards);
          }

          const [svcTicketsRes, projTicketsRes, schedRes, timeRes] = await Promise.all([
            client.getAll<Record<string, unknown>>({
              path: '/service/tickets',
              conditions: joinConditions([
                cwEquals('closedFlag', false),
                boardFilterId !== undefined ? cwEquals('board/id', boardFilterId) : excludeBoardCond,
              ]),
              fields: 'id,board,status,priority,owner,resources,isInSla,actualHours,budgetHours',
              orderBy: 'id desc',
              pageSize: 500,
              maxPages: args.maxPages,
            }),
            args.includeProjectTickets
              ? safeSection(() =>
                  client.getAll<Record<string, unknown>>({
                    path: '/project/tickets',
                    conditions: cwEquals('closedFlag', false),
                    fields: 'id,project,status,owner,resources',
                    orderBy: 'id desc',
                    pageSize: 250,
                    maxPages: Math.min(args.maxPages, 4),
                  })
                )
              : Promise.resolve(undefined),
            safeSection(() =>
              client.getAll<Record<string, unknown>>({
                path: '/schedule/entries',
                conditions: joinConditions([
                  `dateEnd >= ${cwDate(dateFrom, false)}`,
                  `dateStart <= ${cwDate(dateTo, true)}`,
                ]),
                fields: 'id,member,dateStart,dateEnd',
                pageSize: 250,
                maxPages: 6,
              })
            ),
            safeSection(() =>
              client.getAll<Record<string, unknown>>({
                path: '/time/entries',
                conditions: joinConditions(cwDateRange('timeStart', dateFrom, dateTo)),
                fields: 'id,member,actualHours,billableOption',
                pageSize: 250,
                maxPages: 6,
              })
            ),
          ]);

          interface TechStat {
            member: CachedMember;
            svcTicketIds: Set<number>;
            highPrioIds: Set<number>;
            slaBreachedIds: Set<number>;
            projTicketIds: Set<number>;
            scheduledHours: number;
            loggedHours: number;
            billableHours: number;
          }

          const byIdent = new Map<string, TechStat>();
          const byId = new Map<number, TechStat>();
          for (const m of members) {
            const stat: TechStat = {
              member: m,
              svcTicketIds: new Set(),
              highPrioIds: new Set(),
              slaBreachedIds: new Set(),
              projTicketIds: new Set(),
              scheduledHours: 0,
              loggedHours: 0,
              billableHours: 0,
            };
            byIdent.set(m.identifier.toLowerCase(), stat);
            byId.set(m.id, stat);
          }

          const extractAssignedIdents = (ticket: Record<string, unknown>): string[] => {
            const out = new Set<string>();
            const owner = ticket.owner as { identifier?: string } | undefined;
            if (owner?.identifier) out.add(owner.identifier.toLowerCase());
            if (typeof ticket.resources === 'string' && ticket.resources.trim()) {
              for (const part of ticket.resources.split(',')) {
                const p = part.trim().toLowerCase();
                if (p) out.add(p);
              }
            }
            return [...out];
          };

          let unassignedServiceTickets = 0;
          let analyzedServiceTickets = 0;
          for (const t of svcTicketsRes.data) {
            if (matchesExcludedBoard(refName(t.board, ''), args.excludeBoards)) continue;
            analyzedServiceTickets += 1;
            const tid = typeof t.id === 'number' ? t.id : -1;
            const idents = extractAssignedIdents(t);
            if (idents.length === 0) {
              unassignedServiceTickets += 1;
              continue;
            }
            const prio = refName(t.priority, '').toLowerCase();
            const isHigh = /priority\s*[12]|urgent|emergency|critical|high/i.test(prio);
            const isBreached = t.isInSla === false;

            for (const ident of idents) {
              const st = byIdent.get(ident);
              if (!st || tid < 0) continue;
              st.svcTicketIds.add(tid);
              if (isHigh) st.highPrioIds.add(tid);
              if (isBreached) st.slaBreachedIds.add(tid);
            }
          }

          if (projTicketsRes && 'data' in projTicketsRes) {
            for (const pt of projTicketsRes.data) {
              const tid = typeof pt.id === 'number' ? pt.id : -1;
              for (const ident of extractAssignedIdents(pt)) {
                const st = byIdent.get(ident);
                if (st && tid >= 0) st.projTicketIds.add(tid);
              }
            }
          }

          const winStartMs = Date.parse(`${dateFrom}T00:00:00Z`);
          const winEndMs = Date.parse(`${dateTo}T23:59:59Z`);
          if (schedRes && 'data' in schedRes) {
            for (const s of schedRes.data) {
              const memObj = s.member as { id?: number; identifier?: string } | undefined;
              const st =
                (typeof memObj?.id === 'number' ? byId.get(memObj.id) : undefined) ??
                (memObj?.identifier ? byIdent.get(memObj.identifier.toLowerCase()) : undefined);
              if (!st || typeof s.dateStart !== 'string' || typeof s.dateEnd !== 'string') continue;
              st.scheduledHours += overlapHours(s.dateStart, s.dateEnd, winStartMs, winEndMs);
            }
          }

          if (timeRes && 'data' in timeRes) {
            for (const te of timeRes.data) {
              const memObj = te.member as { id?: number; identifier?: string } | undefined;
              const st =
                (typeof memObj?.id === 'number' ? byId.get(memObj.id) : undefined) ??
                (memObj?.identifier ? byIdent.get(memObj.identifier.toLowerCase()) : undefined);
              if (!st) continue;
              const hrs = typeof te.actualHours === 'number' ? te.actualHours : 0;
              st.loggedHours += hrs;
              if (te.billableOption === 'Billable') st.billableHours += hrs;
            }
          }

          const businessDays = countBusinessDays(dateFrom, dateTo);
          const workloads = [...byId.values()]
            .map((st) => {
              const dailyCap =
                typeof st.member.dailyCapacity === 'number' && st.member.dailyCapacity > 0
                  ? st.member.dailyCapacity
                  : 8;
              const windowCapacityHours = round2(dailyCap * businessDays);
              const openServiceTickets = st.svcTicketIds.size;
              const openProjectTickets = st.projTicketIds.size;
              const totalOpenTickets = openServiceTickets + openProjectTickets;
              const slaBreachedTickets = st.slaBreachedIds.size;
              const highPriorityTickets = st.highPrioIds.size;
              const schedPct = pct(st.scheduledHours, windowCapacityHours) ?? 0;

              // Transparent composite workload score for sorting
              const loadScore = round2(
                totalOpenTickets * 2 +
                  highPriorityTickets * 3 +
                  slaBreachedTickets * 5 +
                  schedPct * 0.25
              );

              return pruneResponseData({
                id: st.member.id,
                identifier: st.member.identifier,
                name: `${st.member.firstName ?? ''} ${st.member.lastName ?? ''}`.trim(),
                department: st.member.defaultDepartment?.name,
                openServiceTickets,
                openProjectTickets,
                totalOpenTickets,
                highPriorityTickets,
                slaBreachedTickets,
                scheduledHours: round2(st.scheduledHours),
                loggedHours: round2(st.loggedHours),
                billableHours: round2(st.billableHours),
                windowCapacityHours,
                scheduledPercent: pct(st.scheduledHours, windowCapacityHours),
                loadScore,
              });
            })
            .sort((a, b) => (b.loadScore as number) - (a.loadScore as number));

          return {
            _view: 'tech_workload',
            window: { dateFrom, dateTo, businessDays },
            summary: {
              technicianCount: workloads.length,
              analyzedServiceTickets,
              unassignedServiceTickets,
              serviceTicketsTruncated: svcTicketsRes.pagination.truncated,
            },
            technicians: workloads,
          };
        },
        { includeStructuredContent: true }
      )
  );

  // 4. Time Entry Quality & Billing Hygiene Audit
  server.registerTool(
    'cw_time_entry_audit',
    {
      title: 'Audit Time Entry Quality & Billing Hygiene',
      description:
        'Pre-billing hygiene scan of /time/entries over a date range: detects blank/short notes, ' +
        'overlapping time blocks per technician, deducted hours, zero/excessive (>12h) entries, and stale unapproved entries.',
      inputSchema: {
        dateFrom: z.string().describe('Start date inclusive (YYYY-MM-DD or ISO-8601).'),
        dateTo: z.string().describe('End date inclusive (YYYY-MM-DD or ISO-8601).'),
        memberSearch: z.string().optional().describe('Optional single member identifier or name.'),
        companyName: z.string().optional().describe('Optional company name substring filter.'),
        minNoteLength: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .default(15)
          .describe('Flag entries whose client notes are shorter than this many chars (default 15).'),
        staleUnapprovedDays: z
          .number()
          .int()
          .min(1)
          .max(180)
          .optional()
          .default(7)
          .describe('Flag Open/Rejected entries older than this many days (default 7).'),
        maxPages: z.number().int().min(1).max(15).optional().default(10),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
        const clauses: Array<string | undefined> = [
          ...cwDateRange('timeStart', args.dateFrom, args.dateTo),
        ];
        if (args.memberSearch) {
          const m = await resolver.resolveMember({ memberSearch: args.memberSearch });
          clauses.push(cwEquals('member/id', m.id));
        }
        if (args.companyName) clauses.push(cwLike('company/name', args.companyName));

        const res = await client.getAll<Record<string, unknown>>({
          path: '/time/entries',
          conditions: joinConditions(clauses),
          fields:
            'id,member,company,chargeToId,chargeToType,timeStart,timeEnd,actualHours,hoursDeduct,hoursBilled,billableOption,status,notes,internalNotes',
          orderBy: 'timeStart asc',
          pageSize: 250,
          maxPages: args.maxPages,
        });

        const staleCutoffMs = Date.now() - args.staleUnapprovedDays * 86_400_000;
        const missingOrShortNotes: Array<Record<string, unknown>> = [];
        const deductedHours: Array<Record<string, unknown>> = [];
        const unusualDuration: Array<Record<string, unknown>> = [];
        const staleUnapproved: Array<Record<string, unknown>> = [];
        const overlaps: Array<Record<string, unknown>> = [];

        const intervalsByMember = new Map<
          string,
          Array<{ id: unknown; startMs: number; endMs: number; start: string; end: string; company: string }>
        >();
        const memberIssueCounts = new Map<string, number>();
        const flagMember = (ident: string) =>
          memberIssueCounts.set(ident, (memberIssueCounts.get(ident) ?? 0) + 1);

        for (const e of res.data) {
          const mem = refIdentifier(e.member, 'unknown');
          const comp = refName(e.company, '(Internal)');
          const notes = typeof e.notes === 'string' ? e.notes.trim() : '';
          const actual = typeof e.actualHours === 'number' ? e.actualHours : 0;
          const deduct = typeof e.hoursDeduct === 'number' ? e.hoursDeduct : 0;
          const status = typeof e.status === 'string' ? e.status : 'Unknown';

          const brief = pruneResponseData({
            id: e.id,
            member: mem,
            company: comp,
            chargeToId: e.chargeToId,
            chargeToType: e.chargeToType,
            timeStart: e.timeStart,
            timeEnd: e.timeEnd,
            actualHours: actual,
            hoursDeduct: deduct > 0 ? deduct : undefined,
            billableOption: e.billableOption,
            status,
            notesPreview: notes.slice(0, 80) || '(blank)',
          });

          if (notes.length < args.minNoteLength) {
            missingOrShortNotes.push(brief);
            flagMember(mem);
          }
          if (deduct > 0) {
            deductedHours.push(brief);
            flagMember(mem);
          }
          if (actual <= 0 || actual > 12) {
            unusualDuration.push(brief);
            flagMember(mem);
          }
          if (
            (status === 'Open' || status === 'Rejected') &&
            typeof e.timeStart === 'string' &&
            Date.parse(e.timeStart) < staleCutoffMs
          ) {
            staleUnapproved.push(brief);
            flagMember(mem);
          }

          if (typeof e.timeStart === 'string' && typeof e.timeEnd === 'string') {
            const sMs = Date.parse(e.timeStart);
            const eMs = Date.parse(e.timeEnd);
            if (!Number.isNaN(sMs) && !Number.isNaN(eMs) && eMs > sMs) {
              const list = intervalsByMember.get(mem) ?? [];
              list.push({
                id: e.id,
                startMs: sMs,
                endMs: eMs,
                start: e.timeStart,
                end: e.timeEnd,
                company: comp,
              });
              intervalsByMember.set(mem, list);
            }
          }
        }

        // Detect >1 minute overlaps per member
        for (const [mem, list] of intervalsByMember.entries()) {
          list.sort((a, b) => a.startMs - b.startMs);
          for (let i = 1; i < list.length; i++) {
            const prev = list[i - 1]!;
            const curr = list[i]!;
            const overlapMin = Math.round((prev.endMs - curr.startMs) / 60_000);
            if (overlapMin > 1) {
              overlaps.push({
                member: mem,
                overlapMinutes: overlapMin,
                entryA: { id: prev.id, company: prev.company, start: prev.start, end: prev.end },
                entryB: { id: curr.id, company: curr.company, start: curr.start, end: curr.end },
              });
              flagMember(mem);
            }
          }
        }

        return {
          _view: 'time_entry_audit',
          dateRange: { dateFrom: args.dateFrom, dateTo: args.dateTo },
          summary: {
            entriesScanned: res.data.length,
            truncated: res.pagination.truncated,
            missingOrShortNotesCount: missingOrShortNotes.length,
            deductedHoursCount: deductedHours.length,
            overlappingPairsCount: overlaps.length,
            unusualDurationCount: unusualDuration.length,
            staleUnapprovedCount: staleUnapproved.length,
          },
          byMemberIssueCount: [...memberIssueCounts.entries()]
            .map(([member, issueCount]) => ({ member, issueCount }))
            .sort((a, b) => b.issueCount - a.issueCount),
          missingOrShortNotes: missingOrShortNotes.slice(0, 25),
          deductedHours: deductedHours.slice(0, 25),
          overlaps: overlaps.slice(0, 25),
          unusualDuration: unusualDuration.slice(0, 25),
          staleUnapproved: staleUnapproved.slice(0, 25),
        };
      }, { includeStructuredContent: true })
  );

  // 5. CSAT / Service Survey Results
  server.registerTool(
    'cw_survey_results',
    {
      title: 'Get ConnectWise CSAT Survey Results',
      description:
        'Reads /service/surveys and /service/surveys/{parentId}/results to summarize customer ' +
        'satisfaction scores, average points, follow-up requests (contactMeFlag), and written client feedback.',
      inputSchema: {
        surveyId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Specific survey ID (if omitted, queries all active surveys).'),
        companyId: z.number().int().positive().optional(),
        companyName: z.string().optional(),
        dateFrom: z.string().optional().describe('Filter _info/dateEntered >= dateFrom.'),
        dateTo: z.string().optional().describe('Filter _info/dateEntered <= dateTo.'),
        lowScoreThreshold: z
          .number()
          .optional()
          .describe('Optional totalPoints threshold to flag low-satisfaction responses.'),
        pageSize: z.number().int().min(1).max(250).optional().default(100),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
        const surveysRes = await client.get<Array<Record<string, unknown>>>({
          path: '/service/surveys',
          conditions: args.surveyId !== undefined ? cwEquals('id', args.surveyId) : cwEquals('inactiveFlag', false),
          fields: 'id,name,inactiveFlag',
          pageSize: 50,
        });

        const surveys = Array.isArray(surveysRes.data) ? surveysRes.data : [];
        const clauses: Array<string | undefined> = [];
        if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
        if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
        clauses.push(...cwDateRange('_info/dateEntered', args.dateFrom, args.dateTo));
        const cond = joinConditions(clauses);

        const allResponses: Array<Record<string, unknown>> = [];
        const surveySummaries: Array<Record<string, unknown>> = [];

        await Promise.all(
          surveys.slice(0, 10).map(async (survey) => {
            const sid = typeof survey.id === 'number' ? survey.id : undefined;
            if (sid === undefined) return;
            const res = await safeSection(() =>
              client.get<Array<Record<string, unknown>>>({
                path: '/service/surveys/{parentId}/results',
                pathParams: { parentId: sid },
                conditions: cond,
                fields: 'id,ticketId,company,contact,totalPoints,contactMeFlag,footerResponse,_info',
                orderBy: 'id desc',
                pageSize: args.pageSize,
              })
            );
            if (!res || 'error' in res || !Array.isArray(res.data)) {
              surveySummaries.push({
                id: sid,
                name: survey.name,
                error: res && 'error' in res ? res.error : 'Unable to fetch results',
              });
              return;
            }
            const pts = res.data
              .map((r) => (typeof r.totalPoints === 'number' ? r.totalPoints : undefined))
              .filter((v): v is number => v !== undefined);
            surveySummaries.push(
              pruneResponseData({
                id: sid,
                name: survey.name,
                responseCount: res.data.length,
                avgPoints: avg(pts),
              })
            );
            for (const r of res.data) {
              allResponses.push({
                surveyId: sid,
                surveyName: survey.name,
                ...r,
              });
            }
          })
        );

        const allPoints = allResponses
          .map((r) => (typeof r.totalPoints === 'number' ? r.totalPoints : undefined))
          .filter((v): v is number => v !== undefined);
        const contactMeRequests = allResponses.filter((r) => r.contactMeFlag === true);
        const lowScores =
          args.lowScoreThreshold !== undefined
            ? allResponses.filter(
                (r) =>
                  typeof r.totalPoints === 'number' && r.totalPoints <= args.lowScoreThreshold!
              )
            : [];

        const recentFeedback = allResponses
          .filter((r) => typeof r.footerResponse === 'string' && r.footerResponse.trim().length > 0)
          .slice(0, 25)
          .map((r) =>
            pruneResponseData({
              id: r.id,
              surveyName: r.surveyName,
              ticketId: r.ticketId,
              company: refName(r.company, ''),
              contact: refName(r.contact, ''),
              totalPoints: r.totalPoints,
              contactMeFlag: r.contactMeFlag,
              feedback: r.footerResponse,
              dateEntered: infoDate(r, 'dateEntered'),
            })
          );

        return pruneResponseData({
          _view: 'survey_results',
          summary: {
            surveysChecked: surveys.length,
            totalResponses: allResponses.length,
            avgPoints: avg(allPoints),
            medianPoints: median(allPoints),
            contactMeRequestedCount: contactMeRequests.length,
            ...(args.lowScoreThreshold !== undefined ? { lowScoreCount: lowScores.length } : {}),
          },
          surveys: surveySummaries,
          ...(args.lowScoreThreshold !== undefined
            ? { lowScores: pruneResponseData(lowScores.slice(0, 25)) }
            : {}),
          contactMeRequests: pruneResponseData(contactMeRequests.slice(0, 25)),
          recentFeedback,
        });
      }, { includeStructuredContent: true })
  );

  // 6. Client Risk Radar
  server.registerTool(
    'cw_client_risk_radar',
    {
      title: 'Client Risk & Account Health Radar',
      description:
        'Ranks active client companies by combined operational and financial warning signals: ' +
        'open ticket load, SLA breaches, stale open tickets (>14d), and overdue unpaid AR invoices.',
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().default(20),
        staleDays: z.number().int().min(1).max(180).optional().default(14),
        boardName: z.string().optional().describe('Optional single service board filter.'),
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Optional board name substrings to exclude (e.g. ["Alerts", "Patching"]).'),
        maxPages: z.number().int().min(1).max(10).optional().default(6),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const today = new Date().toISOString().slice(0, 10);
          const staleCutoffMs = Date.now() - args.staleDays * 86_400_000;

          let boardFilterId: number | undefined;
          let excludeBoardCond: string | undefined;
          if (args.boardName) {
            const b = await resolver.resolveBoard({ boardName: args.boardName, projectFlag: false });
            boardFilterId = b.id;
          } else if (args.excludeBoards?.length) {
            excludeBoardCond = await resolver.buildExcludeBoardCondition(args.excludeBoards);
          }

          const [ticketsRes, overdueInvRes, agreementsRes] = await Promise.all([
            client.getAll<Record<string, unknown>>({
              path: '/service/tickets',
              conditions: joinConditions([
                cwEquals('closedFlag', false),
                boardFilterId !== undefined ? cwEquals('board/id', boardFilterId) : excludeBoardCond,
              ]),
              fields: 'id,board,company,priority,isInSla,slaStatus,_info',
              orderBy: 'id desc',
              pageSize: 500,
              maxPages: args.maxPages,
            }),
            safeSection(() =>
              client.getAll<Record<string, unknown>>({
                path: '/finance/invoices',
                conditions: joinConditions(['balance > 0', `dueDate < ${cwDate(today, false)}`]),
                fields: 'id,company,invoiceNumber,dueDate,total,balance',
                orderBy: 'balance desc',
                pageSize: 250,
                maxPages: 4,
              })
            ),
            safeSection(() =>
              client.getAll<Record<string, unknown>>({
                path: '/finance/agreements',
                conditions: cwEquals('cancelledFlag', false),
                fields: 'id,company,billAmount',
                pageSize: 250,
                maxPages: 4,
              })
            ),
          ]);

          interface ClientRisk {
            companyId?: number;
            companyName: string;
            openTickets: number;
            slaBreached: number;
            highPriority: number;
            staleTickets: number;
            overdueInvoiceCount: number;
            overdueBalance: number;
            activeAgreements: number;
            monthlyAgreementRevenue: number;
          }

          const byCompany = new Map<string, ClientRisk>();
          const getClient = (obj: unknown): ClientRisk | undefined => {
            const name = refName(obj, '');
            if (!name) return undefined;
            const id =
              obj && typeof obj === 'object' && typeof (obj as { id?: number }).id === 'number'
                ? (obj as { id: number }).id
                : undefined;
            const key = id !== undefined ? `id:${id}` : `name:${name.toLowerCase()}`;
            let rec = byCompany.get(key);
            if (!rec) {
              rec = {
                companyId: id,
                companyName: name,
                openTickets: 0,
                slaBreached: 0,
                highPriority: 0,
                staleTickets: 0,
                overdueInvoiceCount: 0,
                overdueBalance: 0,
                activeAgreements: 0,
                monthlyAgreementRevenue: 0,
              };
              byCompany.set(key, rec);
            }
            return rec;
          };

          let analyzedOpenTickets = 0;
          for (const t of ticketsRes.data) {
            if (matchesExcludedBoard(refName(t.board, ''), args.excludeBoards)) continue;
            analyzedOpenTickets += 1;
            const c = getClient(t.company);
            if (!c) continue;
            c.openTickets += 1;
            if (t.isInSla === false) c.slaBreached += 1;
            const prio = refName(t.priority, '').toLowerCase();
            if (/priority\s*[12]|urgent|emergency|critical|high/i.test(prio)) c.highPriority += 1;
            const lu = infoDate(t, 'lastUpdated');
            if (lu && Date.parse(lu) < staleCutoffMs) c.staleTickets += 1;
          }

          if (overdueInvRes && 'data' in overdueInvRes) {
            for (const inv of overdueInvRes.data) {
              const c = getClient(inv.company);
              if (!c) continue;
              c.overdueInvoiceCount += 1;
              if (typeof inv.balance === 'number') c.overdueBalance += inv.balance;
            }
          }

          if (agreementsRes && 'data' in agreementsRes) {
            for (const ag of agreementsRes.data) {
              const c = getClient(ag.company);
              if (!c) continue;
              c.activeAgreements += 1;
              if (typeof ag.billAmount === 'number') c.monthlyAgreementRevenue += ag.billAmount;
            }
          }

          const ranked = [...byCompany.values()]
            .map((c) => {
              const riskFactors: string[] = [];
              if (c.slaBreached > 0) riskFactors.push(`${c.slaBreached} SLA breached`);
              if (c.highPriority > 0) riskFactors.push(`${c.highPriority} high-priority open`);
              if (c.staleTickets > 0) riskFactors.push(`${c.staleTickets} stale (>${args.staleDays}d)`);
              if (c.overdueBalance > 0) {
                riskFactors.push(
                  `$${round2(c.overdueBalance).toLocaleString('en-US')} overdue AR (${c.overdueInvoiceCount} inv)`
                );
              }

              const riskScore = round2(
                c.slaBreached * 15 +
                  c.highPriority * 6 +
                  c.staleTickets * 3 +
                  c.openTickets * 1 +
                  Math.min(50, c.overdueBalance / 500) +
                  c.overdueInvoiceCount * 4
              );

              return pruneResponseData({
                companyId: c.companyId,
                companyName: c.companyName,
                riskScore,
                riskLevel: riskScore >= 40 ? 'high' : riskScore >= 18 ? 'medium' : 'low',
                openTickets: c.openTickets,
                slaBreached: c.slaBreached,
                highPriority: c.highPriority,
                staleTickets: c.staleTickets,
                overdueInvoiceCount: c.overdueInvoiceCount,
                overdueBalance: round2(c.overdueBalance),
                activeAgreements: c.activeAgreements,
                monthlyAgreementRevenue: round2(c.monthlyAgreementRevenue),
                riskFactors,
              });
            })
            .filter((r) => (r.riskScore as number) > 0)
            .sort((a, b) => (b.riskScore as number) - (a.riskScore as number))
            .slice(0, args.limit);

          return {
            _view: 'client_risk_radar',
            summary: {
              companiesEvaluated: byCompany.size,
              returnedTopRisk: ranked.length,
              highRiskCount: ranked.filter((r) => r.riskLevel === 'high').length,
              mediumRiskCount: ranked.filter((r) => r.riskLevel === 'medium').length,
              analyzedOpenTickets,
              ticketsTruncated: ticketsRes.pagination.truncated,
            },
            accounts: ranked,
          };
        },
        { includeStructuredContent: true }
      )
  );

  // 7. Period-over-Period Comparison
  server.registerTool(
    'cw_compare_periods',
    {
      title: 'Compare Two ConnectWise Time Periods',
      description:
        'Side-by-side comparison of two date ranges (e.g. this month vs. last month, or Q4 vs. Q3) ' +
        'for tickets created, tickets closed, SLA compliance %, avg resolution time, logged hours, and billable %.',
      inputSchema: {
        currentFrom: z.string().describe('Current period start YYYY-MM-DD.'),
        currentTo: z.string().describe('Current period end YYYY-MM-DD.'),
        previousFrom: z.string().describe('Baseline/previous period start YYYY-MM-DD.'),
        previousTo: z.string().describe('Baseline/previous period end YYYY-MM-DD.'),
        boardName: z.string().optional().describe('Optional service board name filter.'),
        companyName: z.string().optional().describe('Optional company name substring filter.'),
        memberSearch: z.string().optional().describe('Optional member filter for time entries.'),
        maxPages: z.number().int().min(1).max(10).optional().default(6),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          let boardId: number | undefined;
          if (args.boardName) {
            const b = await resolver.resolveBoard({ boardName: args.boardName, projectFlag: false });
            boardId = b.id;
          }
          let memberId: number | undefined;
          if (args.memberSearch) {
            const m = await resolver.resolveMember({ memberSearch: args.memberSearch });
            memberId = m.id;
          }

          const measurePeriod = async (from: string, to: string) => {
            const ticketBase: Array<string | undefined> = [];
            if (boardId !== undefined) ticketBase.push(cwEquals('board/id', boardId));
            if (args.companyName) ticketBase.push(cwLike('company/name', args.companyName));

            const timeClauses: Array<string | undefined> = [
              ...cwDateRange('timeStart', from, to),
            ];
            if (memberId !== undefined) timeClauses.push(cwEquals('member/id', memberId));
            if (args.companyName) timeClauses.push(cwLike('company/name', args.companyName));

            const [createdCount, closedCount, tickets, timeEntries] = await Promise.all([
              client.count({
                path: '/service/tickets',
                conditions: joinConditions([
                  ...ticketBase,
                  ...cwDateRange('_info/dateEntered', from, to),
                ]),
              }),
              client.count({
                path: '/service/tickets',
                conditions: joinConditions([
                  ...ticketBase,
                  cwEquals('closedFlag', true),
                  ...cwDateRange('closedDate', from, to),
                ]),
              }),
              client.getAll<Record<string, unknown>>({
                path: '/service/tickets',
                conditions: joinConditions([
                  ...ticketBase,
                  ...cwDateRange('_info/dateEntered', from, to),
                ]),
                fields: 'id,isInSla,respondMinutes,resolveMinutes',
                pageSize: 250,
                maxPages: args.maxPages,
              }),
              client.getAll<Record<string, unknown>>({
                path: '/time/entries',
                conditions: joinConditions(timeClauses),
                fields: 'id,actualHours,hoursBilled,billableOption',
                pageSize: 250,
                maxPages: args.maxPages,
              }),
            ]);

            let inSla = 0;
            let breached = 0;
            const resolveMins: number[] = [];
            for (const t of tickets.data) {
              if (t.isInSla === true) inSla += 1;
              else if (t.isInSla === false) breached += 1;
              if (typeof t.resolveMinutes === 'number' && t.resolveMinutes >= 0) {
                resolveMins.push(t.resolveMinutes);
              }
            }

            let totalHours = 0;
            let billableHours = 0;
            for (const te of timeEntries.data) {
              const ah = typeof te.actualHours === 'number' ? te.actualHours : 0;
              totalHours += ah;
              if (te.billableOption === 'Billable') billableHours += ah;
            }

            return {
              from,
              to,
              ticketsCreated: createdCount.count,
              ticketsClosed: closedCount.count,
              slaCompliancePercent: pct(inSla, inSla + breached) ?? 0,
              avgResolveMinutes: avg(resolveMins) ?? 0,
              totalHours: round2(totalHours),
              billableHours: round2(billableHours),
              billablePercent: pct(billableHours, totalHours) ?? 0,
              truncated: tickets.pagination.truncated || timeEntries.pagination.truncated,
            };
          };

          const [current, previous] = await Promise.all([
            measurePeriod(args.currentFrom, args.currentTo),
            measurePeriod(args.previousFrom, args.previousTo),
          ]);

          return pruneResponseData({
            _view: 'compare_periods',
            filters: {
              boardName: args.boardName,
              companyName: args.companyName,
              memberSearch: args.memberSearch,
            },
            periods: {
              current: { from: current.from, to: current.to },
              previous: { from: previous.from, to: previous.to },
            },
            comparison: {
              ticketsCreated: deltaStat(current.ticketsCreated, previous.ticketsCreated),
              ticketsClosed: deltaStat(current.ticketsClosed, previous.ticketsClosed),
              slaCompliancePercent: deltaStat(
                current.slaCompliancePercent,
                previous.slaCompliancePercent
              ),
              avgResolveMinutes: deltaStat(current.avgResolveMinutes, previous.avgResolveMinutes),
              totalHours: deltaStat(current.totalHours, previous.totalHours),
              billableHours: deltaStat(current.billableHours, previous.billableHours),
              billablePercent: deltaStat(current.billablePercent, previous.billablePercent),
            },
            truncated: current.truncated || previous.truncated,
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 8. Service Desk Noise-Reduction & Pareto Analysis
  server.registerTool(
    'cw_service_noise_report',
    {
      title: 'Service Desk Noise-Reduction & Pareto Report',
      description:
        'Identifies where your service desk is spending the most tickets and technician hours over a ' +
        'date window: ranks noisiest boards, companies (with % of volume), recurring Type/SubType/Item ' +
        'categories, ticket sources, and top hour-burner / over-budget tickets.',
      inputSchema: {
        dateFrom: z.string().describe('Start date inclusive on _info/dateEntered (YYYY-MM-DD or ISO-8601).'),
        dateTo: z.string().describe('End date inclusive on _info/dateEntered (YYYY-MM-DD or ISO-8601).'),
        boardName: z.string().optional().describe('Optional single service board filter.'),
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Optional board name substrings to exclude (e.g. ["Alerts", "Patching"]).'),
        companyName: z.string().optional().describe('Optional company name substring filter.'),
        maxPages: z.number().int().min(1).max(12).optional().default(8),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const clauses: Array<string | undefined> = [
            ...cwDateRange('_info/dateEntered', args.dateFrom, args.dateTo),
          ];
          if (args.boardName) {
            const b = await resolver.resolveBoard({ boardName: args.boardName, projectFlag: false });
            clauses.push(cwEquals('board/id', b.id));
          } else if (args.excludeBoards?.length) {
            const exclCond = await resolver.buildExcludeBoardCondition(args.excludeBoards);
            if (exclCond) clauses.push(exclCond);
          }
          if (args.companyName) clauses.push(cwLike('company/name', args.companyName));

          const res = await client.getAll<Record<string, unknown>>({
            path: '/service/tickets',
            conditions: joinConditions(clauses),
            fields:
              'id,summary,board,company,type,subType,item,source,status,priority,owner,closedFlag,actualHours,budgetHours,_info',
            orderBy: 'id desc',
            pageSize: 500,
            maxPages: args.maxPages,
          });

          interface NoiseBucket {
            tickets: number;
            hours: number;
            openCount: number;
          }

          const byBoard = new Map<string, NoiseBucket>();
          const byCompany = new Map<string, NoiseBucket>();
          const byCategory = new Map<string, NoiseBucket>();
          const bySource = new Map<string, NoiseBucket>();

          const touch = (map: Map<string, NoiseBucket>, key: string, hrs: number, isOpen: boolean) => {
            const cur = map.get(key) ?? { tickets: 0, hours: 0, openCount: 0 };
            cur.tickets += 1;
            cur.hours += hrs;
            if (isOpen) cur.openCount += 1;
            map.set(key, cur);
          };

          let totalTickets = 0;
          let totalHours = 0;
          let openTickets = 0;
          let overBudgetCount = 0;
          const hourBurners: Array<Record<string, unknown>> = [];

          for (const t of res.data) {
            const board = refName(t.board, 'Unknown');
            if (matchesExcludedBoard(board, args.excludeBoards)) continue;

            totalTickets += 1;
            const hrs = typeof t.actualHours === 'number' ? t.actualHours : 0;
            const budget = typeof t.budgetHours === 'number' ? t.budgetHours : 0;
            const isOpen = t.closedFlag !== true;
            totalHours += hrs;
            if (isOpen) openTickets += 1;
            if (budget > 0 && hrs > budget) overBudgetCount += 1;

            const comp = refName(t.company, 'Unknown');
            const typeN = refName(t.type, '');
            const subN = refName(t.subType, '');
            const itemN = refName(t.item, '');
            const cat = [typeN, subN, itemN].filter(Boolean).join(' / ') || '(Uncategorized)';
            const src = refName(t.source, '(Unspecified)');

            touch(byBoard, board, hrs, isOpen);
            touch(byCompany, comp, hrs, isOpen);
            touch(byCategory, cat, hrs, isOpen);
            touch(bySource, src, hrs, isOpen);

            if (hrs > 0) {
              hourBurners.push(
                pruneResponseData({
                  id: t.id,
                  summary: t.summary,
                  company: comp,
                  board,
                  category: cat,
                  status: refName(t.status, 'Unknown'),
                  owner: refIdentifier(t.owner, 'Unassigned'),
                  actualHours: round2(hrs),
                  budgetHours: budget > 0 ? round2(budget) : undefined,
                  overBudget: budget > 0 && hrs > budget ? true : undefined,
                })
              );
            }
          }

          const rank = (map: Map<string, NoiseBucket>, limit = 15) =>
            [...map.entries()]
              .map(([name, b]) => ({
                name,
                tickets: b.tickets,
                ticketSharePercent: pct(b.tickets, totalTickets),
                hours: round2(b.hours),
                hourSharePercent: pct(b.hours, totalHours),
                openCount: b.openCount,
              }))
              .sort((a, b) => b.tickets - a.tickets || b.hours - a.hours)
              .slice(0, limit);

          hourBurners.sort((a, b) => ((b.actualHours as number) ?? 0) - ((a.actualHours as number) ?? 0));

          const topCompanies = rank(byCompany, 15);
          const top5Share = topCompanies
            .slice(0, 5)
            .reduce((sum, c) => sum + (c.ticketSharePercent ?? 0), 0);

          return pruneResponseData({
            _view: 'service_noise_report',
            filter: {
              dateFrom: args.dateFrom,
              dateTo: args.dateTo,
              boardName: args.boardName,
              excludeBoards: args.excludeBoards,
              companyName: args.companyName,
            },
            summary: {
              totalTickets,
              openTickets,
              totalHours: round2(totalHours),
              avgHoursPerTicket: totalTickets > 0 ? round2(totalHours / totalTickets) : 0,
              overBudgetTicketCount: overBudgetCount,
              top5CompaniesTicketSharePercent: round2(top5Share),
              truncated: res.pagination.truncated,
            },
            byBoard: rank(byBoard, 15),
            byCompany: topCompanies,
            byCategory: rank(byCategory, 20),
            bySource: rank(bySource, 10),
            topHourBurners: hourBurners.slice(0, 20),
          });
        },
        { includeStructuredContent: true }
      )
  );
}
