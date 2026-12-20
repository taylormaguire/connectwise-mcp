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
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createConnectWiseMcpServer } from './tools/register.js';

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
}

function parseCliFlags(argv: string[]): CliFlags {
  const flags: CliFlags = {
    http: false,
    noAuth: false,
    enableWrites: false,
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
    }
  }

  return flags;
}

async function main(): Promise<void> {
  const flags = parseCliFlags(process.argv.slice(2));
  if (flags.profile) {
    process.env.CONNECTWISE_PROFILE = flags.profile;
  }

  if (flags.http) {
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
    });

    const shutdown = () => {
      void running.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  const { server, store } = createConnectWiseMcpServer({
    toolset: flags.toolset,
    enableWrites: flags.enableWrites,
    writeScopes: flags.writeScopes,
    writeProfile: flags.writeProfile,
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
  console.error(
    `[connectwise-mcp] Fatal startup error: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exit(1);
});
