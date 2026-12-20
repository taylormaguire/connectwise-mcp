#!/usr/bin/env tsx
/**
 * Compiles a ConnectWise Manage / PSA OpenAPI 3.0 spec into a compact,
 * strictly GET-only catalog for the MCP server.
 *
 * Usage:
 *   npm run compile-spec -- /path/to/connectwise-openapi.json
 *
 * Or set CONNECTWISE_OPENAPI_SPEC=/path/to/connectwise-openapi.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  CatalogEndpoint,
  CatalogParam,
  CompactFieldDef,
  CompactSchema,
  CompiledCatalog,
  DomainSummary,
} from '../src/catalog/types.js';

interface OpenApiSchema {
  $ref?: string;
  type?: string;
  format?: string;
  enum?: unknown[];
  description?: string;
  items?: OpenApiSchema;
  properties?: Record<string, OpenApiSchema>;
  additionalProperties?: boolean | OpenApiSchema;
}

interface OpenApiParameter {
  name?: string;
  in?: string;
  required?: boolean;
  description?: string;
  schema?: OpenApiSchema;
}

interface OpenApiOperation {
  operationId?: string;
  tags?: string[];
  summary?: string;
  description?: string;
  parameters?: OpenApiParameter[];
  responses?: Record<
    string,
    {
      description?: string;
      content?: Record<string, { schema?: OpenApiSchema }>;
    }
  >;
}

interface OpenApiSpec {
  info?: { title?: string; version?: string };
  servers?: Array<{ url?: string }>;
  paths?: Record<string, Record<string, OpenApiOperation>>;
  components?: {
    schemas?: Record<string, OpenApiSchema>;
  };
}

const STANDARD_QUERY_PARAMS = new Set([
  'conditions',
  'childConditions',
  'customFieldConditions',
  'orderBy',
  'fields',
  'page',
  'pageSize',
  'pageId',
]);

function cleanText(text: string | undefined, maxLen = 220): string {
  if (!text) return '';
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function refName(ref: string): string {
  const parts = ref.split('/');
  return parts[parts.length - 1] ?? ref;
}

function main(): void {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const rawSpecPath = process.argv[2] ?? process.env.CONNECTWISE_OPENAPI_SPEC;
  if (!rawSpecPath?.trim()) {
    console.error(
      'Usage: npm run compile-spec -- /path/to/connectwise-openapi.json\n' +
        '       (or set CONNECTWISE_OPENAPI_SPEC=/path/to/connectwise-openapi.json)'
    );
    process.exit(1);
  }
  const specPath = path.resolve(rawSpecPath);
  const outPath = path.resolve(__dirname, '../src/generated/catalog.json');

  if (!fs.existsSync(specPath)) {
    console.error(`Spec file not found: ${specPath}`);
    process.exit(1);
  }

  console.log(`Reading OpenAPI spec from ${specPath}...`);
  const raw = fs.readFileSync(specPath, 'utf8');
  const spec = JSON.parse(raw) as OpenApiSpec;

  const apiVersion = spec.info?.version ?? '2026.4';
  const defaultServer =
    spec.servers?.[0]?.url ?? 'https://na.myconnectwise.net/v4_6_release/apis/3.0';
  const allSchemas = spec.components?.schemas ?? {};
  const paths = spec.paths ?? {};

  const endpoints: CatalogEndpoint[] = [];
  const referencedSchemas = new Set<string>();
  const domainMap = new Map<
    string,
    { endpointCount: number; countEndpoints: number; tagCounts: Map<string, number> }
  >();

  // STRICTLY iterate only HTTP GET operations. All POST/PUT/PATCH/DELETE ops are ignored.
  for (const [endpointPath, pathItem] of Object.entries(paths)) {
    const getOp = pathItem?.get;
    if (!getOp) continue;

    const segments = endpointPath.split('/').filter(Boolean);
    const domain = segments[0] ?? 'root';
    const tags = (getOp.tags ?? []).filter(Boolean);
    const params = getOp.parameters ?? [];

    const pathParams: CatalogParam[] = [];
    const extraQueryParams: CatalogParam[] = [];
    let hasStandardQueryParams = false;

    for (const p of params) {
      if (!p.name) continue;
      const paramType = p.schema?.type ?? 'string';
      if (p.in === 'path') {
        const entry: CatalogParam = {
          name: p.name,
          type: paramType,
          required: true,
        };
        const desc = cleanText(p.description, 120);
        if (desc) entry.description = desc;
        pathParams.push(entry);
      } else if (p.in === 'query') {
        if (STANDARD_QUERY_PARAMS.has(p.name)) {
          hasStandardQueryParams = true;
        } else {
          const entry: CatalogParam = {
            name: p.name,
            type: paramType,
          };
          if (p.required) entry.required = true;
          const desc = cleanText(p.description, 120);
          if (desc) entry.description = desc;
          extraQueryParams.push(entry);
        }
      }
    }

    const resp200 = getOp.responses?.['200'];
    const contentEntries = Object.entries(resp200?.content ?? {});
    const jsonEntry = contentEntries.find(([ct]) => ct.toLowerCase().includes('json'));
    const firstEntry = contentEntries[0];

    let responseSchema: string | undefined;
    let isArray = false;
    const isBinary = !jsonEntry;
    const contentType = jsonEntry?.[0] ?? firstEntry?.[0];

    const schemaObj = jsonEntry?.[1]?.schema;
    if (schemaObj) {
      if (schemaObj.$ref) {
        responseSchema = refName(schemaObj.$ref);
        referencedSchemas.add(responseSchema);
      } else if (schemaObj.type === 'array' && schemaObj.items) {
        isArray = true;
        if (schemaObj.items.$ref) {
          responseSchema = refName(schemaObj.items.$ref);
          referencedSchemas.add(responseSchema);
        } else if (schemaObj.items.type) {
          responseSchema = schemaObj.items.type;
        }
      } else if (schemaObj.type) {
        responseSchema = schemaObj.type;
      }
    }

    const isCount = endpointPath.endsWith('/count');
    const summary = cleanText(getOp.summary || getOp.description || resp200?.description, 200);

    const record: CatalogEndpoint = {
      path: endpointPath,
      domain,
      operationId: getOp.operationId ?? `get_${endpointPath.replace(/[^a-zA-Z0-9]+/g, '_')}`,
      tags,
      summary,
      pathParams,
      extraQueryParams,
      hasStandardQueryParams,
      isArray,
      isCount,
      isBinary,
    };
    if (responseSchema) record.responseSchema = responseSchema;
    if (contentType && isBinary) record.contentType = contentType;

    endpoints.push(record);

    let dStats = domainMap.get(domain);
    if (!dStats) {
      dStats = { endpointCount: 0, countEndpoints: 0, tagCounts: new Map() };
      domainMap.set(domain, dStats);
    }
    dStats.endpointCount += 1;
    if (isCount) dStats.countEndpoints += 1;
    for (const t of tags) {
      dStats.tagCounts.set(t, (dStats.tagCounts.get(t) ?? 0) + 1);
    }
  }

  // Sort endpoints deterministically by path
  endpoints.sort((a, b) => a.path.localeCompare(b.path));

  // Recursively gather all schemas referenced by GET endpoints
  const compiledSchemas: Record<string, CompactSchema> = {};
  const queue = [...referencedSchemas];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const name = queue.shift()!;
    if (visited.has(name)) continue;
    visited.add(name);

    const rawSchema = allSchemas[name];
    if (!rawSchema?.properties) continue;

    const fields: Record<string, CompactFieldDef> = {};
    for (const [propName, propDef] of Object.entries(rawSchema.properties)) {
      const compact: CompactFieldDef = { type: propDef.type ?? 'object' };

      if (propDef.$ref) {
        const target = refName(propDef.$ref);
        compact.type = target;
        compact.ref = target;
        if (!visited.has(target)) queue.push(target);
      } else if (propDef.type === 'array' && propDef.items) {
        if (propDef.items.$ref) {
          const target = refName(propDef.items.$ref);
          compact.type = `array<${target}>`;
          compact.ref = target;
          if (!visited.has(target)) queue.push(target);
        } else {
          compact.type = `array<${propDef.items.type ?? 'any'}>`;
        }
      }

      if (propDef.format) compact.format = propDef.format;
      if (Array.isArray(propDef.enum) && propDef.enum.length > 0) {
        compact.enum = propDef.enum.map(String);
      }
      const desc = cleanText(propDef.description, 100);
      if (desc) compact.description = desc;

      fields[propName] = compact;
    }

    compiledSchemas[name] = { fields };
  }

  const domains: DomainSummary[] = [...domainMap.entries()]
    .map(([name, stats]) => ({
      name,
      endpointCount: stats.endpointCount,
      countEndpoints: stats.countEndpoints,
      sampleTags: [...stats.tagCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([tag]) => tag),
    }))
    .sort((a, b) => b.endpointCount - a.endpointCount);

  const catalog: CompiledCatalog = {
    apiVersion,
    defaultServer,
    generatedAt: new Date().toISOString(),
    endpointCount: endpoints.length,
    schemaCount: Object.keys(compiledSchemas).length,
    domains,
    endpoints,
    schemas: compiledSchemas,
  };

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(catalog), 'utf8');

  const sizeKb = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log(
    `Compiled ${catalog.endpointCount} GET-only endpoints across ${catalog.domains.length} domains ` +
      `and ${catalog.schemaCount} schemas -> ${outPath} (${sizeKb} KB)`
  );
}

main();
