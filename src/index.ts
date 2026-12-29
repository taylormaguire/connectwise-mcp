#!/usr/bin/env node
/**
 * ConnectWise PSA Read-Only MCP Server entrypoint.
 *
 * Modes:
 *   Default (stdio):  node dist/index.js [--toolset=full|core|service|finance|ops] [--profile=default]
 *   Streamable HTTP:  node dist/index.js --http [--host 127.0.0.1] [--port 3333] [--token SECRET | --no-auth] [--toolset=full]
 *
 * IMPORTANT: Never write to stdout in stdio mode — stdout is reserved exclusively
 * for JSON-RPC MCP frames. Log diagnostics only to stderr.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { missingSqliteHint } from './config/node-version.js';

const PACKAGE_VERSION = '4.4.4';

const CLI_SUBCOMMANDS: Record<string, { script: string; prependArgs?: string[] }> = {
  'setup-credentials': { script: 'credentials.js', prependArgs: ['setup'] },
  credentials: { script: 'credentials.js' },
  doctor: { script: 'doctor.js' },
  'install-client': { script: 'install-client.js' },
  'install-schedule': { script: 'install-schedule.js' },
  snapshot: { script: 'snapshot.js' },
  digest: { script: 'digest.js' },
  purge: { script: 'purge.js' },
};

function printHelp(): void {
  console.log(`connectwise-mcp v${PACKAGE_VERSION} — ConnectWise PSA (Manage) MCP Server (Read-Only by Default)

Usage:
  connectwise-mcp [server-options]                  Start MCP server on stdio (default)
  connectwise-mcp --http [http-options]             Start Streamable HTTP MCP server
  connectwise-mcp <command> [command-options]       Run a built-in CLI utility

Server Options:
  --toolset <list>          full | core | service | finance | ops | executive (comma-separated)
  --profile <name>          macOS Keychain profile name (default: "default")
  --http                    Run Streamable HTTP transport instead of stdio
  --host <addr>             HTTP bind host (default: 127.0.0.1)
  --port <num>              HTTP listen port (default: 3333)
  --token <secret>          HTTP Bearer token (prefer CONNECTWISE_HTTP_TOKEN env var over CLI arg)
  --no-auth                 Disable HTTP Bearer auth (read-only mode only)
  --enable-writes           Opt-in controlled write mode (OFF by default; POST/PATCH only)
  --write-scopes <list>     notes,time,tickets,agreements,schedule,expenses (default: notes,time)
  --write-profile <name>    Dedicated OS vault profile for write calls (e.g. sandbox)
  --internal-notes-only     Block client-visible ticket/time notes & emails even in write mode
  --write-min-delay-ms <ms> Minimum human-review delay between dryRun and confirm (0..60000)
  --max-writes-per-minute N Sliding-window ceiling on executed writes per 60s (default: 12)
  --max-writes-per-session N Cumulative ceiling on executed writes per session (default: 100)
  --lock-profile            Disable in-session cw_switch_profile tenant switching
  --http-max-rpm <N>        Per-IP authenticated request rate limit in HTTP mode (default: 120)
  --ephemeral               Opt-in zero-disk mode (:memory: SQLite, no L2 cache, no disk exports)
  --retention-days <N>      Opt-in rolling SQLite retention window in days (1..3650)
  --disable-l2-cache        Disable persistent SQLite L2 lookup cache (keep RAM L1 cache only)
  -v, --version             Print version
  -h, --help                Show this help

CLI Commands:
  setup-credentials         Store ConnectWise API keys in OS encrypted vault (macOS/Windows/Linux)
  credentials <action>      Manage OS vault credentials (setup | status | test | clear)
  doctor                    Verify connectivity & 14-module read permissions
  install-client <client>   Install into claude-desktop, claude-code, codex, gemini,
                            antigravity, cursor, windsurf, or vscode
  install-schedule <action> Manage macOS launchd daily snapshot & digest schedules
  snapshot                  Capture a daily read-only KPI snapshot to local SQLite
  digest                    Generate morning, weekly, or AR digest (optional webhook)
  purge                     Securely wipe local SQLite cache/history and optional exports/logs
`);
}

function maybeRunSubcommand(argv: string[]): boolean {
  const first = argv[0];
  if (!first) return false;

  if (first === '--version' || first === '-v') {
    console.log(`connectwise-mcp v${PACKAGE_VERSION}`);
    return true;
  }
  if (first === '--help' || first === '-h' || first === 'help') {
    printHelp();
    return true;
  }

  const sub = Object.hasOwn(CLI_SUBCOMMANDS, first) ? CLI_SUBCOMMANDS[first] : undefined;
  if (!sub) return false;

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const scriptPath = path.join(__dirname, 'cli', sub.script);
  if (!fs.existsSync(scriptPath)) {
    console.error(`[connectwise-mcp] CLI script not found at ${scriptPath}. Run "npm run build" first.`);
    process.exit(1);
  }

  const forwardedArgs = [...(sub.prependArgs ?? []), ...argv.slice(1)];
  const result = spawnSync(process.execPath, [scriptPath, ...forwardedArgs], {
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error) {
    console.error(`[connectwise-mcp] Failed to run "${first}": ${result.error.message}`);
    process.exit(1);
  }
  const hint = missingSqliteHint();
  if (result.status && hint) console.error(`[connectwise-mcp] ${hint}`);
  process.exit(result.status ?? 0);
}

interface CliFlags {
  http: boolean;
  host?: string;
  port?: number;
  token?: string;
  noAuth: boolean;
  toolset?: string;
  profile?: string;
  enableWrites: boolean;
  writeScopes?: string;
  writeProfile?: string;
  internalNotesOnly: boolean;
  writeMinDelayMs?: number;
  maxWritesPerMinute?: number;
  maxWritesPerSession?: number;
  lockProfile: boolean;
  httpMaxRpm?: number;
  ephemeral: boolean;
  retentionDays?: number;
  disableL2Cache: boolean;
}

function parseCliFlags(argv: string[]): CliFlags {
  const flags: CliFlags = {
    http: false,
    noAuth: false,
    enableWrites: false,
    internalNotesOnly: false,
    lockProfile: false,
    ephemeral: false,
    disableL2Cache: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--http') {
      flags.http = true;
    } else if (arg === '--no-auth') {
      flags.noAuth = true;
    } else if (arg === '--enable-writes') {
      flags.enableWrites = true;
    } else if (arg === '--write-scopes' && argv[i + 1]) {
      flags.writeScopes = argv[++i];
    } else if (arg.startsWith('--write-scopes=')) {
      flags.writeScopes = arg.slice('--write-scopes='.length);
    } else if (arg === '--write-profile' && argv[i + 1]) {
      flags.writeProfile = argv[++i];
    } else if (arg.startsWith('--write-profile=')) {
      flags.writeProfile = arg.slice('--write-profile='.length);
    } else if (arg === '--internal-notes-only') {
      flags.internalNotesOnly = true;
    } else if (arg === '--lock-profile') {
      flags.lockProfile = true;
    } else if (arg === '--write-min-delay-ms' && argv[i + 1]) {
      flags.writeMinDelayMs = Number.parseInt(argv[++i]!, 10);
    } else if (arg.startsWith('--write-min-delay-ms=')) {
      flags.writeMinDelayMs = Number.parseInt(arg.slice('--write-min-delay-ms='.length), 10);
    } else if (arg === '--max-writes-per-minute' && argv[i + 1]) {
      flags.maxWritesPerMinute = Number.parseInt(argv[++i]!, 10);
    } else if (arg.startsWith('--max-writes-per-minute=')) {
      flags.maxWritesPerMinute = Number.parseInt(arg.slice('--max-writes-per-minute='.length), 10);
    } else if (arg === '--max-writes-per-session' && argv[i + 1]) {
      flags.maxWritesPerSession = Number.parseInt(argv[++i]!, 10);
    } else if (arg.startsWith('--max-writes-per-session=')) {
      flags.maxWritesPerSession = Number.parseInt(arg.slice('--max-writes-per-session='.length), 10);
    } else if (arg === '--http-max-rpm' && argv[i + 1]) {
      flags.httpMaxRpm = Number.parseInt(argv[++i]!, 10);
    } else if (arg.startsWith('--http-max-rpm=')) {
      flags.httpMaxRpm = Number.parseInt(arg.slice('--http-max-rpm='.length), 10);
    } else if (arg === '--host' && argv[i + 1]) {
      flags.host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      flags.host = arg.slice('--host='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      flags.port = Number.parseInt(argv[++i]!, 10);
    } else if (arg.startsWith('--port=')) {
      flags.port = Number.parseInt(arg.slice('--port='.length), 10);
    } else if (arg === '--token' && argv[i + 1]) {
      flags.token = argv[++i];
    } else if (arg.startsWith('--token=')) {
      flags.token = arg.slice('--token='.length);
    } else if (arg === '--toolset' && argv[i + 1]) {
      flags.toolset = argv[++i];
    } else if (arg.startsWith('--toolset=')) {
      flags.toolset = arg.slice('--toolset='.length);
    } else if (arg === '--profile' && argv[i + 1]) {
      flags.profile = argv[++i];
    } else if (arg.startsWith('--profile=')) {
      flags.profile = arg.slice('--profile='.length);
    } else if (arg === '--ephemeral') {
      flags.ephemeral = true;
    } else if (arg === '--disable-l2-cache') {
      flags.disableL2Cache = true;
    } else if (arg === '--retention-days' && argv[i + 1]) {
      flags.retentionDays = Number.parseInt(argv[++i]!, 10);
    } else if (arg.startsWith('--retention-days=')) {
      flags.retentionDays = Number.parseInt(arg.slice('--retention-days='.length), 10);
    }
  }

  return flags;
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (maybeRunSubcommand(rawArgs)) {
    return;
  }

  const flags = parseCliFlags(rawArgs);
  if (flags.profile) {
    process.env.CONNECTWISE_PROFILE = flags.profile;
  }

  if (flags.http) {
    if (flags.token) {
      console.error(
        '[connectwise-mcp] Security tip: passing --token on the command line may expose it in local process listings (`ps`). Prefer setting CONNECTWISE_HTTP_TOKEN via environment variable.'
      );
    }
    const { startHttpMcpServer } = await import('./transport/http.js');
    const running = await startHttpMcpServer({
      host: flags.host,
      port: Number.isFinite(flags.port) ? flags.port : undefined,
      token: flags.token,
      noAuth: flags.noAuth,
      toolset: flags.toolset,
      enableWrites: flags.enableWrites,
      writeScopes: flags.writeScopes,
      writeProfile: flags.writeProfile,
      internalNotesOnly: flags.internalNotesOnly || undefined,
      writeMinDelayMs: Number.isFinite(flags.writeMinDelayMs) ? flags.writeMinDelayMs : undefined,
      maxWritesPerMinute: Number.isFinite(flags.maxWritesPerMinute)
        ? flags.maxWritesPerMinute
        : undefined,
      maxWritesPerSession: Number.isFinite(flags.maxWritesPerSession)
        ? flags.maxWritesPerSession
        : undefined,
      maxRequestsPerMinute: Number.isFinite(flags.httpMaxRpm) ? flags.httpMaxRpm : undefined,
      ephemeral: flags.ephemeral || undefined,
      retentionDays: Number.isFinite(flags.retentionDays) ? flags.retentionDays : undefined,
      disableL2Cache: flags.disableL2Cache || undefined,
    });

    const shutdown = () => {
      void running.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  const [{ StdioServerTransport }, { createConnectWiseMcpServer }] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('./tools/register.js'),
  ]);
  const { server, store } = createConnectWiseMcpServer({
    toolset: flags.toolset,
    lockProfile: flags.lockProfile || undefined,
    enableWrites: flags.enableWrites,
    writeScopes: flags.writeScopes,
    writeProfile: flags.writeProfile,
    internalNotesOnly: flags.internalNotesOnly || undefined,
    writeMinDelayMs: Number.isFinite(flags.writeMinDelayMs) ? flags.writeMinDelayMs : undefined,
    maxWritesPerMinute: Number.isFinite(flags.maxWritesPerMinute)
      ? flags.maxWritesPerMinute
      : undefined,
    maxWritesPerSession: Number.isFinite(flags.maxWritesPerSession)
      ? flags.maxWritesPerSession
      : undefined,
    ephemeral: flags.ephemeral || undefined,
    retentionDays: Number.isFinite(flags.retentionDays) ? flags.retentionDays : undefined,
    disableL2Cache: flags.disableL2Cache || undefined,
  });
  const transport = new StdioServerTransport();
  const cleanup = () => {
    try {
      store.close();
    } catch {
      // Non-fatal
    }
  };
  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  await server.connect(transport);
}

main().catch((err) => {
  const hint = missingSqliteHint();
  console.error(
    `[connectwise-mcp] Fatal startup error: ${err instanceof Error ? err.message : String(err)}${hint ? ` (${hint})` : ''}`
  );
  process.exit(1);
});
