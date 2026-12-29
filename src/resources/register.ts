import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import { cwEquals, joinConditions } from '../api/conditions.js';
import { attachPromptGuardIfSuspicious } from '../api/prompt-guard.js';
import { pruneResponseData, sanitizeUntrustedString } from '../api/prune.js';
import type { ConnectWiseEntityResolver } from '../api/resolver.js';
import { DASHBOARD_APP_URI } from '../tools/helpers.js';

let cachedDashboardHtml: string | undefined;

const MAX_DASHBOARD_HTML_BYTES = 5 * 1024 * 1024; // 5 MiB cap for CONNECTWISE_APP_HTML override

function loadDashboardHtml(): string {
  const override = process.env.CONNECTWISE_APP_HTML?.trim();
  if (override) {
    const ext = path.extname(override).toLowerCase();
    if (ext !== '.html' && ext !== '.htm') {
      throw new Error('CONNECTWISE_APP_HTML must point to an .html or .htm file.');
    }
    if (fs.existsSync(override)) {
      const st = fs.lstatSync(override);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error('CONNECTWISE_APP_HTML must be a regular non-symlink file.');
      }
      if (st.size > MAX_DASHBOARD_HTML_BYTES) {
        throw new Error(`CONNECTWISE_APP_HTML exceeds ${MAX_DASHBOARD_HTML_BYTES} byte limit.`);
      }
      return fs.readFileSync(override, 'utf8');
    }
  }
  if (cachedDashboardHtml !== undefined) {
    return cachedDashboardHtml;
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(__dirname, '../generated/dashboard.html'),
    path.resolve(__dirname, '../../src/generated/dashboard.html'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      cachedDashboardHtml = fs.readFileSync(candidate, 'utf8');
      return cachedDashboardHtml;
    }
  }
  throw new Error(
    `Dashboard MCP App HTML not found. Run "npm run build-ui" first. Checked: ${candidates.join(', ')}`
  );
}

const QUERY_SYNTAX_GUIDE = `# ConnectWise PSA REST API Query Guide (Read-Only MCP)

This MCP server is **strictly read-only** (HTTP GET only) and covers all **1,734 GET endpoints** in ConnectWise Manage / PSA (\`v2026.4\`).

## Choosing the Right Tool
1. **Global Search & Intelligence (multi-endpoint + exact math):**
   - \`cw_global_search\` — search companies, contacts, tickets, projects, and configurations in one call
   - \`cw_member_time_summary\` — billable/utilization breakdown over a date range (member or whole team)
   - \`cw_timesheet_audit\` — missing, open, rejected, pending-approval, and under-hours timesheets
   - \`cw_company_overview\` — 360° client snapshot (agreements, tickets, projects, contacts, invoices, configs)
   - \`cw_get_project_overview\` — project hours burn, phases, overdue deadlines, team, notes, and tickets
   - \`cw_board_health\` — service board queue depth, unassigned/stale tickets, and SLA risk
   - \`cw_agreement_profitability\` — agreement EHR, labor/product costs, gross profit & margin %
   - \`cw_billing_wip_summary\` — unbilled time/expenses + unposted invoices/expenses
   - \`cw_team_availability\` — dispatch capacity & scheduled vs. free hours per member/day
2. **Daily-Driver & Operations Shortcuts:**
   - Core: \`cw_list_members\`, \`cw_list_timesheets\`, \`cw_list_time_entries\`, \`cw_list_tickets\`, \`cw_get_ticket\`, \`cw_list_projects\`, \`cw_list_project_tickets\`, \`cw_get_notes\`, \`cw_list_companies\`, \`cw_list_contacts\`, \`cw_list_schedule_entries\`
   - Finance / Sales / Ops: \`cw_list_agreements\`, \`cw_get_agreement\`, \`cw_list_invoices\`, \`cw_list_expenses\`, \`cw_list_configurations\`, \`cw_list_opportunities\`, \`cw_run_report\`, \`cw_get_audit_trail\`, \`cw_search_knowledge_base\`, \`cw_list_documents\`, \`cw_procurement_tracker\`, \`cw_inspect_workflows\`
3. **Any of the 1,734 GET Endpoints:**
   - \`cw_list_domains\` → \`cw_search_endpoints\` → \`cw_describe_endpoint\` → \`cw_count\` / \`cw_get\`
   - \`cw_get\` supports \`fetchAll: true\` (auto-pagination up to \`maxPages\`), \`stripNulls: true\` (default), and \`omitInfo: true\`.

## \`conditions\` Syntax
- Equality & comparison: \`=\`, \`!=\`, \`<\`, \`<=\`, \`>\`, \`>=\`
- Pattern matching: \`like "%substring%"\`, \`contains "word"\`
- Lists: \`status/name in ("New", "In Progress")\`
- Logical operators: \`and\`, \`or\`, parentheses \`(...)\`
- Nested object properties use **slash** notation (NOT dots):
  - \`company/name="Acme Corp"\`
  - \`member/identifier="jsmith"\`
  - \`board/name="Help Desk"\`
  - \`_info/lastUpdated >= [2026-12-01T00:00:00Z]\`
- Dates MUST be wrapped in square brackets in ISO UTC format:
  - \`timeStart >= [2026-12-01T00:00:00Z] and timeStart <= [2026-12-07T23:59:59Z]\`
- Booleans & nulls:
  - \`closedFlag=false\`
  - \`closedDate=null\` or \`closedDate!=null\`

## Dynamic Lookup Resources & Templates
- Static/Cached Lists: \`connectwise://boards\`, \`connectwise://members/active\`, \`connectwise://reports\`, \`connectwise://custom-fields\`
- Parameterized Templates: \`connectwise://ticket/{id}\`, \`connectwise://company/{id}\`, \`connectwise://project/{id}\`, \`connectwise://member/{identifier}\`, \`connectwise://board/{id}/statuses\`
- Interactive MCP App UI: \`ui://connectwise/dashboard.html\` (attached to \`cw_open_dashboard\` and visual analytics tools)
`;

function parseNumericVar(raw: string | string[] | undefined, label: string): number {
  const str = Array.isArray(raw) ? raw[0] : raw;
  const num = Number.parseInt(str ?? '', 10);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid ${label}: "${String(str ?? '')}". Must be a positive integer.`);
  }
  return num;
}

async function safeSection<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn();
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export function registerResources(
  server: McpServer,
  client: ConnectWiseReadOnlyClient,
  resolver: ConnectWiseEntityResolver
): void {
  // Static + Cached Collection Resources (4)
  server.registerResource(
    'connectwise-query-guide',
    'connectwise://query-guide',
    {
      title: 'ConnectWise PSA Query & Tool Guide',
      description:
        'Reference for ConnectWise REST API conditions syntax, nested slash paths, date brackets, childConditions, pagination, and available tools.',
      mimeType: 'text/markdown',
    },
    async () => ({
      contents: [
        {
          uri: 'connectwise://query-guide',
          mimeType: 'text/markdown',
          text: QUERY_SYNTAX_GUIDE,
        },
      ],
    })
  );

  server.registerResource(
    'connectwise-boards',
    'connectwise://boards',
    {
      title: 'Active ConnectWise Service & Project Boards',
      description:
        'Cached list of active ConnectWise service boards (projectFlag=false) and project boards (projectFlag=true) with IDs.',
      mimeType: 'application/json',
    },
    async () => {
      const boards = pruneResponseData(await resolver.getActiveBoards());
      return {
        contents: [
          {
            uri: 'connectwise://boards',
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                count: boards.length,
                serviceBoards: boards.filter((b) => !b.projectFlag),
                projectBoards: boards.filter((b) => Boolean(b.projectFlag)),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    'connectwise-active-members',
    'connectwise://members/active',
    {
      title: 'Active ConnectWise Members',
      description:
        'Cached list of active ConnectWise staff members (id, identifier, name, title, dailyCapacity, department).',
      mimeType: 'application/json',
    },
    async () => {
      const members = pruneResponseData(await resolver.getActiveMembers());
      return {
        contents: [
          {
            uri: 'connectwise://members/active',
            mimeType: 'application/json',
            text: JSON.stringify({ count: members.length, members }, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    'connectwise-reports',
    'connectwise://reports',
    {
      title: 'Available ConnectWise Built-In Reports',
      description:
        'Cached list of ConnectWise /system/reports reporting views that can be queried via cw_run_report.',
      mimeType: 'application/json',
    },
    async () => {
      const reports = await resolver.getAvailableReports();
      return {
        contents: [
          {
            uri: 'connectwise://reports',
            mimeType: 'application/json',
            text: JSON.stringify(
              { count: reports.length, reports: reports.map((r) => sanitizeUntrustedString(r.name)) },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    'connectwise-custom-fields',
    'connectwise://custom-fields',
    {
      title: 'ConnectWise Custom Fields (User Defined Fields)',
      description:
        'Cached list of ConnectWise /system/userDefinedFields grouped by screenId (captions, types, and dropdown options for writing customFieldConditions).',
      mimeType: 'application/json',
    },
    async () => {
      const fields = await resolver.getCustomFields();
      const byScreen: Record<string, unknown[]> = Object.create(null);
      for (const f of fields) {
        const key = f.screenId || 'Other';
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        (byScreen[key] ??= []).push(pruneResponseData(f));
      }
      return {
        contents: [
          {
            uri: 'connectwise://custom-fields',
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                count: fields.length,
                screenCount: Object.keys(byScreen).length,
                byScreen,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // Interactive MCP App UI Resource (SEP-1865)
  server.registerResource(
    'connectwise-dashboard-ui',
    DASHBOARD_APP_URI,
    {
      title: 'ConnectWise PSA Interactive Dashboard UI',
      description:
        'Self-contained interactive HTML MCP App rendering ConnectWise board health, time/utilization, client 360°, SLA, renewals, workload, and risk dashboards.',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: {
          prefersBorder: false,
          csp: {
            connectDomains: [],
            resourceDomains: [],
          },
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: DASHBOARD_APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: loadDashboardHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
              csp: {
                connectDomains: [],
                resourceDomains: [],
              },
            },
          },
        },
      ],
    })
  );

  // Parameterized Resource Templates (4)
  server.registerResource(
    'connectwise-ticket-template',
    new ResourceTemplate('connectwise://ticket/{id}', { list: undefined }),
    {
      title: 'ConnectWise Service Ticket by ID',
      description: 'Read a service ticket with its unified /allNotes and /tasks by numeric ID.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const id = parseNumericVar(variables.id, 'ticket id');
      const [ticket, notes, tasks] = await Promise.all([
        client.get({ path: '/service/tickets/{id}', pathParams: { id } }),
        safeSection(() =>
          client.get({
            path: '/service/tickets/{parentId}/allNotes',
            pathParams: { parentId: id },
            orderBy: 'id desc',
            pageSize: 50,
          })
        ),
        safeSection(() =>
          client.get({
            path: '/service/tickets/{parentId}/tasks',
            pathParams: { parentId: id },
            pageSize: 100,
          })
        ),
      ]);

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              attachPromptGuardIfSuspicious(
                pruneResponseData({
                  ticket: ticket.data,
                  notes: 'data' in notes ? notes.data : notes,
                  tasks: 'data' in tasks ? tasks.data : tasks,
                })
              ),
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    'connectwise-company-template',
    new ResourceTemplate('connectwise://company/{id}', {
      list: undefined,
      complete: {
        id: async (value) => {
          try {
            const comps = await resolver.searchCompaniesForCompletion(value, 25);
            return comps.map((c) => String(c.id));
          } catch {
            return [];
          }
        },
      },
    }),
    {
      title: 'ConnectWise Company Snapshot by ID',
      description:
        'Read a company profile, active agreements, open ticket count, and primary contacts by numeric company ID.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const id = parseNumericVar(variables.id, 'company id');
      const [company, agreements, openTicketsCount, contacts] = await Promise.all([
        client.get({ path: '/company/companies/{id}', pathParams: { id } }),
        safeSection(() =>
          client.get({
            path: '/finance/agreements',
            conditions: joinConditions([cwEquals('company/id', id), cwEquals('cancelledFlag', false)]),
            fields: 'id,name,type,billAmount,billingCycle,startDate,endDate,noEndingDateFlag',
            pageSize: 50,
          })
        ),
        safeSection(() =>
          client.count({
            path: '/service/tickets',
            conditions: joinConditions([cwEquals('company/id', id), cwEquals('closedFlag', false)]),
          })
        ),
        safeSection(() =>
          client.get({
            path: '/company/contacts',
            conditions: joinConditions([cwEquals('company/id', id), cwEquals('inactiveFlag', false)]),
            fields: 'id,firstName,lastName,title,defaultFlag,defaultPhoneNbr,communicationItems',
            orderBy: 'defaultFlag desc, lastName asc',
            pageSize: 15,
          })
        ),
      ]);

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              attachPromptGuardIfSuspicious(
                pruneResponseData({
                  company: company.data,
                  activeAgreements: 'data' in agreements ? agreements.data : agreements,
                  openServiceTicketsCount:
                    'count' in openTicketsCount ? openTicketsCount.count : openTicketsCount,
                  contacts: 'data' in contacts ? contacts.data : contacts,
                })
              ),
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    'connectwise-project-template',
    new ResourceTemplate('connectwise://project/{id}', { list: undefined }),
    {
      title: 'ConnectWise Project Snapshot by ID',
      description: 'Read a project profile with its phases, team members, and recent notes by numeric ID.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const id = parseNumericVar(variables.id, 'project id');
      const [project, phases, teamMembers, notes] = await Promise.all([
        client.get({ path: '/project/projects/{id}', pathParams: { id } }),
        safeSection(() =>
          client.get({
            path: '/project/projects/{parentId}/phases',
            pathParams: { parentId: id },
            orderBy: 'wbsCode asc',
            pageSize: 100,
          })
        ),
        safeSection(() =>
          client.get({
            path: '/project/projects/{parentId}/teamMembers',
            pathParams: { parentId: id },
            pageSize: 100,
          })
        ),
        safeSection(() =>
          client.get({
            path: '/project/projects/{parentId}/notes',
            pathParams: { parentId: id },
            orderBy: 'id desc',
            pageSize: 20,
          })
        ),
      ]);

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              attachPromptGuardIfSuspicious(
                pruneResponseData({
                  project: project.data,
                  phases: 'data' in phases ? phases.data : phases,
                  teamMembers: 'data' in teamMembers ? teamMembers.data : teamMembers,
                  notes: 'data' in notes ? notes.data : notes,
                })
              ),
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    'connectwise-member-template',
    new ResourceTemplate('connectwise://member/{identifier}', {
      list: undefined,
      complete: {
        identifier: async (value) => {
          try {
            const members = await resolver.getActiveMembers();
            const lower = value.trim().toLowerCase();
            return members
              .map((m) => sanitizeUntrustedString(m.identifier))
              .filter((ident) => ident.toLowerCase().startsWith(lower))
              .slice(0, 25);
          } catch {
            return [];
          }
        },
      },
    }),
    {
      title: 'ConnectWise Member Profile & Recent Timesheets',
      description: 'Read an active member profile and their 4 most recent timesheets by member identifier.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const rawIdent = Array.isArray(variables.identifier)
        ? variables.identifier[0]
        : variables.identifier;
      const ident = rawIdent?.trim();
      if (!ident) throw new Error('Member identifier is required.');

      const member = await resolver.resolveMember({ memberIdentifier: ident });
      const recentTimesheets = await safeSection(() =>
        client.get({
          path: '/time/sheets',
          conditions: cwEquals('member/id', member.id),
          orderBy: 'dateStart desc',
          pageSize: 4,
        })
      );

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              pruneResponseData({
                member,
                recentTimesheets:
                  'data' in recentTimesheets ? recentTimesheets.data : recentTimesheets,
              }),
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    'connectwise-board-statuses-template',
    new ResourceTemplate('connectwise://board/{id}/statuses', {
      list: undefined,
      complete: {
        id: async (value) => {
          try {
            const boards = await resolver.getActiveBoards();
            const q = value.trim().toLowerCase();
            return boards
              .filter(
                (b) =>
                  !q || String(b.id).startsWith(q) || b.name.toLowerCase().includes(q)
              )
              .map((b) => String(b.id))
              .slice(0, 25);
          } catch {
            return [];
          }
        },
      },
    }),
    {
      title: 'ConnectWise Board Statuses by Board ID',
      description: 'Cached active statuses (id, name, sortOrder, closedStatus) for a service board.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const id = parseNumericVar(variables.id, 'board id');
      const statuses = await resolver.getBoardStatuses(id);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                boardId: id,
                count: statuses.length,
                statuses: pruneResponseData(statuses),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    'connectwise-agreement-template',
    new ResourceTemplate('connectwise://agreement/{id}', { list: undefined }),
    {
      title: 'ConnectWise Agreement & Active Additions by ID',
      description: 'Read a ConnectWise agreement header and its active recurring additions by numeric ID.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const id = parseNumericVar(variables.id, 'agreement id');
      const [agreement, additions] = await Promise.all([
        client.get({ path: '/finance/agreements/{id}', pathParams: { id } }),
        safeSection(() =>
          client.getAll<Record<string, unknown>>({
            path: '/finance/agreements/{parentId}/additions',
            pathParams: { parentId: id },
            conditions: 'cancelledDate=null',
            pageSize: 500,
            maxPages: 2,
          })
        ),
      ]);

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              pruneResponseData({
                agreement: agreement.data,
                activeAdditions: 'data' in additions ? additions.data : additions,
              }),
              null,
              2
            ),
          },
        ],
      };
    }
  );
}
