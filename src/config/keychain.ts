import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeSecureFileSync } from './fs-safe.js';

const SECURITY_BIN = '/usr/bin/security';
export const KEYCHAIN_SERVICE = 'connectwise-mcp';
const PROFILE_INDEX_PATH = path.join(os.homedir(), '.connectwise-mcp', 'profiles.json');
const PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const PROFILE_CACHE_TTL_MS = 60_000;

let cachedProfiles: { names: string[]; expiresAt: number } | null = null;

export interface KeychainStoredPayload {
  baseUrl: string;
  companyId: string;
  publicKey: string;
  privateKey: string;
  clientId: string;
  apiVersion?: string;
}

export function isMacOS(): boolean {
  return process.platform === 'darwin';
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
    if (!fs.existsSync(PROFILE_INDEX_PATH)) return [];
    const parsed = JSON.parse(fs.readFileSync(PROFILE_INDEX_PATH, 'utf8'));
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
    writeSecureFileSync(PROFILE_INDEX_PATH, JSON.stringify([...set].sort().slice(0, 32), null, 2));
  } catch {
    // Non-fatal: profile index is only a discovery convenience
  }
}

function keychainProfileExists(profile: string): boolean {
  if (!isMacOS()) return false;
  try {
    // Metadata-only existence check (no -w flag; never reads or exposes secret payload)
    execFileSync(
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
 * Lists configured ConnectWise Keychain profile names without reading secrets.
 * Cached for 60s to avoid blocking the event loop with repeated `/usr/bin/security` subprocesses.
 */
export function listKeychainProfiles(bypassCache = false): string[] {
  if (!isMacOS()) return [];
  if (!bypassCache && cachedProfiles && Date.now() < cachedProfiles.expiresAt) {
    return [...cachedProfiles.names];
  }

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
  const found: string[] = [];
  for (const name of [...candidates].slice(0, 32)) {
    if (keychainProfileExists(name)) {
      found.push(name);
    }
  }
  found.sort();
  cachedProfiles = { names: found, expiresAt: Date.now() + PROFILE_CACHE_TTL_MS };
  return [...found];
}

/**
 * Reads the base64-encoded JSON credential payload from macOS Keychain.
 * Returns null if not on macOS or if no Keychain item exists for the profile.
 */
export function readFromKeychain(profile = 'default'): KeychainStoredPayload | null {
  if (!isMacOS()) return null;
  const account = validateProfileName(profile);

  let raw: string;
  try {
    raw = execFileSync(
      SECURITY_BIN,
      ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    ).trim();
  } catch (err: unknown) {
    const exitCode = (err as { status?: number })?.status;
    // macOS `security` exits 44 when item is not found in keychain
    if (exitCode === 44) {
      return null;
    }
    const stderr = String((err as { stderr?: string })?.stderr ?? '').trim();
    if (stderr.includes('could not be found')) {
      return null;
    }
    throw new Error(
      `Failed to read ConnectWise credentials from macOS Keychain (profile "${account}"). Ensure Keychain is unlocked.`
    );
  }

  if (!raw) return null;

  let parsed: Partial<KeychainStoredPayload>;
  try {
    const jsonText = Buffer.from(raw, 'base64').toString('utf8');
    parsed = JSON.parse(jsonText) as Partial<KeychainStoredPayload>;
  } catch {
    throw new Error(
      `Stored ConnectWise Keychain payload for profile "${account}" is corrupted. Re-run "npm run setup-credentials".`
    );
  }

  if (
    typeof parsed.baseUrl !== 'string' ||
    typeof parsed.companyId !== 'string' ||
    typeof parsed.publicKey !== 'string' ||
    typeof parsed.privateKey !== 'string' ||
    typeof parsed.clientId !== 'string'
  ) {
    throw new Error(`Stored Keychain payload for profile "${account}" is missing required fields.`);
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

/**
 * Saves credentials to macOS Keychain using `security -i` over stdin so that
 * secrets never appear in command-line arguments (`ps`).
 */
export function writeToKeychain(
  payload: KeychainStoredPayload,
  profile = 'default'
): void {
  if (!isMacOS()) {
    throw new Error(
      'macOS Keychain storage is only available on macOS. On other platforms, provide credentials via environment variables.'
    );
  }

  const account = validateProfileName(profile);
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');

  // Base64 uses only [A-Za-z0-9+/=], so there is no whitespace or quote escaping ambiguity.
  const interactiveCmd = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -l "ConnectWise PSA MCP (${account})" -w ${encoded}\n`;

  try {
    execFileSync(SECURITY_BIN, ['-i'], {
      input: interactiveCmd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    updateProfileIndex(account, 'add');
  } catch {
    throw new Error(
      `Failed to save credentials to macOS Keychain (profile "${account}"). Ensure your login Keychain is unlocked.`
    );
  }
}

/**
 * Removes stored credentials for a profile from macOS Keychain.
 * Returns true if an item was deleted, false if none existed.
 */
export function deleteFromKeychain(profile = 'default'): boolean {
  if (!isMacOS()) return false;
  const account = validateProfileName(profile);

  try {
    execFileSync(
      SECURITY_BIN,
      ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }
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
