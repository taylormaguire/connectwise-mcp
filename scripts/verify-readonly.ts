#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcDir = path.join(rootDir, 'src');

// Files allowed to reference HTTP POST for non-ConnectWise local/notification transport ONLY:
const ALLOWED_NON_CW_POST_FILES = new Set([
  path.join('src', 'transport', 'http.ts'),
  path.join('src', 'cli', 'webhook.ts'),
]);

// Isolated opt-in write layer (strictly OFF by default; POST & PATCH ONLY; zero DELETE or PUT):
const ALLOWED_OPT_IN_WRITE_FILES = new Set([
  path.join('src', 'api', 'write-client.ts'),
  path.join('src', 'tools', 'writes.ts'),
]);

const MUTATING_METHOD_RE = /\bmethod\s*:\s*['"`](POST|PUT|PATCH|DELETE)['"`]/i;
const FORBIDDEN_CW_FETCH_RE = /\bfetch\s*\([^)]*method\s*:\s*['"`](POST|PUT|PATCH|DELETE)['"`]/i;

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'generated' || entry.name === 'node_modules') continue;
      out.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

const violations: string[] = [];
const tsFiles = walkTsFiles(srcDir);

for (const absPath of tsFiles) {
  const relPath = path.relative(rootDir, absPath);
  const content = fs.readFileSync(absPath, 'utf8');
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = MUTATING_METHOD_RE.exec(line) ?? FORBIDDEN_CW_FETCH_RE.exec(line);
    if (!match) continue;
    const method = match[1]?.toUpperCase() ?? 'UNKNOWN';

    // DELETE and PUT are permanently forbidden everywhere in the codebase
    if (method === 'DELETE' || method === 'PUT') {
      violations.push(`${relPath}:${i + 1} — permanently forbidden HTTP method "${method}": ${line.trim()}`);
      continue;
    }
    if (method === 'POST' && ALLOWED_NON_CW_POST_FILES.has(relPath)) {
      continue;
    }
    if ((method === 'POST' || method === 'PATCH') && ALLOWED_OPT_IN_WRITE_FILES.has(relPath)) {
      continue;
    }
    violations.push(`${relPath}:${i + 1} — forbidden mutating HTTP method "${method}" outside opt-in write layer: ${line.trim()}`);
  }
}

// 1. Verify src/api/client.ts remains 100% strictly GET-only with redirect: 'manual'
const clientSrc = fs.readFileSync(path.join(srcDir, 'api', 'client.ts'), 'utf8');
if (!clientSrc.includes("method: 'GET'")) {
  violations.push("src/api/client.ts — missing hardcoded `method: 'GET'` invariant.");
}
if (!clientSrc.includes("redirect: 'manual'")) {
  violations.push("src/api/client.ts — missing `redirect: 'manual'` SSRF/leak guard.");
}

// 2. Verify src/api/write-client.ts enforces allowlist, single-use confirmation, timingSafeEqual & redirect: 'manual'
const writeClientSrc = fs.readFileSync(path.join(srcDir, 'api', 'write-client.ts'), 'utf8');
for (const required of [
  'ALLOWED_WRITE_ROUTES',
  "redirect: 'manual'",
  'timingSafeEqual',
  'this.pendingPlans.delete(token)',
  'CONNECTWISE_WRITE_ALLOWED_HOSTS',
]) {
  if (!writeClientSrc.includes(required)) {
    violations.push(`src/api/write-client.ts — missing mandatory write safety guard "${required}".`);
  }
}
if (/\b(DELETE|PUT)\b/.test(writeClientSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''))) {
  violations.push('src/api/write-client.ts — non-comment reference to DELETE or PUT detected.');
}

// 3. Verify webhook sender explicitly refuses ConnectWise domains and sanitizes mentions/links
const webhookSrc = fs.readFileSync(path.join(srcDir, 'cli', 'webhook.ts'), 'utf8');
if (!webhookSrc.includes('myconnectwise.net') || !webhookSrc.includes('connectwise.com')) {
  violations.push('src/cli/webhook.ts — missing ConnectWise domain refusal guardrail.');
}
if (!webhookSrc.includes('sanitizeWebhookText') || !webhookSrc.includes('allowed_mentions')) {
  violations.push('src/cli/webhook.ts — missing webhook mention/link sanitization guardrail.');
}

// 3b. Verify Unicode/ASCII-smuggling sanitizer, ArtPrompt/prompt-injection guard & IPv6-mapped SSRF guard remain wired
const pruneSrc = fs.readFileSync(path.join(srcDir, 'api', 'prune.ts'), 'utf8');
const helpersSrc = fs.readFileSync(path.join(srcDir, 'tools', 'helpers.ts'), 'utf8');
const promptGuardSrc = fs.readFileSync(path.join(srcDir, 'api', 'prompt-guard.ts'), 'utf8');
const netSafeSrc = fs.readFileSync(path.join(srcDir, 'config', 'net-safe.ts'), 'utf8');
if (!pruneSrc.includes('stripHiddenUnicode') || !helpersSrc.includes('sanitizeUntrustedString')) {
  violations.push('src/api/prune.ts or src/tools/helpers.ts — missing invisible Unicode smuggling sanitizer.');
}
if (!promptGuardSrc.includes('hasAsciiArtSmugglingBanner') || !helpersSrc.includes('attachPromptGuardIfSuspicious')) {
  violations.push('src/api/prompt-guard.ts or src/tools/helpers.ts — missing active ArtPrompt / prompt-injection detector.');
}
if (!netSafeSrc.includes('parseIpv6Groups') || !webhookSrc.includes('isPrivateOrReservedIp')) {
  violations.push('src/config/net-safe.ts or src/cli/webhook.ts — missing IPv6-mapped SSRF classifier.');
}

// 4. Verify compiled catalog remains strictly GET-only
const catalogPath = path.join(srcDir, 'generated', 'catalog.json');
const catalogRaw = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as {
  endpoints?: Array<{ path?: string; method?: string }>;
};
const nonGet = (catalogRaw.endpoints ?? []).filter(
  (e) => (e.method ?? 'GET').toUpperCase() !== 'GET'
);
if (nonGet.length > 0) {
  violations.push(
    `src/generated/catalog.json — contains ${nonGet.length} non-GET endpoints (e.g. ${nonGet[0]?.method} ${nonGet[0]?.path}).`
  );
}

if (violations.length > 0) {
  console.error('SECURITY INVARIANT CHECK FAILED:');
  for (const v of violations) console.error(`  ✗ ${v}`);
  process.exit(1);
}

console.log(
  `✓ Read-only default & controlled opt-in write invariants verified across ${tsFiles.length} source files and ${catalogRaw.endpoints?.length ?? 0} GET-only catalog endpoints (0 DELETE/PUT routes).`
);
