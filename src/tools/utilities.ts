import { pathToFileURL } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import type { ConnectWiseWriteClient } from '../api/write-client.js';
import { cwDateRange, cwEquals, joinConditions } from '../api/conditions.js';
import { pruneResponseData, sanitizeUntrustedString } from '../api/prune.js';
import type { ConnectWiseEntityResolver } from '../api/resolver.js';
import type { ConnectWiseCatalog } from '../catalog/index.js';
import {
  assertDiskExportAllowed,
  resolveExportDir,
  resolveSafeFileInDir,
  writeSecureFileSync,
} from '../config/fs-safe.js';
import {
  describeCredentialVaultBackend,
  getCredentialVaultBackend,
  listKeychainProfiles,
} from '../config/keychain.js';
import type { LocalInsightsStore } from '../storage/snapshots.js';
import { formatConnectWiseReport } from './domains.js';
import {
  APP_ONLY_TOOL_META,
  DASHBOARD_ENTRYPOINT_META,
  LOCAL_WRITE_ANNOTATIONS,
  READ_ONLY_API_ANNOTATIONS,
  READ_ONLY_LOCAL_ANNOTATIONS,
  runSafeTool,
} from './helpers.js';

/**
 * Flattens one level of ConnectWise reference objects (e.g. `company: { id, name }`)
 * into clean tabular columns for CSV/Markdown export.
 */
export function flattenRecordForExport(record: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(record)) {
    if (val === null || val === undefined) continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      out[key] = String(val);
    } else if (Array.isArray(val)) {
      const compact = val
        .map((item) => {
          if (item && typeof item === 'object') {
            const o = item as Record<string, unknown>;
            return String(o.name ?? o.value ?? o.identifier ?? o.id ?? JSON.stringify(o));
          }
          return String(item);
        })
        .join('; ');
      if (compact) out[key] = compact;
    } else if (typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      if (typeof obj.name === 'string' && obj.name) {
        out[key] = obj.name;
      } else if (typeof obj.identifier === 'string' && obj.identifier) {
        out[key] = obj.identifier;
      } else if (key === '_info') {
        if (typeof obj.dateEntered === 'string') out.dateEntered = obj.dateEntered;
        if (typeof obj.lastUpdated === 'string') out.lastUpdated = obj.lastUpdated;
      } else {
        out[key] = JSON.stringify(obj);
      }
    }
  }
  return out;
}

export function serializeRowsToCsv(rows: Array<Record<string, string>>, columns: string[]): string {
  const escapeCell = (raw: string): string => {
    // Strip invisible Unicode smuggling/soft-hyphens first so they cannot hide a leading formula trigger
    const clean = sanitizeUntrustedString(raw);
    // Guard against spreadsheet formula & DDE injection (=, +, -, @, |, tab, CR, LF)
    // while preserving genuine finite negative numbers like "-5.25"
    const isStrictNegativeNumber = /^-\d+(?:\.\d+)?$/.test(clean);
    const safe =
      !isStrictNegativeNumber && /^[\s\t\r\n]*[=+\-@|\t\r\n]/.test(clean) ? `'${clean}` : clean;
    if (/[",\r\n]/.test(safe)) {
      return `"${safe.replace(/"/g, '""')}"`;
    }
    return safe;
  };

  const lines: string[] = [columns.map(escapeCell).join(',')];
  for (const row of rows) {
    lines.push(
      columns.map((col) => escapeCell(Object.hasOwn(row, col) ? (row[col] ?? '') : '')).join(',')
    );
  }
  return `${lines.join('\n')}\n`;
}

export function serializeRowsToMarkdown(
  rows: Array<Record<string, string>>,
  columns: string[],
  title: string
): string {
  const safeTitle = sanitizeUntrustedString(title).replace(/[\r\n]+/g, ' ').replace(/[<>]/g, '').trim();
  const esc = (v: string) =>
    sanitizeUntrustedString(v)
      .replace(/\|/g, '\\|')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/[\r\n]+/g, ' ');
  const lines: string[] = [
    `# ${safeTitle}`,
    '',
    `Exported ${rows.length} rows on ${new Date().toISOString()}`,
    '',
    `| ${columns.map(esc).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
  ];
  for (const row of rows) {
    lines.push(
      `| ${columns.map((c) => esc(Object.hasOwn(row, c) ? (row[c] ?? '') : '')).join(' | ')} |`
    );
  }
  return `${lines.join('\n')}\n`;
}

function resolveSafeExportPath(filename: string | undefined, format: 'csv' | 'markdown'): string {
  const baseDir = resolveExportDir();
  const ext = format === 'csv' ? '.csv' : '.md';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return resolveSafeFileInDir(baseDir, filename, `connectwise-export-${stamp}`, ext);
}

function defaultWeekBounds(): { dateFrom: string; dateTo: string } {
  const now = new Date();
  const to = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - 6 * 86_400_000).toISOString().slice(0, 10);
  return { dateFrom: from, dateTo: to };
}

export function registerUtilityTools(
  server: McpServer,
  catalog: ConnectWiseCatalog,
  client: ConnectWiseReadOnlyClient,
  resolver: ConnectWiseEntityResolver,
  metaInfo: {
    toolset: string;
    getToolCount: () => number;
    store?: LocalInsightsStore;
    writeClient?: ConnectWiseWriteClient;
    ephemeral?: boolean;
    retentionDays?: number;
    disableL2Cache?: boolean;
    profileLocked?: boolean;
  }
): void {
  // 1. Export large query or SQL report to CSV / Markdown
  server.registerTool(
    'cw_export_data',
    {
      title: 'Export ConnectWise Data to CSV or Markdown',
      description:
        'Auto-paginates a read-only ConnectWise GET endpoint (or built-in /system/reports/{reportName} view) ' +
        'up to 5,000 rows and exports a clean CSV or Markdown table to ~/Downloads/connectwise-exports/ ' +
        '(or CONNECTWISE_EXPORT_DIR). Ideal for Excel, finance audits, and QBR decks without flooding chat context.',
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe('Allowlisted GET endpoint path (e.g. "/service/tickets", "/time/entries"). Mutually exclusive with reportName.'),
        pathParams: z
          .record(z.string(), z.union([z.string(), z.number()]))
          .optional()
          .describe('Path parameter values if path contains placeholders.'),
        reportName: z
          .string()
          .optional()
          .describe('Built-in ConnectWise report name (from cw_run_report action="list"). Mutually exclusive with path.'),
        conditions: z.string().optional().describe('ConnectWise filter conditions.'),
        childConditions: z.string().optional(),
        customFieldConditions: z.string().optional(),
        orderBy: z.string().optional(),
        fields: z.string().optional().describe('Comma-separated columns/fields to export.'),
        format: z.enum(['csv', 'markdown']).optional().default('csv'),
        filename: z
          .string()
          .optional()
          .describe('Optional base filename (sanitized; extension added automatically).'),
        maxPages: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .default(10)
          .describe('Max pages to auto-paginate for endpoint exports (default 10, 250 rows/page).'),
        pageSize: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .default(250),
      },
      annotations: LOCAL_WRITE_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        assertDiskExportAllowed('cw_export_data', metaInfo.ephemeral);
        if (!args.path && !args.reportName) {
          throw new Error('Provide either `path` (GET endpoint) or `reportName` (built-in report).');
        }
        if (args.path && args.reportName) {
          throw new Error('Provide only one of `path` or `reportName`, not both.');
        }

        let rawRows: Array<Record<string, unknown>> = [];
        let truncated = false;
        let sourceLabel = '';

        if (args.reportName) {
          sourceLabel = `ConnectWise Report: ${args.reportName}`;
          const res = await client.get<{
            column_definitions?: Array<Record<string, unknown>>;
            row_values?: unknown[][];
          }>({
            path: '/system/reports/{reportName}',
            pathParams: { reportName: args.reportName },
            conditions: args.conditions,
            orderBy: args.orderBy,
            fields: args.fields,
            page: 1,
            pageSize: Math.min(1000, args.pageSize),
          });
          const formatted = formatConnectWiseReport(args.reportName, res.data);
          rawRows = formatted.rows;
          truncated = formatted.rowCount === Math.min(1000, args.pageSize);
        } else {
          sourceLabel = `ConnectWise GET ${args.path}`;
          const res = await client.getAll<Record<string, unknown>>({
            path: args.path!,
            pathParams: args.pathParams,
            conditions: args.conditions,
            childConditions: args.childConditions,
            customFieldConditions: args.customFieldConditions,
            orderBy: args.orderBy,
            fields: args.fields,
            pageSize: args.pageSize,
            maxPages: args.maxPages,
            maxItems: 5000,
          });
          rawRows = res.data;
          truncated = res.pagination.truncated;
        }

        const safeRows = pruneResponseData(rawRows);
        const flatRows = safeRows.map((r) => flattenRecordForExport(r));
        const colSet = new Set<string>();
        for (const r of flatRows) {
          for (const k of Object.keys(r)) colSet.add(k);
        }
        const columns = [...colSet];

        const filePath = resolveSafeExportPath(args.filename, args.format);
        const content =
          args.format === 'csv'
            ? serializeRowsToCsv(flatRows, columns)
            : serializeRowsToMarkdown(flatRows, columns, sourceLabel);

        writeSecureFileSync(filePath, content);

        return {
          exported: true,
          source: sourceLabel,
          format: args.format,
          filePath,
          byteLength: Buffer.byteLength(content, 'utf8'),
          rowCount: flatRows.length,
          columnCount: columns.length,
          columns,
          truncated,
          previewRows: flatRows.slice(0, 5),
        };
      })
  );

  // 2. Server Diagnostics & Cache Control
  server.registerTool(
    'cw_server_diagnostics',
    {
      title: 'ConnectWise MCP Server Diagnostics & Cache Control',
      description:
        'Returns read-only server diagnostics (catalog version, endpoint count, active toolset, ' +
        'TTL cache hit/miss stats). Pass clearCache=true to flush cached boards, members, custom fields, and reports.',
      inputSchema: {
        clearCache: z
          .boolean()
          .optional()
          .default(false)
          .describe('Flush the in-memory lookup cache so subsequent queries fetch fresh data (default false).'),
      },
      annotations: READ_ONLY_LOCAL_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(() => {
        const before = client.cache.stats();
        let l2ClearedCount = 0;
        if (args.clearCache) {
          l2ClearedCount = client.clearAllCaches().l2ClearedCount;
        }
        const totalCacheLookups = before.hits + before.misses;
        return {
          server: 'connectwise-psa-readonly',
          version: '4.4.4',
          mode: metaInfo.writeClient ? 'controlled-write-opt-in' : 'strictly-read-only',
          writeMode: metaInfo.writeClient
            ? metaInfo.writeClient.getStatus()
            : { enabled: false },
          privacyControls: {
            ephemeralMode: Boolean(metaInfo.ephemeral),
            l2DiskCacheDisabled: Boolean(metaInfo.disableL2Cache),
            retentionDays: metaInfo.retentionDays ?? null,
            profileLocked: Boolean(metaInfo.profileLocked),
            unicodeSmugglingSanitizer: true,
            credentialVault: {
              backend: getCredentialVaultBackend(),
              label: describeCredentialVaultBackend(),
            },
          },
          apiVersion: catalog.apiVersion,
          catalogGetEndpoints: catalog.endpointCount,
          catalogSchemas: catalog.schemaCount,
          activeToolset: metaInfo.toolset,
          registeredToolsCount: metaInfo.getToolCount(),
          activeProfile: client.getActiveProfileInfo(),
          availableProfiles: [
            ...new Set([...listKeychainProfiles(), client.getActiveProfileInfo().profile]),
          ].sort(),
          cacheCleared: args.clearCache,
          ...(args.clearCache ? { l2CacheClearedEntries: l2ClearedCount } : {}),
          cacheHitRatePercent:
            totalCacheLookups > 0
              ? Number(((before.hits / totalCacheLookups) * 100).toFixed(1))
              : 0,
          cacheStats: args.clearCache ? { before, after: client.cache.stats() } : before,
          apiTelemetry: client.getTelemetry(),
          ...(metaInfo.store ? { localStore: metaInfo.store.getStats() } : {}),
        };
      })
  );

  // 3. Interactive Executive Dashboard Entrypoint (MCP App — side pane + sidebar + inline)
  server.registerTool(
    'cw_open_dashboard',
    {
      title: 'Open ConnectWise PSA Dashboard',
      description:
        'Opens the interactive read-only ConnectWise PSA Dashboard UI (renders in the side pane, ' +
        'sidebar, or inline). Loads live KPIs (open tickets, active projects, active agreements, ' +
        '7-day hours) plus interactive tabs for Board Health, Time & Utilization, Timesheet Audit, ' +
        'Renewal Radar, Client Risk Radar, Tech Workload, SLA Performance, and Global Search.',
      inputSchema: {
        initialTab: z
          .enum([
            'overview',
            'board_health',
            'ticket_aging',
            'service_noise',
            'company_360',
            'project_health',
            'agreement_ehr',
            'ar_aging',
            'sales_pipeline',
            'asset_health',
            'daily_standup',
            'compare_periods',
            'time_summary',
            'timesheet_audit',
            'time_hygiene',
            'billing_wip',
            'team_availability',
            'renewal_radar',
            'client_risk',
            'tech_workload',
            'sla',
            'csat',
            'kpi_trends',
            'profitability_matrix',
            'service_scorecard',
            'billing_leakage',
            'project_portfolio',
            'reopen_audit',
            'expense_audit',
            'reconciliation_history',
            'anomaly_alerts',
            'executive_board_pack',
            'qbr_pack',
            'license_reconciliation',
            'search',
          ])
          .optional()
          .default('overview')
          .describe('Optional initial dashboard tab (defaults to "overview").'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_ENTRYPOINT_META,
    },
    async (args) =>
      runSafeTool(
        async () => {
          const week = defaultWeekBounds();
          const safe = async <T>(fn: () => Promise<T>): Promise<T | null> => {
            try {
              return await fn();
            } catch {
              return null;
            }
          };

          const [
            boards,
            members,
            openTicketsCount,
            openProjectsCount,
            activeProjectsList,
            activeAgreementsCount,
            activeCompaniesCount,
            recentTimeEntries,
          ] = await Promise.all([
            safe(() => resolver.getActiveBoards({ projectFlag: false })),
            safe(() => resolver.getActiveMembers()),
            safe(() =>
              client.count({
                path: '/service/tickets',
                conditions: cwEquals('closedFlag', false),
              })
            ),
            safe(() =>
              client.count({
                path: '/project/projects',
                conditions: cwEquals('closedFlag', false),
              })
            ),
            safe(() =>
              client.get<Array<Record<string, unknown>>>({
                path: '/project/projects',
                conditions: cwEquals('closedFlag', false),
                fields: 'id,name,company,status,percentComplete',
                orderBy: 'id desc',
                pageSize: 30,
              })
            ),
            safe(() =>
              client.count({
                path: '/finance/agreements',
                conditions: cwEquals('cancelledFlag', false),
              })
            ),
            safe(() =>
              client.count({
                path: '/company/companies',
                conditions: cwEquals('deletedFlag', false),
              })
            ),
            safe(() =>
              client.getAll<Record<string, unknown>>({
                path: '/time/entries',
                conditions: joinConditions(cwDateRange('timeStart', week.dateFrom, week.dateTo)),
                fields: 'id,actualHours,billableOption',
                pageSize: 250,
                maxPages: 4,
              })
            ),
          ]);

          let weekHours = 0;
          let weekBillable = 0;
          if (recentTimeEntries) {
            for (const te of recentTimeEntries.data) {
              const ah = typeof te.actualHours === 'number' ? te.actualHours : 0;
              weekHours += ah;
              if (te.billableOption === 'Billable') weekBillable += ah;
            }
          }

          return pruneResponseData({
            _view: 'executive_home',
            initialTab: args.initialTab,
            generatedAt: new Date().toISOString(),
            defaultDateRange: week,
            activeProfile: client.getActiveProfileInfo(),
            writeMode: metaInfo.writeClient
              ? metaInfo.writeClient.getStatus()
              : { enabled: false },
            availableProfiles: [
              ...new Set([...listKeychainProfiles(), client.getActiveProfileInfo().profile]),
            ].sort(),
            ...(metaInfo.store ? { storeStats: metaInfo.store.getStats() } : {}),
            kpis: {
              openServiceTickets: openTicketsCount?.count ?? null,
              activeProjects: openProjectsCount?.count ?? null,
              activeAgreements: activeAgreementsCount?.count ?? null,
              activeCompanies: activeCompaniesCount?.count ?? null,
              activeMembers: members?.filter((m) => m.licenseClass !== 'A').length ?? null,
              activeServiceBoards: boards?.length ?? null,
              last7DaysHours: Number(weekHours.toFixed(2)),
              last7DaysBillableHours: Number(weekBillable.toFixed(2)),
              last7DaysBillablePercent:
                weekHours > 0 ? Number(((weekBillable / weekHours) * 100).toFixed(1)) : null,
            },
            boards: (boards ?? []).map((b) => ({ id: b.id, name: b.name })),
            projects: (activeProjectsList?.data ?? []).map((p) => ({
              id: p.id,
              name: p.name,
              company: (p.company as { name?: string } | undefined)?.name,
            })),
            members: (members ?? [])
              .filter((m) => m.licenseClass !== 'A')
              .map((m) => ({
                id: m.id,
                identifier: m.identifier,
                name: `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim(),
                department: m.defaultDepartment?.name,
              })),
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 4. App-Only Table Exporter (hidden from LLM via visibility: ["app"]; powers one-click CSV/MD export in Dashboard UI)
  server.registerTool(
    'cw_app_export_table',
    {
      title: 'Export Current Dashboard Table',
      description:
        'App-only helper called by the ConnectWise Dashboard UI to save the currently viewed table ' +
        'to a formula-safe CSV or Markdown file inside ~/Downloads/connectwise-exports/.',
      inputSchema: {
        title: z.string().min(1).max(120),
        filename: z.string().optional(),
        format: z.enum(['csv', 'markdown']).default('csv'),
        columns: z.array(z.string()).min(1).max(60),
        rows: z.array(z.record(z.string(), z.unknown())).max(5000),
      },
      annotations: LOCAL_WRITE_ANNOTATIONS,
      _meta: APP_ONLY_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        () => {
          assertDiskExportAllowed('cw_app_export_table', metaInfo.ephemeral);
          const flatRows = args.rows.map((r) => {
            const out: Record<string, string> = Object.create(null);
            for (const col of args.columns) {
              if (col === '__proto__' || col === 'constructor' || col === 'prototype') continue;
              const v = Object.hasOwn(r, col) ? r[col] : undefined;
              if (v === null || v === undefined) out[col] = '';
              else if (typeof v === 'object') out[col] = JSON.stringify(v);
              else out[col] = String(v);
            }
            return out;
          });

          const filePath = resolveSafeExportPath(args.filename ?? args.title, args.format);
          const content =
            args.format === 'csv'
              ? serializeRowsToCsv(flatRows, args.columns)
              : serializeRowsToMarkdown(flatRows, args.columns, args.title);

          writeSecureFileSync(filePath, content);

          return {
            exported: true,
            filePath,
            fileUri: pathToFileURL(filePath).href,
            format: args.format,
            rowCount: flatRows.length,
          };
        },
        { includeStructuredContent: true }
      )
  );
}
