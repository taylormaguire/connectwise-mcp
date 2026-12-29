import { completable } from '@modelcontextprotocol/sdk/server/completable.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { sanitizeUntrustedString } from '../api/prune.js';
import type { ConnectWiseEntityResolver } from '../api/resolver.js';

/**
 * Sanitizes untrusted prompt arguments & autocomplete labels against ASCII smuggling,
 * BiDi overrides, ANSI escapes, and multi-line quote-breakout prompt injection.
 */
export function sanitizePromptArg(raw: string, maxLen = 120): string {
  return sanitizeUntrustedString(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/["`]/g, '')
    .trim()
    .slice(0, maxLen);
}

function defaultLast7Days(): { from: string; to: string } {
  const now = new Date();
  const to = now.toISOString().slice(0, 10);
  const fromDate = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
  const from = fromDate.toISOString().slice(0, 10);
  return { from, to };
}

export function registerPrompts(
  server: McpServer,
  resolver?: ConnectWiseEntityResolver
): void {
  // Automatically sanitize all incoming prompt string arguments across every registered prompt
  const origRegisterPrompt = server.registerPrompt.bind(server);
  const safeServer = {
    registerPrompt: ((name: string, config: unknown, cb: (args: Record<string, unknown>, extra?: unknown) => unknown) =>
      (origRegisterPrompt as (n: string, c: unknown, fn: unknown) => unknown)(
        name,
        config,
        (args: Record<string, unknown>, extra?: unknown) => {
          const cleaned: Record<string, unknown> = {};
          if (args && typeof args === 'object') {
            for (const [k, v] of Object.entries(args)) {
              cleaned[k] = typeof v === 'string' ? sanitizePromptArg(v) : v;
            }
          }
          return cb(cleaned, extra);
        }
      )) as McpServer['registerPrompt'],
  };

  const completeMembers = async (value: string | undefined): Promise<string[]> => {
    if (!resolver) return [];
    try {
      const members = await resolver.getActiveMembers();
      const q = (value ?? '').trim().toLowerCase();
      return members
        .filter(
          (m) =>
            !q ||
            m.identifier.toLowerCase().includes(q) ||
            `${m.firstName ?? ''} ${m.lastName ?? ''}`.toLowerCase().includes(q)
        )
        .map((m) => sanitizePromptArg(m.identifier, 64))
        .filter(Boolean)
        .slice(0, 25);
    } catch {
      return [];
    }
  };

  const completeBoards = async (value: string | undefined): Promise<string[]> => {
    if (!resolver) return [];
    try {
      const boards = await resolver.getActiveBoards({ projectFlag: false });
      const q = (value ?? '').trim().toLowerCase();
      return boards
        .filter((b) => !q || b.name.toLowerCase().includes(q))
        .map((b) => sanitizePromptArg(b.name, 80))
        .filter(Boolean)
        .slice(0, 25);
    } catch {
      return [];
    }
  };

  const completeCompanies = async (value: string | undefined): Promise<string[]> => {
    if (!resolver) return [];
    try {
      const comps = await resolver.searchCompaniesForCompletion(value ?? '', 25);
      return comps.map((c) => sanitizePromptArg(c.name, 80)).filter(Boolean);
    } catch {
      return [];
    }
  };

  const memberField = (desc: string) => completable(z.string().describe(desc), completeMembers);
  const optionalMemberField = (desc: string) =>
    completable(z.string().optional().describe(desc), completeMembers);
  const boardField = (desc: string) => completable(z.string().describe(desc), completeBoards);
  const optionalBoardField = (desc: string) =>
    completable(z.string().optional().describe(desc), completeBoards);
  const companyField = (desc: string) => completable(z.string().describe(desc), completeCompanies);
  const optionalCompanyField = (desc: string) =>
    completable(z.string().optional().describe(desc), completeCompanies);

  // 1. Weekly Time & Utilization Review
  safeServer.registerPrompt(
    'weekly-time-review',
    {
      title: 'Weekly Time & Utilization Review',
      description:
        'Generate a structured time, billable utilization, and timesheet review for a member or the whole team.',
      argsSchema: {
        member: optionalMemberField(
          'Optional member identifier or name (omit for full team review).'
        ),
        dateFrom: z
          .string()
          .optional()
          .describe('Start date YYYY-MM-DD (defaults to 7 days ago).'),
        dateTo: z
          .string()
          .optional()
          .describe('End date YYYY-MM-DD (defaults to today).'),
      },
    },
    async (args) => {
      const defaults = defaultLast7Days();
      const from = args.dateFrom?.trim() || defaults.from;
      const to = args.dateTo?.trim() || defaults.to;
      const scopeText = args.member?.trim()
        ? `member "${args.member.trim()}"`
        : 'the entire active team';

      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Run a comprehensive read-only ConnectWise time & utilization review for ${scopeText} ` +
                `from ${from} through ${to}.\n\n` +
                `Steps:\n` +
                `1. Call \`cw_member_time_summary\` with dateFrom="${from}", dateTo="${to}"` +
                `${args.member?.trim() ? `, memberSearch="${args.member.trim()}"` : ''}, includeTimesheets=true.\n` +
                `2. If reviewing a single member, also call \`cw_list_time_entries\` to inspect recent entries for missing or vague notes.\n` +
                `3. Present a clear summary covering:\n` +
                `   - Total hours, billable vs. DoNotBill / NoCharge split, billable %, and utilization vs. daily capacity\n` +
                `   - Timesheet approval status & any gaps by day\n` +
                `   - Top companies and work types by hours\n` +
                `   - Notable anomalies (low-hour days, unsubmitted sheets, entries without notes).`,
            },
          },
        ],
      };
    }
  );

  // 2. Timesheet Compliance Audit
  safeServer.registerPrompt(
    'timesheet-compliance-audit',
    {
      title: 'Timesheet Compliance Audit',
      description:
        'Audit active team timesheets to flag missing, open, rejected, pending-approval, or under-target sheets.',
      argsSchema: {
        dateFrom: z.string().optional().describe('Period start YYYY-MM-DD (defaults to 7 days ago).'),
        dateTo: z.string().optional().describe('Period end YYYY-MM-DD (defaults to today).'),
        minHours: z
          .string()
          .optional()
          .describe('Optional minimum expected hours threshold (e.g. "40").'),
        department: z.string().optional().describe('Optional department name filter.'),
      },
    },
    async (args) => {
      const defaults = defaultLast7Days();
      const from = args.dateFrom?.trim() || defaults.from;
      const to = args.dateTo?.trim() || defaults.to;
      const minHoursClause = args.minHours?.trim()
        ? `, minExpectedHours=${args.minHours.trim()}`
        : '';
      const deptClause = args.department?.trim()
        ? `, departmentName="${args.department.trim()}"`
        : '';

      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Audit ConnectWise timesheet compliance from ${from} to ${to}.\n\n` +
                `Steps:\n` +
                `1. Call \`cw_timesheet_audit\` with dateFrom="${from}", dateTo="${to}"${minHoursClause}${deptClause}.\n` +
                `2. Produce an actionable summary table highlighting:\n` +
                `   - Missing timesheets (required active members with no sheet)\n` +
                `   - Rejected timesheets requiring correction\n` +
                `   - Open / unsubmitted timesheets\n` +
                `   - Pending-approval timesheets waiting on managers\n` +
                `   - Any sheets under the minimum expected hour threshold.`,
            },
          },
        ],
      };
    }
  );

  // 3. Service Board Ticket Triage
  safeServer.registerPrompt(
    'ticket-triage',
    {
      title: 'Service Board Ticket Triage Brief',
      description:
        'Inspect a ConnectWise service board queue, highlight SLA risks, unassigned and stale tickets, and inspect top items.',
      argsSchema: {
        board: boardField('Service board name (exact or partial) or numeric board ID.'),
        staleDays: z
          .string()
          .optional()
          .describe('Days without updates before a ticket is flagged stale (default "7").'),
      },
    },
    async (args) => {
      const stale = args.staleDays?.trim() || '7';
      const isNumeric = /^\d+$/.test(args.board.trim());
      const boardArg = isNumeric
        ? `boardId=${args.board.trim()}`
        : `boardName="${args.board.trim()}"`;

      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Perform a read-only ticket triage review for service board ${args.board.trim()}.\n\n` +
                `Steps:\n` +
                `1. Call \`cw_board_health\` with ${boardArg}, staleDays=${stale}.\n` +
                `2. For the top 3–5 highest-priority unassigned or SLA-at-risk tickets, call \`cw_get_ticket\` (with includeNotes=true) to understand their latest context.\n` +
                `3. Deliver a concise triage brief:\n` +
                `   - Queue snapshot (total open, breakdown by status, priority, and owner workload)\n` +
                `   - Immediate attention items (SLA-at-risk & high-priority unassigned tickets with latest note summary)\n` +
                `   - Stale tickets (${stale}+ days untouched) needing follow-up or closure.`,
            },
          },
        ],
      };
    }
  );

  // 4. Client QBR Prep
  safeServer.registerPrompt(
    'client-qbr-prep',
    {
      title: 'Client QBR / Account Review Prep',
      description:
        'Assemble an executive 360° account review covering agreements, tickets, projects, aging hardware warranties, and invoices.',
      argsSchema: {
        company: companyField('Client company name (exact or partial) or numeric company ID.'),
        daysBack: z
          .string()
          .optional()
          .describe('Lookback window in days for ticket/time activity (default "90").'),
      },
    },
    async (args) => {
      const days = Number.parseInt(args.daysBack?.trim() || '90', 10) || 90;
      const fromDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
      const today = new Date().toISOString().slice(0, 10);
      const warrantyHorizon = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
      const isNumeric = /^\d+$/.test(args.company.trim());
      const compArg = isNumeric
        ? `companyId=${args.company.trim()}`
        : `companyName="${args.company.trim()}"`;

      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Prepare an executive Quarterly Business Review (QBR) brief for client "${args.company.trim()}" ` +
                `covering the last ${days} days (${fromDate} to ${today}).\n\n` +
                `Steps:\n` +
                `1. Call \`cw_company_overview\` with ${compArg}.\n` +
                `2. For each active agreement returned, call \`cw_get_agreement\` to review recurring additions and coverage.\n` +
                `3. Call \`cw_list_configurations\` for this company with warrantyExpiringBefore="${warrantyHorizon}" to surface aging/expiring hardware.\n` +
                `4. Call \`cw_member_time_summary\` with dateFrom="${fromDate}", dateTo="${today}" and companyName to see total hours invested.\n` +
                `5. Synthesize an executive QBR report covering: Account Profile & Key Contacts, Active Agreements & MRR, Service & Support Load (${days}d hours + open tickets), Active Projects, Expiring Hardware/Configurations, Billing/AR Status, and Recommended Talking Points.`,
            },
          },
        ],
      };
    }
  );

  // 5. Project Status Brief
  safeServer.registerPrompt(
    'project-status-brief',
    {
      title: 'Project Status & Health Brief',
      description:
        'Generate an executive project status brief with hours burn, phase milestones, overdue items, and ticket progress.',
      argsSchema: {
        projectId: z.string().describe('Numeric ConnectWise project ID.'),
      },
    },
    async (args) => {
      const pid = String(args.projectId ?? '').trim();
      if (!/^\d+$/.test(pid)) {
        throw new Error(`Invalid projectId "${pid}". Must be a positive integer.`);
      }
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Generate a concise executive status report for ConnectWise project #${pid}.\n\n` +
                `Steps:\n` +
                `1. Call \`cw_get_project_overview\` with projectId=${pid}, includeNotes=true, includeTickets=true.\n` +
                `2. Optionally inspect any blocked or high-priority open project tickets using \`cw_get_ticket\` (recordType="project").\n` +
                `3. Present: Overall Status (Green/Yellow/Red assessment), Hours & Budget Burn, Phase & Milestone Progress (flagging overdue phases), Open vs. Closed Ticket Breakdown by owner, Recent Project Notes, and Risks/Next Steps.`,
            },
          },
        ],
      };
    }
  );

  // 6. Morning Dispatch Brief
  safeServer.registerPrompt(
    'morning-dispatch-brief',
    {
      title: 'Morning Dispatch & Service Manager Brief',
      description:
        'Start-of-day service desk huddle: reviews SLA risks, unassigned queue items, technician workload balance, and today\'s scheduling bandwidth.',
      argsSchema: {
        board: z
          .string()
          .optional()
          .describe('Optional primary service board name or ID to inspect first.'),
        department: z.string().optional().describe('Optional service department filter.'),
      },
    },
    async (args) => {
      const today = new Date().toISOString().slice(0, 10);
      const deptClause = args.department?.trim()
        ? `, departmentName="${args.department.trim()}"`
        : '';
      const boardStep = args.board?.trim()
        ? `1. Call \`cw_board_health\` for board "${args.board.trim()}" (staleDays=5).\n`
        : `1. Read \`connectwise://boards\` and call \`cw_board_health\` on the primary active service board.\n`;

      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Generate a crisp Morning Dispatch Brief for ${today}.\n\n` +
                `Steps:\n` +
                boardStep +
                `2. Call \`cw_tech_workload\` (includeProjectTickets=true${deptClause}) to compare open ticket counts, SLA breaches, and logged hours across techs.\n` +
                `3. Call \`cw_team_availability\` with dateFrom="${today}", dateTo="${today}"${deptClause} to see who has open dispatch hours today.\n` +
                `4. Summarize: Top SLA-at-risk & unassigned tickets, Overloaded vs. Available technicians, and concrete dispatch assignment recommendations.`,
            },
          },
        ],
      };
    }
  );

  // 7. Month-End Billing Prep
  safeServer.registerPrompt(
    'month-end-billing-prep',
    {
      title: 'Month-End Billing & Time Hygiene Prep',
      description:
        'Pre-invoicing readiness checklist combining unbilled WIP, unposted invoices/expenses, timesheet compliance, and time entry quality anomalies.',
      argsSchema: {
        dateFrom: z.string().optional().describe('Billing period start YYYY-MM-DD (defaults to 30 days ago).'),
        dateTo: z.string().optional().describe('Billing period end YYYY-MM-DD (defaults to today).'),
      },
    },
    async (args) => {
      const now = new Date();
      const to = args.dateTo?.trim() || now.toISOString().slice(0, 10);
      const from =
        args.dateFrom?.trim() ||
        new Date(now.getTime() - 29 * 86_400_000).toISOString().slice(0, 10);

      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Run a Month-End Billing Readiness Audit covering ${from} through ${to}.\n\n` +
                `Steps:\n` +
                `1. Call \`cw_billing_wip_summary\` with dateFrom="${from}", dateTo="${to}", includeUnpostedInvoices=true, includeUnpostedExpenses=true.\n` +
                `2. Call \`cw_timesheet_audit\` with dateFrom="${from}", dateTo="${to}" to find missing, open, rejected, or pending-approval timesheets.\n` +
                `3. Call \`cw_time_entry_audit\` with dateFrom="${from}", dateTo="${to}" to catch blank/short client notes, overlapping entries, deducted hours, and stale unapproved time.\n` +
                `4. Deliver a prioritized billing-prep checklist organized by: Revenue Waiting to Bill, Unposted Batches, Timesheet Blockers by Tech, and Time Entries Needing Cleanup.`,
            },
          },
        ],
      };
    }
  );

  // 8. Renewal & Account Risk Review
  safeServer.registerPrompt(
    'renewal-review',
    {
      title: 'Renewal Radar & Client Risk Review',
      description:
        'Reviews upcoming 90-day agreement renewals, expiring hardware warranties, project deadlines, and highest-risk accounts.',
      argsSchema: {
        daysAhead: z.string().optional().describe('Lookahead days (default "90").'),
      },
    },
    async (args) => {
      const days = args.daysAhead?.trim() || '90';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Run an executive Renewal & Account Risk Review for the next ${days} days.\n\n` +
                `Steps:\n` +
                `1. Call \`cw_renewal_radar\` with daysAhead=${days}, includePastDueDays=30.\n` +
                `2. Call \`cw_client_risk_radar\` (limit=15) to identify accounts combining SLA breaches, stale tickets, and overdue AR.\n` +
                `3. Cross-reference any client that appears on BOTH the renewal radar AND risk radar.\n` +
                `4. Present: Urgent (<30d & expired) Agreement Renewals with at-risk MRR, Expiring Hardware Warranties, Highest-Risk Accounts, and Recommended Account Manager Actions.`,
            },
          },
        ],
      };
    }
  );

  // 9. Service Desk Noise Reduction Audit
  safeServer.registerPrompt(
    'service-noise-audit',
    {
      title: 'Service Desk Noise-Reduction & Pareto Audit',
      description:
        'Identifies the noisiest boards, top 20% clients generating the most tickets/hours, recurring Type/SubType/Item categories, and over-budget hour burners.',
      argsSchema: {
        daysBack: z.string().optional().describe('Lookback window in days (default "30").'),
        excludeBoards: z
          .string()
          .optional()
          .describe('Optional comma-separated board substrings to exclude (e.g. "Alerts,Patching").'),
      },
    },
    async (args) => {
      const days = Number.parseInt(args.daysBack?.trim() || '30', 10) || 30;
      const to = new Date().toISOString().slice(0, 10);
      const from = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
      const excl = args.excludeBoards?.trim()
        ? `, excludeBoards=${JSON.stringify(args.excludeBoards.split(',').map((s) => s.trim()).filter(Boolean))}`
        : '';

      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Run a Service Desk Noise-Reduction & Pareto Analysis for the last ${days} days (${from} to ${to}).\n\n` +
                `Steps:\n` +
                `1. Call \`cw_service_noise_report\` with dateFrom="${from}", dateTo="${to}"${excl}.\n` +
                `2. For the #1 or #2 top hour-burner tickets, optionally call \`cw_get_ticket\` (includeNotes=true) to see why they consumed so many hours.\n` +
                `3. Deliver a concise Noise-Reduction Action Plan covering:\n` +
                `   - Automated/Alert board volume vs. human service desk volume\n` +
                `   - Top 5 noisiest clients (ticket % & hours %)\n` +
                `   - Top recurring Type/SubType/Item root causes ripe for automation or KB articles\n` +
                `   - Over-budget / highest hour-burner tickets and concrete next steps.`,
            },
          },
        ],
      };
    }
  );

  // 10. Technician Daily Standup
  safeServer.registerPrompt(
    'daily-standup',
    {
      title: 'Technician Daily Standup Brief',
      description:
        'Prepares a focused daily standup brief for a technician: yesterday/today time, today/tomorrow schedule, client-waiting tickets, SLA risks, and timesheet status.',
      argsSchema: {
        member: memberField('Member identifier or name (e.g. "jsmith" or "Alex").'),
        date: z.string().optional().describe('Optional target date YYYY-MM-DD (defaults to today).'),
      },
    },
    async (args) => {
      const dateClause = args.date?.trim() ? `, date="${args.date.trim()}"` : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Prepare a concise Daily Standup Brief for "${args.member.trim()}".\n\n` +
                `Steps:\n` +
                `1. Call \`cw_member_daily_brief\` with memberSearch="${args.member.trim()}"${dateClause}.\n` +
                `2. If any assigned ticket is flagged with customerUpdatedFlag=true (client waiting on us) or isInSla=false, call \`cw_get_ticket\` on the top 1–2 urgent ones.\n` +
                `3. Format as a crisp standup summary:\n` +
                `   - **Yesterday / Recent Work** (hours logged & key items)\n` +
                `   - **Today's Schedule & Top Priorities** (client replies waiting + SLA risks first)\n` +
                `   - **Open Project Tasks & Timesheet Status**.`,
            },
          },
        ],
      };
    }
  );

  // 11. Accounts Receivable (AR) Collections Review
  safeServer.registerPrompt(
    'ar-collections-review',
    {
      title: 'Accounts Receivable (AR) Aging & Collections Review',
      description:
        'Reviews unpaid invoice aging buckets (Current, 1-30d, 31-60d, 61-90d, 90+d) and drills into top past-due client accounts.',
      argsSchema: {
        company: z.string().optional().describe('Optional single company name to inspect.'),
      },
    },
    async (args) => {
      const compClause = args.company?.trim()
        ? ` with companyName="${args.company.trim()}"`
        : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Run a read-only Accounts Receivable (AR) Aging & Collections Review.\n\n` +
                `Steps:\n` +
                `1. Call \`cw_ar_aging_report\`${compClause}.\n` +
                `2. For the top 2–3 companies with 60+ or 90+ day overdue balances, call \`cw_company_overview\` to check open ticket friction and active agreements before outreach.\n` +
                `3. Summarize: Aging Bucket Totals, Highest-Priority Collections Accounts (with billing contacts & active service context), and Recommended Outreach Priority.`,
            },
          },
        ],
      };
    }
  );

  // 12. Sales Pipeline & Forecast Review
  safeServer.registerPrompt(
    'sales-pipeline-review',
    {
      title: 'Sales Pipeline & Weighted Forecast Review',
      description:
        'Reviews open ConnectWise opportunities, weighted revenue forecast by stage/rep/month, recurring MRR pipeline, and past-due close dates.',
      argsSchema: {
        salesRep: z.string().optional().describe('Optional primary sales rep identifier filter.'),
      },
    },
    async (args) => {
      const repClause = args.salesRep?.trim()
        ? ` with primarySalesRepIdentifier="${args.salesRep.trim()}"`
        : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Run a Sales Pipeline & Weighted Forecast Review.\n\n` +
                `Steps:\n` +
                `1. Call \`cw_sales_pipeline\`${repClause}.\n` +
                `2. For the top 2–3 highest weighted-revenue or past-due opportunities, call \`cw_list_opportunities\` with opportunityId to review recent sales notes.\n` +
                `3. Deliver a concise forecast brief: Total vs. Weighted Pipeline, Recurring MRR Pipeline, Funnel by Stage & Rep, Monthly Close Forecast, and Past-Due Deals Needing Follow-Up.`,
            },
          },
        ],
      };
    }
  );

  // 13. Pax8 ↔ ConnectWise License & Billing Reconciliation
  safeServer.registerPrompt(
    'pax8-billing-reconciliation',
    {
      title: 'Pax8 ↔ ConnectWise License & Billing Reconciliation',
      description:
        'Cross-reconciles active Pax8 subscriptions (via the Pax8 MCP server) against ConnectWise Agreement Additions to catch underbilled seats, unbilled subscriptions, overbilling, and unit-cost drift.',
      argsSchema: {
        company: z
          .string()
          .optional()
          .describe('Optional single client company name to reconcile (omit for multi-client audit).'),
      },
    },
    async (args) => {
      const scopeText = args.company?.trim()
        ? `for client "${args.company.trim()}"`
        : 'across active clients';
      const cwCompArg = args.company?.trim() ? `, companyName="${args.company.trim()}"` : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Run a strictly read-only Pax8 ↔ ConnectWise PSA license & billing reconciliation ${scopeText}.\n\n` +
                `Steps:\n` +
                `1. Query the connected **Pax8 MCP server** for companies and their active subscriptions (or latest invoice line items) — collecting companyName, productName, vendorSku/productId, quantity, unitCost/price, billingTerm, status, and subscriptionId.\n` +
                `2. If any Pax8 company or product names differ from ConnectWise naming, check existing saved aliases with \`cw_manage_reconciliation_mappings\` (action="list", vendor="pax8").\n` +
                `3. Call \`cw_reconcile_subscriptions\` with vendor="pax8"${cwCompArg} and pass the Pax8 rows in \`vendorItems\`.\n` +
                `4. Present a clear Billing Leakage & Reconciliation Action Report:\n` +
                `   - **Executive Impact:** Monthly & Annualized Revenue Leakage, Unrecovered Cost, Overbilling Risk.\n` +
                `   - **Priority Fixes (UNDERBILLED / UNBILLED_IN_CW / NEGATIVE_MARGIN):** Exact client, agreement, Pax8 product, Pax8 seats vs. CW seats, and $/mo impact.\n` +
                `   - **Credit Risks (OVERBILLED / ORPHANED_IN_CW):** Excess seats billed in CW.\n` +
                `   - **Cost Drift:** Matched quantities whose CW unitCost is out of sync with Pax8.\n` +
                `   - Offer to save any confirmed product/company name mappings locally via \`cw_manage_reconciliation_mappings\` for faster future runs (without modifying ConnectWise).`,
            },
          },
        ],
      };
    }
  );

  // 14. Client-Safe Printable QBR Executive Pack
  safeServer.registerPrompt(
    'qbr-executive-pack',
    {
      title: 'Generate Client-Safe Printable QBR Pack',
      description:
        'Generates a branded, client-safe HTML/print-to-PDF Quarterly Business Review report (stripping internal notes, labor costs, and EHR margins).',
      argsSchema: {
        company: companyField('Client company name or numeric ID.'),
        days: z.string().optional().describe('Lookback window in days (default "90").'),
        mspName: z.string().optional().describe('Your MSP brand name for the cover header.'),
      },
    },
    async (args) => {
      const days = Math.max(30, Math.min(365, Number.parseInt(args.days ?? '90', 10) || 90));
      const today = new Date().toISOString().slice(0, 10);
      const fromDate = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
      const isId = /^\d+$/.test(args.company.trim());
      const compArg = isId
        ? `companyId=${args.company.trim()}`
        : `companyName="${args.company.trim()}"`;
      const mspArg = args.mspName?.trim() ? `, mspName="${args.mspName.trim()}"` : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Generate a client-safe Quarterly Business Review (QBR) pack for "${args.company.trim()}" (${fromDate} to ${today}).\n\n` +
                `Steps:\n` +
                `1. Call \`cw_generate_qbr_pack\` with ${compArg}, dateFrom="${fromDate}", dateTo="${today}", excludeBoards=["Alerts", "Patching"], saveReport=true${mspArg}.\n` +
                `2. Share the clickable link to the saved printable HTML report and summarize the key client-facing talking points (SLA attainment, ticket volume & top support categories, active projects, hardware/warranty refresh schedule, and next-quarter priorities).\n` +
                `3. Keep the summary 100% client-safe (no internal labor costs, EHR margins, or internal notes).`,
            },
          },
        ],
      };
    }
  );

  // 15. Executive Operations Digest & Trend Pulse
  safeServer.registerPrompt(
    'executive-digest',
    {
      title: 'Executive Operations Digest & KPI Snapshot',
      description:
        'Captures a fresh local KPI snapshot, compares deltas vs. the prior snapshot, and reviews 14-day ticket velocity and daily hours trends.',
      argsSchema: {
        excludeBoards: z
          .string()
          .optional()
          .describe('Optional comma-separated automated board substrings to exclude (e.g. "Alerts,Patching").'),
      },
    },
    async (args) => {
      const excl = args.excludeBoards?.trim()
        ? args.excludeBoards
            .split(',')
            .map((s) => `"${s.trim()}"`)
            .filter((s) => s !== '""')
            .join(', ')
        : '"Alerts", "Patching"';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Generate an Executive ConnectWise PSA Digest with longitudinal deltas and 14-day velocity trends.\n\n` +
                `Steps:\n` +
                `1. Call \`cw_capture_snapshot\` with excludeBoards=[${excl}] to record today's KPIs into local SQLite and compute deltas vs. the previous snapshot.\n` +
                `2. Call \`cw_kpi_trends\` with days=14, excludeBoards=[${excl}] to inspect daily tickets opened vs. closed and daily billable hours.\n` +
                `3. Summarize: Headline KPIs & Deltas (Backlog, Clients Waiting, 30d SLA, AR/90+d, Pipeline, Expiring MRR, 7d Hours), Backlog Burn-Up/Burn-Down Velocity, and Top 3 Leadership Focus Items.`,
            },
          },
        ],
      };
    }
  );

  // 16. Portfolio Agreement Profitability & EHR Review
  safeServer.registerPrompt(
    'portfolio-profitability-review',
    {
      title: 'Portfolio Agreement Profitability & EHR Matrix Review',
      description:
        'Ranks all active managed client agreements by Effective Hourly Rate (EHR), Tool COGS, Labor Cost, and Gross Margin % to expose underwater accounts.',
      argsSchema: {
        days: z.string().optional().describe('Lookback window in days (default "30").'),
        targetEhr: z.string().optional().describe('Target Effective Hourly Rate in $/hr (default "125").'),
        agreementType: z.string().optional().describe('Optional agreement type substring filter.'),
      },
    },
    async (args) => {
      const days = Math.max(7, Math.min(365, Number.parseInt(args.days ?? '30', 10) || 30));
      const targetEhr = Number.parseFloat(args.targetEhr ?? '125') || 125;
      const today = new Date().toISOString().slice(0, 10);
      const fromDate = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
      const typeArg = args.agreementType?.trim()
        ? `, agreementType=${JSON.stringify(args.agreementType.trim())}`
        : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Run a Portfolio Agreement Profitability & EHR Review (${fromDate} to ${today}, target EHR $${targetEhr}/hr).\n\n` +
                `Steps:\n` +
                `1. Call \`cw_agreement_profitability_matrix\` with dateFrom="${fromDate}", dateTo="${today}", targetEhr=${targetEhr}${typeArg}.\n` +
                `2. For the 2 most underwater / at-risk agreements, call \`cw_service_noise_report\` for those companies to see what ticket types are burning engineering hours.\n` +
                `3. Summarize: Portfolio Blended EHR & Gross Margin %, Underwater / At-Risk Contracts (with exact EHR, hours, COGS, and profit leak), Star Accounts, and Concrete Pricing or Automation Actions.`,
            },
          },
        ],
      };
    }
  );

  // 17. Service Desk & Technician Performance Scorecard
  safeServer.registerPrompt(
    'service-scorecard-review',
    {
      title: 'Service Desk & Technician Scorecard Review',
      description:
        'Evaluates service desk Kill Rate, Same-Day Resolution %, Fast-Touch Resolution %, SLA Attainment, Utilization %, and Same-Day Time Entry Hygiene per technician.',
      argsSchema: {
        days: z.string().optional().describe('Lookback window in days (default "30").'),
        department: z.string().optional().describe('Optional department filter.'),
      },
    },
    async (args) => {
      const days = Math.max(7, Math.min(180, Number.parseInt(args.days ?? '30', 10) || 30));
      const today = new Date().toISOString().slice(0, 10);
      const fromDate = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
      const deptArg = args.department?.trim()
        ? `, departmentName=${JSON.stringify(args.department.trim())}`
        : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Run a Service Desk & Technician Performance Scorecard (${fromDate} to ${today}).\n\n` +
                `Steps:\n` +
                `1. Call \`cw_service_scorecard\` with dateFrom="${fromDate}", dateTo="${today}", excludeBoards=["Alerts", "Patching"]${deptArg}.\n` +
                `2. Highlight: Overall Kill Rate (target >= 100%), Same-Day & Fast-Touch Resolution %, SLA Attainment, Board-by-Board Kill Rates, Top Performers, and Technicians Needing Coaching (low SLA, low utilization, or delayed time-entry hygiene).`,
            },
          },
        ],
      };
    }
  );

  // 18. Billing Leakage & Revenue Recovery Sweep
  safeServer.registerPrompt(
    'billing-leakage-sweep',
    {
      title: 'Monthly Billing Leakage & Revenue Recovery Sweep',
      description:
        'Sweeps ConnectWise for unagreed free work, billable tickets closed with zero time, DoNotBill cost-bearing additions, expired agreement activity, uninvoiced products, unapproved expenses, and unbilled WIP.',
      argsSchema: {
        company: optionalCompanyField('Optional single company name to sweep.'),
        days: z.string().optional().describe('Lookback window in days (default "30").'),
      },
    },
    async (args) => {
      const days = Math.max(7, Math.min(180, Number.parseInt(args.days ?? '30', 10) || 30));
      const today = new Date().toISOString().slice(0, 10);
      const fromDate = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
      const compArg = args.company?.trim()
        ? `, companyName=${JSON.stringify(args.company.trim())}`
        : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Run a strictly read-only Monthly Billing Leakage & Revenue Recovery Sweep (${fromDate} to ${today}).\n\n` +
                `Steps:\n` +
                `1. Call \`cw_billing_leakage_audit\` with dateFrom="${fromDate}", dateTo="${today}", excludeBoards=["Alerts", "Patching"]${compArg}.\n` +
                `2. Call \`cw_billing_wip_summary\` and \`cw_expense_audit\` (dateFrom="${fromDate}", dateTo="${today}"${compArg}) to combine unbilled time/expenses/products.\n` +
                `3. Call \`cw_reconciliation_history\` to include any unrecovered Pax8/vendor subscription seat leakage.\n` +
                `4. Present a ranked Recovery Action Sheet sorted by dollar exposure: Total Recoverable Exposure, Top Leakage Categories, Top Affected Clients, and Concrete Invoice/Agreement Cleanup Actions.`,
            },
          },
        ],
      };
    }
  );

  // 19. Project Portfolio Health & Burn Review
  safeServer.registerPrompt(
    'project-portfolio-review',
    {
      title: 'Project Portfolio Health, Burn & Fixed-Fee Margin Review',
      description:
        'Rolls up all active ConnectWise projects to flag over-budget burn, past-due schedules, stalled projects, and Project Manager overload.',
      argsSchema: {
        manager: optionalMemberField('Optional Project Manager identifier filter.'),
        stalledDays: z.string().optional().describe('Days of inactivity before flagging stalled (default "14").'),
      },
    },
    async (args) => {
      const stalled = Math.max(3, Math.min(90, Number.parseInt(args.stalledDays ?? '14', 10) || 14));
      const mgrArg = args.manager?.trim()
        ? `, managerIdentifier=${JSON.stringify(args.manager.trim())}`
        : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Run a Portfolio-Wide ConnectWise Project Health & Margin Review.\n\n` +
                `Steps:\n` +
                `1. Call \`cw_project_portfolio_health\` with stalledDays=${stalled}${mgrArg}.\n` +
                `2. For the top 2 critical/over-budget projects, call \`cw_get_project_overview\` to inspect open phases, overdue tasks, and recent notes.\n` +
                `3. Deliver a concise PMO brief: Portfolio Burn %, Fixed-Fee Blended EHR, Critical/Over-Budget Projects, Past-Due & Stalled Projects, and PM Workload Balance.`,
            },
          },
        ],
      };
    }
  );

  // 20. Weekly Anomaly, Reopen & FCR Triage
  safeServer.registerPrompt(
    'weekly-anomaly-triage',
    {
      title: 'Weekly KPI Anomaly, Ticket Reopen & FCR Triage',
      description:
        'Runs proactive anomaly detection against your SQLite KPI baseline, audits ticket reopen/escalation ping-pong, and checks license leakage drift.',
      argsSchema: {
        board: optionalBoardField('Optional service board name to audit for reopens & FCR.'),
      },
    },
    async (args) => {
      const boardArg = args.board?.trim() ? `boardName=${JSON.stringify(args.board.trim())}` : 'excludeBoards=["Alerts", "Patching"]';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Run a Weekly Operational Anomaly & Quality Triage.\n\n` +
                `Steps:\n` +
                `1. Call \`cw_anomaly_alerts\` with excludeBoards=["Alerts", "Patching"], saveSnapshot=true.\n` +
                `2. Call \`cw_ticket_reopen_audit\` with ${boardArg}, sampleSize=20 to inspect Reopen Rate %, First-Contact Resolution %, and board-hop ping-pong.\n` +
                `3. Call \`cw_reconciliation_history\` to check whether vendor billing leakage improved or drifted.\n` +
                `4. Summarize: Active Critical/Warning Anomalies, FCR vs. Reopen & Escalation Bottlenecks, Leakage Trend, and Top 3 Action Items.`,
            },
          },
        ],
      };
    }
  );

  // 21. Internal Monthly Leadership Board Pack
  safeServer.registerPrompt(
    'monthly-board-pack',
    {
      title: 'Generate Internal Monthly Leadership Board Pack (HTML/PDF)',
      description:
        'Compiles a confidential internal leadership HTML/PDF board pack covering Managed Profitability & EHR, Billing Leakage, Service Desk Kill Rate & SLA, Project Portfolio Risk, AR Aging, Renewals, and Proactive Anomalies.',
      argsSchema: {
        mspName: z.string().optional().describe('MSP brand name for the cover header.'),
        days: z.string().optional().describe('Reporting period in days (default "30").'),
      },
    },
    async (args) => {
      const days = Math.max(7, Math.min(180, Number.parseInt(args.days ?? '30', 10) || 30));
      const today = new Date().toISOString().slice(0, 10);
      const fromDate = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
      const mspArg = args.mspName?.trim() ? `, mspName=${JSON.stringify(args.mspName.trim())}` : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Generate our strictly read-only Internal Monthly Executive Leadership Board Pack (${fromDate} to ${today}).\n\n` +
                `Steps:\n` +
                `1. Call \`cw_executive_board_pack\` with dateFrom="${fromDate}", dateTo="${today}", excludeBoards=["Alerts", "Patching"]${mspArg}, saveReport=true.\n` +
                `2. Surface the clickable link to the saved printable HTML/PDF file, call out any truncation flags, and deliver an executive brief covering:\n` +
                `   - Managed Portfolio Gross Margin %, Blended EHR & Top At-Risk Contracts\n` +
                `   - Identified Billing Leakage Exposure & Recovery Priorities\n` +
                `   - Service Desk Kill Rate, SLA Attainment & Critical/Over-Budget Projects\n` +
                `   - AR 90+ Days, Expiring 90d MRR & Active KPI Anomalies.`,
            },
          },
        ],
      };
    }
  );
}
