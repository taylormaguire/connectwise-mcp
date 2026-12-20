export type ToolsetName = 'full' | 'core' | 'service' | 'finance' | 'ops' | 'executive';

const DISCOVERY_TOOLS = [
  'cw_list_domains',
  'cw_search_endpoints',
  'cw_describe_endpoint',
  'cw_get',
  'cw_count',
] as const;

export const TOOLSET_DEFINITIONS: Record<Exclude<ToolsetName, 'full'>, readonly string[]> = {
  core: [
    ...DISCOVERY_TOOLS,
    'cw_global_search',
    'cw_list_members',
    'cw_list_timesheets',
    'cw_list_time_entries',
    'cw_list_tickets',
    'cw_get_ticket',
    'cw_list_projects',
    'cw_get_notes',
    'cw_list_companies',
  ],
  service: [
    ...DISCOVERY_TOOLS,
    'cw_open_dashboard',
    'cw_global_search',
    'cw_list_members',
    'cw_list_tickets',
    'cw_get_ticket',
    'cw_list_projects',
    'cw_list_project_tickets',
    'cw_get_notes',
    'cw_list_companies',
    'cw_list_contacts',
    'cw_list_schedule_entries',
    'cw_list_configurations',
    'cw_board_health',
    'cw_get_project_overview',
    'cw_project_portfolio_health',
    'cw_team_availability',
    'cw_tech_workload',
    'cw_sla_performance',
    'cw_service_noise_report',
    'cw_ticket_aging_report',
    'cw_ticket_reopen_audit',
    'cw_member_daily_brief',
    'cw_asset_health_audit',
    'cw_kpi_trends',
    'cw_anomaly_alerts',
    'cw_service_scorecard',
    'cw_survey_results',
    'cw_search_knowledge_base',
    'cw_list_documents',
    'cw_inspect_workflows',
    'cw_export_data',
  ],
  finance: [
    ...DISCOVERY_TOOLS,
    'cw_open_dashboard',
    'cw_global_search',
    'cw_list_members',
    'cw_list_timesheets',
    'cw_list_time_entries',
    'cw_list_companies',
    'cw_list_agreements',
    'cw_get_agreement',
    'cw_list_invoices',
    'cw_list_expenses',
    'cw_list_opportunities',
    'cw_run_report',
    'cw_member_time_summary',
    'cw_timesheet_audit',
    'cw_time_entry_audit',
    'cw_agreement_profitability',
    'cw_agreement_profitability_matrix',
    'cw_billing_wip_summary',
    'cw_billing_leakage_audit',
    'cw_expense_audit',
    'cw_ar_aging_report',
    'cw_sales_pipeline',
    'cw_reconcile_subscriptions',
    'cw_reconciliation_history',
    'cw_manage_reconciliation_mappings',
    'cw_renewal_radar',
    'cw_company_overview',
    'cw_export_data',
  ],
  ops: [
    ...DISCOVERY_TOOLS,
    'cw_open_dashboard',
    'cw_global_search',
    'cw_list_companies',
    'cw_list_contacts',
    'cw_list_configurations',
    'cw_list_agreements',
    'cw_get_agreement',
    'cw_list_documents',
    'cw_procurement_tracker',
    'cw_inspect_workflows',
    'cw_get_audit_trail',
    'cw_run_report',
    'cw_company_overview',
    'cw_board_health',
    'cw_team_availability',
    'cw_tech_workload',
    'cw_service_noise_report',
    'cw_ticket_aging_report',
    'cw_ticket_reopen_audit',
    'cw_project_portfolio_health',
    'cw_asset_health_audit',
    'cw_member_daily_brief',
    'cw_reconcile_subscriptions',
    'cw_reconciliation_history',
    'cw_manage_reconciliation_mappings',
    'cw_billing_leakage_audit',
    'cw_expense_audit',
    'cw_generate_qbr_pack',
    'cw_executive_board_pack',
    'cw_capture_snapshot',
    'cw_kpi_trends',
    'cw_anomaly_alerts',
    'cw_service_scorecard',
    'cw_agreement_profitability_matrix',
    'cw_switch_profile',
    'cw_renewal_radar',
    'cw_export_data',
    'cw_server_diagnostics',
  ],
  executive: [
    ...DISCOVERY_TOOLS,
    'cw_open_dashboard',
    'cw_global_search',
    'cw_company_overview',
    'cw_get_project_overview',
    'cw_project_portfolio_health',
    'cw_board_health',
    'cw_member_time_summary',
    'cw_timesheet_audit',
    'cw_time_entry_audit',
    'cw_expense_audit',
    'cw_agreement_profitability',
    'cw_agreement_profitability_matrix',
    'cw_billing_wip_summary',
    'cw_billing_leakage_audit',
    'cw_team_availability',
    'cw_sla_performance',
    'cw_service_noise_report',
    'cw_ticket_aging_report',
    'cw_ticket_reopen_audit',
    'cw_ar_aging_report',
    'cw_sales_pipeline',
    'cw_asset_health_audit',
    'cw_member_daily_brief',
    'cw_reconcile_subscriptions',
    'cw_reconciliation_history',
    'cw_manage_reconciliation_mappings',
    'cw_generate_qbr_pack',
    'cw_executive_board_pack',
    'cw_capture_snapshot',
    'cw_kpi_trends',
    'cw_anomaly_alerts',
    'cw_service_scorecard',
    'cw_switch_profile',
    'cw_renewal_radar',
    'cw_tech_workload',
    'cw_survey_results',
    'cw_client_risk_radar',
    'cw_compare_periods',
    'cw_run_report',
    'cw_export_data',
    'cw_server_diagnostics',
  ],
};

export const VALID_TOOLSET_NAMES: readonly ToolsetName[] = [
  'full',
  'core',
  'service',
  'finance',
  'ops',
  'executive',
];

/**
 * Resolves a toolset specification (e.g. "full", "core", "service,finance")
 * into a Set of allowed tool names, or undefined when all tools ("full") are enabled.
 */
export function resolveAllowedTools(spec?: string): Set<string> | undefined {
  const raw = (spec ?? process.env.CONNECTWISE_TOOLSET ?? 'full').trim().toLowerCase();
  if (!raw || raw === 'full' || raw === 'all') {
    return undefined;
  }

  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 0 || parts.includes('full') || parts.includes('all')) {
    return undefined;
  }

  const allowed = new Set<string>();
  for (const part of parts) {
    if (Object.hasOwn(TOOLSET_DEFINITIONS, part)) {
      for (const toolName of TOOLSET_DEFINITIONS[part as Exclude<ToolsetName, 'full'>]) {
        allowed.add(toolName);
      }
    } else {
      throw new Error(
        `Unknown toolset "${part}". Valid toolsets: ${VALID_TOOLSET_NAMES.join(', ')} (comma-separated combinations supported).`
      );
    }
  }

  return allowed;
}
