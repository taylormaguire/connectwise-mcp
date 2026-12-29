import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  CatalogEndpoint,
  CompactFieldDef,
  CompiledCatalog,
  DomainSummary,
} from './types.js';

export interface SearchEndpointsOptions {
  query?: string;
  domain?: string;
  tag?: string;
  includeCount?: boolean;
  includeBinary?: boolean;
  limit?: number;
}

export interface ExpandedField {
  name: string;
  type: string;
  format?: string;
  enum?: string[];
  description?: string;
  subfields?: string[];
}

export interface DescribedEndpoint {
  endpoint: CatalogEndpoint;
  standardQueryParams: string[];
  responseFields?: ExpandedField[];
  totalResponseFields?: number;
  truncatedFields?: boolean;
  notes?: string[];
}

interface CompiledRouteSegment {
  isParam: boolean;
  raw: string;
  lower: string;
  isInteger: boolean;
}

interface CompiledRoute {
  endpoint: CatalogEndpoint;
  segments: CompiledRouteSegment[];
  staticCount: number;
}

interface SearchIndexEntry {
  endpoint: CatalogEndpoint;
  domainLower: string;
  tagsLowerArr: string[];
  pathLower: string;
  tagsLower: string;
  opLower: string;
  schemaLower: string;
  summaryLower: string;
  haystack: string;
  depth: number;
}

/**
 * Security denylist for ConnectWise GET endpoints that either trigger outbound
 * side effects (testConnection / testCredentials / workflow test / mail fetch)
 * or expose high-sensitivity credential/password/SSO/encryption-key/webhook/payment secrets.
 */
const BLOCKED_ENDPOINT_PATTERNS: RegExp[] = [
  /\/testConnection(?:\/|$)/i,
  /\/testCredentials(?:\/|$)/i,
  /^\/system\/workflows\/[^/]+\/events\/[^/]+\/test(?:\/|$)/i,
  /^\/system\/office365\/emailSetups(?:\/|$)/i,
  /^\/system\/googleemailsetup(?:\/|$)/i,
  /^\/system\/ssoConfigurations(?:\/|$)/i,
  /^\/system\/authAnvils(?:\/|$)/i,
  /^\/system\/callbacks(?:\/|$)/i,
  /^\/system\/emailTokens(?:\/|$)/i,
  /^\/company\/portalConfigurations\/invoiceSetup\/paymentProcessors(?:\/|$)/i,
  // Additional credential, password, encryption-key, and API-account endpoints (Audit Pass #4)
  /^\/company\/managedDevicesIntegrations(?:\/|$)/i,
  /^\/company\/managementItSolutions(?:\/|$)/i,
  /^\/company\/portalConfigurations\/[^/]+\/invoiceSetups(?:\/|$)/i,
  /^\/service\/ticketSyncs(?:\/|$)/i,
  /^\/system\/ePayConfigurations(?:\/|$)/i,
  /^\/system\/imaps(?:\/|$)/i,
  /^\/system\/integratorlogins(?:\/|$)/i,
  /^\/system\/ldapConfigurations(?:\/|$)/i,
  /^\/system\/managementNetworkSecurities(?:\/|$)/i,
  /^\/system\/members\/[^/]+\/managedDeviceAccounts(?:\/|$)/i,
  /^\/system\/mycompany\/reportingServices(?:\/|$)/i,
  /^\/system\/onPremiseSearchSetting(?:\/|$)/i,
  /^\/system\/apiMembers(?:\/|$)/i,
];

const FORBIDDEN_ENCODED_RE = /%(?:2e|2f|5c|3f|23|00)/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function isBlockedSensitiveEndpoint(normalizedPath: string): boolean {
  if (process.env.CONNECTWISE_ALLOW_SENSITIVE_ENDPOINTS === 'true') {
    return false;
  }
  return BLOCKED_ENDPOINT_PATTERNS.some((re) => re.test(normalizedPath));
}

export class ConnectWiseCatalog {
  private readonly catalog: CompiledCatalog;
  private readonly byPath: Map<string, CatalogEndpoint>;
  private routeIndex?: Map<string, CompiledRoute[]>;
  private searchIndex?: SearchIndexEntry[];

  constructor(catalog: CompiledCatalog) {
    this.catalog = catalog;
    this.byPath = new Map();
    for (const ep of catalog.endpoints) {
      this.byPath.set(ep.path, ep);
      const norm = normalizeTemplatePath(ep.path);
      if (!this.byPath.has(norm)) {
        this.byPath.set(norm, ep);
      }
    }
  }

  static loadDefault(): ConnectWiseCatalog {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(__dirname, '../generated/catalog.json'),
      path.resolve(__dirname, '../../src/generated/catalog.json'),
    ];

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as CompiledCatalog;
        return new ConnectWiseCatalog(parsed);
      }
    }

    throw new Error(
      `Compiled ConnectWise catalog not found. Run "npm run compile-spec" first. Checked: ${candidates.join(', ')}`
    );
  }

  get apiVersion(): string {
    return this.catalog.apiVersion;
  }

  get defaultServer(): string {
    return this.catalog.defaultServer;
  }

  get endpointCount(): number {
    return this.catalog.endpointCount;
  }

  get schemaCount(): number {
    return this.catalog.schemaCount;
  }

  listDomains(): DomainSummary[] {
    return this.catalog.domains;
  }

  /**
   * Normalizes a template path (adds leading slash, removes trailing slash)
   * and looks it up in the GET-only allowlist.
   */
  getEndpoint(rawPath: string): CatalogEndpoint | undefined {
    const normalized = normalizeTemplatePath(rawPath);
    return this.byPath.get(normalized);
  }

  hasEndpoint(rawPath: string): boolean {
    return this.getEndpoint(rawPath) !== undefined;
  }

  /**
   * Resolves a concrete path with no placeholders OR a template path with pathParams
   * strictly against the GET-only OpenAPI allowlist, blocking percent-encoded
   * path traversal (`%2e%2e`), control characters, and side-effecting/credential endpoints.
   */
  resolveAllowedPath(
    inputPath: string,
    pathParams?: Record<string, string | number>
  ): { endpoint: CatalogEndpoint; resolvedPath: string } {
    if (!inputPath || typeof inputPath !== 'string') {
      throw new Error('Endpoint path is required.');
    }

    // Reject full URLs, query strings in path, fragments, double slashes, control chars, or traversal sequences
    if (
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(inputPath) ||
      inputPath.includes('//') ||
      inputPath.includes('?') ||
      inputPath.includes('#') ||
      inputPath.includes('\\') ||
      inputPath.includes('..') ||
      FORBIDDEN_ENCODED_RE.test(inputPath) ||
      CONTROL_CHAR_RE.test(inputPath)
    ) {
      throw new Error(
        `Invalid endpoint path "${inputPath}". Pass only a relative ConnectWise API path like "/service/tickets" (put query parameters in dedicated arguments).`
      );
    }

    const normalized = normalizeTemplatePath(inputPath);

    if (isBlockedSensitiveEndpoint(normalized)) {
      throw new Error(
        `Endpoint "${normalized}" is blocked by read-only security policy (side-effecting test endpoint or sensitive credential/SSO setup).`
      );
    }

    // 1) Exact template match (preferred: e.g. "/service/tickets/{parentId}/notes")
    const exact = this.byPath.get(normalized);
    if (exact) {
      if (isBlockedSensitiveEndpoint(exact.path)) {
        throw new Error(
          `Endpoint "${exact.path}" is blocked by read-only security policy (side-effecting test endpoint or sensitive credential/SSO setup).`
        );
      }
      const provided = pathParams ?? {};
      const resolvedPath = this.substitutePathParams(exact, provided);
      return { endpoint: exact, resolvedPath };
    }

    // 2) If the caller passed an already-filled concrete path (e.g. "/service/tickets/12345/notes"),
    // match it against the pre-indexed GET-only endpoint templates.
    if (!normalized.includes('{')) {
      const matched = this.matchConcretePath(normalized);
      if (matched) {
        if (isBlockedSensitiveEndpoint(matched.endpoint.path)) {
          throw new Error(
            `Endpoint "${matched.endpoint.path}" is blocked by read-only security policy (side-effecting test endpoint or sensitive credential/SSO setup).`
          );
        }
        return { endpoint: matched.endpoint, resolvedPath: matched.resolvedPath };
      }
    }

    throw new Error(
      `Endpoint "${normalized}" is not in the ConnectWise read-only GET catalog. Use cw_search_endpoints to find valid GET paths.`
    );
  }

  private substitutePathParams(
    endpoint: CatalogEndpoint,
    provided: Record<string, string | number>
  ): string {
    const expectedNames = new Set(endpoint.pathParams.map((p) => p.name));

    for (const key of Object.keys(provided)) {
      if (!expectedNames.has(key)) {
        throw new Error(
          `Unexpected pathParam "${key}" for ${endpoint.path}. Expected: ${[...expectedNames].join(', ') || 'none'}.`
        );
      }
    }

    let resolved = endpoint.path;
    for (const param of endpoint.pathParams) {
      const rawVal = provided[param.name];
      if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
        throw new Error(
          `Missing required pathParam "${param.name}" for ${endpoint.path}.`
        );
      }
      const strVal = String(rawVal).trim();
      if (
        strVal === '.' ||
        strVal === '..' ||
        strVal.includes('/') ||
        strVal.includes('\\') ||
        strVal.includes('..') ||
        strVal.includes('?') ||
        strVal.includes('#') ||
        FORBIDDEN_ENCODED_RE.test(strVal) ||
        CONTROL_CHAR_RE.test(strVal)
      ) {
        throw new Error(
          `Invalid pathParam "${param.name}" value "${strVal}": path separators, dot segments, and control characters are not allowed.`
        );
      }
      if (param.type === 'integer' && !/^-?\d+$/.test(strVal)) {
        throw new Error(
          `Invalid integer pathParam "${param.name}" value "${strVal}" for ${endpoint.path}.`
        );
      }
      resolved = resolved.replace(`{${param.name}}`, encodeURIComponent(strVal));
    }

    if (resolved.includes('{') || resolved.includes('}')) {
      throw new Error(`Unresolved path parameter placeholder remaining in "${resolved}".`);
    }

    return resolved;
  }

  private ensureRouteIndex(): Map<string, CompiledRoute[]> {
    if (this.routeIndex) return this.routeIndex;

    const idx = new Map<string, CompiledRoute[]>();
    for (const ep of this.catalog.endpoints) {
      if (ep.pathParams.length === 0) continue;
      const segs = ep.path.split('/').filter(Boolean);
      const paramTypes = new Map(ep.pathParams.map((p) => [p.name, p.type]));
      let staticCount = 0;
      const segments: CompiledRouteSegment[] = segs.map((raw) => {
        const isParam = raw.startsWith('{') && raw.endsWith('}');
        if (!isParam) staticCount += 1;
        const name = isParam ? raw.slice(1, -1) : '';
        return {
          isParam,
          raw,
          lower: raw.toLowerCase(),
          isInteger: isParam && paramTypes.get(name) === 'integer',
        };
      });
      const key = `${ep.domain.toLowerCase()}:${segs.length}`;
      const bucket = idx.get(key);
      const route: CompiledRoute = { endpoint: ep, segments, staticCount };
      if (bucket) bucket.push(route);
      else idx.set(key, [route]);
    }
    // Sort buckets by staticCount descending so most specific route matches first
    for (const bucket of idx.values()) {
      bucket.sort((a, b) => b.staticCount - a.staticCount);
    }
    this.routeIndex = idx;
    return idx;
  }

  private matchConcretePath(
    concretePath: string
  ): { endpoint: CatalogEndpoint; resolvedPath: string } | undefined {
    const inputSegs = concretePath.split('/').filter(Boolean);
    const domain = inputSegs[0]?.toLowerCase();
    if (!domain) return undefined;

    const bucket = this.ensureRouteIndex().get(`${domain}:${inputSegs.length}`);
    if (!bucket || bucket.length === 0) return undefined;

    for (const route of bucket) {
      let matches = true;
      const rebuilt: string[] = [];

      for (let i = 0; i < route.segments.length; i++) {
        const seg = route.segments[i]!;
        const inSeg = inputSegs[i]!;

        if (seg.isParam) {
          const decoded = decodeURIComponentSafe(inSeg);
          if (
            decoded === '.' ||
            decoded === '..' ||
            decoded.includes('/') ||
            decoded.includes('\\') ||
            decoded.includes('?') ||
            decoded.includes('#') ||
            CONTROL_CHAR_RE.test(decoded)
          ) {
            matches = false;
            break;
          }
          if (seg.isInteger && !/^-?\d+$/.test(decoded)) {
            matches = false;
            break;
          }
          rebuilt.push(encodeURIComponent(decoded));
        } else if (seg.lower === inSeg.toLowerCase()) {
          rebuilt.push(seg.raw);
        } else {
          matches = false;
          break;
        }
      }

      if (matches) {
        return {
          endpoint: route.endpoint,
          resolvedPath: `/${rebuilt.join('/')}`,
        };
      }
    }

    return undefined;
  }

  private ensureSearchIndex(): SearchIndexEntry[] {
    if (this.searchIndex) return this.searchIndex;
    this.searchIndex = this.catalog.endpoints.map((ep) => {
      const pathLower = ep.path.toLowerCase();
      const opLower = ep.operationId.toLowerCase();
      const tagsLowerArr = ep.tags.map((t) => t.toLowerCase());
      const tagsLower = tagsLowerArr.join(' ');
      const summaryLower = ep.summary.toLowerCase();
      const schemaLower = (ep.responseSchema ?? '').toLowerCase();
      return {
        endpoint: ep,
        domainLower: ep.domain.toLowerCase(),
        tagsLowerArr,
        pathLower,
        tagsLower,
        opLower,
        schemaLower,
        summaryLower,
        haystack: `${pathLower} ${tagsLower} ${opLower} ${schemaLower} ${summaryLower}`,
        depth: ep.path.split('/').length,
      };
    });
    return this.searchIndex;
  }

  searchEndpoints(options: SearchEndpointsOptions = {}): CatalogEndpoint[] {
    const {
      query,
      domain,
      tag,
      includeCount = false,
      includeBinary = false,
      limit = 25,
    } = options;

    const normalizedDomain = domain?.trim().toLowerCase();
    const normalizedTag = tag?.trim().toLowerCase();
    const tokens = (query ?? '')
      .trim()
      .toLowerCase()
      .split(/[\s/_-]+/)
      .filter(Boolean);
    const rawQuery = (query ?? '').trim().toLowerCase();

    const scored: Array<{ endpoint: CatalogEndpoint; score: number }> = [];

    for (const entry of this.ensureSearchIndex()) {
      const ep = entry.endpoint;
      if (isBlockedSensitiveEndpoint(ep.path)) continue;
      if (!includeCount && ep.isCount) continue;
      if (!includeBinary && ep.isBinary) continue;
      if (normalizedDomain && entry.domainLower !== normalizedDomain) continue;
      if (
        normalizedTag &&
        !entry.tagsLowerArr.some((t) => t.includes(normalizedTag))
      ) {
        continue;
      }

      if (tokens.length === 0) {
        scored.push({ endpoint: ep, score: 100 - entry.depth });
        continue;
      }

      let allMatched = true;
      let score = 0;

      for (const tok of tokens) {
        if (!entry.haystack.includes(tok)) {
          allMatched = false;
          break;
        }
        if (entry.pathLower.includes(tok)) score += 20;
        if (entry.tagsLower.includes(tok)) score += 16;
        if (entry.schemaLower.includes(tok)) score += 12;
        if (entry.opLower.includes(tok)) score += 8;
        if (entry.summaryLower.includes(tok)) score += 4;
      }

      if (!allMatched) continue;

      if (rawQuery && entry.pathLower === rawQuery) score += 100;
      if (rawQuery && entry.pathLower.includes(rawQuery)) score += 30;
      score -= entry.depth;

      scored.push({ endpoint: ep, score });
    }

    scored.sort((a, b) => b.score - a.score || a.endpoint.path.localeCompare(b.endpoint.path));
    return scored.slice(0, Math.max(1, Math.min(limit, 100))).map((s) => s.endpoint);
  }

  describeEndpoint(rawPath: string, fieldFilter?: string): DescribedEndpoint | undefined {
    const endpoint = this.getEndpoint(rawPath);
    if (!endpoint) return undefined;

    const standardQueryParams = endpoint.hasStandardQueryParams
      ? [
          'conditions',
          'childConditions',
          'customFieldConditions',
          'orderBy',
          'fields',
          'page',
          'pageSize',
          'pageId',
        ]
      : [];

    const notes: string[] = [];
    if (endpoint.isBinary) {
      notes.push(
        `This endpoint returns binary/non-JSON content (${endpoint.contentType ?? 'binary'}). cw_get returns metadata rather than raw binary bytes.`
      );
    }

    const schemaName = endpoint.responseSchema;
    const schema = schemaName ? this.catalog.schemas[schemaName] : undefined;

    if (!schema) {
      return {
        endpoint,
        standardQueryParams,
        notes: notes.length ? notes : undefined,
      };
    }

    const filterLower = fieldFilter?.trim().toLowerCase();
    const allEntries = Object.entries(schema.fields);
    const matchedEntries = filterLower
      ? allEntries.filter(
          ([name, def]) =>
            name.toLowerCase().includes(filterLower) ||
            def.type.toLowerCase().includes(filterLower) ||
            (def.description?.toLowerCase().includes(filterLower) ?? false)
        )
      : allEntries;

    const MAX_FIELDS = 150;
    const truncatedFields = matchedEntries.length > MAX_FIELDS;
    const slice = matchedEntries.slice(0, MAX_FIELDS);

    const responseFields: ExpandedField[] = slice.map(([name, def]) =>
      this.expandField(name, def)
    );

    if (endpoint.hasStandardQueryParams) {
      notes.push(
        'Use "fields" (comma-separated) to limit returned properties and save tokens. For referenced subfields in "conditions", use slash notation like company/name="Acme" or member/identifier="jdoe".'
      );
    }

    return {
      endpoint,
      standardQueryParams,
      responseFields,
      totalResponseFields: allEntries.length,
      truncatedFields: truncatedFields || undefined,
      notes,
    };
  }

  private expandField(name: string, def: CompactFieldDef): ExpandedField {
    const out: ExpandedField = {
      name,
      type: def.type,
    };
    if (def.format) out.format = def.format;
    if (def.enum) out.enum = def.enum;
    if (def.description) out.description = def.description;

    if (def.ref) {
      const refSchema = this.catalog.schemas[def.ref];
      if (refSchema) {
        const subKeys = Object.keys(refSchema.fields)
          .filter((k) => k !== '_info')
          .slice(0, 12);
        if (subKeys.length > 0) {
          out.subfields = subKeys.map((k) => `${name}/${k}`);
        }
      }
    }

    return out;
  }
}

export function normalizeTemplatePath(rawPath: string): string {
  let trimmed = rawPath.trim();
  if (!trimmed.startsWith('/')) {
    trimmed = `/${trimmed}`;
  }
  if (trimmed.length > 1 && trimmed.endsWith('/')) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
