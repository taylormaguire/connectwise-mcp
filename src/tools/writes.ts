import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import { cwEquals, joinConditions } from '../api/conditions.js';
import { pruneResponseData } from '../api/prune.js';
import type { ConnectWiseEntityResolver } from '../api/resolver.js';
import type {
  BatchWriteOperation,
  ConnectWiseWriteClient,
  WriteScope,
} from '../api/write-client.js';
import type { LocalInsightsStore } from '../storage/snapshots.js';
import {
  CONTROLLED_WRITE_API_ANNOTATIONS,
  DASHBOARD_TOOL_META,
  READ_ONLY_LOCAL_ANNOTATIONS,
  runSafeTool,
} from './helpers.js';

interface RollbackDescriptor {
  routeTemplate: string;
  pathParams: Record<string, number>;
  scope: WriteScope;
  patchOps: Array<{ op: 'replace'; path: string; value: unknown }>;
}

/** Strict allowlist of JSON Patch fields permitted during cw_rollback_write (guards against local SQLite tampering). */
const ALLOWED_ROLLBACK_FIELDS_BY_ROUTE: Record<string, { scope: WriteScope; paths: ReadonlySet<string> }> = {
  '/service/tickets/{id}': {
    scope: 'tickets',
    paths: new Set(['/status', '/board', '/owner', '/priority', '/type', '/subType', '/budgetHours']),
  },
  '/project/tickets/{id}': {
    scope: 'tickets',
    paths: new Set(['/status', '/owner', '/priority', '/budgetHours']),
  },
  '/finance/agreements/{parentId}/additions/{id}': {
    scope: 'agreements',
    paths: new Set(['/quantity', '/unitCost', '/unitPrice', '/description', '/billCustomer']),
  },
};

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function getLastUpdated(record: Record<string, unknown>): string | undefined {
  const info = record._info;
  if (info && typeof info === 'object') {
    const lu = (info as Record<string, unknown>).lastUpdated;
    if (typeof lu === 'string' && lu.trim()) return lu.trim();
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

const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Registers opt-in, scope-gated, non-destructive ConnectWise PSA write tools.
 *
 * NEVER invoked unless `--enable-writes` / `CONNECTWISE_ENABLE_WRITES=true` is explicitly enabled.
 * Every write tool defaults to `dryRun: true` and requires a single-use, payload-bound HMAC
 * `confirmToken` (TTL 5m) obtained from the dry-run preview before mutating ConnectWise.
 */
export function registerWriteTools(
  server: McpServer,
  readClient: ConnectWiseReadOnlyClient,
  writeClient: ConnectWiseWriteClient,
  resolver: ConnectWiseEntityResolver,
  store: LocalInsightsStore
): void {
  const activeProfile = () => readClient.getActiveProfileInfo().profile || 'default';

  // Always expose local write-audit inspector when write mode is active
  server.registerTool(
    'cw_write_audit_log',
    {
      title: 'Inspect Local ConnectWise Write Audit Log & Enabled Scopes',
      description:
        'Reads the local SQLite write_audit_log showing recent executed, conflicted, or failed opt-in ' +
        'write operations (with before/after diffs) plus active write scopes and host restrictions.',
      inputSchema: {
        tool: z.string().optional().describe('Optional filter by write tool name (e.g. "cw_add_ticket_note").'),
        limit: z.number().int().min(1).max(200).optional().default(30),
      },
      annotations: READ_ONLY_LOCAL_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        () => {
          const status = writeClient.getStatus();
          const entries = store.listWriteAudits({
            profile: status.writeProfile,
            tool: args.tool?.trim() || undefined,
            limit: args.limit,
          });
          return {
            _view: 'write_audit_log',
            writeMode: status,
            count: entries.length,
            entries: entries.map((e) => ({
              ...e,
              rollbackEligible:
                e.status === 'executed' &&
                e.method === 'PATCH' &&
                Boolean(
                  e.before &&
                    typeof e.before === 'object' &&
                    '_rollback' in (e.before as Record<string, unknown>)
                ),
            })),
          };
        },
        { includeStructuredContent: true }
      )
  );

  // Safe One-Click Rollback for any executed PATCH stored in write_audit_log
  server.registerTool(
    'cw_rollback_write',
    {
      title: 'Rollback Executed ConnectWise PATCH Write (Dry-Run & Confirm)',
      description:
        'Reads the saved before-state from SQLite write_audit_log for a prior executed PATCH ' +
        '(cw_update_ticket, cw_update_project_ticket, cw_apply_reconciliation_update, or batch item) ' +
        'and stages the exact inverse JSON Patch (dryRun=true -> confirmToken) with optimistic concurrency check.',
      inputSchema: {
        auditId: z.number().int().positive().describe('Numeric auditId from cw_write_audit_log or a prior write result.'),
        dryRun: z.boolean().optional().default(true),
        confirmToken: z.string().optional(),
      },
      annotations: CONTROLLED_WRITE_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const record = store.getWriteAuditById(args.auditId);
        if (!record) {
          throw new Error(`Write audit record #${args.auditId} not found in local SQLite store.`);
        }
        const activeWriteProfile = writeClient.getStatus().writeProfile;
        if (record.profile !== activeWriteProfile) {
          throw new Error(
            `Refusing cross-profile rollback: Audit #${args.auditId} belongs to profile "${record.profile}", ` +
              `not active write profile "${activeWriteProfile}".`
          );
        }
        if (record.status !== 'executed' || record.method !== 'PATCH') {
          throw new Error(
            `Audit #${args.auditId} (${record.method}, status="${record.status}") cannot be auto-rolled back. Only executed PATCH operations support deterministic inverse rollback.`
          );
        }
        const beforeObj =
          record.before && typeof record.before === 'object'
            ? (record.before as Record<string, unknown>)
            : undefined;
        const rb = beforeObj?._rollback as RollbackDescriptor | undefined;
        if (!rb || !Array.isArray(rb.patchOps) || rb.patchOps.length === 0) {
          throw new Error(`Audit #${args.auditId} does not contain structured rollback patch operations.`);
        }
        const routeRule = ALLOWED_ROLLBACK_FIELDS_BY_ROUTE[rb.routeTemplate];
        if (!routeRule || routeRule.scope !== rb.scope) {
          throw new Error(
            `Refusing rollback for Audit #${args.auditId}: unallowlisted rollback route or scope.`
          );
        }
        for (const op of rb.patchOps) {
          if (
            !op ||
            typeof op !== 'object' ||
            op.op !== 'replace' ||
            typeof op.path !== 'string' ||
            !routeRule.paths.has(op.path)
          ) {
            throw new Error(
              `Refusing rollback for Audit #${args.auditId}: unsafe or unallowlisted JSON Patch operation (${String(op?.op)} ${String(op?.path)}).`
            );
          }
        }
        if (!writeClient.hasScope(rb.scope)) {
          throw new Error(
            `Rollback requires write scope "${rb.scope}", which is not enabled in this session.`
          );
        }

        const currentRes = await readClient.get<Record<string, unknown>>({
          path: rb.routeTemplate,
          pathParams: rb.pathParams,
        });
        const expectedLastUpdated = getLastUpdated(currentRes.data);
        const summary = `Rollback Audit #${args.auditId} (${record.tool} on ${record.path})`;

        if (args.dryRun) {
          const plan = writeClient.stagePlan({
            tool: 'cw_rollback_write',
            method: 'PATCH',
            routeTemplate: rb.routeTemplate,
            pathParams: rb.pathParams,
            payload: rb.patchOps,
            summary,
            before: { rolledBackAuditId: args.auditId, currentSnapshot: currentRes.data },
            expectedLastUpdated,
            activeProfile: activeProfile(),
          });
          return pruneResponseData({
            mode: 'dry_run_preview',
            confirmRequired: true,
            confirmToken: plan.token,
            expiresAt: plan.expiresAt,
            rollingBackAudit: {
              auditId: record.id,
              originalTool: record.tool,
              originalTimestamp: record.timestamp,
              originalSummary: record.summary,
            },
            target: {
              method: plan.method,
              path: plan.resolvedPath,
              profile: plan.profile,
              expectedLastUpdated,
            },
            inversePatchOperations: rb.patchOps,
          });
        }

        if (!args.confirmToken?.trim()) {
          throw new Error(
            'confirmToken is required when dryRun=false. Call cw_rollback_write with dryRun=true first.'
          );
        }

        const exec = await writeClient.executeConfirmed<Record<string, unknown>>({
          confirmToken: args.confirmToken,
          tool: 'cw_rollback_write',
          method: 'PATCH',
          routeTemplate: rb.routeTemplate,
          pathParams: rb.pathParams,
          payload: rb.patchOps,
          activeProfile: activeProfile(),
          verifyConcurrency: async () => {
            const latest = await readClient.get<Record<string, unknown>>({
              path: rb.routeTemplate,
              pathParams: rb.pathParams,
              fields: 'id,_info',
            });
            return getLastUpdated(latest.data);
          },
        });
        readClient.cache.clear();
        return pruneResponseData({
          mode: 'executed',
          rolledBackAuditId: args.auditId,
          ...exec,
        });
      })
  );

  // =========================================================================
  // SCOPE: notes (lowest-risk additive notes — internal-only by default!)
  // =========================================================================
  if (writeClient.hasScope('notes')) {
    server.registerTool(
      'cw_add_ticket_note',
      {
        title: 'Add Note to Service Ticket (Dry-Run & Confirm)',
        description:
          'Adds a note to a ConnectWise service ticket (POST /service/tickets/{parentId}/notes). ' +
          'Defaults to INTERNAL-ONLY (internalAnalysisFlag=true, detailDescriptionFlag=false, processNotifications=false) ' +
          'so clients are never emailed accidentally. Always defaults to dryRun=true first — pass the returned ' +
          'confirmToken with dryRun=false to execute.',
        inputSchema: {
          ticketId: z.number().int().positive().describe('Numeric ConnectWise service ticket ID.'),
          text: z.string().min(1).max(16000).describe('Note text to append.'),
          internalAnalysisFlag: z
            .boolean()
            .optional()
            .default(true)
            .describe('Place on Internal Analysis tab (default true — hidden from client).'),
          detailDescriptionFlag: z
            .boolean()
            .optional()
            .default(false)
            .describe('Place on client-visible Discussion tab (default false).'),
          resolutionFlag: z.boolean().optional().default(false).describe('Place on Resolution tab (default false).'),
          processNotifications: z
            .boolean()
            .optional()
            .default(false)
            .describe('Trigger ConnectWise email notifications (default false for safety).'),
          dryRun: z
            .boolean()
            .optional()
            .default(true)
            .describe('Preview exact payload and issue a single-use confirmToken without writing (default true).'),
          confirmToken: z
            .string()
            .optional()
            .describe('Single-use confirmToken from a prior dryRun=true call (required when dryRun=false).'),
        },
        annotations: CONTROLLED_WRITE_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          if (!args.internalAnalysisFlag && !args.detailDescriptionFlag && !args.resolutionFlag) {
            throw new Error(
              'At least one of internalAnalysisFlag, detailDescriptionFlag, or resolutionFlag must be true.'
            );
          }
          if (
            writeClient.internalNotesOnly &&
            (args.detailDescriptionFlag || args.resolutionFlag || args.processNotifications)
          ) {
            throw new Error(
              'Client-visible ticket notes and email notifications are blocked because --internal-notes-only (CONNECTWISE_INTERNAL_NOTES_ONLY=true) is enabled. Set internalAnalysisFlag=true, detailDescriptionFlag=false, resolutionFlag=false, and processNotifications=false.'
            );
          }

          const ticketRes = await readClient.get<Record<string, unknown>>({
            path: '/service/tickets/{id}',
            pathParams: { id: args.ticketId },
            fields: 'id,summary,company,board,status,owner',
          });
          const ticket = ticketRes.data;

          const payload = {
            text: args.text.trim(),
            internalAnalysisFlag: args.internalAnalysisFlag,
            detailDescriptionFlag: args.detailDescriptionFlag,
            resolutionFlag: args.resolutionFlag,
            processNotifications: args.processNotifications,
          };

          const visibility = args.detailDescriptionFlag || args.resolutionFlag
            ? 'CLIENT-VISIBLE'
            : 'INTERNAL-ONLY';
          const summary = `Add ${visibility} note to Ticket #${args.ticketId} ("${String(ticket.summary ?? '')}")`;

          if (args.dryRun) {
            const plan = writeClient.stagePlan({
              tool: 'cw_add_ticket_note',
              method: 'POST',
              routeTemplate: '/service/tickets/{parentId}/notes',
              pathParams: { parentId: args.ticketId },
              payload,
              summary,
              before: {
                ticketId: args.ticketId,
                summary: ticket.summary,
                company: refName(ticket.company),
                board: refName(ticket.board),
                status: refName(ticket.status),
              },
              activeProfile: activeProfile(),
            });
            return pruneResponseData({
              mode: 'dry_run_preview',
              confirmRequired: true,
              visibility,
              ...(visibility === 'CLIENT-VISIBLE'
                ? {
                    warning:
                      'CLIENT-VISIBLE NOTE: detailDescriptionFlag or resolutionFlag is true. Verify before confirming.',
                  }
                : {}),
              confirmToken: plan.token,
              expiresAt: plan.expiresAt,
              target: {
                method: plan.method,
                path: plan.resolvedPath,
                profile: plan.profile,
                ticketSummary: ticket.summary,
                company: refName(ticket.company),
              },
              payload,
              nextStep:
                'Review the preview above with the user, then re-call cw_add_ticket_note with identical arguments plus dryRun=false and confirmToken.',
            });
          }

          if (!args.confirmToken?.trim()) {
            throw new Error(
              'confirmToken is required when dryRun=false. Call cw_add_ticket_note with dryRun=true first.'
            );
          }

          const exec = await writeClient.executeConfirmed<Record<string, unknown>>({
            confirmToken: args.confirmToken,
            tool: 'cw_add_ticket_note',
            method: 'POST',
            routeTemplate: '/service/tickets/{parentId}/notes',
            pathParams: { parentId: args.ticketId },
            payload,
            activeProfile: activeProfile(),
          });

          return pruneResponseData({
            mode: 'executed',
            ...exec,
            visibility,
          });
        })
    );

    server.registerTool(
      'cw_add_project_note',
      {
        title: 'Add Note to Project (Dry-Run & Confirm)',
        description:
          'Adds a note to a ConnectWise project (POST /project/projects/{parentId}/notes). ' +
          'Defaults to dryRun=true first — pass confirmToken with dryRun=false to execute.',
        inputSchema: {
          projectId: z.number().int().positive().describe('Numeric ConnectWise project ID.'),
          text: z.string().min(1).max(16000).describe('Project note text.'),
          flagged: z.boolean().optional().default(false),
          dryRun: z.boolean().optional().default(true),
          confirmToken: z.string().optional(),
        },
        annotations: CONTROLLED_WRITE_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          const projRes = await readClient.get<Record<string, unknown>>({
            path: '/project/projects/{id}',
            pathParams: { id: args.projectId },
            fields: 'id,name,company,status,manager',
          });
          const proj = projRes.data;
          const payload = {
            text: args.text.trim(),
            flagged: args.flagged,
          };
          const summary = `Add note to Project #${args.projectId} ("${String(proj.name ?? '')}")`;

          if (args.dryRun) {
            const plan = writeClient.stagePlan({
              tool: 'cw_add_project_note',
              method: 'POST',
              routeTemplate: '/project/projects/{parentId}/notes',
              pathParams: { parentId: args.projectId },
              payload,
              summary,
              before: {
                projectId: args.projectId,
                name: proj.name,
                company: refName(proj.company),
                status: refName(proj.status),
              },
              activeProfile: activeProfile(),
            });
            return pruneResponseData({
              mode: 'dry_run_preview',
              confirmRequired: true,
              confirmToken: plan.token,
              expiresAt: plan.expiresAt,
              target: {
                method: plan.method,
                path: plan.resolvedPath,
                profile: plan.profile,
                projectName: proj.name,
                company: refName(proj.company),
              },
              payload,
            });
          }

          if (!args.confirmToken?.trim()) {
            throw new Error(
              'confirmToken is required when dryRun=false. Call cw_add_project_note with dryRun=true first.'
            );
          }

          const exec = await writeClient.executeConfirmed<Record<string, unknown>>({
            confirmToken: args.confirmToken,
            tool: 'cw_add_project_note',
            method: 'POST',
            routeTemplate: '/project/projects/{parentId}/notes',
            pathParams: { parentId: args.projectId },
            payload,
            activeProfile: activeProfile(),
          });
          return pruneResponseData({ mode: 'executed', ...exec });
        })
    );
  }

  // =========================================================================
  // SCOPE: time (log time entries cleanly with client-email off by default)
  // =========================================================================
  if (writeClient.hasScope('time')) {
    server.registerTool(
      'cw_create_time_entry',
      {
        title: 'Create ConnectWise Time Entry (Dry-Run & Confirm)',
        description:
          'Creates a ConnectWise time entry (POST /time/entries) linked to a ServiceTicket or ProjectTicket. ' +
          'Defaults email notifications OFF and internal-only note placement unless explicitly changed. ' +
          'Always defaults to dryRun=true first — pass confirmToken with dryRun=false to execute.',
        inputSchema: {
          chargeToId: z.number().int().positive().describe('Numeric Service Ticket ID or Project Ticket ID.'),
          chargeToType: z
            .enum(['ServiceTicket', 'ProjectTicket'])
            .default('ServiceTicket'),
          memberIdentifier: z
            .string()
            .min(1)
            .describe('ConnectWise member identifier (e.g. "jsmith") or full name.'),
          timeStart: z
            .string()
            .describe('Start timestamp in ISO-8601 format (e.g. "2026-12-19T14:00:00Z").'),
          timeEnd: z
            .string()
            .optional()
            .describe('Optional end timestamp in ISO-8601 format (provide either timeEnd or actualHours).'),
          actualHours: z
            .number()
            .min(0.05)
            .max(24)
            .optional()
            .describe('Optional hours worked (0.05–24; provide either actualHours or timeEnd).'),
          billableOption: z
            .enum(['Billable', 'DoNotBill', 'NoCharge'])
            .optional()
            .default('Billable'),
          notes: z.string().max(16000).optional().describe('Client-facing or time entry notes.'),
          internalNotes: z.string().max(16000).optional().describe('Internal-only technical notes.'),
          workTypeName: z.string().optional().describe('Optional ConnectWise Work Type name.'),
          addToDetailDescriptionFlag: z.boolean().optional().default(false),
          addToInternalAnalysisFlag: z.boolean().optional().default(true),
          addToResolutionFlag: z.boolean().optional().default(false),
          dryRun: z.boolean().optional().default(true),
          confirmToken: z.string().optional(),
        },
        annotations: CONTROLLED_WRITE_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          if (!ISO_DATETIME_RE.test(args.timeStart.trim())) {
            throw new Error(
              'timeStart must be an ISO-8601 timestamp with timezone (e.g. "2026-12-19T14:00:00Z").'
            );
          }
          if (args.timeEnd && !ISO_DATETIME_RE.test(args.timeEnd.trim())) {
            throw new Error(
              'timeEnd must be an ISO-8601 timestamp with timezone (e.g. "2026-12-19T15:30:00Z").'
            );
          }
          if (!args.timeEnd && args.actualHours === undefined) {
            throw new Error('Provide either timeEnd or actualHours.');
          }
          if (!args.notes?.trim() && !args.internalNotes?.trim()) {
            throw new Error('Provide either notes or internalNotes for time-entry hygiene.');
          }
          if (
            writeClient.internalNotesOnly &&
            (args.addToDetailDescriptionFlag || args.addToResolutionFlag)
          ) {
            throw new Error(
              'Client-visible time entry notes are blocked because --internal-notes-only (CONNECTWISE_INTERNAL_NOTES_ONLY=true) is enabled. Keep addToInternalAnalysisFlag=true and leave detail/resolution flags false.'
            );
          }

          const member = await resolver.resolveMember({ memberSearch: args.memberIdentifier });
          const ticketPath =
            args.chargeToType === 'ServiceTicket'
              ? '/service/tickets/{id}'
              : '/project/tickets/{id}';
          const targetTicket = await readClient.get<Record<string, unknown>>({
            path: ticketPath,
            pathParams: { id: args.chargeToId },
            fields: 'id,summary,company,board,status',
          });

          const payload: Record<string, unknown> = {
            chargeToId: args.chargeToId,
            chargeToType: args.chargeToType,
            member: { id: member.id, identifier: member.identifier },
            timeStart: args.timeStart.trim(),
            ...(args.timeEnd ? { timeEnd: args.timeEnd.trim() } : {}),
            ...(args.actualHours !== undefined ? { actualHours: round2(args.actualHours) } : {}),
            billableOption: args.billableOption,
            ...(args.notes?.trim() ? { notes: args.notes.trim() } : {}),
            ...(args.internalNotes?.trim() ? { internalNotes: args.internalNotes.trim() } : {}),
            ...(args.workTypeName?.trim() ? { workType: { name: args.workTypeName.trim() } } : {}),
            addToDetailDescriptionFlag: args.addToDetailDescriptionFlag,
            addToInternalAnalysisFlag: args.addToInternalAnalysisFlag,
            addToResolutionFlag: args.addToResolutionFlag,
            emailResourceFlag: false,
            emailContactFlag: false,
            emailCcFlag: false,
          };

          const summary = `Log ${args.actualHours ?? 'timed'}h for ${member.identifier} on ${args.chargeToType} #${args.chargeToId} (${args.billableOption})`;

          if (args.dryRun) {
            const plan = writeClient.stagePlan({
              tool: 'cw_create_time_entry',
              method: 'POST',
              routeTemplate: '/time/entries',
              payload,
              summary,
              before: {
                ticketId: args.chargeToId,
                ticketSummary: targetTicket.data.summary,
                company: refName(targetTicket.data.company),
                member: member.identifier,
              },
              activeProfile: activeProfile(),
            });
            return pruneResponseData({
              mode: 'dry_run_preview',
              confirmRequired: true,
              confirmToken: plan.token,
              expiresAt: plan.expiresAt,
              target: {
                method: plan.method,
                path: plan.resolvedPath,
                profile: plan.profile,
                ticketSummary: targetTicket.data.summary,
                company: refName(targetTicket.data.company),
              },
              payload,
            });
          }

          if (!args.confirmToken?.trim()) {
            throw new Error(
              'confirmToken is required when dryRun=false. Call cw_create_time_entry with dryRun=true first.'
            );
          }

          const exec = await writeClient.executeConfirmed<Record<string, unknown>>({
            confirmToken: args.confirmToken,
            tool: 'cw_create_time_entry',
            method: 'POST',
            routeTemplate: '/time/entries',
            payload,
            activeProfile: activeProfile(),
          });
          return pruneResponseData({ mode: 'executed', ...exec });
        })
    );
  }

  // =========================================================================
  // SCOPE: tickets (create ticket + safe operational field JSON Patch)
  // =========================================================================
  if (writeClient.hasScope('tickets')) {
    server.registerTool(
      'cw_create_ticket',
      {
        title: 'Create Service Ticket (Dry-Run & Confirm)',
        description:
          'Creates a new ConnectWise service ticket (POST /service/tickets) with validated company & board. ' +
          'Defaults to dryRun=true first — pass confirmToken with dryRun=false to execute.',
        inputSchema: {
          summary: z.string().min(3).max(100).describe('Ticket summary (3–100 chars per ConnectWise limit).'),
          companyId: z.number().int().positive().optional(),
          companyName: z.string().optional().describe('Client company name (resolved via ConnectWise lookup).'),
          boardName: z.string().optional().describe('Target service board name (optional if boardId given).'),
          boardId: z.number().int().positive().optional(),
          statusName: z.string().optional().describe('Optional initial status name.'),
          priorityName: z.string().optional().describe('Optional priority name (e.g. "Priority 3 - Normal").'),
          ownerIdentifier: z.string().optional().describe('Optional owner member identifier.'),
          initialDescription: z.string().max(16000).optional(),
          initialInternalAnalysis: z.string().max(16000).optional(),
          budgetHours: z.number().min(0).max(5000).optional(),
          dryRun: z.boolean().optional().default(true),
          confirmToken: z.string().optional(),
        },
        annotations: CONTROLLED_WRITE_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          if (writeClient.internalNotesOnly && args.initialDescription?.trim()) {
            throw new Error(
              'Client-visible initialDescription is blocked because --internal-notes-only (CONNECTWISE_INTERNAL_NOTES_ONLY=true) is enabled. Use initialInternalAnalysis instead.'
            );
          }
          const company = await resolver.resolveCompany({
            companyId: args.companyId,
            companyName: args.companyName,
          });
          const board =
            args.boardId !== undefined || args.boardName
              ? await resolver.resolveBoard({
                  boardId: args.boardId,
                  boardName: args.boardName,
                  projectFlag: false,
                })
              : undefined;
          const owner = args.ownerIdentifier
            ? await resolver.resolveMember({ memberSearch: args.ownerIdentifier })
            : undefined;

          const payload: Record<string, unknown> = {
            summary: args.summary.trim(),
            company: { id: company.id, name: company.name },
            ...(board ? { board: { id: board.id, name: board.name } } : {}),
            ...(args.statusName?.trim() ? { status: { name: args.statusName.trim() } } : {}),
            ...(args.priorityName?.trim() ? { priority: { name: args.priorityName.trim() } } : {}),
            ...(owner ? { owner: { id: owner.id, identifier: owner.identifier } } : {}),
            ...(args.initialDescription?.trim()
              ? { initialDescription: args.initialDescription.trim() }
              : {}),
            ...(args.initialInternalAnalysis?.trim()
              ? { initialInternalAnalysis: args.initialInternalAnalysis.trim() }
              : {}),
            ...(args.budgetHours !== undefined ? { budgetHours: round2(args.budgetHours) } : {}),
          };

          const summary = `Create ticket "${args.summary.trim()}" for ${company.name}${board ? ` on ${board.name}` : ''}`;

          if (args.dryRun) {
            const plan = writeClient.stagePlan({
              tool: 'cw_create_ticket',
              method: 'POST',
              routeTemplate: '/service/tickets',
              payload,
              summary,
              activeProfile: activeProfile(),
            });
            return pruneResponseData({
              mode: 'dry_run_preview',
              confirmRequired: true,
              confirmToken: plan.token,
              expiresAt: plan.expiresAt,
              target: { method: plan.method, path: plan.resolvedPath, profile: plan.profile },
              payload,
            });
          }

          if (!args.confirmToken?.trim()) {
            throw new Error(
              'confirmToken is required when dryRun=false. Call cw_create_ticket with dryRun=true first.'
            );
          }

          const exec = await writeClient.executeConfirmed<Record<string, unknown>>({
            confirmToken: args.confirmToken,
            tool: 'cw_create_ticket',
            method: 'POST',
            routeTemplate: '/service/tickets',
            payload,
            activeProfile: activeProfile(),
          });
          return pruneResponseData({ mode: 'executed', ...exec });
        })
    );

    server.registerTool(
      'cw_update_ticket',
      {
        title: 'Update Safe Operational Fields on Service Ticket (Dry-Run & Confirm)',
        description:
          'Applies a restricted JSON Patch (PATCH /service/tickets/{id}) limited strictly to safe triage fields: ' +
          'status, board, owner, priority, type, subType, and budgetHours. Enforces optimistic concurrency ' +
          '(_info.lastUpdated check) and defaults to dryRun=true first.',
        inputSchema: {
          ticketId: z.number().int().positive().describe('Numeric ConnectWise service ticket ID.'),
          statusName: z.string().optional().describe('New status name on the target board.'),
          boardName: z.string().optional().describe('Move ticket to another active service board.'),
          ownerIdentifier: z.string().optional().describe('Reassign owner to an active member identifier.'),
          priorityName: z.string().optional().describe('Update priority name.'),
          typeName: z.string().optional().describe('Update ticket Type name.'),
          subTypeName: z.string().optional().describe('Update ticket SubType name.'),
          budgetHours: z.number().min(0).max(5000).optional().describe('Update budgeted hours.'),
          dryRun: z.boolean().optional().default(true),
          confirmToken: z.string().optional(),
        },
        annotations: CONTROLLED_WRITE_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          const currentRes = await readClient.get<Record<string, unknown>>({
            path: '/service/tickets/{id}',
            pathParams: { id: args.ticketId },
            fields: 'id,summary,company,board,status,owner,priority,type,subType,budgetHours,_info',
          });
          const cur = currentRes.data;

          const ops: Array<{ op: 'replace'; path: string; value: unknown }> = [];
          const rollbackOps: Array<{ op: 'replace'; path: string; value: unknown }> = [];
          const diff: Record<string, { before: unknown; after: unknown }> = {};

          if (args.boardName?.trim()) {
            const board = await resolver.resolveBoard({
              boardName: args.boardName,
              projectFlag: false,
            });
            ops.push({ op: 'replace', path: '/board', value: { id: board.id, name: board.name } });
            if (cur.board) rollbackOps.push({ op: 'replace', path: '/board', value: cur.board });
            diff.board = { before: refName(cur.board), after: board.name };
          }
          if (args.statusName?.trim()) {
            ops.push({ op: 'replace', path: '/status', value: { name: args.statusName.trim() } });
            if (cur.status) rollbackOps.push({ op: 'replace', path: '/status', value: cur.status });
            diff.status = { before: refName(cur.status), after: args.statusName.trim() };
          }
          if (args.ownerIdentifier?.trim()) {
            const member = await resolver.resolveMember({ memberSearch: args.ownerIdentifier });
            ops.push({
              op: 'replace',
              path: '/owner',
              value: { id: member.id, identifier: member.identifier },
            });
            if (cur.owner) rollbackOps.push({ op: 'replace', path: '/owner', value: cur.owner });
            diff.owner = { before: refName(cur.owner), after: member.identifier };
          }
          if (args.priorityName?.trim()) {
            ops.push({ op: 'replace', path: '/priority', value: { name: args.priorityName.trim() } });
            if (cur.priority) rollbackOps.push({ op: 'replace', path: '/priority', value: cur.priority });
            diff.priority = { before: refName(cur.priority), after: args.priorityName.trim() };
          }
          if (args.typeName?.trim()) {
            ops.push({ op: 'replace', path: '/type', value: { name: args.typeName.trim() } });
            if (cur.type) rollbackOps.push({ op: 'replace', path: '/type', value: cur.type });
            diff.type = { before: refName(cur.type), after: args.typeName.trim() };
          }
          if (args.subTypeName?.trim()) {
            ops.push({ op: 'replace', path: '/subType', value: { name: args.subTypeName.trim() } });
            if (cur.subType) rollbackOps.push({ op: 'replace', path: '/subType', value: cur.subType });
            diff.subType = { before: refName(cur.subType), after: args.subTypeName.trim() };
          }
          if (args.budgetHours !== undefined) {
            ops.push({ op: 'replace', path: '/budgetHours', value: round2(args.budgetHours) });
            rollbackOps.push({ op: 'replace', path: '/budgetHours', value: cur.budgetHours ?? null });
            diff.budgetHours = { before: cur.budgetHours ?? null, after: round2(args.budgetHours) };
          }

          if (ops.length === 0) {
            throw new Error(
              'Specify at least one field to update (statusName, boardName, ownerIdentifier, priorityName, typeName, subTypeName, or budgetHours).'
            );
          }

          const expectedLastUpdated = getLastUpdated(cur);
          const summary = `Update Ticket #${args.ticketId}: ${Object.keys(diff).join(', ')}`;
          const beforeWithRollback = {
            ...diff,
            ...(rollbackOps.length > 0
              ? {
                  _rollback: {
                    routeTemplate: '/service/tickets/{id}',
                    pathParams: { id: args.ticketId },
                    scope: 'tickets' as WriteScope,
                    patchOps: rollbackOps,
                  },
                }
              : {}),
          };

          if (args.dryRun) {
            const plan = writeClient.stagePlan({
              tool: 'cw_update_ticket',
              method: 'PATCH',
              routeTemplate: '/service/tickets/{id}',
              pathParams: { id: args.ticketId },
              payload: ops,
              summary,
              before: beforeWithRollback,
              expectedLastUpdated,
              activeProfile: activeProfile(),
            });
            const isClosingStatus =
              typeof args.statusName === 'string' &&
              /\b(?:clos|cancel|complet|resolv)/i.test(args.statusName.trim());
            return pruneResponseData({
              mode: 'dry_run_preview',
              confirmRequired: true,
              ...(isClosingStatus
                ? {
                    highImpactWarning: `Ticket status change to "${args.statusName?.trim()}" may close/resolve this ticket and trigger ConnectWise customer workflows. Verify before confirming.`,
                  }
                : {}),
              confirmToken: plan.token,
              expiresAt: plan.expiresAt,
              target: {
                method: plan.method,
                path: plan.resolvedPath,
                profile: plan.profile,
                ticketSummary: cur.summary,
                company: refName(cur.company),
                expectedLastUpdated,
              },
              diff,
              patchOperations: ops,
            });
          }

          if (!args.confirmToken?.trim()) {
            throw new Error(
              'confirmToken is required when dryRun=false. Call cw_update_ticket with dryRun=true first.'
            );
          }

          const exec = await writeClient.executeConfirmed<Record<string, unknown>>({
            confirmToken: args.confirmToken,
            tool: 'cw_update_ticket',
            method: 'PATCH',
            routeTemplate: '/service/tickets/{id}',
            pathParams: { id: args.ticketId },
            payload: ops,
            activeProfile: activeProfile(),
            verifyConcurrency: async () => {
              const latest = await readClient.get<Record<string, unknown>>({
                path: '/service/tickets/{id}',
                pathParams: { id: args.ticketId },
                fields: 'id,_info',
              });
              return getLastUpdated(latest.data);
            },
          });

          return pruneResponseData({ mode: 'executed', ...exec, diff });
        })
    );

    // Update safe fields on a Project Ticket (PATCH /project/tickets/{id} + optimistic concurrency + rollback)
    server.registerTool(
      'cw_update_project_ticket',
      {
        title: 'Update Project Ticket Safe Fields (Dry-Run & Confirm)',
        description:
          'Applies a restricted JSON Patch (PATCH /project/tickets/{id}) limited to status, owner, ' +
          'priority, budgetHours, and phase. Enforces _info.lastUpdated optimistic concurrency and supports cw_rollback_write.',
        inputSchema: {
          projectTicketId: z.number().int().positive().describe('Numeric ConnectWise project ticket ID.'),
          statusName: z.string().optional(),
          ownerIdentifier: z.string().optional(),
          priorityName: z.string().optional(),
          budgetHours: z.number().min(0).max(5000).optional(),
          dryRun: z.boolean().optional().default(true),
          confirmToken: z.string().optional(),
        },
        annotations: CONTROLLED_WRITE_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          const curRes = await readClient.get<Record<string, unknown>>({
            path: '/project/tickets/{id}',
            pathParams: { id: args.projectTicketId },
            fields: 'id,summary,project,phase,status,owner,priority,budgetHours,_info',
          });
          const cur = curRes.data;
          const ops: Array<{ op: 'replace'; path: string; value: unknown }> = [];
          const rollbackOps: Array<{ op: 'replace'; path: string; value: unknown }> = [];
          const diff: Record<string, { before: unknown; after: unknown }> = {};

          if (args.statusName?.trim()) {
            ops.push({ op: 'replace', path: '/status', value: { name: args.statusName.trim() } });
            if (cur.status) rollbackOps.push({ op: 'replace', path: '/status', value: cur.status });
            diff.status = { before: refName(cur.status), after: args.statusName.trim() };
          }
          if (args.ownerIdentifier?.trim()) {
            const member = await resolver.resolveMember({ memberSearch: args.ownerIdentifier });
            ops.push({
              op: 'replace',
              path: '/owner',
              value: { id: member.id, identifier: member.identifier },
            });
            if (cur.owner) rollbackOps.push({ op: 'replace', path: '/owner', value: cur.owner });
            diff.owner = { before: refName(cur.owner), after: member.identifier };
          }
          if (args.priorityName?.trim()) {
            ops.push({ op: 'replace', path: '/priority', value: { name: args.priorityName.trim() } });
            if (cur.priority) rollbackOps.push({ op: 'replace', path: '/priority', value: cur.priority });
            diff.priority = { before: refName(cur.priority), after: args.priorityName.trim() };
          }
          if (args.budgetHours !== undefined) {
            ops.push({ op: 'replace', path: '/budgetHours', value: round2(args.budgetHours) });
            rollbackOps.push({ op: 'replace', path: '/budgetHours', value: cur.budgetHours ?? null });
            diff.budgetHours = { before: cur.budgetHours ?? null, after: round2(args.budgetHours) };
          }
          if (ops.length === 0) {
            throw new Error(
              'Specify at least one field to update (statusName, ownerIdentifier, priorityName, or budgetHours).'
            );
          }

          const expectedLastUpdated = getLastUpdated(cur);
          const summary = `Update Project Ticket #${args.projectTicketId}: ${Object.keys(diff).join(', ')}`;
          const beforeWithRollback = {
            ...diff,
            ...(rollbackOps.length > 0
              ? {
                  _rollback: {
                    routeTemplate: '/project/tickets/{id}',
                    pathParams: { id: args.projectTicketId },
                    scope: 'tickets' as WriteScope,
                    patchOps: rollbackOps,
                  },
                }
              : {}),
          };

          if (args.dryRun) {
            const plan = writeClient.stagePlan({
              tool: 'cw_update_project_ticket',
              method: 'PATCH',
              routeTemplate: '/project/tickets/{id}',
              pathParams: { id: args.projectTicketId },
              payload: ops,
              summary,
              before: beforeWithRollback,
              expectedLastUpdated,
              activeProfile: activeProfile(),
            });
            const isClosingProjStatus =
              typeof args.statusName === 'string' &&
              /\b(?:clos|cancel|complet|resolv)/i.test(args.statusName.trim());
            return pruneResponseData({
              mode: 'dry_run_preview',
              confirmRequired: true,
              ...(isClosingProjStatus
                ? {
                    highImpactWarning: `Project ticket status change to "${args.statusName?.trim()}" may close/complete this task. Verify before confirming.`,
                  }
                : {}),
              confirmToken: plan.token,
              expiresAt: plan.expiresAt,
              target: {
                method: plan.method,
                path: plan.resolvedPath,
                profile: plan.profile,
                project: refName(cur.project),
                ticketSummary: cur.summary,
                expectedLastUpdated,
              },
              diff,
              patchOperations: ops,
            });
          }

          if (!args.confirmToken?.trim()) {
            throw new Error(
              'confirmToken is required when dryRun=false. Call cw_update_project_ticket with dryRun=true first.'
            );
          }

          const exec = await writeClient.executeConfirmed<Record<string, unknown>>({
            confirmToken: args.confirmToken,
            tool: 'cw_update_project_ticket',
            method: 'PATCH',
            routeTemplate: '/project/tickets/{id}',
            pathParams: { id: args.projectTicketId },
            payload: ops,
            activeProfile: activeProfile(),
            verifyConcurrency: async () => {
              const latest = await readClient.get<Record<string, unknown>>({
                path: '/project/tickets/{id}',
                pathParams: { id: args.projectTicketId },
                fields: 'id,_info',
              });
              return getLastUpdated(latest.data);
            },
          });
          return pruneResponseData({ mode: 'executed', ...exec, diff });
        })
    );
  }

  // =========================================================================
  // SCOPE: agreements (Pax8 / vendor reconciliation billing adjustments)
  // =========================================================================
  if (writeClient.hasScope('agreements')) {
    server.registerTool(
      'cw_apply_reconciliation_update',
      {
        title: 'Apply Agreement Addition Billing Fix (Dry-Run & Confirm)',
        description:
          'Applies an approved Pax8 / M365 / RMM reconciliation fix to a ConnectWise Agreement Addition: ' +
          'either updates quantity / unitCost / unitPrice / description / billCustomer on an existing addition ' +
          '(PATCH /finance/agreements/{parentId}/additions/{id} with optimistic concurrency check) or creates ' +
          'a missing addition (POST /finance/agreements/{parentId}/additions). Always defaults to dryRun=true.',
        inputSchema: {
          action: z.enum(['update_addition', 'create_addition']),
          agreementId: z.number().int().positive().describe('Numeric ConnectWise Agreement ID.'),
          additionId: z
            .number()
            .int()
            .positive()
            .optional()
            .describe('Existing Agreement Addition ID (required for action="update_addition").'),
          productId: z
            .number()
            .int()
            .positive()
            .optional()
            .describe('ConnectWise Catalog Product ID (for action="create_addition").'),
          productIdentifier: z
            .string()
            .optional()
            .describe('ConnectWise Catalog Product Identifier (for action="create_addition").'),
          quantity: z.number().min(0).max(100000).optional(),
          unitCost: z.number().min(0).max(100000).optional(),
          unitPrice: z.number().min(0).max(100000).optional(),
          description: z.string().max(250).optional(),
          billCustomer: z.enum(['Billable', 'DoNotBill', 'NoDefault']).optional(),
          effectiveDate: z
            .string()
            .optional()
            .describe('Optional effective date ISO-8601 (e.g. "2026-12-19T00:00:00Z") for create_addition.'),
          dryRun: z.boolean().optional().default(true),
          confirmToken: z.string().optional(),
        },
        annotations: CONTROLLED_WRITE_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          const agRes = await readClient.get<Record<string, unknown>>({
            path: '/finance/agreements/{id}',
            pathParams: { id: args.agreementId },
            fields: 'id,name,company,cancelledFlag',
          });
          const ag = agRes.data;
          if (ag.cancelledFlag === true) {
            throw new Error(`Refusing to modify cancelled Agreement #${args.agreementId}.`);
          }

          if (args.action === 'update_addition') {
            if (args.additionId === undefined) {
              throw new Error('additionId is required when action="update_addition".');
            }
            const additionId = args.additionId;
            const curRes = await readClient.get<Record<string, unknown>>({
              path: '/finance/agreements/{parentId}/additions/{id}',
              pathParams: { parentId: args.agreementId, id: additionId },
              fields: 'id,product,description,quantity,unitCost,unitPrice,extCost,extPrice,billCustomer,_info',
            });
            const cur = curRes.data;

            const ops: Array<{ op: 'replace'; path: string; value: unknown }> = [];
            const rollbackOps: Array<{ op: 'replace'; path: string; value: unknown }> = [];
            const diff: Record<string, { before: unknown; after: unknown }> = {};

            if (args.quantity !== undefined) {
              ops.push({ op: 'replace', path: '/quantity', value: round2(args.quantity) });
              rollbackOps.push({ op: 'replace', path: '/quantity', value: cur.quantity ?? 0 });
              diff.quantity = { before: cur.quantity ?? 0, after: round2(args.quantity) };
            }
            if (args.unitCost !== undefined) {
              ops.push({ op: 'replace', path: '/unitCost', value: round2(args.unitCost) });
              rollbackOps.push({ op: 'replace', path: '/unitCost', value: cur.unitCost ?? 0 });
              diff.unitCost = { before: cur.unitCost ?? 0, after: round2(args.unitCost) };
            }
            if (args.unitPrice !== undefined) {
              ops.push({ op: 'replace', path: '/unitPrice', value: round2(args.unitPrice) });
              rollbackOps.push({ op: 'replace', path: '/unitPrice', value: cur.unitPrice ?? 0 });
              diff.unitPrice = { before: cur.unitPrice ?? 0, after: round2(args.unitPrice) };
            }
            if (args.description !== undefined) {
              ops.push({ op: 'replace', path: '/description', value: args.description.trim() });
              rollbackOps.push({ op: 'replace', path: '/description', value: cur.description ?? '' });
              diff.description = { before: cur.description ?? '', after: args.description.trim() };
            }
            if (args.billCustomer !== undefined) {
              ops.push({ op: 'replace', path: '/billCustomer', value: args.billCustomer });
              rollbackOps.push({ op: 'replace', path: '/billCustomer', value: cur.billCustomer ?? 'Billable' });
              diff.billCustomer = { before: cur.billCustomer ?? '', after: args.billCustomer };
            }

            if (ops.length === 0) {
              throw new Error(
                'Provide at least one field to update (quantity, unitCost, unitPrice, description, or billCustomer).'
              );
            }

            const oldQty = Number(cur.quantity ?? 0);
            const newQty = args.quantity ?? oldQty;
            const oldPrice = Number(cur.unitPrice ?? 0);
            const newPrice = args.unitPrice ?? oldPrice;
            const oldCost = Number(cur.unitCost ?? 0);
            const newCost = args.unitCost ?? oldCost;
            const monthlyRevenueDelta = round2(newQty * newPrice - oldQty * oldPrice);
            const monthlyCostDelta = round2(newQty * newCost - oldQty * oldCost);

            const expectedLastUpdated = getLastUpdated(cur);
            const summary = `Update Addition #${args.additionId} on Agreement #${args.agreementId} (${refName(ag.company)}): rev delta $${monthlyRevenueDelta}/mo`;
            const beforeWithRollback = {
              ...diff,
              _rollback: {
                routeTemplate: '/finance/agreements/{parentId}/additions/{id}',
                pathParams: { parentId: args.agreementId, id: additionId },
                scope: 'agreements' as WriteScope,
                patchOps: rollbackOps,
              },
            };

            if (args.dryRun) {
              const plan = writeClient.stagePlan({
                tool: 'cw_apply_reconciliation_update',
                method: 'PATCH',
                routeTemplate: '/finance/agreements/{parentId}/additions/{id}',
                pathParams: { parentId: args.agreementId, id: additionId },
                payload: ops,
                summary,
                before: beforeWithRollback,
                expectedLastUpdated,
                activeProfile: activeProfile(),
              });
              const highImpactReasons: string[] = [];
              if (args.quantity === 0) highImpactReasons.push('sets billed quantity to 0');
              if (args.unitPrice === 0) highImpactReasons.push('sets unitPrice to $0');
              if (monthlyRevenueDelta <= -250) {
                highImpactReasons.push(`reduces recurring revenue by $${Math.abs(monthlyRevenueDelta).toFixed(2)}/mo`);
              }
              return pruneResponseData({
                mode: 'dry_run_preview',
                confirmRequired: true,
                ...(highImpactReasons.length > 0
                  ? {
                      highImpactWarning: `HIGH BILLING IMPACT: This change ${highImpactReasons.join('; ')}. Double-check agreement & seat counts with the user before confirming.`,
                    }
                  : {}),
                confirmToken: plan.token,
                expiresAt: plan.expiresAt,
                target: {
                  method: plan.method,
                  path: plan.resolvedPath,
                  profile: plan.profile,
                  company: refName(ag.company),
                  agreementName: ag.name,
                  product: refName(cur.product, String(cur.description ?? '')),
                  expectedLastUpdated,
                },
                financialImpact: {
                  monthlyRevenueDelta,
                  annualizedRevenueDelta: round2(monthlyRevenueDelta * 12),
                  monthlyCostDelta,
                },
                diff,
                patchOperations: ops,
              });
            }

            if (!args.confirmToken?.trim()) {
              throw new Error(
                'confirmToken is required when dryRun=false. Call cw_apply_reconciliation_update with dryRun=true first.'
              );
            }

            const exec = await writeClient.executeConfirmed<Record<string, unknown>>({
              confirmToken: args.confirmToken,
              tool: 'cw_apply_reconciliation_update',
              method: 'PATCH',
              routeTemplate: '/finance/agreements/{parentId}/additions/{id}',
              pathParams: { parentId: args.agreementId, id: args.additionId },
              payload: ops,
              activeProfile: activeProfile(),
              verifyConcurrency: async () => {
                const latest = await readClient.get<Record<string, unknown>>({
                  path: '/finance/agreements/{parentId}/additions/{id}',
                  pathParams: { parentId: args.agreementId, id: additionId },
                  fields: 'id,_info',
                });
                return getLastUpdated(latest.data);
              },
            });

            // Flush cached additions so subsequent read queries immediately see the updated seat count
            readClient.cache.clear();
            return pruneResponseData({
              mode: 'executed',
              ...exec,
              financialImpact: { monthlyRevenueDelta, monthlyCostDelta },
              diff,
            });
          }

          // action === 'create_addition'
          if (args.productId === undefined && !args.productIdentifier?.trim()) {
            throw new Error(
              'Provide either productId or productIdentifier when action="create_addition".'
            );
          }
          if (args.quantity === undefined) {
            throw new Error('quantity is required when action="create_addition".');
          }
          if (args.effectiveDate && !ISO_DATETIME_RE.test(args.effectiveDate.trim())) {
            throw new Error(
              'effectiveDate must be an ISO-8601 timestamp (e.g. "2026-12-19T00:00:00Z").'
            );
          }

          const payload: Record<string, unknown> = {
            product:
              args.productId !== undefined
                ? { id: args.productId }
                : { identifier: args.productIdentifier!.trim() },
            quantity: round2(args.quantity),
            billCustomer: args.billCustomer ?? 'Billable',
            ...(args.unitCost !== undefined ? { unitCost: round2(args.unitCost) } : {}),
            ...(args.unitPrice !== undefined ? { unitPrice: round2(args.unitPrice) } : {}),
            ...(args.description?.trim() ? { description: args.description.trim() } : {}),
            ...(args.effectiveDate ? { effectiveDate: args.effectiveDate.trim() } : {}),
          };

          const monthlyRev = round2(args.quantity * (args.unitPrice ?? 0));
          const summary = `Create Addition (${args.productIdentifier ?? `#${args.productId}`} x${args.quantity}) on Agreement #${args.agreementId} (${refName(ag.company)})`;

          if (args.dryRun) {
            const plan = writeClient.stagePlan({
              tool: 'cw_apply_reconciliation_update',
              method: 'POST',
              routeTemplate: '/finance/agreements/{parentId}/additions',
              pathParams: { parentId: args.agreementId },
              payload,
              summary,
              activeProfile: activeProfile(),
            });
            return pruneResponseData({
              mode: 'dry_run_preview',
              confirmRequired: true,
              confirmToken: plan.token,
              expiresAt: plan.expiresAt,
              target: {
                method: plan.method,
                path: plan.resolvedPath,
                profile: plan.profile,
                company: refName(ag.company),
                agreementName: ag.name,
              },
              financialImpact: {
                estimatedMonthlyRevenue: monthlyRev,
                estimatedMonthlyCost: round2(args.quantity * (args.unitCost ?? 0)),
              },
              payload,
            });
          }

          if (!args.confirmToken?.trim()) {
            throw new Error(
              'confirmToken is required when dryRun=false. Call cw_apply_reconciliation_update with dryRun=true first.'
            );
          }

          const exec = await writeClient.executeConfirmed<Record<string, unknown>>({
            confirmToken: args.confirmToken,
            tool: 'cw_apply_reconciliation_update',
            method: 'POST',
            routeTemplate: '/finance/agreements/{parentId}/additions',
            pathParams: { parentId: args.agreementId },
            payload,
            activeProfile: activeProfile(),
          });

          readClient.cache.clear();
          return pruneResponseData({ mode: 'executed', ...exec });
        })
    );

    // Batch Reconciliation Update (up to 25 Pax8/M365/RMM agreement addition fixes with ONE confirmation token)
    server.registerTool(
      'cw_batch_reconciliation_update',
      {
        title: 'Batch Apply Agreement Reconciliation Fixes (Dry-Run & Confirm)',
        description:
          'Stages up to 25 approved Pax8 / M365 / RMM agreement addition updates (PATCH) or creations (POST) ' +
          'into a single consolidated dry-run financial impact preview with ONE single-use batch confirmToken. ' +
          'Executes sequentially with per-item optimistic concurrency and individual SQLite audit + rollback entries.',
        inputSchema: {
          updates: z
            .array(
              z.object({
                action: z.enum(['update_addition', 'create_addition']),
                agreementId: z.number().int().positive(),
                additionId: z.number().int().positive().optional(),
                productId: z.number().int().positive().optional(),
                productIdentifier: z.string().optional(),
                quantity: z.number().min(0).max(100000).optional(),
                unitCost: z.number().min(0).max(100000).optional(),
                unitPrice: z.number().min(0).max(100000).optional(),
                description: z.string().max(250).optional(),
                billCustomer: z.enum(['Billable', 'DoNotBill', 'NoDefault']).optional(),
              })
            )
            .min(1)
            .max(25),
          dryRun: z.boolean().optional().default(true),
          confirmToken: z.string().optional(),
        },
        annotations: CONTROLLED_WRITE_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          const operations: BatchWriteOperation[] = [];
          const previewLines: Array<Record<string, unknown>> = [];
          let totalMonthlyRevDelta = 0;
          let totalMonthlyCostDelta = 0;

          const agreementCache = new Map<number, Record<string, unknown>>();
          const getAgreement = async (id: number) => {
            let ag = agreementCache.get(id);
            if (!ag) {
              const r = await readClient.get<Record<string, unknown>>({
                path: '/finance/agreements/{id}',
                pathParams: { id },
                fields: 'id,name,company,cancelledFlag',
              });
              ag = r.data;
              agreementCache.set(id, ag);
            }
            if (ag.cancelledFlag === true) {
              throw new Error(`Refusing batch item: Agreement #${id} is cancelled.`);
            }
            return ag;
          };

          for (let idx = 0; idx < args.updates.length; idx += 1) {
            const item = args.updates[idx]!;
            const ag = await getAgreement(item.agreementId);
            const companyName = refName(ag.company);
            const key = `item_${idx + 1}_ag${item.agreementId}`;

            if (item.action === 'update_addition') {
              if (item.additionId === undefined) {
                throw new Error(`Item #${idx + 1}: additionId is required for update_addition.`);
              }
              const cur = (
                await readClient.get<Record<string, unknown>>({
                  path: '/finance/agreements/{parentId}/additions/{id}',
                  pathParams: { parentId: item.agreementId, id: item.additionId },
                  fields: 'id,product,description,quantity,unitCost,unitPrice,billCustomer,_info',
                })
              ).data;

              const ops: Array<{ op: 'replace'; path: string; value: unknown }> = [];
              const rollbackOps: Array<{ op: 'replace'; path: string; value: unknown }> = [];
              const diff: Record<string, { before: unknown; after: unknown }> = {};

              if (item.quantity !== undefined) {
                ops.push({ op: 'replace', path: '/quantity', value: round2(item.quantity) });
                rollbackOps.push({ op: 'replace', path: '/quantity', value: cur.quantity ?? 0 });
                diff.quantity = { before: cur.quantity ?? 0, after: round2(item.quantity) };
              }
              if (item.unitCost !== undefined) {
                ops.push({ op: 'replace', path: '/unitCost', value: round2(item.unitCost) });
                rollbackOps.push({ op: 'replace', path: '/unitCost', value: cur.unitCost ?? 0 });
                diff.unitCost = { before: cur.unitCost ?? 0, after: round2(item.unitCost) };
              }
              if (item.unitPrice !== undefined) {
                ops.push({ op: 'replace', path: '/unitPrice', value: round2(item.unitPrice) });
                rollbackOps.push({ op: 'replace', path: '/unitPrice', value: cur.unitPrice ?? 0 });
                diff.unitPrice = { before: cur.unitPrice ?? 0, after: round2(item.unitPrice) };
              }
              if (item.description !== undefined) {
                ops.push({ op: 'replace', path: '/description', value: item.description.trim() });
                rollbackOps.push({ op: 'replace', path: '/description', value: cur.description ?? '' });
                diff.description = { before: cur.description ?? '', after: item.description.trim() };
              }
              if (item.billCustomer !== undefined) {
                ops.push({ op: 'replace', path: '/billCustomer', value: item.billCustomer });
                rollbackOps.push({ op: 'replace', path: '/billCustomer', value: cur.billCustomer ?? 'Billable' });
                diff.billCustomer = { before: cur.billCustomer ?? '', after: item.billCustomer };
              }
              if (ops.length === 0) {
                throw new Error(`Item #${idx + 1}: provide at least one field to update.`);
              }

              const oldQty = Number(cur.quantity ?? 0);
              const newQty = item.quantity ?? oldQty;
              const oldPrice = Number(cur.unitPrice ?? 0);
              const newPrice = item.unitPrice ?? oldPrice;
              const oldCost = Number(cur.unitCost ?? 0);
              const newCost = item.unitCost ?? oldCost;
              const revDelta = round2(newQty * newPrice - oldQty * oldPrice);
              const costDelta = round2(newQty * newCost - oldQty * oldCost);
              totalMonthlyRevDelta += revDelta;
              totalMonthlyCostDelta += costDelta;

              operations.push({
                key,
                method: 'PATCH',
                routeTemplate: '/finance/agreements/{parentId}/additions/{id}',
                pathParams: { parentId: item.agreementId, id: item.additionId },
                payload: ops,
                summary: `Batch PATCH Addition #${item.additionId} (${companyName}): rev delta $${revDelta}/mo`,
                before: {
                  ...diff,
                  _rollback: {
                    routeTemplate: '/finance/agreements/{parentId}/additions/{id}',
                    pathParams: { parentId: item.agreementId, id: item.additionId },
                    scope: 'agreements' as WriteScope,
                    patchOps: rollbackOps,
                  },
                },
                expectedLastUpdated: getLastUpdated(cur),
              });
              previewLines.push({
                key,
                action: 'update_addition',
                companyName,
                agreementId: item.agreementId,
                additionId: item.additionId,
                product: refName(cur.product, String(cur.description ?? '')),
                monthlyRevenueDelta: revDelta,
                monthlyCostDelta: costDelta,
                diff,
              });
            } else {
              if (item.productId === undefined && !item.productIdentifier?.trim()) {
                throw new Error(`Item #${idx + 1}: productId or productIdentifier is required for create_addition.`);
              }
              if (item.quantity === undefined) {
                throw new Error(`Item #${idx + 1}: quantity is required for create_addition.`);
              }
              const payload: Record<string, unknown> = {
                product:
                  item.productId !== undefined
                    ? { id: item.productId }
                    : { identifier: item.productIdentifier!.trim() },
                quantity: round2(item.quantity),
                billCustomer: item.billCustomer ?? 'Billable',
                ...(item.unitCost !== undefined ? { unitCost: round2(item.unitCost) } : {}),
                ...(item.unitPrice !== undefined ? { unitPrice: round2(item.unitPrice) } : {}),
                ...(item.description?.trim() ? { description: item.description.trim() } : {}),
              };
              const revDelta = round2(item.quantity * (item.unitPrice ?? 0));
              const costDelta = round2(item.quantity * (item.unitCost ?? 0));
              totalMonthlyRevDelta += revDelta;
              totalMonthlyCostDelta += costDelta;

              operations.push({
                key,
                method: 'POST',
                routeTemplate: '/finance/agreements/{parentId}/additions',
                pathParams: { parentId: item.agreementId },
                payload,
                summary: `Batch POST Addition (${item.productIdentifier ?? `#${item.productId}`} x${item.quantity}) on Agreement #${item.agreementId} (${companyName})`,
              });
              previewLines.push({
                key,
                action: 'create_addition',
                companyName,
                agreementId: item.agreementId,
                product: item.productIdentifier ?? `#${item.productId}`,
                quantity: item.quantity,
                monthlyRevenueDelta: revDelta,
                monthlyCostDelta: costDelta,
              });
            }
          }

          if (args.dryRun) {
            const plan = writeClient.stageBatchPlan({
              tool: 'cw_batch_reconciliation_update',
              scope: 'agreements',
              operations,
              activeProfile: activeProfile(),
            });
            const batchHighImpact = totalMonthlyRevDelta <= -250;
            return pruneResponseData({
              mode: 'dry_run_preview',
              confirmRequired: true,
              ...(batchHighImpact
                ? {
                    highImpactWarning: `HIGH BILLING IMPACT: Batch reduces recurring revenue by $${Math.abs(round2(totalMonthlyRevDelta)).toFixed(2)}/mo across ${operations.length} item(s). Verify before confirming.`,
                  }
                : {}),
              confirmToken: plan.token,
              expiresAt: plan.expiresAt,
              profile: plan.profile,
              summary: {
                itemCount: operations.length,
                totalMonthlyRevenueDelta: round2(totalMonthlyRevDelta),
                totalAnnualizedRevenueDelta: round2(totalMonthlyRevDelta * 12),
                totalMonthlyCostDelta: round2(totalMonthlyCostDelta),
              },
              items: previewLines,
            });
          }

          if (!args.confirmToken?.trim()) {
            throw new Error(
              'confirmToken is required when dryRun=false. Call cw_batch_reconciliation_update with dryRun=true first.'
            );
          }

          const batchResult = await writeClient.executeConfirmedBatch({
            confirmToken: args.confirmToken,
            tool: 'cw_batch_reconciliation_update',
            operations,
            activeProfile: activeProfile(),
            verifyItemConcurrency: async (item) => {
              if (item.method !== 'PATCH' || !item.pathParams) return undefined;
              const latest = await readClient.get<Record<string, unknown>>({
                path: item.routeTemplate,
                pathParams: item.pathParams,
                fields: 'id,_info',
              });
              return getLastUpdated(latest.data);
            },
          });

          readClient.cache.clear();
          return pruneResponseData({
            mode: 'executed',
            ...batchResult,
            totalMonthlyRevenueDelta: round2(totalMonthlyRevDelta),
          });
        })
    );
  }

  // =========================================================================
  // SCOPE: schedule (dispatch technician with calendar overlap conflict check)
  // =========================================================================
  if (writeClient.hasScope('schedule')) {
    server.registerTool(
      'cw_create_schedule_entry',
      {
        title: 'Dispatch / Create Technician Schedule Entry (Dry-Run & Confirm)',
        description:
          'Creates a ConnectWise schedule entry (POST /schedule/entries) dispatching a member onto a service ' +
          'or project ticket. Checks overlapping existing schedule entries during dry-run to flag calendar conflicts.',
        inputSchema: {
          memberIdentifier: z.string().min(1).describe('Member identifier or name to dispatch.'),
          objectId: z.number().int().positive().describe('Target Service Ticket ID or Project Ticket ID.'),
          scheduleTypeIdentifier: z
            .enum(['S', 'C', 'A'])
            .optional()
            .default('S')
            .describe('ConnectWise schedule type ("S"=Service/Project Ticket, "C"=Activity, "A"=General; default "S").'),
          dateStart: z.string().describe('Start ISO-8601 timestamp (e.g. "2026-12-20T15:00:00Z").'),
          dateEnd: z.string().describe('End ISO-8601 timestamp (e.g. "2026-12-20T16:30:00Z").'),
          name: z.string().max(250).optional().describe('Optional schedule label / dispatch note.'),
          statusName: z.string().optional().describe('Optional schedule status (e.g. "Tentative" or "Firm").'),
          allowScheduleConflictsFlag: z.boolean().optional().default(false),
          notifyResource: z.boolean().optional().default(false),
          dryRun: z.boolean().optional().default(true),
          confirmToken: z.string().optional(),
        },
        annotations: CONTROLLED_WRITE_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          if (!ISO_DATETIME_RE.test(args.dateStart.trim()) || !ISO_DATETIME_RE.test(args.dateEnd.trim())) {
            throw new Error('dateStart and dateEnd must be ISO-8601 timestamps with timezone.');
          }
          const startMs = Date.parse(args.dateStart);
          const endMs = Date.parse(args.dateEnd);
          if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
            throw new Error('dateEnd must be strictly after dateStart.');
          }

          const member = await resolver.resolveMember({ memberSearch: args.memberIdentifier });
          const dayStart = `${args.dateStart.slice(0, 10)}T00:00:00Z`;
          const dayEnd = `${args.dateEnd.slice(0, 10)}T23:59:59Z`;

          // Check existing calendar entries on that day for overlap warnings (strictly GET)
          const existingRes = await readClient
            .get<Array<Record<string, unknown>>>({
              path: '/schedule/entries',
              conditions: joinConditions([
                cwEquals('member/id', member.id),
                `dateStart >= [${dayStart}]`,
                `dateStart <= [${dayEnd}]`,
              ]),
              fields: 'id,name,objectId,dateStart,dateEnd,doneFlag',
              pageSize: 50,
            })
            .catch(() => ({ data: [] as Array<Record<string, unknown>> }));

          const conflicts = (Array.isArray(existingRes.data) ? existingRes.data : []).filter((e) => {
            if (e.doneFlag) return false;
            const es = typeof e.dateStart === 'string' ? Date.parse(e.dateStart) : NaN;
            const ee = typeof e.dateEnd === 'string' ? Date.parse(e.dateEnd) : NaN;
            return Number.isFinite(es) && Number.isFinite(ee) && es < endMs && ee > startMs;
          });

          const payload: Record<string, unknown> = {
            objectId: args.objectId,
            type: { identifier: args.scheduleTypeIdentifier },
            member: { id: member.id, identifier: member.identifier },
            dateStart: args.dateStart.trim(),
            dateEnd: args.dateEnd.trim(),
            ...(args.name?.trim() ? { name: args.name.trim() } : {}),
            ...(args.statusName?.trim() ? { status: { name: args.statusName.trim() } } : {}),
            allowScheduleConflictsFlag: args.allowScheduleConflictsFlag,
            notifyResource: args.notifyResource,
          };

          const summary = `Schedule ${member.identifier} on #${args.objectId} (${args.dateStart.slice(0, 16)} → ${args.dateEnd.slice(11, 16)})`;

          if (args.dryRun) {
            const plan = writeClient.stagePlan({
              tool: 'cw_create_schedule_entry',
              method: 'POST',
              routeTemplate: '/schedule/entries',
              payload,
              summary,
              before: { member: member.identifier, conflictsFound: conflicts.length },
              activeProfile: activeProfile(),
            });
            return pruneResponseData({
              mode: 'dry_run_preview',
              confirmRequired: true,
              confirmToken: plan.token,
              expiresAt: plan.expiresAt,
              ...(conflicts.length > 0
                ? {
                    conflictWarning: `${member.identifier} already has ${conflicts.length} overlapping schedule entry/entries during this window.`,
                    overlappingEntries: conflicts,
                  }
                : {}),
              target: { method: plan.method, path: plan.resolvedPath, profile: plan.profile },
              payload,
            });
          }

          if (!args.confirmToken?.trim()) {
            throw new Error(
              'confirmToken is required when dryRun=false. Call cw_create_schedule_entry with dryRun=true first.'
            );
          }

          const exec = await writeClient.executeConfirmed<Record<string, unknown>>({
            confirmToken: args.confirmToken,
            tool: 'cw_create_schedule_entry',
            method: 'POST',
            routeTemplate: '/schedule/entries',
            payload,
            activeProfile: activeProfile(),
          });
          return pruneResponseData({ mode: 'executed', ...exec });
        })
    );
  }

  // =========================================================================
  // SCOPE: expenses (log expense / mileage entry with documentation check)
  // =========================================================================
  if (writeClient.hasScope('expenses')) {
    server.registerTool(
      'cw_create_expense_entry',
      {
        title: 'Create Expense / Mileage Entry (Dry-Run & Confirm)',
        description:
          'Creates a ConnectWise expense entry (POST /expense/entries) with member, type, amount, date, ' +
          'billableOption, and notes. Always defaults to dryRun=true first.',
        inputSchema: {
          memberIdentifier: z.string().min(1).describe('Member identifier or name submitting the expense.'),
          expenseTypeName: z.string().min(1).describe('ConnectWise Expense Type name (e.g. "Mileage", "Travel", "Parking").'),
          amount: z.number().positive().max(50000).describe('Expense dollar amount (> 0).'),
          date: z.string().describe('Expense date in ISO-8601 format (e.g. "2026-12-19T00:00:00Z").'),
          companyName: z.string().optional().describe('Optional client company name to attach.'),
          companyId: z.number().int().positive().optional(),
          chargeToId: z.number().int().positive().optional().describe('Optional Ticket/Project ID.'),
          chargeToType: z
            .enum(['Company', 'ServiceTicket', 'ProjectTicket', 'ChargeCode', 'Activity'])
            .optional(),
          billableOption: z
            .enum(['Billable', 'DoNotBill', 'NoCharge'])
            .optional()
            .default('DoNotBill'),
          notes: z.string().min(3).max(4000).describe('Expense justification / receipt description (required for audit hygiene).'),
          dryRun: z.boolean().optional().default(true),
          confirmToken: z.string().optional(),
        },
        annotations: CONTROLLED_WRITE_API_ANNOTATIONS,
      },
      async (args) =>
        runSafeTool(async () => {
          if (!ISO_DATETIME_RE.test(args.date.trim())) {
            throw new Error('date must be an ISO-8601 timestamp (e.g. "2026-12-19T00:00:00Z").');
          }
          const member = await resolver.resolveMember({ memberSearch: args.memberIdentifier });
          const company =
            args.companyId !== undefined || args.companyName
              ? await resolver.resolveCompany({
                  companyId: args.companyId,
                  companyName: args.companyName,
                })
              : undefined;

          const payload: Record<string, unknown> = {
            member: { id: member.id, identifier: member.identifier },
            type: { name: args.expenseTypeName.trim() },
            amount: round2(args.amount),
            date: args.date.trim(),
            billableOption: args.billableOption,
            notes: args.notes.trim(),
            ...(company ? { company: { id: company.id, name: company.name } } : {}),
            ...(args.chargeToId !== undefined ? { chargeToId: args.chargeToId } : {}),
            ...(args.chargeToType ? { chargeToType: args.chargeToType } : {}),
          };

          const summary = `Log $${round2(args.amount)} ${args.expenseTypeName.trim()} expense for ${member.identifier}${company ? ` (${company.name})` : ''}`;

          if (args.dryRun) {
            const plan = writeClient.stagePlan({
              tool: 'cw_create_expense_entry',
              method: 'POST',
              routeTemplate: '/expense/entries',
              payload,
              summary,
              activeProfile: activeProfile(),
            });
            return pruneResponseData({
              mode: 'dry_run_preview',
              confirmRequired: true,
              confirmToken: plan.token,
              expiresAt: plan.expiresAt,
              target: { method: plan.method, path: plan.resolvedPath, profile: plan.profile },
              payload,
            });
          }

          if (!args.confirmToken?.trim()) {
            throw new Error(
              'confirmToken is required when dryRun=false. Call cw_create_expense_entry with dryRun=true first.'
            );
          }

          const exec = await writeClient.executeConfirmed<Record<string, unknown>>({
            confirmToken: args.confirmToken,
            tool: 'cw_create_expense_entry',
            method: 'POST',
            routeTemplate: '/expense/entries',
            payload,
            activeProfile: activeProfile(),
          });
          return pruneResponseData({ mode: 'executed', ...exec });
        })
    );
  }
}
