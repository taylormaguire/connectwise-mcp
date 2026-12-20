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

function refId(obj: unknown): number | undefined {
  if (obj && typeof obj === 'object') {
    const id = (obj as Record<string, unknown>).id;
    if (typeof id === 'number' && Number.isFinite(id)) return id;
  }
  return undefined;
}

function refIdentifier(obj: unknown, fallback = 'Unassigned'): string {
  if (obj && typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    if (typeof rec.identifier === 'string' && rec.identifier.trim()) return rec.identifier.trim();
    if (typeof rec.name === 'string' && rec.name.trim()) return rec.name.trim();
  }
  return fallback;
}

function defaultPeriod(daysBack = 30): { dateFrom: string; dateTo: string } {
  const now = new Date();
  const dateTo = now.toISOString().slice(0, 10);
  const dateFrom = new Date(now.getTime() - (daysBack - 1) * 86_400_000).toISOString().slice(0, 10);
  return { dateFrom, dateTo };
}

function matchesExcludedBoard(boardName: string, excludePatterns?: string[]): boolean {
  if (!excludePatterns || excludePatterns.length === 0) return false;
  const lower = boardName.toLowerCase();
  return excludePatterns.some((pat) => {
    const p = pat.trim().toLowerCase();
    return Boolean(p) && lower.includes(p);
  });
}

export function registerAuditTools(
  server: McpServer,
  client: ConnectWiseReadOnlyClient,
  resolver: ConnectWiseEntityResolver
): void {
  // 1. Billing & Revenue Leakage Audit (6 structural PSA leakage classes)
  server.registerTool(
    'cw_billing_leakage_audit',
    {
      title: 'Billing & Revenue Leakage Audit',
      description:
        'Detects 6 structural PSA revenue leakage categories across tickets, time, agreements, additions, ' +
        'and products: (1) unagreed free/DoNotBill work, (2) billable tickets closed with zero time, ' +
        '(3) active recurring additions paying vendor cost while billing $0 (DoNotBill), (4) expired ' +
        'agreements still logging time, (5) uninvoiced billable products, and (6) retainer/block-hour overages.',
      inputSchema: {
        dateFrom: z.string().optional().describe('Audit start YYYY-MM-DD (defaults to 30 days ago).'),
        dateTo: z.string().optional().describe('Audit end YYYY-MM-DD (defaults to today).'),
        companyName: z.string().optional().describe('Optional company name substring filter.'),
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Optional board name substrings to exclude (e.g. ["Alerts", "Patching"]). Pushed server-side.'),
        defaultHourlyRate: z
          .number()
          .min(10)
          .max(1000)
          .optional()
          .default(150)
          .describe('Fallback billable hourly rate ($/hr) used to estimate unbilled time exposure (default 150).'),
        maxAgreementsForAdditions: z
          .number()
          .int()
          .min(1)
          .max(40)
          .optional()
          .default(15)
          .describe('Max active managed agreements to inspect for DoNotBill cost-bearing additions (default 15).'),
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
          const todayIso = new Date().toISOString().slice(0, 10);

          await progress.report(1, 4, 'Resolving filters and fetching tickets, time, agreements & products...');
          const excludeBoardCond = args.excludeBoards?.length
            ? await resolver.buildExcludeBoardCondition(args.excludeBoards)
            : undefined;

          const companyClause = args.companyName ? cwLike('company/name', args.companyName) : undefined;

          const [closedTicketsRes, timeRes, agreementsRes, productsRes] = await Promise.all([
            client.getAll<Record<string, unknown>>({
              path: '/service/tickets',
              conditions: joinConditions([
                cwEquals('closedFlag', true),
                ...cwDateRange('closedDate', dateFrom, dateTo),
                excludeBoardCond,
                companyClause,
              ]),
              fields: 'id,summary,company,board,owner,agreement,billTime,actualHours,hourlyRate,closedDate',
              orderBy: 'closedDate desc',
              pageSize: 1000,
              maxPages: 3,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/time/entries',
              conditions: joinConditions([
                ...cwDateRange('timeStart', dateFrom, dateTo),
                companyClause,
              ]),
              fields:
                'id,company,member,agreement,chargeToId,chargeToType,actualHours,billableOption,hourlyRate,timeStart',
              orderBy: 'timeStart desc',
              pageSize: 1000,
              maxPages: 4,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/finance/agreements',
              conditions: joinConditions([cwEquals('cancelledFlag', false), companyClause]),
              fields:
                'id,name,company,type,startDate,endDate,noEndingDateFlag,billAmount,billTime,applicationUnits,applicationLimit,applicationUnlimitedFlag',
              orderBy: 'billAmount desc',
              pageSize: 1000,
              maxPages: 2,
            }),
            client
              .getAll<Record<string, unknown>>({
                path: '/procurement/products',
                conditions: joinConditions([
                  cwEquals('cancelledFlag', false),
                  cwEquals('billableOption', 'Billable'),
                  'invoice/id=null',
                  companyClause,
                ]),
                fields:
                  'id,catalogItem,description,company,ticket,project,quantity,price,extPrice,extCost,billableOption,purchaseDate',
                orderBy: 'id desc',
                pageSize: 500,
                maxPages: 2,
              })
              .catch(() => ({
                endpoint: '/procurement/products',
                resolvedPath: '/procurement/products',
                data: [] as Record<string, unknown>[],
                pagination: {
                  startPage: 1,
                  pagesFetched: 0,
                  pageSize: 500,
                  itemCount: 0,
                  truncated: false,
                  hasNextPage: false,
                },
              })),
          ]);

          await progress.report(2, 4, 'Analyzing time, ticket, retainer, and expired-agreement leakage...');

          interface LeakageItem {
            category:
              | 'unagreed_free_work'
              | 'closed_without_time'
              | 'unbilled_cost_addition'
              | 'expired_agreement_activity'
              | 'uninvoiced_product'
              | 'retainer_overage';
            severity: 'high' | 'medium' | 'low';
            companyName: string;
            reference: string;
            summary: string;
            estimatedExposure: number;
            hours?: number;
            owner?: string;
            detail: string;
          }

          const items: LeakageItem[] = [];
          const agreementById = new Map<number, Record<string, unknown>>();
          const expiredAgreementIds = new Set<number>();
          const todayMs = Date.parse(`${todayIso}T00:00:00Z`);

          for (const ag of agreementsRes.data) {
            const id = parseNum(ag.id);
            if (id === undefined) continue;
            agreementById.set(id, ag);
            if (!ag.noEndingDateFlag && typeof ag.endDate === 'string' && ag.endDate) {
              const endMs = Date.parse(ag.endDate);
              if (Number.isFinite(endMs) && endMs < todayMs) {
                expiredAgreementIds.add(id);
              }
            }
          }

          // Track hours per agreement & unagreed DoNotBill/NoCharge entries
          const hoursByAgreement = new Map<number, number>();
          const unagreedFreeByTicket = new Map<
            number,
            { company: string; hours: number; owner: string; est: number }
          >();

          for (const te of timeRes.data) {
            const hrs = parseNum(te.actualHours) ?? 0;
            if (hrs <= 0) continue;
            const agId = refId(te.agreement);
            const billOpt = String(te.billableOption ?? '');
            const comp = refName(te.company, 'Internal / Unknown');
            const owner = refIdentifier(te.member, 'Unknown');

            if (agId !== undefined) {
              hoursByAgreement.set(agId, (hoursByAgreement.get(agId) ?? 0) + hrs);
            } else if (
              (billOpt === 'DoNotBill' || billOpt === 'NoCharge') &&
              (te.chargeToType === 'ServiceTicket' || te.chargeToType === 'ProjectTicket')
            ) {
              const tid = parseNum(te.chargeToId) ?? 0;
              const rate = parseNum(te.hourlyRate) ?? args.defaultHourlyRate;
              const cur = unagreedFreeByTicket.get(tid) ?? {
                company: comp,
                hours: 0,
                owner,
                est: 0,
              };
              cur.hours += hrs;
              cur.est += hrs * rate;
              unagreedFreeByTicket.set(tid, cur);
            }
          }

          // 1. Unagreed free work (DoNotBill / NoCharge on ticket with no agreement)
          for (const [tid, agg] of unagreedFreeByTicket.entries()) {
            const est = round2(agg.est);
            items.push({
              category: 'unagreed_free_work',
              severity: est >= 300 ? 'high' : 'medium',
              companyName: agg.company,
              reference: tid ? `Ticket #${tid}` : 'Unlinked Time',
              summary: `${round2(agg.hours)}h logged DoNotBill/NoCharge without an agreement`,
              estimatedExposure: est,
              hours: round2(agg.hours),
              owner: agg.owner,
              detail: `No agreement attached; estimated @ $${args.defaultHourlyRate}/hr fallback.`,
            });
          }

          // 2. Billable tickets closed with 0 logged time
          let closedWithoutTimeCount = 0;
          for (const t of closedTicketsRes.data) {
            const board = refName(t.board, '');
            if (matchesExcludedBoard(board, args.excludeBoards)) continue;
            const hrs = parseNum(t.actualHours) ?? 0;
            const billTime = String(t.billTime ?? '');
            const agId = refId(t.agreement);
            if (hrs === 0 && billTime === 'Billable' && agId === undefined) {
              closedWithoutTimeCount += 1;
              const rate = parseNum(t.hourlyRate) ?? args.defaultHourlyRate;
              // Conservative 0.25h minimum billable touch estimate
              const est = round2(rate * 0.25);
              items.push({
                category: 'closed_without_time',
                severity: 'low',
                companyName: refName(t.company, 'Unknown'),
                reference: `Ticket #${t.id}`,
                summary: String(t.summary ?? 'Closed billable ticket without time'),
                estimatedExposure: est,
                hours: 0,
                owner: refIdentifier(t.owner, 'Unassigned'),
                detail: `Closed on ${board || 'Service Board'} as Billable with 0.00 actualHours (0.25h min estimate).`,
              });
            }
          }

          // 3. Expired agreements still receiving time entries + 4. Retainer / block-hour overages
          for (const [agId, hrs] of hoursByAgreement.entries()) {
            const ag = agreementById.get(agId);
            if (!ag) continue;
            const comp = refName(ag.company, 'Unknown');
            const agName = String(ag.name ?? `Agreement #${agId}`);

            if (expiredAgreementIds.has(agId)) {
              const est = round2(hrs * args.defaultHourlyRate);
              items.push({
                category: 'expired_agreement_activity',
                severity: 'high',
                companyName: comp,
                reference: `Agreement #${agId}`,
                summary: `${round2(hrs)}h logged against expired agreement "${agName}"`,
                estimatedExposure: est,
                hours: round2(hrs),
                detail: `Agreement ended ${String(ag.endDate ?? '').slice(0, 10)} (noEndingDateFlag=false).`,
              });
            }

            const appLimit = parseNum(ag.applicationLimit) ?? 0;
            const appUnits = String(ag.applicationUnits ?? '');
            if (
              !ag.applicationUnlimitedFlag &&
              appLimit > 0 &&
              appUnits === 'Hours' &&
              hrs > appLimit
            ) {
              const overageHrs = round2(hrs - appLimit);
              const est = round2(overageHrs * args.defaultHourlyRate);
              items.push({
                category: 'retainer_overage',
                severity: est >= 300 ? 'high' : 'medium',
                companyName: comp,
                reference: `Agreement #${agId}`,
                summary: `${agName}: ${round2(hrs)}h used vs ${appLimit}h cap (+${overageHrs}h overage)`,
                estimatedExposure: est,
                hours: overageHrs,
                detail: `Block/retainer hours exceeded cap by ${overageHrs}h.`,
              });
            }
          }

          // 5. Uninvoiced billable products (shipped/attached to tickets or projects, no invoice yet)
          for (const prod of productsRes.data) {
            const extPrice = parseNum(prod.extPrice) ?? 0;
            if (extPrice <= 0) continue;
            const ticketRef = refId(prod.ticket);
            const projectRef = refId(prod.project);
            if (ticketRef === undefined && projectRef === undefined) continue;
            items.push({
              category: 'uninvoiced_product',
              severity: extPrice >= 500 ? 'high' : 'medium',
              companyName: refName(prod.company, 'Unknown'),
              reference: ticketRef ? `Ticket #${ticketRef}` : `Project #${projectRef}`,
              summary: `${String(prod.description ?? refName(prod.catalogItem, 'Product'))} (qty ${prod.quantity ?? 1})`,
              estimatedExposure: round2(extPrice),
              detail: `Billable product item #${prod.id} has extPrice $${round2(extPrice)} (cost $${round2(parseNum(prod.extCost) ?? 0)}) with no invoice attached.`,
            });
          }

          // 6. Active recurring agreement additions where billCustomer='DoNotBill' AND extCost > 0
          await progress.report(3, 4, 'Inspecting active agreement additions for DoNotBill vendor costs...');
          const managedCandidates = agreementsRes.data
            .filter(
              (ag) =>
                typeof ag.id === 'number' &&
                ((parseNum(ag.billAmount) ?? 0) > 0 || ag.billTime !== 'Billable')
            )
            .slice(0, args.maxAgreementsForAdditions);

          const additionResults = await Promise.all(
            managedCandidates.map(async (ag) => {
              const agId = ag.id as number;
              try {
                const addRes = await client.getAll<Record<string, unknown>>({
                  path: '/finance/agreements/{parentId}/additions',
                  pathParams: { parentId: agId },
                  conditions: 'cancelledDate=null and billCustomer="DoNotBill"',
                  fields: 'id,product,description,quantity,unitCost,extCost,billCustomer',
                  pageSize: 500,
                  maxPages: 1,
                  cacheTtlMs: 60_000,
                });
                return { ag, additions: addRes.data };
              } catch {
                return { ag, additions: [] as Record<string, unknown>[] };
              }
            })
          );

          for (const { ag, additions } of additionResults) {
            for (const add of additions) {
              const extCost = parseNum(add.extCost) ?? 0;
              if (extCost <= 0) continue;
              items.push({
                category: 'unbilled_cost_addition',
                severity: extCost >= 200 ? 'high' : 'medium',
                companyName: refName(ag.company, 'Unknown'),
                reference: `Agreement #${ag.id}`,
                summary: `${String(add.description ?? refName(add.product, 'Addition'))} (qty ${add.quantity ?? 1})`,
                estimatedExposure: round2(extCost),
                detail: `Recurring addition #${add.id} on "${ag.name}" is marked DoNotBill while incurring $${round2(extCost)}/mo vendor cost.`,
              });
            }
          }

          await progress.report(4, 4, 'Ranking leakage findings by financial exposure...');

          items.sort((a, b) => b.estimatedExposure - a.estimatedExposure);

          const byCategory = new Map<string, { category: string; count: number; exposure: number }>();
          const byCompany = new Map<string, { companyName: string; count: number; exposure: number }>();
          let totalExposure = 0;

          for (const item of items) {
            totalExposure += item.estimatedExposure;
            const c = byCategory.get(item.category) ?? {
              category: item.category,
              count: 0,
              exposure: 0,
            };
            c.count += 1;
            c.exposure = round2(c.exposure + item.estimatedExposure);
            byCategory.set(item.category, c);

            const co = byCompany.get(item.companyName) ?? {
              companyName: item.companyName,
              count: 0,
              exposure: 0,
            };
            co.count += 1;
            co.exposure = round2(co.exposure + item.estimatedExposure);
            byCompany.set(item.companyName, co);
          }

          return pruneResponseData({
            _view: 'billing_leakage',
            period: { dateFrom, dateTo },
            filters: {
              ...(args.companyName ? { companyName: args.companyName } : {}),
              ...(args.excludeBoards?.length ? { excludeBoards: args.excludeBoards } : {}),
              defaultHourlyRate: args.defaultHourlyRate,
            },
            summary: {
              totalFindings: items.length,
              totalEstimatedExposure: round2(totalExposure),
              highSeverityCount: items.filter((i) => i.severity === 'high').length,
              unagreedFreeWorkCount: byCategory.get('unagreed_free_work')?.count ?? 0,
              closedWithoutTimeCount,
              unbilledCostAdditionsCount: byCategory.get('unbilled_cost_addition')?.count ?? 0,
              expiredAgreementCount: byCategory.get('expired_agreement_activity')?.count ?? 0,
              uninvoicedProductsCount: byCategory.get('uninvoiced_product')?.count ?? 0,
              retainerOveragesCount: byCategory.get('retainer_overage')?.count ?? 0,
              agreementsScannedForAdditions: managedCandidates.length,
              truncated:
                closedTicketsRes.pagination.truncated ||
                timeRes.pagination.truncated ||
                agreementsRes.pagination.truncated ||
                productsRes.pagination.truncated,
            },
            byCategory: [...byCategory.values()].sort((a, b) => b.exposure - a.exposure),
            topCompanies: [...byCompany.values()]
              .sort((a, b) => b.exposure - a.exposure)
              .slice(0, 15),
            findings: items.slice(0, 100),
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 2. Portfolio-Wide Project Health & Fixed-Fee Burn (TopLeft / Moovila style rollup)
  server.registerTool(
    'cw_project_portfolio_health',
    {
      title: 'Portfolio-Wide Project Health & Fixed-Fee Burn',
      description:
        'Rolls up all active ConnectWise projects at once: budget vs. actual hours burn %, fixed-fee ' +
        'project EHR & gross margin, past-due schedules, stalled projects (no recent time entries), ' +
        'and Project Manager workload balance.',
      inputSchema: {
        companyName: z.string().optional().describe('Optional company name substring filter.'),
        managerIdentifier: z.string().optional().describe('Optional Project Manager identifier filter.'),
        boardName: z.string().optional().describe('Optional project board name substring filter.'),
        stalledDays: z
          .number()
          .int()
          .min(3)
          .max(90)
          .optional()
          .default(14)
          .describe('Days with zero logged time before an active project is flagged stalled (default 14).'),
        defaultHourlyCost: z
          .number()
          .min(0)
          .max(500)
          .optional()
          .default(55)
          .describe('Fallback internal hourly labor cost ($/hr) for project margin estimation (default 55).'),
        maxProjects: z.number().int().min(10).max(500).optional().default(200),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args, extra) =>
      runSafeTool(
        async () => {
          const progress = createProgressReporter(extra);
          const nowMs = Date.now();
          const lookbackFrom = new Date(nowMs - Math.max(args.stalledDays * 2, 60) * 86_400_000)
            .toISOString()
            .slice(0, 10);
          const todayIso = new Date(nowMs).toISOString().slice(0, 10);

          await progress.report(1, 3, 'Fetching active projects, recent project time entries, and members...');

          const projClauses: Array<string | undefined> = [cwEquals('closedFlag', false)];
          if (args.companyName) projClauses.push(cwLike('company/name', args.companyName));
          if (args.boardName) projClauses.push(cwLike('board/name', args.boardName));
          if (args.managerIdentifier) {
            projClauses.push(cwEquals('manager/identifier', args.managerIdentifier.trim()));
          }

          const [members, projectsRes, projectTimeRes] = await Promise.all([
            resolver.getActiveMembers(),
            client.getAll<Record<string, unknown>>({
              path: '/project/projects',
              conditions: joinConditions(projClauses),
              fields:
                'id,name,company,board,status,type,manager,billingMethod,billingAmount,budgetFlag,budgetHours,actualHours,estimatedHours,estimatedStart,estimatedEnd,percentComplete,estimatedTimeRevenue,estimatedTimeCost,_info',
              orderBy: 'estimatedEnd asc',
              pageSize: Math.min(500, args.maxProjects),
              maxPages: Math.max(1, Math.ceil(args.maxProjects / 500)),
              maxItems: args.maxProjects,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/time/entries',
              conditions: joinConditions([
                cwEquals('chargeToType', 'ProjectTicket'),
                ...cwDateRange('timeStart', lookbackFrom, todayIso),
              ]),
              fields: 'id,company,member,chargeToId,timeStart,actualHours,hourlyCost',
              orderBy: 'timeStart desc',
              pageSize: 1000,
              maxPages: 3,
            }),
          ]);

          await progress.report(2, 3, 'Computing project burn %, EHR, past-due & stalled flags...');

          const memberCost = new Map<string, number>();
          for (const m of members) {
            const hc = parseNum(m.hourlyCost);
            if (hc !== undefined) memberCost.set(m.identifier.toLowerCase(), hc);
          }

          // Map latest time activity per company as secondary activity signal when projectId isn't directly on time entries
          const lastActivityByCompany = new Map<string, number>();
          for (const te of projectTimeRes.data) {
            const ts = typeof te.timeStart === 'string' ? Date.parse(te.timeStart) : NaN;
            if (!Number.isFinite(ts)) continue;
            const co = refName(te.company, '').toLowerCase();
            if (co) {
              const prev = lastActivityByCompany.get(co) ?? 0;
              if (ts > prev) lastActivityByCompany.set(co, ts);
            }
          }

          interface ProjectRow {
            projectId: number;
            name: string;
            companyName: string;
            board: string;
            status: string;
            manager: string;
            billingMethod: string;
            budgetHours: number;
            actualHours: number;
            burnPercent?: number;
            overBudgetHours: number;
            budgetAmount: number;
            estimatedLaborCost: number;
            effectiveHourlyRate?: number;
            grossMarginPercent?: number;
            percentComplete?: number;
            estimatedEnd?: string;
            daysOverdue: number;
            daysSinceUpdate?: number;
            isOverBudget: boolean;
            isPastDue: boolean;
            isStalled: boolean;
            tier: 'critical' | 'at_risk' | 'healthy';
          }

          const rows: ProjectRow[] = [];
          const byManager = new Map<
            string,
            {
              manager: string;
              activeProjects: number;
              criticalCount: number;
              overBudgetCount: number;
              pastDueCount: number;
              totalBudgetHours: number;
              totalActualHours: number;
            }
          >();

          for (const p of projectsRes.data) {
            const projectId = parseNum(p.id);
            if (projectId === undefined) continue;
            const companyName = refName(p.company, 'Unknown');
            const manager = refIdentifier(p.manager, 'Unassigned');
            const budgetHours = round2(parseNum(p.budgetHours) ?? parseNum(p.estimatedHours) ?? 0);
            const actualHours = round2(parseNum(p.actualHours) ?? 0);
            const burnPercent = budgetHours > 0 ? pct(actualHours, budgetHours) : undefined;
            const overBudgetHours =
              budgetHours > 0 && actualHours > budgetHours ? round2(actualHours - budgetHours) : 0;

            const billingMethod = String(p.billingMethod ?? 'ActualRates');
            const budgetAmount = round2(
              parseNum(p.billingAmount) ?? parseNum(p.estimatedTimeRevenue) ?? 0
            );
            const mgrCost = memberCost.get(manager.toLowerCase()) ?? args.defaultHourlyCost;
            const estimatedLaborCost = round2(actualHours * mgrCost);
            const effectiveHourlyRate =
              budgetAmount > 0 && actualHours > 0
                ? round2(budgetAmount / actualHours)
                : undefined;
            const grossMarginPercent =
              budgetAmount > 0 ? pct(budgetAmount - estimatedLaborCost, budgetAmount) : undefined;

            const estimatedEndRaw =
              typeof p.estimatedEnd === 'string' ? p.estimatedEnd.slice(0, 10) : undefined;
            const endMs = estimatedEndRaw ? Date.parse(`${estimatedEndRaw}T23:59:59Z`) : NaN;
            const daysOverdue =
              Number.isFinite(endMs) && endMs < nowMs
                ? Math.floor((nowMs - endMs) / 86_400_000)
                : 0;
            const isPastDue = daysOverdue > 0;

            const info = p._info as Record<string, unknown> | undefined;
            const lastUpdStr = typeof info?.lastUpdated === 'string' ? info.lastUpdated : undefined;
            const lastUpdMs = lastUpdStr ? Date.parse(lastUpdStr) : NaN;
            const coActMs = lastActivityByCompany.get(companyName.toLowerCase()) ?? 0;
            const latestMs = Math.max(Number.isFinite(lastUpdMs) ? lastUpdMs : 0, coActMs);
            const daysSinceUpdate =
              latestMs > 0 ? Math.floor((nowMs - latestMs) / 86_400_000) : undefined;
            const isStalled = daysSinceUpdate !== undefined && daysSinceUpdate >= args.stalledDays;
            const isOverBudget = overBudgetHours > 0;

            let tier: 'critical' | 'at_risk' | 'healthy' = 'healthy';
            if (isOverBudget || daysOverdue >= 14 || (burnPercent ?? 0) >= 100) {
              tier = 'critical';
            } else if (isPastDue || isStalled || (burnPercent ?? 0) >= 80) {
              tier = 'at_risk';
            }

            rows.push({
              projectId,
              name: String(p.name ?? `Project #${projectId}`),
              companyName,
              board: refName(p.board, 'Projects'),
              status: refName(p.status, 'Open'),
              manager,
              billingMethod,
              budgetHours,
              actualHours,
              burnPercent,
              overBudgetHours,
              budgetAmount,
              estimatedLaborCost,
              effectiveHourlyRate,
              grossMarginPercent,
              percentComplete:
                parseNum(p.percentComplete) !== undefined
                  ? round2((parseNum(p.percentComplete) ?? 0) * (parseNum(p.percentComplete)! <= 1 ? 100 : 1))
                  : undefined,
              estimatedEnd: estimatedEndRaw,
              daysOverdue,
              daysSinceUpdate,
              isOverBudget,
              isPastDue,
              isStalled,
              tier,
            });

            const mAgg = byManager.get(manager) ?? {
              manager,
              activeProjects: 0,
              criticalCount: 0,
              overBudgetCount: 0,
              pastDueCount: 0,
              totalBudgetHours: 0,
              totalActualHours: 0,
            };
            mAgg.activeProjects += 1;
            if (tier === 'critical') mAgg.criticalCount += 1;
            if (isOverBudget) mAgg.overBudgetCount += 1;
            if (isPastDue) mAgg.pastDueCount += 1;
            mAgg.totalBudgetHours = round2(mAgg.totalBudgetHours + budgetHours);
            mAgg.totalActualHours = round2(mAgg.totalActualHours + actualHours);
            byManager.set(manager, mAgg);
          }

          await progress.report(3, 3, 'Finalizing portfolio rankings...');

          const tierOrder = { critical: 0, at_risk: 1, healthy: 2 };
          rows.sort(
            (a, b) =>
              tierOrder[a.tier] - tierOrder[b.tier] ||
              b.overBudgetHours - a.overBudgetHours ||
              b.daysOverdue - a.daysOverdue ||
              (b.burnPercent ?? 0) - (a.burnPercent ?? 0)
          );

          const totalBudgetHours = round2(rows.reduce((s, r) => s + r.budgetHours, 0));
          const totalActualHours = round2(rows.reduce((s, r) => s + r.actualHours, 0));
          const totalBudgetAmount = round2(rows.reduce((s, r) => s + r.budgetAmount, 0));
          const totalEstLaborCost = round2(rows.reduce((s, r) => s + r.estimatedLaborCost, 0));

          return pruneResponseData({
            _view: 'project_portfolio',
            generatedAt: new Date(nowMs).toISOString(),
            summary: {
              totalActiveProjects: rows.length,
              criticalCount: rows.filter((r) => r.tier === 'critical').length,
              atRiskCount: rows.filter((r) => r.tier === 'at_risk').length,
              healthyCount: rows.filter((r) => r.tier === 'healthy').length,
              overBudgetCount: rows.filter((r) => r.isOverBudget).length,
              pastDueCount: rows.filter((r) => r.isPastDue).length,
              stalledCount: rows.filter((r) => r.isStalled).length,
              totalBudgetHours,
              totalActualHours,
              portfolioBurnPercent: pct(totalActualHours, totalBudgetHours),
              totalBudgetAmount,
              totalEstimatedLaborCost: totalEstLaborCost,
              blendedProjectEhr:
                totalBudgetAmount > 0 && totalActualHours > 0
                  ? round2(totalBudgetAmount / totalActualHours)
                  : undefined,
              truncated: projectsRes.pagination.truncated,
            },
            byManager: [...byManager.values()].sort(
              (a, b) => b.criticalCount - a.criticalCount || b.activeProjects - a.activeProjects
            ),
            projects: rows,
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 3. Ticket Reopen, First-Contact Resolution (FCR) & Escalation Ping-Pong Audit
  server.registerTool(
    'cw_ticket_reopen_audit',
    {
      title: 'Ticket Reopen, FCR & Escalation Ping-Pong Audit',
      description:
        'Samples closed service tickets and inspects their ConnectWise audit trails (/system/audittrail) ' +
        'to measure True Reopen Rate %, First-Contact Resolution (FCR) %, Board-Hop / Escalation Rate %, ' +
        'and Tech Reassignment Ping-Pong.',
      inputSchema: {
        dateFrom: z.string().optional().describe('Closed date start YYYY-MM-DD (defaults to 30 days ago).'),
        dateTo: z.string().optional().describe('Closed date end YYYY-MM-DD (defaults to today).'),
        boardName: z.string().optional().describe('Optional single service board filter.'),
        excludeBoards: z
          .array(z.string())
          .optional()
          .describe('Optional board name substrings to exclude (e.g. ["Alerts", "Patching"]). Pushed server-side.'),
        sampleSize: z
          .number()
          .int()
          .min(5)
          .max(50)
          .optional()
          .default(20)
          .describe('Number of recent closed tickets whose audit trails to inspect (default 20, max 50).'),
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

          await progress.report(1, 3, 'Fetching sampled closed service tickets...');

          let boardClause: string | undefined;
          if (args.boardName) {
            const b = await resolver.resolveBoard({ boardName: args.boardName, projectFlag: false });
            boardClause = cwEquals('board/id', b.id);
          } else if (args.excludeBoards?.length) {
            boardClause = await resolver.buildExcludeBoardCondition(args.excludeBoards);
          }

          const ticketsRes = await client.getAll<Record<string, unknown>>({
            path: '/service/tickets',
            conditions: joinConditions([
              cwEquals('closedFlag', true),
              ...cwDateRange('closedDate', dateFrom, dateTo),
              boardClause,
            ]),
            fields: 'id,summary,company,board,owner,type,actualHours,resolveMinutes,closedDate,_info',
            orderBy: 'closedDate desc',
            pageSize: Math.min(100, args.sampleSize * 2),
            maxPages: 1,
          });

          const sampled = ticketsRes.data
            .filter(
              (t) =>
                typeof t.id === 'number' &&
                !matchesExcludedBoard(refName(t.board, ''), args.excludeBoards)
            )
            .slice(0, args.sampleSize);

          await progress.report(
            2,
            3,
            `Inspecting ConnectWise audit trails for ${sampled.length} closed tickets...`
          );

          interface TicketAuditFinding {
            ticketId: number;
            summary: string;
            companyName: string;
            board: string;
            owner: string;
            type: string;
            actualHours: number;
            reopenCount: number;
            boardHopCount: number;
            ownerChangeCount: number;
            distinctActors: number;
            isReopened: boolean;
            isEscalated: boolean;
            isPingPong: boolean;
            isFcr: boolean;
          }

          const audited = await Promise.all(
            sampled.map(async (t): Promise<TicketAuditFinding> => {
              const ticketId = t.id as number;
              let entries: Array<Record<string, unknown>> = [];
              try {
                const res = await client.get<Array<Record<string, unknown>>>({
                  path: '/system/audittrail',
                  extraQueryParams: { type: 'Ticket', id: ticketId },
                  pageSize: 200,
                });
                if (Array.isArray(res.data)) entries = res.data;
              } catch {
                // Gracefully degrade when audit trail permission is restricted
              }

              // Sort oldest -> newest for state transition inspection
              const ordered = [...entries].sort((a, b) =>
                String(a.enteredDate ?? '').localeCompare(String(b.enteredDate ?? ''))
              );

              let wasClosed = false;
              let reopenCount = 0;
              let boardHopCount = 0;
              let ownerChangeCount = 0;
              const actors = new Set<string>();

              for (const ev of ordered) {
                const text = String(ev.text ?? '');
                const lower = text.toLowerCase();
                const actor = String(ev.enteredBy ?? '').trim();
                if (actor && !actor.toLowerCase().includes('workflow')) actors.add(actor);

                // Ignore initial ticket creation transitions ("changed from None/empty to X")
                const isInitialSet =
                  /(?:changed|updated)\s+from\s+(?:["']?\s*["']?|\(?none\)?|\(?blank\)?|\(?null\)?)\s+to\b/i.test(
                    text
                  );

                if (
                  !isInitialSet &&
                  lower.includes('board') &&
                  (lower.includes('changed from') || lower.includes('updated from'))
                ) {
                  boardHopCount += 1;
                }
                if (
                  !isInitialSet &&
                  (lower.includes('owner') || lower.includes('assigned')) &&
                  (lower.includes('changed from') || lower.includes('updated from'))
                ) {
                  ownerChangeCount += 1;
                }
                if (lower.includes('status') && lower.includes('changed from')) {
                  // Match "Status changed from X to Y"
                  const m = /from\s+["']?([^"']+?)["']?\s+to\s+["']?([^"'.]+)["']?/i.exec(text);
                  const fromStatus = m?.[1]?.toLowerCase() ?? '';
                  const toStatus = m?.[2]?.toLowerCase() ?? '';
                  const fromClosed =
                    fromStatus.includes('closed') ||
                    fromStatus.includes('completed') ||
                    fromStatus.includes('resolved');
                  const toClosed =
                    toStatus.includes('closed') ||
                    toStatus.includes('completed') ||
                    toStatus.includes('resolved');

                  if (fromClosed && !toClosed) {
                    reopenCount += 1;
                  } else if (wasClosed && !toClosed) {
                    reopenCount += 1;
                  }
                  if (toClosed) wasClosed = true;
                }
              }

              const actualHours = round2(parseNum(t.actualHours) ?? 0);
              const isReopened = reopenCount > 0;
              const isEscalated = boardHopCount > 0;
              const isPingPong = ownerChangeCount >= 2 || boardHopCount >= 2;
              const isFcr =
                !isReopened &&
                !isEscalated &&
                ownerChangeCount === 0 &&
                actors.size <= 2 &&
                actualHours <= 1.0;

              return {
                ticketId,
                summary: String(t.summary ?? `Ticket #${ticketId}`),
                companyName: refName(t.company, 'Unknown'),
                board: refName(t.board, 'Unknown'),
                owner: refIdentifier(t.owner, 'Unassigned'),
                type: refName(t.type, 'Uncategorized'),
                actualHours,
                reopenCount,
                boardHopCount,
                ownerChangeCount,
                distinctActors: actors.size,
                isReopened,
                isEscalated,
                isPingPong,
                isFcr,
              };
            })
          );

          await progress.report(3, 3, 'Aggregating FCR, reopen, and escalation stats...');

          const total = audited.length;
          const reopenedCount = audited.filter((a) => a.isReopened).length;
          const escalatedCount = audited.filter((a) => a.isEscalated).length;
          const pingPongCount = audited.filter((a) => a.isPingPong).length;
          const fcrCount = audited.filter((a) => a.isFcr).length;

          const byOwner = new Map<
            string,
            { owner: string; sampled: number; fcr: number; reopened: number; escalated: number }
          >();
          for (const a of audited) {
            const cur = byOwner.get(a.owner) ?? {
              owner: a.owner,
              sampled: 0,
              fcr: 0,
              reopened: 0,
              escalated: 0,
            };
            cur.sampled += 1;
            if (a.isFcr) cur.fcr += 1;
            if (a.isReopened) cur.reopened += 1;
            if (a.isEscalated) cur.escalated += 1;
            byOwner.set(a.owner, cur);
          }

          const flaggedTickets = audited
            .filter((a) => a.isReopened || a.isEscalated || a.isPingPong)
            .sort(
              (a, b) =>
                b.reopenCount - a.reopenCount ||
                b.boardHopCount - a.boardHopCount ||
                b.ownerChangeCount - a.ownerChangeCount
            );

          return pruneResponseData({
            _view: 'reopen_audit',
            period: { dateFrom, dateTo },
            summary: {
              ticketsSampled: total,
              reopenedCount,
              reopenRatePercent: pct(reopenedCount, total),
              fcrCount,
              fcrRatePercent: pct(fcrCount, total),
              escalatedCount,
              escalationRatePercent: pct(escalatedCount, total),
              pingPongCount,
              pingPongRatePercent: pct(pingPongCount, total),
            },
            byOwner: [...byOwner.values()]
              .map((o) => ({
                ...o,
                fcrPercent: pct(o.fcr, o.sampled),
                reopenPercent: pct(o.reopened, o.sampled),
              }))
              .sort((a, b) => b.reopened - a.reopened || b.sampled - a.sampled),
            flaggedTickets,
            allSampled: audited,
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 4. Expense & Reimbursement Audit
  server.registerTool(
    'cw_expense_audit',
    {
      title: 'Expense & Reimbursement Governance Audit',
      description:
        'Audits ConnectWise expense reports and expense entries for payroll and billing readiness: ' +
        'flags unsubmitted/pending-approval/rejected expense reports, reimbursable totals by member, ' +
        'billable uninvoiced expenses, and high-value expenses missing documentation notes.',
      inputSchema: {
        dateFrom: z.string().optional().describe('Expense date start YYYY-MM-DD (defaults to 30 days ago).'),
        dateTo: z.string().optional().describe('Expense date end YYYY-MM-DD (defaults to today).'),
        memberIdentifier: z.string().optional().describe('Optional member identifier filter.'),
        companyName: z.string().optional().describe('Optional client company name substring filter.'),
        highValueThreshold: z
          .number()
          .min(10)
          .max(10000)
          .optional()
          .default(250)
          .describe('Dollar threshold above which missing notes are flagged (default 250).'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const def = defaultPeriod(30);
          const dateFrom = args.dateFrom?.trim() ? normalizeIsoDateOnly(args.dateFrom) : def.dateFrom;
          const dateTo = args.dateTo?.trim() ? normalizeIsoDateOnly(args.dateTo) : def.dateTo;

          const entryClauses: Array<string | undefined> = [...cwDateRange('date', dateFrom, dateTo)];
          if (args.memberIdentifier) {
            entryClauses.push(cwEquals('member/identifier', args.memberIdentifier.trim()));
          }
          if (args.companyName) entryClauses.push(cwLike('company/name', args.companyName));

          const reportClauses: Array<string | undefined> = [...cwDateRange('dateStart', dateFrom, dateTo)];
          if (args.memberIdentifier) {
            reportClauses.push(cwEquals('member/identifier', args.memberIdentifier.trim()));
          }

          const [entriesRes, reportsRes] = await Promise.all([
            client.getAll<Record<string, unknown>>({
              path: '/expense/entries',
              conditions: joinConditions(entryClauses),
              fields:
                'id,expenseReport,company,chargeToId,chargeToType,type,member,paymentMethod,classification,amount,billableOption,date,notes,invoice,status,billAmount',
              orderBy: 'date desc',
              pageSize: 1000,
              maxPages: 3,
            }),
            client.getAll<Record<string, unknown>>({
              path: '/expense/reports',
              conditions: joinConditions(reportClauses),
              fields: 'id,member,year,period,dateStart,dateEnd,status,total,dueDate',
              orderBy: 'dateStart desc',
              pageSize: 500,
              maxPages: 2,
            }),
          ]);

          let totalAmount = 0;
          let reimbursableTotal = 0;
          let billableTotal = 0;
          let uninvoicedBillableTotal = 0;
          let uninvoicedBillableCount = 0;
          let missingNotesHighValueCount = 0;

          const byMember = new Map<
            string,
            {
              member: string;
              entryCount: number;
              totalAmount: number;
              reimbursableAmount: number;
              billableAmount: number;
              missingNotesCount: number;
            }
          >();
          const flaggedEntries: Array<Record<string, unknown>> = [];

          for (const e of entriesRes.data) {
            const amount = parseNum(e.amount) ?? 0;
            const member = refIdentifier(e.member, 'Unknown');
            const classification = refName(e.classification, '');
            const isReimbursable =
              classification.toLowerCase().includes('reimburs') ||
              !refName(e.paymentMethod, '').toLowerCase().includes('company');
            const isBillable = e.billableOption === 'Billable';
            const isUninvoiced = isBillable && !e.invoice;
            const notesEmpty = !String(e.notes ?? '').trim();
            const highValueNoNotes = amount >= args.highValueThreshold && notesEmpty;

            totalAmount += amount;
            if (isReimbursable) reimbursableTotal += amount;
            if (isBillable) billableTotal += amount;
            if (isUninvoiced) {
              uninvoicedBillableTotal += parseNum(e.billAmount) ?? amount;
              uninvoicedBillableCount += 1;
            }
            if (highValueNoNotes) missingNotesHighValueCount += 1;

            const m = byMember.get(member) ?? {
              member,
              entryCount: 0,
              totalAmount: 0,
              reimbursableAmount: 0,
              billableAmount: 0,
              missingNotesCount: 0,
            };
            m.entryCount += 1;
            m.totalAmount = round2(m.totalAmount + amount);
            if (isReimbursable) m.reimbursableAmount = round2(m.reimbursableAmount + amount);
            if (isBillable) m.billableAmount = round2(m.billableAmount + amount);
            if (highValueNoNotes) m.missingNotesCount += 1;
            byMember.set(member, m);

            if (isUninvoiced || highValueNoNotes || e.status === 'Rejected') {
              const issues: string[] = [];
              if (isUninvoiced) issues.push('Billable Uninvoiced');
              if (highValueNoNotes) issues.push(`>= $${args.highValueThreshold} Missing Notes`);
              if (e.status === 'Rejected') issues.push('Rejected');
              flaggedEntries.push({
                id: e.id,
                date: typeof e.date === 'string' ? e.date.slice(0, 10) : '',
                member,
                companyName: refName(e.company, 'Internal'),
                type: refName(e.type, 'Expense'),
                amount: round2(amount),
                billableOption: e.billableOption,
                status: e.status ?? 'Open',
                issues: issues.join(', '),
              });
            }
          }

          const PENDING_EXPENSE_STATUSES = new Set([
            'open',
            'rejected',
            'pendingapproval',
            'errorscorrected',
            'pendingprojectapproval',
            'rejectbysecondtier',
          ]);

          const pendingReports = reportsRes.data
            .filter((r) => PENDING_EXPENSE_STATUSES.has(String(r.status ?? 'Open').toLowerCase()))
            .map((r) => ({
              id: r.id,
              member: refIdentifier(r.member, 'Unknown'),
              dateStart: typeof r.dateStart === 'string' ? r.dateStart.slice(0, 10) : '',
              dateEnd: typeof r.dateEnd === 'string' ? r.dateEnd.slice(0, 10) : '',
              status: String(r.status ?? 'Open'),
              total: round2(parseNum(r.total) ?? 0),
              dueDate: typeof r.dueDate === 'string' ? r.dueDate.slice(0, 10) : undefined,
            }))
            .sort((a, b) => b.total - a.total);

          return pruneResponseData({
            _view: 'expense_audit',
            period: { dateFrom, dateTo },
            summary: {
              totalEntries: entriesRes.data.length,
              totalReports: reportsRes.data.length,
              pendingApprovalReportsCount: pendingReports.length,
              pendingApprovalTotal: round2(pendingReports.reduce((s, r) => s + r.total, 0)),
              totalExpenseAmount: round2(totalAmount),
              reimbursableTotal: round2(reimbursableTotal),
              billableTotal: round2(billableTotal),
              uninvoicedBillableCount,
              uninvoicedBillableTotal: round2(uninvoicedBillableTotal),
              missingNotesHighValueCount,
              truncated: entriesRes.pagination.truncated || reportsRes.pagination.truncated,
            },
            byMember: [...byMember.values()].sort((a, b) => b.totalAmount - a.totalAmount),
            pendingReports: pendingReports.slice(0, 50),
            flaggedEntries: flaggedEntries
              .sort((a, b) => Number(b.amount) - Number(a.amount))
              .slice(0, 60),
          });
        },
        { includeStructuredContent: true }
      )
  );
}
