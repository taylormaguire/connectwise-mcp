#!/usr/bin/env node
/**
 * One-command local data purge utility for ConnectWise PSA MCP Server.
 *
 * Securely wipes local SQLite history/cache (using PRAGMA secure_delete=ON + VACUUM
 * before unlinking), optional exports, and optional local logs.
 *
 * Strictly local — NEVER sends requests to ConnectWise PSA and NEVER deletes
 * OS vault credentials (use `connectwise-mcp credentials clear` separately).
 *
 * Usage:
 *   connectwise-mcp purge [options]
 *
 * Options:
 *   --dry-run            Preview local files & SQLite counts without deleting
 *   --cache-only         Only clear & zero expired/cached metadata inside history.sqlite
 *   --include-exports    Also delete files in ~/Downloads/connectwise-exports/ (or CONNECTWISE_EXPORT_DIR)
 *   --include-logs       Also delete ~/.connectwise-mcp/logs/ and CONNECTWISE_AUDIT_LOG_PATH
 *   --all                Wipe SQLite DB, profile index, exports, and logs
 *   --yes, -y            Skip interactive confirmation prompt
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expandHomeDir } from '../config/fs-safe.js';
import { LocalInsightsStore } from '../storage/snapshots.js';

export interface PurgeOptions {
  dryRun?: boolean;
  cacheOnly?: boolean;
  includeExports?: boolean;
  includeLogs?: boolean;
  all?: boolean;
  dbPath?: string;
  exportDir?: string;
  logsDir?: string;
  auditLogPath?: string;
  profileIndexPath?: string;
}

export interface PurgeTargetInfo {
  kind: 'sqlite-db' | 'sqlite-cache' | 'export-file' | 'log-file' | 'profile-index';
  path: string;
  bytes: number;
}

export interface PurgeResult {
  dryRun: boolean;
  cacheOnly: boolean;
  targets: PurgeTargetInfo[];
  deletedFiles: string[];
  clearedCacheEntries: number;
  wipedSqliteRows: number;
  totalBytesFreed: number;
}

function isRegularNonSymlinkFile(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function safeFileSize(p: string): number {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function listFilesInDir(dir: string): string[] {
  try {
    if (!fs.existsSync(dir)) return [];
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      try {
        const est = fs.lstatSync(full);
        if (!est.isSymbolicLink() && est.isFile()) {
          out.push(full);
        }
      } catch {
        // Ignore unreadable entry
      }
    }
    return out;
  } catch {
    return [];
  }
}

function resolvePaths(options: PurgeOptions): {
  dbPath: string;
  exportDir: string;
  logsDir: string;
  auditLogPath?: string;
  profileIndexPath: string;
} {
  const home = os.homedir();
  const rawDb = options.dbPath ?? process.env.CONNECTWISE_DB_PATH?.trim();
  const dbPath =
    rawDb && rawDb !== ':memory:'
      ? path.resolve(expandHomeDir(rawDb))
      : path.join(home, '.connectwise-mcp', 'history.sqlite');

  const rawExport = options.exportDir ?? process.env.CONNECTWISE_EXPORT_DIR?.trim();
  const exportDir = path.resolve(
    rawExport ? expandHomeDir(rawExport) : path.join(home, 'Downloads', 'connectwise-exports')
  );

  const logsDir = options.logsDir
    ? path.resolve(expandHomeDir(options.logsDir))
    : path.join(home, '.connectwise-mcp', 'logs');

  const rawAudit = options.auditLogPath ?? process.env.CONNECTWISE_AUDIT_LOG_PATH?.trim();
  const auditLogPath = rawAudit ? path.resolve(expandHomeDir(rawAudit)) : undefined;

  const profileIndexPath = options.profileIndexPath
    ? path.resolve(expandHomeDir(options.profileIndexPath))
    : path.join(home, '.connectwise-mcp', 'profiles.json');

  return { dbPath, exportDir, logsDir, auditLogPath, profileIndexPath };
}

/**
 * Inspects or securely purges local connectwise-mcp state, SQLite history/cache,
 * optional exports, and optional log files.
 */
export function purgeLocalData(options: PurgeOptions = {}): PurgeResult {
  const dryRun = Boolean(options.dryRun);
  const cacheOnly = Boolean(options.cacheOnly) && !options.all;
  const includeExports = Boolean(options.includeExports || options.all);
  const includeLogs = Boolean(options.includeLogs || options.all);
  const paths = resolvePaths(options);

  const targets: PurgeTargetInfo[] = [];
  const deletedFiles: string[] = [];
  let clearedCacheEntries = 0;
  let wipedSqliteRows = 0;
  let totalBytesFreed = 0;

  if (isRegularNonSymlinkFile(paths.dbPath)) {
    if (cacheOnly) {
      targets.push({
        kind: 'sqlite-cache',
        path: paths.dbPath,
        bytes: safeFileSize(paths.dbPath),
      });
      if (!dryRun) {
        const store = new LocalInsightsStore(paths.dbPath);
        try {
          clearedCacheEntries = store.clearCache();
        } finally {
          store.close();
        }
      }
    } else {
      for (const candidate of [paths.dbPath, `${paths.dbPath}-wal`, `${paths.dbPath}-shm`]) {
        if (isRegularNonSymlinkFile(candidate)) {
          targets.push({
            kind: 'sqlite-db',
            path: candidate,
            bytes: safeFileSize(candidate),
          });
        }
      }
      if (!dryRun) {
        // Zero all SQLite pages via PRAGMA secure_delete=ON + VACUUM before unlinking
        try {
          const store = new LocalInsightsStore(paths.dbPath);
          try {
            wipedSqliteRows = store.secureWipeAllTables().deletedTotal;
          } finally {
            store.close();
          }
        } catch {
          // Proceed with unlink even if DB is corrupted
        }
        for (const candidate of [paths.dbPath, `${paths.dbPath}-wal`, `${paths.dbPath}-shm`]) {
          try {
            if (isRegularNonSymlinkFile(candidate)) {
              const size = safeFileSize(candidate);
              fs.unlinkSync(candidate);
              deletedFiles.push(candidate);
              totalBytesFreed += size;
            }
          } catch {
            // Non-fatal
          }
        }
      }
    }
  }

  if (options.all && isRegularNonSymlinkFile(paths.profileIndexPath)) {
    const size = safeFileSize(paths.profileIndexPath);
    targets.push({ kind: 'profile-index', path: paths.profileIndexPath, bytes: size });
    if (!dryRun) {
      try {
        fs.unlinkSync(paths.profileIndexPath);
        deletedFiles.push(paths.profileIndexPath);
        totalBytesFreed += size;
      } catch {
        // Non-fatal
      }
    }
  }

  if (includeExports) {
    for (const file of listFilesInDir(paths.exportDir)) {
      const size = safeFileSize(file);
      targets.push({ kind: 'export-file', path: file, bytes: size });
      if (!dryRun) {
        try {
          fs.unlinkSync(file);
          deletedFiles.push(file);
          totalBytesFreed += size;
        } catch {
          // Non-fatal
        }
      }
    }
  }

  if (includeLogs) {
    for (const file of listFilesInDir(paths.logsDir)) {
      const size = safeFileSize(file);
      targets.push({ kind: 'log-file', path: file, bytes: size });
      if (!dryRun) {
        try {
          fs.unlinkSync(file);
          deletedFiles.push(file);
          totalBytesFreed += size;
        } catch {
          // Non-fatal
        }
      }
    }
    if (paths.auditLogPath && isRegularNonSymlinkFile(paths.auditLogPath)) {
      const size = safeFileSize(paths.auditLogPath);
      targets.push({ kind: 'log-file', path: paths.auditLogPath, bytes: size });
      if (!dryRun) {
        try {
          fs.unlinkSync(paths.auditLogPath);
          deletedFiles.push(paths.auditLogPath);
          totalBytesFreed += size;
        } catch {
          // Non-fatal
        }
      }
    }
  }

  return {
    dryRun,
    cacheOnly,
    targets,
    deletedFiles,
    clearedCacheEntries,
    wipedSqliteRows,
    totalBytesFreed,
  };
}

function parseCliArgs(argv: string[]): PurgeOptions & { yes: boolean; help: boolean } {
  const opts: PurgeOptions & { yes: boolean; help: boolean } = {
    dryRun: false,
    cacheOnly: false,
    includeExports: false,
    includeLogs: false,
    all: false,
    yes: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--cache-only') opts.cacheOnly = true;
    else if (arg === '--include-exports') opts.includeExports = true;
    else if (arg === '--include-logs') opts.includeLogs = true;
    else if (arg === '--all') opts.all = true;
    else if (arg === '--yes' || arg === '-y') opts.yes = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
  }
  return opts;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

async function confirmPrompt(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`${question} (y/N): `, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes');
    });
  });
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: connectwise-mcp purge [options]

Securely wipes local ConnectWise MCP SQLite cache/history and optional export/log files.
Never touches ConnectWise PSA or OS credential vaults (use "credentials clear" for credentials).

Options:
  --dry-run            Preview what would be wiped without deleting anything
  --cache-only         Only clear L2 metadata_cache inside history.sqlite (keep snapshots/mappings)
  --include-exports    Also delete files in ~/Downloads/connectwise-exports/ (or CONNECTWISE_EXPORT_DIR)
  --include-logs       Also delete ~/.connectwise-mcp/logs/ and CONNECTWISE_AUDIT_LOG_PATH
  --all                Wipe SQLite DB, profile index, exports, and logs
  --yes, -y            Skip confirmation prompt
`);
    return;
  }

  const preview = purgeLocalData({ ...opts, dryRun: true });
  if (preview.targets.length === 0) {
    console.log('\nNothing to purge — no matching local ConnectWise MCP files were found.\n');
    return;
  }

  const totalPreviewBytes = preview.targets.reduce((acc, t) => acc + t.bytes, 0);
  console.log(
    `\nConnectWise MCP Local Data Purge (${opts.dryRun ? 'DRY RUN' : opts.cacheOnly ? 'CACHE ONLY' : 'SECURE WIPE'})\n`
  );
  for (const t of preview.targets) {
    console.log(`  [${t.kind}] ${t.path} (${fmtBytes(t.bytes)})`);
  }
  console.log(`\n  Total targets: ${preview.targets.length} (${fmtBytes(totalPreviewBytes)})`);

  if (opts.dryRun) {
    console.log('\n[DRY RUN] No files were modified or deleted.\n');
    return;
  }

  if (!opts.yes) {
    const ok = await confirmPrompt('\nProceed with local purge?');
    if (!ok) {
      console.log('Aborted. No files were deleted.\n');
      return;
    }
  }

  const result = purgeLocalData({ ...opts, dryRun: false });
  if (result.cacheOnly) {
    console.log(`\n✓ Cleared ${result.clearedCacheEntries} L2 metadata cache entries from SQLite.`);
  } else {
    console.log(
      `\n✓ Securely wiped ${result.wipedSqliteRows} SQLite rows and removed ${result.deletedFiles.length} local file(s) (${fmtBytes(result.totalBytesFreed)} freed).`
    );
  }
  console.log(
    'Note: OS vault credentials were NOT touched. Run "connectwise-mcp credentials clear" separately to remove saved API credentials.\n'
  );
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error(`\nPurge failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
