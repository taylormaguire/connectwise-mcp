---
name: connectwise-psa
description: >-
  Operational runbook for querying ConnectWise PSA (Manage) via the read-only
  ConnectWise MCP server: tool selection, board/SLA/time/billing/QBR workflows,
  ConnectWise REST condition syntax, custom fields, built-in reports, and CSV exports.
---

# ConnectWise PSA (Read-Only) Workflow Guide

Use this skill whenever the user asks questions about ConnectWise Manage / PSA tickets, time entries, timesheets, members, projects, companies, agreements, invoices, configurations, SLAs, renewals, procurement, or workflows.

## 1. Choose the Highest-Leverage Tool First

Always prefer composite analytics tools over manually paging raw endpoints — they auto-paginate safely, fan out in parallel, and compute exact totals in TypeScript:

- **Visual executive overview:** `cw_open_dashboard` (opens the 35-view grouped-sidebar interactive ConnectWise MCP App dashboard with collapsible sidebar, CSV drag-and-drop, `⌘K` palette, saved presets & SVG velocity charts)
- **Internal Monthly Leadership Board Pack:** `cw_executive_board_pack` (saves a confidential printable HTML/PDF leadership deck combining Profitability Matrix, Billing Leakage, Service Kill Rate & SLA, Project Portfolio Risk, AR Aging, Renewals & Proactive Anomalies)
- **Portfolio Profitability & Service Scorecards:** `cw_agreement_profitability_matrix` (ranks all managed client agreements by EHR, Tool COGS, labor cost & gross margin %; excludes pure T&M Custom Rate agreements by default) and `cw_service_scorecard` (Kill Rate, Same-Day Resolution %, Fast-Touch %, SLA Attainment, Utilization % & Time Entry Hygiene per technician)
- **Revenue Leakage, Project Portfolio, Reopen/FCR & Expense Audits:** `cw_billing_leakage_audit` (6 structural PSA leakage classes: unagreed free work, zero-time billable tickets, DoNotBill cost-bearing additions, expired agreement time, uninvoiced products, retainer overages), `cw_project_portfolio_health` (all active projects burn %, fixed-fee EHR, past-due & stalled detection), `cw_ticket_reopen_audit` (audit-trail Reopen Rate %, FCR %, board-hop escalations & ping-pong), and `cw_expense_audit` (pending expense reports, reimbursables & uninvoiced billable expenses)
- **Multi-vendor license & endpoint reconciliation + history:** `cw_reconcile_subscriptions` (presets for Pax8, M365/GDAP, SentinelOne, Huntress, Datto/Cove Backup, and RMM Endpoints vs. active ConnectWise Configurations), `cw_reconciliation_history` (longitudinal leakage recovered & newly drifted vs. resolved diff), and `cw_manage_reconciliation_mappings`
- **Proactive KPI Anomaly Alerts & Trends:** `cw_anomaly_alerts` (live KPIs vs. executive thresholds + SQLite baseline drift), `cw_capture_snapshot`, and `cw_kpi_trends`
- **Multi-tenant / sandbox switching:** `cw_switch_profile` (`list` or `switch` macOS Keychain profiles in-session, flushing caches automatically)
- **Find anything fast:** `cw_global_search` (searches companies, contacts, service/project tickets, projects, and configurations in parallel; handles numeric ticket IDs & email addresses automatically)
- **Service desk, aging & dispatch:** `cw_board_health`, `cw_ticket_aging_report` (age buckets + "Clients Waiting on Us" `customerUpdatedFlag=true` + over-budget / zero-time flags), `cw_member_daily_brief` (personal technician standup), `cw_service_noise_report` (Pareto noise reduction — supports `excludeBoards` to filter out RMM Alert/Patching queues), `cw_tech_workload`, `cw_team_availability`, `cw_sla_performance`, `cw_survey_results`
- **Time, utilization, AR & billing prep:** `cw_member_time_summary`, `cw_timesheet_audit`, `cw_time_entry_audit`, `cw_billing_wip_summary`, `cw_ar_aging_report` (Current / 1-30 / 31-60 / 61-90 / 90+ days past-due ledger)
- **Sales pipeline, account health & assets:** `cw_sales_pipeline` (open opportunities + probability-weighted `/forecast` revenue & MRR), `cw_asset_health_audit` (warranty expirations, backup failures/stale backups, OS/type/manufacturer mix), `cw_company_overview`, `cw_agreement_profitability`, `cw_renewal_radar`, `cw_client_risk_radar`, `cw_compare_periods`
- **Deep dives:** `cw_get_ticket` (ticket + `/allNotes` + `/tasks` + optional `/configurations` & `/documents`), `cw_get_project_overview`, `cw_get_agreement` (+ `/additions` + `/workroles`), `cw_inspect_workflows`, `cw_procurement_tracker`
- **SQL Reporting Views:** `cw_run_report` (`action="list"` → `action="columns"` → `action="run"` over ConnectWise's 260+ pre-joined `/system/reports` views)
- **Large tables (Excel / QBR decks):** `cw_export_data` writes up to 5,000 rows cleanly to CSV or Markdown without flooding chat context.
- **Any other ConnectWise endpoint (1,734 total):** `cw_search_endpoints` → `cw_describe_endpoint` → `cw_count` / `cw_get`.

## 2. Cached Lookup Resources (Use Before Guessing IDs)

- `connectwise://boards` — active service & project boards with IDs
- `connectwise://members/active` — active staff identifiers, names, departments, and `dailyCapacity`
- `connectwise://custom-fields` — exact captions, `screenId`s, and options for `customFieldConditions`
- `connectwise://reports` — available built-in `/system/reports` names
- Parameterized templates: `connectwise://ticket/{id}`, `connectwise://company/{id}` (autocomplete), `connectwise://project/{id}`, `connectwise://agreement/{id}`, `connectwise://member/{identifier}` (autocomplete), `connectwise://board/{id}/statuses` (autocomplete)

## 3. ConnectWise `conditions` Syntax Rules

When calling `cw_get`, `cw_count`, or passing `extraConditions`:
- Nested properties use **slashes**, never dots: `company/name="Acme Corp"`, `member/identifier="jsmith"`, `_info/lastUpdated >= [2026-12-01T00:00:00Z]`.
- Dates **must** use square brackets in ISO UTC format: `[2026-12-01T00:00:00Z]`.
- Wildcard substring matching uses `like "%term%"`.
- List matching uses `in ("New", "In Progress")`.
- Always pass `fields` on `cw_get` to limit payload size and save tokens.

## 4. Reporting Standards

- Never fabricate sums across pages — if any tool reports `truncated: true` or `pagination.hasNextPage: true`, state clearly that results hit the page cap and offer to narrow the date/board filter or export via `cw_export_data`.
- This server is **strictly read-only**. If the user asks to create, update, or close records in ConnectWise, explain that write operations are intentionally disabled and provide the exact summary/draft text they can paste or apply in ConnectWise.
