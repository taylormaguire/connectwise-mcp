import { readFromKeychain, type KeychainStoredPayload } from './keychain.js';

export type CredentialSource = 'env' | 'keychain' | 'env+keychain';

export interface ConnectWiseConfig {
  baseUrl: string;
  companyId: string;
  publicKey: string;
  privateKey: string;
  clientId: string;
  apiVersion: string;
  timeoutMs: number;
  profile: string;
  source: CredentialSource;
}

export interface CredentialStatus {
  configured: boolean;
  profile: string;
  source: CredentialSource | 'none';
  missingFields: string[];
  masked: {
    baseUrl?: string;
    companyId?: string;
    publicKey?: string;
    privateKey?: string;
    clientId?: string;
    apiVersion?: string;
  };
}

const DEFAULT_API_VERSION = '2026.4';
const DEFAULT_CODEBASE_PATH = '/v4_6_release/apis/3.0';
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Normalizes a ConnectWise PSA base URL.
 * Accepts:
 *  - "https://api-na.myconnectwise.net/v4_6_release/apis/3.0"
 *  - "https://api-na.myconnectwise.net"  -> appends /v4_6_release/apis/3.0
 *  - "api-na.myconnectwise.net"          -> prepends https:// and appends /v4_6_release/apis/3.0
 */
export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('CONNECTWISE_BASE_URL cannot be empty.');
  }

  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid ConnectWise base URL: "${rawUrl}"`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      'Refusing ConnectWise URL containing embedded credentials (username/password). Supply credentials via Keychain or environment variables.'
    );
  }

  const hostNorm = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLocalhost = hostNorm === 'localhost' || hostNorm === '127.0.0.1' || hostNorm === '::1';

  // Block cloud instance metadata / link-local IMDS targets (AWS/GCP/Azure) to prevent SSRF
  const isCloudMetadataTarget =
    hostNorm === 'metadata.google.internal' ||
    hostNorm === 'metadata.goog' ||
    hostNorm === 'fd00:ec2::254' ||
    hostNorm.startsWith('169.254.') ||
    hostNorm.startsWith('fe80:') ||
    hostNorm.startsWith('::ffff:169.254.');
  if (isCloudMetadataTarget) {
    throw new Error(
      `Refusing ConnectWise base URL targeting cloud metadata / link-local host "${hostNorm}".`
    );
  }

  if (parsed.protocol !== 'https:' && !isLocalhost) {
    throw new Error(
      `Refusing insecure ConnectWise URL "${rawUrl}". HTTPS is required for non-localhost endpoints.`
    );
  }

  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (!pathname || pathname === '/') {
    pathname = DEFAULT_CODEBASE_PATH;
  }

  return `${parsed.origin}${pathname}`;
}

export function maskSecret(value: string | undefined, visibleChars = 4): string | undefined {
  if (!value) return undefined;
  if (value.length <= visibleChars * 2) {
    return `${'*'.repeat(Math.max(4, value.length))}`;
  }
  return `${value.slice(0, visibleChars)}…${value.slice(-visibleChars)}`;
}

export function redactSecrets(text: string, config?: Partial<ConnectWiseConfig>): string {
  let out = text;
  const secrets = [
    config?.privateKey,
    config?.publicKey,
    config?.clientId,
  ].filter((s): s is string => Boolean(s && s.length >= 4));

  if (config?.companyId && config?.publicKey && config?.privateKey) {
    const basicToken = Buffer.from(
      `${config.companyId}+${config.publicKey}:${config.privateKey}`,
      'utf8'
    ).toString('base64');
    secrets.push(basicToken);
  }

  for (const secret of secrets) {
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  out = out.replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic [REDACTED]');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  return out;
}

function readEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const val = env[key]?.trim();
  return val ? val : undefined;
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  profile?: string;
  keychainReader?: (profile: string) => KeychainStoredPayload | null;
  defaultApiVersion?: string;
}

/**
 * Loads ConnectWise credentials with precedence:
 *   1. Environment variables (CONNECTWISE_*)
 *   2. macOS Keychain (service: "connectwise-mcp", account: profile)
 */
export function loadConfig(options: LoadConfigOptions = {}): ConnectWiseConfig {
  const env = options.env ?? process.env;
  const profile = options.profile ?? readEnv(env, 'CONNECTWISE_PROFILE') ?? 'default';
  const reader = options.keychainReader ?? readFromKeychain;

  const envBaseUrl = readEnv(env, 'CONNECTWISE_BASE_URL');
  const envCompanyId = readEnv(env, 'CONNECTWISE_COMPANY_ID');
  const envPublicKey = readEnv(env, 'CONNECTWISE_PUBLIC_KEY');
  const envPrivateKey = readEnv(env, 'CONNECTWISE_PRIVATE_KEY');
  const envClientId = readEnv(env, 'CONNECTWISE_CLIENT_ID');
  const envApiVersion = readEnv(env, 'CONNECTWISE_API_VERSION');
  const envTimeoutMs = readEnv(env, 'CONNECTWISE_TIMEOUT_MS');

  const envHasAllRequired = Boolean(
    envBaseUrl && envCompanyId && envPublicKey && envPrivateKey && envClientId
  );

  // Only touch macOS Keychain if env vars don't already supply all required credentials
  const kc = envHasAllRequired ? null : reader(profile);

  const baseUrlRaw = envBaseUrl ?? kc?.baseUrl;
  const companyId = envCompanyId ?? kc?.companyId;
  const publicKey = envPublicKey ?? kc?.publicKey;
  const privateKey = envPrivateKey ?? kc?.privateKey;
  const clientId = envClientId ?? kc?.clientId;
  const apiVersion =
    envApiVersion ?? kc?.apiVersion ?? options.defaultApiVersion ?? DEFAULT_API_VERSION;

  const missing: string[] = [];
  if (!baseUrlRaw) missing.push('CONNECTWISE_BASE_URL');
  if (!companyId) missing.push('CONNECTWISE_COMPANY_ID');
  if (!publicKey) missing.push('CONNECTWISE_PUBLIC_KEY');
  if (!privateKey) missing.push('CONNECTWISE_PRIVATE_KEY');
  if (!clientId) missing.push('CONNECTWISE_CLIENT_ID');

  if (missing.length > 0) {
    throw new Error(
      `Missing ConnectWise credentials (${missing.join(', ')}). ` +
        `Run "connectwise-mcp setup-credentials" to store them in your OS encrypted vault (profile "${profile}"), ` +
        `or provide them as environment variables in your MCP client config.`
    );
  }

  const usedEnv = Boolean(
    envBaseUrl || envCompanyId || envPublicKey || envPrivateKey || envClientId
  );
  const usedKeychain = Boolean(kc);
  const source: CredentialSource =
    usedEnv && usedKeychain ? 'env+keychain' : usedEnv ? 'env' : 'keychain';

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (envTimeoutMs) {
    const parsed = Number.parseInt(envTimeoutMs, 10);
    if (Number.isFinite(parsed) && parsed >= 1000 && parsed <= 120_000) {
      timeoutMs = parsed;
    }
  }

  return {
    baseUrl: normalizeBaseUrl(baseUrlRaw!),
    companyId: companyId!,
    publicKey: publicKey!,
    privateKey: privateKey!,
    clientId: clientId!,
    apiVersion,
    timeoutMs,
    profile,
    source,
  };
}

export function inspectCredentialStatus(options: LoadConfigOptions = {}): CredentialStatus {
  const env = options.env ?? process.env;
  const profile = options.profile ?? readEnv(env, 'CONNECTWISE_PROFILE') ?? 'default';
  const reader = options.keychainReader ?? readFromKeychain;

  const envBaseUrl = readEnv(env, 'CONNECTWISE_BASE_URL');
  const envCompanyId = readEnv(env, 'CONNECTWISE_COMPANY_ID');
  const envPublicKey = readEnv(env, 'CONNECTWISE_PUBLIC_KEY');
  const envPrivateKey = readEnv(env, 'CONNECTWISE_PRIVATE_KEY');
  const envClientId = readEnv(env, 'CONNECTWISE_CLIENT_ID');
  const envApiVersion = readEnv(env, 'CONNECTWISE_API_VERSION');

  let kc: KeychainStoredPayload | null = null;
  try {
    kc = reader(profile);
  } catch {
    kc = null;
  }

  const baseUrl = envBaseUrl ?? kc?.baseUrl;
  const companyId = envCompanyId ?? kc?.companyId;
  const publicKey = envPublicKey ?? kc?.publicKey;
  const privateKey = envPrivateKey ?? kc?.privateKey;
  const clientId = envClientId ?? kc?.clientId;
  const apiVersion =
    envApiVersion ?? kc?.apiVersion ?? options.defaultApiVersion ?? DEFAULT_API_VERSION;

  const missingFields: string[] = [];
  if (!baseUrl) missingFields.push('CONNECTWISE_BASE_URL');
  if (!companyId) missingFields.push('CONNECTWISE_COMPANY_ID');
  if (!publicKey) missingFields.push('CONNECTWISE_PUBLIC_KEY');
  if (!privateKey) missingFields.push('CONNECTWISE_PRIVATE_KEY');
  if (!clientId) missingFields.push('CONNECTWISE_CLIENT_ID');

  const usedEnv = Boolean(
    envBaseUrl || envCompanyId || envPublicKey || envPrivateKey || envClientId
  );
  const usedKeychain = Boolean(kc);
  const source: CredentialSource | 'none' =
    usedEnv && usedKeychain
      ? 'env+keychain'
      : usedEnv
        ? 'env'
        : usedKeychain
          ? 'keychain'
          : 'none';

  return {
    configured: missingFields.length === 0,
    profile,
    source,
    missingFields,
    masked: {
      baseUrl: baseUrl ? safeNormalizePreview(baseUrl) : undefined,
      companyId,
      publicKey: maskSecret(publicKey),
      privateKey: privateKey ? '******** (set)' : undefined,
      clientId: maskSecret(clientId),
      apiVersion,
    },
  };
}

function safeNormalizePreview(raw: string): string {
  try {
    return normalizeBaseUrl(raw);
  } catch {
    return raw;
  }
}
