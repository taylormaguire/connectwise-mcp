import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import { cwDateRange, cwEquals, cwLike, joinConditions } from '../api/conditions.js';
import { pruneResponseData } from '../api/prune.js';
import type { CachedMember, ConnectWiseEntityResolver } from '../api/resolver.js';
import {
  DASHBOARD_TOOL_META,
  READ_ONLY_API_ANNOTATIONS,
  runSafeTool,
} from './helpers.js';

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function pct(numerator: number, denominator: number): number | undefined {
  if (!Number.isFinite(denominator) || denominator <= 0) return undefined;
  return round2((numerator / denominator) * 100);
}

/**
 * Counts Monday–Friday weekdays inclusive between two YYYY-MM-DD / ISO date strings.
 */
export function countBusinessDays(dateFrom: string, dateTo: string): number {
  const startStr = dateFrom.trim().slice(0, 10);
  const endStr = dateTo.trim().slice(0, 10);
  const start = new Date(`${startStr}T00:00:00Z`);
  const end = new Date(`${endStr}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
    return 0;
  }

  let count = 0;
  const cursor = new Date(start.getTime());
  while (cursor <= end) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) count += 1;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return count;
}

function refName(obj: unknown, fallback = 'Unassigned'): string {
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

function safeIsoTimestamp(obj: Record<string, unknown>, field: string): string | undefined {
  const direct = obj[field];
  if (typeof direct === 'string' && direct.trim()) return direct;
  const info = obj._info;
  if (info && typeof info === 'object') {
    const nested = (info as Record<string, unknown>)[field];
    if (typeof nested === 'string' && nested.trim()) return nested;
  }
  return undefined;
}

function sortCounts(map: Map<string, number>): Array<{ name: string; count: number }> {
  return [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function sortHours(
  map: Map<string, { actualHours: number; billableHours: number; entryCount: number }>
): Array<{ name: string; actualHours: number; billableHours: number; entryCount: number }> {
  return [...map.entries()]
    .map(([name, stats]) => ({
      name,
      actualHours: round2(stats.actualHours),
      billableHours: round2(stats.billableHours),
      entryCount: stats.entryCount,
    }))
    .sort((a, b) => b.actualHours - a.actualHours || a.name.localeCompare(b.name));
}

async function safeSection<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn();
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export function registerAnalyticsTools(
  server: McpServer,
  client: ConnectWiseReadOnlyClient,
  resolver: ConnectWiseEntityResolver
): void {
  // 1. Member / Team Time & Utilization Summary
  server.registerTool(
    'cw_member_time_summary',
    {
      title: 'Member or Team Time & Utilization Summary',
      description:
        'Auto-paginates /time/entries and /time/sheets over a date range for a specific member ' +
        '(or the whole team if no member is passed) and computes exact billable/non-billable/no-charge ' +
        'hours, utilization % vs dailyCapacity, and breakdowns by member, company, workType, chargeToType, and day.',
      inputSchema: {
        dateFrom: z.string().describe('Start date inclusive (YYYY-MM-DD or ISO-8601).'),
        dateTo: z.string().describe('End date inclusive (YYYY-MM-DD or ISO-8601).'),
        memberIdentifier: z.string().optional().describe('Member identifier (supports fuzzy resolution via memberSearch too).'),
        memberId: z.number().int().optional().describe('Numeric member ID.'),
        memberSearch: z.string().optional().describe('Member name, identifier, or email fragment to resolve.'),
        companyName: z.string().optional().describe('Optional filter to a single company name substring.'),
        includeTimesheets: z
          .boolean()
          .optional()
          .default(true)
          .describe('Also include overlapping timesheets for the period (default true).'),
        maxPages: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .default(10)
          .describe('Max pages of time entries to auto-paginate (default 10, 250/page).'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(async () => {
        let targetMember: CachedMember | undefined;
        if (args.memberId !== undefined || args.memberIdentifier || args.memberSearch) {
          targetMember = await resolver.resolveMember({
            memberId: args.memberId,
            memberIdentifier: args.memberIdentifier,
            memberSearch: args.memberSearch,
          });
        }

        const activeMembers = await resolver.getActiveMembers().catch(() => [] as CachedMember[]);
        const memberCapacityByIdent = new Map<string, CachedMember>();
        for (const m of activeMembers) {
          memberCapacityByIdent.set(m.identifier.toLowerCase(), m);
        }

        const timeClauses: Array<string | undefined> = [
          ...cwDateRange('timeStart', args.dateFrom, args.dateTo),
        ];
        if (targetMember) timeClauses.push(cwEquals('member/id', targetMember.id));
        if (args.companyName) timeClauses.push(cwLike('company/name', args.companyName));

        const entriesPromise = client.getAll<Record<string, unknown>>({
          path: '/time/entries',
          conditions: joinConditions(timeClauses),
          fields: [
            'id',
            'member',
            'company',
            'chargeToId',
            'chargeToType',
            'workType',
            'workRole',
            'timeStart',
            'actualHours',
            'hoursDeduct',
            'hoursBilled',
            'billableOption',
            'status',
            'timeSheet',
          ].join(','),
          orderBy: 'timeStart asc',
          pageSize: 250,
          maxPages: args.maxPages,
          maxItems: 5000,
        });

        const sheetsPromise = args.includeTimesheets
          ? safeSection(async () => {
              const sheetClauses: Array<string | undefined> = [
                ...cwDateRange('dateEnd', args.dateFrom, undefined),
                ...cwDateRange('dateStart', undefined, args.dateTo),
              ];
              if (targetMember) sheetClauses.push(cwEquals('member/id', targetMember.id));
              const res = await client.getAll<Record<string, unknown>>({
                path: '/time/sheets',
                conditions: joinConditions(sheetClauses),
                fields: 'id,member,year,period,dateStart,dateEnd,status,hours,deadline',
                orderBy: 'dateStart desc',
                pageSize: 500,
                maxPages: 4,
              });
              return pruneResponseData(res.data);
            })
          : Promise.resolve(undefined);

        const [entriesRes, timesheets] = await Promise.all([entriesPromise, sheetsPromise]);

        const businessDays = countBusinessDays(args.dateFrom, args.dateTo);

        let totalActualHours = 0;
        let totalHoursDeduct = 0;
        let totalHoursBilled = 0;
        let billableHours = 0;
        let doNotBillHours = 0;
        let noChargeHours = 0;
        let otherBillableHours = 0;

        const byMemberMap = new Map<
          string,
          { actualHours: number; billableHours: number; hoursBilled: number; entryCount: number }
        >();
        const byCompanyMap = new Map<
          string,
          { actualHours: number; billableHours: number; entryCount: number }
        >();
        const byWorkTypeMap = new Map<
          string,
          { actualHours: number; billableHours: number; entryCount: number }
        >();
        const byChargeTypeMap = new Map<
          string,
          { actualHours: number; billableHours: number; entryCount: number }
        >();
        const byDayMap = new Map<
          string,
          { actualHours: number; billableHours: number; entryCount: number }
        >();

        for (const entry of entriesRes.data) {
          const actual = typeof entry.actualHours === 'number' ? entry.actualHours : 0;
          const deduct = typeof entry.hoursDeduct === 'number' ? entry.hoursDeduct : 0;
          const billed = typeof entry.hoursBilled === 'number' ? entry.hoursBilled : 0;
          const billOpt = typeof entry.billableOption === 'string' ? entry.billableOption : 'Unknown';
          const isBillable = billOpt === 'Billable';

          totalActualHours += actual;
          totalHoursDeduct += deduct;
          totalHoursBilled += billed;

          if (billOpt === 'Billable') billableHours += actual;
          else if (billOpt === 'DoNotBill') doNotBillHours += actual;
          else if (billOpt === 'NoCharge') noChargeHours += actual;
          else otherBillableHours += actual;

          const memKey = refIdentifier(entry.member, 'unknown');
          const memStat = byMemberMap.get(memKey) ?? {
            actualHours: 0,
            billableHours: 0,
            hoursBilled: 0,
            entryCount: 0,
          };
          memStat.actualHours += actual;
          memStat.billableHours += isBillable ? actual : 0;
          memStat.hoursBilled += billed;
          memStat.entryCount += 1;
          byMemberMap.set(memKey, memStat);

          const compKey = refName(entry.company, '(Internal / None)');
          const compStat = byCompanyMap.get(compKey) ?? {
            actualHours: 0,
            billableHours: 0,
            entryCount: 0,
          };
          compStat.actualHours += actual;
          compStat.billableHours += isBillable ? actual : 0;
          compStat.entryCount += 1;
          byCompanyMap.set(compKey, compStat);

          const wtKey = refName(entry.workType, '(Unspecified)');
          const wtStat = byWorkTypeMap.get(wtKey) ?? {
            actualHours: 0,
            billableHours: 0,
            entryCount: 0,
          };
          wtStat.actualHours += actual;
          wtStat.billableHours += isBillable ? actual : 0;
          wtStat.entryCount += 1;
          byWorkTypeMap.set(wtKey, wtStat);

          const ctKey =
            typeof entry.chargeToType === 'string' && entry.chargeToType
              ? entry.chargeToType
              : 'Other';
          const ctStat = byChargeTypeMap.get(ctKey) ?? {
            actualHours: 0,
            billableHours: 0,
            entryCount: 0,
          };
          ctStat.actualHours += actual;
          ctStat.billableHours += isBillable ? actual : 0;
          ctStat.entryCount += 1;
          byChargeTypeMap.set(ctKey, ctStat);

          const dayKey =
            typeof entry.timeStart === 'string' && entry.timeStart.length >= 10
              ? entry.timeStart.slice(0, 10)
              : 'unknown';
          const dayStat = byDayMap.get(dayKey) ?? {
            actualHours: 0,
            billableHours: 0,
            entryCount: 0,
          };
          dayStat.actualHours += actual;
          dayStat.billableHours += isBillable ? actual : 0;
          dayStat.entryCount += 1;
          byDayMap.set(dayKey, dayStat);
        }

        const expectedCapacityHours =
          targetMember?.dailyCapacity && businessDays > 0
            ? round2(targetMember.dailyCapacity * businessDays)
            : undefined;

        const byMember = [...byMemberMap.entries()]
          .map(([identifier, stats]) => {
            const memberMeta = memberCapacityByIdent.get(identifier.toLowerCase());
            const cap =
              memberMeta?.dailyCapacity && businessDays > 0
                ? round2(memberMeta.dailyCapacity * businessDays)
                : undefined;
            return {
              identifier,
              name: memberMeta
                ? `${memberMeta.firstName ?? ''} ${memberMeta.lastName ?? ''}`.trim()
                : undefined,
              actualHours: round2(stats.actualHours),
              billableHours: round2(stats.billableHours),
              hoursBilled: round2(stats.hoursBilled),
              billablePercent: pct(stats.billableHours, stats.actualHours),
              expectedCapacityHours: cap,
              utilizationPercent: cap ? pct(stats.actualHours, cap) : undefined,
              billableUtilizationPercent: cap ? pct(stats.billableHours, cap) : undefined,
              entryCount: stats.entryCount,
            };
          })
          .sort((a, b) => b.actualHours - a.actualHours);

        const byDay = [...byDayMap.entries()]
          .map(([date, stats]) => ({
            date,
            actualHours: round2(stats.actualHours),
            billableHours: round2(stats.billableHours),
            entryCount: stats.entryCount,
          }))
          .sort((a, b) => a.date.localeCompare(b.date));

        return pruneResponseData({
          _view: 'member_time_summary',
          scope: targetMember
            ? {
                type: 'member',
                id: targetMember.id,
                identifier: targetMember.identifier,
                name: `${targetMember.firstName ?? ''} ${targetMember.lastName ?? ''}`.trim(),
                dailyCapacity: targetMember.dailyCapacity,
              }
            : { type: 'team' },
          dateRange: { dateFrom: args.dateFrom, dateTo: args.dateTo, businessDays },
          totals: {
            entryCount: entriesRes.data.length,
            actualHours: round2(totalActualHours),
            hoursDeduct: round2(totalHoursDeduct),
            hoursBilled: round2(totalHoursBilled),
            billableHours: round2(billableHours),
            doNotBillHours: round2(doNotBillHours),
            noChargeHours: round2(noChargeHours),
            otherBillableOptionHours: round2(otherBillableHours),
            billablePercent: pct(billableHours, totalActualHours),
            expectedCapacityHours,
            utilizationPercent: expectedCapacityHours
              ? pct(totalActualHours, expectedCapacityHours)
              : undefined,
            billableUtilizationPercent: expectedCapacityHours
              ? pct(billableHours, expectedCapacityHours)
              : undefined,
          },
          pagination: entriesRes.pagination,
          byMember,
          byCompany: sortHours(byCompanyMap).slice(0, 20),
          byWorkType: sortHours(byWorkTypeMap),
          byChargeToType: sortHours(byChargeTypeMap),
          byDay,
          ...(timesheets !== undefined ? { timesheets } : {}),
        });
      }, { includeStructuredContent: true })
  );

  // 2. Timesheet Compliance Audit
  server.registerTool(
    'cw_timesheet_audit',
    {
      title: 'Audit ConnectWise Timesheets Across Team',
      description:
        'Scans /time/sheets and active /system/members for a date range or year/period to surface ' +
        'missing timesheets (members required to submit who have no sheet), open sheets, rejected sheets, ' +
        'pending approvals, and timesheets below an expected hour threshold.',
      inputSchema: {
        dateFrom: z.string().optional().describe('Start of period (YYYY-MM-DD or ISO-8601).'),
        dateTo: z.string().optional().describe('End of period (YYYY-MM-DD or ISO-8601).'),
        year: z.number().int().optional().describe('Timesheet year (e.g. 2026).'),
        period: z.number().int().optional().describe('Timesheet period number.'),
        minExpectedHours: z
          .number()
          .min(0)
          .optional()
          .describe('Optional hour threshold to flag under-reported timesheets (e.g. 40).'),
        departmentName: z
          .string()
          .optional()
          .describe('Filter audited active members to a specific defaultDepartment/name.'),
        includeAllSheets: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include the complete list of matched timesheets in addition to flagged buckets (default false).'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(async () => {
        const sheetClauses: Array<string | undefined> = [];
        if (args.year !== undefined) sheetClauses.push(cwEquals('year', args.year));
        if (args.period !== undefined) sheetClauses.push(cwEquals('period', args.period));
        if (args.dateFrom) sheetClauses.push(...cwDateRange('dateEnd', args.dateFrom, undefined));
        if (args.dateTo) sheetClauses.push(...cwDateRange('dateStart', undefined, args.dateTo));

        if (sheetClauses.length === 0) {
          throw new Error('Provide at least one filter: dateFrom/dateTo or year/period.');
        }

        const [members, sheetsRes] = await Promise.all([
          resolver.getActiveMembers(),
          client.getAll<Record<string, unknown>>({
            path: '/time/sheets',
            conditions: joinConditions(sheetClauses),
            fields: 'id,member,year,period,dateStart,dateEnd,status,hours,deadline',
            orderBy: 'dateStart desc',
            pageSize: 500,
            maxPages: 10,
          }),
        ]);

        const deptFilter = args.departmentName?.trim().toLowerCase();
        const eligibleMembers = members.filter((m) => {
          if (m.licenseClass === 'A') return false; // Exclude API-only members
          if (deptFilter && m.defaultDepartment?.name?.toLowerCase() !== deptFilter) return false;
          return true;
        });
        const eligibleIdSet = new Set(eligibleMembers.map((m) => m.id));

        const sheets = deptFilter
          ? sheetsRes.data.filter((s) => {
              const memObj = s.member as { id?: number } | undefined;
              return memObj?.id !== undefined && eligibleIdSet.has(memObj.id);
            })
          : sheetsRes.data;

        const memberIdsWithSheet = new Set<number>();
        const statusCounts = new Map<string, number>();
        const rejected: Array<Record<string, unknown>> = [];
        const stillOpen: Array<Record<string, unknown>> = [];
        const pendingApproval: Array<Record<string, unknown>> = [];
        const underExpectedHours: Array<Record<string, unknown>> = [];
        let totalHours = 0;

        for (const sheet of sheets) {
          const mem = sheet.member as { id?: number; identifier?: string; name?: string } | undefined;
          if (typeof mem?.id === 'number') memberIdsWithSheet.add(mem.id);

          const status = typeof sheet.status === 'string' ? sheet.status : 'Unknown';
          statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);

          const hours = typeof sheet.hours === 'number' ? sheet.hours : 0;
          totalHours += hours;

          const compact = pruneResponseData({
            id: sheet.id,
            member: mem,
            year: sheet.year,
            period: sheet.period,
            dateStart: sheet.dateStart,
            dateEnd: sheet.dateEnd,
            status,
            hours: round2(hours),
            deadline: sheet.deadline,
          });

          if (status === 'Rejected' || status === 'RejectBySecondTier') {
            rejected.push(compact);
          } else if (status === 'Open') {
            stillOpen.push(compact);
          } else if (
            status === 'PendingApproval' ||
            status === 'PendingProjectApproval' ||
            status === 'ErrorsCorrected'
          ) {
            pendingApproval.push(compact);
          }

          if (args.minExpectedHours !== undefined && hours < args.minExpectedHours) {
            underExpectedHours.push({
              ...compact,
              hoursShort: round2(args.minExpectedHours - hours),
            });
          }
        }

        const missingTimesheets = eligibleMembers
          .filter((m) => m.requireTimeSheetEntryFlag && !memberIdsWithSheet.has(m.id))
          .map((m) =>
            pruneResponseData({
              id: m.id,
              identifier: m.identifier,
              name: `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim(),
              department: m.defaultDepartment?.name,
              dailyCapacity: m.dailyCapacity,
            })
          );

        return {
          _view: 'timesheet_audit',
          filter: pruneResponseData({
            dateFrom: args.dateFrom,
            dateTo: args.dateTo,
            year: args.year,
            period: args.period,
            departmentName: args.departmentName,
            minExpectedHours: args.minExpectedHours,
          }),
          summary: {
            totalSheets: sheets.length,
            totalHours: round2(totalHours),
            byStatus: sortCounts(statusCounts),
            missingTimesheetCount: missingTimesheets.length,
            rejectedCount: rejected.length,
            openCount: stillOpen.length,
            pendingApprovalCount: pendingApproval.length,
            ...(args.minExpectedHours !== undefined
              ? { underExpectedHoursCount: underExpectedHours.length }
              : {}),
            truncated: sheetsRes.pagination.truncated,
          },
          missingTimesheets,
          rejected,
          stillOpen,
          pendingApproval,
          ...(args.minExpectedHours !== undefined ? { underExpectedHours } : {}),
          ...(args.includeAllSheets ? { allSheets: pruneResponseData(sheets) } : {}),
        };
      }, { includeStructuredContent: true })
  );

  // 3. Company 360° Overview
  server.registerTool(
    'cw_company_overview',
    {
      title: 'Company 360° Overview',
      description:
        'One-call 360° client view combining company profile, active agreements (with recurring total), ' +
        'open service ticket count & recent tickets, active projects, primary contacts, recent/unpaid invoices, ' +
        'and active configuration count. Supports fuzzy companyName or exact companyId.',
      inputSchema: {
        companyId: z.number().int().positive().optional().describe('Numeric company ID.'),
        companyName: z
          .string()
          .optional()
          .describe('Company name (exact or partial — auto-resolved if unique).'),
        recentTicketLimit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .default(15)
          .describe('Number of recent open service tickets to include (default 15).'),
        includeInvoices: z
          .boolean()
          .optional()
          .default(true)
          .describe('Include recent & unpaid invoices summary (default true).'),
        includeConfigurationsCount: z
          .boolean()
          .optional()
          .default(true)
          .describe('Include active configurations/assets count (default true).'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(async () => {
        const cid =
          args.companyId !== undefined
            ? args.companyId
            : (await resolver.resolveCompany({ companyName: args.companyName })).id;

        const [
          company,
          agreements,
          openTicketCount,
          recentOpenTickets,
          activeProjects,
          contacts,
          invoices,
          activeConfigurationsCount,
        ] = await Promise.all([
          safeSection(async () => {
            const r = await client.get<Record<string, unknown>>({
              path: '/company/companies/{id}',
              pathParams: { id: cid },
              fields:
                'id,identifier,name,status,types,phoneNumber,website,addressLine1,city,state,zip,country,territory,market,accountNumber,defaultContact,territoryManager,dateAcquired,numberOfEmployees,billingTerms,_info',
            });
            return pruneResponseData(r.data);
          }),
          safeSection(async () => {
            const r = await client.getAll<Record<string, unknown>>({
              path: '/finance/agreements',
              conditions: joinConditions([
                cwEquals('company/id', cid),
                cwEquals('cancelledFlag', false),
              ]),
              fields:
                'id,name,type,startDate,endDate,noEndingDateFlag,billAmount,billingCycle,invoicingCycle,sla,coverAgreementTime,coverAgreementProduct,coverAgreementExpense',
              orderBy: 'name asc',
              pageSize: 100,
              maxPages: 3,
            });

            // Fetch active additions (bounded up to 15 agreements) so agreements with $0 header billAmount show true MRR
            const enriched = await Promise.all(
              r.data.map(async (ag, idx) => {
                const baseBill = typeof ag.billAmount === 'number' ? ag.billAmount : 0;
                let additionsPrice = 0;
                let activeAdditionsCount: number | undefined;
                const agId = typeof ag.id === 'number' ? ag.id : undefined;
                if (agId !== undefined && idx < 15) {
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
                    activeAdditionsCount = addRes.data.length;
                    for (const item of addRes.data) {
                      if (item.billCustomer !== 'DoNotBill' && typeof item.extPrice === 'number') {
                        additionsPrice += item.extPrice;
                      }
                    }
                  } catch {
                    // Ignore if security role restricts additions
                  }
                }
                const totalMonthlyRecurring = round2(baseBill + additionsPrice);
                return {
                  ...ag,
                  billAmount: baseBill,
                  additionsMonthlyPrice: round2(additionsPrice),
                  ...(activeAdditionsCount !== undefined ? { activeAdditionsCount } : {}),
                  totalMonthlyRecurring,
                };
              })
            );

            let totalBillAmount = 0;
            let totalAdditionsPrice = 0;
            for (const ag of enriched) {
              if (typeof ag.billAmount === 'number') totalBillAmount += ag.billAmount;
              totalAdditionsPrice += ag.additionsMonthlyPrice;
            }
            return {
              count: enriched.length,
              totalBillAmount: round2(totalBillAmount),
              totalAdditionsPrice: round2(totalAdditionsPrice),
              totalMonthlyRecurringRevenue: round2(totalBillAmount + totalAdditionsPrice),
              items: pruneResponseData(enriched),
            };
          }),
          safeSection(async () => {
            const r = await client.count({
              path: '/service/tickets',
              conditions: joinConditions([cwEquals('company/id', cid), cwEquals('closedFlag', false)]),
            });
            return r.count;
          }),
          safeSection(async () => {
            const r = await client.get<Array<Record<string, unknown>>>({
              path: '/service/tickets',
              conditions: joinConditions([cwEquals('company/id', cid), cwEquals('closedFlag', false)]),
              fields:
                'id,summary,board,status,priority,owner,resources,contactName,actualHours,budgetHours,slaStatus,isInSla,_info',
              orderBy: 'id desc',
              pageSize: args.recentTicketLimit,
            });
            return pruneResponseData(r.data);
          }),
          safeSection(async () => {
            const r = await client.getAll<Record<string, unknown>>({
              path: '/project/projects',
              conditions: joinConditions([cwEquals('company/id', cid), cwEquals('closedFlag', false)]),
              fields:
                'id,name,board,status,manager,percentComplete,estimatedStart,estimatedEnd,budgetHours,actualHours',
              orderBy: 'id desc',
              pageSize: 50,
              maxPages: 2,
            });
            return {
              count: r.data.length,
              items: pruneResponseData(r.data),
            };
          }),
          safeSection(async () => {
            const r = await client.get<Array<Record<string, unknown>>>({
              path: '/company/contacts',
              conditions: joinConditions([cwEquals('company/id', cid), cwEquals('inactiveFlag', false)]),
              fields:
                'id,firstName,lastName,title,defaultFlag,defaultBillingFlag,defaultPhoneNbr,communicationItems',
              orderBy: 'defaultFlag desc, lastName asc',
              pageSize: 20,
            });
            return pruneResponseData(r.data);
          }),
          args.includeInvoices
            ? safeSection(async () => {
                const [unpaid, recent] = await Promise.all([
                  client.getAll<Record<string, unknown>>({
                    path: '/finance/invoices',
                    conditions: joinConditions([cwEquals('company/id', cid), 'balance > 0']),
                    fields: 'id,invoiceNumber,type,status,date,dueDate,total,payments,balance',
                    orderBy: 'dueDate asc',
                    pageSize: 100,
                    maxPages: 3,
                  }),
                  client.get<Array<Record<string, unknown>>>({
                    path: '/finance/invoices',
                    conditions: cwEquals('company/id', cid),
                    fields: 'id,invoiceNumber,type,status,date,dueDate,total,payments,balance',
                    orderBy: 'date desc',
                    pageSize: 10,
                  }),
                ]);
                let unpaidBalance = 0;
                for (const inv of unpaid.data) {
                  if (typeof inv.balance === 'number') unpaidBalance += inv.balance;
                }
                return {
                  unpaidCount: unpaid.data.length,
                  unpaidBalance: round2(unpaidBalance),
                  unpaidInvoices: pruneResponseData(unpaid.data.slice(0, 20)),
                  recentInvoices: pruneResponseData(recent.data),
                };
              })
            : Promise.resolve(undefined),
          args.includeConfigurationsCount
            ? safeSection(async () => {
                const r = await client.count({
                  path: '/company/configurations',
                  conditions: joinConditions([cwEquals('company/id', cid), cwEquals('activeFlag', true)]),
                });
                return r.count;
              })
            : Promise.resolve(undefined),
        ]);

        return {
          _view: 'company_overview',
          company,
          agreements,
          serviceTickets: {
            openCount: openTicketCount,
            recentOpen: recentOpenTickets,
          },
          activeProjects,
          contacts,
          ...(invoices !== undefined ? { invoices } : {}),
          ...(activeConfigurationsCount !== undefined ? { activeConfigurationsCount } : {}),
        };
      }, { includeStructuredContent: true })
  );

  // 4. Project 360° Health & Overview
  server.registerTool(
    'cw_get_project_overview',
    {
      title: 'Project 360° Overview & Health',
      description:
        'Combines /project/projects/{id}, /phases, /teamMembers, /notes, and all /project/tickets ' +
        'to compute exact hours burn (actual vs budget/estimated), open vs closed ticket completion %, ' +
        'overdue phases, ticket breakdown by status/owner, and recent project notes.',
      inputSchema: {
        projectId: z.number().int().positive().describe('Numeric ConnectWise project ID.'),
        includeNotes: z.boolean().optional().default(true).describe('Include latest project notes (default true).'),
        includeTickets: z
          .boolean()
          .optional()
          .default(true)
          .describe('Fetch & summarize all project tickets (default true).'),
        maxTicketPages: z
          .number()
          .int()
          .min(1)
          .max(15)
          .optional()
          .default(5)
          .describe('Max pages of project tickets to auto-paginate (default 5).'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(async () => {
        const pid = args.projectId;

        const [projectRes, phasesRes, teamRes, notesRes, ticketsRes] = await Promise.all([
          client.get<Record<string, unknown>>({
            path: '/project/projects/{id}',
            pathParams: { id: pid },
          }),
          safeSection(async () => {
            const r = await client.getAll<Record<string, unknown>>({
              path: '/project/projects/{parentId}/phases',
              pathParams: { parentId: pid },
              fields:
                'id,wbsCode,description,status,parentPhase,markAsMilestoneFlag,deadlineDate,scheduledStart,scheduledEnd,actualStart,actualEnd,budgetHours,scheduledHours,actualHours,notes',
              orderBy: 'wbsCode asc',
              pageSize: 200,
              maxPages: 5,
            });
            return r.data;
          }),
          safeSection(async () => {
            const r = await client.getAll<Record<string, unknown>>({
              path: '/project/projects/{parentId}/teamMembers',
              pathParams: { parentId: pid },
              pageSize: 200,
              maxPages: 3,
            });
            return pruneResponseData(r.data);
          }),
          args.includeNotes
            ? safeSection(async () => {
                const r = await client.get<Array<Record<string, unknown>>>({
                  path: '/project/projects/{parentId}/notes',
                  pathParams: { parentId: pid },
                  orderBy: 'id desc',
                  pageSize: 30,
                });
                return pruneResponseData(r.data);
              })
            : Promise.resolve(undefined),
          args.includeTickets
            ? safeSection(async () => {
                return client.getAll<Record<string, unknown>>({
                  path: '/project/tickets',
                  conditions: cwEquals('project/id', pid),
                  fields:
                    'id,summary,phase,wbsCode,status,owner,resources,priority,closedFlag,closedDate,budgetHours,actualHours,requiredDate,isIssueFlag',
                  orderBy: 'wbsCode asc, id asc',
                  pageSize: 250,
                  maxPages: args.maxTicketPages,
                });
              })
            : Promise.resolve(undefined),
        ]);

        const proj = projectRes.data;
        const budgetHours = typeof proj.budgetHours === 'number' ? proj.budgetHours : 0;
        const estimatedHours = typeof proj.estimatedHours === 'number' ? proj.estimatedHours : 0;
        const scheduledHours = typeof proj.scheduledHours === 'number' ? proj.scheduledHours : 0;
        const actualHours = typeof proj.actualHours === 'number' ? proj.actualHours : 0;
        const baselineHours = budgetHours > 0 ? budgetHours : estimatedHours;

        const nowIso = new Date().toISOString();
        let phasesSummary: Record<string, unknown> | undefined;
        if (Array.isArray(phasesRes)) {
          const overduePhases = phasesRes.filter((ph) => {
            const dl = typeof ph.deadlineDate === 'string' ? ph.deadlineDate : undefined;
            const statusName = refName(ph.status, '').toLowerCase();
            const isClosed = statusName.includes('closed') || statusName.includes('complete');
            return Boolean(dl && dl < nowIso && !isClosed);
          });
          phasesSummary = {
            totalPhases: phasesRes.length,
            milestoneCount: phasesRes.filter((ph) => ph.markAsMilestoneFlag === true).length,
            overduePhaseCount: overduePhases.length,
            overduePhases: pruneResponseData(
              overduePhases.map((ph) => ({
                id: ph.id,
                wbsCode: ph.wbsCode,
                description: ph.description,
                deadlineDate: ph.deadlineDate,
                status: ph.status,
              }))
            ),
            items: pruneResponseData(phasesRes),
          };
        }

        let ticketSummary: Record<string, unknown> | undefined;
        if (ticketsRes && 'data' in ticketsRes) {
          let openTickets = 0;
          let closedTickets = 0;
          let issueCount = 0;
          const byStatus = new Map<string, number>();
          const byOwner = new Map<string, number>();

          for (const t of ticketsRes.data) {
            if (t.closedFlag === true) closedTickets += 1;
            else openTickets += 1;
            if (t.isIssueFlag === true) issueCount += 1;

            const st = refName(t.status, 'Unknown');
            byStatus.set(st, (byStatus.get(st) ?? 0) + 1);

            const own = refIdentifier(t.owner, 'Unassigned');
            byOwner.set(own, (byOwner.get(own) ?? 0) + 1);
          }

          ticketSummary = {
            totalTickets: ticketsRes.data.length,
            openTickets,
            closedTickets,
            issueCount,
            completionPercent: pct(closedTickets, ticketsRes.data.length),
            byStatus: sortCounts(byStatus),
            byOwner: sortCounts(byOwner),
            pagination: ticketsRes.pagination,
            openTicketSample: pruneResponseData(
              ticketsRes.data.filter((t) => t.closedFlag !== true).slice(0, 30)
            ),
          };
        }

        return pruneResponseData({
          _view: 'project_overview',
          project: pruneResponseData(proj),
          hoursHealth: {
            budgetHours: round2(budgetHours),
            estimatedHours: round2(estimatedHours),
            scheduledHours: round2(scheduledHours),
            actualHours: round2(actualHours),
            remainingHours: baselineHours > 0 ? round2(baselineHours - actualHours) : undefined,
            burnPercent: pct(actualHours, baselineHours),
            overBudget: baselineHours > 0 ? actualHours > baselineHours : false,
          },
          phases: phasesSummary ?? phasesRes,
          teamMembers: teamRes,
          ...(ticketSummary ? { tickets: ticketSummary } : ticketsRes ? { tickets: ticketsRes } : {}),
          ...(notesRes !== undefined ? { notes: notesRes } : {}),
        });
      }, { includeStructuredContent: true })
  );

  // 5. Service Board Health & Queue Snapshot
  server.registerTool(
    'cw_board_health',
    {
      title: 'Service Board Health & Queue Snapshot',
      description:
        'Analyzes an active ConnectWise service board by combining /service/boards/{id}/statuses ' +
        'with open tickets: returns exact open count, queue breakdown by status/priority/owner, ' +
        'unassigned tickets, stale tickets (not updated in staleDays), SLA-at-risk tickets, and oldest open tickets.',
      inputSchema: {
        boardId: z.number().int().positive().optional().describe('Numeric service board ID.'),
        boardName: z
          .string()
          .optional()
          .describe('Service board name (exact or partial — auto-resolved if unique).'),
        staleDays: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .default(7)
          .describe('Flag open tickets with no updates for at least this many days (default 7).'),
        maxPages: z
          .number()
          .int()
          .min(1)
          .max(15)
          .optional()
          .default(5)
          .describe('Max pages of open tickets to auto-paginate (default 5, 250/page).'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(async () => {
        const board = await resolver.resolveBoard({
          boardId: args.boardId,
          boardName: args.boardName,
          projectFlag: false,
        });

        const openCond = joinConditions([cwEquals('board/id', board.id), cwEquals('closedFlag', false)]);

        const [statuses, totalOpenCount, ticketsRes] = await Promise.all([
          safeSection(async () => {
            const cached = await resolver.getBoardStatuses(board.id);
            return pruneResponseData(cached);
          }),
          safeSection(async () => {
            const r = await client.count({
              path: '/service/tickets',
              conditions: openCond,
            });
            return r.count;
          }),
          client.getAll<Record<string, unknown>>({
            path: '/service/tickets',
            conditions: openCond,
            fields: [
              'id',
              'summary',
              'company',
              'status',
              'priority',
              'owner',
              'resources',
              'team',
              'type',
              'slaStatus',
              'isInSla',
              'actualHours',
              'budgetHours',
              '_info',
            ].join(','),
            orderBy: 'id asc',
            pageSize: 250,
            maxPages: args.maxPages,
          }),
        ]);

        const staleCutoffMs = Date.now() - args.staleDays * 24 * 60 * 60 * 1000;
        const byStatus = new Map<string, number>();
        const byPriority = new Map<string, number>();
        const byOwner = new Map<string, number>();
        const byCompany = new Map<string, number>();

        const unassigned: Array<Record<string, unknown>> = [];
        const slaAtRisk: Array<Record<string, unknown>> = [];
        const staleList: Array<{ lastUpdated: string; ticket: Record<string, unknown> }> = [];

        for (const t of ticketsRes.data) {
          const st = refName(t.status, 'Unknown');
          byStatus.set(st, (byStatus.get(st) ?? 0) + 1);

          const pr = refName(t.priority, 'Unspecified');
          byPriority.set(pr, (byPriority.get(pr) ?? 0) + 1);

          const ownerIdent = refIdentifier(t.owner, 'Unassigned');
          byOwner.set(ownerIdent, (byOwner.get(ownerIdent) ?? 0) + 1);

          const comp = refName(t.company, 'Unknown');
          byCompany.set(comp, (byCompany.get(comp) ?? 0) + 1);

          const lastUpdated = safeIsoTimestamp(t, 'lastUpdated');
          const dateEntered = safeIsoTimestamp(t, 'dateEntered');

          const brief = pruneResponseData({
            id: t.id,
            summary: t.summary,
            company: comp,
            status: st,
            priority: pr,
            owner: ownerIdent !== 'Unassigned' ? ownerIdent : undefined,
            resources: t.resources,
            slaStatus: t.slaStatus,
            isInSla: t.isInSla,
            dateEntered,
            lastUpdated,
          });

          const hasResources = typeof t.resources === 'string' && t.resources.trim().length > 0;
          if (ownerIdent === 'Unassigned' && !hasResources) {
            unassigned.push(brief);
          }

          if (
            t.isInSla === false ||
            (typeof t.slaStatus === 'string' && /breach|overdue|escalat/i.test(t.slaStatus))
          ) {
            slaAtRisk.push(brief);
          }

          if (lastUpdated) {
            const ts = Date.parse(lastUpdated);
            if (!Number.isNaN(ts) && ts < staleCutoffMs) {
              staleList.push({ lastUpdated, ticket: brief });
            }
          }
        }

        staleList.sort((a, b) => a.lastUpdated.localeCompare(b.lastUpdated));

        const oldestOpenTickets = ticketsRes.data.slice(0, 10).map((t) =>
          pruneResponseData({
            id: t.id,
            summary: t.summary,
            company: refName(t.company, 'Unknown'),
            status: refName(t.status, 'Unknown'),
            owner: refIdentifier(t.owner, 'Unassigned'),
            dateEntered: safeIsoTimestamp(t, 'dateEntered'),
            lastUpdated: safeIsoTimestamp(t, 'lastUpdated'),
          })
        );

        return {
          _view: 'board_health',
          board,
          statuses,
          summary: {
            totalOpenCount,
            analyzedCount: ticketsRes.data.length,
            truncated: ticketsRes.pagination.truncated,
            staleThresholdDays: args.staleDays,
            unassignedCount: unassigned.length,
            slaAtRiskCount: slaAtRisk.length,
            staleCount: staleList.length,
          },
          byStatus: sortCounts(byStatus),
          byPriority: sortCounts(byPriority),
          byOwner: sortCounts(byOwner),
          topCompaniesByOpenTickets: sortCounts(byCompany).slice(0, 15),
          unassignedTickets: unassigned.slice(0, 25),
          slaAtRiskTickets: slaAtRisk.slice(0, 25),
          staleTickets: staleList.slice(0, 25).map((s) => s.ticket),
          oldestOpenTickets,
        };
      }, { includeStructuredContent: true })
  );
}
