import { describe, expect, it } from 'vitest';
import { ConnectWiseCatalog } from '../src/catalog/index.js';

describe('ConnectWiseCatalog', () => {
  const catalog = ConnectWiseCatalog.loadDefault();

  it('loads all 1,734 GET endpoints across 12 domains', () => {
    expect(catalog.endpointCount).toBe(1734);
    expect(catalog.listDomains()).toHaveLength(12);
    expect(catalog.apiVersion).toBe('2026.4');
    expect(catalog.schemaCount).toBeGreaterThan(700);
  });

  it('searches endpoints accurately by keyword and domain', () => {
    const timeMatches = catalog.searchEndpoints({ query: 'time entries', domain: 'time' });
    expect(timeMatches.length).toBeGreaterThan(0);
    expect(timeMatches[0]?.path).toBe('/time/entries');

    const agreementMatches = catalog.searchEndpoints({ query: 'agreements', domain: 'finance' });
    expect(agreementMatches.some((e) => e.path === '/finance/agreements')).toBe(true);
  });

  it('excludes count and binary endpoints by default in search', () => {
    const matches = catalog.searchEndpoints({ query: 'documents', domain: 'system', limit: 50 });
    expect(matches.every((e) => !e.isCount && !e.isBinary)).toBe(true);

    const withBinary = catalog.searchEndpoints({
      query: 'documents download',
      domain: 'system',
      includeBinary: true,
    });
    expect(withBinary.some((e) => e.path === '/system/documents/{id}/download')).toBe(true);
  });

  it('describes endpoints with schema fields, enums, and slash subfields', () => {
    const desc = catalog.describeEndpoint('/time/entries');
    expect(desc).toBeDefined();
    expect(desc?.endpoint.responseSchema).toBe('TimeEntry');

    const memberField = desc?.responseFields?.find((f) => f.name === 'member');
    expect(memberField?.subfields).toContain('member/identifier');

    const billableField = desc?.responseFields?.find((f) => f.name === 'billableOption');
    expect(billableField?.enum).toContain('Billable');
  });

  it('resolves template paths with pathParams and concrete paths against the GET allowlist', () => {
    const fromTemplate = catalog.resolveAllowedPath('/service/tickets/{parentId}/notes', {
      parentId: 4242,
    });
    expect(fromTemplate.resolvedPath).toBe('/service/tickets/4242/notes');

    const fromConcrete = catalog.resolveAllowedPath('/service/tickets/4242/notes');
    expect(fromConcrete.endpoint.path).toBe('/service/tickets/{parentId}/notes');
    expect(fromConcrete.resolvedPath).toBe('/service/tickets/4242/notes');
  });

  it('rejects non-allowlisted paths, URL injection, query injection, and path traversal', () => {
    expect(() => catalog.resolveAllowedPath('/service/tickets/search')).toThrow(/not in the ConnectWise read-only GET catalog/i);
    expect(() => catalog.resolveAllowedPath('https://evil.example.com/steal')).toThrow(/Invalid endpoint path/i);
    expect(() => catalog.resolveAllowedPath('/service/tickets?foo=bar')).toThrow(/Invalid endpoint path/i);
    expect(() => catalog.resolveAllowedPath('/service/../system/members')).toThrow(/Invalid endpoint path/i);
    expect(() =>
      catalog.resolveAllowedPath('/service/tickets/{parentId}/notes', { parentId: '../evil' })
    ).toThrow(/not allowed/i);
    expect(() =>
      catalog.resolveAllowedPath('/service/tickets/{parentId}/notes', {})
    ).toThrow(/Missing required pathParam/i);
  });
});
