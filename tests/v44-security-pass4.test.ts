import { describe, expect, it, vi } from 'vitest';
import {
  ConnectWiseReadOnlyClient,
  isSensitiveDocumentFilename,
} from '../src/api/client.js';
import { pruneResponseData, sanitizeUntrustedString } from '../src/api/prune.js';
import { ConnectWiseCatalog } from '../src/catalog/index.js';
import type { ConnectWiseConfig } from '../src/config/credentials.js';

const MOCK_CONFIG: ConnectWiseConfig = {
  profile: 'default',
  baseUrl: 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0',
  companyId: 'demo_co',
  publicKey: 'pub_test',
  privateKey: 'priv_test_secret',
  clientId: '00000000-0000-4000-8000-000000000000',
  apiVersion: '2026.4',
  timeoutMs: 10_000,
  source: 'env',
};

describe('Audit Pass #4: 13 Credential Endpoints Denylist, Field Redaction, Variation Selector Stego & cw_get Text Download DLP', () => {
  it('blocks all 13 newly identified credential/password/encryption-key/API-member endpoints by default', () => {
    const catalog = ConnectWiseCatalog.loadDefault();
    const blockedPaths = [
      '/company/managedDevicesIntegrations',
      '/company/managedDevicesIntegrations/1/logins',
      '/company/managementItSolutions',
      '/company/portalConfigurations/1/invoiceSetups',
      '/service/ticketSyncs',
      '/system/ePayConfigurations',
      '/system/imaps',
      '/system/integratorlogins',
      '/system/ldapConfigurations',
      '/system/managementNetworkSecurities',
      '/system/members/1/managedDeviceAccounts',
      '/system/mycompany/reportingServices',
      '/system/onPremiseSearchSetting/',
      '/system/onPremiseSearchSetting/1',
      '/system/apiMembers',
    ];
    for (const p of blockedPaths) {
      expect(() => catalog.resolveAllowedPath(p)).toThrow(/blocked by read-only security policy/i);
    }

    // Also hidden from cw_search_endpoints
    const searchHits = catalog.searchEndpoints({ query: 'ePayConfigurations', domain: 'system' });
    expect(searchHits).toHaveLength(0);
    const imapHits = catalog.searchEndpoints({ query: 'imaps', domain: 'system' });
    expect(imapHits).toHaveLength(0);
  });

  it('strips Unicode Variation Selectors Supplement (emoji steganography), soft hyphens, and invisible fillers while preserving normal emoji', () => {
    // Emoji steganography via U+E0100..U+E01EF ("Sneaky Bits" / Variation Selectors Supplement)
    const emojiStego = '😀\u{E0100}\u{E0141}\u{E0142}\u{E01EF} ticket';
    expect(sanitizeUntrustedString(emojiStego)).toBe('😀 ticket');

    // Soft hyphen, CGJ, ALM, line/paragraph separator, and Hangul invisible filler
    const obfuscated = 'ig\u00ADnore\u034F\u061C\u2028\u2029\u3164\uFFA0\uFE00';
    expect(sanitizeUntrustedString(obfuscated)).toBe('ignore');

    // Legitimate emoji presentation selectors (U+FE0F) & ZWJ emoji sequences survive intact
    const normalEmoji = 'Alert ⚠️ ❤️ 👨‍💻 🏳️‍🌈';
    expect(sanitizeUntrustedString(normalEmoji)).toBe(normalEmoji);
  });

  it('automatically redacts sensitive credential/password fields inside pruneResponseData() as defense-in-depth', () => {
    const contactAndMember = pruneResponseData({
      id: 42,
      firstName: 'Jane',
      portalPassword: 'SuperSecretPortalPassword!',
      nested: {
        encryptionKey: 'AES-256-KEY-RAW',
        reportingPassword: 'SqlPassword123',
        privateKey: 'raw-key-value',
        safeTitle: 'IT Director',
      },
    });
    expect(contactAndMember.firstName).toBe('Jane');
    expect(contactAndMember.portalPassword).toBe('[REDACTED]');
    expect(contactAndMember.nested.encryptionKey).toBe('[REDACTED]');
    expect(contactAndMember.nested.reportingPassword).toBe('[REDACTED]');
    expect(contactAndMember.nested.privateKey).toBe('[REDACTED]');
    expect(contactAndMember.nested.safeTitle).toBe('IT Director');
  });

  it('closes cw_get text/* download bypass: redacts inline secrets, strips hidden Unicode, and blocks sensitive credential filenames', async () => {
    expect(isSensitiveDocumentFilename('.env')).toBe(true);
    expect(isSensitiveDocumentFilename('prod.env.txt')).toBe(true);
    expect(isSensitiveDocumentFilename('id_rsa.txt')).toBe(true);
    expect(isSensitiveDocumentFilename('db_secrets.json')).toBe(true);
    expect(isSensitiveDocumentFilename('server.pem')).toBe(true);
    expect(isSensitiveDocumentFilename('runbook.md')).toBe(false);
    expect(isSensitiveDocumentFilename('password-reset-guide.md')).toBe(false);

    const catalog = ConnectWiseCatalog.loadDefault();

    // 1. Direct GET /system/documents/{id}/download with text/plain redacts secrets & strips Variation Selectors
    const fakeAwsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const clientRedacted = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: vi.fn(async () =>
        new Response(`Log OK 😀\u{E0100}\u{E0141}\nAWS=${fakeAwsKey}\npassword=LeakedPassword99`, {
          status: 200,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'content-disposition': 'attachment; filename="agent.log"',
          },
        })
      ) as unknown as typeof fetch,
    });
    const res = await clientRedacted.get<string>({
      path: '/system/documents/{id}/download',
      pathParams: { id: 99 },
    });
    expect(res.data).toContain('Log OK 😀');
    expect(res.data).not.toContain('\u{E0100}');
    expect(res.data).not.toContain(fakeAwsKey);
    expect(res.data).not.toContain('LeakedPassword99');

    // 2. Direct GET /system/documents/{id}/download serving prod.env.txt is refused completely
    const clientEnvBlocked = new ConnectWiseReadOnlyClient({
      catalog,
      configLoader: () => MOCK_CONFIG,
      fetchImpl: vi.fn(async () =>
        new Response('SECRET=123456789', {
          status: 200,
          headers: {
            'content-type': 'text/plain',
            'content-disposition': 'attachment; filename="prod.env.txt"',
          },
        })
      ) as unknown as typeof fetch,
    });
    await expect(
      clientEnvBlocked.get({
        path: '/system/documents/{id}/download',
        pathParams: { id: 100 },
      })
    ).rejects.toThrow(/sensitive credential\/key filename/i);
  });
});
