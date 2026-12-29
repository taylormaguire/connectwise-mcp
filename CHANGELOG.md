# Changelog

All notable changes to the ConnectWise PSA MCP Server (`connectwise-mcp`) are documented in this file.

## [4.4.4] — 2026-12-29

### Security
- **Active ArtPrompt & Indirect Prompt-Injection Detector (`prompt-guard.ts`):** Non-destructively scans external ConnectWise responses across MCP tools and `connectwise://ticket/{id}` / `company/{id}` / `project/{id}` resources for visible instruction overrides, LLM role-delimiter spoofing, MCP write-tool coercion, and multi-line **ArtPrompt ASCII-art** banners, automatically attaching a `_securityWarning` boundary directive without altering legitimate IT data.
- **23 Sensitive Credential GET Families Denylisted + Field-Level Redaction:** Added 13 newly identified password/encryption-key/API-member ConnectWise GET families (`ePayConfigurations`, `managementItSolutions`, `managedDevicesIntegrations`, `imaps`, `integratorlogins`, `ldapConfigurations`, `managementNetworkSecurities`, `ticketSyncs`, `reportingServices`, `onPremiseSearchSetting`, `apiMembers`, portal `invoiceSetups`, `managedDeviceAccounts`) to `BLOCKED_ENDPOINT_PATTERNS` (checked upfront with double-slash rejection), and added automatic credential-field redaction in `pruneResponseData()` (covering `cw_export_data` too).
- **IPv4-Mapped IPv6 Hex SSRF Fix (`net-safe.ts`):** Added an exact 8-group IPv6/IPv4 classifier closing Node URL hex-normalization SSRF bypasses (`[::ffff:7f00:1]`, `[::ffff:a9fe:a9fe]`, NAT64 `64:ff9b::`, 6to4 `2002::`, full `fe80::/10`, multicast, and AWS IPv6 IMDS `fd00:ec2::254`) across webhooks, async DNS checks, and `CONNECTWISE_BASE_URL`, plus webhook secret-URL redaction on network errors.
- **Emoji Steganography, Outbound AI-Worm Guard & DLP Hardening:** Extended invisible Unicode stripping to Variation Selectors Supplement (`U+E0100–U+E01EF`), soft hyphens (`U+00AD`), line/paragraph separators, and Hangul invisible fillers; blocked outbound write payloads carrying invisible smuggling (`assertNoOutboundSmuggling`); closed `cw_get` `text/*` download DLP bypass and RFC 5987 percent-encoded filename smuggling (`prod%2Eenv%2Etxt`); blocked `cw_create_ticket.initialDescription` under `--internal-notes-only`; added LibreOffice `|` DDE + soft-hyphen pre-stripping to CSV exports; fixed `cwString()` trailing-backslash quote breakout; and added recursion depth caps (`MAX_PRUNE_DEPTH = 40`, `MAX_PAYLOAD_DEPTH = 32`), 8,192-char query caps, bounded PEM redaction regexes, and absolute `/bin/launchctl`.
- **ARTEX Autonomous-Loop & Annotation Hardening:** Changed `cw_switch_profile` annotation to `readOnlyHint: false` so MCP clients require approval before pivoting tenants; added cumulative per-session write ceiling (`--max-writes-per-session` / `CONNECTWISE_MAX_WRITES_PER_SESSION`, default `100`); added `highImpactWarning` dry-run alerts on ticket closures and major billing drops (`>= $250/mo` or zeroing qty/price); guarded `CLI_SUBCOMMANDS` with `Object.hasOwn`; added `--token` CLI `ps` warning; and locked `prompt-guard.ts` + `net-safe.ts` invariants into `npm run verify:readonly`.

### Documentation
- Added dedicated **Important Guidance for Users & AI Agents** section to `README.md` (recommended hardened launch profiles, `_securityWarning` / `highImpactWarning` handling, client-safe QBR vs. confidential Board Pack guidance, and agent operational boundaries) and synced `plugin/rules/AGENTS.md`.

## [4.4.3] — 2026-12-29

### Security
- **Webhook Mention & Phishing-Link Sanitization (`webhook.ts`, `digest.ts`):** Added `sanitizeWebhookText()` escaping Slack `mrkdwn` (`&`, `<`, `>` to neutralize `<!channel>`/`<!here>`/`<https://...|spoof>`), setting Discord `allowed_mentions: { parse: [] }` while defanging `@everyone`/`@here`/Markdown links, defanging Teams Markdown links, and sanitizing all interpolated PSA fields in terminal/Markdown digests.
- **MCP Prompt & Resource Injection Hardening (`prompts/register.ts`, `resources/register.ts`):** Wrapped all 21 MCP prompts and autocomplete callbacks with `sanitizePromptArg()` (stripping hidden Unicode Tags, BiDi overrides, ANSI escapes, newlines, quotes, and backticks), enforced strict numeric validation on `projectId`, sanitized `connectwise://boards`/`members/active`/`reports` resources, and enforced `lstatSync` regular non-symlink + 5 MiB size limit on `CONNECTWISE_APP_HTML`.
- **SQLite Rollback Patch Allowlist (`cw_rollback_write`):** Validated stored `_rollback` descriptors against `ALLOWED_ROLLBACK_FIELDS_BY_ROUTE` so tampered local audit entries cannot inject `op="remove"` or unallowlisted JSON Patch paths (e.g. `/company`).
- **Cloud IMDS SSRF & Local Storage Hardening:** Blocked cloud metadata/link-local hosts (`169.254.0.0/16`, `metadata.google.internal`, `fe80::`, `fd00:ec2::254`) in `normalizeBaseUrl()`; disabled `ReadOnlyAuditLogger` automatically in `--ephemeral` zero-disk mode (and redacted/sanitized logged error strings); respected `CONNECTWISE_DISABLE_L2_CACHE` in `digest`/`snapshot` CLIs; capped SQLite L2 `metadata_cache` at 500 entries; stripped BiDi/Unicode Tags in QBR & Board Pack `escHtml()` + added `object-src 'none'` to Board Pack CSP; enforced `lstatSync` non-symlink + 64 KiB cap checks on Windows DPAPI vault files & `profiles.json`; added `--lock-profile`, `--internal-notes-only`, and `--write-min-delay-ms` to `install-client`; and locked webhook & Unicode sanitizer invariants into `npm run verify:readonly`.

## [4.4.2] — 2026-12-29

### Security
- **Invisible Unicode / ASCII Smuggling & ANSI Escape Sanitization:** Added automatic recursive sanitization (`stripHiddenUnicode` / `sanitizeUntrustedString`) stripping **Unicode Tag smuggling (`U+E0000–U+E007F`)**, **BiDi Trojan-Source overrides/isolates (`U+202A–U+202E`, `U+2066–U+2069`)**, zero-width ASCII keyword-splitters, and **ANSI/OSC-8 terminal escape sequences** across all pruned PSA responses, SQL reports, document text previews (with `securityNotice` alerts when stripped), and tool responses/errors — while preserving accents, CJK, and emoji ZWJ ligatures.
- **ARTEX-Style Autonomous Loop & Multi-Tenant Hardening:**
  - Added dedicated sliding-window per-minute write ceiling (`--max-writes-per-minute` / `CONNECTWISE_MAX_WRITES_PER_MINUTE`, default `12`) enforced across single and batch write executions.
  - Added opt-in human-review confirmation cooldown (`--write-min-delay-ms` / `CONNECTWISE_WRITE_MIN_DELAY_MS`, `0..60000` ms) with automatic token revocation after 3 premature spin-loop attempts.
  - Added opt-in client-facing communication lock (`--internal-notes-only` / `CONNECTWISE_INTERNAL_NOTES_ONLY=true`) hard-blocking customer-visible ticket/time notes and client email notifications even when `--enable-writes` is active.
  - Added opt-in cross-tenant switching lock (`--lock-profile` / `CONNECTWISE_LOCK_PROFILE=true`) disabling in-session `cw_switch_profile` pivoting in stdio mode.
- **Streamable HTTP Hardening:** Added per-IP authenticated request rate limiting (`--http-max-rpm` / `CONNECTWISE_HTTP_MAX_RPM`, default `120` req/min with `429` + `Retry-After`), added `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` headers, and fixed `GET /health` to accurately report `mode: "controlled-write-opt-in"` when `--enable-writes` is enabled.
- **Expanded Document DLP & Defense-in-Depth Guards:** Expanded `redactInlineSecrets()` to cover AWS keys (`AKIA`/`ASIA`), GitHub PATs, Slack tokens, Stripe keys, OpenAI/Anthropic-style `sk-` keys, JWTs, and JSON/camelCase secret fields; added local-URI scheme & traversal validation in Dashboard `openFileInAuxPane`; blocked prototype-pollution column names in `formatConnectWiseReport()`; bounded `parseLinkHeader()` page integers (`1..100000`); and enforced early row caps in `parseVendorCsv()`.

## [4.4.1] — 2026-12-29

### Security
- **Cross-Profile Rollback Isolation (`cw_rollback_write`):** Enforced strict profile matching (`record.profile === activeWriteProfile`) so an audit ID from one profile (e.g. `sandbox`) can never stage or execute an inverse `PATCH` against another profile.
- **Webhook DNS-Rebinding / Private-IP SSRF Protection:** Added async `dns.promises.lookup(..., { all: true })` verification (`assertPublicDnsHost`) before outbound webhook `POST` requests, blocking domains resolving to private, loopback, link-local, CGNAT, or IPv6 ULA/mapped addresses.
- **Streamable HTTP Request Body Cap (`413 Payload Too Large`):** Enforced a strict 1 MiB body limit across both `Content-Length` headers and chunked request streams to mitigate memory-exhaustion DoS, plus idle keep-alive cleanup on shutdown.
- **Windows DPAPI Binary Path & Vault Containment:** Resolved PowerShell via absolute `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` to prevent PATH/CWD binary hijacking and added explicit vault directory containment checks.
- **Symlink Guard Across `connectwise-mcp purge`:** Enforced `lstatSync` regular-file checks (refusing symlinks) on every purge target (`history.sqlite`, `-wal`/`-shm`, `profiles.json`, `audit.jsonl`, exports, and logs).
- **Bounded Streaming Write Responses & CSP / CI Hardening:** Switched write-client response reading to a streaming 2 MiB bounded reader, added `base-uri 'none'; form-action 'none'; object-src 'none'` to QBR and Dashboard CSP headers, set minimal `permissions: { contents: read }` in GitHub Actions CI, added indirect prompt-injection warnings in server instructions & `SECURITY.md`, and resolved the transitive `hono` advisory (`npm audit` → 0 vulnerabilities).

### Changed
- **Node.js `>= 22.13.0` is now required** (was `>= 20.0.0`). The local SQLite store uses `node:sqlite`, which Node 20 lacks and Node 22.5–22.12 only offers behind a flag, so the server could not start there. `doctor` warns below 22.13, and a failed start names the version that is needed.

### Fixed
- **Dashboard project rows:** Clicking a project in Project Portfolio or in the Board Pack's Critical Projects opens its Project Health view. When the list was called straight from chat, project rows open in the side drawer, as tickets and agreements do.
- **Reconciliation vendor list:** Offers the vendor names `cw_reconcile_subscriptions` has keyword presets for (`pax8`, `m365_gdap`, `sentinelone`, `huntress`, `datto_cove`, `rmm_endpoints`) with readable labels, plus "Other vendor". `microsoft365`, `ninjaone` and `datto` matched no preset.
- **Reconciliation CSV input:** Stays available below a comparison, and loading a file no longer resets a vendor that was just picked.

## [4.4.0] — 2026-12-23

### Added
- **Cross-Platform Encrypted OS Credential Vault (Zero Native C++ Deps):** Extended `connectwise-mcp setup-credentials` / `credentials` beyond macOS Keychain to natively support **Windows DPAPI (`CurrentUser`)** (encrypted blobs stored under `%LOCALAPPDATA%\connectwise-mcp\vault\<profile>.dpapi`, piped via stdin) and **Linux freedesktop Secret Service (`secret-tool`)** for GNOME Keyring / KWallet (piped via stdin, never in `ps`), falling back cleanly to `CONNECTWISE_*` environment variables on headless servers.
- **Opt-In Zero-Disk Ephemeral Mode (`--ephemeral` / `CONNECTWISE_EPHEMERAL=true`):** Forces SQLite to `:memory:`, disables persistent L2 disk caching, blocks `cw_export_data` / `cw_app_export_table` / `digest --save` disk writes, and skips writing HTML files on `cw_generate_qbr_pack` & `cw_executive_board_pack` while still returning full structured JSON inline.
- **Opt-In Rolling Retention & Secure SQLite Scrubbing (`--retention-days <N>` / `CONNECTWISE_RETENTION_DAYS`, `--disable-l2-cache` / `CONNECTWISE_DISABLE_L2_CACHE=true`):** Always enables `PRAGMA secure_delete = ON` so deleted SQLite cells are zeroed, automatically cleans expired `metadata_cache` entries on open/close, and prunes historical snapshots, reconciliation runs, and write audit logs older than `N` days + `VACUUM` when configured (preserving user `vendor_mappings`).
- **One-Command Local Data Wipe CLI (`connectwise-mcp purge`):** Securely zeroes SQLite tables (`PRAGMA secure_delete = ON` + `VACUUM`) before unlinking `history.sqlite` / `-wal` / `-shm`, with `--dry-run`, `--cache-only`, `--include-exports`, `--include-logs`, `--all`, and `--yes` options (never touches ConnectWise PSA or OS vault credentials).
- **Installer & Diagnostics Integration:** Added `--ephemeral`, `--retention-days`, and `--disable-l2-cache` flags to `install-client` and surfaced `privacyControls` (including active OS credential vault backend) in `cw_server_diagnostics`.

## [4.3.1] — 2026-12-23

### Added
- **Open-Source Governance & Security Templates:** Added `SECURITY.md` (with GitHub Private Vulnerability Reporting), `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, YAML Issue Forms (`.github/ISSUE_TEMPLATE/`), PR checklist template, and weekly Dependabot updates.
- **Documentation Polish:** Overhauled `README.md` for readability while keeping full 81-tool coverage, adding Windows/Linux `"env"` setup examples, ConnectWise regional/self-hosted base URLs, dry-run/confirm/rollback & universal discovery examples, explicit MIT "AS IS" / no-warranty notices, and ConnectWise® trademark disclaimers.

### Changed
- Updated `@modelcontextprotocol/sdk` (`1.32.2` → `1.32.3`), `@modelcontextprotocol/ext-apps` (`2.0.4` → `2.2.0`), `typescript` (`6.0.2` → `7.1.2`), `tsx` (`4.21.0` → `4.23.16`), `@types/node` (`26.6.11` → `26.6.12`), and CI actions (`actions/checkout@v7`, `actions/setup-node@v7`).
- Normalized `package.json` `bin` path (`dist/index.js`) via `npm pkg fix`.

## [4.3.0] — 2026-12-19

### Added
- **Batch Reconciliation Plan & Apply (`cw_batch_reconciliation_update`, scope `agreements`):** Consolidates up to 25 `update_addition` and `create_addition` actions into a single financial-impact dry-run preview (`totalMonthlyRevenueDelta`, `totalMonthlyCostDelta`, per-item diffs) protected by a single-use HMAC batch token (`cwbatch_...`). Executes sequentially with per-item `_info.lastUpdated` optimistic concurrency verification and per-item SQLite `write_audit_log` + rollback entries.
- **One-Click Safe Rollback (`cw_rollback_write`):** Reads saved `_rollback` inverse-PATCH metadata from local SQLite `write_audit_log` for any executed `PATCH` write (`cw_update_ticket`, `cw_update_project_ticket`, `cw_apply_reconciliation_update`, or patched items in `cw_batch_reconciliation_update`), verifies active scope and `_info.lastUpdated` optimistic concurrency, previews the revert diff (`dryRun: true`), and restores prior field values on confirm.
- **Three Final Safe Opt-In Write Tools (zero `DELETE`/`PUT`):**
  - `cw_update_project_ticket` (`tickets` scope): safe JSON Patch updates for project tickets with optimistic concurrency and rollback capture.
  - `cw_create_schedule_entry` (`schedule` scope): schedules dispatch calendar entries while automatically checking `GET /schedule/entries` for overlapping member bookings during dry-run.
  - `cw_create_expense_entry` (`expenses` scope): records expense entries with positive-amount validation and mandatory audit notes.
- **Write-Aware Dashboard UI (`ui/dashboard.ts`):** Completely hidden in default read-only mode. When `--enable-writes` is active, displays an amber `Write Mode: <scopes>` header badge, unlocks the **Write Audit** workspace tab (`cw_write_audit_log`), and adds a two-step **Preview Dry-Run Note → Confirm & Post Internal Note** composer inside the Ticket Slide-Over Drawer (when `notes` scope is enabled).
- **Release Packaging:** Added `CHANGELOG.md` and explicit `package.json` `files` manifest (`dist`, `README.md`, `CHANGELOG.md`, `plugin`).

### Changed
- Expanded `VALID_WRITE_SCOPES` to 6 scopes (`notes`, `time`, `tickets`, `agreements`, `schedule`, `expenses`) while keeping `DEFAULT_WRITE_SCOPES = ['notes', 'time']` and keeping writes **strictly OFF by default** (`69` read-only tools, `0` write tools).
- `cw_write_audit_log` now returns interactive dashboard metadata (`_view: 'write_audit_log'`) and `rollbackEligible` indicators on executed `PATCH` entries.
- `cw_open_dashboard` includes `writeMode` status (`{ enabled: false }` by default) so the UI dynamically adapts without hardcoding write actions.

## [4.2.0] — 2026-12-19

### Added
- **Isolated Opt-In Controlled Write Layer (strictly OFF by default):** Dedicated `ConnectWiseWriteClient` (`src/api/write-client.ts`) enforcing strict `POST`/`PATCH` route allowlists (zero `DELETE`/`PUT`), per-scope gating (`--enable-writes`, `--write-scopes`, `--write-profile`), optional `CONNECTWISE_WRITE_ALLOWED_HOSTS` sandbox host guard, mandatory `dryRun: true` default, single-use payload-bound HMAC `confirmToken` (5-minute TTL), `_info.lastUpdated` optimistic concurrency, and mandatory bearer auth in HTTP write mode.
- **SQLite `write_audit_log` & Initial 6 Write Tools (`src/tools/writes.ts`):** `cw_write_audit_log`, `cw_add_ticket_note`, `cw_add_project_note`, `cw_create_time_entry`, `cw_create_ticket`, `cw_update_ticket`, and `cw_apply_reconciliation_update`.
- **Installer Write Support:** Added `--enable-writes`, `--write-scopes`, and `--write-profile` flags to `npm run install-client`.

## [4.1.0] — 2026-12-19

### Added
- **Internal Monthly Executive Board Pack (`cw_executive_board_pack`):** Generates confidential internal leadership printable HTML/PDF decks combining Profitability Matrix, Billing Leakage, Service Scorecard, Project Portfolio Health, AR Aging, Renewals, and Proactive Anomaly Alerts.
- **35-View Grouped-Sidebar Dashboard Overhaul:** Reorganized the MCP App UI into 5 collapsible workspace groups with CSV drag-and-drop reconciliation and live progress bar.
- **Expanded Client Installer & macOS Scheduler:** Added `cursor`, `windsurf`, and `vscode` installer targets plus native macOS `launchd` scheduler CLI (`npm run install-schedule`) for automated daily KPI snapshots and morning/weekly Slack/Teams digests.

## [4.0.0] — 2026-12-19

### Added
- **Autonomous Read-Only PSA Audits:** `cw_billing_leakage_audit`, `cw_project_portfolio_health`, `cw_ticket_reopen_audit`, and `cw_expense_audit`.
- **Multi-Vendor Reconciliation Presets & History:** Presets for Pax8, M365 GDAP, SentinelOne, Huntress, Datto/Cove Backup, and RMM Endpoints vs. Active Configurations, plus longitudinal recovery tracking (`cw_reconciliation_history`).
- **Proactive KPI Anomaly Alerts & Webhooks:** `cw_anomaly_alerts` plus SSRF-hardened Slack Block Kit / Teams Adaptive Card / Discord CLI webhooks (`src/cli/webhook.ts`).
- **Performance & Protocol Upgrades:** Persistent SQLite L2 metadata cache (`metadata_cache`), smooth `TokenBucketPacer` (`CONNECTWISE_MAX_RPM`), MCP `notifications/progress`, `completion/complete` autocomplete, `connectwise://agreement/{id}` resource template, static CI read-only verifier (`npm run verify:readonly`), and GitHub Actions CI workflow.

## [3.6.0] — 2026-12-19

### Added
- **Executive BI Tools:** `cw_agreement_profitability_matrix` (portfolio EHR, Tool COGS, Labor Cost, Gross Margin %) and `cw_service_scorecard` (Kill Rate, Same-Day Resolution, Fast-Touch %, SLA, Utilization & Hygiene %).
- **Enterprise Security & Performance Hardening:** Parallel `lastPage` pagination, shared `429` fast-fail circuit breaker, `redirect: 'manual'` origin/base-path checks, percent-encoded path traversal blocking, formula-injection-safe CSV, `0700`/`0600` `O_NOFOLLOW` writes, and hardened Streamable HTTP transport.

## [3.5.0] — 2026-12-18

### Added
- Pax8/vendor license reconciliation (`cw_reconcile_subscriptions`, `cw_manage_reconciliation_mappings`), client-safe HTML/PDF QBR pack generator (`cw_generate_qbr_pack`), native SQLite KPI snapshots & velocity trends (`cw_capture_snapshot`, `cw_kpi_trends`), headless `snapshot` & `digest` CLIs, in-session multi-profile switcher (`cw_switch_profile`), and 26-view dashboard with SVG charts, presets & `⌘K` palette.

## [3.0.0] — 2026-12-18

### Added
- In-flight cache coalescing, 5 MSP intelligence tools (`cw_ticket_aging_report`, `cw_ar_aging_report`, `cw_sales_pipeline`, `cw_asset_health_audit`, `cw_member_daily_brief`), 23-view dashboard, and 12 workflow prompts.

## [2.2.0] — 2026-12-18

### Added
- Bounded concurrency limiter, API latency/cache telemetry, ticket configurations/documents, and 18-tab dashboard with SVG gauges & "Pin to Chat".

## [2.1.0] — 2026-12-18

### Added
- `*_href` bloat stripping, additions-backed MRR calculations, `excludeBoards` server-side pushdown, `cw_service_noise_report`, and 17-view sortable/filterable/exportable dashboard.

## [2.0.0] — 2026-12-18

### Added
- Interactive MCP App dashboards (`ui://connectwise/dashboard.html`), 7 executive analytics tools, `cw_export_data` (CSV/MD), custom fields resource, and Antigravity plugin packaging.

## [1.2.0] — 2026-12-18

### Added
- Initial strictly read-only ConnectWise PSA MCP server covering all 1,734 `GET` endpoints across 12 domains compiled from OpenAPI `v2026.4`, macOS Keychain credential store, `doctor` permission probe, and core curated tools.
