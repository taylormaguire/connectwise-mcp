import dns from 'node:dns/promises';
import net from 'node:net';

export interface WebhookAlertField {
  label: string;
  value: string;
}

export interface WebhookAnomalyItem {
  severity: 'critical' | 'warning' | 'info';
  metric: string;
  message: string;
}

export interface WebhookDigestPayload {
  title: string;
  subtitle: string;
  fields: WebhookAlertField[];
  anomalies?: WebhookAnomalyItem[];
  footer?: string;
}

export type WebhookProvider = 'slack' | 'teams' | 'discord' | 'generic';

const PRIVATE_HOST_NAMES = new Set(['localhost', 'localhost.localdomain', 'metadata.google.internal']);

function isPrivateIp(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
  const ver = net.isIP(clean);
  if (ver === 4) {
    const parts = clean.split('.').map((p) => Number.parseInt(p, 10));
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ver === 6) {
    if (clean === '::1' || clean === '::') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80')) return true;
    if (clean.startsWith('::ffff:')) {
      return isPrivateIp(clean.slice('::ffff:'.length));
    }
    return false;
  }
  return false;
}

/**
 * Strictly validates an outbound webhook URL for local CLI notification delivery.
 * Enforces HTTPS, rejects embedded credentials, rejects private/loopback/metadata IPs,
 * and refuses ConnectWise PSA hosts so webhooks can never write to ConnectWise.
 */
export function validateWebhookUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid webhook URL format.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Webhook URL must use HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL must not include embedded credentials.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    PRIVATE_HOST_NAMES.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateIp(host)
  ) {
    throw new Error(`Refusing webhook URL targeting private/loopback host "${host}".`);
  }
  if (host.includes('myconnectwise.net') || host.includes('connectwise.com')) {
    throw new Error('Refusing webhook URL targeting a ConnectWise domain (strictly read-only policy).');
  }
  return parsed;
}

export function detectWebhookProvider(url: URL): WebhookProvider {
  const host = url.hostname.toLowerCase();
  if (host === 'hooks.slack.com' || host.endsWith('.slack.com')) return 'slack';
  if (
    host.endsWith('.webhook.office.com') ||
    host.endsWith('.logic.azure.com') ||
    host.includes('powerplatform.com')
  ) {
    return 'teams';
  }
  if (host === 'discord.com' || host === 'discordapp.com' || host.endsWith('.discord.com')) {
    return 'discord';
  }
  return 'generic';
}

export function buildWebhookBody(
  provider: WebhookProvider,
  data: WebhookDigestPayload
): Record<string, unknown> {
  const anomalies = data.anomalies ?? [];
  const criticalCount = anomalies.filter((a) => a.severity === 'critical').length;
  const warningCount = anomalies.filter((a) => a.severity === 'warning').length;

  if (provider === 'slack') {
    const blocks: Array<Record<string, unknown>> = [
      {
        type: 'header',
        text: { type: 'plain_text', text: data.title.slice(0, 145), emoji: true },
      },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: data.subtitle }],
      },
      {
        type: 'section',
        fields: data.fields.slice(0, 10).map((f) => ({
          type: 'mrkdwn',
          text: `*${f.label}*\n${f.value}`,
        })),
      },
    ];
    if (anomalies.length > 0) {
      blocks.push({ type: 'divider' });
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text:
            `*Alerts (${criticalCount} critical, ${warningCount} warning)*\n` +
            anomalies
              .slice(0, 8)
              .map((a) => `• [${a.severity.toUpperCase()}] *${a.metric}*: ${a.message}`)
              .join('\n'),
        },
      });
    }
    if (data.footer) {
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: data.footer }] });
    }
    return { text: `${data.title} — ${data.subtitle}`, blocks };
  }

  if (provider === 'teams') {
    const body: Array<Record<string, unknown>> = [
      { type: 'TextBlock', size: 'Large', weight: 'Bolder', text: data.title, wrap: true },
      { type: 'TextBlock', isSubtle: true, spacing: 'None', text: data.subtitle, wrap: true },
      {
        type: 'FactSet',
        facts: data.fields.slice(0, 12).map((f) => ({ title: f.label, value: f.value })),
      },
    ];
    if (anomalies.length > 0) {
      body.push({
        type: 'TextBlock',
        weight: 'Bolder',
        color: criticalCount > 0 ? 'Attention' : 'Warning',
        text: `Anomalies (${criticalCount} critical, ${warningCount} warning)`,
        wrap: true,
      });
      for (const a of anomalies.slice(0, 8)) {
        body.push({
          type: 'TextBlock',
          spacing: 'Small',
          text: `[${a.severity.toUpperCase()}] ${a.metric}: ${a.message}`,
          wrap: true,
        });
      }
    }
    return {
      type: 'message',
      attachments: [
        {
          contentType: 'application/vnd.microsoft.card.adaptive',
          content: {
            $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
            type: 'AdaptiveCard',
            version: '1.4',
            body,
          },
        },
      ],
    };
  }

  if (provider === 'discord') {
    return {
      embeds: [
        {
          title: data.title,
          description: data.subtitle,
          color: criticalCount > 0 ? 0xdc2626 : warningCount > 0 ? 0xd97706 : 0x16a34a,
          fields: [
            ...data.fields.slice(0, 12).map((f) => ({
              name: f.label,
              value: f.value,
              inline: true,
            })),
            ...(anomalies.length > 0
              ? [
                  {
                    name: `Alerts (${criticalCount} critical, ${warningCount} warning)`,
                    value: anomalies
                      .slice(0, 6)
                      .map((a) => `**[${a.severity.toUpperCase()}]** ${a.metric}: ${a.message}`)
                      .join('\n')
                      .slice(0, 1000),
                    inline: false,
                  },
                ]
              : []),
          ],
          ...(data.footer ? { footer: { text: data.footer } } : {}),
        },
      ],
    };
  }

  return {
    source: 'connectwise-mcp-readonly',
    title: data.title,
    subtitle: data.subtitle,
    fields: data.fields,
    anomalies,
    footer: data.footer,
    sentAt: new Date().toISOString(),
  };
}

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

/**
 * Resolves a webhook hostname via DNS and verifies that EVERY resolved A/AAAA address
 * is publicly routable (blocks DNS-rebinding / nip.io / split-horizon private-IP SSRF).
 */
export async function assertPublicDnsHost(
  hostname: string,
  lookupImpl?: DnsLookupFn
): Promise<void> {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(clean)) {
    if (isPrivateIp(clean)) {
      throw new Error(`Refusing webhook IP "${clean}" (private/loopback/link-local address).`);
    }
    return;
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = lookupImpl
      ? await lookupImpl(clean)
      : await dns.lookup(clean, { all: true, verbatim: true });
  } catch {
    throw new Error(`Failed to resolve webhook hostname "${clean}" via DNS.`);
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`Webhook hostname "${clean}" resolved to zero DNS addresses.`);
  }

  for (const rec of addresses) {
    if (isPrivateIp(rec.address)) {
      throw new Error(
        `Refusing webhook host "${clean}": resolved to private/loopback/link-local IP "${rec.address}".`
      );
    }
  }
}

export async function sendDigestWebhook(
  rawUrl: string,
  data: WebhookDigestPayload,
  options?: { dryRun?: boolean; fetchImpl?: typeof fetch; lookupImpl?: DnsLookupFn }
): Promise<{
  provider: WebhookProvider;
  dryRun: boolean;
  status?: number;
  payload: Record<string, unknown>;
}> {
  const url = validateWebhookUrl(rawUrl);
  const provider = detectWebhookProvider(url);
  const payload = buildWebhookBody(provider, data);

  if (options?.dryRun) {
    return { provider, dryRun: true, payload };
  }

  await assertPublicDnsHost(url.hostname, options?.lookupImpl);

  const fetchFn = options?.fetchImpl ?? fetch;
  const res = await fetchFn(url.toString(), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'connectwise-mcp-digest/4.0' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  await res.body?.cancel().catch(() => {});
  if (!res.ok) {
    throw new Error(`Webhook delivery failed with HTTP ${res.status} (${provider}).`);
  }
  return { provider, dryRun: false, status: res.status, payload };
}
