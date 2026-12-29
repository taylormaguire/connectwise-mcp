import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectWiseReadOnlyClient } from '../api/client.js';
import { cwEquals, cwIn, cwLike, joinConditions } from '../api/conditions.js';
import { pruneResponseData } from '../api/prune.js';
import type { LocalInsightsStore, VendorMappingRecord } from '../storage/snapshots.js';
import {
  createProgressReporter,
  DASHBOARD_TOOL_META,
  LOCAL_WRITE_ANNOTATIONS,
  READ_ONLY_API_ANNOTATIONS,
  READ_ONLY_LOCAL_ANNOTATIONS,
  runSafeTool,
} from './helpers.js';

export interface VendorSubscriptionInput {
  companyName: string;
  companyId?: number;
  productName: string;
  vendorSku?: string;
  quantity: number;
  unitCost?: number;
  billingTerm?: string;
  status?: string;
  subscriptionId?: string;
}

export interface NormalizedCwAddition {
  companyId: number;
  companyName: string;
  agreementId: number;
  agreementName: string;
  agreementType?: string;
  additionId: number;
  productIdentifier: string;
  description: string;
  billedQuantity: number;
  unitPrice: number;
  unitCost: number;
  extPrice: number;
  extCost: number;
  billCustomer?: string;
}

export type ReconciliationStatus =
  | 'MATCHED'
  | 'UNDERBILLED'
  | 'OVERBILLED'
  | 'UNBILLED_IN_CW'
  | 'ORPHANED_IN_CW'
  | 'COST_DRIFT'
  | 'NEGATIVE_MARGIN';

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

const COMPANY_SUFFIX_RE =
  /\b(inc|incorporated|llc|l\.l\.c|ltd|limited|corp|corporation|co|company|pllc|lp|llp|pc|p\.c|holdings|group)\b/gi;

export function normalizeCompanyName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[.,&'"()/-]+/g, ' ')
    .replace(COMPANY_SUFFIX_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const PRODUCT_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'new',
  'commerce',
  'experience',
  'nce',
  'monthly',
  'annual',
  'yearly',
  'com',
  'commercial',
  'subscription',
  'license',
  'licenses',
  'seat',
  'seats',
  'user',
  'users',
  'per',
  'pack',
  'plan',
  'add',
  'on',
  'addon',
  'cloud',
]);

const PRODUCT_SYNONYMS = new Map<string, string[]>([
  ['m365', ['microsoft', '365']],
  ['ms365', ['microsoft', '365']],
  ['o365', ['office', '365']],
  ['gdap', ['microsoft', '365']],
  ['bus', ['business']],
  ['prem', ['premium']],
  ['std', ['standard']],
  ['bas', ['basic']],
  ['ent', ['enterprise']],
  ['exch', ['exchange']],
  ['def', ['defender']],
  ['pro', ['professional']],
  ['svr', ['server']],
  ['wkstn', ['workstation']],
  ['edr', ['endpoint', 'detection']],
  ['mdr', ['managed', 'detection']],
  ['itdr', ['identity', 'threat', 'detection']],
  ['s1', ['sentinelone']],
  ['bdr', ['backup']],
  ['bcdr', ['datto', 'backup']],
  ['cove', ['cove', 'backup']],
  ['rmm', ['endpoint', 'monitoring']],
  ['ninja', ['ninjaone', 'rmm']],
  ['automate', ['connectwise', 'rmm']],
]);

/** The dashboard's vendor list (RECON_VENDORS in ui/dashboard.ts) offers these names. */
export const VENDOR_ORPHAN_PRESETS: Record<string, string[]> = {
  m365_gdap: ['microsoft', '365', 'm365', 'o365', 'exchange', 'defender', 'intune', 'copilot', 'visio', 'azure', 'teams'],
  sentinelone: ['sentinelone', 'sentinel', 's1', 'edr', 'mdr', 'endpoint security', 'vigilance'],
  huntress: ['huntress', 'edr', 'mdr', 'itdr', 'siem', 'sat', 'security awareness'],
  datto_cove: ['datto', 'cove', 'backup', 'bdr', 'bcdr', 'siris', 'alto', 'saas protection', 'veeam', 'acronis', 'dropsuite'],
  rmm_endpoints: ['rmm', 'workstation', 'server', 'endpoint', 'managed', 'agent', 'ninja', 'automate', 'datto rmm'],
};

export function tokenizeProduct(raw: string): string[] {
  const cleaned = raw
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return [];

  const tokens: string[] = [];
  for (const part of cleaned.split(/\s+/)) {
    const expanded = PRODUCT_SYNONYMS.get(part);
    if (expanded) {
      tokens.push(...expanded);
    } else if (part.length >= 2 && !PRODUCT_STOPWORDS.has(part)) {
      tokens.push(part);
    }
  }
  return [...new Set(tokens)];
}

export function productSimilarity(aRaw: string, bRaw: string): number {
  const aNorm = aRaw.toLowerCase().replace(/[^a-z0-9]/g, '');
  const bNorm = bRaw.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!aNorm || !bNorm) return 0;
  if (aNorm === bNorm) return 1;

  const aTokens = tokenizeProduct(aRaw);
  const bTokens = tokenizeProduct(bRaw);
  if (aTokens.length === 0 || bTokens.length === 0) return 0;

  const bSet = new Set(bTokens);
  let shared = 0;
  for (const tok of aTokens) {
    if (bSet.has(tok)) shared += 1;
  }
  if (shared === 0) return 0;

  const union = new Set([...aTokens, ...bTokens]).size;
  const jaccard = shared / union;
  const containment = shared / Math.min(aTokens.length, bTokens.length);
  // Weighted blend favoring containment when CW uses concise product names (e.g. "M365 Bus Prem")
  return round2(jaccard * 0.55 + containment * 0.45);
}

/**
 * Parses a lightweight CSV (such as a Pax8 subscriptions or invoice export) into VendorSubscriptionInput[].
 * Supports headers like Company / Company Name, Product / Product Name, SKU / Product ID, Quantity / Qty, Price / Unit Cost, Term, Status.
 */
export function parseVendorCsv(csvText: string, maxRows = 1000): VendorSubscriptionInput[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];

  const parseRow = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const headers = parseRow(lines[0]!).map((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, ''));
  const idxOf = (candidates: string[]) =>
    headers.findIndex((h) => candidates.some((c) => h === c || h.includes(c)));

  const iCompany = idxOf([
    'companyname',
    'company',
    'customername',
    'customer',
    'clientname',
    'client',
    'tenantname',
    'tenant',
    'organizationname',
    'organization',
    'sitename',
    'account',
  ]);
  const iProduct = idxOf([
    'productname',
    'product',
    'subscriptionname',
    'offername',
    'skuname',
    'licensename',
    'producttype',
    'service',
    'item',
    'description',
  ]);
  const iSku = idxOf(['vendorsku', 'sku', 'productid', 'offerid', 'partnumber', 'code']);
  const iQty = idxOf([
    'quantity',
    'qty',
    'seats',
    'assignedlicenses',
    'purchasedunits',
    'endpointcount',
    'endpoints',
    'devices',
    'agents',
    'protecteddevices',
    'billablegb',
    'protectedgb',
    'usedgb',
    'count',
    'units',
  ]);
  const iCost = idxOf(['unitcost', 'cost', 'partnerprice', 'wholesale', 'price', 'rate', 'unitprice']);
  const iTerm = idxOf(['billingterm', 'term', 'cycle']);
  const iStatus = idxOf(['status', 'state']);
  const iSubId = idxOf(['subscriptionid', 'subid', 'id']);

  if (iCompany < 0 || iProduct < 0 || iQty < 0) {
    throw new Error(
      'CSV must include Company, Product, and Quantity columns (e.g. Company Name, Product Name, Quantity, Unit Cost).'
    );
  }

  const items: VendorSubscriptionInput[] = [];
  for (const line of lines.slice(1)) {
    if (items.length >= maxRows) {
      throw new Error(
        `Vendor CSV exceeds maximum of ${maxRows} data rows per reconciliation call. Filter by company or split into batches.`
      );
    }
    const cols = parseRow(line);
    const companyName = cols[iCompany] ?? '';
    const productName = cols[iProduct] ?? '';
    const rawQty = (cols[iQty] ?? '').replace(/[^0-9.-]/g, '');
    const quantity = Number.parseFloat(rawQty);
    if (!companyName || !productName || !Number.isFinite(quantity)) continue;

    const rawCost = iCost >= 0 ? (cols[iCost] ?? '').replace(/[^0-9.-]/g, '') : '';
    const unitCost = rawCost ? Number.parseFloat(rawCost) : undefined;

    items.push({
      companyName,
      productName,
      vendorSku: iSku >= 0 && cols[iSku] ? cols[iSku] : undefined,
      quantity,
      unitCost: unitCost !== undefined && Number.isFinite(unitCost) ? unitCost : undefined,
      billingTerm: iTerm >= 0 && cols[iTerm] ? cols[iTerm] : undefined,
      status: iStatus >= 0 && cols[iStatus] ? cols[iStatus] : undefined,
      subscriptionId: iSubId >= 0 && cols[iSubId] ? cols[iSubId] : undefined,
    });
  }
  return items;
}

interface GroupedCwProduct {
  key: string;
  productIdentifier: string;
  description: string;
  agreementId: number;
  agreementName: string;
  additionIds: number[];
  totalQuantity: number;
  unitPrice: number;
  unitCost: number;
  extPrice: number;
  extCost: number;
}

function groupCompanyAdditions(additions: NormalizedCwAddition[]): GroupedCwProduct[] {
  const byKey = new Map<string, GroupedCwProduct>();
  for (const add of additions) {
    // Only billable/active lines (exclude explicitly "No" / DoNotBill if zero price & marked DoNotBill? Keep all active non-cancelled so we see bundled lines too)
    const key = (add.productIdentifier || add.description).trim().toLowerCase();
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        key,
        productIdentifier: add.productIdentifier,
        description: add.description,
        agreementId: add.agreementId,
        agreementName: add.agreementName,
        additionIds: [add.additionId],
        totalQuantity: add.billedQuantity,
        unitPrice: add.unitPrice,
        unitCost: add.unitCost,
        extPrice: add.extPrice,
        extCost: add.extCost,
      });
    } else {
      existing.additionIds.push(add.additionId);
      existing.totalQuantity = round2(existing.totalQuantity + add.billedQuantity);
      existing.extPrice = round2(existing.extPrice + add.extPrice);
      existing.extCost = round2(existing.extCost + add.extCost);
      if (existing.totalQuantity > 0) {
        existing.unitPrice = round2(existing.extPrice / existing.totalQuantity);
        existing.unitCost = round2(existing.extCost / existing.totalQuantity);
      }
    }
  }
  return [...byKey.values()];
}

function matchVendorToCwGroup(
  item: VendorSubscriptionInput,
  groups: GroupedCwProduct[],
  productMappings: Map<string, string>
): {
  group?: GroupedCwProduct;
  method: 'saved_map' | 'sku' | 'exact_name' | 'fuzzy' | 'unmatched';
  confidence: number;
} {
  if (groups.length === 0) return { method: 'unmatched', confidence: 0 };

  // 1. Saved explicit mapping (by vendorSku or exact/normalized productName)
  const mappedTarget =
    (item.vendorSku ? productMappings.get(item.vendorSku.trim().toLowerCase()) : undefined) ??
    productMappings.get(item.productName.trim().toLowerCase());
  if (mappedTarget) {
    const targetLow = mappedTarget.trim().toLowerCase();
    const exact = groups.find(
      (g) =>
        g.productIdentifier.toLowerCase() === targetLow ||
        g.description.toLowerCase() === targetLow ||
        g.productIdentifier.toLowerCase().includes(targetLow) ||
        g.description.toLowerCase().includes(targetLow)
    );
    if (exact) {
      return { group: exact, method: 'saved_map', confidence: 1.0 };
    }
  }

  // 2. Exact SKU / productIdentifier match
  if (item.vendorSku) {
    const skuLow = item.vendorSku.trim().toLowerCase();
    const skuHit = groups.find(
      (g) =>
        g.productIdentifier.toLowerCase() === skuLow ||
        g.description.toLowerCase().includes(skuLow)
    );
    if (skuHit) {
      return { group: skuHit, method: 'sku', confidence: 0.98 };
    }
  }

  // 3. Exact normalized name or identifier match
  const itemClean = item.productName.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const g of groups) {
    const idClean = g.productIdentifier.toLowerCase().replace(/[^a-z0-9]/g, '');
    const descClean = g.description.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (itemClean && (itemClean === idClean || itemClean === descClean)) {
      return { group: g, method: 'exact_name', confidence: 0.95 };
    }
  }

  // 4. Token-overlap fuzzy matching across both productIdentifier and description
  let best: { group: GroupedCwProduct; score: number } | undefined;
  for (const g of groups) {
    const score = Math.max(
      productSimilarity(item.productName, g.description),
      productSimilarity(item.productName, g.productIdentifier),
      productSimilarity(item.productName, `${g.productIdentifier} ${g.description}`)
    );
    if (score >= 0.55 && (!best || score > best.score)) {
      best = { group: g, score };
    }
  }
  if (best) {
    return { group: best.group, method: 'fuzzy', confidence: best.score };
  }

  return { method: 'unmatched', confidence: 0 };
}

const VendorItemSchema = z.object({
  companyName: z.string().min(1).describe('Client/company name in Pax8 or vendor portal.'),
  companyId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Optional exact ConnectWise company ID if already known.'),
  productName: z.string().min(1).describe('Vendor product/subscription name (e.g. "Microsoft 365 Business Premium").'),
  vendorSku: z.string().optional().describe('Optional Pax8 SKU or product ID.'),
  quantity: z.number().min(0).describe('Active/billed seat count from Pax8 or vendor.'),
  unitCost: z.number().min(0).optional().describe('Monthly partner unit cost per seat from Pax8/vendor.'),
  billingTerm: z.string().optional().describe('e.g. "Monthly", "Annual".'),
  status: z.string().optional().describe('e.g. "Active", "Cancelled", "Trial".'),
  subscriptionId: z.string().optional().describe('Vendor subscription or invoice line ID for traceability.'),
});

export function registerReconciliationTools(
  server: McpServer,
  client: ConnectWiseReadOnlyClient,
  store: LocalInsightsStore
): void {
  // 1. Deterministic Pax8 / Vendor <-> ConnectWise License & Billing Reconciliation
  server.registerTool(
    'cw_reconcile_subscriptions',
    {
      title: 'Pax8 / Vendor ↔ ConnectWise License & Billing Reconciliation',
      description:
        'Deterministically reconciles vendor subscriptions (e.g. from the Pax8 MCP server, M365, RMM, or CSV) ' +
        'against active ConnectWise Agreement Additions (/finance/agreements + /additions). Detects UNDERBILLED seats ' +
        '(revenue leakage), UNBILLED vendor subscriptions, OVERBILLED seats, ORPHANED ConnectWise additions, ' +
        'COST_DRIFT, and NEGATIVE_MARGIN. Omit vendorItems/vendorCsv to export a normalized ConnectWise recurring ' +
        'additions baseline ready to compare against Pax8 MCP. Strictly read-only against ConnectWise.',
      inputSchema: {
        vendor: z
          .string()
          .optional()
          .default('pax8')
          .describe('Source vendor label used for saved alias lookups & history (default "pax8").'),
        vendorItems: z
          .array(VendorItemSchema)
          .max(1000)
          .optional()
          .describe('Vendor subscription lines (e.g. gathered from Pax8 MCP list_subscriptions / list_invoices).'),
        vendorCsv: z
          .string()
          .max(250_000)
          .optional()
          .describe('Optional CSV text (max 250 KB / 1,000 rows) with Company, Product, Quantity, and optional Unit Cost columns.'),
        companyId: z.number().int().positive().optional().describe('Optional ConnectWise company ID filter.'),
        companyName: z.string().optional().describe('Optional ConnectWise company name filter.'),
        productSearch: z
          .string()
          .optional()
          .describe('Optional product/description substring filter when running in baseline mode (e.g. "Microsoft 365").'),
        productMap: z
          .record(z.string(), z.string())
          .optional()
          .describe('Optional inline vendor-product -> ConnectWise product identifier/description overrides.'),
        companyMap: z
          .record(z.string(), z.string())
          .optional()
          .describe('Optional inline vendor-company -> ConnectWise company name or ID overrides.'),
        costTolerance: z
          .number()
          .min(0)
          .max(100)
          .optional()
          .default(0.05)
          .describe('Per-unit cost difference threshold ($) before flagging COST_DRIFT (default 0.05).'),
        onlyActiveVendor: z
          .boolean()
          .optional()
          .default(true)
          .describe('Skip vendor items whose status contains cancel/delet/terminat/inact (default true).'),
        flagOrphanedCwAdditions: z
          .boolean()
          .optional()
          .default(true)
          .describe('Flag unmatched active ConnectWise additions that look like cloud/software subscriptions (default true).'),
        reconcileConfigurations: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            'Also compare vendor endpoint/agent counts per company against active ConnectWise Configurations (/company/configurations). Auto-enabled when vendor="rmm_endpoints".'
          ),
        orphanKeywords: z
          .array(z.string())
          .optional()
          .describe('Optional keywords identifying vendor-sourced CW additions for orphan checks (auto-tuned for pax8, m365_gdap, sentinelone, huntress, datto_cove, rmm_endpoints).'),
        includeMatched: z.boolean().optional().default(true),
        saveRunToHistory: z
          .boolean()
          .optional()
          .default(true)
          .describe('Save reconciliation KPI summary to local SQLite history (default true).'),
        maxAgreements: z
          .number()
          .int()
          .min(1)
          .max(150)
          .optional()
          .default(60)
          .describe('Max active agreements to scan in baseline-only mode (default 60).'),
      },
      annotations: READ_ONLY_API_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args, extra) =>
      runSafeTool(
        async () => {
          const progress = createProgressReporter(extra);
          const vendor = (args.vendor || 'pax8').trim().toLowerCase();
          const activeProfile = client.getActiveProfileInfo().profile;
          await progress.report(1, 4, `Loading ${vendor} mappings and normalizing vendor input...`);

          const parsedCsvItems = args.vendorCsv?.trim() ? parseVendorCsv(args.vendorCsv) : [];
          const combinedVendorItems: VendorSubscriptionInput[] = [
            ...(args.vendorItems ?? []),
            ...parsedCsvItems,
          ];
          if (combinedVendorItems.length > 1000) {
            throw new Error(
              `Too many vendor items (${combinedVendorItems.length}). Maximum 1,000 rows per reconciliation call — filter by company or split into batches.`
            );
          }

          // Load persisted local SQLite vendor mappings + merge inline overrides
          const storedMappings: VendorMappingRecord[] = store.listMappings({ vendor });
          const companyMappings = new Map<string, string>();
          const productMappings = new Map<string, string>();
          for (const m of storedMappings) {
            if (m.kind === 'company') companyMappings.set(m.vendorKey.toLowerCase(), m.cwValue);
            else productMappings.set(m.vendorKey.toLowerCase(), m.cwValue);
          }
          if (args.companyMap) {
            for (const [k, v] of Object.entries(args.companyMap)) {
              companyMappings.set(k.trim().toLowerCase(), v.trim());
            }
          }
          if (args.productMap) {
            for (const [k, v] of Object.entries(args.productMap)) {
              productMappings.set(k.trim().toLowerCase(), v.trim());
            }
          }

          const fetchAdditionsForAgreements = async (
            agreements: Array<Record<string, unknown>>
          ): Promise<NormalizedCwAddition[]> => {
            const out: NormalizedCwAddition[] = [];
            await Promise.all(
              agreements.map(async (ag) => {
                const agId = typeof ag.id === 'number' ? ag.id : undefined;
                if (agId === undefined) return;
                const compObj = ag.company as { id?: number; name?: string } | undefined;
                const agType = (ag.type as { name?: string } | undefined)?.name;
                try {
                  const addRes = await client.getAll<Record<string, unknown>>({
                    path: '/finance/agreements/{parentId}/additions',
                    pathParams: { parentId: agId },
                    conditions: 'cancelledDate=null',
                    fields:
                      'id,product,description,quantity,billedQuantity,unitPrice,unitCost,extPrice,extCost,billCustomer',
                    pageSize: 1000,
                    maxPages: 2,
                    cacheTtlMs: 60_000,
                  });
                  for (const item of addRes.data) {
                    const qty =
                      typeof item.billedQuantity === 'number'
                        ? item.billedQuantity
                        : num(item.quantity);
                    const prodObj = item.product as { identifier?: string; name?: string } | undefined;
                    out.push({
                      companyId: compObj?.id ?? 0,
                      companyName: compObj?.name ?? 'Unknown',
                      agreementId: agId,
                      agreementName: String(ag.name ?? `Agreement #${agId}`),
                      agreementType: agType,
                      additionId: num(item.id),
                      productIdentifier: prodObj?.identifier ?? '',
                      description: String(item.description ?? prodObj?.identifier ?? ''),
                      billedQuantity: round2(qty),
                      unitPrice: round2(num(item.unitPrice)),
                      unitCost: round2(num(item.unitCost)),
                      extPrice: round2(num(item.extPrice) || qty * num(item.unitPrice)),
                      extCost: round2(num(item.extCost) || qty * num(item.unitCost)),
                      billCustomer: typeof item.billCustomer === 'string' ? item.billCustomer : undefined,
                    });
                  }
                } catch {
                  // Ignore single agreement permission error and continue
                }
              })
            );
            return out;
          };

          // MODE A: Baseline Mode (no vendorItems passed -> return normalized CW additions ready to diff against Pax8 MCP)
          if (combinedVendorItems.length === 0) {
            const clauses: Array<string | undefined> = [cwEquals('cancelledFlag', false)];
            if (args.companyId !== undefined) clauses.push(cwEquals('company/id', args.companyId));
            if (args.companyName) clauses.push(cwLike('company/name', args.companyName));

            const agRes = await client.getAll<Record<string, unknown>>({
              path: '/finance/agreements',
              conditions: joinConditions(clauses),
              fields: 'id,name,company,type,startDate,endDate,noEndingDateFlag',
              orderBy: 'company/name asc',
              pageSize: Math.min(250, args.maxAgreements),
              maxPages: 1,
              maxItems: args.maxAgreements,
            });

            let additions = await fetchAdditionsForAgreements(agRes.data);
            if (args.productSearch?.trim()) {
              const q = args.productSearch.trim().toLowerCase();
              additions = additions.filter(
                (a) =>
                  a.productIdentifier.toLowerCase().includes(q) ||
                  a.description.toLowerCase().includes(q) ||
                  a.agreementName.toLowerCase().includes(q)
              );
            }

            const totalPrice = additions.reduce((s, a) => s + a.extPrice, 0);
            const totalCost = additions.reduce((s, a) => s + a.extCost, 0);
            const uniqueCompanies = new Set(additions.map((a) => a.companyId || a.companyName)).size;

            return pruneResponseData({
              _view: 'license_reconciliation',
              mode: 'baseline',
              vendor,
              capturedAt: new Date().toISOString(),
              savedMappingsCount: storedMappings.length,
              summary: {
                agreementsScanned: agRes.data.length,
                companiesWithAdditions: uniqueCompanies,
                activeAdditionsCount: additions.length,
                cwBaselineMonthlyPrice: round2(totalPrice),
                cwBaselineMonthlyCost: round2(totalCost),
                cwBaselineGrossMargin: round2(totalPrice - totalCost),
                truncated: agRes.pagination.truncated,
              },
              baselineAdditions: additions
                .sort((a, b) => b.extPrice - a.extPrice)
                .slice(0, 200),
              recentRuns: store.listReconciliationRuns({ profile: activeProfile, vendor, limit: 5 }),
              nextStepHint:
                'Pass Pax8 subscriptions (from Pax8 MCP list_subscriptions / list_invoices) in `vendorItems` or paste CSV in `vendorCsv` to run deterministic discrepancy & leakage reconciliation.',
            });
          }

          // MODE B: Full Deterministic Diff Reconciliation (Vendor Items vs ConnectWise Additions)
          const inactiveRe = /(cancel|delet|terminat|inact|suspend|void)/i;
          const activeVendorItems = args.onlyActiveVendor
            ? combinedVendorItems.filter((it) => !it.status || !inactiveRe.test(it.status))
            : combinedVendorItems;

          // Aggregate duplicate vendor rows per (company, product) in O(N) using nested Maps
          const groupedVendorByCompany = new Map<
            string,
            {
              rawCompanyName: string;
              explicitCompanyId?: number;
              itemsMap: Map<string, VendorSubscriptionInput>;
            }
          >();

          for (const it of activeVendorItems) {
            if (args.companyName) {
              const filterNorm = normalizeCompanyName(args.companyName);
              const itemNorm = normalizeCompanyName(it.companyName);
              if (!itemNorm.includes(filterNorm) && !filterNorm.includes(itemNorm)) continue;
            }
            const compKey = it.companyId
              ? `id:${it.companyId}`
              : `name:${normalizeCompanyName(it.companyName) || it.companyName.toLowerCase()}`;
            let entry = groupedVendorByCompany.get(compKey);
            if (!entry) {
              entry = {
                rawCompanyName: it.companyName,
                explicitCompanyId: it.companyId ?? args.companyId,
                itemsMap: new Map(),
              };
              groupedVendorByCompany.set(compKey, entry);
            }
            const prodKey = `${(it.vendorSku ?? '').toLowerCase()}|${it.productName.trim().toLowerCase()}`;
            const dup = entry.itemsMap.get(prodKey);
            if (dup) {
              dup.quantity = round2(dup.quantity + it.quantity);
            } else {
              entry.itemsMap.set(prodKey, { ...it });
            }
          }

          if (groupedVendorByCompany.size > 100) {
            throw new Error(
              `Too many distinct companies (${groupedVendorByCompany.size}) in one reconciliation call. Maximum 100 companies per run.`
            );
          }

          // Fetch ConnectWise active companies list (cached, up to 5,000 companies) with O(1) lookup indices
          const { value: cwCompanyIndex } = await client.getCached(
            'recon:companies:v2',
            async () => {
              const r = await client.getAll<Record<string, unknown>>({
                path: '/company/companies',
                conditions: 'deletedFlag=false',
                fields: 'id,identifier,name,status',
                pageSize: 1000,
                maxPages: 5,
                maxItems: 5000,
              });
              const list = r.data.map((c) => ({
                id: num(c.id),
                name: String(c.name ?? ''),
                identifier: String(c.identifier ?? ''),
                lower: String(c.name ?? '').toLowerCase(),
                norm: normalizeCompanyName(String(c.name ?? '')),
              }));
              const byId = new Map<number, (typeof list)[number]>();
              const byLower = new Map<string, (typeof list)[number]>();
              const byNorm = new Map<string, (typeof list)[number]>();
              for (const c of list) {
                byId.set(c.id, c);
                if (c.lower) byLower.set(c.lower, c);
                if (c.norm && !byNorm.has(c.norm)) byNorm.set(c.norm, c);
              }
              return { list, byId, byLower, byNorm };
            },
            { ttlMs: 300_000 }
          );

          const resolveCwCompany = (
            rawName: string,
            explicitId?: number
          ): { id: number; name: string } | undefined => {
            if (explicitId !== undefined) {
              const hit = cwCompanyIndex.byId.get(explicitId);
              return hit ? { id: hit.id, name: hit.name } : { id: explicitId, name: rawName };
            }
            const mapped = companyMappings.get(rawName.trim().toLowerCase());
            if (mapped) {
              if (/^\d+$/.test(mapped)) {
                const byId = cwCompanyIndex.byId.get(Number.parseInt(mapped, 10));
                if (byId) return { id: byId.id, name: byId.name };
              }
              const byMap =
                cwCompanyIndex.byLower.get(mapped.toLowerCase()) ??
                cwCompanyIndex.byNorm.get(normalizeCompanyName(mapped));
              if (byMap) return { id: byMap.id, name: byMap.name };
            }

            const lower = rawName.trim().toLowerCase();
            const targetNorm = normalizeCompanyName(rawName);
            const exact =
              cwCompanyIndex.byLower.get(lower) ??
              (targetNorm ? cwCompanyIndex.byNorm.get(targetNorm) : undefined);
            if (exact) return { id: exact.id, name: exact.name };

            if (!targetNorm) return undefined;
            const contains = cwCompanyIndex.list.filter(
              (c) => c.norm.length >= 3 && (c.norm.includes(targetNorm) || targetNorm.includes(c.norm))
            );
            if (contains.length === 1) {
              return { id: contains[0]!.id, name: contains[0]!.name };
            }
            return undefined;
          };

          const discrepancies: Array<Record<string, unknown>> = [];
          const matched: Array<Record<string, unknown>> = [];
          const unmatchedCompanies: Array<Record<string, unknown>> = [];

          let matchedCount = 0;
          let underbilledCount = 0;
          let unbilledCount = 0;
          let overbilledCount = 0;
          let orphanedCwCount = 0;
          let costDriftCount = 0;
          let negativeMarginCount = 0;
          let monthlyRevenueLeakage = 0;
          let monthlyUnrecoveredCost = 0;
          let monthlyOverbilledAmount = 0;

          const defaultOrphanKeywords = (
            args.orphanKeywords && args.orphanKeywords.length > 0
              ? args.orphanKeywords
              : VENDOR_ORPHAN_PRESETS[vendor] ?? [
                  'microsoft',
                  'm365',
                  'ms365',
                  'office 365',
                  'o365',
                  'exchange',
                  'defender',
                  'intune',
                  'azure',
                  'copilot',
                  'visio',
                  'project plan',
                  'pax8',
                  'bitdefender',
                  'sentinelone',
                  'huntress',
                  'proofpoint',
                  'acronis',
                  'dropsuite',
                  'veeam',
                  'datto',
                  'cove',
                  'duo',
                  'okta',
                  'adobe',
                  'keeper',
                  '1password',
                  'cloud',
                  'license',
                ]
          ).map((k) => k.toLowerCase());

          await progress.report(2, 4, 'Resolving ConnectWise companies and bulk-fetching active agreements...');

          // Resolve all vendor companies first, then bulk-fetch their active agreements in chunks of 40 (eliminates N+1!)
          const resolvedBuckets = [...groupedVendorByCompany.values()].map((b) => ({
            rawCompanyName: b.rawCompanyName,
            items: [...b.itemsMap.values()],
            cwComp: resolveCwCompany(b.rawCompanyName, b.explicitCompanyId),
          }));

          const matchedCompanyIds = [
            ...new Set(
              resolvedBuckets
                .map((b) => b.cwComp?.id)
                .filter((id): id is number => typeof id === 'number' && id > 0)
            ),
          ];

          const agreementsByCompanyId = new Map<number, Array<Record<string, unknown>>>();
          const CHUNK = 40;
          const agChunks: number[][] = [];
          for (let i = 0; i < matchedCompanyIds.length; i += CHUNK) {
            agChunks.push(matchedCompanyIds.slice(i, i + CHUNK));
          }
          await Promise.all(
            agChunks.map(async (ids) => {
              const agRes = await client.getAll<Record<string, unknown>>({
                path: '/finance/agreements',
                conditions: joinConditions([
                  ids.length === 1 ? cwEquals('company/id', ids[0]!) : cwIn('company/id', ids),
                  cwEquals('cancelledFlag', false),
                ]),
                fields: 'id,name,company,type',
                pageSize: 500,
                maxPages: 3,
              });
              for (const ag of agRes.data) {
                const cid = (ag.company as { id?: number } | undefined)?.id;
                if (typeof cid !== 'number') continue;
                const list = agreementsByCompanyId.get(cid);
                if (list) list.push(ag);
                else agreementsByCompanyId.set(cid, [ag]);
              }
            })
          );

          await progress.report(
            3,
            4,
            `Reconciling additions across ${resolvedBuckets.length} companies...`
          );

          // Optional RMM / Endpoint -> Active ConnectWise Configuration count cross-check
          const shouldReconcileConfigs =
            args.reconcileConfigurations || vendor === 'rmm_endpoints' || vendor === 'rmm';
          const cwConfigCountByCompany = new Map<number, number>();
          if (shouldReconcileConfigs && matchedCompanyIds.length > 0) {
            await Promise.all(
              agChunks.map(async (ids) => {
                try {
                  const cfgRes = await client.getAll<Record<string, unknown>>({
                    path: '/company/configurations',
                    conditions: joinConditions([
                      ids.length === 1 ? cwEquals('company/id', ids[0]!) : cwIn('company/id', ids),
                      cwEquals('activeFlag', true),
                    ]),
                    fields: 'id,company,type,activeFlag',
                    pageSize: 1000,
                    maxPages: 3,
                  });
                  for (const cfg of cfgRes.data) {
                    const cid = (cfg.company as { id?: number } | undefined)?.id;
                    if (typeof cid === 'number') {
                      cwConfigCountByCompany.set(cid, (cwConfigCountByCompany.get(cid) ?? 0) + 1);
                    }
                  }
                } catch {
                  // Ignore configuration permission errors cleanly
                }
              })
            );
          }

          // Process each vendor company in parallel (bounded by ConnectWise client's concurrency semaphore)
          await Promise.all(
            resolvedBuckets.map(async (bucket) => {
              const cwComp = bucket.cwComp;
              if (!cwComp) {
                unmatchedCompanies.push({
                  vendorCompanyName: bucket.rawCompanyName,
                  itemCount: bucket.items.length,
                  totalVendorSeats: round2(bucket.items.reduce((s, i) => s + i.quantity, 0)),
                  hint: `Use cw_manage_reconciliation_mappings (kind="company", vendorKey="${bucket.rawCompanyName}", cwValue="<CW Company Name or ID>") to link this client.`,
                });
                for (const item of bucket.items) {
                  unbilledCount += 1;
                  const costLeak = item.unitCost !== undefined ? item.quantity * item.unitCost : 0;
                  monthlyUnrecoveredCost += costLeak;
                  monthlyRevenueLeakage += costLeak;
                  discrepancies.push({
                    status: 'UNBILLED_IN_CW' as ReconciliationStatus,
                    companyName: bucket.rawCompanyName,
                    vendorProduct: item.productName,
                    vendorSku: item.vendorSku,
                    subscriptionId: item.subscriptionId,
                    matchMethod: 'unmatched',
                    matchConfidence: 0,
                    vendorQty: item.quantity,
                    cwQty: 0,
                    qtyDelta: round2(item.quantity),
                    vendorUnitCost: item.unitCost,
                    monthlyCostLeak: round2(costLeak),
                    monthlyLeakage: round2(costLeak),
                    reason: `Company "${bucket.rawCompanyName}" not matched in ConnectWise.`,
                  });
                }
                return;
              }

              const compAgreements = agreementsByCompanyId.get(cwComp.id) ?? [];
              const cwAdditions = await fetchAdditionsForAgreements(compAgreements);
              const cwGroups = groupCompanyAdditions(cwAdditions);
              const matchedCwKeys = new Set<string>();

              for (const item of bucket.items) {
                const m = matchVendorToCwGroup(item, cwGroups, productMappings);

                if (!m.group) {
                  unbilledCount += 1;
                  const costLeak = item.unitCost !== undefined ? item.quantity * item.unitCost : 0;
                  monthlyUnrecoveredCost += costLeak;
                  monthlyRevenueLeakage += costLeak;
                  discrepancies.push({
                    status: 'UNBILLED_IN_CW' as ReconciliationStatus,
                    companyName: bucket.rawCompanyName,
                    cwCompanyId: cwComp.id,
                    cwCompanyName: cwComp.name,
                    vendorProduct: item.productName,
                    vendorSku: item.vendorSku,
                    subscriptionId: item.subscriptionId,
                    matchMethod: 'unmatched',
                    matchConfidence: 0,
                    vendorQty: item.quantity,
                    cwQty: 0,
                    qtyDelta: round2(item.quantity),
                    vendorUnitCost: item.unitCost,
                    monthlyCostLeak: round2(costLeak),
                    monthlyLeakage: round2(costLeak),
                    reason: `Active ${vendor} subscription (${item.quantity} seats) has no matching active ConnectWise addition on ${compAgreements.length} active agreement(s).`,
                  });
                  continue;
                }

                const g = m.group;
                matchedCwKeys.add(g.key);
                const qtyDelta = round2(item.quantity - g.totalQuantity);
                const hasVendorCost = item.unitCost !== undefined;
                const costDiff = hasVendorCost ? round2(Math.abs(g.unitCost - item.unitCost!)) : 0;
                const hasCostDrift = hasVendorCost && costDiff > args.costTolerance;
                const hasNegativeMargin =
                  hasVendorCost && g.unitPrice > 0 && g.unitPrice < item.unitCost!;

                const baseRow = {
                  companyName: bucket.rawCompanyName,
                  cwCompanyId: cwComp.id,
                  cwCompanyName: cwComp.name,
                  agreementId: g.agreementId,
                  agreementName: g.agreementName,
                  vendorProduct: item.productName,
                  vendorSku: item.vendorSku,
                  subscriptionId: item.subscriptionId,
                  cwProductIdentifier: g.productIdentifier,
                  cwDescription: g.description,
                  matchMethod: m.method,
                  matchConfidence: m.confidence,
                  vendorQty: item.quantity,
                  cwQty: g.totalQuantity,
                  qtyDelta,
                  vendorUnitCost: item.unitCost,
                  cwUnitCost: g.unitCost,
                  cwUnitPrice: g.unitPrice,
                };

                if (qtyDelta > 0.001) {
                  underbilledCount += 1;
                  const unitRev = g.unitPrice > 0 ? g.unitPrice : item.unitCost ?? 0;
                  const leak = round2(qtyDelta * unitRev);
                  const costLeak = hasVendorCost ? round2(qtyDelta * item.unitCost!) : 0;
                  monthlyRevenueLeakage += leak;
                  monthlyUnrecoveredCost += costLeak;
                  discrepancies.push(
                    pruneResponseData({
                      ...baseRow,
                      status: 'UNDERBILLED' as ReconciliationStatus,
                      monthlyLeakage: leak,
                      monthlyCostLeak: costLeak,
                      reason: `${vendor} has ${item.quantity} seats vs ${g.totalQuantity} billed in CW (${qtyDelta} unbilled seat${qtyDelta === 1 ? '' : 's'}).`,
                    })
                  );
                } else if (qtyDelta < -0.001) {
                  overbilledCount += 1;
                  const excess = Math.abs(qtyDelta);
                  const overAmt = round2(excess * g.unitPrice);
                  monthlyOverbilledAmount += overAmt;
                  discrepancies.push(
                    pruneResponseData({
                      ...baseRow,
                      status: 'OVERBILLED' as ReconciliationStatus,
                      monthlyOverbill: overAmt,
                      reason: `CW is billing ${g.totalQuantity} seats vs ${item.quantity} active in ${vendor} (${excess} excess seat${excess === 1 ? '' : 's'}).`,
                    })
                  );
                } else if (hasNegativeMargin) {
                  negativeMarginCount += 1;
                  const loss = round2((item.unitCost! - g.unitPrice) * item.quantity);
                  monthlyRevenueLeakage += loss;
                  discrepancies.push(
                    pruneResponseData({
                      ...baseRow,
                      status: 'NEGATIVE_MARGIN' as ReconciliationStatus,
                      monthlyLeakage: loss,
                      reason: `CW unitPrice ($${g.unitPrice}) is below ${vendor} unitCost ($${item.unitCost}) — losing $${loss}/mo.`,
                    })
                  );
                } else if (hasCostDrift) {
                  costDriftCount += 1;
                  discrepancies.push(
                    pruneResponseData({
                      ...baseRow,
                      status: 'COST_DRIFT' as ReconciliationStatus,
                      monthlyCostDrift: round2((item.unitCost! - g.unitCost) * item.quantity),
                      reason: `Quantities match (${item.quantity}), but CW unitCost ($${g.unitCost}) differs from ${vendor} ($${item.unitCost}) by $${costDiff}/seat.`,
                    })
                  );
                } else {
                  matchedCount += 1;
                  if (args.includeMatched) {
                    matched.push(
                      pruneResponseData({
                        ...baseRow,
                        status: 'MATCHED' as ReconciliationStatus,
                      })
                    );
                  }
                }
              }

              // Check for ORPHANED active CW additions that look like cloud/vendor licenses not present in vendorItems
              if (args.flagOrphanedCwAdditions) {
                for (const g of cwGroups) {
                  if (matchedCwKeys.has(g.key) || g.totalQuantity <= 0) continue;
                  const haystack = `${g.productIdentifier} ${g.description}`.toLowerCase();
                  if (defaultOrphanKeywords.some((kw) => haystack.includes(kw))) {
                    orphanedCwCount += 1;
                    monthlyOverbilledAmount += g.extPrice;
                    discrepancies.push(
                      pruneResponseData({
                        status: 'ORPHANED_IN_CW' as ReconciliationStatus,
                        companyName: cwComp.name,
                        cwCompanyId: cwComp.id,
                        cwCompanyName: cwComp.name,
                        agreementId: g.agreementId,
                        agreementName: g.agreementName,
                        cwProductIdentifier: g.productIdentifier,
                        cwDescription: g.description,
                        matchMethod: 'unmatched',
                        matchConfidence: 0,
                        vendorQty: 0,
                        cwQty: g.totalQuantity,
                        qtyDelta: round2(-g.totalQuantity),
                        cwUnitCost: g.unitCost,
                        cwUnitPrice: g.unitPrice,
                        monthlyOverbill: g.extPrice,
                        reason: `Active ConnectWise license addition (${g.totalQuantity} seats @ $${g.unitPrice}) has no matching active ${vendor} subscription.`,
                      })
                    );
                  }
                }
              }
            })
          );

          discrepancies.sort(
            (a, b) =>
              (num(b.monthlyLeakage) || num(b.monthlyOverbill) || num(b.monthlyCostDrift)) -
                (num(a.monthlyLeakage) || num(a.monthlyOverbill) || num(a.monthlyCostDrift)) ||
              Math.abs(num(b.qtyDelta)) - Math.abs(num(a.qtyDelta))
          );

          const configurationAudit: Array<Record<string, unknown>> = [];
          if (shouldReconcileConfigs) {
            for (const bucket of resolvedBuckets) {
              if (!bucket.cwComp) continue;
              const vendorEndpoints = round2(bucket.items.reduce((s, i) => s + i.quantity, 0));
              const cwActiveConfigs = cwConfigCountByCompany.get(bucket.cwComp.id) ?? 0;
              const delta = round2(vendorEndpoints - cwActiveConfigs);
              configurationAudit.push({
                companyId: bucket.cwComp.id,
                companyName: bucket.cwComp.name,
                vendorEndpoints,
                cwActiveConfigs,
                delta,
                status:
                  delta === 0
                    ? 'MATCHED'
                    : delta > 0
                      ? 'MISSING_IN_CW_CONFIGS'
                      : 'STALE_CW_CONFIGS',
              });
            }
            configurationAudit.sort((a, b) => Math.abs(num(b.delta)) - Math.abs(num(a.delta)));
          }

          await progress.report(4, 4, 'Saving reconciliation summary and ranking discrepancies...');

          const capturedAt = new Date().toISOString();
          const summary = {
            vendorItemsEvaluated: activeVendorItems.length,
            companiesEvaluated: groupedVendorByCompany.size,
            companiesUnmatched: unmatchedCompanies.length,
            matchedCount,
            underbilledCount,
            unbilledCount,
            overbilledCount,
            orphanedCwCount,
            costDriftCount,
            negativeMarginCount,
            totalDiscrepancies: discrepancies.length,
            monthlyRevenueLeakage: round2(monthlyRevenueLeakage),
            annualizedRevenueLeakage: round2(monthlyRevenueLeakage * 12),
            monthlyUnrecoveredCost: round2(monthlyUnrecoveredCost),
            monthlyOverbilledAmount: round2(monthlyOverbilledAmount),
            ...(shouldReconcileConfigs
              ? {
                  configurationAuditCompanies: configurationAudit.length,
                  configurationDriftCount: configurationAudit.filter((c) => c.status !== 'MATCHED')
                    .length,
                }
              : {}),
          };

          const discrepancyDigest = discrepancies.slice(0, 60).map((d) => ({
            key: `${String(d.cwCompanyName ?? d.companyName ?? '')}::${String(d.vendorProduct ?? d.cwProductIdentifier ?? '')}::${String(d.status ?? '')}`,
            companyName: String(d.cwCompanyName ?? d.companyName ?? ''),
            product: String(d.vendorProduct ?? d.cwProductIdentifier ?? ''),
            status: String(d.status ?? ''),
            monthlyLeakage: num(d.monthlyLeakage),
            monthlyOverbill: num(d.monthlyOverbill),
          }));

          if (args.saveRunToHistory) {
            store.saveReconciliationRun({
              capturedAt,
              profile: activeProfile,
              vendor,
              companyScope: args.companyName ?? (args.companyId ? `company:${args.companyId}` : 'multi'),
              matchedCount,
              underbilledCount,
              overbilledCount,
              unbilledCount,
              orphanedCwCount,
              costDriftCount: costDriftCount + negativeMarginCount,
              monthlyLeakage: summary.monthlyRevenueLeakage,
              monthlyOverbill: summary.monthlyOverbilledAmount,
              summary: { ...summary, topDiscrepancies: discrepancyDigest },
            });
          }

          return pruneResponseData({
            _view: 'license_reconciliation',
            mode: 'diff',
            vendor,
            capturedAt,
            savedMappingsCount: storedMappings.length,
            summary,
            discrepancies: discrepancies.slice(0, 150),
            matched: matched.slice(0, 100),
            unmatchedCompanies,
            ...(shouldReconcileConfigs ? { configurationAudit } : {}),
            recentRuns: store.listReconciliationRuns({ profile: activeProfile, vendor, limit: 5 }),
          });
        },
        { includeStructuredContent: true }
      )
  );

  // 2. Reconciliation History & Leakage Recovery Trends (SQLite local store, zero CW API calls)
  server.registerTool(
    'cw_reconciliation_history',
    {
      title: 'License Reconciliation History & Leakage Recovery Trends',
      description:
        'Reads saved reconciliation runs from the local SQLite store to track monthly revenue leakage ' +
        'recovered over time, run-over-run discrepancy deltas, and newly drifted vs. resolved client items.',
      inputSchema: {
        vendor: z
          .string()
          .optional()
          .describe('Optional vendor filter (e.g. "pax8", "m365_gdap", "sentinelone", "rmm_endpoints"). Omit for all vendors.'),
        limit: z.number().int().min(2).max(50).optional().default(20),
      },
      annotations: READ_ONLY_LOCAL_ANNOTATIONS,
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) =>
      runSafeTool(
        () => {
          const activeProfile = client.getActiveProfileInfo().profile;
          const runsDesc = store.listReconciliationRuns({
            profile: activeProfile,
            vendor: args.vendor?.trim() || undefined,
            limit: args.limit,
            includeSummary: true,
          });
          const chronological = [...runsDesc].reverse();
          const latest = runsDesc[0];
          const previous = runsDesc[1];
          const earliest = chronological[0];

          const latestLeakage = latest?.monthlyLeakage ?? 0;
          const previousLeakage = previous?.monthlyLeakage;
          const earliestLeakage = earliest?.monthlyLeakage ?? 0;
          const monthlyRecoveredSinceFirst = round2(earliestLeakage - latestLeakage);
          const deltaVsPrevious =
            previousLeakage !== undefined ? round2(latestLeakage - previousLeakage) : undefined;

          type DigestRow = {
            key: string;
            companyName: string;
            product: string;
            status: string;
            monthlyLeakage: number;
            monthlyOverbill: number;
          };
          const extractDigest = (run?: typeof latest): DigestRow[] => {
            const arr = run?.summary?.topDiscrepancies;
            return Array.isArray(arr) ? (arr as DigestRow[]) : [];
          };

          const latestItems = extractDigest(latest);
          const prevItems = extractDigest(previous);
          const prevKeys = new Set(prevItems.map((i) => i.key));
          const latestKeys = new Set(latestItems.map((i) => i.key));

          const newlyDrifted = previous ? latestItems.filter((i) => !prevKeys.has(i.key)) : [];
          const resolvedSincePrevious = previous
            ? prevItems.filter((i) => !latestKeys.has(i.key))
            : [];

          return {
            _view: 'reconciliation_history',
            profile: activeProfile,
            vendorFilter: args.vendor ?? 'all',
            summary: {
              totalRuns: chronological.length,
              latestCapturedAt: latest?.capturedAt ?? null,
              latestMonthlyLeakage: round2(latestLeakage),
              latestMonthlyOverbill: round2(latest?.monthlyOverbill ?? 0),
              earliestMonthlyLeakage: round2(earliestLeakage),
              monthlyLeakageRecovered: monthlyRecoveredSinceFirst,
              annualizedSavingsRecovered: round2(monthlyRecoveredSinceFirst * 12),
              deltaVsPreviousRun: deltaVsPrevious ?? null,
              newlyDriftedCount: newlyDrifted.length,
              resolvedSincePreviousCount: resolvedSincePrevious.length,
            },
            runs: chronological.map((r) => ({
              id: r.id,
              capturedAt: r.capturedAt,
              vendor: r.vendor,
              companyScope: r.companyScope,
              matchedCount: r.matchedCount,
              underbilledCount: r.underbilledCount,
              unbilledCount: r.unbilledCount,
              overbilledCount: r.overbilledCount,
              orphanedCwCount: r.orphanedCwCount,
              costDriftCount: r.costDriftCount,
              monthlyLeakage: round2(r.monthlyLeakage),
              monthlyOverbill: round2(r.monthlyOverbill),
            })),
            newlyDrifted,
            resolvedSincePrevious,
          };
        },
        { includeStructuredContent: true }
      )
  );

  // 2. Manage Local Vendor -> ConnectWise Alias Mappings (SQLite only, zero ConnectWise writes)
  server.registerTool(
    'cw_manage_reconciliation_mappings',
    {
      title: 'Manage Local Pax8 / Vendor Alias Mappings',
      description:
        'List, save, or delete local SQLite alias mappings linking vendor names/SKUs (e.g. Pax8 company names or ' +
        'Microsoft 365 NCE product names) to ConnectWise company names/IDs or product identifiers for ' +
        '100% deterministic monthly reconciliation. Stored strictly locally — never modifies ConnectWise.',
      inputSchema: {
        action: z.enum(['list', 'set', 'delete']).describe('Operation on local vendor mappings.'),
        vendor: z.string().optional().default('pax8').describe('Vendor namespace (default "pax8").'),
        kind: z
          .enum(['company', 'product'])
          .optional()
          .describe('Mapping type ("company" or "product"). Required for set/delete.'),
        vendorKey: z
          .string()
          .optional()
          .describe('Exact vendor company name, product name, or SKU (required for set/delete).'),
        cwValue: z
          .string()
          .optional()
          .describe('Target ConnectWise company name/ID or product identifier/description (required for set).'),
        notes: z.string().optional().describe('Optional note (e.g. "NCE Annual -> CW M365-BP").'),
      },
      annotations: LOCAL_WRITE_ANNOTATIONS,
    },
    async (args) =>
      runSafeTool(async () => {
        if (args.action === 'list') {
          const mappings = store.listMappings({
            vendor: args.vendor,
            kind: args.kind,
          });
          return {
            vendor: args.vendor,
            count: mappings.length,
            mappings,
          };
        }

        if (!args.kind || !args.vendorKey?.trim()) {
          throw new Error(`Both "kind" ("company" | "product") and "vendorKey" are required for action="${args.action}".`);
        }

        if (args.action === 'set') {
          if (!args.cwValue?.trim()) {
            throw new Error('"cwValue" is required for action="set".');
          }
          const saved = store.upsertMapping({
            vendor: args.vendor,
            kind: args.kind,
            vendorKey: args.vendorKey,
            cwValue: args.cwValue,
            notes: args.notes,
          });
          return { saved: true, mapping: saved };
        }

        const deleted = store.deleteMapping({
          vendor: args.vendor,
          kind: args.kind,
          vendorKey: args.vendorKey,
        });
        return { deleted, vendor: args.vendor, kind: args.kind, vendorKey: args.vendorKey };
      })
  );
}
