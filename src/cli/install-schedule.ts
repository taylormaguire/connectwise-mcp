#!/usr/bin/env node
/**
 * Native macOS `launchd` LaunchAgent scheduler CLI for strictly read-only
 * ConnectWise PSA daily KPI snapshots and automated Slack/Teams digests.
 *
 * Usage:
 *   npm run install-schedule -- <install|uninstall|status> [job] [options]
 *
 * Jobs:
 *   snapshot          Daily KPI snapshot at 07:30 local time
 *   digest-morning    Weekday (Mon–Fri) 08:00 Morning Ops Digest (--save + optional webhook)
 *   digest-weekly     Monday 08:30 Weekly Executive Digest (--save + optional webhook)
 *
 * Options:
 *   --profile <name>             Keychain profile name (default: "default")
 *   --exclude-boards <a,b>       Comma-separated boards to exclude (e.g. "Alerts,Patching")
 *   --webhook-url <https://...>  Optional Slack/Teams/Discord HTTPS webhook URL
 *   --alerts-only                For snapshot: only deliver webhook when anomalies exist
 *   --hour <0-23>                Override schedule hour
 *   --minute <0-59>              Override schedule minute
 *   --dry-run                    Print generated launchd plist XML without writing/loading
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeSecureFileSync } from '../config/fs-safe.js';
import { validateProfileName } from '../config/keychain.js';
import { validateWebhookUrl } from './webhook.js';

export type ScheduleJobName = 'snapshot' | 'digest-morning' | 'digest-weekly';

export interface LaunchdJobSpec {
  job: ScheduleJobName;
  label: string;
  nodeBin: string;
  scriptPath: string;
  programArgs: string[];
  profile: string;
  webhookUrl?: string;
  hour: number;
  minute: number;
  weekdays?: number[]; // 1=Mon .. 5=Fri (launchd Weekday convention)
  logDir: string;
}

const LAUNCHCTL_BIN = '/bin/launchctl';
const VALID_JOBS = new Set<ScheduleJobName>(['snapshot', 'digest-morning', 'digest-weekly']);

function escXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function launchdLabelForJob(job: ScheduleJobName, profile = 'default'): string {
  const safeProfile = validateProfileName(profile);
  const suffix = safeProfile === 'default' ? '' : `.${safeProfile}`;
  return `com.connectwise-mcp.${job}${suffix}`;
}

export function buildLaunchdPlistXml(spec: LaunchdJobSpec): string {
  const argsXml = [spec.nodeBin, spec.scriptPath, ...spec.programArgs]
    .map((a) => `    <string>${escXml(a)}</string>`)
    .join('\n');

  const envEntries: Array<[string, string]> = [
    ['PATH', '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'],
    ['CONNECTWISE_PROFILE', spec.profile],
  ];
  if (spec.webhookUrl) {
    // Validate HTTPS + SSRF guard before embedding into user-only 0600 LaunchAgent plist
    validateWebhookUrl(spec.webhookUrl);
    envEntries.push(['CONNECTWISE_WEBHOOK_URL', spec.webhookUrl]);
  }
  const envXml = envEntries
    .map(([k, v]) => `    <key>${escXml(k)}</key>\n    <string>${escXml(v)}</string>`)
    .join('\n');

  const calendarXml =
    spec.weekdays && spec.weekdays.length > 0
      ? `  <key>StartCalendarInterval</key>\n  <array>\n${spec.weekdays
          .map(
            (wd) =>
              `    <dict>\n      <key>Weekday</key>\n      <integer>${wd}</integer>\n      <key>Hour</key>\n      <integer>${spec.hour}</integer>\n      <key>Minute</key>\n      <integer>${spec.minute}</integer>\n    </dict>`
          )
          .join('\n')}\n  </array>`
      : `  <key>StartCalendarInterval</key>\n  <dict>\n    <key>Hour</key>\n    <integer>${spec.hour}</integer>\n    <key>Minute</key>\n    <integer>${spec.minute}</integer>\n  </dict>`;

  const stdoutLog = path.join(spec.logDir, `${spec.label}.out.log`);
  const stderrLog = path.join(spec.logDir, `${spec.label}.err.log`);

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escXml(spec.label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
${calendarXml}
  <key>RunAtLoad</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${escXml(stdoutLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escXml(stderrLog)}</string>
</dict>
</plist>
`;
}

export function buildJobSpec(input: {
  job: ScheduleJobName;
  projectRoot: string;
  profile?: string;
  excludeBoards?: string[];
  webhookUrl?: string;
  alertsOnly?: boolean;
  hour?: number;
  minute?: number;
  homeDir?: string;
  nodeBin?: string;
}): LaunchdJobSpec {
  const safeProfile = validateProfileName(input.profile ?? 'default');
  if (input.webhookUrl) validateWebhookUrl(input.webhookUrl);

  const home = input.homeDir ?? os.homedir();
  const nodeBin =
    input.nodeBin ?? (fs.existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : process.execPath);
  const label = launchdLabelForJob(input.job, safeProfile);
  const logDir = path.join(home, '.connectwise-mcp', 'logs');

  const isSnap = input.job === 'snapshot';
  const scriptPath = path.join(input.projectRoot, 'dist', 'cli', isSnap ? 'snapshot.js' : 'digest.js');
  const programArgs: string[] = [];

  if (input.job === 'digest-morning') programArgs.push('--mode', 'morning', '--save');
  if (input.job === 'digest-weekly') programArgs.push('--mode', 'weekly', '--save');
  if (safeProfile !== 'default') programArgs.push('--profile', safeProfile);
  if (input.excludeBoards && input.excludeBoards.length > 0) {
    programArgs.push('--exclude-boards', input.excludeBoards.join(','));
  }
  if (isSnap && input.alertsOnly) programArgs.push('--alerts-only');

  const defaultTime =
    input.job === 'snapshot'
      ? { hour: 7, minute: 30, weekdays: undefined }
      : input.job === 'digest-morning'
        ? { hour: 8, minute: 0, weekdays: [1, 2, 3, 4, 5] }
        : { hour: 8, minute: 30, weekdays: [1] };

  const hour = input.hour !== undefined ? Math.min(23, Math.max(0, Math.floor(input.hour))) : defaultTime.hour;
  const minute =
    input.minute !== undefined ? Math.min(59, Math.max(0, Math.floor(input.minute))) : defaultTime.minute;

  return {
    job: input.job,
    label,
    nodeBin,
    scriptPath,
    programArgs,
    profile: safeProfile,
    webhookUrl: input.webhookUrl,
    hour,
    minute,
    weekdays: defaultTime.weekdays,
    logDir,
  };
}

function parseCliArgs(argv: string[]) {
  let action: 'install' | 'uninstall' | 'status' = 'status';
  let job: ScheduleJobName | undefined;
  let profile = 'default';
  let excludeBoards: string[] | undefined;
  let webhookUrl: string | undefined;
  let alertsOnly = false;
  let dryRun = false;
  let hour: number | undefined;
  let minute: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === 'install' || a === 'uninstall' || a === 'status') action = a;
    else if (VALID_JOBS.has(a as ScheduleJobName)) job = a as ScheduleJobName;
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--alerts-only') alertsOnly = true;
    else if (a === '--profile' && argv[i + 1]) profile = argv[++i]!;
    else if (a.startsWith('--profile=')) profile = a.slice('--profile='.length);
    else if (a === '--webhook-url' && argv[i + 1]) webhookUrl = argv[++i]!;
    else if (a.startsWith('--webhook-url=')) webhookUrl = a.slice('--webhook-url='.length);
    else if (a === '--exclude-boards' && argv[i + 1]) {
      excludeBoards = argv[++i]!.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a.startsWith('--exclude-boards=')) {
      excludeBoards = a.slice('--exclude-boards='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--hour' && argv[i + 1]) hour = Number.parseInt(argv[++i]!, 10);
    else if (a === '--minute' && argv[i + 1]) minute = Number.parseInt(argv[++i]!, 10);
  }
  return { action, job, profile, excludeBoards, webhookUrl, alertsOnly, dryRun, hour, minute };
}

function main(): void {
  if (process.platform !== 'darwin') {
    console.error('Native launchd scheduling is supported on macOS only. Use cron or systemd on Linux.');
    process.exit(1);
  }

  const args = parseCliArgs(process.argv.slice(2));
  const launchAgentsDir = path.join(os.homedir(), 'Library', 'LaunchAgents');

  if (args.action === 'status') {
    const files = fs.existsSync(launchAgentsDir)
      ? fs.readdirSync(launchAgentsDir).filter((f) => f.startsWith('com.connectwise-mcp.') && f.endsWith('.plist'))
      : [];
    if (files.length === 0) {
      console.log('No ConnectWise MCP LaunchAgents installed.');
      console.log('Install one with: npm run install-schedule -- install snapshot --exclude-boards "Alerts,Patching"');
      return;
    }
    console.log('Installed ConnectWise MCP LaunchAgents:');
    for (const f of files) {
      console.log(`  - ${path.join(launchAgentsDir, f)}`);
    }
    return;
  }

  if (!args.job) {
    console.error('Specify a job: snapshot | digest-morning | digest-weekly');
    process.exit(1);
  }

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const projectRoot = path.resolve(__dirname, '../..');
  const spec = buildJobSpec({
    job: args.job,
    projectRoot,
    profile: args.profile,
    excludeBoards: args.excludeBoards,
    webhookUrl: args.webhookUrl,
    alertsOnly: args.alertsOnly,
    hour: args.hour,
    minute: args.minute,
  });

  const plistPath = path.join(launchAgentsDir, `${spec.label}.plist`);

  if (args.action === 'uninstall') {
    if (args.dryRun) {
      console.log(`[DRY RUN] Would unload and remove ${plistPath}`);
      return;
    }
    try {
      execFileSync(LAUNCHCTL_BIN, ['unload', plistPath], { stdio: 'ignore' });
    } catch {
      // Ignore if not currently loaded
    }
    if (fs.existsSync(plistPath)) {
      fs.unlinkSync(plistPath);
      console.log(`Uninstalled LaunchAgent ${spec.label} (${plistPath}).`);
    } else {
      console.log(`LaunchAgent not found at ${plistPath}.`);
    }
    return;
  }

  if (!fs.existsSync(spec.scriptPath)) {
    console.error(`Compiled script not found at ${spec.scriptPath}. Run "npm run build" first.`);
    process.exit(1);
  }

  const xml = buildLaunchdPlistXml(spec);
  if (args.dryRun) {
    console.log(`[DRY RUN] Target LaunchAgent: ${plistPath}\n`);
    console.log(xml);
    return;
  }

  fs.mkdirSync(spec.logDir, { recursive: true, mode: 0o700 });
  writeSecureFileSync(plistPath, xml);
  try {
    execFileSync(LAUNCHCTL_BIN, ['unload', plistPath], { stdio: 'ignore' });
  } catch {
    // Not previously loaded
  }
  execFileSync(LAUNCHCTL_BIN, ['load', '-w', plistPath], { stdio: 'inherit' });
  console.log(`Installed & loaded LaunchAgent ${spec.label} -> ${plistPath}`);
  console.log(`Logs: ${spec.logDir}/${spec.label}.{out,err}.log`);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(`Schedule command failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
