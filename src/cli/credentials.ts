#!/usr/bin/env node
/**
 * Interactive CLI for managing ConnectWise PSA credentials in macOS Keychain.
 *
 * Commands:
 *   npm run setup-credentials              # Interactive setup -> macOS Keychain
 *   npm run credentials -- status          # Show active credential source & masked values
 *   npm run credentials -- test            # Verify credentials with read-only GET /system/info
 *   npm run credentials -- clear           # Remove credentials from macOS Keychain
 *
 * Optional flag: --profile <name> (default: "default")
 */
import readline from 'node:readline';
import { ConnectWiseCatalog } from '../catalog/index.js';
import { ConnectWiseReadOnlyClient } from '../api/client.js';
import {
  inspectCredentialStatus,
  loadConfig,
  normalizeBaseUrl,
} from '../config/credentials.js';
import {
  deleteFromKeychain,
  describeCredentialVaultBackend,
  getCredentialVaultBackend,
  isNativeVaultSupported,
  readFromKeychain,
  writeToKeychain,
} from '../config/keychain.js';

function parseArgs(argv: string[]): { command: string; profile: string } {
  let command = 'status';
  let profile = process.env.CONNECTWISE_PROFILE?.trim() || 'default';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--profile' && argv[i + 1]) {
      profile = argv[++i]!;
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length);
    } else if (!arg.startsWith('-')) {
      command = arg;
    }
  }

  return { command, profile };
}

function promptLine(question: string, defaultValue?: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const suffix = defaultValue ? ` [${defaultValue}]` : '';
  return new Promise((resolve) => {
    rl.question(`${question}${suffix}: `, (answer) => {
      rl.close();
      const trimmed = answer.trim();
      resolve(trimmed || defaultValue || '');
    });
  });
}

function promptSecret(question: string, hasExisting: boolean): Promise<string> {
  return new Promise((resolve) => {
    const suffix = hasExisting ? ' [press Enter to keep existing]' : '';
    process.stdout.write(`${question}${suffix}: `);

    const stdin = process.stdin;
    if (!stdin.isTTY) {
      const rl = readline.createInterface({ input: stdin });
      rl.once('line', (line) => {
        rl.close();
        process.stdout.write('\n');
        resolve(line.trim());
      });
      return;
    }

    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          resolve(value.trim());
          return;
        }
        if (ch === '\u0003') {
          // Ctrl+C
          stdin.setRawMode(false);
          process.stdout.write('\nAborted.\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
        } else {
          value += ch;
          process.stdout.write('*');
        }
      }
    };

    stdin.on('data', onData);
  });
}

async function runSetup(profile: string): Promise<void> {
  const backend = getCredentialVaultBackend();
  const vaultName = describeCredentialVaultBackend(backend);

  if (!isNativeVaultSupported()) {
    console.error(
      'No native OS encrypted credential vault was detected on this machine.\n' +
        '  • macOS  : uses macOS Keychain automatically\n' +
        '  • Windows: uses Windows DPAPI (CurrentUser) automatically\n' +
        '  • Linux  : install `libsecret-tools` (`secret-tool`) with GNOME Keyring / KWallet, or set CONNECTWISE_* environment variables.'
    );
    process.exit(1);
  }

  console.log(`\nConnectWise PSA MCP — Secure Credential Setup (${vaultName}, profile: "${profile}")`);
  console.log('Tip: Create a dedicated ConnectWise API Member with a READ-ONLY Security Role.\n');

  let existing = null;
  try {
    existing = readFromKeychain(profile);
  } catch {
    existing = null;
  }

  const baseUrlInput = await promptLine(
    'ConnectWise Base URL (e.g. https://api-na.myconnectwise.net/v4_6_release/apis/3.0)',
    existing?.baseUrl ?? 'https://api-na.myconnectwise.net/v4_6_release/apis/3.0'
  );
  const baseUrl = normalizeBaseUrl(baseUrlInput);

  const companyId = await promptLine('ConnectWise Company ID', existing?.companyId);
  const publicKeyInput = await promptSecret('API Member Public Key', Boolean(existing?.publicKey));
  const publicKey = publicKeyInput || existing?.publicKey || '';
  const privateKeyInput = await promptSecret('API Member Private Key', Boolean(existing?.privateKey));
  const privateKey = privateKeyInput || existing?.privateKey || '';
  const clientIdInput = await promptSecret(
    'ConnectWise Developer Client ID (UUID)',
    Boolean(existing?.clientId)
  );
  const clientId = clientIdInput || existing?.clientId || '';

  if (!companyId || !publicKey || !privateKey || !clientId) {
    console.error('\nError: Base URL, Company ID, Public Key, Private Key, and Client ID are all required.');
    process.exit(1);
  }

  writeToKeychain(
    {
      baseUrl,
      companyId,
      publicKey,
      privateKey,
      clientId,
    },
    profile
  );

  console.log(`\nSaved credentials securely to ${vaultName} (service: "connectwise-mcp", profile: "${profile}").`);

  const shouldTest = await promptLine('Test connection now via read-only GET /system/info? (y/n)', 'y');
  if (shouldTest.toLowerCase().startsWith('y')) {
    await runTest(profile);
  }
}

function runStatus(profile: string): void {
  const status = inspectCredentialStatus({ profile });
  const vaultName = describeCredentialVaultBackend();
  console.log(`\nConnectWise MCP Credential Status (profile: "${status.profile}")`);
  console.log(`  OS Vault   : ${vaultName}`);
  console.log(`  Configured : ${status.configured ? 'YES' : 'NO'}`);
  console.log(`  Source     : ${status.source}`);
  if (status.masked.baseUrl) console.log(`  Base URL   : ${status.masked.baseUrl}`);
  if (status.masked.companyId) console.log(`  Company ID : ${status.masked.companyId}`);
  if (status.masked.publicKey) console.log(`  Public Key : ${status.masked.publicKey}`);
  if (status.masked.privateKey) console.log(`  Private Key: ${status.masked.privateKey}`);
  if (status.masked.clientId) console.log(`  Client ID  : ${status.masked.clientId}`);
  if (status.masked.apiVersion) console.log(`  API Version: ${status.masked.apiVersion}`);

  if (status.missingFields.length > 0) {
    console.log(`  Missing    : ${status.missingFields.join(', ')}`);
    console.log('\nRun "connectwise-mcp setup-credentials" to store credentials securely in your OS vault, or set CONNECTWISE_* environment variables.');
  }
  console.log('');
}

async function runTest(profile: string): Promise<void> {
  const catalog = ConnectWiseCatalog.loadDefault();
  const config = loadConfig({ profile, defaultApiVersion: catalog.apiVersion });
  const client = new ConnectWiseReadOnlyClient({
    catalog,
    configLoader: () => config,
  });

  console.log(`\nTesting read-only GET /system/info against ${config.baseUrl} (source: ${config.source})...`);
  const res = await client.get<Record<string, unknown>>({ path: '/system/info' });
  const version = typeof res.data?.version === 'string' ? res.data.version : 'unknown';
  const cloud = typeof res.data?.isCloud === 'boolean' ? res.data.isCloud : 'unknown';
  console.log(`Connection OK! ConnectWise Manage version: ${version} (cloud: ${cloud})\n`);
}

function runClear(profile: string): void {
  const vaultName = describeCredentialVaultBackend();
  const deleted = deleteFromKeychain(profile);
  if (deleted) {
    console.log(`Deleted ${vaultName} credentials for profile "${profile}".`);
  } else {
    console.log(`No ${vaultName} credentials found for profile "${profile}".`);
  }
}

async function main(): Promise<void> {
  const { command, profile } = parseArgs(process.argv.slice(2));

  switch (command) {
    case 'setup':
      await runSetup(profile);
      break;
    case 'status':
      runStatus(profile);
      break;
    case 'test':
      await runTest(profile);
      break;
    case 'clear':
    case 'delete':
      runClear(profile);
      break;
    default:
      console.log('Usage: npm run credentials -- <setup|status|test|clear> [--profile <name>]');
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(`\nError: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
