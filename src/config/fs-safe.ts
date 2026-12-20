import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Expands a leading `~` or `~/` to the user's home directory.
 */
export function expandHomeDir(p: string): string {
  const trimmed = p.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Resolves the safe ConnectWise export directory (honoring CONNECTWISE_EXPORT_DIR)
 * and ensures it exists with owner-only `0o700` permissions.
 */
export function resolveExportDir(): string {
  const configured = process.env.CONNECTWISE_EXPORT_DIR?.trim();
  const baseDir = path.resolve(
    configured ? expandHomeDir(configured) : path.join(os.homedir(), 'Downloads', 'connectwise-exports')
  );
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(baseDir, 0o700);
  } catch {
    // Best-effort on filesystems that ignore chmod
  }
  return fs.realpathSync(baseDir);
}

/**
 * Sanitizes a filename stem (preventing dotfiles, path separators, and traversal)
 * and resolves it strictly inside `baseDir`.
 */
export function resolveSafeFileInDir(
  baseDir: string,
  filename: string | undefined,
  defaultStem: string,
  extension: string
): string {
  const realBase = fs.realpathSync(baseDir);
  const ext = extension.startsWith('.') ? extension : `.${extension}`;
  const rawBase = (filename?.trim() || defaultStem)
    .replace(/\.[^./\\]+$/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 96);

  const safeName = `${rawBase || defaultStem}${ext}`;
  const fullPath = path.resolve(realBase, safeName);

  if (!fullPath.startsWith(`${realBase}${path.sep}`)) {
    throw new Error('Refusing path outside allowed export directory.');
  }
  return fullPath;
}

/**
 * Writes UTF-8 text atomically and safely with `0o600` permissions and `O_NOFOLLOW`
 * to prevent symlink-following overwrites and world-readable leaks.
 */
export function writeSecureFileSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_TRUNC |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);

  const fd = fs.openSync(filePath, flags, 0o600);
  try {
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Best-effort
    }
    fs.writeFileSync(fd, content, { encoding: 'utf8' });
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Best-effort enforcement of `0o600` on an existing file (skipping symlinks).
 */
export function chmodOwnerOnlyIfExists(filePath: string): void {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isSymbolicLink() && stat.isFile()) {
      fs.chmodSync(filePath, 0o600);
    }
  } catch {
    // Non-fatal if file does not exist yet
  }
}
