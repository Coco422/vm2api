import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createSchedulerRuntime } from '../../src/lib/scheduler/scheduler-runtime.mjs'

test('real Rust scheduler admits recovered tenant traffic and retains quota, owner, Key and pause gates', async (t) => {
  const binPath = [
    process.env.KIN_SCHEDULER_BIN,
    path.resolve('.local/company-tests/artifacts/quota-scheduler-target/debug/kin-scheduler'),
    path.resolve('bin/kin-scheduler'),
    path.resolve('scheduler/target/release/kin-scheduler'),
    path.resolve('scheduler/target/debug/kin-scheduler'),
  ].find((file) => file && fs.existsSync(file))
  assert.ok(binPath, 'build the native scheduler into the managed test sandbox first')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-quota-native-'))
  const future = new Date(Date.now() + 3_600_000).toISOString()
  const vms = ['a', 'b'].map((id) => ({
    id: `vm-${id}`,
    owner_user_id: `tenant-${id}`,
    status: 'running',
    schedulable: true,
    policy: { maxConcurrency: 12 },
    claude: { account_uuid: `acct-${id}`, account_tier: 'pro' },
  }))
  const accounts = vms.map((vm) => ({
    account_id: vm.claude.account_uuid,
    vm_id: vm.id,
    status: 'active',
    unified: {
      '5h': { utilization: 1, reset: '2026-11-23T15:49:59Z', status: 'rejected' },
      '7d': { utilization: 0.84 },
      headers: {
        '5h': { utilization: 0, status: 'allowed', reset: future },
        '7d': { utilization: 0.6, status: 'allowed', reset: future },
      },
    },
  }))
  const runtime = createSchedulerRuntime({
    getDb: () => null,
    getVms: () => vms,
    getRoutingConfig: () => ({ quota: { block_on_5h: false, block_on_7d: false } }),
    accountQuota: { snapshot: () => ({ accounts }) },
    telemetryIntervalMs: 0,
    clientOptions: {
      binPath,
      dataDir: tmp,
      socketPath: path.join(tmp, 's.sock'),
      tokenPath: path.join(tmp, 's.token'),
      capFile: path.join(tmp, 's.cap.json'),
    },
  })
  t.after(async () => {
    await runtime.shutdown({ drain: false, stopProcess: true })
    fs.rmSync(tmp, { recursive: true, force: true })
  })
  const key = {
    id: 'key-fixture',
    user_id: 'tenant-a',
    category: 'oauth',
    group_type: 'anthropic',
    allowed_vms: ['vm-a', 'vm-b'],
    pool_binding_mode: 'legacy_scope',
  }
  const params = () => ({
    apiKeyKind: 'managed',
    apiKeyRecord: key,
    ownerScope: { type: 'user', userId: 'tenant-a' },
    model: 'claude-haiku-4-5',
    protocol: 'anthropic',
    nodeTypes: ['claude_vm'],
    sessionId: crypto.randomUUID(),
    noQueue: true,
  })
  const admitted = async () => {
    const lease = await runtime.acquireNode(params())
    assert.equal(lease.selected_node.node_key, 'claude_vm:vm-a')
    await runtime.releaseLease(lease.lease_id, 'ok')
  }
  const blocked = async (reason) => {
    const explain = await runtime.explainDispatch(params())
    assert.equal(explain.ok, false)
    assert.ok(
      explain.explain.excluded.some((e) => e.node === 'claude_vm:vm-a' && e.detail === reason),
      JSON.stringify(explain.explain.excluded),
    )
    await assert.rejects(runtime.acquireNode(params()), { code: 'pool_exhausted' })
  }
  await runtime.start({ waitMs: 5_000, startLoops: false })
  await runtime.pushTelemetryNow()
  await admitted()
  accounts[0].unified.headers['5h'].utilization = 0.97
  await runtime.pushTelemetryNow()
  await admitted()
  vms[0].policy.quota = { block_on_5h: true, limit_5h: 0.8, tenant_exact_5h: true }
  await runtime.pushTelemetryNow()
  await blocked('anthropic_quota_gate')
  accounts[0].unified.headers['5h'].utilization = 0.2
  await runtime.pushTelemetryNow()
  await admitted()
  vms[0].schedulable = false
  await runtime.pushTelemetryNow()
  await blocked('schedulable_false')
  vms[0].schedulable = true
  await runtime.pushTelemetryNow()
  key.allowed_vms = ['vm-b']
  await assert.rejects(runtime.acquireNode(params()), { code: 'pool_exhausted' })
})
