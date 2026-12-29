import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ReadOnlyAuditLogger } from '../api/audit-log.js';
import { ConnectWiseReadOnlyClient } from '../api/client.js';
import { ConnectWiseWriteClient, parseWriteScopes } from '../api/write-client.js';
import { ConnectWiseCatalog } from '../catalog/index.js';
import { redactSecrets } from '../config/credentials.js';
import { isEphemeralMode, parseRetentionDays } from '../config/fs-safe.js';
import { LocalInsightsStore } from '../storage/snapshots.js';
import { createConnectWiseMcpServer } from '../tools/register.js';

export interface HttpServerOptions {
  host?: string;
  port?: number;
  endpointPath?: string;
  token?: string;
  noAuth?: boolean;
  toolset?: string;
  catalog?: ConnectWiseCatalog;
  client?: ConnectWiseReadOnlyClient;
  store?: LocalInsightsStore;
  allowedOrigins?: string[];
  quiet?: boolean;
  /** Opt-in controlled write mode (strictly false by default; requires Bearer auth). */
  enableWrites?: boolean;
  writeScopes?: string;
  writeProfile?: string;
  internalNotesOnly?: boolean;
  writeMinDelayMs?: number;
  maxWritesPerMinute?: number;
  maxWritesPerSession?: number;
  writeClient?: ConnectWiseWriteClient;
  /** Per-IP authenticated request rate limit on /mcp per 60s (default 120; 0 disables). */
  maxRequestsPerMinute?: number;
  /** Opt-in zero-disk ephemeral mode (strictly false by default). */
  ephemeral?: boolean;
  /** Opt-in rolling SQLite retention window in days (1..3650). */
  retentionDays?: number;
  /** Opt-in flag to disable persistent SQLite L2 metadata caching. */
  disableL2Cache?: boolean;
}

export interface RunningHttpMcpServer {
  url: string;
  healthUrl: string;
  host: string;
  port: number;
  authToken?: string;
  close: () => Promise<void>;
}

function isLoopbackHost(host: string): boolean {
  const h = host.trim().replace(/^\[|\]$/g, '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

/**
 * Length-independent constant-time comparison using SHA-256 digests so
 * differing token lengths cannot leak timing information.
 */
function constantTimeEquals(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function buildAllowedHosts(boundHost: string, actualPort: number): Set<string> {
  const allowed = new Set<string>();
  const norm = boundHost.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (isLoopbackHost(norm)) {
    allowed.add(`127.0.0.1:${actualPort}`);
    allowed.add(`localhost:${actualPort}`);
    allowed.add(`[::1]:${actualPort}`);
  } else if (norm === '0.0.0.0' || norm === '::') {
    allowed.add(`127.0.0.1:${actualPort}`);
    allowed.add(`localhost:${actualPort}`);
    allowed.add(`[::1]:${actualPort}`);
  } else {
    const formatted = norm.includes(':') ? `[${norm}]` : norm;
    allowed.add(`${formatted}:${actualPort}`);
  }
  return allowed;
}

function isHostAllowed(
  hostHeader: string | undefined,
  boundHost: string,
  allowedHosts: Set<string>
): boolean {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /[\s/\\@#?]/.test(trimmed)) return false;
  // Wildcard bind (0.0.0.0 / ::) requires Bearer auth; still validate strict hostname[:port] grammar
  const normBound = boundHost.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (normBound === '0.0.0.0' || normBound === '::') {
    return /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?$/.test(trimmed);
  }
  return allowedHosts.has(trimmed);
}

function isAllowedOrigin(
  origin: string | undefined,
  allowedHosts: Set<string>,
  extraAllowedOrigins: Set<string>
): boolean {
  if (!origin) return true; // Non-browser MCP clients omit Origin
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const normalizedOrigin = `${parsed.protocol}//${parsed.host.toLowerCase()}`;
    if (extraAllowedOrigins.has(normalizedOrigin)) return true;
    // Only allow exact scheme+host+port matching this bound server's allowlist
    return allowedHosts.has(parsed.host.toLowerCase());
  } catch {
    return false;
  }
}

export async function startHttpMcpServer(
  options: HttpServerOptions = {}
): Promise<RunningHttpMcpServer> {
  const host = options.host?.trim() || '127.0.0.1';
  const port = options.port ?? 3333;
  const endpointPath = (options.endpointPath?.trim() || '/mcp').replace(/\/+$/, '') || '/mcp';

  const writesEnabled =
    options.writeClient !== undefined ||
    options.enableWrites === true ||
    (options.enableWrites !== false &&
      process.env.CONNECTWISE_ENABLE_WRITES?.trim().toLowerCase() === 'true');

  if (writesEnabled && options.noAuth) {
    throw new Error(
      'Refusing --enable-writes with --no-auth in Streamable HTTP mode. Bearer authentication is mandatory when writes are enabled.'
    );
  }

  if (options.noAuth && !isLoopbackHost(host)) {
    throw new Error(
      `Refusing --no-auth on non-loopback host "${host}". Provide CONNECTWISE_HTTP_TOKEN (>= 24 chars).`
    );
  }

  let authToken: string | undefined;
  let generatedToken = false;
  if (!options.noAuth) {
    const configured = (options.token ?? process.env.CONNECTWISE_HTTP_TOKEN)?.trim();
    if (configured) {
      if (!isLoopbackHost(host) && configured.length < 24) {
        throw new Error(
          'Refusing weak HTTP Bearer token (< 24 characters) on non-loopback host.'
        );
      }
      authToken = configured;
    } else {
      authToken = crypto.randomBytes(24).toString('hex');
      generatedToken = true;
    }
  }

  const ephemeral =
    options.ephemeral === true || (options.ephemeral !== false && isEphemeralMode());
  const retentionDays =
    options.retentionDays !== undefined
      ? parseRetentionDays(options.retentionDays)
      : parseRetentionDays(process.env.CONNECTWISE_RETENTION_DAYS);
  const disableL2Cache =
    ephemeral ||
    options.disableL2Cache === true ||
    process.env.CONNECTWISE_DISABLE_L2_CACHE?.trim().toLowerCase() === 'true';

  const catalog = options.catalog ?? ConnectWiseCatalog.loadDefault();
  const ownsStore = !options.store;
  const sharedStore =
    options.store ??
    new LocalInsightsStore(ephemeral ? ':memory:' : undefined, { retentionDays });
  const sharedClient =
    options.client ??
    new ConnectWiseReadOnlyClient({
      catalog,
      auditLogger: ephemeral ? new ReadOnlyAuditLogger(undefined, { disabled: true }) : undefined,
      persistentStore: disableL2Cache ? undefined : sharedStore,
    });
  if (!disableL2Cache) {
    sharedClient.attachPersistentStore(sharedStore);
  }

  const sharedWriteClient = writesEnabled
    ? (options.writeClient ??
      new ConnectWiseWriteClient({
        scopes: parseWriteScopes(options.writeScopes ?? process.env.CONNECTWISE_WRITE_SCOPES),
        writeProfile: options.writeProfile ?? process.env.CONNECTWISE_WRITE_PROFILE,
        internalNotesOnly: options.internalNotesOnly,
        minConfirmDelayMs: options.writeMinDelayMs,
        maxWritesPerMinute: options.maxWritesPerMinute,
        maxWritesPerSession: options.maxWritesPerSession,
        defaultApiVersion: catalog.apiVersion,
        store: sharedStore,
      }))
    : undefined;

  // Validate toolset upfront so bad toolset fails fast at startup (reusing sharedStore!)
  const probe = createConnectWiseMcpServer({
    catalog,
    client: sharedClient,
    store: sharedStore,
    toolset: options.toolset,
    allowProfileSwitch: false,
    enableWrites: writesEnabled,
    ...(sharedWriteClient ? { writeClient: sharedWriteClient } : {}),
    ephemeral,
    retentionDays,
    disableL2Cache,
  });
  const toolCount = probe.registeredTools.length;
  await probe.server.close();

  const extraAllowedOrigins = new Set(
    (options.allowedOrigins ?? [])
      .map((o) => {
        try {
          const u = new URL(o.trim());
          return `${u.protocol}//${u.host.toLowerCase()}`;
        } catch {
          return '';
        }
      })
      .filter(Boolean)
  );

  // Lightweight per-IP brute-force protection for failed Bearer auth attempts
  const authFailures = new Map<string, { count: number; resetAt: number }>();
  const MAX_AUTH_FAILURES = 20;
  const AUTH_WINDOW_MS = 60_000;

  // Per-IP authenticated request rate limit on /mcp (guards against machine-speed scraping floods)
  const envHttpRpm = process.env.CONNECTWISE_HTTP_MAX_RPM
    ? Number.parseInt(process.env.CONNECTWISE_HTTP_MAX_RPM, 10)
    : NaN;
  const maxRequestsPerMinute =
    options.maxRequestsPerMinute !== undefined
      ? Math.max(0, Math.floor(options.maxRequestsPerMinute))
      : Number.isFinite(envHttpRpm) && envHttpRpm >= 0
        ? Math.floor(envHttpRpm)
        : 120;
  const ipRequestWindows = new Map<string, { count: number; resetAt: number }>();

  let activeStreams = 0;
  const MAX_CONCURRENT_REQUESTS = 50;
  const MAX_HTTP_BODY_BYTES = 1 * 1024 * 1024; // 1 MiB DoS cap on incoming MCP requests
  let allowedHosts = buildAllowedHosts(host, port);

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      // Defensive response headers on every reply
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('x-frame-options', 'DENY');
      res.setHeader('referrer-policy', 'no-referrer');
      res.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
      res.setHeader('cache-control', 'no-store');

      // 1. Validate Host header strictly against bound host/port (DNS rebinding guard)
      if (!isHostAllowed(req.headers.host, host, allowedHosts)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden host header' }));
        return;
      }

      // 2. Validate browser Origin header strictly (never trust Origin === Host!)
      if (!isAllowedOrigin(req.headers.origin, allowedHosts, extraAllowedOrigins)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden origin' }));
        return;
      }

      // 3. Parse request path safely against a fixed base (never trusts req.headers.host)
      let reqUrl: URL;
      try {
        reqUrl = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Malformed request URL' }));
        return;
      }

      // Minimal unauthenticated health check (no internal metadata disclosure)
      if (reqUrl.pathname === '/health' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            mode: writesEnabled ? 'controlled-write-opt-in' : 'read-only',
            transport: 'streamable-http',
          })
        );
        return;
      }

      if (reqUrl.pathname !== endpointPath) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `Not found. MCP endpoint is ${endpointPath}` }));
        return;
      }

      if (authToken) {
        const ip = req.socket.remoteAddress ?? 'unknown';
        const now = Date.now();
        const failState = authFailures.get(ip);
        if (failState && now < failState.resetAt && failState.count >= MAX_AUTH_FAILURES) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
          res.end(JSON.stringify({ error: 'Too many authentication failures. Retry later.' }));
          return;
        }

        const authHeader = req.headers.authorization ?? '';
        const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
        if (!match?.[1] || !constantTimeEquals(match[1], authToken)) {
          const nextCount = failState && now < failState.resetAt ? failState.count + 1 : 1;
          authFailures.set(ip, { count: nextCount, resetAt: now + AUTH_WINDOW_MS });
          if (authFailures.size > 1000) authFailures.clear();
          res.writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': 'Bearer realm="connectwise-mcp"',
          });
          res.end(JSON.stringify({ error: 'Unauthorized: valid Bearer token required' }));
          return;
        }
      }

      if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') {
        res.writeHead(405, { 'content-type': 'application/json', allow: 'GET, POST, DELETE' });
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }

      if (maxRequestsPerMinute > 0) {
        const ip = req.socket.remoteAddress ?? 'unknown';
        const now = Date.now();
        const cur = ipRequestWindows.get(ip);
        if (cur && now < cur.resetAt) {
          if (cur.count >= maxRequestsPerMinute) {
            const retrySec = Math.max(1, Math.ceil((cur.resetAt - now) / 1000));
            res.writeHead(429, {
              'content-type': 'application/json',
              'retry-after': String(retrySec),
            });
            res.end(
              JSON.stringify({
                error: `Rate limit exceeded (${maxRequestsPerMinute} requests/minute). Retry later.`,
              })
            );
            return;
          }
          cur.count += 1;
        } else {
          if (ipRequestWindows.size > 1000) ipRequestWindows.clear();
          ipRequestWindows.set(ip, { count: 1, resetAt: now + AUTH_WINDOW_MS });
        }
      }

      // Enforce 1 MiB request body cap (both Content-Length header and streaming chunk byte guard)
      const declaredLen = Number.parseInt(req.headers['content-length'] ?? '', 10);
      if (Number.isFinite(declaredLen) && declaredLen > MAX_HTTP_BODY_BYTES) {
        res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
        res.end(
          JSON.stringify({
            error: `Request body exceeds maximum allowed size (${MAX_HTTP_BODY_BYTES} bytes).`,
          })
        );
        req.resume();
        return;
      }

      let parsedPostBody: unknown = undefined;
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        let receivedBytes = 0;
        let tooLarge = false;
        await new Promise<void>((resolve, reject) => {
          req.on('data', (chunk: Buffer | string) => {
            const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
            receivedBytes += buf.length;
            if (receivedBytes > MAX_HTTP_BODY_BYTES) {
              tooLarge = true;
              req.destroy();
              resolve();
              return;
            }
            chunks.push(buf);
          });
          req.once('end', () => resolve());
          req.once('error', (e) => {
            if (tooLarge) resolve();
            else reject(e);
          });
        });

        if (tooLarge) {
          if (!res.headersSent) {
            res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
            res.end(
              JSON.stringify({
                error: `Request body exceeds maximum allowed size (${MAX_HTTP_BODY_BYTES} bytes).`,
              })
            );
          }
          return;
        }

        const rawBody = Buffer.concat(chunks).toString('utf8').trim();
        if (rawBody) {
          try {
            parsedPostBody = JSON.parse(rawBody);
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                error: { code: -32700, message: 'Parse error: Invalid JSON' },
                id: null,
              })
            );
            return;
          }
        }
      }

      if (activeStreams >= MAX_CONCURRENT_REQUESTS) {
        res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '2' });
        res.end(JSON.stringify({ error: 'Server busy: max concurrent requests exceeded' }));
        return;
      }

      activeStreams += 1;
      let cleanedUp = false;

      // Stateless Streamable HTTP transport per request, sharing catalog, client & single SQLite store
      const { server } = createConnectWiseMcpServer({
        catalog,
        client: sharedClient,
        store: sharedStore,
        toolset: options.toolset,
        allowProfileSwitch: false,
        enableWrites: writesEnabled,
        ...(sharedWriteClient ? { writeClient: sharedWriteClient } : {}),
        ephemeral,
        retentionDays,
        disableL2Cache,
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableDnsRebindingProtection: isLoopbackHost(host),
        ...(isLoopbackHost(host) ? { allowedHosts: [...allowedHosts] } : {}),
      });

      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        activeStreams = Math.max(0, activeStreams - 1);
        void transport.close().catch(() => {});
        void server.close().catch(() => {});
      };
      res.on('close', cleanup);
      res.on('finish', cleanup);

      await server.connect(transport);
      await transport.handleRequest(req, res, parsedPostBody);
    } catch (err) {
      if (!options.quiet) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        console.error(`[connectwise-mcp] HTTP request error: ${msg}`);
      }
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32603,
              message: 'Internal server error',
            },
            id: null,
          })
        );
      }
    }
  };

  const httpServer = http.createServer((req, res) => {
    void handleHttpRequest(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal server error' }));
      }
    });
  });

  // Guard against Slowloris / stalled connections
  httpServer.headersTimeout = 15_000;
  httpServer.requestTimeout = 60_000;
  httpServer.keepAliveTimeout = 15_000;

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.removeListener('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address() as AddressInfo;
  const actualPort = addr.port;
  allowedHosts = buildAllowedHosts(host, actualPort);
  const displayHost = host.includes(':') ? `[${host}]` : host;
  const url = `http://${displayHost}:${actualPort}${endpointPath}`;
  const healthUrl = `http://${displayHost}:${actualPort}/health`;

  if (!options.quiet) {
    const modeLabel = writesEnabled ? 'Controlled-write (opt-in)' : 'Read-only';
    console.error(`[connectwise-mcp] ${modeLabel} Streamable HTTP server listening on ${url}`);
    console.error(`[connectwise-mcp] Health endpoint: ${healthUrl} (tools: ${toolCount})`);
    if (!isLoopbackHost(host)) {
      console.error(
        '[connectwise-mcp] WARNING: Listening on a non-loopback address over plain HTTP. Place behind a TLS-terminating reverse proxy.'
      );
    }
    if (generatedToken && authToken) {
      console.error(`[connectwise-mcp] Generated ephemeral Bearer token: ${authToken}`);
      console.error(`[connectwise-mcp] Pass header: Authorization: Bearer ${authToken}`);
    } else if (!authToken) {
      console.error('[connectwise-mcp] WARNING: Running with --no-auth on loopback.');
    } else {
      console.error('[connectwise-mcp] Bearer token authentication enabled.');
    }
  }

  return {
    url,
    healthUrl,
    host,
    port: actualPort,
    authToken,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => {
          if (ownsStore) {
            try {
              sharedStore.close();
            } catch {
              // Ignore close errors during shutdown
            }
          }
          if (err) reject(err);
          else resolve();
        });
        httpServer.closeIdleConnections?.();
      }),
  };
}
