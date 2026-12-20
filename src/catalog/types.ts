export interface CatalogParam {
  name: string;
  type: string;
  required?: boolean;
  description?: string;
}

export interface CatalogEndpoint {
  path: string;
  domain: string;
  operationId: string;
  tags: string[];
  summary: string;
  pathParams: CatalogParam[];
  extraQueryParams: CatalogParam[];
  hasStandardQueryParams: boolean;
  responseSchema?: string;
  isArray: boolean;
  isCount: boolean;
  isBinary: boolean;
  contentType?: string;
}

export interface CompactFieldDef {
  type: string;
  format?: string;
  enum?: string[];
  ref?: string;
  description?: string;
}

export interface CompactSchema {
  fields: Record<string, CompactFieldDef>;
}

export interface DomainSummary {
  name: string;
  endpointCount: number;
  countEndpoints: number;
  sampleTags: string[];
}

export interface CompiledCatalog {
  apiVersion: string;
  defaultServer: string;
  generatedAt: string;
  endpointCount: number;
  schemaCount: number;
  domains: DomainSummary[];
  endpoints: CatalogEndpoint[];
  schemas: Record<string, CompactSchema>;
}
