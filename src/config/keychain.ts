import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeSecureFileSync } from './fs-safe.js';

const SECURITY_BIN = '/usr/bin/security';
const SECRET_TOOL_BIN = 'secret-tool';

function resolveWindowsPowerShellBin(): string {
  const sysRoot = process.env.SystemRoot?.trim() || 'C:\\Windows';
  return path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export const KEYCHAIN_SERVICE = 'connectwise-mcp';
const PROFILE_INDEX_PATH = path.join(os.homedir(), '.connectwise-mcp', 'profiles.json');
const PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const PROFILE_CACHE_TTL_MS = 60_000;

let cachedProfiles: { names: string[]; expiresAt: number } | null = null;

export type CredentialVaultBackend =
  | 'macos-keychain'
  | 'windows-dpapi'
  | 'linux-secret-tool'
  | 'env-only';

export interface KeychainStoredPayload {
  baseUrl: string;
  companyId: string;
  publicKey: string;
  privateKey: string;
  clientId: string;
  apiVersion?: string;
}

interface VaultRuntime {
  platform: () => NodeJS.Platform;
  execFile: (
    file: string,
    args: readonly string[],
    options: ExecFileSyncOptionsWithStringEncoding
  ) => string;
  windowsVaultDir: () => string;
  profileIndexPath: () => string;
}

const DEFAULT_RUNTIME: VaultRuntime = {
  platform: () => process.platform,
  execFile: (file, args, options) => execFileSync(file, args, options),
  windowsVaultDir: () => {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'connectwise-mcp', 'vault');
  },
  profileIndexPath: () => PROFILE_INDEX_PATH,
};

let runtime: VaultRuntime = DEFAULT_RUNTIME;

/**
 * Test-only hook to simulate macOS Keychain, Windows DPAPI, or Linux secret-tool offline.
 */
export function _setKeychainRuntimeForTests(override?: Partial<VaultRuntime>): void {
  cachedProfiles = null;
  runtime = override ? { ...DEFAULT_RUNTIME, ...override } : DEFAULT_RUNTIME;
}

export function isMacOS(): boolean {
  return runtime.platform() === 'darwin';
}

export function isWindows(): boolean {
  return runtime.platform() === 'win32';
}

export function isLinux(): boolean {
  return runtime.platform() === 'linux';
}

export function isLinuxSecretToolAvailable(): boolean {
  if (!isLinux()) return false;
  try {
    runtime.execFile(SECRET_TOOL_BIN, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
    });
    return true;
  } catch (err: unknown) {
    // Older secret-tool versions exit non-zero on --version (printing usage) but ENOENT means not installed
    const code = (err as { code?: string })?.code;
    return code !== 'ENOENT';
  }
}

/**
 * Identifies the native OS encrypted credential vault active on this machine.
 */
export function getCredentialVaultBackend(): CredentialVaultBackend {
  if (isMacOS()) return 'macos-keychain';
  if (isWindows()) return 'windows-dpapi';
  if (isLinux() && isLinuxSecretToolAvailable()) return 'linux-secret-tool';
  return 'env-only';
}

export function describeCredentialVaultBackend(
  backend: CredentialVaultBackend = getCredentialVaultBackend()
): string {
  switch (backend) {
    case 'macos-keychain':
      return 'macOS Keychain';
    case 'windows-dpapi':
      return 'Windows DPAPI (CurrentUser)';
    case 'linux-secret-tool':
      return 'Linux Secret Service (secret-tool)';
    case 'env-only':
      return 'Environment variables only (no OS keyring detected)';
  }
}

export function isNativeVaultSupported(): boolean {
  return getCredentialVaultBackend() !== 'env-only';
}

export function validateProfileName(profile: string): string {
  const trimmed = profile.trim();
  if (!trimmed || !PROFILE_NAME_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Error(
      `Invalid profile name "${profile}". Must start with alphanumeric and use 1-64 alphanumeric, ".", "_", or "-" characters without "..".`
    );
  }
  return trimmed;
}

function readProfileIndex(): string[] {
  try {
    const indexPath = runtime.profileIndexPath();
    if (!fs.existsSync(indexPath)) return [];
    const st = fs.lstatSync(indexPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 65_536) return [];
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    return Array.isArray(parsed)
      ? parsed
          .filter(
            (x): x is string =>
              typeof x === 'string' && PROFILE_NAME_RE.test(x) && !x.includes('..')
          )
          .slice(0, 32)
      : [];
  } catch {
    return [];
  }
}

function updateProfileIndex(profile: string, action: 'add' | 'remove'): void {
  cachedProfiles = null;
  try {
    const set = new Set(readProfileIndex());
    if (action === 'add') set.add(profile);
    else set.delete(profile);
    writeSecureFileSync(
      runtime.profileIndexPath(),
      JSON.stringify([...set].sort().slice(0, 32), null, 2)
    );
  } catch {
    // Non-fatal: profile index is only a discovery convenience
  }
}

function decodeStoredPayload(rawBase64: string, account: string, vaultLabel: string): KeychainStoredPayload {
  let parsed: Partial<KeychainStoredPayload>;
  try {
    const jsonText = Buffer.from(rawBase64.trim(), 'base64').toString('utf8');
    parsed = JSON.parse(jsonText) as Partial<KeychainStoredPayload>;
  } catch {
    throw new Error(
      `Stored ConnectWise credential payload in ${vaultLabel} for profile "${account}" is corrupted. Re-run "connectwise-mcp setup-credentials".`
    );
  }

  if (
    typeof parsed.baseUrl !== 'string' ||
    typeof parsed.companyId !== 'string' ||
    typeof parsed.publicKey !== 'string' ||
    typeof parsed.privateKey !== 'string' ||
    typeof parsed.clientId !== 'string'
  ) {
    throw new Error(
      `Stored credential payload in ${vaultLabel} for profile "${account}" is missing required fields.`
    );
  }

  return {
    baseUrl: parsed.baseUrl,
    companyId: parsed.companyId,
    publicKey: parsed.publicKey,
    privateKey: parsed.privateKey,
    clientId: parsed.clientId,
    ...(parsed.apiVersion ? { apiVersion: parsed.apiVersion } : {}),
  };
}

// --- Windows DPAPI helpers (CurrentUser scope, stdin-only, zero native C++ deps) ---

function windowsVaultFilePath(account: string): string {
  const dir = path.resolve(runtime.windowsVaultDir());
  const full = path.resolve(dir, `${account}.dpapi`);
  if (!full.startsWith(`${dir}${path.sep}`)) {
    throw new Error('Refusing vault path outside Windows DPAPI vault directory.');
  }
  return full;
}

function protectWithWindowsDpapi(plainBase64: string): string {
  const psScript = [
    'Add-Type -AssemblyName System.Security',
    '$in = [Console]::In.ReadToEnd().Trim()',
    '$bytes = [System.Text.Encoding]::UTF8.GetBytes($in)',
    '$prot = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($prot))',
  ].join('; ');

  return runtime
    .execFile(
      resolveWindowsPowerShellBin(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      {
        input: plainBase64,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 15_000,
      }
    )
    .trim();
}

function unprotectWithWindowsDpapi(dpapiBase64: string): string {
  const psScript = [
    'Add-Type -AssemblyName System.Security',
    '$in = [Console]::In.ReadToEnd().Trim()',
    '$prot = [Convert]::FromBase64String($in)',
    '$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($prot, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($bytes))',
  ].join('; ');

  return runtime
    .execFile(
      resolveWindowsPowerShellBin(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      {
        input: dpapiBase64,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 15_000,
      }
    )
    .trim();
}

// --- macOS Keychain existence check ---

function macosKeychainProfileExists(profile: string): boolean {
  try {
    // Metadata-only existence check (no -w flag; never reads or exposes secret payload)
    runtime.execFile(
      SECURITY_BIN,
      ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', profile],
      { encoding: 'utf8', stdio: ['ignore', 'ignore', 'ignore'] }
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Lists configured ConnectWise OS-vault profile names without reading secrets.
 * Works across macOS Keychain, Windows DPAPI vault, and Linux secret-tool.
 */
export function listKeychainProfiles(bypassCache = false): string[] {
  const backend = getCredentialVaultBackend();
  if (backend === 'env-only') return [];
  if (!bypassCache && cachedProfiles && Date.now() < cachedProfiles.expiresAt) {
    return [...cachedProfiles.names];
  }

  let found: string[] = [];

  if (backend === 'macos-keychain') {
    const candidates = new Set<string>([
      'default',
      'production',
      'sandbox',
      'staging',
      ...readProfileIndex(),
    ]);
    const envProf = process.env.CONNECTWISE_PROFILE?.trim();
    if (envProf && PROFILE_NAME_RE.test(envProf) && !envProf.includes('..')) {
      candidates.add(envProf);
    }
    for (const name of [...candidates].slice(0, 32)) {
      if (macosKeychainProfileExists(name)) {
        found.push(name);
      }
    }
  } else if (backend === 'windows-dpapi') {
    try {
      const dir = runtime.windowsVaultDir();
      if (fs.existsSync(dir)) {
        for (const entry of fs.readdirSync(dir)) {
          if (!entry.endsWith('.dpapi')) continue;
          const name = entry.slice(0, -'.dpapi'.length);
          if (PROFILE_NAME_RE.test(name) && !name.includes('..')) {
            found.push(name);
          }
        }
      }
    } catch {
      found = [];
    }
  } else if (backend === 'linux-secret-tool') {
    const discovered = new Set<string>(readProfileIndex());
    try {
      // `secret-tool search` lists metadata attributes without outputting secret payloads
      const out = runtime.execFile(
        SECRET_TOOL_BIN,
        ['search', '--all', 'service', KEYCHAIN_SERVICE],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }
      );
      for (const line of out.split(/\r?\n/)) {
        const m = /^\s*attribute\.account\s*=\s*(.+)\s*$/.exec(line);
        if (m?.[1] && PROFILE_NAME_RE.test(m[1].trim()) && !m[1].includes('..')) {
          discovered.add(m[1].trim());
        }
      }
    } catch {
      // Fallback to profile index if keyring is locked or empty
    }
    found = [...discovered].slice(0, 32);
  }

  found.sort();
  cachedProfiles = { names: found, expiresAt: Date.now() + PROFILE_CACHE_TTL_MS };
  return [...found];
}

/**
 * Reads the encrypted credential payload from the active OS vault
 * (macOS Keychain, Windows DPAPI CurrentUser, or Linux secret-tool).
 * Returns null if no OS vault is available or no item exists for the profile.
 */
export function readFromKeychain(profile = 'default'): KeychainStoredPayload | null {
  const backend = getCredentialVaultBackend();
  if (backend === 'env-only') return null;
  const account = validateProfileName(profile);

  if (backend === 'macos-keychain') {
    let raw: string;
    try {
      raw = runtime
        .execFile(
          SECURITY_BIN,
          ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
        )
        .trim();
    } catch (err: unknown) {
      const exitCode = (err as { status?: number })?.status;
      if (exitCode === 44) return null;
      const stderr = String((err as { stderr?: string })?.stderr ?? '').trim();
      if (stderr.includes('could not be found')) return null;
      throw new Error(
        `Failed to read ConnectWise credentials from macOS Keychain (profile "${account}"). Ensure Keychain is unlocked.`
      );
    }
    if (!raw) return null;
    return decodeStoredPayload(raw, account, 'macOS Keychain');
  }

  if (backend === 'windows-dpapi') {
    const filePath = windowsVaultFilePath(account);
    if (!fs.existsSync(filePath)) return null;
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 65_536) {
      throw new Error(
        `Refusing unsafe Windows DPAPI vault file for profile "${account}" (must be a regular non-symlink file <= 64 KiB).`
      );
    }
    const encrypted = fs.readFileSync(filePath, 'utf8').trim();
    if (!encrypted) return null;
    let raw: string;
    try {
      raw = unprotectWithWindowsDpapi(encrypted);
    } catch {
      throw new Error(
        `Failed to decrypt ConnectWise credentials from Windows DPAPI vault (profile "${account}"). Credentials are bound to the Windows user account that stored them.`
      );
    }
    if (!raw) return null;
    return decodeStoredPayload(raw, account, 'Windows DPAPI');
  }

  if (backend === 'linux-secret-tool') {
    let raw: string;
    try {
      raw = runtime
        .execFile(
          SECRET_TOOL_BIN,
          ['lookup', 'service', KEYCHAIN_SERVICE, 'account', account],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }
        )
        .trim();
    } catch {
      // secret-tool exits 1 when item is not found or keyring unavailable
      return null;
    }
    if (!raw) return null;
    return decodeStoredPayload(raw, account, 'Linux Secret Service');
  }

  return null;
}

/**
 * Saves encrypted credentials to the native OS vault:
 *  - macOS: Keychain (`security -i` via stdin)
 *  - Windows: DPAPI `CurrentUser` (`ProtectedData::Protect` via stdin -> `%LOCALAPPDATA%\connectwise-mcp\vault\<profile>.dpapi`)
 *  - Linux: freedesktop Secret Service (`secret-tool store` via stdin)
 * Secrets are ALWAYS passed over stdin and never appear in process arguments (`ps`).
 */
export function writeToKeychain(
  payload: KeychainStoredPayload,
  profile = 'default'
): void {
  const backend = getCredentialVaultBackend();
  const account = validateProfileName(profile);
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');

  if (backend === 'macos-keychain') {
    const interactiveCmd = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -l "ConnectWise PSA MCP (${account})" -w ${encoded}\n`;
    try {
      runtime.execFile(SECURITY_BIN, ['-i'], {
        input: interactiveCmd,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      updateProfileIndex(account, 'add');
      return;
    } catch {
      throw new Error(
        `Failed to save credentials to macOS Keychain (profile "${account}"). Ensure your login Keychain is unlocked.`
      );
    }
  }

  if (backend === 'windows-dpapi') {
    try {
      const protectedBlob = protectWithWindowsDpapi(encoded);
      if (!protectedBlob) {
        throw new Error('Windows DPAPI returned empty ciphertext.');
      }
      writeSecureFileSync(windowsVaultFilePath(account), `${protectedBlob}\n`);
      updateProfileIndex(account, 'add');
      return;
    } catch (err) {
      throw new Error(
        `Failed to save credentials to Windows DPAPI vault (profile "${account}"): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (backend === 'linux-secret-tool') {
    try {
      runtime.execFile(
        SECRET_TOOL_BIN,
        [
          'store',
          '--label',
          `ConnectWise PSA MCP (${account})`,
          'service',
          KEYCHAIN_SERVICE,
          'account',
          account,
        ],
        {
          input: encoded,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 10_000,
        }
      );
      updateProfileIndex(account, 'add');
      return;
    } catch {
      throw new Error(
        `Failed to save credentials via Linux secret-tool (profile "${account}"). Ensure a Secret Service daemon (GNOME Keyring / KWallet) is unlocked, or provide CONNECTWISE_* environment variables instead.`
      );
    }
  }

  throw new Error(
    'No native OS credential vault detected on this platform. On Linux, install `libsecret-tools` (secret-tool) with an unlocked desktop keyring, or provide credentials via CONNECTWISE_* environment variables.'
  );
}

/**
 * Removes stored credentials for a profile from the active OS vault.
 * Returns true if an item was deleted, false if none existed.
 */
export function deleteFromKeychain(profile = 'default'): boolean {
  const backend = getCredentialVaultBackend();
  if (backend === 'env-only') return false;
  const account = validateProfileName(profile);

  if (backend === 'macos-keychain') {
    try {
      runtime.execFile(
        SECURITY_BIN,
        ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      );
      updateProfileIndex(account, 'remove');
      return true;
    } catch (err: unknown) {
      const exitCode = (err as { status?: number })?.status;
      const stderr = String((err as { stderr?: string })?.stderr ?? '');
      if (exitCode === 44 || stderr.includes('could not be found')) {
        return false;
      }
      throw new Error(
        `Failed to delete credentials from macOS Keychain (profile "${account}").`
      );
    }
  }

  if (backend === 'windows-dpapi') {
    const filePath = windowsVaultFilePath(account);
    if (!fs.existsSync(filePath)) return false;
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to delete symlink or non-file vault path for profile "${account}".`);
    }
    fs.unlinkSync(filePath);
    updateProfileIndex(account, 'remove');
    return true;
  }

  if (backend === 'linux-secret-tool') {
    const existed = readFromKeychain(account) !== null;
    if (!existed) return false;
    try {
      runtime.execFile(
        SECRET_TOOL_BIN,
        ['clear', 'service', KEYCHAIN_SERVICE, 'account', account],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }
      );
      updateProfileIndex(account, 'remove');
      return true;
    } catch {
      throw new Error(
        `Failed to delete credentials via Linux secret-tool (profile "${account}").`
      );
    }
  }

  return false;
}
