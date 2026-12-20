import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import {
  cwDateRange,
  cwEquals,
  cwLike,
  joinConditions,
} from '../api/conditions.js';
import { pruneResponseData } from '../api/prune.js';
import { READ_ONLY_API_ANNOTATIONS, runSafeTool } from './helpers.js';

const DEFAULT_MEMBER_FIELDS = [
  'id',
  'identifier',
  'firstName',
  'lastName',
  'title',
  'primaryEmail',
  'officeEmail',
  'officePhone',
  'inactiveFlag',
  'licenseClass',
  'defaultDepartment',
  'defaultLocation',
  'workRole',
  'workType',
  'reportsTo',
  'dailyCapacity',
  'timeApprover',
  'securityRole',
  '_info',
].join(',');

const DEFAULT_TIME_ENTRY_FIELDS = [
  'id',
  'member',
  'company',
  'chargeToId',
  'chargeToType',
  'ticket',
  'project',
  'phase',
  'timeSheet',
  'workType',
  'workRole',
  'agreement',
  'timeStart',
  'timeEnd',
  'actualHours',
  'hoursDeduct',
  'hoursBilled',
  'billableOption',
  'status',
  'notes',
  'internalNotes',
  'enteredBy',
  'dateEntered',
  '_info',
].join(',');

const DEFAULT_TICKET_FIELDS = [
  'id',
  'summary',
  'recordType',
  'board',
  'status',
  'company',
  'site',
  'contact',
  'contactName',
  'owner',
  'resources',
  'priority',
  'type',
  'subType',
  'item',
  'team',
  'agreement',
  'severity',
  'impact',
  'closedFlag',
  'closedDate',
  'closedBy',
  'actualHours',
  'budgetHours',
  'requiredDate',
  'slaStatus',
  'isInSla',
  '_info',
].join(',');

const DEFAULT_PROJECT_FIELDS = [
  'id',
  'name',
  'company',
  'contact',
  'board',
  'status',
  'type',
  'manager',
  'department',
  'location',
  'agreement',
  'closedFlag',
  'percentComplete',
  'estimatedStart',
  'estimatedEnd',
  'actualStart',
  'actualEnd',
  'scheduledStart',
  'scheduledEnd',
  'estimatedHours',
  'budgetHours',
  'actualHours',
  'scheduledHours',
  'billingMethod',
  'billingAmount',
  'description',
  '_info',
].join(',');

const DEFAULT_PROJECT_TICKET_FIELDS = [
  'id',
  'summary',
  'isIssueFlag',
  'project',
  'phase',
  'wbsCode',
  'board',
  'status',
  'company',
  'contact',
  'owner',
  'resources',
  'priority',
  'type',
  'subType',
  'closedFlag',
  'closedDate',
  'actualHours',
  'budgetHours',
  'estimatedStartDate',
  'scheduleStartDate',
  'scheduleEndDate',
  'requiredDate',
  '_info',
].join(',');

const DEFAULT_COMPANY_FIELDS = [
  'id',
  'identifier',
  'name',
  'status',
  'types',
  'phoneNumber',
  'website',
  'city',
  'state',
  'country',
  'territory',
  'market',
  'accountNumber',
  'defaultContact',
  'territoryManager',
  'isVendorFlag',
  'deletedFlag',
  '_info',
].join(',');

const DEFAULT_CONTACT_FIELDS = [
  'id',
  'firstName',
  'lastName',
  'title',
  'company',
  'site',
  'department',
  'inactiveFlag',
  'defaultFlag',
  'defaultBillingFlag',
  'defaultPhoneNbr',
  'communicationItems',
  'types',
  '_info',
].join(',');

const TIMESHEET_STATUSES = [
  'Open',
  'Rejected',
  'PendingApproval',
  'ErrorsCorrected',
  'PendingProjectApproval',
  'ApprovedByTierOne',
  'RejectBySecondTier',
  'ApprovedByTierTwo',
  'ReadyToBill',
  'Billed',
  'WrittenOff',
  'BilledAgreement',
] as const;

const CHARGE_TO_TYPES = [
  'Company',
  'ServiceTicket',
  'ProjectTicket',
  'ChargeCode',
  'Activity',
] as const;

const BILLABLE_OPTIONS = ['Billable', 'DoNotBill', 'NoCharge', 'NoDefault'] as const;

const NOTE_ENTITY_ENDPOINTS = {
  service_ticket_all: '/service/tickets/{parentId}/allNotes',
  service_ticket: '/service/tickets/{parentId}/notes',
  project_ticket_all: '/project/tickets/{parentId}/allNotes',
  project_ticket: '/project/tickets/{parentId}/notes',
  project: '/project/projects/{parentId}/notes',
  company: '/company/companies/{parentId}/notes',
  contact: '/company/contacts/{parentId}/notes',
  opportunity: '/sales/opportunities/{parentId}/notes',
  purchase_order: '/procurement/purchaseorders/{parentId}/notes',
} as const;

function resolveFields(
  explicitFields: string | undefined,
  full: boolean | undefined,
  defaultFields: string
): string | undefined {
  if (explicitFields?.trim()) return explicitFields.trim();
  if (full) return undefined;
  return defaultFields;
}

export function registerCuratedTools(
  server: McpServer,
  client: ConnectWiseReadOnlyClient
): void {
  // 1. Members
  server.registerTool(
    'cw_list_members',
    {
      title: 'List ConnectWise Members',
      description:
        'List ConnectWise PSA members (staff/technicians). By default returns active members only ' +
        'with a clean field projection (excluding sensitive fields). Set includeInactive=true to include inactive members.',
      inputSchema: {
        identifier: z.string().optional().describe('Exact member identifier (username), e.g. "jsmith".'),
        search: z
          .string()
          .optional()
          .describe('Substring search matching identifier, firstName, lastName, or primaryEmail.'),
        includeInactive: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include inactive members (default false).'),
        licenseClass: z
          .string()
          .optional()
          .describe('Filter by license class (e.g. "F" Full, "A" API, "C" StreamlineIT, "X" Subcontractor).'),
        departmentName: z.string().optional().describe('Filter by defaultDepartment/name.'),
        locationName: z.string().optional().describe('Filter by defaultLocation/name.'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('identifier asc').describe('Sort order (default "identifier asc").'),
        fields: z.string().optional().describe('Custom comma-separated field list.'),
        full: z.boolean().optional().default(false).describe('Return all 126 Member fields instead of the default summary.'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(50),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const clauses: Array<string | undefined> = [];
        if (args.identifier) clauses.push(cwEquals('identifier', args.identifier));
        if (args.search) {
          clauses.push(
            `(${cwLike('identifier', args.search)} or ${cwLike('firstName', args.search)} or ${cwLike('lastName', args.search)} or ${cwLike('primaryEmail', args.search)})`
          );
        }
        if (!args.includeInactive) clauses.push(cwEquals('inactiveFlag', false));
        if (args.licenseClass) clauses.push(cwEquals('licenseClass', args.licenseClass));
        if (args.departmentName) clauses.push(cwEquals('defaultDepartment/name', args.departmentName));
        if (args.locationName) clauses.push(cwEquals('defaultLocation/name', args.locationName));

        const res = await client.get({
          path: '/system/members',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: resolveFields(args.fields, args.full, DEFAULT_MEMBER_FIELDS),
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );

  // 2. Timesheets
  server.registerTool(
    'cw_list_timesheets',
    {
      title: 'List ConnectWise Timesheets',
      description:
        'List ConnectWise PSA timesheets (/time/sheets) with filters for member, year, period, ' +
        'approval status, and date range.',
      inputSchema: {
        memberIdentifier: z.string().optional().describe('Member identifier (e.g. "jsmith").'),
        memberId: z.number().int().optional().describe('Numeric member ID.'),
        year: z.number().int().optional().describe('Timesheet year (e.g. 2026).'),
        period: z.number().int().optional().describe('Timesheet period number.'),
        status: z
          .enum(TIMESHEET_STATUSES)
          .optional()
          .describe('Timesheet status (e.g. "Open", "PendingApproval", "ApprovedByTierOne", "Billed").'),
        dateFrom: z
          .string()
          .optional()
          .describe('Return timesheets with dateEnd >= dateFrom (YYYY-MM-DD or ISO-8601).'),
        dateTo: z
          .string()
          .optional()
          .describe('Return timesheets with dateStart <= dateTo (YYYY-MM-DD or ISO-8601).'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('dateStart desc').describe('Sort order (default "dateStart desc").'),
        fields: z.string().optional().describe('Optional comma-separated field list.'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(25),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const clauses: Array<string | undefined> = [];
        if (args.memberIdentifier) clauses.push(cwEquals('member/identifier', args.memberIdentifier));
        if (args.memberId !== undefined) clauses.push(cwEquals('member/id', args.memberId));
        if (args.year !== undefined) clauses.push(cwEquals('year', args.year));
        if (args.period !== undefined) clauses.push(cwEquals('period', args.period));
        if (args.status) clauses.push(cwEquals('status', args.status));
        if (args.dateFrom) clauses.push(...cwDateRange('dateEnd', args.dateFrom, undefined));
        if (args.dateTo) clauses.push(...cwDateRange('dateStart', undefined, args.dateTo));

        const res = await client.get({
          path: '/time/sheets',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: args.fields,
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );

  // 3. Time Entries
  server.registerTool(
    'cw_list_time_entries',
    {
      title: 'List ConnectWise Time Entries',
      description:
        'List ConnectWise PSA time entries (/time/entries) with filters for member, company, ' +
        'ticket/chargeToId, project, timesheet, billable option, date range, and notes text. ' +
        'Includes total actualHours and hoursBilled for the returned page.',
      inputSchema: {
        memberIdentifier: z.string().optional().describe('Member identifier (e.g. "jsmith").'),
        memberId: z.number().int().optional().describe('Numeric member ID.'),
        companyName: z.string().optional().describe('Company name substring match.'),
        companyId: z.number().int().optional().describe('Numeric company ID.'),
        chargeToId: z
          .number()
          .int()
          .optional()
          .describe('ID of the ticket, activity, or charge code the time entry is charged to.'),
        chargeToType: z
          .enum(CHARGE_TO_TYPES)
          .optional()
          .describe('Target record type (ServiceTicket, ProjectTicket, Company, ChargeCode, Activity).'),
        timeSheetId: z.number().int().optional().describe('Numeric timesheet ID (timeSheet/id).'),
        projectId: z.number().int().optional().describe('Numeric project ID (project/id).'),
        billableOption: z
          .enum(BILLABLE_OPTIONS)
          .optional()
          .describe('Billable classification (Billable, DoNotBill, NoCharge, NoDefault).'),
        status: z.string().optional().describe('Time entry status (e.g. "Open", "Billed", "PendingApproval").'),
        dateFrom: z
          .string()
          .optional()
          .describe('Filter timeStart >= dateFrom (YYYY-MM-DD or ISO-8601).'),
        dateTo: z
          .string()
          .optional()
          .describe('Filter timeStart <= dateTo (YYYY-MM-DD or ISO-8601; bare dates include end of day).'),
        notesSearch: z.string().optional().describe('Substring search inside time entry notes.'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('timeStart desc').describe('Sort order (default "timeStart desc").'),
        fields: z.string().optional().describe('Custom comma-separated field list.'),
        full: z.boolean().optional().default(false).describe('Return all TimeEntry fields.'),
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
        if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
        if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
        if (args.chargeToId !== undefined) clauses.push(cwEquals('chargeToId', args.chargeToId));
        if (args.chargeToType) clauses.push(cwEquals('chargeToType', args.chargeToType));
        if (args.timeSheetId !== undefined) clauses.push(cwEquals('timeSheet/id', args.timeSheetId));
        if (args.projectId !== undefined) clauses.push(cwEquals('project/id', args.projectId));
        if (args.billableOption) clauses.push(cwEquals('billableOption', args.billableOption));
        if (args.status) clauses.push(cwEquals('status', args.status));
        clauses.push(...cwDateRange('timeStart', args.dateFrom, args.dateTo));
        if (args.notesSearch) clauses.push(cwLike('notes', args.notesSearch));

        const result = await client.get<Array<Record<string, unknown>>>({
          path: '/time/entries',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: resolveFields(args.fields, args.full, DEFAULT_TIME_ENTRY_FIELDS),
          page: args.page,
          pageSize: args.pageSize,
        });

        let totalActualHours = 0;
        let totalBilledHours = 0;
        if (Array.isArray(result.data)) {
          for (const entry of result.data) {
            if (typeof entry.actualHours === 'number') totalActualHours += entry.actualHours;
            if (typeof entry.hoursBilled === 'number') totalBilledHours += entry.hoursBilled;
          }
        }

        return {
          ...result,
          data: pruneResponseData(result.data),
          pageHoursSummary: {
            actualHours: Number(totalActualHours.toFixed(2)),
            hoursBilled: Number(totalBilledHours.toFixed(2)),
            note: 'Sum covers only entries on this page. Check pagination.hasNextPage for additional pages.',
          },
        };
      })
  );

  // 4. Service Tickets
  server.registerTool(
    'cw_list_tickets',
    {
      title: 'List ConnectWise Service Tickets',
      description:
        'List ConnectWise PSA service tickets (/service/tickets). Excludes closed tickets by default ' +
        '(set includeClosed=true to include them). For project tickets, use cw_list_project_tickets.',
      inputSchema: {
        boardName: z.string().optional().describe('Service board name (exact match).'),
        boardId: z.number().int().optional().describe('Numeric service board ID.'),
        companyName: z.string().optional().describe('Company name substring match.'),
        companyId: z.number().int().optional().describe('Numeric company ID.'),
        statusName: z.string().optional().describe('Ticket status name (exact match, e.g. "New", "In Progress").'),
        ownerIdentifier: z.string().optional().describe('Ticket owner member identifier.'),
        resourceIdentifier: z
          .string()
          .optional()
          .describe('Assigned resource member identifier (matches `resources` field).'),
        priorityName: z.string().optional().describe('Priority name (e.g. "Priority 1 - Emergency Response").'),
        typeName: z.string().optional().describe('Ticket type name.'),
        summarySearch: z.string().optional().describe('Substring search against ticket summary.'),
        includeClosed: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include closed tickets (default false).'),
        updatedAfter: z
          .string()
          .optional()
          .describe('Filter _info/lastUpdated >= timestamp (YYYY-MM-DD or ISO-8601).'),
        enteredFrom: z
          .string()
          .optional()
          .describe('Filter _info/dateEntered >= timestamp (YYYY-MM-DD or ISO-8601).'),
        enteredTo: z
          .string()
          .optional()
          .describe('Filter _info/dateEntered <= timestamp (YYYY-MM-DD or ISO-8601).'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('id desc').describe('Sort order (default "id desc").'),
        fields: z.string().optional().describe('Custom comma-separated field list.'),
        full: z.boolean().optional().default(false).describe('Return all 120 Ticket fields.'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(25),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const clauses: Array<string | undefined> = [];
        if (args.boardName) clauses.push(cwEquals('board/name', args.boardName));
        if (args.boardId !== undefined) clauses.push(cwEquals('board/id', args.boardId));
        if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
        if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
        if (args.statusName) clauses.push(cwEquals('status/name', args.statusName));
        if (args.ownerIdentifier) clauses.push(cwEquals('owner/identifier', args.ownerIdentifier));
        if (args.resourceIdentifier) clauses.push(cwLike('resources', args.resourceIdentifier));
        if (args.priorityName) clauses.push(cwEquals('priority/name', args.priorityName));
        if (args.typeName) clauses.push(cwEquals('type/name', args.typeName));
        if (args.summarySearch) clauses.push(cwLike('summary', args.summarySearch));
        if (!args.includeClosed) clauses.push(cwEquals('closedFlag', false));
        if (args.updatedAfter) clauses.push(...cwDateRange('_info/lastUpdated', args.updatedAfter, undefined));
        clauses.push(...cwDateRange('_info/dateEntered', args.enteredFrom, args.enteredTo));

        const res = await client.get({
          path: '/service/tickets',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: resolveFields(args.fields, args.full, DEFAULT_TICKET_FIELDS),
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );

  // 5. Get Single Ticket (with notes, tasks, and optional time entries)
  server.registerTool(
    'cw_get_ticket',
    {
      title: 'Get ConnectWise Ticket Details',
      description:
        'Fetch full details for a single Service Ticket or Project Ticket by ID, optionally including ' +
        'all unified notes (ticket + time + schedule notes), tasks, and time entries in one call.',
      inputSchema: {
        ticketId: z.number().int().positive().describe('Numeric ConnectWise ticket ID.'),
        recordType: z
          .enum(['service', 'project'])
          .optional()
          .default('service')
          .describe('Whether this is a "service" ticket or "project" ticket (default "service").'),
        includeNotes: z
          .boolean()
          .optional()
          .default(true)
          .describe('Fetch unified ticket/time/schedule notes via /allNotes (default true).'),
        includeTasks: z
          .boolean()
          .optional()
          .default(true)
          .describe('Fetch ticket checklist tasks via /tasks (default true).'),
        includeTimeEntries: z
          .boolean()
          .optional()
          .default(false)
          .describe('Fetch associated /time/entries for this ticket (default false).'),
        includeConfigurations: z
          .boolean()
          .optional()
          .default(false)
          .describe('Fetch attached IT configurations/devices via /configurations (default false).'),
        includeDocuments: z
          .boolean()
          .optional()
          .default(false)
          .describe('Fetch attached document metadata via /system/documents (default false).'),
        notesPageSize: z
          .number()
          .int()
          .min(1)
          .max(250)
          .optional()
          .default(50)
          .describe('Max notes to fetch (default 50).'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const prefix = args.recordType === 'project' ? '/project/tickets' : '/service/tickets';
        const chargeToType = args.recordType === 'project' ? 'ProjectTicket' : 'ServiceTicket';

        const ticketPromise = client.get({
          path: `${prefix}/{id}`,
          pathParams: { id: args.ticketId },
        });

        const notesPromise = args.includeNotes
          ? client
              .get({
                path: `${prefix}/{parentId}/allNotes`,
                pathParams: { parentId: args.ticketId },
                orderBy: 'id desc',
                pageSize: args.notesPageSize,
              })
              .catch((err: unknown) => ({
                error: err instanceof Error ? err.message : String(err),
              }))
          : Promise.resolve(undefined);

        const tasksPromise = args.includeTasks
          ? client
              .get({
                path: `${prefix}/{parentId}/tasks`,
                pathParams: { parentId: args.ticketId },
                pageSize: 100,
              })
              .catch((err: unknown) => ({
                error: err instanceof Error ? err.message : String(err),
              }))
          : Promise.resolve(undefined);

        const timePromise = args.includeTimeEntries
          ? client
              .get({
                path: '/time/entries',
                conditions: joinConditions([
                  cwEquals('chargeToId', args.ticketId),
                  cwEquals('chargeToType', chargeToType),
                ]),
                orderBy: 'timeStart desc',
                fields: DEFAULT_TIME_ENTRY_FIELDS,
                pageSize: 100,
              })
              .catch((err: unknown) => ({
                error: err instanceof Error ? err.message : String(err),
              }))
          : Promise.resolve(undefined);

        const configsPromise = args.includeConfigurations
          ? client
              .get({
                path: `${prefix}/{parentId}/configurations`,
                pathParams: { parentId: args.ticketId },
                pageSize: 100,
              })
              .catch((err: unknown) => ({
                error: err instanceof Error ? err.message : String(err),
              }))
          : Promise.resolve(undefined);

        const docsPromise = args.includeDocuments
          ? client
              .get({
                path: '/system/documents',
                extraQueryParams: {
                  recordType: 'Ticket',
                  recordId: args.ticketId,
                },
                orderBy: 'createdOnDate desc',
                pageSize: 50,
              })
              .catch((err: unknown) => ({
                error: err instanceof Error ? err.message : String(err),
              }))
          : Promise.resolve(undefined);

        const [ticket, notes, tasks, timeEntries, configurations, documents] = await Promise.all([
          ticketPromise,
          notesPromise,
          tasksPromise,
          timePromise,
          configsPromise,
          docsPromise,
        ]);

        return {
          ticket: pruneResponseData(ticket.data),
          ...(notes !== undefined
            ? { notes: 'data' in notes ? { ...notes, data: pruneResponseData(notes.data) } : notes }
            : {}),
          ...(tasks !== undefined
            ? { tasks: 'data' in tasks ? { ...tasks, data: pruneResponseData(tasks.data) } : tasks }
            : {}),
          ...(timeEntries !== undefined
            ? {
                timeEntries:
                  'data' in timeEntries
                    ? { ...timeEntries, data: pruneResponseData(timeEntries.data) }
                    : timeEntries,
              }
            : {}),
          ...(configurations !== undefined
            ? {
                configurations:
                  'data' in configurations
                    ? { ...configurations, data: pruneResponseData(configurations.data) }
                    : configurations,
              }
            : {}),
          ...(documents !== undefined
            ? {
                documents:
                  'data' in documents
                    ? { ...documents, data: pruneResponseData(documents.data) }
                    : documents,
              }
            : {}),
        };
      })
  );

  // 6. Projects
  server.registerTool(
    'cw_list_projects',
    {
      title: 'List ConnectWise Projects',
      description:
        'List ConnectWise PSA projects (/project/projects). Excludes closed projects by default ' +
        '(set includeClosed=true to include them).',
      inputSchema: {
        companyName: z.string().optional().describe('Company name substring match.'),
        companyId: z.number().int().optional().describe('Numeric company ID.'),
        boardName: z.string().optional().describe('Project board name (exact match).'),
        boardId: z.number().int().optional().describe('Numeric project board ID.'),
        statusName: z.string().optional().describe('Project status name (exact match).'),
        managerIdentifier: z.string().optional().describe('Project manager member identifier.'),
        nameSearch: z.string().optional().describe('Substring search against project name.'),
        includeClosed: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include closed projects (default false).'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('id desc').describe('Sort order (default "id desc").'),
        fields: z.string().optional().describe('Custom comma-separated field list.'),
        full: z.boolean().optional().default(false).describe('Return all 68 Project fields.'),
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
        if (args.boardName) clauses.push(cwEquals('board/name', args.boardName));
        if (args.boardId !== undefined) clauses.push(cwEquals('board/id', args.boardId));
        if (args.statusName) clauses.push(cwEquals('status/name', args.statusName));
        if (args.managerIdentifier) clauses.push(cwEquals('manager/identifier', args.managerIdentifier));
        if (args.nameSearch) clauses.push(cwLike('name', args.nameSearch));
        if (!args.includeClosed) clauses.push(cwEquals('closedFlag', false));

        const res = await client.get({
          path: '/project/projects',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: resolveFields(args.fields, args.full, DEFAULT_PROJECT_FIELDS),
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );

  // 7. Project Tickets
  server.registerTool(
    'cw_list_project_tickets',
    {
      title: 'List ConnectWise Project Tickets',
      description:
        'List ConnectWise PSA project tickets (/project/tickets). Excludes closed project tickets by default.',
      inputSchema: {
        projectId: z.number().int().optional().describe('Numeric project ID (project/id).'),
        projectName: z.string().optional().describe('Project name substring match.'),
        phaseId: z.number().int().optional().describe('Numeric project phase ID (phase/id).'),
        boardName: z.string().optional().describe('Project board name (exact match).'),
        companyName: z.string().optional().describe('Company name substring match.'),
        companyId: z.number().int().optional().describe('Numeric company ID.'),
        statusName: z.string().optional().describe('Ticket status name (exact match).'),
        ownerIdentifier: z.string().optional().describe('Owner member identifier.'),
        resourceIdentifier: z.string().optional().describe('Assigned resource member identifier.'),
        summarySearch: z.string().optional().describe('Substring search against summary.'),
        includeClosed: z.boolean().optional().default(false).describe('Include closed project tickets (default false).'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('id desc').describe('Sort order (default "id desc").'),
        fields: z.string().optional().describe('Custom comma-separated field list.'),
        full: z.boolean().optional().default(false).describe('Return all 80 ProjectTicket fields.'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(25),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const clauses: Array<string | undefined> = [];
        if (args.projectId !== undefined) clauses.push(cwEquals('project/id', args.projectId));
        if (args.projectName) clauses.push(cwLike('project/name', args.projectName));
        if (args.phaseId !== undefined) clauses.push(cwEquals('phase/id', args.phaseId));
        if (args.boardName) clauses.push(cwEquals('board/name', args.boardName));
        if (args.companyName) clauses.push(cwLike('company/name', args.companyName));
        if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
        if (args.statusName) clauses.push(cwEquals('status/name', args.statusName));
        if (args.ownerIdentifier) clauses.push(cwEquals('owner/identifier', args.ownerIdentifier));
        if (args.resourceIdentifier) clauses.push(cwLike('resources', args.resourceIdentifier));
        if (args.summarySearch) clauses.push(cwLike('summary', args.summarySearch));
        if (!args.includeClosed) clauses.push(cwEquals('closedFlag', false));

        const res = await client.get({
          path: '/project/tickets',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: resolveFields(args.fields, args.full, DEFAULT_PROJECT_TICKET_FIELDS),
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );

  // 8. Notes (Unified across tickets, projects, companies, contacts, opportunities, POs)
  server.registerTool(
    'cw_get_notes',
    {
      title: 'Get ConnectWise Notes',
      description:
        'Read notes for a ConnectWise service ticket, project ticket, project, company, contact, ' +
        'opportunity, or purchase order. Use "service_ticket_all" or "project_ticket_all" to include ' +
        'ticket notes, time-entry notes, and schedule notes combined.',
      inputSchema: {
        entityType: z
          .enum([
            'service_ticket_all',
            'service_ticket',
            'project_ticket_all',
            'project_ticket',
            'project',
            'company',
            'contact',
            'opportunity',
            'purchase_order',
          ])
          .describe('Which ConnectWise entity to fetch notes for.'),
        entityId: z.number().int().positive().describe('Numeric ID of the parent entity.'),
        search: z.string().optional().describe('Substring search against note text.'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('id desc').describe('Sort order (default "id desc").'),
        fields: z.string().optional().describe('Optional comma-separated field list.'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(50),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const endpointPath = NOTE_ENTITY_ENDPOINTS[args.entityType];
        const clauses: Array<string | undefined> = [];
        if (args.search) clauses.push(cwLike('text', args.search));

        const res = await client.get({
          path: endpointPath,
          pathParams: { parentId: args.entityId },
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: args.fields,
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );

  // 9. Companies
  server.registerTool(
    'cw_list_companies',
    {
      title: 'List ConnectWise Companies',
      description:
        'List ConnectWise PSA companies (/company/companies). Excludes deleted companies by default.',
      inputSchema: {
        nameSearch: z.string().optional().describe('Substring search against company name.'),
        identifier: z.string().optional().describe('Exact company identifier.'),
        statusName: z.string().optional().describe('Company status name (e.g. "Active").'),
        includeDeleted: z.boolean().optional().default(false).describe('Include deleted companies (default false).'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('name asc').describe('Sort order (default "name asc").'),
        fields: z.string().optional().describe('Custom comma-separated field list.'),
        full: z.boolean().optional().default(false).describe('Return all 72 Company fields.'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(1000).optional().default(25),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const clauses: Array<string | undefined> = [];
        if (args.nameSearch) clauses.push(cwLike('name', args.nameSearch));
        if (args.identifier) clauses.push(cwEquals('identifier', args.identifier));
        if (args.statusName) clauses.push(cwEquals('status/name', args.statusName));
        if (!args.includeDeleted) clauses.push(cwEquals('deletedFlag', false));

        const res = await client.get({
          path: '/company/companies',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: resolveFields(args.fields, args.full, DEFAULT_COMPANY_FIELDS),
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );

  // 10. Contacts
  server.registerTool(
    'cw_list_contacts',
    {
      title: 'List ConnectWise Contacts',
      description:
        'List ConnectWise PSA contacts (/company/contacts). Excludes inactive contacts by default ' +
        'and omits sensitive fields from the default projection.',
      inputSchema: {
        companyName: z.string().optional().describe('Company name substring match.'),
        companyId: z.number().int().optional().describe('Numeric company ID.'),
        nameSearch: z.string().optional().describe('Substring search matching firstName or lastName.'),
        includeInactive: z.boolean().optional().default(false).describe('Include inactive contacts (default false).'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        childConditions: z
          .string()
          .optional()
          .describe('Child conditions (e.g. communicationItems/value like "%@acme.com%" for email search).'),
        orderBy: z.string().optional().default('lastName asc').describe('Sort order (default "lastName asc").'),
        fields: z.string().optional().describe('Custom comma-separated field list.'),
        full: z.boolean().optional().default(false).describe('Return all Contact fields.'),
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
        if (args.nameSearch) {
          clauses.push(`(${cwLike('firstName', args.nameSearch)} or ${cwLike('lastName', args.nameSearch)})`);
        }
        if (!args.includeInactive) clauses.push(cwEquals('inactiveFlag', false));

        const res = await client.get({
          path: '/company/contacts',
          conditions: joinConditions(clauses, args.extraConditions),
          childConditions: args.childConditions,
          orderBy: args.orderBy,
          fields: resolveFields(args.fields, args.full, DEFAULT_CONTACT_FIELDS),
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );

  // 11. Schedule Entries
  server.registerTool(
    'cw_list_schedule_entries',
    {
      title: 'List ConnectWise Schedule Entries',
      description:
        'List ConnectWise PSA schedule entries (/schedule/entries) for dispatch, member schedules, ' +
        'or scheduled ticket/activity assignments.',
      inputSchema: {
        memberIdentifier: z.string().optional().describe('Member identifier.'),
        memberId: z.number().int().optional().describe('Numeric member ID.'),
        objectId: z.number().int().optional().describe('Linked ticket or activity ID.'),
        typeName: z.string().optional().describe('Schedule type name (e.g. "S" Service Ticket, "C" Sales Activity).'),
        statusName: z.string().optional().describe('Schedule status name.'),
        dateFrom: z.string().optional().describe('Filter dateStart >= dateFrom (YYYY-MM-DD or ISO-8601).'),
        dateTo: z.string().optional().describe('Filter dateStart <= dateTo (YYYY-MM-DD or ISO-8601).'),
        doneFlag: z.boolean().optional().describe('Filter by doneFlag (true or false; omit for both).'),
        extraConditions: z.string().optional().describe('Additional raw ConnectWise conditions.'),
        orderBy: z.string().optional().default('dateStart asc').describe('Sort order (default "dateStart asc").'),
        fields: z.string().optional().describe('Optional comma-separated field list.'),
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
        if (args.objectId !== undefined) clauses.push(cwEquals('objectId', args.objectId));
        if (args.typeName) clauses.push(cwEquals('type/name', args.typeName));
        if (args.statusName) clauses.push(cwEquals('status/name', args.statusName));
        if (args.doneFlag !== undefined) clauses.push(cwEquals('doneFlag', args.doneFlag));
        clauses.push(...cwDateRange('dateStart', args.dateFrom, args.dateTo));

        const res = await client.get({
          path: '/schedule/entries',
          conditions: joinConditions(clauses, args.extraConditions),
          orderBy: args.orderBy,
          fields: args.fields,
          page: args.page,
          pageSize: args.pageSize,
        });
        return { ...res, data: pruneResponseData(res.data) };
      })
  );
}
