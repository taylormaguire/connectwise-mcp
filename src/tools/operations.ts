import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import {
  cwDate,
  cwDateRange,
  cwEquals,
  cwLike,
  joinConditions,
} from '../api/conditions.js';
import { pruneResponseData } from '../api/prune.js';
import type { ConnectWiseEntityResolver } from '../api/resolver.js';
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

function marginAmount(v: unknown): number {
  if (v && typeof v === 'object') {
    const m = (v as Record<string, unknown>).margin;
    if (typeof m === 'number' && Number.isFinite(m)) return m;
  }
  return 0;
}

function parseForecastTotals(data: unknown): {
  totalRevenue: number;
  recurringRevenue: number;
  oneTimeRevenue: number;
  margin: number;
} {
  const entries: Array<Record<string, unknown>> = Array.isArray(data)
    ? data.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    : data && typeof data === 'object'
      ? [data as Record<string, unknown>]
      : [];

  let totalRevenue = 0;
  let recurringRevenue = 0;
  let oneTimeRevenue = 0;
  let margin = 0;

  for (const fc of entries) {
    let rec = num(fc.recurringTotal);
    const items = Array.isArray(fc.forecastItems)
      ? (fc.forecastItems as Array<Record<string, unknown>>)
      : [];

    if (rec === 0 && items.length > 0) {
      for (const item of items) {
        if (item.includeFlag === false) continue;
        if (item.recurringFlag === true) {
          rec += num(item.recurringRevenue) || num(item.revenue);
        }
      }
    }

    const bucketSum =
      revAmount(fc.productRevenue) +
      revAmount(fc.serviceRevenue) +
      revAmount(fc.agreementRevenue) +
      revAmount(fc.timeRevenue) +
      revAmount(fc.expenseRevenue) +
      revAmount(fc.otherRevenue1) +
      revAmount(fc.otherRevenue2);

    let itemSum = 0;
    let itemMargin = 0;
    for (const item of items) {
      if (item.includeFlag === false) continue;
      itemSum += num(item.revenue);
      itemMargin += num(item.margin);
    }

    const total =
      revAmount(fc.openRevenue) ||
      revAmount(fc.forecastRevenueTotals) ||
      revAmount(fc.inclusiveRevenueTotals) ||
      bucketSum ||
      itemSum ||
      num(fc.forecastTotalWithTaxes);

    const fcMargin =
      marginAmount(fc.openRevenue) ||
      marginAmount(fc.forecastRevenueTotals) ||
      marginAmount(fc.inclusiveRevenueTotals) ||
      itemMargin;

    recurringRevenue += rec;
    totalRevenue += Math.max(total, rec);
    oneTimeRevenue += Math.max(0, total - rec);
    margin += fcMargin;
  }

  return { totalRevenue, recurringRevenue, oneTimeRevenue, margin };
}

function matchesExcludedBoard(boardName: string, excludePatterns?: string[]): boolean {
  if (!excludePatterns || excludePatterns.length === 0) return false;
  const lower = boardName.toLowerCase();
  return excludePatterns.some((pat) => {
    const p = pat.trim().toLowerCase();
    return Boolean(p) && lower.includes(p);
  });
}

async function safeSection<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn();
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export function registerOperationsTools(
  server: McpServer,
  client: ConnectWiseReadOnlyClient,
  resolver: ConnectWiseEntityResolver
): void {
  // 1. Cross-Board Ticket Aging & Client-Waiting Report
  server.registerTool(
    'cw_ticket_aging_report',
    {
      title: 'Cross-Board Open Ticket Aging & Client-Waiting Report',
      description:
        'Buckets open service tickets by age (<24h, 1-3d, 4-7d, 8-14d, 15-30d, 30d+), surfaces ' +
        '"Clients Waiting on Us" (customerUpdatedFlag=true), flags over-budget tickets and tickets with ' +
        'zero logged time, and supports excludeBoards to filter out automated alert/patching queues.',
      inputSchema: {
        boardName: z.string().optional().describe('Optional single service board filter.'),
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Optional board name substrings to exclude (e.g. ["Alerts", "Patching"]).'),
        companyId: z.number().int().positive().optional(),
        companyName: z.string().optional(),
        ownerIdentifier: z.string().optional().describe('Optional filter by owner identifier.'),
        maxPages: z.number().int().min(1).max(12).optional().default(8),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const clauses: Array<string | undefined> = [cwEquals('closedFlag', false)];
          if (args.boardName) {
            const b = await resolver.resolveBoard({ boardName: args.boardName, projectFlag: false });
            clauses.push(cwEquals('board/id', b.id));
          } else if (args.excludeBoards?.length) {
            const exclCond = await resolver.buildExcludeBoardCondition(args.excludeBoards);
            if (exclCond) clauses.push(exclCond);
          }
          if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
          if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
          if (args.ownerIdentifier) clauses.push(cwEquals('owner/identifier', args.ownerIdentifier));

          const res = await client.getAll<Record<string, unknown>>({
            path: '/service/tickets',
            conditions: joinConditions(clauses),
            fields:
              'id,summary,board,status,company,priority,owner,resources,customerUpdatedFlag,isInSla,slaStatus,actualHours,budgetHours,_info',
            orderBy: 'id desc',
            pageSize: 500,
            maxPages: args.maxPages,
          });

          const nowMs = Date.now();
          const bucketOrder = ['<24h', '1-3d', '4-7d', '8-14d', '15-30d', '30d+'] as const;
          const bucketCounts = new Map<string, number>(bucketOrder.map((b) => [b, 0]));
          const byBoard = new Map<string, { total: number; customerUpdated: number; over30d: number }>();

          const ages: number[] = [];
          const customerUpdatedTickets: Array<Record<string, unknown>> = [];
          const overBudgetTickets: Array<Record<string, unknown>> = [];
          const zeroTimeTickets: Array<Record<string, unknown>> = [];
          const agedList: Array<{ ageDays: number; row: Record<string, unknown> }> = [];

          for (const t of res.data) {
            const board = refName(t.board, 'Unknown');
            if (matchesExcludedBoard(board, args.excludeBoards)) continue;

            const entered = infoDate(t, 'dateEntered');
            const enteredMs = entered ? Date.parse(entered) : NaN;
            const ageDays = !Number.isNaN(enteredMs)
              ? Math.max(0, (nowMs - enteredMs) / 86_400_000)
              : 0;
            ages.push(ageDays);

            const bucket =
              ageDays < 1
                ? '<24h'
                : ageDays <= 3
                  ? '1-3d'
                  : ageDays <= 7
                    ? '4-7d'
                    : ageDays <= 14
                      ? '8-14d'
                      : ageDays <= 30
                        ? '15-30d'
                        : '30d+';
            bucketCounts.set(bucket, (bucketCounts.get(bucket) ?? 0) + 1);

            const bStat = byBoard.get(board) ?? { total: 0, customerUpdated: 0, over30d: 0 };
            bStat.total += 1;
            if (t.customerUpdatedFlag === true) bStat.customerUpdated += 1;
            if (ageDays > 30) bStat.over30d += 1;
            byBoard.set(board, bStat);

            const actual = num(t.actualHours);
            const budget = num(t.budgetHours);
            const row = pruneResponseData({
              id: t.id,
              summary: t.summary,
              company: refName(t.company, 'Unknown'),
              board,
              status: refName(t.status, 'Unknown'),
              priority: refName(t.priority, ''),
              owner: refIdentifier(t.owner, 'Unassigned'),
              ageDays: round2(ageDays),
              bucket,
              customerUpdatedFlag: t.customerUpdatedFlag === true ? true : undefined,
              isInSla: t.isInSla,
              actualHours: actual > 0 ? round2(actual) : 0,
              budgetHours: budget > 0 ? round2(budget) : undefined,
              dateEntered: entered,
              lastUpdated: infoDate(t, 'lastUpdated'),
            });

            agedList.push({ ageDays, row });
            if (t.customerUpdatedFlag === true) customerUpdatedTickets.push(row);
            if (budget > 0 && actual > budget) overBudgetTickets.push(row);
            if (actual === 0 && ageDays >= 1) zeroTimeTickets.push(row);
          }

          agedList.sort((a, b) => b.ageDays - a.ageDays);
          customerUpdatedTickets.sort((a, b) => ((b.ageDays as number) ?? 0) - ((a.ageDays as number) ?? 0));

          const totalAnalyzed = ages.length;
          return pruneResponseData({
            _view: 'ticket_aging',
            filter: {
              boardName: args.boardName,
              excludeBoards: args.excludeBoards,
              companyName: args.companyName,
              ownerIdentifier: args.ownerIdentifier,
            },
            summary: {
              totalOpenAnalyzed: totalAnalyzed,
              avgAgeDays: avg(ages) ?? 0,
              medianAgeDays: median(ages) ?? 0,
              oldestTicketDays: agedList[0] ? round2(agedList[0].ageDays) : 0,
              over30DaysCount: bucketCounts.get('30d+') ?? 0,
              customerUpdatedCount: customerUpdatedTickets.length,
              overBudgetCount: overBudgetTickets.length,
              zeroTimeOver24hCount: zeroTimeTickets.length,
              truncated: res.pagination.truncated,
            },
            byAgeBucket: bucketOrder.map((bucket) => ({
              bucket,
              count: bucketCounts.get(bucket) ?? 0,
              percent: pct(bucketCounts.get(bucket) ?? 0, totalAnalyzed) ?? 0,
            })),
            byBoard: [...byBoard.entries()]
              .map(([name, s]) => ({ name, ...s }))
              .sort((a, b) => b.total - a.total)
              .slice(0, 15),
            customerUpdatedTickets: customerUpdatedTickets.slice(0, 25),
            overBudgetTickets: overBudgetTickets.slice(0, 25),
            oldestTickets: agedList.slice(0, 30).map((x) => x.row),
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 2. Accounts Receivable (AR) Aging Report
  server.registerTool(
    'cw_ar_aging_report',
    {
      title: 'Accounts Receivable (AR) Aging Ledger',
      description:
        'Buckets all unpaid ConnectWise /finance/invoices (balance > 0) into standard accounting aging ' +
        'buckets (Current, 1-30d, 31-60d, 61-90d, 90+d past due) with totals per bucket, per company, ' +
        'and oldest overdue invoices.',
      inputSchema: {
        companyId: z.number().int().positive().optional(),
        companyName: z.string().optional(),
        asOfDate: z
          .string()
          .optional()
          .describe('Reference date YYYY-MM-DD for past-due calculations (defaults to today).'),
        maxPages: z.number().int().min(1).max(12).optional().default(8),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const asOfStr = args.asOfDate?.trim().slice(0, 10) || new Date().toISOString().slice(0, 10);
          const asOfMs = Date.parse(`${asOfStr}T00:00:00Z`);
          if (Number.isNaN(asOfMs)) {
            throw new Error(`Invalid asOfDate "${args.asOfDate}". Use YYYY-MM-DD.`);
          }

          const clauses: Array<string | undefined> = ['balance > 0'];
          if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
          if (args.companyName) clauses.push(cwLike('company/name', args.companyName));

          const res = await client.getAll<Record<string, unknown>>({
            path: '/finance/invoices',
            conditions: joinConditions(clauses),
            fields:
              'id,invoiceNumber,type,status,company,date,dueDate,billingTerms,total,payments,credits,balance',
            orderBy: 'dueDate asc',
            pageSize: 250,
            maxPages: args.maxPages,
          });

          const buckets = {
            current: { label: 'Current', count: 0, balance: 0 },
            days_1_30: { label: '1-30 Days', count: 0, balance: 0 },
            days_31_60: { label: '31-60 Days', count: 0, balance: 0 },
            days_61_90: { label: '61-90 Days', count: 0, balance: 0 },
            days_90_plus: { label: '90+ Days', count: 0, balance: 0 },
          };

          interface CompanyAr {
            companyId?: number;
            companyName: string;
            invoiceCount: number;
            current: number;
            d1_30: number;
            d31_60: number;
            d61_90: number;
            d90Plus: number;
            totalBalance: number;
            oldestDaysPastDue: number;
          }

          const byCompany = new Map<string, CompanyAr>();
          const overdueInvoices: Array<{ daysPastDue: number; row: Record<string, unknown> }> = [];
          let totalOpenBalance = 0;
          let totalOverdueBalance = 0;

          for (const inv of res.data) {
            const bal = num(inv.balance);
            if (bal <= 0) continue;
            totalOpenBalance += bal;

            const dueStr =
              typeof inv.dueDate === 'string' && inv.dueDate
                ? inv.dueDate
                : typeof inv.date === 'string'
                  ? inv.date
                  : asOfStr;
            const dueMs = Date.parse(dueStr);
            const daysPastDue = !Number.isNaN(dueMs)
              ? Math.floor((asOfMs - dueMs) / 86_400_000)
              : 0;

            let bucketKey: keyof typeof buckets = 'current';
            if (daysPastDue > 90) bucketKey = 'days_90_plus';
            else if (daysPastDue > 60) bucketKey = 'days_61_90';
            else if (daysPastDue > 30) bucketKey = 'days_31_60';
            else if (daysPastDue > 0) bucketKey = 'days_1_30';

            buckets[bucketKey].count += 1;
            buckets[bucketKey].balance += bal;
            if (daysPastDue > 0) totalOverdueBalance += bal;

            const compObj = inv.company as { id?: number; name?: string } | undefined;
            const compName = refName(inv.company, 'Unknown');
            const compKey =
              typeof compObj?.id === 'number' ? `id:${compObj.id}` : `name:${compName.toLowerCase()}`;
            let c = byCompany.get(compKey);
            if (!c) {
              c = {
                companyId: compObj?.id,
                companyName: compName,
                invoiceCount: 0,
                current: 0,
                d1_30: 0,
                d31_60: 0,
                d61_90: 0,
                d90Plus: 0,
                totalBalance: 0,
                oldestDaysPastDue: 0,
              };
              byCompany.set(compKey, c);
            }
            c.invoiceCount += 1;
            c.totalBalance += bal;
            if (daysPastDue > c.oldestDaysPastDue) c.oldestDaysPastDue = daysPastDue;
            if (bucketKey === 'current') c.current += bal;
            else if (bucketKey === 'days_1_30') c.d1_30 += bal;
            else if (bucketKey === 'days_31_60') c.d31_60 += bal;
            else if (bucketKey === 'days_61_90') c.d61_90 += bal;
            else c.d90Plus += bal;

            if (daysPastDue > 0) {
              overdueInvoices.push({
                daysPastDue,
                row: pruneResponseData({
                  id: inv.id,
                  invoiceNumber: inv.invoiceNumber,
                  companyId: compObj?.id,
                  company: compName,
                  type: inv.type,
                  date: inv.date,
                  dueDate: inv.dueDate,
                  daysPastDue,
                  bucket: buckets[bucketKey].label,
                  total: round2(num(inv.total)),
                  balance: round2(bal),
                }),
              });
            }
          }

          overdueInvoices.sort(
            (a, b) =>
              b.daysPastDue - a.daysPastDue ||
              ((b.row.balance as number) ?? 0) - ((a.row.balance as number) ?? 0)
          );

          const companiesRanked = [...byCompany.values()]
            .map((c) => ({
              companyId: c.companyId,
              companyName: c.companyName,
              invoiceCount: c.invoiceCount,
              current: round2(c.current),
              d1_30: round2(c.d1_30),
              d31_60: round2(c.d31_60),
              d61_90: round2(c.d61_90),
              d90Plus: round2(c.d90Plus),
              totalBalance: round2(c.totalBalance),
              oldestDaysPastDue: c.oldestDaysPastDue,
            }))
            .sort((a, b) => b.totalBalance - a.totalBalance);

          return pruneResponseData({
            _view: 'ar_aging',
            asOfDate: asOfStr,
            summary: {
              unpaidInvoiceCount: res.data.length,
              overdueInvoiceCount: overdueInvoices.length,
              companiesWithBalance: companiesRanked.length,
              totalOpenBalance: round2(totalOpenBalance),
              totalOverdueBalance: round2(totalOverdueBalance),
              overduePercent: pct(totalOverdueBalance, totalOpenBalance) ?? 0,
              balance90Plus: round2(buckets.days_90_plus.balance),
              truncated: res.pagination.truncated,
            },
            buckets: Object.entries(buckets).map(([key, b]) => ({
              key,
              label: b.label,
              count: b.count,
              balance: round2(b.balance),
              percent: pct(b.balance, totalOpenBalance) ?? 0,
            })),
            byCompany: companiesRanked.slice(0, 35),
            oldestOverdueInvoices: overdueInvoices.slice(0, 30).map((x) => x.row),
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 3. Weighted Sales Pipeline & Forecast
  server.registerTool(
    'cw_sales_pipeline',
    {
      title: 'ConnectWise Weighted Sales Pipeline & Forecast',
      description:
        'Aggregates open /sales/opportunities and their /forecast records into a probability-weighted ' +
        'pipeline: total vs. weighted revenue, recurring vs. one-time mix, funnel breakdown by stage, ' +
        'sales rep, expected close month, and past-due close dates.',
      inputSchema: {
        companyId: z.number().int().positive().optional(),
        companyName: z.string().optional(),
        primarySalesRepIdentifier: z.string().optional(),
        stageName: z.string().optional(),
        includeForecast: z
          .boolean()
          .optional()
          .default(true)
          .describe('Fetch /forecast revenue breakdown for prioritized open opportunities (default true).'),
        forecastLimit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .default(30)
          .describe('Max open opportunities to fetch /forecast revenue for (default 30, max 50).'),
        maxPages: z.number().int().min(1).max(6).optional().default(3),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const clauses: Array<string | undefined> = ['closedDate=null'];
          if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
          if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
          if (args.primarySalesRepIdentifier) {
            clauses.push(cwEquals('primarySalesRep/identifier', args.primarySalesRepIdentifier));
          }
          if (args.stageName) clauses.push(cwEquals('stage/name', args.stageName));

          const oppsRes = await client.getAll<Record<string, unknown>>({
            path: '/sales/opportunities',
            conditions: joinConditions(clauses),
            fields:
              'id,name,company,type,stage,status,priority,probability,primarySalesRep,expectedCloseDate,dateBecameLead,pipelineChangeDate',
            orderBy: 'id desc',
            pageSize: 200,
            maxPages: args.maxPages,
          });

          const todayStr = new Date().toISOString().slice(0, 10);
          const recentCutoffStr = new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);

          // Prioritize active/upcoming opportunities (close date >= 60 days ago, then newest IDs) for /forecast lookup
          const forecastCandidateIds = new Set<number>();
          if (args.includeForecast) {
            const rankedForForecast = oppsRes.data
              .filter((o) => typeof o.id === 'number')
              .map((o) => {
                const close =
                  typeof o.expectedCloseDate === 'string' ? o.expectedCloseDate.slice(0, 10) : '';
                const tier =
                  close && close >= todayStr
                    ? 0
                    : close && close >= recentCutoffStr
                      ? 1
                      : 2;
                return { id: o.id as number, tier };
              })
              .sort((a, b) => a.tier - b.tier || b.id - a.id);
            for (const c of rankedForForecast.slice(0, args.forecastLimit)) {
              forecastCandidateIds.add(c.id);
            }
          }

          const enriched = await Promise.all(
            oppsRes.data.map(async (opp) => {
              const id = typeof opp.id === 'number' ? opp.id : undefined;
              const probObj = opp.probability as { name?: string } | undefined;
              const rawProb = probObj?.name
                ? Number.parseFloat(probObj.name.replace(/[^0-9.]/g, ''))
                : NaN;
              const probability = Number.isFinite(rawProb)
                ? Math.min(100, Math.max(0, rawProb))
                : 0;

              let totalRevenue = 0;
              let recurringRevenue = 0;
              let oneTimeRevenue = 0;
              let margin = 0;
              let forecastChecked = false;

              if (args.includeForecast && id !== undefined && forecastCandidateIds.has(id)) {
                try {
                  const fcRes = await client.get<unknown>({
                    path: '/sales/opportunities/{parentId}/forecast',
                    pathParams: { parentId: id },
                    cacheTtlMs: 60_000,
                  });
                  forecastChecked = true;
                  const parsed = parseForecastTotals(fcRes.data);
                  totalRevenue = parsed.totalRevenue;
                  recurringRevenue = parsed.recurringRevenue;
                  oneTimeRevenue = parsed.oneTimeRevenue;
                  margin = parsed.margin;
                } catch {
                  // Continue even if forecast permission is restricted
                }
              }

              const weight = probability / 100;
              const weightedRevenue = totalRevenue * weight;
              const weightedRecurring = recurringRevenue * weight;
              const expectedClose =
                typeof opp.expectedCloseDate === 'string' ? opp.expectedCloseDate.slice(0, 10) : '';
              const pastDue = Boolean(expectedClose && expectedClose < todayStr);

              return {
                id,
                name: String(opp.name ?? ''),
                company: refName(opp.company, 'Unknown'),
                companyId: (opp.company as { id?: number } | undefined)?.id,
                stage: refName(opp.stage, '(No Stage)'),
                status: refName(opp.status, ''),
                type: refName(opp.type, ''),
                salesRep: refIdentifier(opp.primarySalesRep, 'Unassigned'),
                probability,
                expectedCloseDate: expectedClose || undefined,
                pastDue,
                forecastChecked,
                totalRevenue: round2(totalRevenue),
                recurringRevenue: round2(recurringRevenue),
                oneTimeRevenue: round2(oneTimeRevenue),
                estimatedMargin: margin > 0 ? round2(margin) : undefined,
                weightedRevenue: round2(weightedRevenue),
                weightedRecurring: round2(weightedRecurring),
              };
            })
          );

          interface PipeAgg {
            count: number;
            totalRevenue: number;
            weightedRevenue: number;
            recurringRevenue: number;
          }
          const byStage = new Map<string, PipeAgg>();
          const byRep = new Map<string, PipeAgg>();
          const byMonth = new Map<string, PipeAgg>();

          const addAgg = (
            map: Map<string, PipeAgg>,
            key: string,
            tot: number,
            wt: number,
            rec: number
          ) => {
            const cur = map.get(key) ?? {
              count: 0,
              totalRevenue: 0,
              weightedRevenue: 0,
              recurringRevenue: 0,
            };
            cur.count += 1;
            cur.totalRevenue += tot;
            cur.weightedRevenue += wt;
            cur.recurringRevenue += rec;
            map.set(key, cur);
          };

          let totalPipelineRevenue = 0;
          let weightedPipelineRevenue = 0;
          let totalRecurringRevenue = 0;
          let weightedRecurringRevenue = 0;
          let pastDueCloseCount = 0;
          const probs: number[] = [];

          for (const o of enriched) {
            totalPipelineRevenue += o.totalRevenue;
            weightedPipelineRevenue += o.weightedRevenue;
            totalRecurringRevenue += o.recurringRevenue;
            weightedRecurringRevenue += o.weightedRecurring;
            if (o.pastDue) pastDueCloseCount += 1;
            probs.push(o.probability);

            addAgg(byStage, o.stage, o.totalRevenue, o.weightedRevenue, o.recurringRevenue);
            addAgg(byRep, o.salesRep, o.totalRevenue, o.weightedRevenue, o.recurringRevenue);
            const monthKey = o.expectedCloseDate ? o.expectedCloseDate.slice(0, 7) : 'Unscheduled';
            addAgg(byMonth, monthKey, o.totalRevenue, o.weightedRevenue, o.recurringRevenue);
          }

          const fmtAgg = (map: Map<string, PipeAgg>, sortByKey = false) =>
            [...map.entries()]
              .map(([name, a]) => ({
                name,
                count: a.count,
                totalRevenue: round2(a.totalRevenue),
                weightedRevenue: round2(a.weightedRevenue),
                recurringRevenue: round2(a.recurringRevenue),
              }))
              .sort((a, b) =>
                sortByKey
                  ? a.name.localeCompare(b.name)
                  : b.weightedRevenue - a.weightedRevenue || b.count - a.count
              );

          const sortedOpps = [...enriched].sort(
            (a, b) => b.weightedRevenue - a.weightedRevenue || b.probability - a.probability
          );

          return pruneResponseData({
            _view: 'sales_pipeline',
            summary: {
              openOpportunityCount: enriched.length,
              forecastedCount: enriched.filter((o) => o.forecastChecked).length,
              pastDueCloseCount,
              avgProbability: avg(probs) ?? 0,
              totalPipelineRevenue: round2(totalPipelineRevenue),
              weightedPipelineRevenue: round2(weightedPipelineRevenue),
              totalRecurringRevenue: round2(totalRecurringRevenue),
              weightedRecurringRevenue: round2(weightedRecurringRevenue),
              truncated: oppsRes.pagination.truncated,
            },
            byStage: fmtAgg(byStage),
            bySalesRep: fmtAgg(byRep),
            byCloseMonth: fmtAgg(byMonth, true),
            opportunities: sortedOpps.slice(0, 40),
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 4. Asset, Warranty & Backup Health Audit
  server.registerTool(
    'cw_asset_health_audit',
    {
      title: 'IT Asset, Warranty & Backup Health Audit',
      description:
        'Audits active ConnectWise /company/configurations for lifecycle & backup health: flags ' +
        'backup failures/stale backups, expired and expiring warranties, missing warranty dates, ' +
        'and breaks down assets by Type, OS, Manufacturer, and Company (ideal for QBR/vCIO reviews).',
      inputSchema: {
        companyId: z.number().int().positive().optional(),
        companyName: z.string().optional(),
        typeName: z.string().optional().describe('Optional configuration type filter (e.g. "Managed Server").'),
        warrantySoonDays: z.number().int().min(1).max(365).optional().default(90),
        staleBackupDays: z.number().int().min(1).max(90).optional().default(7),
        maxPages: z.number().int().min(1).max(10).optional().default(6),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const clauses: Array<string | undefined> = [cwEquals('activeFlag', true)];
          if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
          if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
          if (args.typeName) clauses.push(cwEquals('type/name', args.typeName));

          const res = await client.getAll<Record<string, unknown>>({
            path: '/company/configurations',
            conditions: joinConditions(clauses),
            fields:
              'id,name,type,status,company,manufacturer,modelNumber,serialNumber,osType,osInfo,warrantyExpirationDate,needsRenewalFlag,lastBackupDate,backupSuccesses,backupFailed,backupIncomplete',
            orderBy: 'id desc',
            pageSize: 250,
            maxPages: args.maxPages,
          });

          const nowMs = Date.now();
          const soonCutoffMs = nowMs + args.warrantySoonDays * 86_400_000;
          const staleBackupMs = nowMs - args.staleBackupDays * 86_400_000;

          const byType = new Map<string, number>();
          const byOs = new Map<string, number>();
          const byManufacturer = new Map<string, number>();
          const byCompany = new Map<string, number>();

          let expiredWarrantyCount = 0;
          let expiringSoonCount = 0;
          let missingWarrantyCount = 0;
          let needsRenewalCount = 0;
          let backupMonitoredCount = 0;
          let backupFailureCount = 0;
          let staleBackupCount = 0;

          const warrantyIssues: Array<{ expMs: number; row: Record<string, unknown> }> = [];
          const backupIssues: Array<Record<string, unknown>> = [];

          const inc = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

          for (const cfg of res.data) {
            const type = refName(cfg.type, '(Unspecified)');
            const os =
              (typeof cfg.osInfo === 'string' && cfg.osInfo.trim()) ||
              (typeof cfg.osType === 'string' && cfg.osType.trim()) ||
              '(Unspecified)';
            const mfg = refName(cfg.manufacturer, '(Unspecified)');
            const comp = refName(cfg.company, 'Unknown');

            inc(byType, type);
            inc(byOs, os);
            inc(byManufacturer, mfg);
            inc(byCompany, comp);

            if (cfg.needsRenewalFlag === true) needsRenewalCount += 1;

            const expStr =
              typeof cfg.warrantyExpirationDate === 'string' ? cfg.warrantyExpirationDate : '';
            if (!expStr) {
              missingWarrantyCount += 1;
            } else {
              const expMs = Date.parse(expStr);
              if (!Number.isNaN(expMs)) {
                if (expMs < nowMs) {
                  expiredWarrantyCount += 1;
                  warrantyIssues.push({
                    expMs,
                    row: pruneResponseData({
                      id: cfg.id,
                      name: cfg.name,
                      company: comp,
                      type,
                      serialNumber: cfg.serialNumber,
                      modelNumber: cfg.modelNumber,
                      warrantyExpirationDate: expStr,
                      state: 'expired',
                    }),
                  });
                } else if (expMs <= soonCutoffMs) {
                  expiringSoonCount += 1;
                  warrantyIssues.push({
                    expMs,
                    row: pruneResponseData({
                      id: cfg.id,
                      name: cfg.name,
                      company: comp,
                      type,
                      serialNumber: cfg.serialNumber,
                      modelNumber: cfg.modelNumber,
                      warrantyExpirationDate: expStr,
                      state: 'expiring_soon',
                    }),
                  });
                }
              }
            }

            const bSucc = num(cfg.backupSuccesses);
            const bFail = num(cfg.backupFailed);
            const bInc = num(cfg.backupIncomplete);
            const lastBk = typeof cfg.lastBackupDate === 'string' ? cfg.lastBackupDate : '';
            const hasBackupData = Boolean(lastBk || bSucc > 0 || bFail > 0 || bInc > 0);
            if (hasBackupData) {
              backupMonitoredCount += 1;
              const isStale = Boolean(lastBk && Date.parse(lastBk) < staleBackupMs);
              const hasFail = bFail > 0 || bInc > 0;
              if (hasFail) backupFailureCount += 1;
              if (isStale) staleBackupCount += 1;
              if (hasFail || isStale) {
                backupIssues.push(
                  pruneResponseData({
                    id: cfg.id,
                    name: cfg.name,
                    company: comp,
                    type,
                    lastBackupDate: lastBk || undefined,
                    backupSuccesses: bSucc,
                    backupFailed: bFail,
                    backupIncomplete: bInc,
                    stale: isStale || undefined,
                  })
                );
              }
            }
          }

          warrantyIssues.sort((a, b) => a.expMs - b.expMs);
          const topList = (m: Map<string, number>, limit = 15) =>
            [...m.entries()]
              .map(([name, count]) => ({ name, count }))
              .sort((a, b) => b.count - a.count)
              .slice(0, limit);

          return pruneResponseData({
            _view: 'asset_health',
            filter: {
              companyName: args.companyName,
              companyId: args.companyId,
              typeName: args.typeName,
              warrantySoonDays: args.warrantySoonDays,
              staleBackupDays: args.staleBackupDays,
            },
            summary: {
              totalAssetsAnalyzed: res.data.length,
              expiredWarrantyCount,
              expiringSoonCount,
              missingWarrantyCount,
              needsRenewalCount,
              backupMonitoredCount,
              backupFailureCount,
              staleBackupCount,
              truncated: res.pagination.truncated,
            },
            byType: topList(byType, 15),
            byOs: topList(byOs, 15),
            byManufacturer: topList(byManufacturer, 12),
            byCompany: topList(byCompany, 15),
            backupIssues: backupIssues.slice(0, 25),
            warrantyIssues: warrantyIssues.slice(0, 30).map((x) => x.row),
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 5. Member Daily Standup Brief
  server.registerTool(
    'cw_member_daily_brief',
    {
      title: 'Technician Daily Standup Brief',
      description:
        'One-call personal daily standup view for a technician: recent time entries (yesterday & today), ' +
        'today & tomorrow schedule, assigned open service tickets (flagging customer replies & SLA risks), ' +
        'assigned open project tickets, and current timesheet status.',
      inputSchema: {
        memberIdentifier: z.string().optional().describe('Member identifier (e.g. "jsmith").'),
        memberId: z.number().int().positive().optional(),
        memberSearch: z.string().optional().describe('Member name, identifier, or email fragment.'),
        date: z
          .string()
          .optional()
          .describe('Target standup date YYYY-MM-DD (defaults to today).'),
        lookbackDays: z
          .number()
          .int()
          .min(1)
          .max(7)
          .optional()
          .default(1)
          .describe('Days back for recent time entries (default 1 = yesterday + today).'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const member = await resolver.resolveMember({
            memberId: args.memberId,
            memberIdentifier: args.memberIdentifier,
            memberSearch: args.memberSearch,
          });

          const todayStr = args.date?.trim().slice(0, 10) || new Date().toISOString().slice(0, 10);
          const todayMs = Date.parse(`${todayStr}T00:00:00Z`);
          if (Number.isNaN(todayMs)) {
            throw new Error(`Invalid date "${args.date}". Use YYYY-MM-DD.`);
          }
          const lookbackStr = new Date(todayMs - args.lookbackDays * 86_400_000)
            .toISOString()
            .slice(0, 10);
          const tomorrowStr = new Date(todayMs + 86_400_000).toISOString().slice(0, 10);

          const assignCond = `(${cwEquals('owner/identifier', member.identifier)} or ${cwLike('resources', member.identifier)})`;

          const [recentTime, upcomingSchedule, openServiceTickets, openProjectTickets, recentSheets] =
            await Promise.all([
              safeSection(async () => {
                const r = await client.getAll<Record<string, unknown>>({
                  path: '/time/entries',
                  conditions: joinConditions([
                    cwEquals('member/id', member.id),
                    ...cwDateRange('timeStart', lookbackStr, todayStr),
                  ]),
                  fields:
                    'id,company,chargeToId,chargeToType,timeStart,timeEnd,actualHours,billableOption,notes,status',
                  orderBy: 'timeStart desc',
                  pageSize: 100,
                  maxPages: 2,
                });
                return pruneResponseData(r.data);
              }),
              safeSection(async () => {
                const r = await client.get<Array<Record<string, unknown>>>({
                  path: '/schedule/entries',
                  conditions: joinConditions([
                    cwEquals('member/id', member.id),
                    `dateEnd >= ${cwDate(todayStr, false)}`,
                    `dateStart <= ${cwDate(tomorrowStr, true)}`,
                  ]),
                  fields: 'id,objectId,name,dateStart,dateEnd,status,type,doneFlag',
                  orderBy: 'dateStart asc',
                  pageSize: 50,
                });
                return pruneResponseData(r.data);
              }),
              safeSection(async () => {
                const r = await client.getAll<Record<string, unknown>>({
                  path: '/service/tickets',
                  conditions: joinConditions([cwEquals('closedFlag', false), assignCond]),
                  fields:
                    'id,summary,board,status,company,priority,customerUpdatedFlag,isInSla,slaStatus,actualHours,budgetHours,_info',
                  orderBy: 'id desc',
                  pageSize: 100,
                  maxPages: 2,
                });
                return pruneResponseData(r.data);
              }),
              safeSection(async () => {
                const r = await client.get<Array<Record<string, unknown>>>({
                  path: '/project/tickets',
                  conditions: joinConditions([cwEquals('closedFlag', false), assignCond]),
                  fields: 'id,summary,project,status,company,priority,actualHours,budgetHours,requiredDate',
                  orderBy: 'id desc',
                  pageSize: 50,
                });
                return pruneResponseData(r.data);
              }),
              safeSection(async () => {
                const r = await client.get<Array<Record<string, unknown>>>({
                  path: '/time/sheets',
                  conditions: cwEquals('member/id', member.id),
                  orderBy: 'dateStart desc',
                  pageSize: 2,
                });
                return pruneResponseData(r.data);
              }),
            ]);

          const timeArr = Array.isArray(recentTime) ? recentTime : [];
          let recentHours = 0;
          let todayHours = 0;
          for (const te of timeArr) {
            const hrs = num(te.actualHours);
            recentHours += hrs;
            if (typeof te.timeStart === 'string' && te.timeStart.startsWith(todayStr)) {
              todayHours += hrs;
            }
          }

          const svcArr = Array.isArray(openServiceTickets) ? openServiceTickets : [];
          const clientWaiting = svcArr.filter((t) => t.customerUpdatedFlag === true);
          const slaAtRisk = svcArr.filter((t) => t.isInSla === false);
          const projArr = Array.isArray(openProjectTickets) ? openProjectTickets : [];
          const schedArr = Array.isArray(upcomingSchedule) ? upcomingSchedule : [];
          const sheetsArr = Array.isArray(recentSheets) ? recentSheets : [];

          return pruneResponseData({
            _view: 'member_daily_brief',
            date: todayStr,
            lookbackFrom: lookbackStr,
            member: {
              id: member.id,
              identifier: member.identifier,
              name: `${member.firstName ?? ''} ${member.lastName ?? ''}`.trim(),
              title: member.title,
              department: member.defaultDepartment?.name,
              dailyCapacity: member.dailyCapacity,
            },
            summary: {
              todayHours: round2(todayHours),
              recentWindowHours: round2(recentHours),
              upcomingScheduleCount: schedArr.length,
              openServiceTicketsCount: svcArr.length,
              clientWaitingCount: clientWaiting.length,
              slaAtRiskCount: slaAtRisk.length,
              openProjectTicketsCount: projArr.length,
              currentTimesheetStatus: sheetsArr[0]?.status,
              currentTimesheetHours: sheetsArr[0]?.hours,
            },
            clientWaitingTickets: clientWaiting.slice(0, 15),
            slaAtRiskTickets: slaAtRisk.slice(0, 15),
            openServiceTickets: svcArr.slice(0, 25),
            openProjectTickets: projArr.slice(0, 20),
            upcomingSchedule: schedArr,
            recentTimeEntries: timeArr.slice(0, 25),
            recentTimesheets: sheetsArr,
          });
        },
        { includeStructuredContent: true }
      )
  );
}
