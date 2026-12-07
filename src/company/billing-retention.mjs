// Only unowned ingress/access rows with no usage are subject to log retention.
// Keep this predicate identical for synchronous and native PostgreSQL cleanup.
const identityColumns = [
  'user_id',
  'vm_owner_user_id',
  'vm_id',
  'account_id',
  'final_account_id',
  'api_key_id',
  'usage_account_id',
]
const billingColumns = [
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
  'cache_creation_5m_tokens',
  'cache_creation_1h_tokens',
  'image_input_tokens',
  'image_output_tokens',
  'web_search_requests',
  'input_cost',
  'output_cost',
  'cache_read_cost',
  'cache_creation_cost',
  'web_search_cost',
  'image_cost',
  'total_cost',
  'actual_cost',
  'advisor_cost',
]

export const NON_BILLING_USAGE_SQL = [
  ...identityColumns.map((column) => `NULLIF(${column}, '') IS NULL`),
  'image_usage IS NULL',
  'advisor_usage IS NULL',
  ...billingColumns.map((column) => `COALESCE(${column}, 0) = 0`),
].join(' AND ')
