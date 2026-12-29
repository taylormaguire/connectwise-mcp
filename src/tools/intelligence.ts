import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { isSensitiveDocumentFilename, type ConnectWiseReadOnlyClient } from '../api/client.js';
import {
  cwDate,
  cwDateRange,
  cwEquals,
  cwIn,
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

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.json',
  '.xml',
  '.yaml',
  '.yml',
  '.log',
  '.ini',
  '.conf',
  '.cfg',
  '.ps1',
  '.sh',
  '.bat',
  '.sql',
  '.html',
  '.htm',
]);

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function pct(num: number, den: number): number | undefined {
  if (!Number.isFinite(den) || den <= 0) return undefined;
  return round2((num / den) * 100);
}

function parseNumeric(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number.parseFloat(value.trim());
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

function refIdentifier(obj: unknown, fallback = 'unknown'): string {
  if (obj && typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    if (typeof rec.identifier === 'string' && rec.identifier.trim()) return rec.identifier.trim();
    if (typeof rec.name === 'string' && rec.name.trim()) return rec.name.trim();
  }
  return fallback;
}

async function safeSection<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn();
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function fileExtension(fileName: string | undefined): string {
  if (!fileName) return '';
  const idx = fileName.lastIndexOf('.');
  return idx >= 0 ? fileName.slice(idx).toLowerCase() : '';
}

function enumerateDays(dateFrom: string, dateTo: string): string[] {
  const start = new Date(`${dateFrom.trim().slice(0, 10)}T00:00:00Z`);
  const end = new Date(`${dateTo.trim().slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return [];
  const days: string[] = [];
  const cur = new Date(start.getTime());
  while (cur <= end && days.length < 93) {
    days.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return days;
}

function overlapHours(
  entryStartIso: string,
  entryEndIso: string,
  winStartMs: number,
  winEndMs: number
): number {
  const s = Date.parse(entryStartIso);
  const e = Date.parse(entryEndIso);
  if (Number.isNaN(s) || Number.isNaN(e) || e <= s) return 0;
  const clampedStart = Math.max(s, winStartMs);
  const clampedEnd = Math.min(e, winEndMs);
  if (clampedEnd <= clampedStart) return 0;
  return (clampedEnd - clampedStart) / (1000 * 60 * 60);
}

export function registerIntelligenceTools(
  server: McpServer,
  client: ConnectWiseReadOnlyClient,
  resolver: ConnectWiseEntityResolver,
  enabledSet?: Set<string>
): void {
  const shouldRegister = (name: string) => !enabledSet || enabledSet.has(name);

  // 1. Global Cross-Entity Search
  if (shouldRegister('cw_global_search')) {
    server.registerTool(
      'cw_global_search',
      {
        title: 'Global Search Across ConnectWise',
        description:
          'One search bar across ConnectWise PSA: fans out in parallel across companies, contacts, ' +
          'service tickets, project tickets, projects, and configurations (hostnames/serial numbers). ' +
          'If query is a number, also checks exact ticket/project IDs; if an email, searches contact communication items.',
        inputSchema: {
          query: z
            .string()
            .min(1)
            .describe('Keyword, ticket ID, company name, email address, hostname, or serial number.'),
          entities: z
            .array(
              z.enum([
                'companies',
                'contacts',
                'service_tickets',
                'project_tickets',
                'projects',
                'configurations',
              ])
            )
            .optional()
            .describe('Subset of entity types to search (defaults to all 6).'),
          includeClosed: z
            .boolean()
            .optional()
            .default(false)
            .describe('Include closed tickets/projects and inactive contacts/configs (default false).'),
          limitPerType: z
            .number()
            .int()
            .min(1)
            .max(25)
            .optional()
            .default(5)
            .describe('Max matches returned per entity type (default 5, max 25).'),
        },
        annotations: READ_ONLY_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          const q = args.query.trim();
          const targets = new Set(
            args.entities ?? [
              'companies',
              'contacts',
              'service_tickets',
              'project_tickets',
              'projects',
              'configurations',
            ]
          );
          const isNumeric = /^\d+$/.test(q);
          const numericId = isNumeric ? Number.parseInt(q, 10) : undefined;
          const isEmail = q.includes('@');

          const tasks: Record<string, Promise<unknown>> = {};

          if (targets.has('companies')) {
            tasks.companies = safeSection(async () => {
              const clauses = [
                `(${cwLike('name', q)} or ${cwLike('identifier', q)})`,
                cwEquals('deletedFlag', false),
              ];
              const r = await client.get({
                path: '/company/companies',
                conditions: joinConditions(clauses),
                fields: 'id,identifier,name,status,phoneNumber,website,city,state',
                orderBy: 'name asc',
                pageSize: args.limitPerType,
              });
              return pruneResponseData(r.data);
            });
          }

          if (targets.has('contacts')) {
            tasks.contacts = safeSection(async () => {
              const r = await client.get({
                path: '/company/contacts',
                conditions: joinConditions([
                  !isEmail ? `(${cwLike('firstName', q)} or ${cwLike('lastName', q)})` : undefined,
                  !args.includeClosed ? cwEquals('inactiveFlag', false) : undefined,
                ]),
                childConditions: isEmail ? cwLike('communicationItems/value', q) : undefined,
                fields: 'id,firstName,lastName,title,company,defaultPhoneNbr,communicationItems',
                orderBy: 'lastName asc',
                pageSize: args.limitPerType,
              });
              return pruneResponseData(r.data);
            });
          }

          if (targets.has('service_tickets')) {
            tasks.service_tickets = safeSection(async () => {
              const cond = isNumeric
                ? `id=${numericId} or ${cwLike('summary', q)}`
                : joinConditions([
                    cwLike('summary', q),
                    !args.includeClosed ? cwEquals('closedFlag', false) : undefined,
                  ]);
              const r = await client.get({
                path: '/service/tickets',
                conditions: cond,
                fields: 'id,summary,board,status,company,owner,priority,closedFlag,_info',
                orderBy: 'id desc',
                pageSize: args.limitPerType,
              });
              return pruneResponseData(r.data);
            });
          }

          if (targets.has('project_tickets')) {
            tasks.project_tickets = safeSection(async () => {
              const cond = isNumeric
                ? `id=${numericId} or ${cwLike('summary', q)}`
                : joinConditions([
                    cwLike('summary', q),
                    !args.includeClosed ? cwEquals('closedFlag', false) : undefined,
                  ]);
              const r = await client.get({
                path: '/project/tickets',
                conditions: cond,
                fields: 'id,summary,project,board,status,company,owner,closedFlag',
                orderBy: 'id desc',
                pageSize: args.limitPerType,
              });
              return pruneResponseData(r.data);
            });
          }

          if (targets.has('projects')) {
            tasks.projects = safeSection(async () => {
              const cond = isNumeric
                ? `id=${numericId} or ${cwLike('name', q)}`
                : joinConditions([
                    cwLike('name', q),
                    !args.includeClosed ? cwEquals('closedFlag', false) : undefined,
                  ]);
              const r = await client.get({
                path: '/project/projects',
                conditions: cond,
                fields: 'id,name,company,board,status,manager,percentComplete,closedFlag',
                orderBy: 'id desc',
                pageSize: args.limitPerType,
              });
              return pruneResponseData(r.data);
            });
          }

          if (targets.has('configurations')) {
            tasks.configurations = safeSection(async () => {
              const clauses = [
                `(${cwLike('name', q)} or ${cwLike('serialNumber', q)} or ${cwLike('deviceIdentifier', q)} or ${cwLike('ipAddress', q)})`,
                !args.includeClosed ? cwEquals('activeFlag', true) : undefined,
              ];
              const r = await client.get({
                path: '/company/configurations',
                conditions: joinConditions(clauses),
                fields: 'id,name,type,status,company,serialNumber,deviceIdentifier,ipAddress,modelNumber',
                orderBy: 'name asc',
                pageSize: args.limitPerType,
              });
              return pruneResponseData(r.data);
            });
          }

          const keys = Object.keys(tasks);
          const resolved = await Promise.all(keys.map((k) => tasks[k]!));
          const results: Record<string, unknown> = {};
          let totalHits = 0;
          for (let i = 0; i < keys.length; i++) {
            const val = resolved[i];
            results[keys[i]!] = val;
            if (Array.isArray(val)) totalHits += val.length;
          }

          return {
            query: q,
            totalHits,
            results,
          };
        })
    );
  }

  // 2. Agreement Profitability & Effective Hourly Rate (EHR)
  if (shouldRegister('cw_agreement_profitability')) {
    server.registerTool(
      'cw_agreement_profitability',
      {
        title: 'Analyze ConnectWise Agreement Profitability (EHR & Margin)',
        description:
          'Calculates agreement profitability over a date range by combining /finance/agreements/{id}, ' +
          'active /additions (recurring revenue & product cost), linked /time/entries (hours & labor cost), ' +
          'and linked /expense/entries. Computes Effective Hourly Rate (EHR), gross profit, and gross margin %.',
        inputSchema: {
          agreementId: z.number().int().positive().describe('Numeric ConnectWise agreement ID.'),
          dateFrom: z.string().describe('Start of analysis period inclusive (YYYY-MM-DD or ISO-8601).'),
          dateTo: z.string().describe('End of analysis period inclusive (YYYY-MM-DD or ISO-8601).'),
          defaultHourlyCost: z
            .number()
            .min(0)
            .optional()
            .describe(
              'Optional fallback internal labor cost/hour used if time entries and member profiles do not expose hourlyCost.'
            ),
          maxPages: z.number().int().min(1).max(15).optional().default(8),
        },
        annotations: READ_ONLY_API_ANNOTATIONS,
        _meta: DASHBOARD_TOOL_META,
      },
      async (args) =>
        runSafeTool(
          async () => {
          const aid = args.agreementId;

          const [agreementRes, additionsRes, timeEntriesRes, expensesRes, membersCostRes] =
            await Promise.all([
              client.get<Record<string, unknown>>({
                path: '/finance/agreements/{id}',
                pathParams: { id: aid },
                fields:
                  'id,name,type,company,startDate,endDate,noEndingDateFlag,cancelledFlag,billAmount,billingCycle,invoicingCycle,applicationUnits,applicationLimit,applicationUnlimitedFlag,coverAgreementTime,coverAgreementProduct,coverAgreementExpense',
              }),
              safeSection(() =>
                client.getAll<Record<string, unknown>>({
                  path: '/finance/agreements/{parentId}/additions',
                  pathParams: { parentId: aid },
                  conditions: 'cancelledDate=null',
                  fields: 'id,product,quantity,billedQuantity,unitPrice,unitCost,extPrice,extCost,billCustomer',
                  pageSize: 250,
                  maxPages: 5,
                })
              ),
              client.getAll<Record<string, unknown>>({
                path: '/time/entries',
                conditions: joinConditions([
                  cwEquals('agreement/id', aid),
                  ...cwDateRange('timeStart', args.dateFrom, args.dateTo),
                ]),
                fields:
                  'id,member,chargeToId,chargeToType,workType,workRole,timeStart,actualHours,hoursBilled,hourlyCost,hourlyRate,billableOption,agreementAmount',
                orderBy: 'timeStart asc',
                pageSize: 250,
                maxPages: args.maxPages,
              }),
              safeSection(() =>
                client.getAll<Record<string, unknown>>({
                  path: '/expense/entries',
                  conditions: joinConditions([
                    cwEquals('agreement/id', aid),
                    ...cwDateRange('date', args.dateFrom, args.dateTo),
                  ]),
                  fields: 'id,member,type,date,amount,billAmount,agreementAmount,billableOption',
                  pageSize: 250,
                  maxPages: 4,
                })
              ),
              safeSection(async () => {
                const members = await resolver.getActiveMembers();
                const map = new Map<string, number>();
                for (const m of members) {
                  const ident = m.identifier.toLowerCase();
                  const hc = parseNumeric(m.hourlyCost);
                  if (ident && hc !== undefined) map.set(ident, hc);
                }
                return map;
              }),
            ]);

          const agreement = agreementRes.data;
          const baseBillAmount = parseNumeric(agreement.billAmount) ?? 0;

          let additionsExtPrice = 0;
          let additionsExtCost = 0;
          let additionCount = 0;
          if (additionsRes && 'data' in additionsRes) {
            additionCount = additionsRes.data.length;
            for (const add of additionsRes.data) {
              // Skip DoNotBill additions from revenue, still include cost if present
              const billCust = typeof add.billCustomer === 'string' ? add.billCustomer : 'Billable';
              if (billCust !== 'DoNotBill') {
                additionsExtPrice += parseNumeric(add.extPrice) ?? 0;
              }
              additionsExtCost += parseNumeric(add.extCost) ?? 0;
            }
          }

          const startMs = Date.parse(`${args.dateFrom.trim().slice(0, 10)}T00:00:00Z`);
          const endMs = Date.parse(`${args.dateTo.trim().slice(0, 10)}T23:59:59Z`);
          const daysInPeriod =
            !Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs >= startMs
              ? Math.max(1, Math.round((endMs - startMs) / (1000 * 60 * 60 * 24)))
              : 30;
          const estimatedMonths = daysInPeriod / 30.4375;

          const monthlyRecurringRevenue = baseBillAmount + additionsExtPrice;
          const estimatedPeriodRevenue = monthlyRecurringRevenue * estimatedMonths;
          const estimatedPeriodAdditionsCost = additionsExtCost * estimatedMonths;

          const memberCostMap =
            membersCostRes instanceof Map ? membersCostRes : new Map<string, number>();

          let totalHours = 0;
          let billableHours = 0;
          let totalLaborCost = 0;
          let hoursWithKnownCost = 0;
          let hoursMissingCost = 0;

          const byMember = new Map<string, { hours: number; laborCost: number; entries: number }>();
          const byWorkType = new Map<string, { hours: number; entries: number }>();

          for (const entry of timeEntriesRes.data) {
            const hrs = parseNumeric(entry.actualHours) ?? 0;
            totalHours += hrs;
            if (entry.billableOption === 'Billable') billableHours += hrs;

            const memIdent = refIdentifier(entry.member, 'unknown');
            const entryCost =
              parseNumeric(entry.hourlyCost) ??
              memberCostMap.get(memIdent.toLowerCase()) ??
              args.defaultHourlyCost;

            let laborCost = 0;
            if (entryCost !== undefined) {
              laborCost = hrs * entryCost;
              totalLaborCost += laborCost;
              hoursWithKnownCost += hrs;
            } else {
              hoursMissingCost += hrs;
            }

            const ms = byMember.get(memIdent) ?? { hours: 0, laborCost: 0, entries: 0 };
            ms.hours += hrs;
            ms.laborCost += laborCost;
            ms.entries += 1;
            byMember.set(memIdent, ms);

            const wt = refName(entry.workType, '(Unspecified)');
            const ws = byWorkType.get(wt) ?? { hours: 0, entries: 0 };
            ws.hours += hrs;
            ws.entries += 1;
            byWorkType.set(wt, ws);
          }

          let totalExpenseCost = 0;
          let expenseCount = 0;
          if (expensesRes && 'data' in expensesRes) {
            expenseCount = expensesRes.data.length;
            for (const exp of expensesRes.data) {
              totalExpenseCost += parseNumeric(exp.amount) ?? 0;
            }
          }

          const totalPeriodCosts =
            estimatedPeriodAdditionsCost + totalLaborCost + totalExpenseCost;
          const grossProfit = estimatedPeriodRevenue - totalPeriodCosts;
          const netServiceRevenue = estimatedPeriodRevenue - estimatedPeriodAdditionsCost;

          return pruneResponseData({
            _view: 'agreement_profitability',
            agreement: pruneResponseData(agreement),
            period: {
              dateFrom: args.dateFrom,
              dateTo: args.dateTo,
              daysInPeriod,
              estimatedMonths: round2(estimatedMonths),
            },
            revenue: {
              baseBillAmount: round2(baseBillAmount),
              activeAdditionsCount: additionCount,
              additionsMonthlyPrice: round2(additionsExtPrice),
              monthlyRecurringRevenue: round2(monthlyRecurringRevenue),
              estimatedPeriodRevenue: round2(estimatedPeriodRevenue),
              note: 'Period revenue prorates monthly recurring revenue by (daysInPeriod / 30.4375). Check agreement.billingCycle if billed quarterly/annually.',
            },
            costs: {
              additionsMonthlyCost: round2(additionsExtCost),
              estimatedPeriodAdditionsCost: round2(estimatedPeriodAdditionsCost),
              laborCost: round2(totalLaborCost),
              expenseCost: round2(totalExpenseCost),
              expenseCount,
              totalPeriodCosts: round2(totalPeriodCosts),
              hoursWithKnownCost: round2(hoursWithKnownCost),
              hoursMissingCost: round2(hoursMissingCost),
            },
            profitability: {
              totalHours: round2(totalHours),
              billableHours: round2(billableHours),
              effectiveHourlyRate:
                totalHours > 0 ? round2(estimatedPeriodRevenue / totalHours) : undefined,
              netEffectiveHourlyRate:
                totalHours > 0 ? round2(netServiceRevenue / totalHours) : undefined,
              grossProfit: round2(grossProfit),
              grossMarginPercent: pct(grossProfit, estimatedPeriodRevenue),
              timeEntriesTruncated: timeEntriesRes.pagination.truncated,
            },
            byMember: [...byMember.entries()]
              .map(([identifier, s]) => ({
                identifier,
                hours: round2(s.hours),
                laborCost: round2(s.laborCost),
                entries: s.entries,
              }))
              .sort((a, b) => b.hours - a.hours),
            byWorkType: [...byWorkType.entries()]
              .map(([name, s]) => ({ name, hours: round2(s.hours), entries: s.entries }))
              .sort((a, b) => b.hours - a.hours),
          });
        },
        { includeStructuredContent: true }
      )
    );
  }

  // 3. Billing & Work-in-Progress (WIP) Summary
  if (shouldRegister('cw_billing_wip_summary')) {
    server.registerTool(
      'cw_billing_wip_summary',
      {
        title: 'Billing & Unbilled Work-in-Progress (WIP) Summary',
        description:
          'Pre-invoicing revenue audit: summarizes unbilled billable /time/entries, unbilled billable ' +
          '/expense/entries, /finance/accounting/unpostedinvoices, and /finance/accounting/unpostedexpenses.',
        inputSchema: {
          companyId: z.number().int().optional().describe('Optional numeric company ID filter.'),
          companyName: z.string().optional().describe('Optional company name substring filter.'),
          dateFrom: z.string().optional().describe('Optional start date filter (YYYY-MM-DD or ISO-8601).'),
          dateTo: z.string().optional().describe('Optional end date filter (YYYY-MM-DD or ISO-8601).'),
          includeUnpostedInvoices: z.boolean().optional().default(true),
          includeUnpostedExpenses: z.boolean().optional().default(true),
          maxPages: z.number().int().min(1).max(10).optional().default(5),
        },
        annotations: READ_ONLY_API_ANNOTATIONS,
        _meta: DASHBOARD_TOOL_META,
      },
      async (args) =>
        runSafeTool(
          async () => {
          const companyClauses: Array<string | undefined> = [];
          if (args.companyId !== undefined) companyClauses.push(cwEquals('company/id', args.companyId));
          if (args.companyName) companyClauses.push(cwLike('company/name', args.companyName));

          const [unbilledTime, unbilledExpenses, unpostedInvoices, unpostedExpenses] =
            await Promise.all([
              safeSection(async () => {
                const res = await client.getAll<Record<string, unknown>>({
                  path: '/time/entries',
                  conditions: joinConditions([
                    'invoice=null',
                    cwEquals('billableOption', 'Billable'),
                    ...companyClauses,
                    ...cwDateRange('timeStart', args.dateFrom, args.dateTo),
                  ]),
                  fields:
                    'id,company,member,chargeToId,chargeToType,timeStart,actualHours,hoursBilled,hourlyRate,extendedInvoiceAmount,status,agreement',
                  orderBy: 'timeStart desc',
                  pageSize: 250,
                  maxPages: args.maxPages,
                });

                let actualHours = 0;
                let hoursBilled = 0;
                let estimatedAmount = 0;
                const byCompany = new Map<string, { hours: number; amount: number; count: number }>();
                const byStatus = new Map<string, number>();

                for (const t of res.data) {
                  const ah = parseNumeric(t.actualHours) ?? 0;
                  const hb = parseNumeric(t.hoursBilled) ?? ah;
                  const hr = parseNumeric(t.hourlyRate) ?? 0;
                  const ext = parseNumeric(t.extendedInvoiceAmount) ?? hb * hr;

                  actualHours += ah;
                  hoursBilled += hb;
                  estimatedAmount += ext;

                  const comp = refName(t.company, '(Unknown)');
                  const cs = byCompany.get(comp) ?? { hours: 0, amount: 0, count: 0 };
                  cs.hours += ah;
                  cs.amount += ext;
                  cs.count += 1;
                  byCompany.set(comp, cs);

                  const st = typeof t.status === 'string' ? t.status : 'Unknown';
                  byStatus.set(st, (byStatus.get(st) ?? 0) + 1);
                }

                return {
                  entryCount: res.data.length,
                  totalActualHours: round2(actualHours),
                  totalHoursBilled: round2(hoursBilled),
                  estimatedAmount: round2(estimatedAmount),
                  truncated: res.pagination.truncated,
                  byStatus: [...byStatus.entries()].map(([status, count]) => ({ status, count })),
                  byCompany: [...byCompany.entries()]
                    .map(([company, s]) => ({
                      company,
                      hours: round2(s.hours),
                      estimatedAmount: round2(s.amount),
                      entries: s.count,
                    }))
                    .sort((a, b) => b.estimatedAmount - a.estimatedAmount)
                    .slice(0, 20),
                };
              }),
              safeSection(async () => {
                const res = await client.getAll<Record<string, unknown>>({
                  path: '/expense/entries',
                  conditions: joinConditions([
                    'invoice=null',
                    cwEquals('billableOption', 'Billable'),
                    ...companyClauses,
                    ...cwDateRange('date', args.dateFrom, args.dateTo),
                  ]),
                  fields: 'id,company,member,date,amount,billAmount,status,type',
                  orderBy: 'date desc',
                  pageSize: 250,
                  maxPages: args.maxPages,
                });

                let totalAmount = 0;
                let totalBillAmount = 0;
                for (const e of res.data) {
                  totalAmount += parseNumeric(e.amount) ?? 0;
                  totalBillAmount += parseNumeric(e.billAmount) ?? parseNumeric(e.amount) ?? 0;
                }
                return {
                  entryCount: res.data.length,
                  totalAmount: round2(totalAmount),
                  totalBillAmount: round2(totalBillAmount),
                  truncated: res.pagination.truncated,
                  sample: pruneResponseData(res.data.slice(0, 15)),
                };
              }),
              args.includeUnpostedInvoices
                ? safeSection(async () => {
                    const res = await client.getAll<Record<string, unknown>>({
                      path: '/finance/accounting/unpostedinvoices',
                      conditions: joinConditions([
                        ...companyClauses,
                        ...cwDateRange('invoiceDate', args.dateFrom, args.dateTo),
                      ]),
                      fields: 'id,invoiceNumber,company,invoiceDate,dueDate,invoiceType,subTotal,total,hasTime,hasExpenses,hasProducts',
                      orderBy: 'invoiceDate desc',
                      pageSize: 250,
                      maxPages: 3,
                    });
                    let total = 0;
                    for (const inv of res.data) total += parseNumeric(inv.total) ?? 0;
                    return {
                      count: res.data.length,
                      totalAmount: round2(total),
                      truncated: res.pagination.truncated,
                      items: pruneResponseData(res.data.slice(0, 25)),
                    };
                  })
                : Promise.resolve(undefined),
              args.includeUnpostedExpenses
                ? safeSection(async () => {
                    const res = await client.getAll<Record<string, unknown>>({
                      path: '/finance/accounting/unpostedexpenses',
                      conditions: joinConditions([
                        ...companyClauses,
                        ...cwDateRange('dateExpense', args.dateFrom, args.dateTo),
                      ]),
                      fields: 'id,company,member,dateExpense,expenseType,total,billableAmount,nonBillableAmount',
                      orderBy: 'dateExpense desc',
                      pageSize: 250,
                      maxPages: 3,
                    });
                    let total = 0;
                    for (const exp of res.data) total += parseNumeric(exp.total) ?? 0;
                    return {
                      count: res.data.length,
                      totalAmount: round2(total),
                      truncated: res.pagination.truncated,
                      items: pruneResponseData(res.data.slice(0, 25)),
                    };
                  })
                : Promise.resolve(undefined),
            ]);

          return pruneResponseData({
            _view: 'billing_wip',
            filters: {
              companyId: args.companyId,
              companyName: args.companyName,
              dateFrom: args.dateFrom,
              dateTo: args.dateTo,
            },
            unbilledBillableTime: unbilledTime,
            unbilledBillableExpenses: unbilledExpenses,
            ...(unpostedInvoices !== undefined ? { unpostedInvoices } : {}),
            ...(unpostedExpenses !== undefined ? { unpostedExpenses } : {}),
          });
        },
        { includeStructuredContent: true }
      )
    );
  }

  // 4. Team Schedule & Dispatch Availability
  if (shouldRegister('cw_team_availability')) {
    server.registerTool(
      'cw_team_availability',
      {
        title: 'Team Scheduling Capacity & Availability',
        description:
          'Dispatch bandwidth check: combines active /system/members (dailyCapacity) and /schedule/entries ' +
          'over a date range to show scheduled hours, remaining available hours, utilization %, and daily slots per member.',
        inputSchema: {
          dateFrom: z.string().describe('Start date inclusive (YYYY-MM-DD).'),
          dateTo: z.string().describe('End date inclusive (YYYY-MM-DD).'),
          departmentName: z.string().optional().describe('Optional filter by member defaultDepartment/name.'),
          memberSearch: z.string().optional().describe('Optional single member identifier or name to inspect.'),
          includeDone: z
            .boolean()
            .optional()
            .default(true)
            .describe('Include schedule entries marked doneFlag=true (default true).'),
          defaultDailyCapacity: z
            .number()
            .min(0)
            .max(24)
            .optional()
            .default(8)
            .describe('Fallback daily capacity hours if member.dailyCapacity is unset (default 8).'),
        },
        annotations: READ_ONLY_API_ANNOTATIONS,
        _meta: DASHBOARD_TOOL_META,
      },
      async (args) =>
        runSafeTool(
          async () => {
          let members: CachedMember[];
          if (args.memberSearch) {
            members = [await resolver.resolveMember({ memberSearch: args.memberSearch })];
          } else {
            const allActive = await resolver.getActiveMembers();
            const deptLower = args.departmentName?.trim().toLowerCase();
            members = allActive.filter((m) => {
              if (m.licenseClass === 'A') return false;
              if (deptLower && m.defaultDepartment?.name?.toLowerCase() !== deptLower) return false;
              return true;
            });
          }

          const safeDateFrom = normalizeIsoDateOnly(args.dateFrom);
          const safeDateTo = normalizeIsoDateOnly(args.dateTo);
          const schedClauses: Array<string | undefined> = [
            `dateEnd >= ${cwDate(safeDateFrom, false)}`,
            `dateStart <= ${cwDate(safeDateTo, true)}`,
          ];
          if (args.memberSearch && members[0]) {
            schedClauses.push(cwEquals('member/id', members[0].id));
          } else if (args.departmentName && members.length > 0 && members.length <= 50) {
            schedClauses.push(cwIn('member/id', members.map((m) => m.id)));
          }
          if (!args.includeDone) schedClauses.push(cwEquals('doneFlag', false));

          const entriesRes = await client.getAll<Record<string, unknown>>({
            path: '/schedule/entries',
            conditions: joinConditions(schedClauses),
            fields: 'id,objectId,name,member,dateStart,dateEnd,status,type,doneFlag',
            orderBy: 'dateStart asc',
            pageSize: 500,
            maxPages: 10,
          });

          const days = enumerateDays(safeDateFrom, safeDateTo);
          const dayBounds = days.map((day) => {
            const dStart = Date.parse(`${day}T00:00:00Z`);
            const dEnd = Date.parse(`${day}T23:59:59Z`);
            const dow = new Date(dStart).getUTCDay();
            return { day, dStart, dEnd, isWeekday: dow !== 0 && dow !== 6 };
          });
          const businessDays = countBusinessDays(safeDateFrom, safeDateTo);
          const winStartMs = Date.parse(`${safeDateFrom}T00:00:00Z`);
          const winEndMs = Date.parse(`${safeDateTo}T23:59:59Z`);

          // Pre-parse schedule entry timestamps ONCE (O(E) instead of O(M * D * E))
          const entriesByMemberId = new Map<number, Array<{ startMs: number; endMs: number }>>();
          for (const e of entriesRes.data) {
            const memObj = e.member as { id?: number } | undefined;
            if (typeof memObj?.id !== 'number') continue;
            if (typeof e.dateStart !== 'string' || typeof e.dateEnd !== 'string') continue;
            const startMs = Date.parse(e.dateStart);
            const endMs = Date.parse(e.dateEnd);
            if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) continue;
            const arr = entriesByMemberId.get(memObj.id);
            if (arr) arr.push({ startMs, endMs });
            else entriesByMemberId.set(memObj.id, [{ startMs, endMs }]);
          }

          const availability = members.map((m) => {
            const dailyCap =
              typeof m.dailyCapacity === 'number' && m.dailyCapacity > 0
                ? m.dailyCapacity
                : args.defaultDailyCapacity;
            const totalCapacityHours = round2(dailyCap * businessDays);
            const memEntries = entriesByMemberId.get(m.id) ?? [];

            let scheduledHours = 0;
            const byDay = dayBounds.map(({ day, dStart, dEnd, isWeekday }) => {
              let daySched = 0;
              let dayEntries = 0;
              for (const entry of memEntries) {
                const start = Math.max(entry.startMs, dStart);
                const end = Math.min(entry.endMs, dEnd);
                if (end > start) {
                  daySched += Math.min(24, (end - start) / 3_600_000);
                  dayEntries += 1;
                }
              }
              const dayCap = isWeekday ? dailyCap : 0;
              return {
                date: day,
                capacityHours: round2(dayCap),
                scheduledHours: round2(daySched),
                availableHours: round2(Math.max(0, dayCap - daySched)),
                entries: dayEntries,
              };
            });

            for (const entry of memEntries) {
              const start = Math.max(entry.startMs, winStartMs);
              const end = Math.min(entry.endMs, winEndMs);
              if (end > start) {
                scheduledHours += Math.min(24, (end - start) / 3_600_000);
              }
            }

            const availableHours = Math.max(0, totalCapacityHours - scheduledHours);
            return {
              id: m.id,
              identifier: m.identifier,
              name: `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim(),
              department: m.defaultDepartment?.name,
              dailyCapacity: dailyCap,
              totalCapacityHours,
              scheduledHours: round2(scheduledHours),
              availableHours: round2(availableHours),
              scheduledPercent: pct(scheduledHours, totalCapacityHours),
              overbooked: totalCapacityHours > 0 && scheduledHours > totalCapacityHours,
              scheduleEntryCount: memEntries.length,
              byDay,
            };
          });

          // Sort by most available capacity first for easy dispatch triage
          availability.sort((a, b) => (b.availableHours as number) - (a.availableHours as number));

          return pruneResponseData({
            _view: 'team_availability',
            dateRange: { dateFrom: safeDateFrom, dateTo: safeDateTo, businessDays },
            memberCount: availability.length,
            scheduleEntriesTruncated: entriesRes.pagination.truncated,
            members: availability,
          });
        },
        { includeStructuredContent: true }
      )
    );
  }

  // 5. Knowledge Base Search
  if (shouldRegister('cw_search_knowledge_base')) {
    server.registerTool(
      'cw_search_knowledge_base',
      {
        title: 'Search ConnectWise Knowledge Base',
        description:
          'Search internal ConnectWise PSA Knowledge Base articles (/service/knowledgeBaseArticles) ' +
          'by title, issue, resolution, board, or category.',
        inputSchema: {
          query: z
            .string()
            .optional()
            .describe('Substring match across article title, issue, and resolution.'),
          boardName: z.string().optional().describe('Optional service board name filter.'),
          categoryId: z.number().int().optional().describe('Optional KB categoryId filter.'),
          includeCategories: z
            .boolean()
            .optional()
            .default(false)
            .describe('Also return cached /service/knowledgeBaseCategories list (default false).'),
          orderBy: z.string().optional().default('dateCreated desc'),
          page: z.number().int().min(1).optional().default(1),
          pageSize: z.number().int().min(1).max(200).optional().default(20),
        },
        annotations: READ_ONLY_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          const clauses: Array<string | undefined> = [];
          if (args.query?.trim()) {
            const q = args.query.trim();
            clauses.push(`(${cwLike('title', q)} or ${cwLike('issue', q)} or ${cwLike('resolution', q)})`);
          }
          if (args.boardName) clauses.push(cwEquals('board/name', args.boardName));
          if (args.categoryId !== undefined) clauses.push(cwEquals('categoryId', args.categoryId));

          const [articles, categories] = await Promise.all([
            client.get({
              path: '/service/knowledgeBaseArticles',
              conditions: joinConditions(clauses),
              orderBy: args.orderBy,
              page: args.page,
              pageSize: args.pageSize,
            }),
            args.includeCategories
              ? safeSection(async () => {
                  const { value } = await client.getCached('lookup:kb:categories', async () => {
                    const r = await client.getAll({
                      path: '/service/knowledgeBaseCategories',
                      pageSize: 200,
                      maxPages: 3,
                    });
                    return pruneResponseData(r.data);
                  });
                  return value;
                })
              : Promise.resolve(undefined),
          ]);

          return {
            ...articles,
            data: pruneResponseData(articles.data),
            ...(categories !== undefined ? { categories } : {}),
          };
        })
    );
  }

  // 6. Documents List & Safe Text Preview
  if (shouldRegister('cw_list_documents')) {
    server.registerTool(
      'cw_list_documents',
      {
        title: 'List ConnectWise Documents & Preview Text Attachments',
        description:
          'List /system/documents attached to a Ticket, Project, Company, Contact, Agreement, Opportunity, ' +
          'SalesOrder, PurchaseOrder, or Configuration. Optionally pass documentId + previewText=true to ' +
          'safely read bounded UTF-8 text attachments (.txt, .md, .csv, .json, .log, etc.). Binary files are safely refused.',
        inputSchema: {
          recordType: z
            .string()
            .optional()
            .describe(
              'Parent record type (e.g. "Ticket", "Project", "Company", "Contact", "Agreement", "Opportunity", "SalesOrder", "PurchaseOrder", "Configuration").'
            ),
          recordId: z.number().int().positive().optional().describe('Numeric ID of the parent record.'),
          documentId: z
            .number()
            .int()
            .positive()
            .optional()
            .describe('Specific document ID to inspect (and optionally preview text when previewText=true).'),
          previewText: z
            .boolean()
            .optional()
            .default(false)
            .describe('When documentId is given, read up to 64 KB of plain-text content (default false).'),
          titleSearch: z.string().optional().describe('Optional title/fileName substring filter when listing.'),
          page: z.number().int().min(1).optional().default(1),
          pageSize: z.number().int().min(1).max(200).optional().default(25),
        },
        annotations: READ_ONLY_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          if (args.documentId !== undefined) {
            const docRes = await client.get<Record<string, unknown>>({
              path: '/system/documents/{id}',
              pathParams: { id: args.documentId },
            });
            const doc = pruneResponseData(docRes.data);

            if (!args.previewText) {
              return { document: doc };
            }

            const fileName = typeof doc.fileName === 'string' ? doc.fileName : undefined;
            const title = typeof doc.title === 'string' ? doc.title : undefined;
            if (isSensitiveDocumentFilename(fileName) || isSensitiveDocumentFilename(title)) {
              return {
                document: doc,
                textPreview: {
                  skipped: true,
                  reason: `File "${fileName ?? title ?? 'unknown'}" matches a sensitive credential/key filename pattern and is blocked from text preview.`,
                },
              };
            }
            const ext = fileExtension(fileName);
            const isImage = doc.imageFlag === true;
            if (isImage || !ext || !TEXT_EXTENSIONS.has(ext)) {
              return {
                document: doc,
                textPreview: {
                  skipped: true,
                  reason: `File "${fileName ?? 'unknown'}" (${ext || 'no extension / binary'}) is not an allowlisted plain-text file type.`,
                },
              };
            }

            const preview = await client.getDocumentTextPreview(args.documentId, 65_536);
            return {
              document: doc,
              textPreview: preview,
            };
          }

          if (!args.recordType || args.recordId === undefined) {
            throw new Error(
              'Provide either (recordType + recordId) to list attached documents, or documentId to inspect a specific document.'
            );
          }

          const clauses: Array<string | undefined> = [];
          if (args.titleSearch) {
            clauses.push(`(${cwLike('title', args.titleSearch)} or ${cwLike('fileName', args.titleSearch)})`);
          }

          const res = await client.get({
            path: '/system/documents',
            extraQueryParams: {
              recordType: args.recordType,
              recordId: args.recordId,
            },
            conditions: joinConditions(clauses),
            orderBy: 'createdOnDate desc',
            page: args.page,
            pageSize: args.pageSize,
          });
          return { ...res, data: pruneResponseData(res.data) };
        })
    );
  }

  // 7. Procurement & Hardware Order Tracker
  if (shouldRegister('cw_procurement_tracker')) {
    server.registerTool(
      'cw_procurement_tracker',
      {
        title: 'Track ConnectWise Orders, Purchase Orders & Hardware Products',
        description:
          'Tracks sales orders (/sales/orders), purchase orders (/procurement/purchaseorders), and ' +
          'product items (/procurement/products + /pickingShippingDetails) to spot open hardware orders, ' +
          'items needing purchase, or backordered shipments for a company, project, or ticket.',
        inputSchema: {
          view: z
            .enum(['overview', 'orders', 'purchase_orders', 'products'])
            .optional()
            .default('overview')
            .describe('Which view to fetch (default "overview" combines open orders, POs, and products).'),
          companyName: z.string().optional().describe('Company name substring filter.'),
          companyId: z.number().int().optional().describe('Numeric company ID filter.'),
          projectId: z.number().int().optional().describe('Numeric project ID filter (products).'),
          ticketId: z.number().int().optional().describe('Numeric ticket ID filter (products).'),
          productId: z
            .number()
            .int()
            .positive()
            .optional()
            .describe('If provided, fetches /procurement/products/{id} plus /pickingShippingDetails.'),
          onlyOpenOrPending: z
            .boolean()
            .optional()
            .default(true)
            .describe('Filter to open POs / non-cancelled products needing purchase or fulfillment (default true).'),
          page: z.number().int().min(1).optional().default(1),
          pageSize: z.number().int().min(1).max(200).optional().default(25),
        },
        annotations: READ_ONLY_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          if (args.productId !== undefined) {
            const [product, shipping] = await Promise.all([
              client.get({
                path: '/procurement/products/{id}',
                pathParams: { id: args.productId },
              }),
              safeSection(() =>
                client.get({
                  path: '/procurement/products/{parentId}/pickingShippingDetails',
                  pathParams: { parentId: args.productId! },
                  pageSize: 100,
                })
              ),
            ]);
            return {
              product: pruneResponseData(product.data),
              pickingShippingDetails:
                shipping && 'data' in shipping
                  ? { ...shipping, data: pruneResponseData(shipping.data) }
                  : shipping,
            };
          }

          const fetchOrders = () =>
            safeSection(async () => {
              const clauses: Array<string | undefined> = [];
              if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
              if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
              const res = await client.get({
                path: '/sales/orders',
                conditions: joinConditions(clauses),
                fields:
                  'id,company,contact,status,opportunity,orderDate,dueDate,poNumber,salesRep,description,subTotal,total,_info',
                orderBy: 'orderDate desc',
                page: args.page,
                pageSize: args.pageSize,
              });
              return { ...res, data: pruneResponseData(res.data) };
            });

          const fetchPOs = () =>
            safeSection(async () => {
              const clauses: Array<string | undefined> = [];
              if (args.companyId !== undefined) clauses.push(cwEquals('customerCompany/id', args.companyId));
              if (args.companyName) clauses.push(cwLike('customerCompany/name', args.companyName));
              if (args.onlyOpenOrPending) clauses.push(cwEquals('closedFlag', false));
              const res = await client.get({
                path: '/procurement/purchaseorders',
                conditions: joinConditions(clauses),
                fields:
                  'id,poNumber,status,closedFlag,poDate,shipmentDate,trackingNumber,vendorCompany,vendorOrderNumber,customerCompany,subTotal,total,internalNotes',
                orderBy: 'poDate desc',
                page: args.page,
                pageSize: args.pageSize,
              });
              return { ...res, data: pruneResponseData(res.data) };
            });

          const fetchProducts = () =>
            safeSection(async () => {
              const clauses: Array<string | undefined> = [];
              if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
              if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
              if (args.projectId !== undefined) clauses.push(cwEquals('project/id', args.projectId));
              if (args.ticketId !== undefined) clauses.push(cwEquals('ticket/id', args.ticketId));
              if (args.onlyOpenOrPending) {
                clauses.push(cwEquals('cancelledFlag', false));
                if (args.projectId === undefined && args.ticketId === undefined) {
                  clauses.push('(needToPurchaseFlag=true or needToOrderQuantity > 0)');
                }
              }
              const res = await client.get({
                path: '/procurement/products',
                conditions: joinConditions(clauses),
                fields:
                  'id,catalogItem,description,company,ticket,project,salesOrder,vendor,vendorSku,quantity,needToPurchaseFlag,needToOrderQuantity,price,cost,extPrice,extCost,cancelledFlag,serialNumbers',
                orderBy: 'id desc',
                page: args.page,
                pageSize: args.pageSize,
              });
              return { ...res, data: pruneResponseData(res.data) };
            });

          if (args.view === 'orders') return fetchOrders();
          if (args.view === 'purchase_orders') return fetchPOs();
          if (args.view === 'products') return fetchProducts();

          const [orders, purchaseOrders, products] = await Promise.all([
            fetchOrders(),
            fetchPOs(),
            fetchProducts(),
          ]);
          return { orders, purchaseOrders, products };
        })
    );
  }

  // 8. Workflow Rules Inspector
  if (shouldRegister('cw_inspect_workflows')) {
    server.registerTool(
      'cw_inspect_workflows',
      {
        title: 'Inspect ConnectWise Automation Workflows',
        description:
          'Browse active /system/workflows rules or pass workflowId to inspect its full /events ' +
          '(trigger conditions) and /actions (emails, status changes, escalations, scripts) in one call.',
        inputSchema: {
          workflowId: z
            .number()
            .int()
            .positive()
            .optional()
            .describe('If provided, fetches full workflow details, all events, and all actions per event.'),
          nameSearch: z.string().optional().describe('Substring search against workflow name.'),
          tableType: z
            .string()
            .optional()
            .describe('Filter by tableType/name (e.g. "Service", "Project", "Company", "Agreement", "Opportunity", "Invoice").'),
          boardName: z.string().optional().describe('Filter by board/name.'),
          includeInactive: z
            .boolean()
            .optional()
            .default(false)
            .describe('Include inactive workflows (default false).'),
          page: z.number().int().min(1).optional().default(1),
          pageSize: z.number().int().min(1).max(200).optional().default(25),
        },
        annotations: READ_ONLY_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          if (args.workflowId !== undefined) {
            const wid = args.workflowId;
            const [workflowRes, eventsRes] = await Promise.all([
              client.get<Record<string, unknown>>({
                path: '/system/workflows/{id}',
                pathParams: { id: wid },
              }),
              client.getAll<Record<string, unknown>>({
                path: '/system/workflows/{parentId}/events',
                pathParams: { parentId: wid },
                pageSize: 100,
                maxPages: 3,
              }),
            ]);

            // Fetch actions for up to 15 events in parallel
            const eventsWithActions = await Promise.all(
              eventsRes.data.slice(0, 15).map(async (ev) => {
                const evId = typeof ev.id === 'number' ? ev.id : undefined;
                if (evId === undefined) return pruneResponseData(ev);
                const actions = await safeSection(async () => {
                  const r = await client.getAll<Record<string, unknown>>({
                    path: '/system/workflows/{grandparentId}/events/{parentId}/actions',
                    pathParams: { grandparentId: wid, parentId: evId },
                    pageSize: 100,
                    maxPages: 2,
                  });
                  return pruneResponseData(r.data);
                });
                return {
                  ...pruneResponseData(ev),
                  actions,
                };
              })
            );

            return {
              workflow: pruneResponseData(workflowRes.data),
              eventCount: eventsRes.data.length,
              events: eventsWithActions,
            };
          }

          const clauses: Array<string | undefined> = [];
          if (args.nameSearch) clauses.push(cwLike('name', args.nameSearch));
          if (args.tableType) clauses.push(cwLike('tableType/name', args.tableType));
          if (args.boardName) clauses.push(cwEquals('board/name', args.boardName));
          if (!args.includeInactive) clauses.push(cwEquals('activateFlag', true));

          const res = await client.get({
            path: '/system/workflows',
            conditions: joinConditions(clauses),
            orderBy: 'name asc',
            page: args.page,
            pageSize: args.pageSize,
          });
          return { ...res, data: pruneResponseData(res.data) };
        })
    );
  }
}
