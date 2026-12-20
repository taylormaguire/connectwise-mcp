import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import { pruneResponseData } from '../api/prune.js';
import type { ConnectWiseCatalog } from '../catalog/index.js';
import {
  READ_ONLY_API_ANNOTATIONS,
  READ_ONLY_LOCAL_ANNOTATIONS,
  runSafeTool,
} from './helpers.js';

export function registerDiscoveryTools(
  server: McpServer,
  catalog: ConnectWiseCatalog,
  client: ConnectWiseReadOnlyClient
): void {
  server.registerTool(
    'cw_list_domains',
    {
      title: 'List ConnectWise API Domains',
      description:
        'List all ConnectWise PSA REST API domains available in this read-only MCP server ' +
        '(system, company, finance, service, procurement, sales, project, time, schedule, ' +
        'marketing, expense, configurations) with GET endpoint counts and top tags.',
      inputSchema: {},
      annotations: READ_ONLY_LOCAL_ANNOTATIONS,
    },
    async () =>
      runSafeTool(() => ({
        apiVersion: catalog.apiVersion,
        totalGetEndpoints: catalog.endpointCount,
        totalSchemas: catalog.schemaCount,
        domains: catalog.listDomains(),
      }))
  );

  server.registerTool(
    'cw_search_endpoints',
    {
      title: 'Search ConnectWise GET Endpoints',
      description:
        'Search all 1,734 read-only ConnectWise PSA GET endpoints by keyword, domain, or tag. ' +
        'Use this to discover endpoints beyond the curated shortcuts (e.g. agreements, invoices, ' +
        'configurations, expenses, opportunities, workflows, SLA, boards, custom reports).',
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(
            'Keywords to match against endpoint path, tags, schema name, or summary (e.g. "agreement additions", "invoice", "configuration", "workflow").'
          ),
        domain: z
          .string()
          .optional()
          .describe(
            'Filter to a single domain (e.g. "service", "time", "project", "system", "company", "finance", "sales", "schedule", "expense", "procurement", "marketing", "configurations").'
          ),
        tag: z
          .string()
          .optional()
          .describe('Filter by OpenAPI tag substring (e.g. "Agreements", "Tickets", "Members").'),
        includeCount: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include /count endpoints in results (default false).'),
        includeBinary: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include binary download/image/PDF endpoints (default false).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .default(25)
          .describe('Maximum number of matching endpoints to return (default 25, max 100).'),
      },
      annotations: READ_ONLY_LOCAL_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(() => {
        const matches = catalog.searchEndpoints({
          query: args.query,
          domain: args.domain,
          tag: args.tag,
          includeCount: args.includeCount,
          includeBinary: args.includeBinary,
          limit: args.limit,
        });

        return {
          matchCount: matches.length,
          endpoints: matches.map((ep) => ({
            path: ep.path,
            domain: ep.domain,
            tags: ep.tags,
            summary: ep.summary,
            pathParams: ep.pathParams.map((p) => `${p.name}:${p.type}`),
            extraQueryParams: ep.extraQueryParams.map((p) => p.name),
            responseSchema: ep.responseSchema,
            isArray: ep.isArray,
            isBinary: ep.isBinary || undefined,
          })),
        };
      })
  );

  server.registerTool(
    'cw_describe_endpoint',
    {
      title: 'Describe ConnectWise GET Endpoint & Schema',
      description:
        'Inspect a specific ConnectWise GET endpoint template path (e.g. "/finance/agreements" ' +
        'or "/service/tickets/{parentId}/notes") to see its required path parameters, query parameters, ' +
        'response schema fields, enum values, and slash-notation reference subfields for `conditions`.',
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe(
            'Endpoint template path from cw_search_endpoints (e.g. "/finance/agreements", "/company/configurations", "/time/entries").'
          ),
        fieldFilter: z
          .string()
          .optional()
          .describe(
            'Optional substring to filter response schema fields (useful for large schemas with 60-120+ fields).'
          ),
      },
      annotations: READ_ONLY_LOCAL_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(() => {
        const described = catalog.describeEndpoint(args.path, args.fieldFilter);
        if (!described) {
          throw new Error(
            `GET endpoint "${args.path}" not found in catalog. Call cw_search_endpoints to find the exact template path.`
          );
        }
        return described;
      })
  );

  server.registerTool(
    'cw_get',
    {
      title: 'Execute Read-Only ConnectWise GET Request',
      description:
        'Execute a strictly READ-ONLY HTTP GET request against ANY of the 1,734 ConnectWise PSA ' +
        'GET endpoints. Use cw_search_endpoints and cw_describe_endpoint first when unsure of the ' +
        'exact path or field names. Always prefer passing `fields` to limit payload size.',
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe(
            'ConnectWise GET endpoint path, either template ("/service/tickets/{parentId}/notes" with pathParams) or concrete ("/service/tickets/12345/notes").'
          ),
        pathParams: z
          .record(z.string(), z.union([z.string(), z.number()]))
          .optional()
          .describe(
            'Values for placeholders in the template path (e.g. { "parentId": 12345 } or { "id": 42 }).'
          ),
        conditions: z
          .string()
          .optional()
          .describe(
            'ConnectWise filter expression (e.g. \'company/name="Acme" and closedFlag=false and timeStart >= [2026-12-01T00:00:00Z]\').'
          ),
        childConditions: z
          .string()
          .optional()
          .describe('ConnectWise childConditions filter for nested child collections.'),
        customFieldConditions: z
          .string()
          .optional()
          .describe('ConnectWise customFieldConditions filter (e.g. \'caption="Tier" and value="Gold"\').'),
        orderBy: z
          .string()
          .optional()
          .describe('Sort expression (e.g. "id desc", "timeStart desc", "name asc").'),
        fields: z
          .string()
          .optional()
          .describe(
            'Comma-separated field projection to reduce response size (e.g. "id,summary,status/name,company/name").'
          ),
        page: z
          .number()
          .int()
          .min(1)
          .optional()
          .default(1)
          .describe('1-based page number (default 1).'),
        pageSize: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .default(25)
          .describe('Records per page (default 25, max 1000).'),
        pageId: z
          .number()
          .int()
          .optional()
          .describe('Optional ConnectWise cursor pageId if returned by the API.'),
        extraQueryParams: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe(
            'Endpoint-specific query parameters declared in OpenAPI (e.g. recordType/recordId for /system/documents, type/id for /system/audittrail, managedIdentifier for /company/configurations).'
          ),
        fetchAll: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            'Auto-paginate across multiple pages up to maxPages (default false). Ideal when you need a complete dataset.'
          ),
        maxPages: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .default(5)
          .describe('Maximum pages to fetch when fetchAll=true (default 5, max 20).'),
        stripNulls: z
          .boolean()
          .optional()
          .default(true)
          .describe(
            'Strip null/empty fields from returned objects to cut token usage by ~40-60% (default true).'
          ),
        omitInfo: z
          .boolean()
          .optional()
          .default(false)
          .describe('Strip `_info` metadata blocks from returned objects (default false).'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        const pruneOpts = { stripNulls: args.stripNulls, omitInfo: args.omitInfo };
        if (args.fetchAll) {
          const res = await client.getAll({
            path: args.path,
            pathParams: args.pathParams,
            conditions: args.conditions,
            childConditions: args.childConditions,
            customFieldConditions: args.customFieldConditions,
            orderBy: args.orderBy,
            fields: args.fields,
            page: args.page,
            pageSize: args.pageSize,
            pageId: args.pageId,
            extraQueryParams: args.extraQueryParams,
            maxPages: args.maxPages,
          });
          return {
            ...res,
            data: pruneResponseData(res.data, pruneOpts),
          };
        }

        const res = await client.get({
          path: args.path,
          pathParams: args.pathParams,
          conditions: args.conditions,
          childConditions: args.childConditions,
          customFieldConditions: args.customFieldConditions,
          orderBy: args.orderBy,
          fields: args.fields,
          page: args.page,
          pageSize: args.pageSize,
          pageId: args.pageId,
          extraQueryParams: args.extraQueryParams,
        });
        return {
          ...res,
          data: pruneResponseData(res.data, pruneOpts),
        };
      })
  );

  server.registerTool(
    'cw_count',
    {
      title: 'Count Records on ConnectWise GET Endpoint',
      description:
        'Fast read-only count for any ConnectWise collection endpoint (calls the matching `/count` GET endpoint). ' +
        'Pass either the collection path (e.g. "/service/tickets") or the "/count" path directly.',
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe('Collection path or /count path (e.g. "/service/tickets" or "/time/entries/count").'),
        pathParams: z
          .record(z.string(), z.union([z.string(), z.number()]))
          .optional()
          .describe('Path parameter values if the path contains placeholders (e.g. { "parentId": 12345 }).'),
        conditions: z.string().optional().describe('ConnectWise filter expression.'),
        childConditions: z.string().optional().describe('ConnectWise childConditions filter.'),
        customFieldConditions: z
          .string()
          .optional()
          .describe('ConnectWise customFieldConditions filter.'),
        extraQueryParams: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe('Optional endpoint-specific query params declared in OpenAPI.'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(() =>
        client.count({
          path: args.path,
          pathParams: args.pathParams,
          conditions: args.conditions,
          childConditions: args.childConditions,
          customFieldConditions: args.customFieldConditions,
          extraQueryParams: args.extraQueryParams,
        })
      )
  );
}
