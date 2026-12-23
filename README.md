# ConnectWise PSA MCP Server (`v4.3.0`)

> **Enterprise-hardened, strictly read-only by default (`GET`-only) Model Context Protocol (MCP) server for ConnectWise PSA (Manage)** — compiled from the ConnectWise REST OpenAPI `v2026.4` specification covering all **1,734 `GET` endpoints**, **12 API domains**, and **759 schemas**, with **68 model-visible tools** (+ 1 app-only export helper), a **35-view grouped-sidebar interactive MCP App Dashboard**, **Internal Executive Board Packs**, **Client-Safe QBR Packs**, **Autonomous Financial & Service Audits**, **Multi-Vendor License/RMM Reconciliation**, **Proactive KPI Anomaly Alerts**, **Slack/Teams Webhooks & macOS `launchd` Automation**, **SQLite L2 Metadata Cache + Token-Bucket RPM Pacer**, and an isolated **opt-in controlled write layer (`--enable-writes`, strictly OFF by default, zero `DELETE`/`PUT`)**.

---

## Table of Contents

1. [Architecture Overview](#architecture-overview)
2. [Prerequisites & ConnectWise Security Role Setup](#1-prerequisites--connectwise-security-role-setup)
3. [Installation, Credentials & Health Diagnostics](#2-installation-credentials--health-diagnostics)
4. [Connecting AI Clients & Toolset Profiles](#3-connecting-ai-clients--toolset-profiles)
5. [Interactive MCP App Dashboards (35 Views)](#4-interactive-mcp-app-dashboards-35-views)
6. [Complete MCP Tool Reference](#5-complete-mcp-tool-reference)
   - [Flagship Executive BI, Audits & Board Packs (14)](#51-flagship-executive-bi-audits-reconciliation--board-packs-14)
   - [Executive, 360° & Operational Intelligence Analytics (22)](#52-executive-360--operational-intelligence-analytics-22)
   - [Daily-Driver Curated Tools (11)](#53-daily-driver-curated-tools-11)
   - [Domain & Operations Tools (12)](#54-domain--operations-tools-12)
   - [Universal Discovery & GET Engine — All 1,734 Endpoints (5)](#55-universal-discovery--get-engine--all-1734-endpoints-5)
   - [Dashboard, Multi-Profile, Export & Diagnostics (4 + 1 App-Only)](#56-dashboard-multi-profile-export--diagnostics-4--1-app-only)
7. [Multi-Vendor License & RMM Reconciliation Guide (Pax8, M365, EDR, Backup, RMM)](#6-multi-vendor-license--rmm-reconciliation-guide)
8. [Printable Executive Board Packs & Client-Safe QBR Reports](#7-printable-executive-board-packs--client-safe-qbr-reports)
9. [Optional Opt-In Controlled Write Mode (Off by Default)](#8-optional-opt-in-controlled-write-mode-off-by-default)
10. [Headless CLIs, Slack/Teams/Discord Webhooks & macOS `launchd` Scheduler](#9-headless-clis-slackteamsdiscord-webhooks--macos-launchd-scheduler)
11. [Workflow Prompts, MCP Resources & Resource Templates](#10-workflow-prompts-mcp-resources--resource-templates)
12. [ConnectWise REST Query & Condition Syntax Cheat Sheet](#11-connectwise-rest-query--condition-syntax-cheat-sheet)
13. [Security Architecture & Defense-in-Depth](#12-security-architecture--defense-in-depth)
14. [Performance Engine & Rate-Limit Resilience](#13-performance-engine--rate-limit-resilience)
15. [Environment Variable Reference](#14-environment-variable-reference)
16. [Real-World Usage Recipes (Copy-Paste Prompts)](#15-real-world-usage-recipes)
17. [Development, Testing & Troubleshooting](#16-development-testing--troubleshooting)

---

## Architecture Overview

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  AI Clients: Claude Desktop · Claude Code · Codex · Gemini · Antigravity     │
│              Cursor · Windsurf · VS Code Copilot MCP · Custom HTTP Clients   │
└───────────────────────────────┬──────────────────────────────────────────────┘
                                │ MCP over stdio (default) or Streamable HTTP
                                ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│                  connectwise-mcp (v4.3.0 — Node.js >= 20)                    │
│                                                                              │
│  ┌──────────────────────────────┐  ┌──────────────────────────────────────┐  │
│  │  Read-Only MCP Tool Layer    │  │  Interactive MCP App UI (35 Views)   │  │
│  │  68 tools (+1 app-only)      │  │  ui://connectwise/dashboard.html     │  │
│  │  21 prompts · 12 resources   │  │  5 workspace groups · SVG charts     │  │
│  └──────────────┬───────────────┘  │  Cmd+K · CSV drop · Slide-overs      │  │
│                 │                  └──────────────────────────────────────┘  │
│                 ▼                                                            │
│  ┌────────────────────────────────────┐  ┌────────────────────────────────┐  │
│  │  ConnectWiseReadOnlyClient (GET)   │  │  ConnectWiseWriteClient (OFF)  │  │
│  │  • Strict GET-only + route catalog │  │  • Enabled ONLY via            │  │
│  │  • Sensitive endpoint denylist     │  │    --enable-writes + scopes    │  │
│  │  • Token-bucket RPM pacer (40 RPM) │  │  • POST/PATCH allowlist only   │  │
│  │  • Bounded concurrency (default 4) │  │  • Zero DELETE / PUT anywhere  │  │
│  │  • L1 TTL + L2 SQLite metadata     │  │  • Mandatory dryRun=true ->    │  │
│  │  • 429 fast-fail circuit breaker   │  │    single-use HMAC token       │  │
│  │  • Parallel lastPage pagination    │  │  • _info.lastUpdated locking   │  │
│  └──────────────┬─────────────────────┘  └───────────────┬────────────────┘  │
│                 │                                        │                   │
│                 └───────────────────┬────────────────────┘                   │
│                                     ▼                                        │
│  ┌────────────────────────────────────────────────────────────────────────┐  │
│  │  Local Storage (0700/0600, O_NOFOLLOW)                                 │  │
│  │  • macOS Keychain (multi-profile secrets — never in client configs)    │  │
│  │  • ~/.connectwise-mcp/history.sqlite (KPI snapshots, recon history,    │  │
│  │    vendor mappings, L2 metadata cache, write_audit_log + rollbacks)    │  │
│  │  • ~/Downloads/connectwise-exports/ (CSVs, Markdown, HTML/PDF packs)   │  │
│  └────────────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────┬────────────────────────────────────────┘
                                      │ HTTPS (redirect: 'manual', Origin lock)
                                      ▼
                    ConnectWise PSA REST API v3.0 (v2026.4)
```

---

## 1. Prerequisites & ConnectWise Security Role Setup

For defense-in-depth, **always run daily MCP sessions with a dedicated Read-Only API Member** in ConnectWise PSA so that even at the tenant API layer, mutating calls are impossible.

### Step 1: Create a Read-Only Security Role

1. In ConnectWise PSA, navigate to **System → Security Roles**.
2. Click **`+`** to create a new role named e.g. **`API - MCP Read Only`**.
3. For every module you want the MCP server to inspect (**Companies, Finance, Procurement, Project, Sales, Service Desk, System, Time & Expense**):
   - Set **Inquire Level = `All`**
   - Set **Add Level = `None`**, **Edit Level = `None`**, **Delete Level = `None`**
4. Under **System → Report Writer / Reports**, grant **Inquire = `All`** if you want to run built-in ConnectWise reports via `cw_run_report`.
5. Save the role.

### Step 2: Create an API Member & Generate Keys

1. Navigate to **System → Members → API Members** tab.
2. Create a new API Member (e.g. `mcp-readonly`), assign it the **`API - MCP Read Only`** security role, and select your default territory/department/location.
3. Open the **API Keys** tab on that member, click **`+`**, add a description (e.g. `Antigravity / Claude Read-Only MCP`), and save to reveal the **Public Key** and **Private Key**.
4. Copy the **Private Key** immediately — ConnectWise only displays it once.

### Step 3: Obtain a ConnectWise Developer Client ID

1. Sign in to the [ConnectWise Developer Network](https://developer.connectwise.com) (free with your ConnectWise account).
2. Navigate to **Client ID** and generate a GUID for your internal MCP integration.

### Optional: Separate Scoped Write API Member (Only If Using `--enable-writes`)

If you later choose to test the opt-in controlled write layer:
- Create a **separate** ConnectWise API Member (e.g. `mcp-sandbox-write`) pointed at your **ConnectWise Sandbox** first, with a dedicated Security Role granting **Add/Edit** *only* on the modules you intend to scope (`Notes`, `Time`, `Tickets`, `Agreement Additions`, `Schedule`, `Expenses`) and **Delete = `None`** across all modules.
- Store its credentials under a separate Keychain profile (e.g. `npm run setup-credentials -- --profile sandbox`) and pair it with `--write-profile=sandbox` and `CONNECTWISE_WRITE_ALLOWED_HOSTS`.

---

## 2. Installation, Credentials & Health Diagnostics

Requires **Node.js `>= 20.0.0`** (uses built-in `node:sqlite` for local snapshots, reconciliation mappings, L2 cache, and write audit logs with zero native C++ build dependencies).

### Option A: Quick Start via npm / `npx` (Recommended)

```bash
# Install globally (gives you the `connectwise-mcp` CLI everywhere)
npm install -g connectwise-mcp

# 1. Save ConnectWise API credentials securely in macOS Keychain
connectwise-mcp setup-credentials

# 2. Run health & 14-module live read-permission probe
connectwise-mcp doctor

# 3. Auto-install into your AI client (creates automatic .bak backup)
connectwise-mcp install-client claude-desktop
```

Or run zero-install via `npx` directly in any MCP client config:

```json
{
  "mcpServers": {
    "connectwise": {
      "command": "npx",
      "args": ["-y", "connectwise-mcp"]
    }
  }
}
```

> Every CLI utility is available directly via `connectwise-mcp <command>` (or `npx connectwise-mcp <command>`): `setup-credentials`, `credentials`, `doctor`, `install-client`, `install-schedule`, `snapshot`, `digest`, `--help`, and `--version`.

### Option B: Build from Source

```bash
git clone https://github.com/taylormaguire/connectwise-mcp.git
cd connectwise-mcp
npm install
npm run build
```

### Configure Credentials Securely (macOS Keychain)

Credentials are stored in the **macOS Keychain** (`security add-generic-password`) so plaintext secrets are **never** written into Claude, Codex, Cursor, Windsurf, VS Code, or Antigravity config files.

```bash
# Interactive prompt (Base URL, Company ID, Public Key, Private Key, Client ID)
npm run setup-credentials

# Check active credential source and masked values (never prints raw keys)
npm run credentials -- status

# Verify connectivity via read-only GET /system/info
npm run credentials -- test

# Remove stored Keychain credentials
npm run credentials -- clear
```

#### Named Multi-Profile Support (Production, Sandbox, Multi-Tenant)

```bash
# Store a second tenant or sandbox profile
npm run setup-credentials -- --profile sandbox
npm run credentials -- status --profile sandbox
npm run credentials -- test --profile sandbox
```

> **Credential Resolution Priority:**
> 1. Environment variables (`CONNECTWISE_BASE_URL`, `CONNECTWISE_COMPANY_ID`, `CONNECTWISE_PUBLIC_KEY`, `CONNECTWISE_PRIVATE_KEY`, `CONNECTWISE_CLIENT_ID`) — ideal for Linux, Docker, or CI.
> 2. macOS Keychain entry for the active `--profile` / `CONNECTWISE_PROFILE` (default: `"default"`).

> **Base URL Normalization:** You can enter either your short ConnectWise host (e.g. `https://na.myconnectwise.net` or `https://api-na.myconnectwise.net`) or the full API path (`https://api-na.myconnectwise.net/v4_6_release/apis/3.0`). The server automatically normalizes hosts and strictly enforces `HTTPS` (blocking insecure `http://`).

### Run the 14-Module Permission Probe (`doctor`)

Before connecting AI clients, verify every ConnectWise API module your Security Role can read using harmless `GET .../count` probes:

```bash
npm run doctor
npm run doctor -- --profile sandbox
```

`doctor` checks Node.js version, compiled artifacts (`dist/index.js`, `catalog.json`), credential resolution, `GET /system/info`, and read permissions across **Members, Service Tickets, Time Entries, Projects, Companies, Configurations, Agreements, Invoices, Expenses, Opportunities, Schedule Entries, Procurement Products, Knowledge Base, and Reports**.

---

## 3. Connecting AI Clients & Toolset Profiles

### One-Command Client Installer

`npm run install-client` automatically locates each client's config file, creates a timestamped `0600` backup (`*.bak.<timestamp>`), and merges a clean `stdio` entry pointing to `dist/index.js` without writing any credentials.

```bash
npm run install-client -- claude-desktop
npm run install-client -- claude-code        # add --project for ./.mcp.json
npm run install-client -- codex              # updates ~/.codex/config.toml safely
npm run install-client -- gemini             # updates ~/.gemini/settings.json
npm run install-client -- antigravity        # updates ~/.gemini/config/mcp_config.json
npm run install-client -- cursor             # add --project for ./.cursor/mcp.json
npm run install-client -- windsurf           # updates ~/.codeium/windsurf/mcp_config.json
npm run install-client -- vscode             # add --project for ./.vscode/mcp.json
```

**Installer Options:**

| Flag | Description |
|---|---|
| `--name <serverName>` | MCP server key in client config (default: `"connectwise"`) |
| `--toolset <list>` | Focused toolset profile (`full`, `core`, `service`, `finance`, `ops`, `executive`, or comma-separated) |
| `--profile <name>` | Named macOS Keychain profile (`CONNECTWISE_PROFILE`) |
| `--project` | Write project-local config for `claude-code` (`.mcp.json`), `cursor` (`.cursor/mcp.json`), or `vscode` (`.vscode/mcp.json`) |
| `--dry-run` | Print the exact config diff to stdout without writing to disk |
| `--enable-writes` | Opt-in write mode (OFF by default — see [Section 8](#8-optional-opt-in-controlled-write-mode-off-by-default)) |
| `--write-scopes <list>` | Scopes to enable when `--enable-writes` is set (default: `notes,time`) |
| `--write-profile <name>` | Dedicated Keychain profile used exclusively for write requests |

Example preview:

```bash
npm run install-client -- cursor --toolset executive --profile default --dry-run
```

### Toolset Profiles (`--toolset` / `CONNECTWISE_TOOLSET`)

If you want a leaner tool context window for specialized workflows (or smaller models), scope the registered tools using `--toolset`:

| Toolset | Tool Count | Best For |
|---|---:|---|
| **`full`** *(default)* | **68** *(+1 app-only = 69)* | Complete ConnectWise PSA access (all analytics, BI, audits, QBR, reconciliation, curated, and discovery tools) |
| **`core`** | **14** | Lightweight daily lookup: 5 discovery/`GET` tools + `cw_global_search`, members, timesheets, time entries, tickets, projects, notes, companies |
| **`service`** | **36** | Service Managers & Dispatchers: Dashboard, Scorecard, Board Health, Ticket Aging, Service Noise, Reopen/FCR Audit, Standup, Workload, SLA, CSAT, Projects, Assets, KB, Documents, Workflows |
| **`finance`** | **33** | Finance, Billing & vCIOs: Dashboard, Portfolio Profitability Matrix, Billing Leakage Audit, Expense Audit, Agreement EHR, Billing WIP, AR Aging, Multi-Vendor Reconciliation & History, Timesheets/Hygiene, Pipeline, Renewals, Reports |
| **`ops`** | **43** | Operations Leadership & vCIOs: Full executive BI, Board Pack, QBR Pack, Reconciliation, Anomalies, Audits, Procurement, Workflows, Audit Trail, Multi-Profile Switcher & Diagnostics |
| **`executive`** | **46** | Owners & Leadership: Dashboard, Executive Board Pack, Profitability Matrix, Service Scorecard, Billing Leakage, Project Portfolio, Reopen/FCR, Expense Audit, Reconciliation, QBR Pack, Anomaly Alerts, KPI Snapshots/Trends, Risk Radar, Period Comparison |

Combine any toolsets with commas:

```bash
node dist/index.js --toolset=core,finance
```

### Optional Streamable HTTP Transport

For remote clients, multi-client local sharing, or containerized deployments, run the MCP server over **Streamable HTTP** (`POST /mcp`, `GET /mcp`, `DELETE /mcp`, plus `GET /health`):

```bash
# Auto-generates a cryptographically random Bearer token if CONNECTWISE_HTTP_TOKEN / --token is omitted
npm run start:http

# Explicit host, port, and Bearer token
node dist/index.js --http --host 127.0.0.1 --port 3333 --token "$MY_SECRET" --toolset=full
```

**HTTP Security Guardrails:**
- Binds to `127.0.0.1` by default (loopback only).
- **Bearer authentication is enabled by default** using SHA-256 constant-time token comparison (`crypto.timingSafeEqual`) + per-IP brute-force rate limiting.
- Strict **`Host` and `Origin` header validation** prevents DNS-rebinding and cross-origin browser attacks.
- **Refuses `--enable-writes` with `--no-auth`** — Bearer authentication is strictly mandatory whenever write mode is active over HTTP.
- Enforces Slowloris timeouts and shares a single SQLite store across sessions.

---

## 4. Interactive MCP App Dashboards (35 Views)

Call **`cw_open_dashboard`** (or run any composite analytics tool in an MCP App-capable host like Antigravity or Claude Desktop) to launch the self-contained, host-themed interactive workspace (`ui://connectwise/dashboard.html`).

### 5 Grouped Workspaces & All 35 Views

| Workspace Group | Views Included |
|---|---|
| **Executive (7)** | `Overview`, `Board Pack`, `Alerts` (Anomalies), `Profitability` (Matrix), `Trends` (KPI Velocity), `Compare` (Period-over-Period), `QBR Pack` |
| **Service Desk (9)** | `Scorecard`, `Board Health`, `Aging`, `Noise`, `Reopen & FCR`, `Standup`, `Workload`, `SLA`, `CSAT` |
| **Finance & Billing (8)** | `Leakage`, `Reconcile` (CSV drag-and-drop), `Recon History`, `Billing WIP`, `AR Aging`, `Expenses`, `Agreement EHR`, `Renewals` |
| **Projects & Assets (5)** | `Proj Portfolio`, `Project Detail`, `Assets`, `Pipeline`, `Company 360°` |
| **Team & Search (6)** | `Time & Util`, `Timesheets`, `Hygiene`, `Team Avail`, `Client Risk`, `Search` *(+ `Write Audit` as a 36th view ONLY when `--enable-writes` is active)* |

### Interactive Workspace Capabilities

- **Collapsible Grouped Sidebar:** Toggle between full workspace navigation and a compact view to maximize table real estate (persisted in `localStorage`).
- **`⌘K` / `Ctrl+K` Command Palette:** Jump instantly to any of the 35 views, run quick searches, or apply saved presets without leaving the keyboard.
- **Saved Filter Presets:** Save and reload named filter combinations (e.g. *"Help Desk Excl. Alerts"*, *"Q4 Renewals"*, *"Client X 360°"*) locally.
- **CSV Drag-and-Drop Reconciliation:** Drop a Pax8, Microsoft 365, SentinelOne, Huntress, Datto/Cove, or RMM CSV directly onto the **Reconcile** tab to diff seats, unit costs, and margins live against ConnectWise Agreement Additions.
- **Inline SVG Visualizations:** Tickets opened-vs-closed velocity charts, billable/non-billable hour bars, KPI sparklines, and SLA/utilization radial gauges (zero external CDN requests — strict CSP compliant).
- **Click-to-Sort, Instant Table Search & Truncation Banners:** Every table supports live substring filtering, multi-column sorting, and explicit banners whenever ConnectWise pagination was capped.
- **Slide-Over Inspection Drawers:** Click any Ticket, Company, Project, or Agreement row to open a contextual drawer with notes, documents, configurations, and financials without losing your place.
- **"Pin to Chat" & One-Click Export:** Push any active table/KPI view back into the chat thread as clean Markdown, or click **Export CSV / Export MD** (`cw_app_export_table`) to save directly into `~/Downloads/connectwise-exports/`.
- **In-Session Profile Switcher:** Switch between configured macOS Keychain profiles (e.g. `default` ↔ `sandbox`) directly from the dashboard header in stdio mode.
- **Write-Aware UI (Hidden by Default):** In default read-only mode, the header displays a green `Read-Only` badge and **zero** write controls exist. Only when `--enable-writes` is active does the UI show an amber `Write Mode: <scopes>` badge, unlock the **Write Audit** tab, and reveal a two-step **Preview Dry-Run Note → Confirm & Post Internal Note** box inside the Ticket Drawer (when `notes` scope is enabled).

---

## 5. Complete MCP Tool Reference

> **Default Read-Only Mode:** **68 model-visible tools + 1 app-only UI export tool = 69 tools total** (strictly `GET`-only).
> **Opt-In Write Mode (`--enable-writes`):** Adds up to **12** scoped write/batch/rollback/audit tools (`81` total when all 6 scopes are enabled — see [Section 8](#8-optional-opt-in-controlled-write-mode-off-by-default)).

### 5.1 Flagship Executive BI, Audits, Reconciliation & Board Packs (14)

| Tool | Purpose & Key Metrics | Notable Parameters |
|---|---|---|
| `cw_executive_board_pack` | Generates a **confidential internal** monthly leadership HTML/PDF board pack combining Profitability Matrix, Billing Leakage, Service Scorecard, Project Portfolio Health, AR Aging, Renewals & Proactive Anomalies. | `mspName`, `dateFrom`, `dateTo`, `excludeBoards`, `hourlyCost`, `saveToFile` |
| `cw_agreement_profitability_matrix` | BrightGauge/Cognition360-grade portfolio profitability leaderboard across all active managed agreements: Revenue, Tool COGS, Labor Cost, Gross Profit, Margin %, and Effective Hourly Rate (EHR). Excludes pure T&M rate-card agreements server-side by default. | `dateFrom`, `dateTo`, `hourlyCost`, `includeTimeAndMaterials`, `agreementTypes`, `minRevenue` |
| `cw_service_scorecard` | Service Desk & per-technician scorecard: **Kill Rate %** (closed ÷ opened), **Same-Day Resolution %**, **Fast-Touch %**, **SLA Attainment %**, **Utilization %**, and **Same-Day Time Entry Hygiene %**. | `dateFrom`, `dateTo`, `boardName`, `excludeBoards`, `targetWeeklyHours` |
| `cw_billing_leakage_audit` | Sweeps **6 structural PSA leakage classes**: (1) Unagreed billable/free work, (2) Zero-time closed billable tickets, (3) `DoNotBill` cost-bearing vendor additions, (4) Time logged against expired/cancelled agreements, (5) Uninvoiced ticket products, (6) Retainer overages. | `dateFrom`, `dateTo`, `hourlyRate`, `excludeBoards`, `maxAgreements` |
| `cw_project_portfolio_health` | Rolls up all active ConnectWise projects: budget burn %, fixed-fee EHR & margin, past-due milestones, stalled projects (no recent time/activity), and Project Manager workload balance. | `hourlyCost`, `stalledDays`, `managerSearch`, `companyName` |
| `cw_ticket_reopen_audit` | Audits `/system/audittrail` for tickets to calculate **Reopen Rate %**, true **First-Contact Resolution (FCR) %**, board-hop escalations, and technician ping-pong chains. | `dateFrom`, `dateTo`, `boardName`, `excludeBoards`, `sampleSize` |
| `cw_expense_audit` | Audits unsubmitted/pending expense reports, pending reimbursables by member, uninvoiced billable client expenses, and high-value expenses missing justification notes. | `dateFrom`, `dateTo`, `memberSearch`, `highValueThreshold` |
| `cw_reconcile_subscriptions` | Deterministic **Pax8 / M365 / SentinelOne / Huntress / Datto-Cove / RMM ↔ ConnectWise** reconciliation against Agreement Additions (and optional active Configurations). Omit vendor input to pull a normalized CW baseline. | `vendor`, `vendorItems`, `vendorCsv`, `companyName`, `productMap`, `companyMap`, `reconcileConfigurations`, `costTolerance` |
| `cw_reconciliation_history` | Tracks monthly revenue leakage recovered across past SQLite reconciliation runs and diffs **newly drifted vs. resolved** discrepancies run-over-run. | `vendor`, `limit`, `includeDiff` |
| `cw_manage_reconciliation_mappings` | Manages persistent local SQLite alias mappings linking vendor company names and product SKUs to exact ConnectWise company/product identifiers. | `action` (`list`/`set`/`delete`), `vendor`, `kind` (`company`/`product`), `vendorKey`, `cwValue` |
| `cw_anomaly_alerts` | Evaluates live PSA KPIs against both static executive guardrails and your rolling SQLite snapshot baseline to surface `critical` / `warning` operational & financial anomalies. | `excludeBoards`, `snapshotLookback` |
| `cw_generate_qbr_pack` | Generates a branded, **100% client-safe** printable HTML/PDF Quarterly Business Review deck for a single client (strictly strips internal notes, internal board names, company statuses, internal costs, and EHR). | `companyName` / `companyId`, `mspName`, `dateFrom`, `dateTo`, `excludeBoards`, `saveToFile` |
| `cw_capture_snapshot` | Captures a timestamped read-only KPI pulse into `~/.connectwise-mcp/history.sqlite` and computes immediate deltas against your prior snapshot. | `excludeBoards`, `note` |
| `cw_kpi_trends` | Combines live daily tickets opened-vs-closed velocity & billable/non-billable hours with historical longitudinal KPI trendlines from SQLite. | `days`, `excludeBoards`, `boardName` |

### 5.2 Executive, 360° & Operational Intelligence Analytics (22)

| Tool | What It Answers |
|---|---|
| `cw_global_search` | Parallel cross-entity search across Companies, Contacts, Tickets, Projects, Agreements, Configurations, and Members in one call. |
| `cw_company_overview` | Complete Client 360° dossier: open tickets, active projects, agreements + additions-backed MRR, recent time, open opportunities, configurations, and overdue AR. |
| `cw_get_project_overview` | Deep single-project brief: phases, project tickets, budget vs. actual hours, burn rate, team allocations, and recent notes. |
| `cw_board_health` | Queue breakdown for a service board (or all boards): status distribution, priority mix, SLA breaches, unassigned tickets, and stale backlog. |
| `cw_ticket_aging_report` | Open ticket age buckets (`0–2d`, `3–7d`, `8–14d`, `15–30d`, `30d+`), oldest stuck tickets, and silent/untouched ticket flags. |
| `cw_service_noise_report` | Identifies top noisy companies, recurring summary patterns, RMM alert floods, and board noise share (supports `excludeBoards` pushdown). |
| `cw_sla_performance` | SLA Respond, Resolution Plan, and Resolve attainment percentages by board, priority, and company. |
| `cw_tech_workload` | Open ticket count, high-priority load, stale assigned tickets, and scheduled hours per technician for dispatch balancing. |
| `cw_team_availability` | Multi-member daily/weekly schedule grid comparing booked calendar hours vs. available capacity. |
| `cw_member_daily_brief` | Single-technician morning standup pack: assigned open tickets, today's schedule entries, SLA-at-risk items, and unlogged time from yesterday. |
| `cw_member_time_summary` | Per-member billable, non-billable, internal, and agreement hours + utilization % over any date range. |
| `cw_timesheet_audit` | Flags open, unsubmitted, rejected, or under-target timesheets across active members for payroll/billing compliance. |
| `cw_time_entry_audit` | Time entry hygiene audit: missing/short notes, late entries (logged days after work date), rounding anomalies, and non-billable spikes. |
| `cw_survey_results` | CSAT / service survey scores, positive/neutral/negative trends, detractor verbatim comments, and per-tech CSAT breakdown. |
| `cw_agreement_profitability` | Deep single-client or single-agreement Effective Hourly Rate (EHR), monthly recurring revenue (additions-backed), labor cost, and margin analysis. |
| `cw_billing_wip_summary` | Unbilled Work-in-Progress snapshot: unapproved/uninvoiced billable time entries, expenses, and ticket products ready for month-end invoicing. |
| `cw_ar_aging_report` | Accounts Receivable aging buckets (`Current`, `1–30`, `31–60`, `61–90`, `90+` days) by company with top overdue invoices. |
| `cw_sales_pipeline` | Weighted & unweighted sales pipeline by stage, rep, and expected close month, plus stalled/overdue opportunities. |
| `cw_renewal_radar` | Upcoming agreement expirations and configuration warranty expirations within a configurable lookahead window (`daysAhead`). |
| `cw_asset_health_audit` | Configuration hygiene audit: expired warranties, stale/inactive endpoints, missing serial numbers/OS fields, and config counts by type/company. |
| `cw_client_risk_radar` | Composite churn-risk scoring across clients combining ticket volume spikes, SLA misses, CSAT detractors, overdue AR, and upcoming renewals. |
| `cw_compare_periods` | Side-by-side period-over-period delta comparison (e.g. This Month vs. Last Month, Q4 vs. Q3) across tickets, hours, utilization, and SLA. |

### 5.3 Daily-Driver Curated Tools (11)

Friendly wrappers around ConnectWise's most-used endpoints with automatic name-to-ID resolution, ISO-8601 date validation, and compact payload pruning:

| Tool | Underlying Endpoint(s) |
|---|---|
| `cw_list_members` | `GET /system/members` (filter by name, identifier, active status, department, territory) |
| `cw_list_timesheets` | `GET /time/sheets` (filter by member, status, date window) |
| `cw_list_time_entries` | `GET /time/entries` (filter by member, ticket, project, company, billableOption, date range) |
| `cw_list_tickets` | `GET /service/tickets` (filter by board, `excludeBoards`, status, company, owner, priority, open/closed, date range) |
| `cw_get_ticket` | `GET /service/tickets/{id}` + optional bundled notes, time entries, tasks, configurations, and documents |
| `cw_list_projects` | `GET /project/projects` (filter by company, status, manager, open/closed) |
| `cw_list_project_tickets` | `GET /project/tickets` (filter by project, phase, status, owner) |
| `cw_get_notes` | `GET /service/tickets/{id}/notes` or `/project/projects/{id}/notes` or `/project/tickets/{id}/notes` or `/company/companies/{id}/notes` |
| `cw_list_companies` | `GET /company/companies` (filter by name, identifier, status, type, territory) |
| `cw_list_contacts` | `GET /company/contacts` (filter by company, name, email, active status) |
| `cw_list_schedule_entries` | `GET /schedule/entries` (filter by member, date window, objectId, doneFlag) |

### 5.4 Domain & Operations Tools (12)

| Tool | Description |
|---|---|
| `cw_list_agreements` | Lists agreements with active/cancelled, company, type, and expiration filters. |
| `cw_get_agreement` | Full single agreement detail plus optional bundled additions, work roles, and work types. |
| `cw_list_invoices` | Queries `/finance/invoices` by company, status, balance due, and date range. |
| `cw_list_expenses` | Queries `/expense/entries` by member, company, billableOption, and date range. |
| `cw_list_configurations` | Queries `/company/configurations` by company, type, status, serial number, or name. |
| `cw_list_opportunities` | Queries `/sales/opportunities` by company, stage, status, rep, or close date. |
| `cw_run_report` | Runs any built-in ConnectWise System Report (`/system/reports/{reportName}`) with optional conditions and column projection. |
| `cw_get_audit_trail` | Inspects `/system/audittrail` history for any Ticket, Project, Company, Agreement, or Configuration. |
| `cw_search_knowledge_base` | Searches `/service/knowledgeBaseArticles` by keyword, category, or subcategory. |
| `cw_list_documents` | Lists attached documents for a Ticket, Project, Company, or Opportunity — with optional **safe bounded UTF-8 text preview** (`previewDocumentId`, automatically blocking `.env`/key files and redacting inline secrets). |
| `cw_procurement_tracker` | Audits open purchase orders, unreceived line items, and ticket-linked hardware/product fulfillment bottlenecks. |
| `cw_inspect_workflows` | Lists active ConnectWise workflow rules, triggers, events, and actions across modules (`/system/workflows`). |

### 5.5 Universal Discovery & `GET` Engine — All 1,734 Endpoints (5)

Every single `GET` endpoint in the ConnectWise REST OpenAPI `v2026.4` spec is compiled into a pre-indexed catalog and accessible through 5 universal tools:

| Tool | Purpose |
|---|---|
| `cw_list_domains` | Lists all 12 ConnectWise API domains (`system`, `company`, `finance`, `service`, `procurement`, `sales`, `project`, `time`, `schedule`, `marketing`, `expense`, `configurations`) with endpoint counts and tags. |
| `cw_search_endpoints` | Full-text search across all 1,734 `GET` paths, tags, operation IDs, and schema names. |
| `cw_describe_endpoint` | Returns exact path params, standard query params, and expanded response schema fields (so you never guess ConnectWise field names). |
| `cw_get` | Universal strictly-`GET` query runner for **any** catalog endpoint — supports `pathParams`, `conditions`, `childConditions`, `customFieldConditions`, `orderBy`, `fields`, `fetchAll` (parallel auto-pagination up to `maxPages: 20` / `5,000` rows), `stripNulls`, and `omitInfo`. |
| `cw_count` | Fast server-side `/count` queries for any resource supporting counts without fetching record bodies. |

**Discovery Pattern Example:**
1. Call `cw_search_endpoints({ query: "billing cycle" })` → finds `/finance/billingCycles`.
2. Call `cw_describe_endpoint({ path: "/finance/billingCycles" })` → inspects exact field names (`id`, `identifier`, `name`, `defaultFlag`).
3. Call `cw_get({ path: "/finance/billingCycles", fields: "id,identifier,name,defaultFlag" })` → fetches clean, pruned JSON.

### 5.6 Dashboard, Multi-Profile, Export & Diagnostics (4 + 1 App-Only)

| Tool | Description |
|---|---|
| `cw_open_dashboard` | Launches the 35-view interactive MCP App Dashboard (supports `initialTab`, `excludeBoards`, and reports `writeMode` status). |
| `cw_switch_profile` | Lists available macOS Keychain profiles (metadata-only, never secrets) or switches active tenant/sandbox profile in-session (stdio mode) and flushes caches. |
| `cw_export_data` | Auto-paginates up to **5,000 rows** from any `GET` endpoint or built-in report to a formula-injection-safe **CSV** or HTML-escaped **Markdown** file in `~/Downloads/connectwise-exports/`. |
| `cw_server_diagnostics` | Reports server version, read-only/write mode status, active profile, catalog counts, L1 TTL cache hit rate, SQLite L2 cache & store counts, API latency/RPM/429 telemetry, and optional `clearCache: true` flush. |
| `cw_app_export_table` *(app-only)* | Internal helper invoked exclusively by dashboard UI buttons for one-click CSV/Markdown downloads (hidden from model tool selection). |

---

## 6. Multi-Vendor License & RMM Reconciliation Guide

`cw_reconcile_subscriptions` is built to catch **monthly recurring revenue leakage** (seats you are paying vendors for that aren't billed on ConnectWise Agreements) as well as **overbilling** and **margin erosion**.

### Built-In Vendor Presets (`vendor`)

| Preset Key | Auto-Tuned Behavior |
|---|---|
| `pax8` *(default)* | Cloud/NCE/SaaS keyword tuning & SKU normalization for Pax8 MCP or Pax8 invoice CSVs |
| `m365_gdap` | Microsoft 365 / GDAP tenant license matching (strips NCE/Monthly/Annual noise tokens) |
| `sentinelone` | SentinelOne EDR/Singularity seat matching & orphan detection |
| `huntress` | Huntress MDR/ITDR/SAT seat matching |
| `datto_cove` | Datto BCDR / Cove Data Protection backup seat & appliance matching |
| `rmm_endpoints` | Auto-enables `reconcileConfigurations: true` to compare active RMM agents against **both** ConnectWise Agreement Additions and active **ConnectWise Configurations** (`/company/configurations`) |

### The 7 Discrepancy Classes Detected

| Status | Meaning & Financial Impact |
|---|---|
| `MATCHED` | Vendor seat count matches ConnectWise billed quantity within cost tolerance. |
| `UNDERBILLED` | Vendor seats **>** ConnectWise billed quantity → **Direct MRR leakage** (you pay for seats you aren't billing). |
| `UNBILLED_IN_CW` | Active vendor subscription has **no matching addition** in ConnectWise → **100% revenue leakage**. |
| `OVERBILLED` | ConnectWise billed quantity **>** active vendor seats → Client billing accuracy risk. |
| `ORPHANED_IN_CW` | Active cloud/software addition in ConnectWise has no active vendor subscription. |
| `COST_DRIFT` | Vendor unit cost differs from ConnectWise `unitCost` by more than `costTolerance` (default `$0.05`). |
| `NEGATIVE_MARGIN` | ConnectWise `unitPrice < unitCost` (or vendor unit cost exceeds billed price). |

### Workflow A: Live Pax8 MCP + ConnectWise MCP Cross-Reconciliation

1. Have your AI assistant pull active client subscriptions from the **Pax8 MCP server** (`list_subscriptions` / `list_invoices`).
2. Pass the structured lines into `cw_reconcile_subscriptions({ vendor: "pax8", vendorItems: [...] })`.
3. For any unmatched company or product aliases, persist them once in local SQLite:
   ```json
   {
     "action": "set",
     "vendor": "pax8",
     "kind": "company",
     "vendorKey": "Acme Holdings LLC",
     "cwValue": "Acme Corp"
   }
   ```
   Future reconciliation runs apply your saved mappings automatically.
4. Track month-over-month recovery with `cw_reconciliation_history` (shows total monthly leakage recovered and diffs newly drifted vs. resolved items).

### Workflow B: CSV Drag-and-Drop (Zero Vendor MCP Needed)

1. Export a CSV from Pax8, M365, SentinelOne, Huntress, Datto/Cove, or your RMM containing `Company`, `Product`, `Quantity`, and optional `Unit Cost`.
2. Either pass the CSV text via `vendorCsv` to `cw_reconcile_subscriptions`, or open the Dashboard (`cw_open_dashboard`), switch to **Finance & Billing → Reconcile**, select the vendor preset, and **drag-and-drop the CSV file** onto the dropzone.

---

## 7. Printable Executive Board Packs & Client-Safe QBR Reports

Both generators produce self-contained, styled, print-ready HTML files saved to `~/Downloads/connectwise-exports/` (mode `0600`) that export cleanly to PDF via Chrome/Safari **Print → Save as PDF**.

| Capability | `cw_generate_qbr_pack` (Client-Facing) | `cw_executive_board_pack` (Internal Leadership) |
|---|---|---|
| **Audience** | **External Client / Executive Sponsor** | **Internal MSP Owners / Finance / Ops** |
| **Security Redaction** | **Strictly client-safe:** strips internal notes, internal board names, company statuses, internal hourly costs, margins, and EHR | Confidential internal financials included |
| **Sections Included** | Executive Summary, Ticket Volume & SLA Performance, Resolution Speed, Top Issue Categories, Active Projects, Asset & Warranty Lifecycle, Agreement Summary, Recommendations | Portfolio Agreement Profitability Matrix, Billing Leakage Audit, Service Desk Scorecard (Kill Rate/SLA/Util), Project Portfolio Health, AR Aging, Upcoming Renewals, Proactive KPI Anomalies |

---

## 8. Optional Opt-In Controlled Write Mode (Off by Default)

By default (`node dist/index.js`), **zero write tools are registered** and `ConnectWiseWriteClient` is never even instantiated.

### 5-Layer Write Safety Architecture

When you explicitly opt in with `--enable-writes`:

1. **Strict Route Allowlist (Zero `DELETE` / Zero `PUT`):** Only 10 curated non-destructive `POST`/`PATCH` routes exist in the entire codebase (verified statically by `npm run verify:readonly`). Deleting tickets, companies, agreements, time entries, or invoices is architecturally impossible.
2. **Granular Scope Gating (`--write-scopes`):** If `--write-scopes` is omitted, only the two safest additive scopes (`notes,time`) are unlocked. You must explicitly opt into `tickets`, `agreements`, `schedule`, or `expenses`.
3. **Mandatory Two-Step Dry-Run → Single-Use HMAC Confirmation Token:** Every write tool defaults to `dryRun: true`, returning an exact before/after diff, financial impact, and a single-use payload-bound HMAC-SHA256 `confirmToken` (`cwconf_...` or `cwbatch_...`, 5-minute TTL). Modifying any parameter after preview or replaying a token immediately fails without sending an HTTP request.
4. **Optimistic Concurrency Locking (`_info.lastUpdated`):** Every `PATCH` records `_info.lastUpdated` during dry-run and re-verifies it immediately before sending the `PATCH`. If someone edited the record in ConnectWise in the meantime, the write aborts safely with a concurrency conflict.
5. **Local SQLite Write Audit Log & One-Click `PATCH` Rollback:** Every executed, conflicted, or failed write is recorded in `~/.connectwise-mcp/history.sqlite` (`write_audit_log`). Every `PATCH` stores structured `_rollback` inverse JSON Patch operations so you can revert mistakes with `cw_rollback_write`.
6. **Sandbox Host Lock & Separate Write Profile:** Set `--write-profile=sandbox` and `CONNECTWISE_WRITE_ALLOWED_HOSTS=staging.myconnectwise.net` to guarantee writes can *never* hit production even if someone switches read profiles.

### Enabling Write Mode Safely (Sandbox Side-by-Side Recommended)

```bash
# 1. Start directly on stdio with default safe scopes (notes,time) against a sandbox profile
node dist/index.js --enable-writes --write-scopes=notes,time --write-profile=sandbox

# 2. Or install as a SEPARATE named MCP server alongside your default read-only "connectwise" entry:
npm run install-client -- claude-code \
  --name connectwise-sandbox-write \
  --enable-writes \
  --write-scopes=notes,time,tickets,agreements,schedule,expenses \
  --write-profile=sandbox \
  --dry-run
```

### All 12 Opt-In Write, Batch, Rollback & Audit Tools

| Scope | Tool | HTTP Method & Route | Safety Defaults & Highlights |
|---|---|---|---|
| *(always in write mode)* | `cw_write_audit_log` | Local SQLite read | Lists recent writes with before/after diffs, active scopes, and `rollbackEligible` flags. |
| *(always in write mode)* | `cw_rollback_write` | `PATCH` *(inverse of original)* | Reads saved `_rollback` ops from SQLite, verifies scope + `_info.lastUpdated`, dry-run → confirm revert. |
| `notes` *(default)* | `cw_add_ticket_note` | `POST /service/tickets/{parentId}/notes` | Defaults to **internal-only** (`internalAnalysisFlag: true`, `detailDescriptionFlag: false`, `processNotifications: false`). |
| `notes` *(default)* | `cw_add_project_note` | `POST /project/projects/{parentId}/notes` | Adds project note (`dryRun: true` default). |
| `time` *(default)* | `cw_create_time_entry` | `POST /time/entries` | Defaults to internal notes + notifications disabled; enforces `15m–16h` sanity guardrails. |
| `tickets` | `cw_create_ticket` | `POST /service/tickets` | Resolves company, board, status, priority, and owner cleanly before staging. |
| `tickets` | `cw_update_ticket` | `PATCH /service/tickets/{id}` | Restricted JSON Patch allowlist (`status`, `board`, `priority`, `owner`, `impact`, `urgency`, `summary`) + concurrency + rollback. |
| `tickets` | `cw_update_project_ticket` | `PATCH /project/tickets/{id}` | Restricted JSON Patch (`status`, `owner`, `priority`, `budgetHours`) + concurrency + rollback. |
| `agreements` | `cw_apply_reconciliation_update` | `PATCH /finance/agreements/{parentId}/additions/{id}` or `POST .../additions` | Updates `quantity`/`unitCost`/`unitPrice`/`description`/`billCustomer` or creates missing addition; blocks cancelled agreements; calculates MRR delta + rollback. |
| `agreements` | `cw_batch_reconciliation_update` | Batch `PATCH`/`POST` (up to 25 items) | Single consolidated financial preview + one `cwbatch_...` token; sequential execution with per-item concurrency & SQLite rollback entries. |
| `schedule` | `cw_create_schedule_entry` | `POST /schedule/entries` | Queries `GET /schedule/entries` during dry-run to warn about **overlapping member calendar conflicts**. |
| `expenses` | `cw_create_expense_entry` | `POST /expense/entries` | Enforces positive amount, ISO-8601 date, and mandatory justification notes (`billableOption` defaults to `DoNotBill`). |

### Two-Step Dry-Run → Confirm → Rollback Example

```text
1. Dry-Run:   cw_update_ticket({ ticketId: 41205, statusName: "In Progress", priorityName: "Priority 2 - High" })
              -> Returns diff + confirmToken "cwconf_a1b2c3..." (0 HTTP writes sent)

2. Confirm:   cw_update_ticket({ ticketId: 41205, statusName: "In Progress", priorityName: "Priority 2 - High",
                                 dryRun: false, confirmToken: "cwconf_a1b2c3..." })
              -> Verifies _info.lastUpdated, executes PATCH, returns auditId: 14

3. Rollback:  cw_rollback_write({ auditId: 14 })              -> Previews exact inverse PATCH + new confirmToken
              cw_rollback_write({ auditId: 14, dryRun: false, confirmToken: "cwconf_d4e5f6..." })
              -> Restores prior status & priority cleanly
```

---

## 9. Headless CLIs, Slack/Teams/Discord Webhooks & macOS `launchd` Scheduler

Run automated **strictly read-only** KPI tracking and executive briefings on a schedule — even when no AI chat window is open.

### KPI Snapshot CLI (`npm run snapshot`)

```bash
# Capture today's KPI snapshot to ~/.connectwise-mcp/history.sqlite
npm run snapshot -- --exclude-boards "Alerts,Patching"

# Only fire a Slack/Teams/Discord alert if anomalies are detected
npm run snapshot -- --exclude-boards "Alerts,Patching" --alerts-only --webhook-url "$CONNECTWISE_WEBHOOK_URL"

# Preview webhook payload JSON locally without sending HTTP requests
npm run snapshot -- --exclude-boards "Alerts,Patching" --dry-run-webhook
```

### Executive Digest CLI (`npm run digest`)

```bash
# Morning Ops Digest (console output)
npm run digest -- --mode morning --exclude-boards "Alerts,Patching"

# Weekly Executive Digest: save Markdown to ~/Downloads/connectwise-exports/ AND post to Slack/Teams
npm run digest -- --mode weekly --save --exclude-boards "Alerts,Patching" --webhook-url "$CONNECTWISE_WEBHOOK_URL"

# Accounts Receivable Aging Digest
npm run digest -- --mode ar --save
```

**Supported Webhook Formats (Auto-Detected by URL & SSRF-Hardened):**
- **Slack** (`hooks.slack.com`) → Rich **Block Kit** payload
- **Microsoft Teams** (`*.webhook.office.com` / `*.logic.azure.com`) → **Adaptive Card** payload
- **Discord** (`discord.com/api/webhooks/...`) → Styled **Embed** payload
- **SSRF Protection:** Enforces `HTTPS`-only and blocks all private/loopback/link-local/cloud-metadata IPs (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.169.254`, IPv6 loopback/ULA).

### Native macOS `launchd` Scheduler (`npm run install-schedule`)

Install background macOS LaunchAgents (`~/Library/LaunchAgents/com.connectwise-mcp.*.plist`) with zero cron hassles:

```bash
# Preview plist XML first (--dry-run)
npm run install-schedule -- install snapshot --exclude-boards "Alerts,Patching" --dry-run

# Install daily 07:30 KPI snapshot (alerts-only Slack/Teams notifications)
npm run install-schedule -- install snapshot --exclude-boards "Alerts,Patching" --alerts-only --webhook-url "$CONNECTWISE_WEBHOOK_URL"

# Install Mon–Fri 08:00 Morning Ops Digest
npm run install-schedule -- install digest-morning --exclude-boards "Alerts,Patching" --webhook-url "$CONNECTWISE_WEBHOOK_URL"

# Install Monday 08:30 Weekly Executive Digest (custom time via --hour / --minute)
npm run install-schedule -- install digest-weekly --hour 9 --minute 0 --webhook-url "$CONNECTWISE_WEBHOOK_URL"

# Check status or uninstall jobs
npm run install-schedule -- status
npm run install-schedule -- uninstall digest-morning
```

---

## 10. Workflow Prompts, MCP Resources & Resource Templates

### 21 Built-In Workflow Prompts (with MCP `completion/complete` Autocomplete)

| Category | Prompts |
|---|---|
| **Executive & Leadership (6)** | `monthly-board-pack`, `executive-digest`, `portfolio-profitability-review`, `weekly-anomaly-triage`, `renewal-review`, `sales-pipeline-review` |
| **Service Desk & Dispatch (7)** | `morning-dispatch-brief`, `daily-standup`, `ticket-triage`, `service-scorecard-review`, `service-noise-audit`, `project-status-brief`, `project-portfolio-review` |
| **Finance, Billing & Reconciliation (6)** | `billing-leakage-sweep`, `pax8-billing-reconciliation`, `month-end-billing-prep`, `ar-collections-review`, `weekly-time-review`, `timesheet-compliance-audit` |
| **Client Success & QBRs (2)** | `client-qbr-prep`, `qbr-executive-pack` |

### 6 Static MCP Resources

| Resource URI | Description |
|---|---|
| `connectwise://query-guide` | Built-in ConnectWise REST condition syntax & date formatting quick reference |
| `connectwise://boards` | Cached list of active ConnectWise service boards (`id`, `name`, `department`) |
| `connectwise://members/active` | Cached roster of active ConnectWise members (`id`, `identifier`, `name`, `title`) |
| `connectwise://reports` | Directory of available ConnectWise System Reports callable via `cw_run_report` |
| `connectwise://custom-fields` | Cached ConnectWise user-defined custom fields grouped by screen (`Company`, `Ticket`, `Project`, `Agreement`, etc.) |
| `ui://connectwise/dashboard.html` | Self-contained 35-view interactive MCP App UI bundle |

### 6 Dynamic MCP Resource Templates

| Template URI | Autocomplete | Description |
|---|---|---|
| `connectwise://ticket/{id}` | — | Full ticket snapshot with status, board, company, owner, and recent notes |
| `connectwise://company/{id}` | Yes | Company profile, status, territory, and active agreement summary |
| `connectwise://project/{id}` | — | Project status, manager, dates, and budget-vs-actual hours |
| `connectwise://agreement/{id}` | — | Agreement summary, billing terms, and active additions |
| `connectwise://member/{identifier}` | Yes | Member profile, role, department, and capacity metadata |
| `connectwise://board/{id}/statuses` | Yes | Exact ConnectWise status names and closed/inactive flags for a service board |

---

## 11. ConnectWise REST Query & Condition Syntax Cheat Sheet

When using `cw_get`, `cw_count`, or `cw_export_data`:

- **Nested Object Fields:** Use forward slashes (`/`), e.g. `board/name="Help Desk"`, `company/id=42`, `status/name!="Closed"`.
- **String Quoting & Wildcards:** Wrap strings in double quotes; use `like` with `%` wildcards (`summary like "%VPN%"`).
- **Boolean & Null Checks:** `closedFlag=false`, `cancelledDate=null`, `billableOption="Billable"`.
- **Lists (`in` / `not in`):** `board/id not in (12, 15, 22)` — used automatically by `excludeBoards` server-side pushdown.
- **Dates & Timestamps:** Always wrap ISO-8601 UTC timestamps in square brackets `[...]`:
  ```text
  dateEntered >= [2026-12-01T00:00:00Z] and dateEntered <= [2026-12-19T23:59:59Z]
  ```
- **Logical Operators:** Lowercase `and` / `or` with parentheses for precedence: `(priority/name like "%1%" or priority/name like "%2%") and closedFlag=false`.
- **Custom Fields:** Use `customFieldConditions` (check exact captions in `connectwise://custom-fields`):
  ```text
  caption="Tier" and value="Gold"
  ```
- **Payload Projection & Pagination:** Pass `fields: "id,summary,status/name,company/name"` to minimize bandwidth, and always check `pagination.truncated` / `pagination.hasNextPage` when querying large date ranges.

---

## 12. Security Architecture & Defense-in-Depth

| Layer | Protection |
|---|---|
| **Static CI Read-Only Invariant** | `npm run verify:readonly` scans every source file and all 1,734 catalog endpoints to guarantee zero `POST`/`PUT`/`PATCH`/`DELETE` outside the isolated opt-in write client, and **zero `DELETE`/`PUT` anywhere in the repo**. |
| **Transport & SSRF Hardening** | `redirect: 'manual'` blocks redirect-based SSRF, protocol downgrades, and `Authorization` header leaks; strict target origin & base-path verification; blocks percent-encoded traversal (`%2e`, `%2f`, `%5c`, `%3f`, `%23`, `%00`) and control chars. |
| **Sensitive Endpoint Denylist** | Blocks 10 high-risk/side-effecting ConnectWise `GET` endpoint families by default (`/testConnection`, `/testCredentials`, `/system/workflows/.../test`, `office365/emailSetups`, `googleemailsetup`, `ssoConfigurations`, `authAnvils`, `callbacks`, `emailTokens`, `paymentProcessors`). Override only if explicitly needed via `CONNECTWISE_ALLOW_SENSITIVE_ENDPOINTS=true`. |
| **Document Preview & Secret Redaction** | `cw_list_documents` text preview streams bounded UTF-8 chunks, blocks `.env`/private-key/credential filenames, and redacts inline API keys, tokens, and passwords in both responses and error logs. |
| **Safe Local Exports & Storage** | CSV exports neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`); Markdown exports escape HTML; local SQLite and export files enforce `0700` directories, `0600` files, and `O_NOFOLLOW` symlink protection. |
| **MCP App UI Security** | Every rendered field passes through DOM XSS escaping (`esc()`); zero external scripts/styles/fonts; strict Content Security Policy. |
| **Optional JSONL Read Audit Log** | Set `CONNECTWISE_AUDIT_LOG_PATH` to log every outbound read query (timestamp, profile, path, status, latency) without logging secrets. |

---

## 13. Performance Engine & Rate-Limit Resilience

- **Persistent SQLite L2 Metadata Cache (`metadata_cache`):** Caches stable ConnectWise lookup tables (boards, active members, statuses, custom fields, reports) in `~/.connectwise-mcp/history.sqlite` across cold server restarts and headless CLI runs — dramatically speeding up startup and reducing API calls.
- **Smooth Token-Bucket RPM Pacer (`CONNECTWISE_MAX_RPM`, default `40`):** Smooths parallel bursts so heavy executive sweeps (`cw_executive_board_pack`, `cw_billing_leakage_audit`, `cw_agreement_profitability_matrix`) stay comfortably below ConnectWise CloudFront's 5-minute WAF rate-limit wall (`~50 req` burst limit) with **zero `429` errors**.
- **Bounded Concurrency (`CONNECTWISE_MAX_CONCURRENCY`, default `4`):** Race-free FIFO concurrency queue prevents connection floods.
- **Parallel `lastPage` Auto-Pagination:** Reads ConnectWise `Link` headers (`rel="last"`) after page 1 and fetches remaining pages concurrently within the concurrency/RPM budget.
- **Profile-Scoped L1 TTL Cache + In-Flight Coalescing:** Deduplicates simultaneous identical `GET` requests and isolates caches strictly by profile so multi-tenant or sandbox switching never cross-contaminates data.
- **Shared `429` Fast-Fail Circuit Breaker & Jittered Retry:** Honors `Retry-After` headers with jittered backoff and pauses sibling requests cleanly if a tenant rate limit is hit.
- **Zero-Tuple Payload Pruning:** Strips bulky ConnectWise `*_href` links and optional `null`/`_info` fields, cutting token overhead by 40–65%.

---

## 14. Environment Variable Reference

| Variable | Default | Purpose |
|---|---|---|
| `CONNECTWISE_PROFILE` | `default` | Active macOS Keychain profile name |
| `CONNECTWISE_BASE_URL` | *(Keychain)* | ConnectWise API base URL (HTTPS required) |
| `CONNECTWISE_COMPANY_ID` | *(Keychain)* | ConnectWise Company ID |
| `CONNECTWISE_PUBLIC_KEY` | *(Keychain)* | ConnectWise API Member Public Key |
| `CONNECTWISE_PRIVATE_KEY` | *(Keychain)* | ConnectWise API Member Private Key |
| `CONNECTWISE_CLIENT_ID` | *(Keychain)* | ConnectWise Developer Portal Client ID (UUID) |
| `CONNECTWISE_API_VERSION` | `2026.4` | ConnectWise `Accept` API version header |
| `CONNECTWISE_TIMEOUT_MS` | `30000` | Per-request HTTP timeout in milliseconds |
| `CONNECTWISE_TOOLSET` | `full` | Active toolset filter (`full`, `core`, `service`, `finance`, `ops`, `executive`, or comma-separated) |
| `CONNECTWISE_MAX_CONCURRENCY` | `4` | Max simultaneous outbound ConnectWise HTTP requests |
| `CONNECTWISE_MAX_RPM` | `40` | Smooth Token-Bucket pacer ceiling (`0` disables pacing) |
| `CONNECTWISE_CACHE_TTL_MS` | `300000` | Default L1 in-memory TTL cache duration (5 minutes) |
| `CONNECTWISE_DB_PATH` | `~/.connectwise-mcp/history.sqlite` | Path to local SQLite store (snapshots, L2 cache, recon history, mappings, write audit) |
| `CONNECTWISE_EXPORT_DIR` | `~/Downloads/connectwise-exports` | Output directory for CSV, Markdown, QBR, and Board Pack exports |
| `CONNECTWISE_AUDIT_LOG_PATH` | *(disabled)* | Optional JSONL file path for read-only request audit logging |
| `CONNECTWISE_HTTP_TOKEN` | *(auto-generated)* | Bearer token for `--http` Streamable HTTP mode |
| `CONNECTWISE_WEBHOOK_URL` | *(unset)* | Default Slack/Teams/Discord HTTPS webhook URL for `snapshot` / `digest` CLIs |
| `CONNECTWISE_ALLOW_SENSITIVE_ENDPOINTS` | `false` | Set `true` only if you intentionally need denylisted `GET` config endpoints |
| `CONNECTWISE_ENABLE_WRITES` | `false` | Enables opt-in controlled write mode (alternative to `--enable-writes`) |
| `CONNECTWISE_WRITE_SCOPES` | `notes,time` | Comma-separated write scopes (`notes`, `time`, `tickets`, `agreements`, `schedule`, `expenses`, or `all`) |
| `CONNECTWISE_WRITE_PROFILE` | *(active profile)* | Dedicated Keychain profile used exclusively for write calls |
| `CONNECTWISE_WRITE_ALLOWED_HOSTS` | *(any configured HTTPS host)* | Comma-separated allowlist of hostnames permitted for write calls (e.g. `staging.myconnectwise.net`) |

---

## 15. Real-World Usage Recipes

Copy and paste these prompts directly into Claude, Antigravity, Cursor, Codex, or Gemini:

- **Morning Service Desk Standup:**
  > *"Run a Morning Dispatch Brief excluding the Alerts and Patching boards — show unassigned tickets, SLA-at-risk items, technician workload balance, and today's calendar availability."*
- **Monthly Billing Leakage Sweep:**
  > *"Run `cw_billing_leakage_audit` for the last 30 days (excluding Alerts/Patching) and rank the top 10 revenue recovery opportunities with dollar impact."*
- **Portfolio Agreement Margin & EHR Review:**
  > *"Run `cw_agreement_profitability_matrix` for the last 90 days using $85/hr blended labor cost and highlight any underwater agreements (< 30% gross margin) vs. our top 10 star agreements."*
- **Executive Monthly Board Pack (Printable PDF):**
  > *"Generate our Internal Monthly Executive Board Pack (`cw_executive_board_pack`) for the past 30 days excluding Alerts and Patching, and save the printable HTML deck to my exports folder."*
- **Client-Safe QBR Preparation:**
  > *"Generate a client-safe QBR pack (`cw_generate_qbr_pack`) for Acme Corp covering the last 90 days, and verify zero internal notes or internal cost metrics are included."*
- **Pax8 ↔ ConnectWise License Reconciliation:**
  > *"Pull all active Microsoft 365 and SentinelOne subscriptions from our Pax8 MCP server and run `cw_reconcile_subscriptions` against ConnectWise Agreement Additions. Summarize total monthly underbilled leakage and save any company aliases we confirm."*
- **Service Desk Scorecard & Reopen Hygiene:**
  > *"Run a 30-day `cw_service_scorecard` and `cw_ticket_reopen_audit` on the Help Desk board to show Kill Rate, Same-Day Resolution %, true FCR %, and any tickets caught in tech ping-pong."*
- **Open the Visual Workspace:**
  > *"Open the ConnectWise interactive dashboard (`cw_open_dashboard`) on the Profitability Matrix view."*

---

## 16. Development, Testing & Troubleshooting

### Project Layout

```text
connectwise-mcp/
├── src/
│   ├── index.ts                  # CLI entrypoint (stdio & --http)
│   ├── api/                      # Read-only GET client, opt-in write client, pacer, cache, resolver, conditions
│   ├── catalog/                  # Compiled OpenAPI v2026.4 route index & security denylist
│   ├── cli/                      # credentials, doctor, install-client, install-schedule, snapshot, digest, webhook
│   ├── config/                   # Keychain, credential loader, 0600/O_NOFOLLOW fs helpers
│   ├── generated/                # Compiled catalog.json & single-file dashboard.html
│   ├── prompts/                  # 21 MCP workflow prompts with autocomplete
│   ├── resources/                # 6 static resources & 6 dynamic resource templates
│   ├── storage/                  # Native node:sqlite store (snapshots, L2 cache, recon, mappings, write_audit_log)
│   ├── tools/                    # 15 tool modules (68 read-only + 1 app-only + 12 opt-in write)
│   └── transport/                # Hardened Streamable HTTP transport
├── ui/                           # TypeScript source for the 35-view MCP App Dashboard
├── scripts/                      # compile-spec.ts, build-ui.ts, verify-readonly.ts
├── plugin/                       # Antigravity plugin manifest, SKILL.md, guardrails & logo
├── tests/                        # 15 Vitest suites (100% offline mocked, zero live writes)
└── CHANGELOG.md                  # Full release history (v1.2.0 – v4.3.0)
```

### Development Commands

```bash
# Recompile the 1,734-endpoint GET catalog from a newer ConnectWise OpenAPI JSON spec
npm run compile-spec -- /path/to/connectwise.json

# Build only the single-file interactive MCP App Dashboard HTML
npm run build-ui

# Run static read-only & zero-DELETE/PUT invariant verification
npm run verify:readonly

# Typecheck backend + strict DOM UI typecheck
npm run typecheck
npx tsc --ignoreConfig --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --lib ES2022,DOM --strict --skipLibCheck ui/dashboard.ts

# Full build & offline Vitest test suite
npm run build
npm test
```

### Troubleshooting

- **`401 Unauthorized` or `403 Forbidden` on specific modules:** Run `npm run doctor` to see which of the 14 modules failed, then grant **Inquire = All** for those modules on your ConnectWise API Security Role.
- **`429 Too Many Requests` (CloudFront WAF rate limit):** Lower `CONNECTWISE_MAX_RPM` (e.g. `25`) and `CONNECTWISE_MAX_CONCURRENCY` (e.g. `2`), and run `cw_server_diagnostics` to inspect `apiTelemetry.rateLimit429Count` and `l2CacheHits`.
- **Results show `pagination.truncated: true`:** Narrow your date range, filter by `boardName` / `companyName`, pass `excludeBoards` to push filtering server-side, or use `cw_export_data` (up to 5,000 rows).
- **Dashboard or Client Doesn't Reflect a Rebuild:** Run `npm run build` and restart the MCP client (or refresh MCP servers in Antigravity). Verify the live version and mode via `cw_server_diagnostics`.
- **Write tools aren't visible:** By design, write tools are hidden unless started with `--enable-writes` (and only tools matching `--write-scopes` are registered). Check `cw_server_diagnostics` → `writeMode`.

See [CHANGELOG.md](./CHANGELOG.md) for the complete version-by-version release history (`v1.2.0` through `v4.3.0`).

---

## License & Disclaimer

Licensed under the [MIT License](./LICENSE).

> **Trademark Disclaimer:** ConnectWise®, ConnectWise PSA™, ConnectWise Manage®, Pax8®, Microsoft 365®, SentinelOne®, Huntress®, and Datto® are registered trademarks of their respective owners. This is an independent, unofficial open-source project and is not affiliated with, endorsed by, or sponsored by ConnectWise, LLC or any third-party vendor.
