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
import { READ_ONLY_API_ANNOTATIONS, runSafeTool } from './helpers.js';

const DEFAULT_AGREEMENT_FIELDS = [
  'id',
  'name',
  'type',
  'company',
  'contact',
  'site',
  'location',
  'department',
  'startDate',
  'endDate',
  'noEndingDateFlag',
  'cancelledFlag',
  'dateCancelled',
  'sla',
  'billAmount',
  'billingCycle',
  'invoicingCycle',
  'coverAgreementTime',
  'coverAgreementProduct',
  'coverAgreementExpense',
  'applicationUnits',
  'applicationLimit',
  'applicationUnlimitedFlag',
  'billTime',
  'billExpenses',
  'billProducts',
  '_info',
].join(',');

const DEFAULT_INVOICE_FIELDS = [
  'id',
  'invoiceNumber',
  'type',
  'status',
  'company',
  'applyToType',
  'applyToId',
  'date',
  'dueDate',
  'billingTerms',
  'customerPO',
  'reference',
  'serviceTotal',
  'productTotal',
  'expenseTotal',
  'agreementAmount',
  'subtotal',
  'salesTax',
  'total',
  'payments',
  'credits',
  'balance',
  'closedBy',
  'currency',
  '_info',
].join(',');

const DEFAULT_EXPENSE_ENTRY_FIELDS = [
  'id',
  'expenseReport',
  'member',
  'company',
  'chargeToId',
  'chargeToType',
  'ticket',
  'project',
  'phase',
  'type',
  'paymentMethod',
  'classification',
  'date',
  'amount',
  'billAmount',
  'invoiceAmount',
  'agreementAmount',
  'billableOption',
  'status',
  'notes',
  'currency',
  '_info',
].join(',');

const DEFAULT_CONFIGURATION_FIELDS = [
  'id',
  'name',
  'type',
  'status',
  'company',
  'contact',
  'site',
  'deviceIdentifier',
  'serialNumber',
  'modelNumber',
  'tagNumber',
  'manufacturer',
  'vendor',
  'osType',
  'osInfo',
  'ipAddress',
  'macAddress',
  'lastLoginName',
  'purchaseDate',
  'installationDate',
  'warrantyExpirationDate',
  'needsRenewalFlag',
  'activeFlag',
  'sla',
  'lastBackupDate',
  'backupSuccesses',
  'backupFailed',
  '_info',
].join(',');

const DEFAULT_OPPORTUNITY_FIELDS = [
  'id',
  'name',
  'company',
  'contact',
  'type',
  'stage',
  'status',
  'priority',
  'probability',
  'rating',
  'source',
  'primarySalesRep',
  'secondarySalesRep',
  'expectedCloseDate',
  'closedDate',
  'closedBy',
  'dateBecameLead',
  'pipelineChangeDate',
  'customerPO',
  'currency',
  'notes',
  '_info',
].join(',');

function resolveFields(
  explicitFields: string | undefined,
  full: boolean | undefined,
  defaultFields: string
): string | undefined {
  if (explicitFields?.trim()) return explicitFields.trim();
  if (full) return undefined;
  return defaultFields;
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

interface RawReportData {
  column_definitions?: Array<Record<string, unknown>>;
  row_values?: unknown[][];
}

/**
 * Zips ConnectWise `/system/reports/{reportName}` response (`column_definitions` + `row_values`)
 * into clean key/value row objects.
 */
export function formatConnectWiseReport(
  reportName: string,
  raw: RawReportData
): {
  reportName: string;
  columns: string[];
  rowCount: number;
  rows: Array<Record<string, unknown>>;
} {
  const defs = Array.isArray(raw?.column_definitions) ? raw.column_definitions : [];
  const columns = defs.map((def, idx) => {
    const keys = Object.keys(def);
    return keys[0] ?? `col_${idx}`;
  });

  const rawRows = Array.isArray(raw?.row_values) ? raw.row_values : [];
  const rows = rawRows.map((vals) => {
    const obj: Record<string, unknown> = {};
    if (Array.isArray(vals)) {
      for (let i = 0; i < vals.length; i++) {
        const colName = columns[i] ?? `col_${i}`;
        if (colName === '__proto__' || colName === 'constructor' || colName === 'prototype') {
          continue;
        }
        const v = vals[i];
        if (v !== null && v !== undefined && v !== '') {
          obj[colName] = v;
        }
      }
    }
    return pruneResponseData(obj);
  });

  return {
    reportName,
    columns: pruneResponseData(columns),
    rowCount: rows.length,
    rows,
  };
}

export function registerDomainTools(
  server: McpServer,
  client: ConnectWiseReadOnlyClient,
  resolver: ConnectWiseEntityResolver
): void {
  // 1. Agreements list
  server.registerTool(
    'cw_list_agreements',
    {
      title: 'List ConnectWise Agreements',
      description:
        'List ConnectWise PSA finance agreements (/finance/agreements). Excludes cancelled agreements ' +
        'by default. Use cw_get_agreement to inspect additions (line items/seats) and work roles.',
      inputSchema: {
        companyName: z.string().optional().describe('Company name substring match.'),
        companyId: z.number().int().optional().describe('Numeric company ID.'),
        nameSearch: z.string().optional().describe('Substring search against agreement name.'),
        typeName: z.string().optional().describe('Agreement type name (exact match).'),
        includeCancelled: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include cancelled agreements (default false).'),
        activeOnly: z
          .boolean()
          .optional()
          .default(false)
          .describe('Only return agreements with no end date or endDate >= today (default false).'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('name asc').describe('Sort order (default "name asc").'),
        fields: z.string().optional().describe('Custom comma-separated field list.'),
        full: z.boolean().optional().default(false).describe('Return all 83 Agreement fields.'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(25),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const clauses: Array<string | undefined> = [];
        if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
        if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
        if (args.nameSearch) clauses.push(cwLike('name', args.nameSearch));
        if (args.typeName) clauses.push(cwEquals('type/name', args.typeName));
        if (!args.includeCancelled) clauses.push(cwEquals('cancelledFlag', false));
        if (args.activeOnly) {
          const today = new Date().toISOString().slice(0, 10);
          clauses.push(`(noEndingDateFlag=true or endDate >= ${cwDate(today, false)})`);
        }

        const res = await client.get({
          path: '/finance/agreements',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: resolveFields(args.fields, args.full, DEFAULT_AGREEMENT_FIELDS),
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );

  // 2. Agreement details (+ additions + workroles)
  server.registerTool(
    'cw_get_agreement',
    {
      title: 'Get ConnectWise Agreement Details & Additions',
      description:
        'Fetch a single ConnectWise agreement by ID along with its additions (recurring line items/seats) ' +
        'and work roles, plus calculated total recurring price, cost, and margin across additions.',
      inputSchema: {
        agreementId: z.number().int().positive().describe('Numeric agreement ID.'),
        includeAdditions: z
          .boolean()
          .optional()
          .default(true)
          .describe('Fetch /finance/agreements/{parentId}/additions (default true).'),
        includeCancelledAdditions: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include cancelled additions (default false).'),
        includeWorkRoles: z
          .boolean()
          .optional()
          .default(true)
          .describe('Fetch /finance/agreements/{parentId}/workroles (default true).'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const agreementPromise = client.get<Record<string, unknown>>({
          path: '/finance/agreements/{id}',
          pathParams: { id: args.agreementId },
        });

        const additionsPromise = args.includeAdditions
          ? client
              .getAll<Record<string, unknown>>({
                path: '/finance/agreements/{parentId}/additions',
                pathParams: { parentId: args.agreementId },
                conditions: args.includeCancelledAdditions ? undefined : 'cancelledDate=null',
                pageSize: 250,
                maxPages: 5,
              })
              .catch((err: unknown) => ({
                error: err instanceof Error ? err.message : String(err),
              }))
          : Promise.resolve(undefined);

        const workRolesPromise = args.includeWorkRoles
          ? client
              .getAll<Record<string, unknown>>({
                path: '/finance/agreements/{parentId}/workroles',
                pathParams: { parentId: args.agreementId },
                pageSize: 250,
                maxPages: 3,
              })
              .catch((err: unknown) => ({
                error: err instanceof Error ? err.message : String(err),
              }))
          : Promise.resolve(undefined);

        const [agreement, additions, workRoles] = await Promise.all([
          agreementPromise,
          additionsPromise,
          workRolesPromise,
        ]);

        let additionsSummary: Record<string, unknown> | undefined;
        if (additions && 'data' in additions && Array.isArray(additions.data)) {
          let totalQty = 0;
          let totalExtPrice = 0;
          let totalExtCost = 0;
          for (const item of additions.data) {
            if (typeof item.billedQuantity === 'number') totalQty += item.billedQuantity;
            else if (typeof item.quantity === 'number') totalQty += item.quantity;
            if (typeof item.extPrice === 'number') totalExtPrice += item.extPrice;
            if (typeof item.extCost === 'number') totalExtCost += item.extCost;
          }
          additionsSummary = {
            additionCount: additions.data.length,
            totalQuantity: round2(totalQty),
            totalExtPrice: round2(totalExtPrice),
            totalExtCost: round2(totalExtCost),
            totalGrossProfit: round2(totalExtPrice - totalExtCost),
            truncated: additions.pagination.truncated,
          };
        }

        return {
          agreement: pruneResponseData(agreement.data),
          ...(additionsSummary ? { additionsSummary } : {}),
          ...(additions !== undefined
            ? {
                additions:
                  'data' in additions
                    ? { ...additions, data: pruneResponseData(additions.data) }
                    : additions,
              }
            : {}),
          ...(workRoles !== undefined
            ? {
                workRoles:
                  'data' in workRoles
                    ? { ...workRoles, data: pruneResponseData(workRoles.data) }
                    : workRoles,
              }
            : {}),
        };
      })
  );

  // 3. Invoices (list OR single invoice with payments)
  server.registerTool(
    'cw_list_invoices',
    {
      title: 'List or Inspect ConnectWise Invoices',
      description:
        'List ConnectWise PSA invoices (/finance/invoices) with financial totals, or pass invoiceId ' +
        'to fetch a single invoice along with its payment history (/payments).',
      inputSchema: {
        invoiceId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('If provided, fetches this single invoice plus its /payments history.'),
        companyName: z.string().optional().describe('Company name substring match.'),
        companyId: z.number().int().optional().describe('Numeric company ID.'),
        invoiceNumber: z.string().optional().describe('Exact invoice number.'),
        statusName: z.string().optional().describe('Invoice status name (e.g. "Unpaid", "Closed").'),
        type: z.string().optional().describe('Invoice type (e.g. "Standard", "Agreement", "Progress", "CreditMemo").'),
        unpaidOnly: z
          .boolean()
          .optional()
          .default(false)
          .describe('Only return invoices with balance > 0 (default false).'),
        dateFrom: z.string().optional().describe('Filter invoice date >= dateFrom (YYYY-MM-DD or ISO-8601).'),
        dateTo: z.string().optional().describe('Filter invoice date <= dateTo (YYYY-MM-DD or ISO-8601).'),
        dueBefore: z.string().optional().describe('Filter dueDate <= date (YYYY-MM-DD or ISO-8601).'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('date desc').describe('Sort order (default "date desc").'),
        fields: z.string().optional().describe('Custom comma-separated field list.'),
        full: z.boolean().optional().default(false).describe('Return all 78 Invoice fields.'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(25),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        if (args.invoiceId !== undefined) {
          const [invoice, payments] = await Promise.all([
            client.get({
              path: '/finance/invoices/{id}',
              pathParams: { id: args.invoiceId },
            }),
            client
              .get({
                path: '/finance/invoices/{parentId}/payments',
                pathParams: { parentId: args.invoiceId },
                pageSize: 100,
              })
              .catch((err: unknown) => ({
                error: err instanceof Error ? err.message : String(err),
              })),
          ]);
          return {
            invoice: pruneResponseData(invoice.data),
            payments:
              'data' in payments
                ? { ...payments, data: pruneResponseData(payments.data) }
                : payments,
          };
        }

        const clauses: Array<string | undefined> = [];
        if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
        if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
        if (args.invoiceNumber) clauses.push(cwEquals('invoiceNumber', args.invoiceNumber));
        if (args.statusName) clauses.push(cwEquals('status/name', args.statusName));
        if (args.type) clauses.push(cwEquals('type', args.type));
        if (args.unpaidOnly) clauses.push('balance > 0');
        clauses.push(...cwDateRange('date', args.dateFrom, args.dateTo));
        if (args.dueBefore) clauses.push(`dueDate <= ${cwDate(args.dueBefore, true)}`);

        const res = await client.get<Array<Record<string, unknown>>>({
          path: '/finance/invoices',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: resolveFields(args.fields, args.full, DEFAULT_INVOICE_FIELDS),
          page: args.page,
          pageSize: args.pageSize,
        });

        let total = 0;
        let payments = 0;
        let balance = 0;
        if (Array.isArray(res.data)) {
          for (const inv of res.data) {
            if (typeof inv.total === 'number') total += inv.total;
            if (typeof inv.payments === 'number') payments += inv.payments;
            if (typeof inv.balance === 'number') balance += inv.balance;
          }
        }

        return {
          ...res,
          data: pruneResponseData(res.data),
          pageFinancialSummary: {
            total: round2(total),
            payments: round2(payments),
            balance: round2(balance),
            note: 'Sum covers only invoices on this page. Check pagination.hasNextPage for additional pages.',
          },
        };
      })
  );

  // 4. Expenses (reports & entries)
  server.registerTool(
    'cw_list_expenses',
    {
      title: 'List ConnectWise Expense Reports or Entries',
      description:
        'List ConnectWise PSA expense entries (/expense/entries) or expense reports (/expense/reports) ' +
        'with filters for member, company, status, date range, and page totals.',
      inputSchema: {
        recordType: z
          .enum(['entries', 'reports'])
          .optional()
          .default('entries')
          .describe('Fetch individual "entries" (/expense/entries) or "reports" (/expense/reports). Default "entries".'),
        memberIdentifier: z.string().optional().describe('Member identifier (e.g. "jsmith").'),
        memberId: z.number().int().optional().describe('Numeric member ID.'),
        companyName: z.string().optional().describe('Company name substring match (entries only).'),
        companyId: z.number().int().optional().describe('Numeric company ID (entries only).'),
        expenseReportId: z.number().int().optional().describe('Numeric expense report ID (entries only).'),
        chargeToId: z.number().int().optional().describe('Linked ticket/project ID (entries only).'),
        status: z.string().optional().describe('Expense status (e.g. "Open", "PendingApproval", "Billed").'),
        billableOption: z.string().optional().describe('Billable option (entries only, e.g. "Billable", "DoNotBill").'),
        year: z.number().int().optional().describe('Report year (reports only).'),
        period: z.number().int().optional().describe('Report period (reports only).'),
        dateFrom: z.string().optional().describe('Start date filter (YYYY-MM-DD or ISO-8601).'),
        dateTo: z.string().optional().describe('End date filter (YYYY-MM-DD or ISO-8601).'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().describe('Sort order (defaults to "date desc" for entries, "dateStart desc" for reports).'),
        fields: z.string().optional().describe('Custom comma-separated field list.'),
        full: z.boolean().optional().default(false).describe('Return all fields.'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(50),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const clauses: Array<string | undefined> = [];
        if (args.memberIdentifier) clauses.push(cwEquals('member/identifier', args.memberIdentifier));
        if (args.memberId !== undefined) clauses.push(cwEquals('member/id', args.memberId));
        if (args.status) clauses.push(cwEquals('status', args.status));

        if (args.recordType === 'reports') {
          if (args.year !== undefined) clauses.push(cwEquals('year', args.year));
          if (args.period !== undefined) clauses.push(cwEquals('period', args.period));
          if (args.dateFrom) clauses.push(...cwDateRange('dateEnd', args.dateFrom, undefined));
          if (args.dateTo) clauses.push(...cwDateRange('dateStart', undefined, args.dateTo));

          const res = await client.get<Array<Record<string, unknown>>>({
            path: '/expense/reports',
            conditions: joinConditions(clauses, args.extraConditions),
            orderBy: args.orderBy ?? 'dateStart desc',
            fields: args.fields,
            page: args.page,
            pageSize: args.pageSize,
          });
          let total = 0;
          if (Array.isArray(res.data)) {
            for (const r of res.data) {
              if (typeof r.total === 'number') total += r.total;
            }
          }
          return {
            ...res,
            data: pruneResponseData(res.data),
            pageTotalAmount: round2(total),
          };
        }

        if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
        if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
        if (args.expenseReportId !== undefined) clauses.push(cwEquals('expenseReport/id', args.expenseReportId));
        if (args.chargeToId !== undefined) clauses.push(cwEquals('chargeToId', args.chargeToId));
        if (args.billableOption) clauses.push(cwEquals('billableOption', args.billableOption));
        clauses.push(...cwDateRange('date', args.dateFrom, args.dateTo));

        const res = await client.get<Array<Record<string, unknown>>>({
          path: '/expense/entries',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy ?? 'date desc',
          fields: resolveFields(args.fields, args.full, DEFAULT_EXPENSE_ENTRY_FIELDS),
          page: args.page,
          pageSize: args.pageSize,
        });

        let total = 0;
        if (Array.isArray(res.data)) {
          for (const e of res.data) {
            if (typeof e.amount === 'number') total += e.amount;
          }
        }
        return {
          ...res,
          data: pruneResponseData(res.data),
          pageTotalAmount: round2(total),
        };
      })
  );

  // 5. Configurations / Assets
  server.registerTool(
    'cw_list_configurations',
    {
      title: 'List ConnectWise Configurations (Assets)',
      description:
        'List ConnectWise PSA company configurations / IT assets (/company/configurations): ' +
        'servers, workstations, firewalls, licenses, warranties, serial numbers, and backup status. ' +
        'Active configurations only by default.',
      inputSchema: {
        companyName: z.string().optional().describe('Company name substring match.'),
        companyId: z.number().int().optional().describe('Numeric company ID.'),
        nameSearch: z.string().optional().describe('Substring search against configuration name.'),
        typeName: z.string().optional().describe('Configuration type name (e.g. "Managed Server", "Firewall").'),
        statusName: z.string().optional().describe('Configuration status name (e.g. "Active").'),
        serialNumber: z.string().optional().describe('Substring search against serialNumber.'),
        modelNumber: z.string().optional().describe('Substring search against modelNumber.'),
        managedIdentifier: z
          .string()
          .optional()
          .describe('ConnectWise RMM/managed identifier query parameter.'),
        warrantyExpiringBefore: z
          .string()
          .optional()
          .describe('Filter warrantyExpirationDate <= date and not null (YYYY-MM-DD or ISO-8601).'),
        needsRenewal: z.boolean().optional().describe('Filter by needsRenewalFlag.'),
        includeInactive: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include inactive configurations (default false).'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('name asc').describe('Sort order (default "name asc").'),
        fields: z.string().optional().describe('Custom comma-separated field list.'),
        full: z.boolean().optional().default(false).describe('Return all 58 Configuration fields (including questions).'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(25),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const clauses: Array<string | undefined> = [];
        if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
        if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
        if (args.nameSearch) clauses.push(cwLike('name', args.nameSearch));
        if (args.typeName) clauses.push(cwEquals('type/name', args.typeName));
        if (args.statusName) clauses.push(cwEquals('status/name', args.statusName));
        if (args.serialNumber) clauses.push(cwLike('serialNumber', args.serialNumber));
        if (args.modelNumber) clauses.push(cwLike('modelNumber', args.modelNumber));
        if (args.warrantyExpiringBefore) {
          clauses.push(
            `warrantyExpirationDate != null and warrantyExpirationDate <= ${cwDate(args.warrantyExpiringBefore, true)}`
          );
        }
        if (args.needsRenewal !== undefined) {
          clauses.push(cwEquals('needsRenewalFlag', args.needsRenewal));
        }
        if (!args.includeInactive) clauses.push(cwEquals('activeFlag', true));

        const res = await client.get({
          path: '/company/configurations',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: resolveFields(args.fields, args.full, DEFAULT_CONFIGURATION_FIELDS),
          extraQueryParams: args.managedIdentifier
            ? { managedIdentifier: args.managedIdentifier }
            : undefined,
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );

  // 6. Sales Opportunities (list OR single opportunity with forecast & notes)
  server.registerTool(
    'cw_list_opportunities',
    {
      title: 'List or Inspect ConnectWise Opportunities',
      description:
        'List ConnectWise PSA sales opportunities (/sales/opportunities), or pass opportunityId ' +
        'to fetch a single opportunity along with its revenue /forecast and /notes.',
      inputSchema: {
        opportunityId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('If provided, fetches this single opportunity plus /forecast and /notes.'),
        companyName: z.string().optional().describe('Company name substring match.'),
        companyId: z.number().int().optional().describe('Numeric company ID.'),
        nameSearch: z.string().optional().describe('Substring search against opportunity name.'),
        stageName: z.string().optional().describe('Sales stage name (exact match).'),
        statusName: z.string().optional().describe('Opportunity status name (e.g. "Open", "Won", "Lost").'),
        typeName: z.string().optional().describe('Opportunity type name.'),
        primarySalesRepIdentifier: z
          .string()
          .optional()
          .describe('Primary sales rep member identifier.'),
        includeClosed: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include closed opportunities (default false).'),
        expectedCloseFrom: z.string().optional().describe('Filter expectedCloseDate >= date.'),
        expectedCloseTo: z.string().optional().describe('Filter expectedCloseDate <= date.'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z
          .string()
          .optional()
          .default('expectedCloseDate asc')
          .describe('Sort order (default "expectedCloseDate asc").'),
        fields: z.string().optional().describe('Custom comma-separated field list.'),
        full: z.boolean().optional().default(false).describe('Return all 38 Opportunity fields.'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(25),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        if (args.opportunityId !== undefined) {
          const [opportunity, forecast, notes] = await Promise.all([
            client.get({
              path: '/sales/opportunities/{id}',
              pathParams: { id: args.opportunityId },
            }),
            client
              .get({
                path: '/sales/opportunities/{parentId}/forecast',
                pathParams: { parentId: args.opportunityId },
                pageSize: 100,
              })
              .catch((err: unknown) => ({
                error: err instanceof Error ? err.message : String(err),
              })),
            client
              .get({
                path: '/sales/opportunities/{parentId}/notes',
                pathParams: { parentId: args.opportunityId },
                orderBy: 'id desc',
                pageSize: 50,
              })
              .catch((err: unknown) => ({
                error: err instanceof Error ? err.message : String(err),
              })),
          ]);

          return {
            opportunity: pruneResponseData(opportunity.data),
            forecast:
              'data' in forecast
                ? { ...forecast, data: pruneResponseData(forecast.data) }
                : forecast,
            notes:
              'data' in notes ? { ...notes, data: pruneResponseData(notes.data) } : notes,
          };
        }

        const clauses: Array<string | undefined> = [];
        if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
        if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
        if (args.nameSearch) clauses.push(cwLike('name', args.nameSearch));
        if (args.stageName) clauses.push(cwEquals('stage/name', args.stageName));
        if (args.statusName) clauses.push(cwEquals('status/name', args.statusName));
        if (args.typeName) clauses.push(cwEquals('type/name', args.typeName));
        if (args.primarySalesRepIdentifier) {
          clauses.push(cwEquals('primarySalesRep/identifier', args.primarySalesRepIdentifier));
        }
        if (!args.includeClosed) clauses.push('closedDate=null');
        clauses.push(...cwDateRange('expectedCloseDate', args.expectedCloseFrom, args.expectedCloseTo));

        const res = await client.get({
          path: '/sales/opportunities',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: resolveFields(args.fields, args.full, DEFAULT_OPPORTUNITY_FIELDS),
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );

  // 7. ConnectWise Built-in Reports (/system/reports)
  server.registerTool(
    'cw_run_report',
    {
      title: 'Browse & Run ConnectWise Built-In Reports',
      description:
        'Access ConnectWise PSA built-in SQL reporting views (/system/reports). ' +
        'Use action="list" to discover report names (e.g. Service, Time, Invoice, Agreement, Project), ' +
        'action="columns" to inspect a report\'s columns, and action="run" to execute it and get clean key/value rows.',
      inputSchema: {
        action: z
          .enum(['list', 'columns', 'run'])
          .describe('Operation: "list" available reports, "columns" for a report, or "run" a report.'),
        reportName: z
          .string()
          .optional()
          .describe('Exact report name (required for action="columns" and action="run").'),
        search: z
          .string()
          .optional()
          .describe('Optional substring filter when action="list".'),
        conditions: z
          .string()
          .optional()
          .describe('ConnectWise conditions expression against report columns (when action="run").'),
        orderBy: z.string().optional().describe('Sort column expression (when action="run").'),
        columns: z
          .string()
          .optional()
          .describe('Comma-separated column names to select (passed as `fields` when action="run").'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(50),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        if (args.action === 'list') {
          const allReports = await resolver.getAvailableReports();
          const filter = args.search?.trim().toLowerCase();
          const filtered = filter
            ? allReports.filter((r) => r.name.toLowerCase().includes(filter))
            : allReports;
          return {
            totalAvailable: allReports.length,
            matchCount: filtered.length,
            reports: filtered.map((r) => r.name),
          };
        }

        const reportName = args.reportName?.trim();
        if (!reportName) {
          throw new Error(`reportName is required for action="${args.action}". Call with action="list" first.`);
        }

        if (args.action === 'columns') {
          const res = await client.get({
            path: '/system/reports/{reportName}/columns',
            pathParams: { reportName },
          });
          return {
            reportName,
            columns: pruneResponseData(res.data),
          };
        }

        const res = await client.get<RawReportData>({
          path: '/system/reports/{reportName}',
          pathParams: { reportName },
          conditions: args.conditions,
          orderBy: args.orderBy,
          fields: args.columns,
          page: args.page,
          pageSize: args.pageSize,
        });

        const formatted = formatConnectWiseReport(reportName, res.data);
        return {
          ...formatted,
          page: args.page,
          pageSize: args.pageSize,
          note:
            formatted.rowCount === args.pageSize
              ? 'More rows may be available; increment `page` or tighten `conditions`.'
              : undefined,
        };
      })
  );

  // 8. System Audit Trail
  server.registerTool(
    'cw_get_audit_trail',
    {
      title: 'Get ConnectWise Audit Trail',
      description:
        'Inspect ConnectWise PSA audit trail history (/system/audittrail) to see who changed a ' +
        'record (Ticket, Company, Contact, Agreement, Project, Invoice, Configuration, etc.) and when.',
      inputSchema: {
        type: z
          .string()
          .optional()
          .describe(
            'ConnectWise audit entity type (e.g. "Ticket", "Company", "Contact", "Agreement", "Project", "Invoice", "Configuration", "Opportunity", "Member", "TimeEntry").'
          ),
        id: z.number().int().optional().describe('Numeric ID of the audited record.'),
        deviceIdentifier: z.string().optional().describe('Optional device identifier filter.'),
        xrefRecId: z.number().int().optional().describe('Optional cross-reference record ID.'),
        enteredBy: z.string().optional().describe('Filter by member/user identifier who made the change.'),
        dateFrom: z.string().optional().describe('Filter enteredDate >= dateFrom (YYYY-MM-DD or ISO-8601).'),
        dateTo: z.string().optional().describe('Filter enteredDate <= dateTo (YYYY-MM-DD or ISO-8601).'),
        search: z.string().optional().describe('Substring search inside audit text.'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('enteredDate desc').describe('Sort order (default "enteredDate desc").'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(50),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const extraQueryParams: Record<string, string | number> = {};
        if (args.type) extraQueryParams.type = args.type;
        if (args.id !== undefined) extraQueryParams.id = args.id;
        if (args.deviceIdentifier) extraQueryParams.deviceIdentifier = args.deviceIdentifier;
        if (args.xrefRecId !== undefined) extraQueryParams.xrefRecId = args.xrefRecId;

        const clauses: Array<string | undefined> = [];
        if (args.enteredBy) clauses.push(cwEquals('enteredBy', args.enteredBy));
        clauses.push(...cwDateRange('enteredDate', args.dateFrom, args.dateTo));
        if (args.search) clauses.push(cwLike('text', args.search));

        const res = await client.get({
          path: '/system/audittrail',
          extraQueryParams: Object.keys(extraQueryParams).length > 0 ? extraQueryParams : undefined,
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );
}
