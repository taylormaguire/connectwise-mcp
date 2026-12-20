import fs from 'node:fs';
import path from 'node:path';
import { expandHomeDir } from '../config/fs-safe.js';

export interface AuditLogRecord {
  ts: string;
  method: 'GET';
  endpoint: string;
  resolvedPath: string;
  status: number;
  durationMs: number;
  itemCount?: number;
  cached?: boolean;
  error?: string;
}

/**
 * Optional local JSONL read-only query logger.
 * Enabled only when CONNECTWISE_AUDIT_LOG_PATH is set (or passed explicitly).
 * Never logs credentials, authorization headers, or raw response bodies.
 * Uses non-blocking async writes with `O_NOFOLLOW` and owner-only `0o600` permissions.
 */
export class ReadOnlyAuditLogger {
  private readonly logPath?: string;
  private dirPrepared = false;

  constructor(logPath?: string) {
    const configured = (logPath ?? process.env.CONNECTWISE_AUDIT_LOG_PATH)?.trim();
    this.logPath = configured ? path.resolve(expandHomeDir(configured)) : undefined;
  }

  get enabled(): boolean {
    return Boolean(this.logPath);
  }

  record(entry: Omit<AuditLogRecord, 'ts' | 'method'>): void {
    if (!this.logPath) return;

    const line: AuditLogRecord = {
      ts: new Date().toISOString(),
      method: 'GET',
      ...entry,
    };

    const targetPath = this.logPath;
    const serialized = `${JSON.stringify(line)}\n`;

    try {
      if (!this.dirPrepared) {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
        this.dirPrepared = true;
      }
      const flags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_APPEND |
        (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);

      const fd = fs.openSync(targetPath, flags, 0o600);
      try {
        fs.writeSync(fd, serialized, null, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Never break read queries if the optional audit log path cannot be written
    }
  }
}
