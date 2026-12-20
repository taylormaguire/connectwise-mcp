import { describe, expect, it, vi } from 'vitest';
import { ConnectWiseReadOnlyClient, parseLinkHeader } from '../src/api/client.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import {
  loadConfig,
  normalizeBaseUrl,
  redactSecrets,
  type ConnectWiseConfig,
} from '../src/config/credentials.js';

const TEST_CONFIG: ConnectWiseConfig = {
  baseUrl: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0',
  companyId: 'mycompany',
  publicKey: 'pub_secret_12345',
  privateKey: 'priv_super_secret_67890',
  clientId: '11111111-2222-3333-4444-555555555555',
  apiVersion: '2026.4',
  timeoutMs: 10_000,
  profile: 'default',
  source: 'env',
};

describe('credentials & config', () => {
  it('normalizes ConnectWise base URLs and enforces HTTPS', () => {
    expect(normalizeBaseUrl('api-na.myconnectwise.net')).toBe(
      'https://api-na.myconnectwise.net/v4_6_release/apis/3.0'
    );
    expect(normalizeBaseUrl('https://api-eu.myconnectwise.net/v4_6_release/apis/3.0/')).toBe(
      'https://api-eu.myconnectwise.net/v4_6_release/apis/3.0'
    );
    expect(normalizeBaseUrl('http://localhost:8080/v4_6_release/apis/3.0')).toBe(
      'http://localhost:8080/v4_6_release/apis/3.0'
    );
    expect(() => normalizeBaseUrl('http://api-na.myconnectwise.net')).toThrow(/HTTPS is required/i);
  });

  it('prefers env vars over Keychain and falls back cleanly', () => {
    const kcReader = vi.fn(() => ({
      baseUrl: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0',
      companyId: 'kc_company',
      publicKey: 'kc_pub',
      privateKey: 'kc_priv',
      clientId: 'kc-client-uuid',
    }));

    const fromKeychain = loadConfig({ env: {}, keychainReader: kcReader });
    expect(fromKeychain.companyId).toBe('kc_company');
    expect(fromKeychain.source).toBe('keychain');

    const merged = loadConfig({
      env: { CONNECTWISE_COMPANY_ID: 'env_company' },
      keychainReader: kcReader,
    });
    expect(merged.companyId).toBe('env_company');
    expect(merged.publicKey).toBe('kc_pub');
    expect(merged.source).toBe('env+keychain');

    kcReader.mockClear();
    const envOnly = loadConfig({
      env: {
        CONNECTWISE_BASE_URL: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0',
        CONNECTWISE_COMPANY_ID: 'env_co',
        CONNECTWISE_PUBLIC_KEY: 'env_pub',
        CONNECTWISE_PRIVATE_KEY: 'env_priv',
        CONNECTWISE_CLIENT_ID: 'env-uuid',
      },
      keychainReader: kcReader,
    });
    expect(envOnly.source).toBe('env');
    expect(kcReader).not.toHaveBeenCalled();
  });

  it('redacts secrets and Basic auth tokens from error messages', () => {
    const basic = Buffer.from(
      `${TEST_CONFIG.companyId}+${TEST_CONFIG.publicKey}:${TEST_CONFIG.privateKey}`
    ).toString('base64');

    const leaked = `Authorization: Basic ${basic} clientId=${TEST_CONFIG.clientId} priv=${TEST_CONFIG.privateKey}`;
    const cleaned = redactSecrets(leaked, TEST_CONFIG);

    expect(cleaned).not.toContain(basic);
    expect(cleaned).not.toContain(TEST_CONFIG.privateKey);
    expect(cleaned).not.toContain(TEST_CONFIG.clientId);
  });
});

describe('ConnectWiseReadOnlyClient', () => {
  const catalog = ConnectWiseCatalog.loadDefault();

  it('always issues HTTP GET with ConnectWise Basic Auth, clientId, and Accept headers', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(JSON.stringify([{ id: 101, summary: 'Printer down' }]), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          link: '<https://api-na.myconnectwise.net/v4_6_release/apis/3.0/service/tickets?page=2&pageSize=25>; rel="next", <https://api-na.myconnectwise.net/v4_6_release/apis/3.0/service/tickets?page=4&pageSize=25>; rel="last"',
        },
      });
    });

    const client = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => TEST_CONFIG,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const res = await client.get({
      path: '/service/tickets',
      conditions: 'closedFlag=false',
      fields: 'id,summary',
      page: 1,
      pageSize: 25,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledInit.method).toBe('GET');

    const headers = calledInit.headers as Record<string, string>;
    const expectedBasic = Buffer.from('mycompany+pub_secret_12345:priv_super_secret_67890').toString(
      'base64'
    );
    expect(headers.Authorization).toBe(`Basic ${expectedBasic}`);
    expect(headers.clientId).toBe(TEST_CONFIG.clientId);
    expect(headers.Accept).toBe('application/vnd.connectwise.com+json; version=2026.4');

    const parsedUrl = new URL(calledUrl);
    expect(parsedUrl.pathname).toBe('/v4_6_release/apis/3.0/service/tickets');
    expect(parsedUrl.searchParams.get('conditions')).toBe('closedFlag=false');
    expect(parsedUrl.searchParams.get('fields')).toBe('id,summary');

    expect(res.pagination).toEqual({
      page: 1,
      pageSize: 25,
      itemCount: 1,
      hasNextPage: true,
      nextPage: 2,
      lastPage: 4,
    });
  });

  it('validates extraQueryParams against the OpenAPI endpoint definition', async () => {
    const fetchMock = vi.fn(async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }));
    const client = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => TEST_CONFIG,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // Allowed extra query params on /system/documents
    await client.get({
      path: '/system/documents',
      extraQueryParams: { recordType: 'Ticket', recordId: 500 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Disallowed extra query param on /service/tickets
    await expect(
      client.get({
        path: '/service/tickets',
        extraQueryParams: { unknownParam: 'x' },
      })
    ).rejects.toThrow(/not declared for GET \/service\/tickets/i);
  });

  it('returns metadata safely for binary endpoints instead of raw bytes', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-length': '4096',
          'content-disposition': 'attachment; filename="invoice-123.pdf"',
        },
      });
    });

    const client = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => TEST_CONFIG,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const res = await client.get({
      path: '/finance/invoices/{id}/pdf',
      pathParams: { id: 123 },
    });

    expect(res.binary?.contentType).toBe('application/pdf');
    expect(res.binary?.filename).toBe('invoice-123.pdf');
    expect(res.binary?.contentLength).toBe(4096);
  });

  it('retries transient 429 responses and redacts secrets on error', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': '0' },
        });
      }
      return new Response(JSON.stringify({ count: 42 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => TEST_CONFIG,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const countRes = await client.count({ path: '/service/tickets' });
    expect(countRes.count).toBe(42);
    expect(calls).toBe(2);

    const errFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ message: `Auth failed for ${TEST_CONFIG.privateKey}` }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      );
    });
    const errClient = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => TEST_CONFIG,
      fetchImpl: errFetch as unknown as typeof fetch,
    });

    await expect(errClient.get({ path: '/system/info' })).rejects.toThrow(/HTTP 401/);
    await expect(errClient.get({ path: '/system/info' })).rejects.not.toThrow(
      TEST_CONFIG.privateKey
    );
  });

  it('parses Link headers cleanly', () => {
    expect(
      parseLinkHeader(
        '<https://example.com/a?page=3&pageSize=25>; rel="next", <https://example.com/a?page=9>; rel="last"'
      )
    ).toEqual({ nextPage: 3, lastPage: 9 });
    expect(parseLinkHeader(null)).toEqual({});
  });
});
