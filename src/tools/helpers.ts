import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { attachPromptGuardIfSuspicious } from '../api/prompt-guard.js';
import { sanitizeUntrustedString } from '../api/prune.js';
import { redactSecrets } from '../config/credentials.js';

export const DASHBOARD_APP_URI = 'ui://connectwise/dashboard.html';

export const DASHBOARD_TOOL_META: Record<string, unknown> = {
  ui: {
    resourceUri: DASHBOARD_APP_URI,
  },
};

export const DASHBOARD_ENTRYPOINT_META: Record<string, unknown> = {
  ui: {
    resourceUri: DASHBOARD_APP_URI,
  },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'ConnectWise' },
      { type: 'global', title: 'ConnectWise' },
    ],
  },
};

export const APP_ONLY_TOOL_META: Record<string, unknown> = {
  ui: {
    visibility: ['app'],
  },
};

/**
 * Every tool in this server is strictly read-only.
 */
export const READ_ONLY_API_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const READ_ONLY_LOCAL_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/**
 * Used ONLY for tools that write local exports/reports or update local SQLite
 * snapshots/mappings on disk — ConnectWise PSA itself remains strictly read-only.
 */
export const LOCAL_WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

/**
 * Used ONLY for opt-in ConnectWise PSA write tools (`--enable-writes`).
 * Non-destructive (POST/PATCH only; zero DELETE), gated by dry-run + confirmToken.
 */
export const CONTROLLED_WRITE_API_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

const MAX_RESPONSE_CHARS = 180_000;
const MAX_STRUCTURED_CHARS = 900_000; // Keep safely under 1 MiB trajectory cap

export interface ToolResultOptions {
  includeStructuredContent?: boolean;
  /** Skip active prompt-injection scan (used only for trusted local metadata/schema tools). */
  skipPromptInjectionScan?: boolean;
}

export function jsonToolResult(
  payload: unknown,
  options: ToolResultOptions = {}
): CallToolResult {
  const guardedPayload = options.skipPromptInjectionScan
    ? payload
    : attachPromptGuardIfSuspicious(payload);

  // Compact JSON saves ~35-50% wire bytes & LLM context tokens vs pretty-printed JSON.
  // Final backstop strips any invisible Unicode Tag smuggling / BiDi overrides even if a tool skipped pruneResponseData.
  const fullJson = sanitizeUntrustedString(JSON.stringify(guardedPayload));
  let text = fullJson;
  if (text.length > MAX_RESPONSE_CHARS) {
    const truncated = text.slice(0, MAX_RESPONSE_CHARS);
    text =
      `${truncated}\n\n` +
      `[TRUNCATED: response exceeded ${MAX_RESPONSE_CHARS} characters. ` +
      `Use "fields" to select fewer columns, reduce "pageSize", or use cw_export_data to export large datasets to CSV/Markdown.]`;
  }

  const result: CallToolResult = {
    content: [{ type: 'text', text }],
  };

  if (
    options.includeStructuredContent &&
    guardedPayload !== null &&
    typeof guardedPayload === 'object' &&
    !Array.isArray(guardedPayload) &&
    fullJson.length <= MAX_STRUCTURED_CHARS
  ) {
    result.structuredContent = guardedPayload as Record<string, unknown>;
  }

  return result;
}

export function errorToolResult(err: unknown): CallToolResult {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = sanitizeUntrustedString(redactSecrets(rawMessage));
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
  };
}

export interface ProgressExtra {
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: 'notifications/progress';
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }) => Promise<void>;
}

export interface ProgressReporter {
  readonly enabled: boolean;
  report(progress: number, total?: number, message?: string): Promise<void>;
}

/**
 * Emits standard MCP `notifications/progress` updates when the client supplies a
 * `_meta.progressToken`. Safely degrades to a no-op otherwise and never throws.
 */
export function createProgressReporter(extra?: unknown): ProgressReporter {
  const rec = extra as ProgressExtra | undefined;
  const token = rec?._meta?.progressToken;
  const send = rec?.sendNotification;
  const enabled = (typeof token === 'string' || typeof token === 'number') && typeof send === 'function';

  return {
    enabled,
    async report(progress: number, total?: number, message?: string): Promise<void> {
      if (!enabled || token === undefined || !send) return;
      try {
        await send({
          method: 'notifications/progress',
          params: {
            progressToken: token,
            progress,
            ...(total !== undefined ? { total } : {}),
            ...(message ? { message } : {}),
          },
        });
      } catch {
        // Progress notifications are best-effort; never fail a read-only tool call
      }
    },
  };
}

export async function runSafeTool(
  fn: () => Promise<unknown> | unknown,
  options: ToolResultOptions = {}
): Promise<CallToolResult> {
  try {
    const result = await fn();
    return jsonToolResult(result, options);
  } catch (err) {
    return errorToolResult(err);
  }
}
