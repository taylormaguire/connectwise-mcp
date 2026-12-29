import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { beforeEach, describe, expect, it } from 'vitest';
import { VENDOR_ORPHAN_PRESETS } from '../src/tools/reconciliation.js';

const ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../ui/dashboard.ts');
const SOURCE = fs.readFileSync(ENTRY, 'utf8');

type Json = Record<string, any>;

const RESULTS: Json = {
  cw_project_portfolio_health: {
    _view: 'project_portfolio',
    summary: {},
    projects: [{ projectId: 4711, name: 'Server refresh', companyName: 'Acme', manager: 'jdoe', tier: 'critical', daysOverdue: 3 }],
  },
  cw_executive_board_pack: {
    _view: 'executive_board_pack',
    summary: {},
    criticalProjects: [{ projectId: 4711, name: 'Server refresh', companyName: 'Acme', manager: 'jdoe', daysOverdue: 3 }],
  },
  cw_get_project_overview: {
    _view: 'project_overview',
    project: { id: 4711, name: 'Server refresh' },
    phases: { items: [{ wbsCode: '1', description: 'Rack the new host' }] },
  },
};

/** Runs the real dashboard code without a browser; only `#app` and `[data-…]` lookups see its HTML. */
async function openDashboard(callTool: (call: { name: string; arguments: Json }) => Json) {
  const bundle = await esbuild.build({
    stdin: {
      contents: `${SOURCE}\nObject.assign(globalThis.__host, { state, loadTab, render, app });`,
      loader: 'ts',
      resolveDir: path.dirname(ENTRY),
    },
    bundle: true,
    write: false,
    format: 'iife',
    target: 'es2022',
    plugins: [
      {
        name: 'stub-host',
        setup(build) {
          build.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({ path: 'host', namespace: 'stub' }));
          build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: `
              export class App {
                callServerTool(call) { return globalThis.__host.callTool(call); }
                connect() { return Promise.resolve(); }
                getHostContext() {}
                getHostCapabilities() {}
              }
              export const applyDocumentTheme = () => {};
              export const applyHostFonts = () => {};
              export const applyHostStyleVariables = () => {};`,
          }));
        },
      },
    ],
  });

  const root = { innerHTML: '', scrollTop: 0 };
  const node = () => ({ style: { setProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, dataset: {}, setAttribute() {} });
  let clicks = new Map<string, () => void>();
  const document = {
    getElementById: (id: string) => (id === 'app' ? root : null),
    querySelector: () => null,
    querySelectorAll: (selector: string) => {
      const attribute = /^\[(data-[a-z-]+)\]$/.exec(selector)?.[1];
      if (!attribute) return [];
      const key = attribute.slice(5).replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
      return [...root.innerHTML.matchAll(new RegExp(`\\s(${attribute}="([^"]*)")`, 'g'))].map((m) => ({
        ...node(),
        dataset: { [key]: m[2] },
        addEventListener: (type: string, run: () => void) => type === 'click' && clicks.set(m[1]!, run),
      }));
    },
    addEventListener() {},
    documentElement: node(),
    body: node(),
    activeElement: null,
  };
  const calls: Array<{ name: string; arguments: Json }> = [];
  const host: Json = {
    callTool: async (call: { name: string; arguments: Json }) => {
      calls.push(call);
      return callTool(call);
    },
  };
  const window = { localStorage: { getItem: () => null, setItem() {} }, addEventListener() {}, matchMedia: () => ({ matches: false }) };
  new Function('globalThis', 'window', 'document', bundle.outputFiles[0]!.text)({ __host: host }, window, document);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  await settle();

  return {
    state: host.state as Json,
    calls,
    html: () => root.innerHTML,
    async loadTab(id: string) {
      clicks = new Map();
      await host.loadTab(id);
    },
    async click(attribute: string) {
      const run = clicks.get(attribute);
      if (!run) throw new Error(`Nothing listens for a click on ${attribute}`);
      run();
      await settle();
    },
    /** What the host does when a tool is called from chat instead of from the dashboard. */
    showToolResult: (payload: Json) => host.app.ontoolresult({ structuredContent: payload }),
  };
}

describe('dashboard UI', () => {
  let dashboard: Awaited<ReturnType<typeof openDashboard>>;
  let failWith: string | undefined;

  beforeEach(async () => {
    failWith = undefined;
    dashboard = await openDashboard((call) => {
      if (failWith) return { isError: true, content: [{ type: 'text', text: failWith }] };
      return {
        structuredContent:
          call.name === 'cw_reconcile_subscriptions'
            ? { _view: 'license_reconciliation', vendor: call.arguments.vendor, mode: call.arguments.vendorCsv ? 'diff' : 'baseline', summary: {} }
            : RESULTS[call.name],
      };
    });
  });

  it.each(['project_portfolio', 'executive_board_pack'])('opens the project detail view from a row in %s', async (tab) => {
    await dashboard.loadTab(tab);
    expect(dashboard.html()).toContain('Server refresh');
    await dashboard.click('data-open-project="4711"');
    expect(dashboard.calls.at(-1)).toMatchObject({ name: 'cw_get_project_overview', arguments: { projectId: 4711 } });
    expect(dashboard.state.activeTab).toBe('project_health');
  });

  it('opens a project in the drawer, above the list, when the list was called from chat', async () => {
    dashboard.showToolResult(RESULTS.cw_project_portfolio_health);
    await dashboard.click('data-open-project="4711"');
    expect(dashboard.calls.at(-1)).toMatchObject({ name: 'cw_get_project_overview', arguments: { projectId: 4711 } });
    expect(dashboard.html()).toMatch(/class="cw-drawer"[\s\S]*Rack the new host/);
    expect(dashboard.state.viewData._view).toBe('project_portfolio');
  });

  it('shows in the drawer why a project could not be loaded', async () => {
    dashboard.showToolResult(RESULTS.cw_project_portfolio_health);
    failWith = 'No permission for projects';
    await dashboard.click('data-open-project="4711"');
    expect(dashboard.html()).toMatch(/class="cw-drawer"[\s\S]*No permission for projects/);
  });

  it('has a click handler for every row that looks clickable', () => {
    const rows = [...SOURCE.matchAll(/class="clickable"((?:\s+data-[a-z-]+="[^"]*")+)/g)];
    expect(rows.length).toBeGreaterThan(15);
    const unread = rows
      .map((row) => [...row[1]!.matchAll(/data-[a-z-]+(?==)/g)].map(([name]) => name))
      .filter((names) => !names.some((name) => SOURCE.includes(`('[${name}]').forEach`)));
    expect(unread).toEqual([]);
  });

  it('offers the vendor names the reconciliation tool has presets for', async () => {
    await dashboard.loadTab('license_reconciliation');
    const select = /<select[^>]*id="f-recon-vendor">([\s\S]*?)<\/select>/.exec(dashboard.html())![1]!;
    const values = [...select.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
    expect(values).toEqual(['pax8', ...Object.keys(VENDOR_ORPHAN_PRESETS), 'custom']);
  });

  it('keeps the CSV input below a comparison, with the CSV that was used', async () => {
    dashboard.state.filters.reconCsv = 'Company Name,Product Name,Quantity\nAcme,Huntress EDR,5';
    await dashboard.loadTab('license_reconciliation');
    const html = dashboard.html();
    expect(dashboard.state.viewData.mode).toBe('diff');
    expect(html.indexOf('id="drop-recon-csv"')).toBeGreaterThan(html.indexOf('Reconciliation Discrepancies'));
    expect(html).toContain('id="f-recon-file"');
    expect(html).toContain('Acme,Huntress EDR,5</textarea>');
  });

  it('leaves the CSV input out of a single comparison in chat, which has no Reconcile button', () => {
    dashboard.showToolResult({ _view: 'license_reconciliation', mode: 'diff', summary: {} });
    expect(dashboard.html()).toContain('Reconciliation Discrepancies');
    expect(dashboard.html()).not.toContain('id="btn-run-tab"');
    expect(dashboard.html()).not.toContain('id="drop-recon-csv"');
  });
});
