import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import {
  cwDateRange,
  cwEquals,
  cwLike,
  joinConditions,
  normalizeIsoDateOnly,
} from '../api/conditions.js';
import { pruneResponseData } from '../api/prune.js';
import type { ConnectWiseEntityResolver } from '../api/resolver.js';
import { countBusinessDays } from './analytics.js';
import {
  createProgressReporter,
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

function avg(vals: number[]): number | undefined {
  if (vals.length === 0) return undefined;
  return round2(vals.reduce((s, v) => s + v, 0) / vals.length);
}

function median(vals: number[]): number | undefined {
  if (vals.length === 0) return undefined;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? round2(s[m]!) : round2((s[m - 1]! + s[m]!) / 2);
}

function parseNum(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number.parseFloat(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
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

function defaultPeriod(daysBack = 30): { dateFrom: string; dateTo: string } {
  const now = new Date();
  const dateTo = now.toISOString().slice(0, 10);
  const dateFrom = new Date(now.getTime() - (daysBack - 1) * 86_400_000).toISOString().slice(0, 10);
  return { dateFrom, dateTo };
}

export function registerScorecardTools(
  server: McpServer,
  client: ConnectWiseReadOnlyClient,
  resolver: ConnectWiseEntityResolver
): void {
  // 1. Portfolio Agreement Profitability & EHR Matrix (Cognition360 / MSPbots flagship executive view)
  server.registerTool(
    'cw_agreement_profitability_matrix',
    {
      title: 'Portfolio Agreement Profitability & EHR Matrix (All Managed Clients)',
      description:
        'Ranks active ConnectWise recurring agreements across your entire client portfolio by Effective Hourly Rate ' +
        '(EHR), Gross Margin %, Tool/Addition COGS, Labor Hours, and Contribution Profit. Automatically surfaces ' +
        'underwater/at-risk contracts alongside top-performing star accounts using true additions-backed MRR.',
      inputSchema: {
        dateFrom: z.string().optional().describe('Period start YYYY-MM-DD (defaults to 30 days ago).'),
        dateTo: z.string().optional().describe('Period end YYYY-MM-DD (defaults to today).'),
        companyName: z.string().optional().describe('Optional company name substring filter.'),
        agreementType: z.string().optional().describe('Optional agreement type substring filter (e.g. "Managed").'),
        targetEhr: z
          .number()
          .min(10)
          .max(1000)
          .optional()
          .default(125)
          .describe('Target Effective Hourly Rate in $/hr (default 125).'),
        targetMarginPercent: z
          .number()
          .min(0)
          .max(100)
          .optional()
          .default(45)
          .describe('Target Gross Margin % threshold (default 45).'),
        defaultHourlyCost: z
          .number()
          .min(0)
          .max(500)
          .optional()
          .describe('Fallback internal labor hourly cost when member hourlyCost is unset in ConnectWise.'),
        includeTimeAndMaterials: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            'Include pure Time & Materials / Billable rate-card agreements (default false, focuses on Managed/fixed-fee recurring contracts). When true, billable T&M time revenue (actualHours * hourlyRate) is also included.'
          ),
        maxAgreements: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .default(35)
          .describe('Max active agreements to enrich with additions MRR/COGS (prioritizes agreements with logged hours first; default 35).'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args, extra) =>
      runSafeTool(
        async () => {
          const progress = createProgressReporter(extra);
          const def = defaultPeriod(30);
          const dateFrom = args.dateFrom?.trim() ? normalizeIsoDateOnly(args.dateFrom) : def.dateFrom;
          const dateTo = args.dateTo?.trim() ? normalizeIsoDateOnly(args.dateTo) : def.dateTo;
          const startMs = Date.parse(`${dateFrom}T00:00:00Z`);
          const endMs = Date.parse(`${dateTo}T23:59:59Z`);
          const periodDays = Math.max(1, Math.round((endMs - startMs) / 86_400_000) + 1);
          const monthFactor = periodDays / 30.4375;

          await progress.report(1, 3, 'Fetching active agreements, period time entries & member cost rates...');

          const agClauses: Array<string | undefined> = [cwEquals('cancelledFlag', false)];
          if (!args.includeTimeAndMaterials) {
            // Exclude pure T&M / Custom Rate agreements (billAmount=0 AND billTime="Billable") server-side
            agClauses.push('(billAmount>0 or billTime!="Billable")');
          }
          if (args.companyName) agClauses.push(cwLike('company/name', args.companyName));
          if (args.agreementType) agClauses.push(cwLike('type/name', args.agreementType));

          const timeClauses: Array<string | undefined> = [
            'agreement/id!=null',
            ...cwDateRange('timeStart', dateFrom, dateTo),
          ];
          if (args.companyName) timeClauses.push(cwLike('company/name', args.companyName));

          const [members, agreementsRes, timeRes] = await Promise.all([
            resolver.getActiveMembers(),
            client.getAll<Record<string, unknown>>({
              path: '/finance/agreements',
              conditions: joinConditions(agClauses),
              fields: 'id,name,company,type,billAmount,billTime,startDate,endDate,noEndingDateFlag',
              orderBy: 'id desc',
              pageSize: 1000,
              maxPages: 3,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/time/entries',
              conditions: joinConditions(timeClauses),
              fields: 'id,agreement,company,member,actualHours,hourlyCost,hourlyRate,billableOption',
              orderBy: 'timeStart desc',
              pageSize: 1000,
              maxPages: 4,
            }),
          ]);

          const memberCostMap = new Map<string, number>();
          for (const m of members) {
            const hc = parseNum(m.hourlyCost);
            if (hc !== undefined) memberCostMap.set(m.identifier.toLowerCase(), hc);
          }

          // Group logged hours, internal labor cost, and any T&M/overage billable time revenue by agreementId
          const laborByAgreement = new Map<
            number,
            { hours: number; laborCost: number; billableTimeRevenue: number; entries: number }
          >();
          for (const te of timeRes.data) {
            const agObj = te.agreement as { id?: number } | undefined;
            const agId = agObj?.id;
            if (typeof agId !== 'number') continue;
            const hrs = parseNum(te.actualHours) ?? 0;
            if (hrs <= 0) continue;
            const memIdent = refIdentifier(te.member, '').toLowerCase();
            const rate =
              parseNum(te.hourlyCost) ??
              (memIdent ? memberCostMap.get(memIdent) : undefined) ??
              args.defaultHourlyCost ??
              0;
            const billOpt = String(te.billableOption ?? '');
            const billRate = parseNum(te.hourlyRate) ?? 0;
            const tmRev = billOpt === 'Billable' && billRate > 0 ? hrs * billRate : 0;
            const cur = laborByAgreement.get(agId) ?? {
              hours: 0,
              laborCost: 0,
              billableTimeRevenue: 0,
              entries: 0,
            };
            cur.hours += hrs;
            cur.laborCost += hrs * rate;
            cur.billableTimeRevenue += tmRev;
            cur.entries += 1;
            laborByAgreement.set(agId, cur);
          }

          // Prioritize agreements with logged hours first (highest labor first), then highest base billAmount
          const prioritized = [...agreementsRes.data]
            .filter((ag) => typeof ag.id === 'number')
            .sort((a, b) => {
              const ha = laborByAgreement.get(a.id as number)?.hours ?? 0;
              const hb = laborByAgreement.get(b.id as number)?.hours ?? 0;
              if (hb !== ha) return hb - ha;
              return (parseNum(b.billAmount) ?? 0) - (parseNum(a.billAmount) ?? 0);
            })
            .slice(0, args.maxAgreements);

          // Enrich prioritized agreements with cached active additions (true MRR + Tool COGS)
          await progress.report(
            2,
            3,
            `Enriching top ${prioritized.length} agreements with recurring additions MRR & Tool COGS...`
          );
          const evaluated = await Promise.all(
            prioritized.map(async (ag) => {
              const agId = ag.id as number;
              const baseBill = parseNum(ag.billAmount) ?? 0;
              let additionsPrice = 0;
              let additionsCost = 0;
              let activeAdditionsCount = 0;

              try {
                const addRes = await client.getAll<Record<string, unknown>>({
                  path: '/finance/agreements/{parentId}/additions',
                  pathParams: { parentId: agId },
                  conditions: 'cancelledDate=null',
                  fields: 'id,extPrice,extCost,billCustomer',
                  pageSize: 1000,
                  maxPages: 1,
                  cacheTtlMs: 60_000,
                });
                activeAdditionsCount = addRes.data.length;
                for (const item of addRes.data) {
                  if (item.billCustomer !== 'DoNotBill') {
                    additionsPrice += parseNum(item.extPrice) ?? 0;
                  }
                  additionsCost += parseNum(item.extCost) ?? 0;
                }
              } catch {
                // Fallback to header billAmount when additions cannot be read
              }

              const labor = laborByAgreement.get(agId) ?? {
                hours: 0,
                laborCost: 0,
                billableTimeRevenue: 0,
                entries: 0,
              };
              const monthlyRevenue = round2(baseBill + additionsPrice);
              const recurringPeriodRevenue = round2(monthlyRevenue * monthFactor);
              const billableTimeRevenue = round2(labor.billableTimeRevenue);
              const periodRevenue = round2(recurringPeriodRevenue + billableTimeRevenue);
              const toolCogs = round2(additionsCost * monthFactor);
              const laborHours = round2(labor.hours);
              const laborCost = round2(labor.laborCost);
              const totalCost = round2(toolCogs + laborCost);
              const grossProfit = round2(periodRevenue - totalCost);
              const grossMarginPercent = pct(grossProfit, periodRevenue);
              const netServiceRevenue = periodRevenue - toolCogs;
              const effectiveHourlyRate =
                laborHours > 0 ? round2(netServiceRevenue / laborHours) : undefined;
              const grossEhr = laborHours > 0 ? round2(periodRevenue / laborHours) : undefined;

              let tier: 'underwater' | 'at_risk' | 'healthy' | 'star' = 'healthy';
              if (
                grossProfit < 0 ||
                (effectiveHourlyRate !== undefined && effectiveHourlyRate < args.targetEhr * 0.6)
              ) {
                tier = 'underwater';
              } else if (
                (grossMarginPercent !== undefined && grossMarginPercent < args.targetMarginPercent) ||
                (effectiveHourlyRate !== undefined && effectiveHourlyRate < args.targetEhr)
              ) {
                tier = 'at_risk';
              } else if (
                (grossMarginPercent ?? 0) >= 65 &&
                (effectiveHourlyRate === undefined || effectiveHourlyRate >= args.targetEhr * 1.4)
              ) {
                tier = 'star';
              }

              const compObj = ag.company as { id?: number; name?: string } | undefined;
              return {
                agreementId: agId,
                agreementName: String(ag.name ?? `Agreement #${agId}`),
                agreementType: refName(ag.type, ''),
                billTime: typeof ag.billTime === 'string' ? ag.billTime : undefined,
                companyId: compObj?.id,
                companyName: compObj?.name ?? 'Unknown',
                activeAdditionsCount,
                monthlyRevenue,
                recurringPeriodRevenue,
                ...(billableTimeRevenue > 0 ? { billableTimeRevenue } : {}),
                periodRevenue,
                toolCogs,
                laborHours,
                laborCost,
                totalCost,
                grossProfit,
                grossMarginPercent,
                effectiveHourlyRate,
                grossEhr,
                tier,
              };
            })
          );

          // Exclude zero-revenue + zero-labor inactive shell agreements from portfolio distortion
          const meaningful = evaluated.filter(
            (r) => r.monthlyRevenue > 0 || r.laborHours > 0 || r.toolCogs > 0
          );

          let totalMonthlyRevenue = 0;
          let totalPeriodRevenue = 0;
          let totalToolCogs = 0;
          let totalLaborCost = 0;
          let totalLaborHours = 0;
          let underwaterCount = 0;
          let atRiskCount = 0;
          let healthyCount = 0;
          let starCount = 0;

          for (const r of meaningful) {
            totalMonthlyRevenue += r.monthlyRevenue;
            totalPeriodRevenue += r.periodRevenue;
            totalToolCogs += r.toolCogs;
            totalLaborCost += r.laborCost;
            totalLaborHours += r.laborHours;
            if (r.tier === 'underwater') underwaterCount += 1;
            else if (r.tier === 'at_risk') atRiskCount += 1;
            else if (r.tier === 'star') starCount += 1;
            else healthyCount += 1;
          }

          const portfolioGrossProfit = round2(totalPeriodRevenue - totalToolCogs - totalLaborCost);
          await progress.report(3, 3, 'Ranking portfolio agreements by EHR & gross margin...');
          const portfolioMarginPercent = pct(portfolioGrossProfit, totalPeriodRevenue);
          const blendedEhr =
            totalLaborHours > 0
              ? round2((totalPeriodRevenue - totalToolCogs) / totalLaborHours)
              : undefined;

          // Rank worst EHR / profit first so executives immediately see bleeding agreements
          const tierRank: Record<string, number> = {
            underwater: 0,
            at_risk: 1,
            healthy: 2,
            star: 3,
          };
          meaningful.sort(
            (a, b) =>
              (tierRank[a.tier] ?? 2) - (tierRank[b.tier] ?? 2) ||
              (a.effectiveHourlyRate ?? 999_999) - (b.effectiveHourlyRate ?? 999_999) ||
              a.grossProfit - b.grossProfit
          );

          return pruneResponseData({
            _view: 'profitability_matrix',
            period: { dateFrom, dateTo, periodDays },
            targets: {
              targetEhr: args.targetEhr,
              targetMarginPercent: args.targetMarginPercent,
            },
            summary: {
              totalActiveAgreementsFound: agreementsRes.data.length,
              agreementsEvaluated: meaningful.length,
              totalMonthlyRevenue: round2(totalMonthlyRevenue),
              totalPeriodRevenue: round2(totalPeriodRevenue),
              totalToolCogs: round2(totalToolCogs),
              totalLaborCost: round2(totalLaborCost),
              totalLaborHours: round2(totalLaborHours),
              portfolioGrossProfit,
              portfolioMarginPercent,
              blendedEhr,
              underwaterCount,
              atRiskCount,
              healthyCount,
              starCount,
              agreementsTruncated: agreementsRes.pagination.truncated,
              timeTruncated: timeRes.pagination.truncated,
            },
            agreements: meaningful,
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 2. Service Desk & Technician Performance Scorecard (BrightGauge / Service Leadership flagship view)
  server.registerTool(
    'cw_service_scorecard',
    {
      title: 'Service Desk & Technician Scorecard (Kill Rate, Same-Day Fix, SLA & Utilization)',
      description:
        'Computes industry-standard BrightGauge & Service Leadership KPIs across your service desk and per technician: ' +
        'Kill Rate (closed / opened %, target >=100%), Same-Day Resolution %, Fast/Single-Touch Resolution %, ' +
        'SLA Met %, Over-Budget Ticket %, Utilization %, Billable %, and Same-Day Time Entry Hygiene %.',
      inputSchema: {
        dateFrom: z.string().optional().describe('Period start YYYY-MM-DD (defaults to 30 days ago).'),
        dateTo: z.string().optional().describe('Period end YYYY-MM-DD (defaults to today).'),
        boardName: z.string().optional().describe('Optional single service board filter.'),
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Optional board name substrings to exclude (e.g. ["Alerts", "Patching"]). Pushed server-side.'),
        departmentName: z.string().optional().describe('Optional member department filter.'),
        maxPages: z.number().int().min(1).max(12).optional().default(6),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args, extra) =>
      runSafeTool(
        async () => {
          const progress = createProgressReporter(extra);
          const def = defaultPeriod(30);
          const dateFrom = args.dateFrom?.trim() ? normalizeIsoDateOnly(args.dateFrom) : def.dateFrom;
          const dateTo = args.dateTo?.trim() ? normalizeIsoDateOnly(args.dateTo) : def.dateTo;
          const businessDays = countBusinessDays(dateFrom, dateTo);
          await progress.report(1, 3, 'Fetching opened/closed tickets, time entries & active members...');

          let boardFilterId: number | undefined;
          let resolvedBoardName: string | undefined;
          let excludeBoardCond: string | undefined;
          if (args.boardName) {
            const b = await resolver.resolveBoard({ boardName: args.boardName, projectFlag: false });
            boardFilterId = b.id;
            resolvedBoardName = b.name;
          } else if (args.excludeBoards?.length) {
            excludeBoardCond = await resolver.buildExcludeBoardCondition(args.excludeBoards);
          }

          const boardClause =
            boardFilterId !== undefined ? cwEquals('board/id', boardFilterId) : excludeBoardCond;

          const [allMembers, openedRes, closedRes, timeRes] = await Promise.all([
            resolver.getActiveMembers(),
            client.getAll<Record<string, unknown>>({
              path: '/service/tickets',
              conditions: joinConditions([
                boardClause,
                ...cwDateRange('_info/dateEntered', dateFrom, dateTo),
              ]),
              fields: 'id,board,owner,closedFlag',
              orderBy: 'id desc',
              pageSize: 1000,
              maxPages: args.maxPages,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/service/tickets',
              conditions: joinConditions([
                boardClause,
                ...cwDateRange('closedDate', dateFrom, dateTo),
              ]),
              fields:
                'id,board,owner,closedDate,isInSla,respondMinutes,resolveMinutes,actualHours,budgetHours,_info',
              orderBy: 'id desc',
              pageSize: 1000,
              maxPages: args.maxPages,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/time/entries',
              conditions: joinConditions(cwDateRange('timeStart', dateFrom, dateTo)),
              fields: 'id,member,timeStart,dateEntered,actualHours,billableOption,notes,_info',
              orderBy: 'timeStart desc',
              pageSize: 1000,
              maxPages: args.maxPages,
            }),
          ]);

          const deptFilter = args.departmentName?.trim().toLowerCase();
          const eligibleMembers = allMembers.filter((m) => {
            if (m.licenseClass === 'A') return false;
            if (deptFilter && m.defaultDepartment?.name?.toLowerCase() !== deptFilter) return false;
            return true;
          });

          interface BoardKill {
            opened: number;
            closed: number;
            inSla: number;
            breached: number;
          }
          const byBoard = new Map<string, BoardKill>();

          let totalOpened = 0;
          for (const t of openedRes.data) {
            const b = refName(t.board, 'Unknown');
            if (matchesExcludedBoard(b, args.excludeBoards)) continue;
            totalOpened += 1;
            const cur = byBoard.get(b) ?? { opened: 0, closed: 0, inSla: 0, breached: 0 };
            cur.opened += 1;
            byBoard.set(b, cur);
          }

          interface TechAgg {
            identifier: string;
            name: string;
            department?: string;
            dailyCapacity: number;
            closedTickets: number;
            sameDayClosed: number;
            fastTouchClosed: number;
            inSla: number;
            breached: number;
            overBudget: number;
            resolveMins: number[];
            hoursLogged: number;
            billableHours: number;
            timeEntries: number;
            sameDayEntries: number;
            entriesWithNotes: number;
          }

          const techMap = new Map<string, TechAgg>();
          for (const m of eligibleMembers) {
            techMap.set(m.identifier.toLowerCase(), {
              identifier: m.identifier,
              name: `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim(),
              department: m.defaultDepartment?.name,
              dailyCapacity: m.dailyCapacity && m.dailyCapacity > 0 ? m.dailyCapacity : 8,
              closedTickets: 0,
              sameDayClosed: 0,
              fastTouchClosed: 0,
              inSla: 0,
              breached: 0,
              overBudget: 0,
              resolveMins: [],
              hoursLogged: 0,
              billableHours: 0,
              timeEntries: 0,
              sameDayEntries: 0,
              entriesWithNotes: 0,
            });
          }

          let totalClosed = 0;
          let sameDayCount = 0;
          let fastTouchCount = 0;
          let totalInSla = 0;
          let totalBreached = 0;
          let totalOverBudget = 0;
          const allRespondMins: number[] = [];
          const allResolveMins: number[] = [];

          for (const t of closedRes.data) {
            const b = refName(t.board, 'Unknown');
            if (matchesExcludedBoard(b, args.excludeBoards)) continue;
            totalClosed += 1;

            const bCur = byBoard.get(b) ?? { opened: 0, closed: 0, inSla: 0, breached: 0 };
            bCur.closed += 1;

            const resp = parseNum(t.respondMinutes);
            if (resp !== undefined && resp >= 0) allRespondMins.push(resp);

            let resMin = parseNum(t.resolveMinutes);
            if (resMin === undefined) {
              const entered = infoDate(t, 'dateEntered');
              const closed = typeof t.closedDate === 'string' ? t.closedDate : undefined;
              if (entered && closed) {
                const diff = (Date.parse(closed) - Date.parse(entered)) / 60_000;
                if (Number.isFinite(diff) && diff >= 0) resMin = diff;
              }
            }
            if (resMin !== undefined && resMin >= 0) allResolveMins.push(resMin);

            const actual = parseNum(t.actualHours) ?? 0;
            const budget = parseNum(t.budgetHours) ?? 0;
            const isSameDay = resMin !== undefined && resMin <= 1440;
            const isFastTouch = resMin !== undefined && resMin <= 60 && actual <= 1;
            const isOverBudget = budget > 0 && actual > budget;

            if (isSameDay) sameDayCount += 1;
            if (isFastTouch) fastTouchCount += 1;
            if (isOverBudget) totalOverBudget += 1;
            if (t.isInSla === true) {
              totalInSla += 1;
              bCur.inSla += 1;
            } else if (t.isInSla === false) {
              totalBreached += 1;
              bCur.breached += 1;
            }
            byBoard.set(b, bCur);

            const ownerIdent = refIdentifier(t.owner, '').toLowerCase();
            const tech = ownerIdent ? techMap.get(ownerIdent) : undefined;
            if (tech) {
              tech.closedTickets += 1;
              if (isSameDay) tech.sameDayClosed += 1;
              if (isFastTouch) tech.fastTouchClosed += 1;
              if (t.isInSla === true) tech.inSla += 1;
              else if (t.isInSla === false) tech.breached += 1;
              if (isOverBudget) tech.overBudget += 1;
              if (resMin !== undefined && resMin >= 0) tech.resolveMins.push(resMin);
            }
          }

          let totalLoggedHours = 0;
          let totalBillableHours = 0;
          let totalTimeEntries = 0;
          let totalSameDayEntries = 0;

          for (const te of timeRes.data) {
            const memIdent = refIdentifier(te.member, '').toLowerCase();
            const tech = memIdent ? techMap.get(memIdent) : undefined;
            const hrs = parseNum(te.actualHours) ?? 0;
            const isBillable = te.billableOption === 'Billable';
            const workDay = typeof te.timeStart === 'string' ? te.timeStart.slice(0, 10) : '';
            const enteredDay = infoDate(te, 'dateEntered')?.slice(0, 10) ?? '';
            const sameDayEntry = Boolean(workDay && enteredDay && workDay === enteredDay);
            const hasNotes = typeof te.notes === 'string' && te.notes.trim().length >= 5;

            if (tech || !deptFilter) {
              totalLoggedHours += hrs;
              if (isBillable) totalBillableHours += hrs;
              totalTimeEntries += 1;
              if (sameDayEntry) totalSameDayEntries += 1;
            }

            if (tech) {
              tech.hoursLogged += hrs;
              if (isBillable) tech.billableHours += hrs;
              tech.timeEntries += 1;
              if (sameDayEntry) tech.sameDayEntries += 1;
              if (hasNotes) tech.entriesWithNotes += 1;
            }
          }

          const technicians = [...techMap.values()]
            .filter((t) => t.closedTickets > 0 || t.hoursLogged > 0)
            .map((t) => {
              const capacityHours = round2(t.dailyCapacity * businessDays);
              const slaMetPercent = pct(t.inSla, t.inSla + t.breached);
              const sameDayPercent = pct(t.sameDayClosed, t.closedTickets);
              const fastTouchPercent = pct(t.fastTouchClosed, t.closedTickets);
              const billablePercent = pct(t.billableHours, t.hoursLogged);
              const utilizationPercent = pct(t.hoursLogged, capacityHours);
              const sameDayEntryPercent = pct(t.sameDayEntries, t.timeEntries);
              const notesCompliancePercent = pct(t.entriesWithNotes, t.timeEntries);

              let tier: 'top_performer' | 'on_track' | 'needs_coaching' = 'on_track';
              if (
                (slaMetPercent !== undefined && slaMetPercent < 85) ||
                (sameDayEntryPercent !== undefined && sameDayEntryPercent < 60 && t.timeEntries >= 5) ||
                (utilizationPercent !== undefined && utilizationPercent < 50 && t.hoursLogged > 0)
              ) {
                tier = 'needs_coaching';
              } else if (
                (slaMetPercent === undefined || slaMetPercent >= 95) &&
                (utilizationPercent ?? 0) >= 75 &&
                t.closedTickets >= 5
              ) {
                tier = 'top_performer';
              }

              return {
                identifier: t.identifier,
                name: t.name,
                department: t.department,
                closedTickets: t.closedTickets,
                avgResolveMinutes: avg(t.resolveMins),
                slaMetPercent,
                sameDayPercent,
                fastTouchPercent,
                hoursLogged: round2(t.hoursLogged),
                billablePercent,
                utilizationPercent,
                sameDayEntryPercent,
                notesCompliancePercent,
                overBudgetTickets: t.overBudget,
                tier,
              };
            })
            .sort((a, b) => b.closedTickets - a.closedTickets || b.hoursLogged - a.hoursLogged);

          const boardScorecard = [...byBoard.entries()]
            .map(([name, b]) => ({
              name,
              opened: b.opened,
              closed: b.closed,
              killRatePercent: pct(b.closed, b.opened),
              slaMetPercent: pct(b.inSla, b.inSla + b.breached),
            }))
            .sort((a, b) => b.opened + b.closed - (a.opened + a.closed))
            .slice(0, 15);

          return pruneResponseData({
            _view: 'service_scorecard',
            period: { dateFrom, dateTo, businessDays },
            filter: {
              boardName: resolvedBoardName,
              excludeBoards: args.excludeBoards,
              departmentName: args.departmentName,
            },
            summary: {
              ticketsOpened: totalOpened,
              ticketsClosed: totalClosed,
              killRatePercent: pct(totalClosed, totalOpened),
              sameDayResolutionPercent: pct(sameDayCount, totalClosed),
              fastTouchResolutionPercent: pct(fastTouchCount, totalClosed),
              slaCompliancePercent: pct(totalInSla, totalInSla + totalBreached),
              avgRespondMinutes: avg(allRespondMins),
              avgResolveMinutes: avg(allResolveMins),
              medianResolveMinutes: median(allResolveMins),
              overBudgetTickets: totalOverBudget,
              totalLoggedHours: round2(totalLoggedHours),
              billablePercent: pct(totalBillableHours, totalLoggedHours),
              sameDayEntryHygienePercent: pct(totalSameDayEntries, totalTimeEntries),
              techniciansEvaluated: technicians.length,
              ticketsTruncated: openedRes.pagination.truncated || closedRes.pagination.truncated,
              timeTruncated: timeRes.pagination.truncated,
            },
            byBoard: boardScorecard,
            technicians,
          });
        },
        { includeStructuredContent: true }
      )
  );
}
