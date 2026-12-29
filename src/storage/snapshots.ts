import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  chmodOwnerOnlyIfExists,
  expandHomeDir,
  isEphemeralMode,
  parseRetentionDays,
} from '../config/fs-safe.js';

export interface KpiSnapshotRecord {
  id?: number;
  capturedAt: string;
  dateKey: string;
  profile: string;
  openTickets: number;
  openNonAlertTickets: number;
  clientsWaiting: number;
  slaCompliancePct?: number;
  unpaidArTotal: number;
  overdueArTotal: number;
  ar90Plus: number;
  openPipelineTotal: number;
  weightedPipelineTotal: number;
  expiringMrr90d: number;
  activeProjects: number;
  hours7d: number;
  billablePct7d?: number;
  raw?: Record<string, unknown>;
}

export interface ReconciliationRunRecord {
  id?: number;
  capturedAt: string;
  profile: string;
  vendor: string;
  companyScope?: string;
  matchedCount: number;
  underbilledCount: number;
  overbilledCount: number;
  unbilledCount: number;
  orphanedCwCount: number;
  costDriftCount: number;
  monthlyLeakage: number;
  monthlyOverbill: number;
  summary?: Record<string, unknown>;
}

export type VendorMappingKind = 'company' | 'product';

export interface VendorMappingRecord {
  vendor: string;
  kind: VendorMappingKind;
  vendorKey: string;
  cwValue: string;
  notes?: string;
  updatedAt: string;
}

export type WriteAuditMethod = string;

export interface WriteAuditRecord {
  id?: number;
  timestamp: string;
  profile: string;
  tool: string;
  scope: string;
  method: WriteAuditMethod;
  path: string;
  status: 'executed' | 'failed' | 'conflict';
  httpStatus?: number;
  summary: string;
  before?: unknown;
  after?: unknown;
  error?: string;
}

export interface StoreStats {
  dbPath: string;
  snapshotCount: number;
  reconciliationRunCount: number;
  mappingCount: number;
  l2CacheEntries: number;
  writeAuditCount: number;
}

const SNAPSHOT_COLUMNS =
  'id, captured_at, date_key, profile, open_tickets, open_non_alert_tickets, clients_waiting, sla_compliance_pct, unpaid_ar_total, overdue_ar_total, ar_90_plus, open_pipeline_total, weighted_pipeline_total, expiring_mrr_90d, active_projects, hours_7d, billable_pct_7d';

const RECON_COLUMNS =
  'id, captured_at, profile, vendor, company_scope, matched_count, underbilled_count, overbilled_count, unbilled_count, orphaned_cw_count, cost_drift_count, monthly_leakage, monthly_overbill';

export interface RetentionPruneResult {
  retentionDays: number;
  cutoffIso: string;
  expiredCacheDeleted: number;
  snapshotsDeleted: number;
  reconciliationsDeleted: number;
  writeAuditsDeleted: number;
  totalDeleted: number;
  vacuumed: boolean;
}

export interface LocalInsightsStoreOptions {
  /** Optional rolling retention window in days (1..3650). Undefined/0 disables auto-expiry. */
  retentionDays?: number;
}

export function resolveDefaultDbPath(): string {
  if (isEphemeralMode()) return ':memory:';
  const envPath = process.env.CONNECTWISE_DB_PATH?.trim();
  if (envPath) return envPath === ':memory:' ? ':memory:' : path.resolve(expandHomeDir(envPath));
  if (process.env.VITEST) return ':memory:';
  return path.join(os.homedir(), '.connectwise-mcp', 'history.sqlite');
}

/**
 * Local SQLite store for strictly read-only ConnectWise historical KPI snapshots,
 * billing reconciliation history, and reusable vendor (Pax8/M365/RMM) alias mappings.
 *
 * Lazily opens SQLite on first access (zero startup cost when unused), configures
 * WAL + `busy_timeout = 5000`, enforces `0o600` on DB + WAL/SHM files, and caches
 * prepared statements. Never mutates ConnectWise PSA.
 */
export class LocalInsightsStore {
  readonly dbPath: string;
  readonly retentionDays?: number;
  private db?: DatabaseSync;
  private stmts = new Map<string, StatementSync>();
  private closed = false;

  constructor(
    dbPath: string = resolveDefaultDbPath(),
    options?: LocalInsightsStoreOptions
  ) {
    this.dbPath = dbPath;
    this.retentionDays =
      options?.retentionDays !== undefined
        ? parseRetentionDays(options.retentionDays)
        : parseRetentionDays(process.env.CONNECTWISE_RETENTION_DAYS);
  }

  private getDb(): DatabaseSync {
    if (this.closed) {
      throw new Error('LocalInsightsStore has been closed.');
    }
    if (this.db) return this.db;

    if (this.dbPath !== ':memory:') {
      const dir = path.dirname(this.dbPath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // Best-effort
      }
      // Pre-create DB file with 0o600 + O_NOFOLLOW to close TOCTOU permission window
      if (!fs.existsSync(this.dbPath)) {
        const flags =
          fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
        const fd = fs.openSync(this.dbPath, flags, 0o600);
        fs.closeSync(fd);
      }
    }

    const db = new DatabaseSync(this.dbPath);
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;');
    if (this.dbPath !== ':memory:') {
      try {
        db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
        chmodOwnerOnlyIfExists(this.dbPath);
        chmodOwnerOnlyIfExists(`${this.dbPath}-wal`);
        chmodOwnerOnlyIfExists(`${this.dbPath}-shm`);
      } catch {
        // Best-effort permissions/pragma
      }
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS kpi_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        captured_at TEXT NOT NULL,
        date_key TEXT NOT NULL,
        profile TEXT NOT NULL DEFAULT 'default',
        open_tickets INTEGER NOT NULL DEFAULT 0,
        open_non_alert_tickets INTEGER NOT NULL DEFAULT 0,
        clients_waiting INTEGER NOT NULL DEFAULT 0,
        sla_compliance_pct REAL,
        unpaid_ar_total REAL NOT NULL DEFAULT 0,
        overdue_ar_total REAL NOT NULL DEFAULT 0,
        ar_90_plus REAL NOT NULL DEFAULT 0,
        open_pipeline_total REAL NOT NULL DEFAULT 0,
        weighted_pipeline_total REAL NOT NULL DEFAULT 0,
        expiring_mrr_90d REAL NOT NULL DEFAULT 0,
        active_projects INTEGER NOT NULL DEFAULT 0,
        hours_7d REAL NOT NULL DEFAULT 0,
        billable_pct_7d REAL,
        raw_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_kpi_profile_time ON kpi_snapshots(profile, captured_at);
      CREATE INDEX IF NOT EXISTS idx_kpi_profile_date ON kpi_snapshots(profile, date_key, captured_at DESC);

      CREATE TABLE IF NOT EXISTS reconciliation_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        captured_at TEXT NOT NULL,
        profile TEXT NOT NULL DEFAULT 'default',
        vendor TEXT NOT NULL DEFAULT 'pax8',
        company_scope TEXT,
        matched_count INTEGER NOT NULL DEFAULT 0,
        underbilled_count INTEGER NOT NULL DEFAULT 0,
        overbilled_count INTEGER NOT NULL DEFAULT 0,
        unbilled_count INTEGER NOT NULL DEFAULT 0,
        orphaned_cw_count INTEGER NOT NULL DEFAULT 0,
        cost_drift_count INTEGER NOT NULL DEFAULT 0,
        monthly_leakage REAL NOT NULL DEFAULT 0,
        monthly_overbill REAL NOT NULL DEFAULT 0,
        summary_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_recon_profile_time ON reconciliation_runs(profile, captured_at);
      CREATE INDEX IF NOT EXISTS idx_recon_profile_vendor_time ON reconciliation_runs(profile, vendor, captured_at DESC);

      CREATE TABLE IF NOT EXISTS vendor_mappings (
        vendor TEXT NOT NULL,
        kind TEXT NOT NULL,
        vendor_key TEXT NOT NULL,
        cw_value TEXT NOT NULL,
        notes TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (vendor, kind, vendor_key)
      );

      CREATE TABLE IF NOT EXISTS metadata_cache (
        cache_key TEXT PRIMARY KEY,
        profile TEXT NOT NULL DEFAULT 'default',
        value_json TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_meta_cache_profile_exp ON metadata_cache(profile, expires_at_ms);

      CREATE TABLE IF NOT EXISTS write_audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        profile TEXT NOT NULL DEFAULT 'default',
        tool TEXT NOT NULL,
        scope TEXT NOT NULL,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        status TEXT NOT NULL,
        http_status INTEGER,
        summary TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_write_audit_profile_time ON write_audit_log(profile, timestamp DESC);
    `);

    if (this.dbPath !== ':memory:') {
      chmodOwnerOnlyIfExists(`${this.dbPath}-wal`);
      chmodOwnerOnlyIfExists(`${this.dbPath}-shm`);
    }

    this.db = db;

    // Always clean expired L2 cache entries on open, and enforce opt-in rolling retention when configured
    this.pruneExpiredCache();
    if (this.retentionDays && this.retentionDays > 0) {
      this.pruneByRetentionDays(this.retentionDays);
    }

    return db;
  }

  private stmt(key: string, sql: string): StatementSync {
    let s = this.stmts.get(key);
    if (!s) {
      s = this.getDb().prepare(sql);
      this.stmts.set(key, s);
    }
    return s;
  }

  saveSnapshot(record: KpiSnapshotRecord): KpiSnapshotRecord {
    const info = this.stmt(
      'insert_snapshot',
      `INSERT INTO kpi_snapshots (
        captured_at, date_key, profile,
        open_tickets, open_non_alert_tickets, clients_waiting, sla_compliance_pct,
        unpaid_ar_total, overdue_ar_total, ar_90_plus,
        open_pipeline_total, weighted_pipeline_total, expiring_mrr_90d,
        active_projects, hours_7d, billable_pct_7d, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.capturedAt,
      record.dateKey,
      record.profile || 'default',
      record.openTickets,
      record.openNonAlertTickets,
      record.clientsWaiting,
      record.slaCompliancePct ?? null,
      record.unpaidArTotal,
      record.overdueArTotal,
      record.ar90Plus,
      record.openPipelineTotal,
      record.weightedPipelineTotal,
      record.expiringMrr90d,
      record.activeProjects,
      record.hours7d,
      record.billablePct7d ?? null,
      record.raw ? JSON.stringify(record.raw) : null
    );
    return { ...record, id: Number(info.lastInsertRowid) };
  }

  listSnapshots(options: {
    profile?: string;
    limit?: number;
    sinceDate?: string;
  } = {}): KpiSnapshotRecord[] {
    const profile = options.profile || 'default';
    const limit = Math.min(365, Math.max(1, options.limit ?? 90));
    const rows = options.sinceDate
      ? (this.stmt(
          'list_snapshots_since',
          `SELECT ${SNAPSHOT_COLUMNS} FROM kpi_snapshots WHERE profile = ? AND date_key >= ? ORDER BY captured_at DESC LIMIT ?`
        ).all(profile, options.sinceDate, limit) as Array<Record<string, unknown>>)
      : (this.stmt(
          'list_snapshots',
          `SELECT ${SNAPSHOT_COLUMNS} FROM kpi_snapshots WHERE profile = ? ORDER BY captured_at DESC LIMIT ?`
        ).all(profile, limit) as Array<Record<string, unknown>>);

    return rows.reverse().map(mapSnapshotRow);
  }

  getLatestSnapshot(profile = 'default'): KpiSnapshotRecord | null {
    const row = this.stmt(
      'latest_snapshot',
      `SELECT ${SNAPSHOT_COLUMNS} FROM kpi_snapshots WHERE profile = ? ORDER BY captured_at DESC LIMIT 1`
    ).get(profile) as Record<string, unknown> | undefined;
    return row ? mapSnapshotRow(row) : null;
  }

  saveReconciliationRun(run: ReconciliationRunRecord): ReconciliationRunRecord {
    const info = this.stmt(
      'insert_recon',
      `INSERT INTO reconciliation_runs (
        captured_at, profile, vendor, company_scope,
        matched_count, underbilled_count, overbilled_count, unbilled_count,
        orphaned_cw_count, cost_drift_count, monthly_leakage, monthly_overbill, summary_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      run.capturedAt,
      run.profile || 'default',
      run.vendor.toLowerCase(),
      run.companyScope ?? null,
      run.matchedCount,
      run.underbilledCount,
      run.overbilledCount,
      run.unbilledCount,
      run.orphanedCwCount,
      run.costDriftCount,
      run.monthlyLeakage,
      run.monthlyOverbill,
      run.summary ? JSON.stringify(run.summary) : null
    );
    return { ...run, id: Number(info.lastInsertRowid) };
  }

  listReconciliationRuns(options: {
    profile?: string;
    vendor?: string;
    limit?: number;
    includeSummary?: boolean;
  } = {}): ReconciliationRunRecord[] {
    const profile = options.profile || 'default';
    const limit = Math.min(100, Math.max(1, options.limit ?? 20));
    const cols = options.includeSummary ? `${RECON_COLUMNS}, summary_json` : RECON_COLUMNS;
    const keyPrefix = options.includeSummary ? 'list_recon_full_' : 'list_recon_';
    const rows = options.vendor
      ? (this.stmt(
          `${keyPrefix}vendor`,
          `SELECT ${cols} FROM reconciliation_runs WHERE profile = ? AND vendor = ? ORDER BY captured_at DESC LIMIT ?`
        ).all(profile, options.vendor.toLowerCase(), limit) as Array<Record<string, unknown>>)
      : (this.stmt(
          `${keyPrefix}all`,
          `SELECT ${cols} FROM reconciliation_runs WHERE profile = ? ORDER BY captured_at DESC LIMIT ?`
        ).all(profile, limit) as Array<Record<string, unknown>>);

    return rows.map((r) => {
      let summary: Record<string, unknown> | undefined;
      if (options.includeSummary && typeof r.summary_json === 'string' && r.summary_json) {
        try {
          const parsed = JSON.parse(r.summary_json);
          if (parsed && typeof parsed === 'object') summary = parsed as Record<string, unknown>;
        } catch {
          // Ignore malformed JSON
        }
      }
      return {
        id: Number(r.id),
        capturedAt: String(r.captured_at),
        profile: String(r.profile),
        vendor: String(r.vendor),
        companyScope: r.company_scope ? String(r.company_scope) : undefined,
        matchedCount: Number(r.matched_count),
        underbilledCount: Number(r.underbilled_count),
        overbilledCount: Number(r.overbilled_count),
        unbilledCount: Number(r.unbilled_count),
        orphanedCwCount: Number(r.orphaned_cw_count),
        costDriftCount: Number(r.cost_drift_count),
        monthlyLeakage: Number(r.monthly_leakage),
        monthlyOverbill: Number(r.monthly_overbill),
        ...(summary ? { summary } : {}),
      };
    });
  }

  upsertMapping(input: {
    vendor: string;
    kind: VendorMappingKind;
    vendorKey: string;
    cwValue: string;
    notes?: string;
  }): VendorMappingRecord {
    const vendor = input.vendor.trim().toLowerCase() || 'pax8';
    const vendorKey = input.vendorKey.trim();
    const cwValue = input.cwValue.trim();
    const updatedAt = new Date().toISOString();

    this.stmt(
      'upsert_mapping',
      `INSERT INTO vendor_mappings (vendor, kind, vendor_key, cw_value, notes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(vendor, kind, vendor_key)
       DO UPDATE SET cw_value = excluded.cw_value, notes = excluded.notes, updated_at = excluded.updated_at`
    ).run(vendor, input.kind, vendorKey, cwValue, input.notes ?? null, updatedAt);

    return {
      vendor,
      kind: input.kind,
      vendorKey,
      cwValue,
      notes: input.notes,
      updatedAt,
    };
  }

  listMappings(options: {
    vendor?: string;
    kind?: VendorMappingKind;
  } = {}): VendorMappingRecord[] {
    let rows: Array<Record<string, unknown>>;
    if (options.vendor && options.kind) {
      rows = this.stmt(
        'list_map_vk',
        `SELECT vendor, kind, vendor_key, cw_value, notes, updated_at FROM vendor_mappings WHERE vendor = ? AND kind = ? ORDER BY vendor_key`
      ).all(options.vendor.trim().toLowerCase(), options.kind) as Array<Record<string, unknown>>;
    } else if (options.vendor) {
      rows = this.stmt(
        'list_map_v',
        `SELECT vendor, kind, vendor_key, cw_value, notes, updated_at FROM vendor_mappings WHERE vendor = ? ORDER BY kind, vendor_key`
      ).all(options.vendor.trim().toLowerCase()) as Array<Record<string, unknown>>;
    } else if (options.kind) {
      rows = this.stmt(
        'list_map_k',
        `SELECT vendor, kind, vendor_key, cw_value, notes, updated_at FROM vendor_mappings WHERE kind = ? ORDER BY vendor, vendor_key`
      ).all(options.kind) as Array<Record<string, unknown>>;
    } else {
      rows = this.stmt(
        'list_map_all',
        `SELECT vendor, kind, vendor_key, cw_value, notes, updated_at FROM vendor_mappings ORDER BY vendor, kind, vendor_key`
      ).all() as Array<Record<string, unknown>>;
    }

    return rows.map((r) => ({
      vendor: String(r.vendor),
      kind: String(r.kind) as VendorMappingKind,
      vendorKey: String(r.vendor_key),
      cwValue: String(r.cw_value),
      notes: r.notes ? String(r.notes) : undefined,
      updatedAt: String(r.updated_at),
    }));
  }

  deleteMapping(input: {
    vendor: string;
    kind: VendorMappingKind;
    vendorKey: string;
  }): boolean {
    const res = this.stmt(
      'delete_mapping',
      `DELETE FROM vendor_mappings WHERE vendor = ? AND kind = ? AND vendor_key = ?`
    ).run(input.vendor.trim().toLowerCase(), input.kind, input.vendorKey.trim());
    return Number(res.changes) > 0;
  }

  getCacheEntry<T>(profile: string, key: string): T | undefined {
    if (this.closed) return undefined;
    try {
      const row = this.stmt(
        'get_meta_cache',
        `SELECT value_json, expires_at_ms FROM metadata_cache WHERE cache_key = ? AND profile = ?`
      ).get(key, profile || 'default') as { value_json: string; expires_at_ms: number } | undefined;
      if (!row) return undefined;
      if (Date.now() > Number(row.expires_at_ms)) {
        this.stmt('del_meta_cache_key', `DELETE FROM metadata_cache WHERE cache_key = ?`).run(key);
        return undefined;
      }
      return JSON.parse(row.value_json) as T;
    } catch {
      return undefined;
    }
  }

  setCacheEntry(profile: string, key: string, value: unknown, ttlMs: number): void {
    if (this.closed || ttlMs <= 0) return;
    try {
      const json = JSON.stringify(value);
      // Cap single cached payload at 4 MiB to keep SQLite nimble
      if (json.length > 4 * 1024 * 1024) return;
      const now = Date.now();
      const expiresAtMs = now + ttlMs;
      this.stmt(
        'upsert_meta_cache',
        `INSERT INTO metadata_cache (cache_key, profile, value_json, expires_at_ms, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(cache_key)
         DO UPDATE SET profile = excluded.profile, value_json = excluded.value_json,
                       expires_at_ms = excluded.expires_at_ms, updated_at = excluded.updated_at`
      ).run(key, profile || 'default', json, expiresAtMs, new Date(now).toISOString());

      // Cap total L2 cache rows at 500 to prevent unbounded disk bloat under automated scans
      const countRow = this.stmt(
        'count_meta_cache',
        `SELECT COUNT(*) AS cnt FROM metadata_cache`
      ).get() as { cnt?: number } | undefined;
      if (Number(countRow?.cnt ?? 0) > 500) {
        this.pruneExpiredCache();
        this.stmt(
          'evict_oldest_meta_cache',
          `DELETE FROM metadata_cache WHERE cache_key IN (
             SELECT cache_key FROM metadata_cache ORDER BY expires_at_ms ASC LIMIT 100
           )`
        ).run();
      }
    } catch {
      // Best-effort L2 cache write; never fail a read query
    }
  }

  clearCache(profile?: string): number {
    if (this.closed) return 0;
    try {
      const res = profile
        ? this.stmt('clear_meta_cache_profile', `DELETE FROM metadata_cache WHERE profile = ?`).run(profile)
        : this.stmt('clear_meta_cache_all', `DELETE FROM metadata_cache`).run();
      return Number(res.changes ?? 0);
    } catch {
      return 0;
    }
  }

  pruneExpiredCache(): number {
    if (this.closed) return 0;
    try {
      const res = this.stmt(
        'prune_meta_cache',
        `DELETE FROM metadata_cache WHERE expires_at_ms < ?`
      ).run(Date.now());
      return Number(res.changes ?? 0);
    } catch {
      return 0;
    }
  }

  /**
   * Deletes expired L2 cache entries and historical KPI snapshots, reconciliation runs,
   * and write audit logs older than `days` days (preserving user vendor_mappings aliases).
   * Runs VACUUM on file-backed DBs when rows are deleted (combined with PRAGMA secure_delete=ON
   * so deleted records are overwritten with zeros).
   */
  pruneByRetentionDays(days: number): RetentionPruneResult {
    const validDays = parseRetentionDays(days);
    if (!validDays || this.closed) {
      return {
        retentionDays: 0,
        cutoffIso: new Date().toISOString(),
        expiredCacheDeleted: 0,
        snapshotsDeleted: 0,
        reconciliationsDeleted: 0,
        writeAuditsDeleted: 0,
        totalDeleted: 0,
        vacuumed: false,
      };
    }

    const cutoffIso = new Date(Date.now() - validDays * 86_400_000).toISOString();
    const expiredCacheDeleted = this.pruneExpiredCache();
    const snapshotsDeleted = Number(
      this.stmt('prune_kpi_retention', `DELETE FROM kpi_snapshots WHERE captured_at < ?`).run(
        cutoffIso
      ).changes ?? 0
    );
    const reconciliationsDeleted = Number(
      this.stmt(
        'prune_recon_retention',
        `DELETE FROM reconciliation_runs WHERE captured_at < ?`
      ).run(cutoffIso).changes ?? 0
    );
    const writeAuditsDeleted = Number(
      this.stmt('prune_audit_retention', `DELETE FROM write_audit_log WHERE timestamp < ?`).run(
        cutoffIso
      ).changes ?? 0
    );
    const totalDeleted =
      expiredCacheDeleted + snapshotsDeleted + reconciliationsDeleted + writeAuditsDeleted;

    let vacuumed = false;
    if (totalDeleted > 0 && this.dbPath !== ':memory:') {
      try {
        this.getDb().exec('VACUUM;');
        vacuumed = true;
      } catch {
        // Non-fatal if another connection holds a read lock
      }
    }

    return {
      retentionDays: validDays,
      cutoffIso,
      expiredCacheDeleted,
      snapshotsDeleted,
      reconciliationsDeleted,
      writeAuditsDeleted,
      totalDeleted,
      vacuumed,
    };
  }

  /**
   * Overwrites and removes all rows across every SQLite table using PRAGMA secure_delete=ON + VACUUM.
   * Used by `connectwise-mcp purge` prior to unlinking the SQLite file.
   */
  secureWipeAllTables(): { deletedTotal: number; vacuumed: boolean } {
    if (this.closed) return { deletedTotal: 0, vacuumed: false };
    const db = this.getDb();
    db.exec('PRAGMA secure_delete = ON;');
    let deletedTotal = 0;
    for (const table of [
      'metadata_cache',
      'kpi_snapshots',
      'reconciliation_runs',
      'vendor_mappings',
      'write_audit_log',
    ]) {
      const res = db.prepare(`DELETE FROM ${table}`).run();
      deletedTotal += Number(res.changes ?? 0);
    }
    let vacuumed = false;
    if (this.dbPath !== ':memory:') {
      try {
        db.exec('VACUUM;');
        vacuumed = true;
      } catch {
        // Non-fatal
      }
    }
    return { deletedTotal, vacuumed };
  }

  recordWriteAudit(record: WriteAuditRecord): WriteAuditRecord {
    const info = this.stmt(
      'insert_write_audit',
      `INSERT INTO write_audit_log (
        timestamp, profile, tool, scope, method, path, status, http_status, summary, before_json, after_json, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.timestamp,
      record.profile || 'default',
      record.tool,
      record.scope,
      record.method,
      record.path,
      record.status,
      record.httpStatus ?? null,
      record.summary,
      record.before !== undefined ? JSON.stringify(record.before) : null,
      record.after !== undefined ? JSON.stringify(record.after) : null,
      record.error ?? null
    );
    return { ...record, id: Number(info.lastInsertRowid) };
  }

  listWriteAudits(options: {
    profile?: string;
    tool?: string;
    limit?: number;
  } = {}): WriteAuditRecord[] {
    const profile = options.profile || 'default';
    const limit = Math.min(200, Math.max(1, options.limit ?? 50));
    const rows = options.tool
      ? (this.stmt(
          'list_write_audit_tool',
          `SELECT id, timestamp, profile, tool, scope, method, path, status, http_status, summary, before_json, after_json, error
           FROM write_audit_log WHERE profile = ? AND tool = ? ORDER BY id DESC LIMIT ?`
        ).all(profile, options.tool, limit) as Array<Record<string, unknown>>)
      : (this.stmt(
          'list_write_audit_all',
          `SELECT id, timestamp, profile, tool, scope, method, path, status, http_status, summary, before_json, after_json, error
           FROM write_audit_log WHERE profile = ? ORDER BY id DESC LIMIT ?`
        ).all(profile, limit) as Array<Record<string, unknown>>);

    const parseJson = (v: unknown): unknown => {
      if (typeof v !== 'string' || !v) return undefined;
      try {
        return JSON.parse(v);
      } catch {
        return undefined;
      }
    };

    return rows.map((r) => ({
      id: Number(r.id),
      timestamp: String(r.timestamp),
      profile: String(r.profile),
      tool: String(r.tool),
      scope: String(r.scope),
      method: String(r.method),
      path: String(r.path),
      status: String(r.status) as 'executed' | 'failed' | 'conflict',
      httpStatus: r.http_status != null ? Number(r.http_status) : undefined,
      summary: String(r.summary),
      before: parseJson(r.before_json),
      after: parseJson(r.after_json),
      error: r.error ? String(r.error) : undefined,
    }));
  }

  getWriteAuditById(id: number): WriteAuditRecord | null {
    const r = this.stmt(
      'get_write_audit_by_id',
      `SELECT id, timestamp, profile, tool, scope, method, path, status, http_status, summary, before_json, after_json, error
       FROM write_audit_log WHERE id = ?`
    ).get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    const parseJson = (v: unknown): unknown => {
      if (typeof v !== 'string' || !v) return undefined;
      try {
        return JSON.parse(v);
      } catch {
        return undefined;
      }
    };
    return {
      id: Number(r.id),
      timestamp: String(r.timestamp),
      profile: String(r.profile),
      tool: String(r.tool),
      scope: String(r.scope),
      method: String(r.method),
      path: String(r.path),
      status: String(r.status) as 'executed' | 'failed' | 'conflict',
      httpStatus: r.http_status != null ? Number(r.http_status) : undefined,
      summary: String(r.summary),
      before: parseJson(r.before_json),
      after: parseJson(r.after_json),
      error: r.error ? String(r.error) : undefined,
    };
  }

  getStats(): StoreStats {
    const now = Date.now();
    const row = this.stmt(
      'store_stats',
      `SELECT
        (SELECT COUNT(*) FROM kpi_snapshots) AS snapshots,
        (SELECT COUNT(*) FROM reconciliation_runs) AS runs,
        (SELECT COUNT(*) FROM vendor_mappings) AS mappings,
        (SELECT COUNT(*) FROM metadata_cache WHERE expires_at_ms >= ?) AS l2_cache,
        (SELECT COUNT(*) FROM write_audit_log) AS write_audits`
    ).get(now) as {
      snapshots: number;
      runs: number;
      mappings: number;
      l2_cache: number;
      write_audits: number;
    };
    return {
      dbPath: this.dbPath,
      snapshotCount: Number(row.snapshots),
      reconciliationRunCount: Number(row.runs),
      mappingCount: Number(row.mappings),
      l2CacheEntries: Number(row.l2_cache),
      writeAuditCount: Number(row.write_audits),
    };
  }

  close(): void {
    if (!this.closed) {
      if (this.db && this.dbPath !== ':memory:') {
        try {
          this.pruneExpiredCache();
          if (this.retentionDays && this.retentionDays > 0) {
            this.pruneByRetentionDays(this.retentionDays);
          }
        } catch {
          // Best-effort cleanup on shutdown
        }
      }
      this.closed = true;
      this.stmts.clear();
      if (this.db) {
        this.db.close();
        this.db = undefined;
      }
    }
  }
}

function mapSnapshotRow(r: Record<string, unknown>): KpiSnapshotRecord {
  return {
    id: Number(r.id),
    capturedAt: String(r.captured_at),
    dateKey: String(r.date_key),
    profile: String(r.profile),
    openTickets: Number(r.open_tickets),
    openNonAlertTickets: Number(r.open_non_alert_tickets),
    clientsWaiting: Number(r.clients_waiting),
    slaCompliancePct:
      r.sla_compliance_pct !== null && r.sla_compliance_pct !== undefined
        ? Number(r.sla_compliance_pct)
        : undefined,
    unpaidArTotal: Number(r.unpaid_ar_total),
    overdueArTotal: Number(r.overdue_ar_total),
    ar90Plus: Number(r.ar_90_plus),
    openPipelineTotal: Number(r.open_pipeline_total),
    weightedPipelineTotal: Number(r.weighted_pipeline_total),
    expiringMrr90d: Number(r.expiring_mrr_90d),
    activeProjects: Number(r.active_projects),
    hours7d: Number(r.hours_7d),
    billablePct7d:
      r.billable_pct_7d !== null && r.billable_pct_7d !== undefined
        ? Number(r.billable_pct_7d)
        : undefined,
  };
}
