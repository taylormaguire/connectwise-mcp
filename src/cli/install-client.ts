#!/usr/bin/env node
/**
 * One-command MCP client installer for Claude Desktop, Claude Code, Codex CLI,
 * Gemini CLI, Antigravity, Cursor, Windsurf, and VS Code Copilot MCP.
 *
 * Safely backs up existing config files (*.bak.<timestamp>) before patching,
 * and never writes plaintext ConnectWise credentials (uses macOS Keychain).
 *
 * Usage:
 *   npm run install-client -- <claude-desktop|claude-code|codex|gemini|antigravity|cursor|windsurf|vscode> [options]
 *
 * Options:
 *   --name <serverName>       MCP server key (default: "connectwise")
 *   --toolset <name>          Optional toolset filter: full|core|service|finance|ops|executive
 *   --profile <name>          Optional Keychain profile name (default: "default")
 *   --project                 For claude-code/cursor/vscode: write project-local config instead of global
 *   --dry-run                 Print the resulting config without writing to disk
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWriteScopes } from '../api/write-client.js';
import { resolveAllowedTools } from '../tools/toolsets.js';

export type SupportedClient =
  | 'claude-desktop'
  | 'claude-code'
  | 'codex'
  | 'gemini'
  | 'antigravity'
  | 'cursor'
  | 'windsurf'
  | 'vscode';

import { parseRetentionDays, writeSecureFileSync } from '../config/fs-safe.js';
import { validateProfileName } from '../config/keychain.js';

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function validateServerName(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(trimmed) ||
    FORBIDDEN_PROTO_KEYS.has(trimmed)
  ) {
    throw new Error(
      `Invalid MCP server name "${name}". Use 1-64 alphanumeric, ".", "_", or "-" characters starting with an alphanumeric character.`
    );
  }
  return trimmed;
}

export interface ServerEntrySpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/**
 * Safely merges an MCP server entry into a JSON config with top-level `mcpServers`.
 */
export function patchJsonMcpConfig(
  existingContent: string | null,
  serverName: string,
  entry: ServerEntrySpec
): string {
  let parsed: Record<string, unknown> = {};
  if (existingContent && existingContent.trim()) {
    const loaded = JSON.parse(existingContent) as unknown;
    if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
      throw new Error('Existing JSON config root is not an object.');
    }
    parsed = loaded as Record<string, unknown>;
  }

  const safeServerName = validateServerName(serverName);
  const existingServers: Record<string, unknown> = Object.create(null);
  if (
    parsed.mcpServers &&
    typeof parsed.mcpServers === 'object' &&
    !Array.isArray(parsed.mcpServers)
  ) {
    for (const [k, v] of Object.entries(parsed.mcpServers as Record<string, unknown>)) {
      if (!FORBIDDEN_PROTO_KEYS.has(k)) existingServers[k] = v;
    }
  }

  const serverObj: Record<string, unknown> = {
    command: entry.command,
    args: entry.args,
  };
  if (entry.env && Object.keys(entry.env).length > 0) {
    serverObj.env = entry.env;
  }

  existingServers[safeServerName] = serverObj;
  parsed.mcpServers = existingServers;

  return `${JSON.stringify(parsed, null, 2)}\n`;
}

/**
 * Safely merges an MCP server entry into VS Code's `mcp.json` format
 * (`{ "servers": { "<name>": { "type": "stdio", "command": ..., "args": ... } } }`).
 */
export function patchVsCodeMcpConfig(
  existingContent: string | null,
  serverName: string,
  entry: ServerEntrySpec
): string {
  let parsed: Record<string, unknown> = {};
  if (existingContent && existingContent.trim()) {
    const loaded = JSON.parse(existingContent) as unknown;
    if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
      throw new Error('Existing VS Code JSON config root is not an object.');
    }
    parsed = loaded as Record<string, unknown>;
  }

  const safeServerName = validateServerName(serverName);
  const existingServers: Record<string, unknown> = Object.create(null);
  if (
    parsed.servers &&
    typeof parsed.servers === 'object' &&
    !Array.isArray(parsed.servers)
  ) {
    for (const [k, v] of Object.entries(parsed.servers as Record<string, unknown>)) {
      if (!FORBIDDEN_PROTO_KEYS.has(k)) existingServers[k] = v;
    }
  }

  const serverObj: Record<string, unknown> = {
    type: 'stdio',
    command: entry.command,
    args: entry.args,
  };
  if (entry.env && Object.keys(entry.env).length > 0) {
    serverObj.env = entry.env;
  }

  existingServers[safeServerName] = serverObj;
  parsed.servers = existingServers;

  return `${JSON.stringify(parsed, null, 2)}\n`;
}

function escapeTomlString(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\x08/g, '\\b')
    .replace(/\t/g, '\\t')
    .replace(/\n/g, '\\n')
    .replace(/\f/g, '\\f')
    .replace(/\r/g, '\\r')
    .replace(/[\x00-\x1f\x7f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `"${escaped}"`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Safely inserts or replaces `[mcp_servers.<name>]` (and its optional `.env` subtable)
 * inside a Codex `~/.codex/config.toml` file without disturbing other sections.
 */
export function patchCodexTomlConfig(
  existingContent: string | null,
  serverName: string,
  entry: ServerEntrySpec
): string {
  const safeName = /^[a-zA-Z0-9_-]+$/.test(serverName)
    ? serverName
    : escapeTomlString(serverName);

  const lines: string[] = [
    `[mcp_servers.${safeName}]`,
    `command = ${escapeTomlString(entry.command)}`,
    `args = [${entry.args.map(escapeTomlString).join(', ')}]`,
  ];

  if (entry.env && Object.keys(entry.env).length > 0) {
    lines.push('');
    lines.push(`[mcp_servers.${safeName}.env]`);
    for (const [k, v] of Object.entries(entry.env)) {
      lines.push(`${k} = ${escapeTomlString(v)}`);
    }
  }

  const newBlock = lines.join('\n');
  if (!existingContent || !existingContent.trim()) {
    return `${newBlock}\n`;
  }

  // Remove any pre-existing `[mcp_servers.<name>]` or `[mcp_servers.<name>.env]` sections
  const escapedHeader = escapeRegex(`mcp_servers.${safeName}`);
  const sectionPattern = new RegExp(
    `(^|\\n)\\[${escapedHeader}(?:\\.env)?\\][\\s\\S]*?(?=\\n\\[|$)`,
    'g'
  );
  const cleaned = existingContent.replace(sectionPattern, '').trimEnd();

  return cleaned ? `${cleaned}\n\n${newBlock}\n` : `${newBlock}\n`;
}

export function resolveClientConfigPath(
  client: SupportedClient,
  options?: { projectLocal?: boolean; homeDir?: string; cwd?: string }
): { filePath: string; format: 'json' | 'vscode-json' | 'toml' } {
  const home = options?.homeDir ?? os.homedir();
  const cwd = options?.cwd ?? process.cwd();

  switch (client) {
    case 'claude-desktop':
      return {
        filePath:
          process.platform === 'darwin'
            ? path.join(home, 'Library/Application Support/Claude/claude_desktop_config.json')
            : path.join(home, '.config/Claude/claude_desktop_config.json'),
        format: 'json',
      };
    case 'claude-code':
      return {
        filePath: options?.projectLocal
          ? path.join(cwd, '.mcp.json')
          : path.join(home, '.claude.json'),
        format: 'json',
      };
    case 'codex':
      return {
        filePath: path.join(home, '.codex/config.toml'),
        format: 'toml',
      };
    case 'gemini':
      return {
        filePath: path.join(home, '.gemini/settings.json'),
        format: 'json',
      };
    case 'antigravity':
      return {
        filePath: path.join(home, '.gemini/config/mcp_config.json'),
        format: 'json',
      };
    case 'cursor':
      return {
        filePath: options?.projectLocal
          ? path.join(cwd, '.cursor/mcp.json')
          : path.join(home, '.cursor/mcp.json'),
        format: 'json',
      };
    case 'windsurf':
      return {
        filePath: path.join(home, '.codeium/windsurf/mcp_config.json'),
        format: 'json',
      };
    case 'vscode':
      return {
        filePath: options?.projectLocal
          ? path.join(cwd, '.vscode/mcp.json')
          : process.platform === 'darwin'
            ? path.join(home, 'Library/Application Support/Code/User/mcp.json')
            : path.join(home, '.config/Code/User/mcp.json'),
        format: 'vscode-json',
      };
  }
}

function resolvePreferredNodeBin(): string {
  const homebrewNode = '/opt/homebrew/bin/node';
  if (fs.existsSync(homebrewNode)) return homebrewNode;
  return process.execPath;
}

function parseInstallArgs(argv: string[]): {
  client?: SupportedClient;
  name: string;
  toolset?: string;
  profile?: string;
  enableWrites: boolean;
  writeScopes?: string;
  writeProfile?: string;
  internalNotesOnly: boolean;
  writeMinDelayMs?: number;
  lockProfile: boolean;
  projectLocal: boolean;
  dryRun: boolean;
  useNpx: boolean;
  ephemeral: boolean;
  retentionDays?: number;
  disableL2Cache: boolean;
} {
  let client: SupportedClient | undefined;
  let name = 'connectwise';
  let toolset: string | undefined;
  let profile: string | undefined;
  let enableWrites = false;
  let writeScopes: string | undefined;
  let writeProfile: string | undefined;
  let internalNotesOnly = false;
  let writeMinDelayMs: number | undefined;
  let lockProfile = false;
  let projectLocal = false;
  let dryRun = false;
  let useNpx = false;
  let ephemeral = false;
  let retentionDays: number | undefined;
  let disableL2Cache = false;

  const validClients = new Set<SupportedClient>([
    'claude-desktop',
    'claude-code',
    'codex',
    'gemini',
    'antigravity',
    'cursor',
    'windsurf',
    'vscode',
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--npx') {
      useNpx = true;
    } else if (arg === '--ephemeral') {
      ephemeral = true;
    } else if (arg === '--disable-l2-cache') {
      disableL2Cache = true;
    } else if (arg === '--retention-days' && argv[i + 1]) {
      retentionDays = parseRetentionDays(argv[++i]!);
    } else if (arg.startsWith('--retention-days=')) {
      retentionDays = parseRetentionDays(arg.slice('--retention-days='.length));
    } else if (arg === '--project') {
      projectLocal = true;
    } else if (arg === '--enable-writes') {
      enableWrites = true;
    } else if (arg === '--write-scopes' && argv[i + 1]) {
      writeScopes = argv[++i]!;
    } else if (arg.startsWith('--write-scopes=')) {
      writeScopes = arg.slice('--write-scopes='.length);
    } else if (arg === '--write-profile' && argv[i + 1]) {
      writeProfile = argv[++i]!;
    } else if (arg.startsWith('--write-profile=')) {
      writeProfile = arg.slice('--write-profile='.length);
    } else if (arg === '--internal-notes-only') {
      internalNotesOnly = true;
    } else if (arg === '--lock-profile') {
      lockProfile = true;
    } else if (arg === '--write-min-delay-ms' && argv[i + 1]) {
      const ms = Number.parseInt(argv[++i]!, 10);
      if (!Number.isFinite(ms) || ms < 0 || ms > 60_000) {
        throw new Error('--write-min-delay-ms must be an integer between 0 and 60000.');
      }
      writeMinDelayMs = ms;
    } else if (arg.startsWith('--write-min-delay-ms=')) {
      const ms = Number.parseInt(arg.slice('--write-min-delay-ms='.length), 10);
      if (!Number.isFinite(ms) || ms < 0 || ms > 60_000) {
        throw new Error('--write-min-delay-ms must be an integer between 0 and 60000.');
      }
      writeMinDelayMs = ms;
    } else if (arg === '--name' && argv[i + 1]) {
      name = argv[++i]!;
    } else if (arg.startsWith('--name=')) {
      name = arg.slice('--name='.length);
    } else if (arg === '--toolset' && argv[i + 1]) {
      toolset = argv[++i]!;
    } else if (arg.startsWith('--toolset=')) {
      toolset = arg.slice('--toolset='.length);
    } else if (arg === '--profile' && argv[i + 1]) {
      profile = argv[++i]!;
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length);
    } else if (!arg.startsWith('-') && validClients.has(arg as SupportedClient)) {
      client = arg as SupportedClient;
    }
  }

  return {
    client,
    name,
    toolset,
    profile,
    enableWrites,
    writeScopes,
    writeProfile,
    internalNotesOnly,
    writeMinDelayMs,
    lockProfile,
    projectLocal,
    dryRun,
    useNpx,
    ephemeral,
    retentionDays,
    disableL2Cache,
  };
}

function main(): void {
  const parsed = parseInstallArgs(process.argv.slice(2));
  if (!parsed.client) {
    console.log(
      'Usage: npm run install-client -- <claude-desktop|claude-code|codex|gemini|antigravity|cursor|windsurf|vscode> ' +
        '[--name connectwise] [--toolset full|core|service|finance|ops|executive] [--profile default] [--project] [--dry-run]'
    );
    process.exit(1);
  }

  // Validate toolset upfront
  if (parsed.toolset) {
    resolveAllowedTools(parsed.toolset);
  }

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const distIndex = path.resolve(__dirname, '../../dist/index.js');
  const runningFromNpxCache =
    distIndex.includes(`${path.sep}_npx${path.sep}`) || distIndex.includes('/_npx/');
  const useNpxMode = parsed.useNpx || runningFromNpxCache;

  if (!useNpxMode && !fs.existsSync(distIndex)) {
    console.error(`Compiled server not found at ${distIndex}. Run "npm run build" first.`);
    process.exit(1);
  }

  const args = useNpxMode ? ['-y', 'connectwise-mcp'] : [distIndex];
  if (parsed.toolset && parsed.toolset !== 'full') {
    args.push(`--toolset=${parsed.toolset}`);
  }
  if (parsed.ephemeral) {
    args.push('--ephemeral');
  }
  if (parsed.disableL2Cache && !parsed.ephemeral) {
    args.push('--disable-l2-cache');
  }
  if (parsed.retentionDays) {
    args.push(`--retention-days=${parsed.retentionDays}`);
  }
  if (parsed.lockProfile) {
    args.push('--lock-profile');
  }
  if (parsed.enableWrites) {
    const validatedScopes = [...parseWriteScopes(parsed.writeScopes)].join(',');
    args.push('--enable-writes', `--write-scopes=${validatedScopes}`);
    if (parsed.writeProfile) {
      args.push(`--write-profile=${validateProfileName(parsed.writeProfile)}`);
    }
    if (parsed.internalNotesOnly) {
      args.push('--internal-notes-only');
    }
    if (parsed.writeMinDelayMs !== undefined && parsed.writeMinDelayMs > 0) {
      args.push(`--write-min-delay-ms=${parsed.writeMinDelayMs}`);
    }
  }

  const safeName = validateServerName(parsed.name);
  const safeProfile = parsed.profile ? validateProfileName(parsed.profile) : undefined;
  const env: Record<string, string> = {};
  if (safeProfile && safeProfile !== 'default') {
    env.CONNECTWISE_PROFILE = safeProfile;
  }

  const entry: ServerEntrySpec = {
    command: useNpxMode ? 'npx' : resolvePreferredNodeBin(),
    args,
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };

  const target = resolveClientConfigPath(parsed.client, { projectLocal: parsed.projectLocal });
  const existing = fs.existsSync(target.filePath)
    ? fs.readFileSync(target.filePath, 'utf8')
    : null;

  const patch = (content: string | null) =>
    target.format === 'toml'
      ? patchCodexTomlConfig(content, safeName, entry)
      : target.format === 'vscode-json'
        ? patchVsCodeMcpConfig(content, safeName, entry)
        : patchJsonMcpConfig(content, safeName, entry);

  const updated = patch(existing);

  if (parsed.dryRun) {
    const preview = patch(null);
    console.log(`[DRY RUN] Target: ${target.filePath} (${existing !== null ? 'update existing with .bak backup' : 'create new'})`);
    console.log('Entry to merge:\n');
    console.log(preview);
    return;
  }

  if (existing !== null) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = `${target.filePath}.bak.${stamp}`;
    writeSecureFileSync(backupPath, existing);
    console.log(`Backed up existing config (mode 0600) -> ${backupPath}`);
  }

  writeSecureFileSync(target.filePath, updated);
  console.log(
    `Installed ConnectWise MCP server "${safeName}" into ${target.filePath} (${parsed.client}).`
  );
  console.log('Restart the client app/session to load the updated MCP configuration.');
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(`Install failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
