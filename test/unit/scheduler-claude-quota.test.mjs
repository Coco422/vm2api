import assert from 'node:assert/strict'
import test from 'node:test'
import { createSchedulerRuntime } from '../../src/lib/scheduler/scheduler-runtime.mjs'

const NOW = Date.parse('2026-11-29T03:20:00Z')
const FUTURE = new Date(NOW + 3_600_000).toISOString()

function fixture({ headers, official = {}, quota = {}, override = null, tier = 'pro' } = {}) {
  const vm = {
    id: 'vm-quota',
    owner_user_id: 'tenant-a',
    status: 'running',
    schedulable: true,
    proxy: { host: '127.0.0.1', port: 1080 },
    claude: { account_uuid: 'acct-quota', account_tier: tier },
    policy: { quota: override },
  }
  const account = {
    account_id: 'acct-quota',
    vm_id: vm.id,
    status: 'active',
    unified: { ...official, official, headers },
  }
  const routing = { quota: { block_on_5h: false, block_on_7d: false, ...quota } }
  const runtime = createSchedulerRuntime({
    cfg: { paths: { project: '' } },
    getDb: () => null,
    getVms: () => [vm],
    getRoutingConfig: () => routing,
    accountQuota: { snapshot: () => ({ accounts: [account] }) },
    telemetryIntervalMs: 0,
  })
  const update = () => runtime.buildTelemetryBatch({ now: NOW })[0]
  return { runtime, account, vm, routing, update }
}

function window(utilization, reset = FUTURE, status = 'allowed') {
  return { utilization, reset, status }
}

test('Claude telemetry reads live headers instead of old official /usage windows', () => {
  const { update, account } = fixture({
    official: { '5h': window(1, '2026-11-23T15:49:59Z', 'rejected'), '7d': window(0.84) },
    headers: { '5h': window(0), '7d': window(0.6) },
  })
  const before = JSON.stringify(account)
  const row = update()
  assert.equal(row.quota_util_5h_pct, 0)
  assert.equal(row.quota_util_7d_pct, 60)
  assert.equal(row.schedulable, true)
  assert.equal(JSON.stringify(account), before, 'telemetry must not rewrite historical observations')
})

test('Claude telemetry clears ended or missing header readings rather than leaving Rust with stale percentages', () => {
  const { update, account } = fixture({ headers: { '5h': window(1), '7d': window(0.98) } })
  assert.equal(update().quota_util_5h_pct, 100)
  account.unified.headers['5h'].reset = '2026-11-29T03:19:59Z'
  delete account.unified.headers['7d']
  const cleared = update()
  assert.equal(cleared.quota_util_5h_pct, 0)
  assert.equal(cleared.quota_util_7d_pct, 0)
})

test('Claude gate obeys independent global switches and VM exact quota lines', () => {
  const { update, vm, routing } = fixture({ headers: { '5h': window(0.96), '7d': window(0.6) } })
  assert.equal(update().schedulable, true, 'disabled gates admit above 95%')
  vm.policy.quota = { block_on_5h: true, limit_5h: 0.95, tenant_exact_5h: true }
  assert.equal(update().unschedulable_reason, 'quota_5h_safety')
  vm.policy.quota = { block_on_5h: false }
  routing.quota.block_on_5h = true
  assert.equal(update().schedulable, true, 'VM switch overrides the global switch')
  routing.quota.block_on_5h = false
  vm.policy.quota = { block_on_7d: true, limit_7d: 0.6, tenant_exact_7d: true }
  assert.equal(update().unschedulable_reason, 'quota_7d_safety')
})

test('Claude gate retains tier thresholds, overshoot and live upstream rejections', () => {
  const { update, account, routing } = fixture({
    headers: { '5h': window(0.88), '7d': window(0.2) },
    quota: { block_on_5h: true },
  })
  assert.equal(update().schedulable, true, '88% remains below Pro 85% + 5% overshoot')
  account.unified.headers['5h'] = window(0.9)
  assert.equal(update().unschedulable_reason, 'quota_5h_safety')
  account.unified.headers['5h'] = window(null, FUTURE, 'rejected')
  assert.equal(update().unschedulable_reason, 'quota_5h_cli')
  routing.quota.block_on_5h = false
  assert.equal(update().schedulable, true)
})

test('Claude gate retains exact VM quota lines from listVms summaries', () => {
  const { update, vm } = fixture({ headers: { '5h': window(0.6) } })
  delete vm.policy
  vm.quota_override = { block_on_5h: true, limit_5h: 0.6, tenant_exact_5h: true }
  assert.equal(update().unschedulable_reason, 'quota_5h_safety')
  vm.quota_override = { block_on_5h: false }
  assert.equal(update().schedulable, true)
})
