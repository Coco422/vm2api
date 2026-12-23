import assert from 'node:assert/strict'
import test from 'node:test'
import { createSchedulerRuntime } from '../../src/lib/scheduler/scheduler-runtime.mjs'

const origin = 'pool_origin',
  fallback = 'pool_fallback'
function fixture(t, ids = ['a1', 'a2', 'a3'], bootstrap = true) {
  const captured = []
  const client = {
    acquire: async (request) => {
      captured.push(request)
      return {}
    },
    switchLease: async (request) => {
      captured.push(request.next_attempt)
      return {}
    },
  }
  const runtime = createSchedulerRuntime({
    client,
    getDb: () => null,
    getRoutingConfig: () => ({}),
    getVms: () =>
      ids.map((id) => ({ id, kind: 'codex', owner_user_id: 'alice', status: 'running', schedulable: true })),
    apiEndpointStore: {
      listRaw: () => [
        { id: 'e1', kind: 'openai' },
        { id: 'e2', kind: 'openai' },
      ],
    },
    geminiScheduler: {
      listEnvironments: () => [
        { id: 'g1', enabled: true },
        { id: 'g2', enabled: true },
      ],
    },
    telemetryIntervalMs: 0,
  })
  t.after(() => runtime.shutdown({ drain: false }))
  if (bootstrap) runtime.buildConfigSnapshot()
  return async (record, pools = [origin, fallback], nodeTypes = ['codex_vm']) => {
    const params = {
      originPoolId: origin,
      apiKeyKind: 'managed',
      apiKeyRecord: {
        id: 'key',
        user_id: 'alice',
        owner_id: 'alice',
        category: 'oauth',
        group_type: 'all',
        permission_tier: 'resource',
        pool_binding_mode: 'strict_pool',
        ...record,
      },
      poolAccess: {
        legacy: false,
        mode: 'strict_pool',
        allowedPoolIds: pools,
        originPool: { id: origin },
        allowedMembers: [{ node_type: 'codex_vm', node_id: 'a1' }],
      },
      nodeTypes,
    }
    await runtime.acquireNode(params)
    await runtime.switchNode({
      releaseLeaseId: 'lease',
      failure: { httpStatus: 503 },
      nextAttempt: { ...params, originPoolId: fallback },
    })
    const scopes = captured.splice(0).map((r) => r.api_key_scope)
    for (const scope of scopes) assert.equal(scope.owner_id, 'alice')
    return scopes.map((s) => s.allowed_node_keys)
  }
}

test('acquire and fallback keep both frozen pins and exclude another slot of the same owner', async (t) => {
  const run = fixture(t)
  for (const extra of [{}, { vm_pool_id: 'pool_abcd1234' }]) {
    const keys = await run({ allowed_vms: '["a1","a3"]', ...extra })
    for (const list of keys) assert.deepEqual(list, ['codex_vm:a1', 'codex_vm:a3'])
  }
})
test('singleton snapshot never serializes a frozen grant as Rust wildcard', async (t) => {
  const run = fixture(t, ['a1'])
  for (const list of await run({ allowed_vms: ['a1'] })) assert.deepEqual(list, ['codex_vm:a1'])
})
test('resource without VM grant is fenced, explicitly pool-granted key can use pool resources', async (t) => {
  const run = fixture(t)
  for (const list of await run({ allowed_vms: [], allowed_endpoints: ['e1'] }, []))
    assert.deepEqual(list, ['__no_eligible_node__'])
  for (const list of await run({ allowed_vms: [] }))
    assert.deepEqual(list, ['codex_vm:a1', 'codex_vm:a2', 'codex_vm:a3'])
})
test('managed pool preserves explicit endpoint and Gemini pins on switch', async (t) => {
  const run = fixture(t)
  for (const list of await run(
    { category: 'all', allowed_endpoints: ['e1'], allowed_gemini_envs: ['g1'] },
    [origin, fallback],
    ['api_endpoint', 'gemini_env'],
  ))
    assert.deepEqual(list.sort(), ['api_endpoint:e1', 'gemini_env:g1'])
})
test('uninitialized node inventory cannot produce an unrestricted Rust scope for resource-limited key', async (t) => {
  const run = fixture(t, [], false)
  for (const list of await run({ allowed_vms: ['a1'] })) assert.deepEqual(list, ['__no_eligible_node__'])
})
