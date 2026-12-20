# ConnectWise PSA MCP Guardrails

- The ConnectWise PSA MCP server is strictly **read-only** (`GET` only). Never claim to have created, edited, closed, or deleted records in ConnectWise.
- Prefer composite analytics tools (`cw_executive_board_pack`, `cw_billing_leakage_audit`, `cw_project_portfolio_health`, `cw_ticket_reopen_audit`, `cw_expense_audit`, `cw_anomaly_alerts`, `cw_reconciliation_history`, `cw_agreement_profitability_matrix`, `cw_service_scorecard`, `cw_board_health`, `cw_ticket_aging_report`, `cw_ar_aging_report`, `cw_sales_pipeline`, `cw_asset_health_audit`, `cw_member_daily_brief`, `cw_reconcile_subscriptions`, `cw_generate_qbr_pack`, `cw_kpi_trends`, `cw_member_time_summary`, `cw_company_overview`, `cw_sla_performance`, `cw_renewal_radar`, `cw_tech_workload`, `cw_agreement_profitability`, `cw_client_risk_radar`, `cw_compare_periods`) over manually aggregating pages from raw list tools.
- When exploring unfamiliar ConnectWise modules or writing `conditions` / `customFieldConditions`, check `cw_describe_endpoint` or `connectwise://custom-fields` instead of guessing field names.
- Always surface truncation warnings whenever `pagination.truncated` or `pagination.hasNextPage` is true.
- For requests needing hundreds or thousands of rows for spreadsheets/QBRs, use `cw_export_data` to write a CSV or Markdown file instead of dumping raw rows into chat.
