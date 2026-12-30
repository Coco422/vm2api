import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { agentSessionId, resolveInboundIdentity } from '../../src/lib/identity/identity-rewrite.mjs'
import { FailoverRunner } from '../../src/lib/pool/failover-runner.mjs'
import { createSchedulerRuntime, VIRTUAL_POOL_IDS } from '../../src/lib/scheduler/scheduler-runtime.mjs'

async function startSingleVm(t, vm, accountQuota) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fifo-'))
  const runtime = createSchedulerRuntime({
    getDb: () => null,
    getVms: () => [vm],
    getRoutingConfig: () => ({}),
    accountQuota,
    telemetryIntervalMs: 0,
    clientOptions: {
      binPath: process.env.KIN_SCHEDULER_BIN,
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
  await runtime.start({ waitMs: 5000, startLoops: false })
  await runtime.pushTelemetryNow()
  return runtime
}

test('Codex: only the default Codex pool gets a separate 120s FIFO wait', async (t) => {
  const runtime = createSchedulerRuntime({
    getDb: () => null,
    getRoutingConfig: () => ({
      pool: { session_queue_timeout_ms: 42000 },
      codex: { pool: { queue_timeout_ms: 8000 } },
    }),
    getVms: () => [],
  })
  t.after(() => runtime.shutdown({ drain: false }))
  const { pools } = runtime.buildConfigSnapshot()
  const pool = (key) => pools.find((p) => p.id === VIRTUAL_POOL_IDS[key])
  assert.equal(pool('codex').session_queue_timeout_ms, 120_000)
  assert.equal(pool('codex').queue_wait_ms, 8000)
  assert.equal(pool('codex').session_queue_max, 16)
  assert.equal(pool('claude').session_queue_timeout_ms, 42000)
  assert.equal(pool('gemini').session_queue_timeout_ms, 60_000)
})

test('single Codex VM: independent sessions overlap, a same-session turn can wait past 60s', {
  timeout: 90000,
}, async (t) => {
  const vm = {
    id: 'vm-c',
    kind: 'codex',
    owner_user_id: 'tenant-a',
    status: 'running',
    schedulable: true,
    policy: { maxConcurrency: 12 },
  }
  const runtime = await startSingleVm(t, vm)
  const acquire = (sessionId) =>
    runtime.acquireNode({
      requestId: randomUUID(),
      apiKeyKind: 'managed',
      apiKeyRecord: {
        id: 'key-fixture',
        user_id: vm.owner_user_id,
        category: 'oauth',
        group_type: 'openai',
        allowed_vms: [vm.id],
        pool_binding_mode: 'legacy_scope',
      },
      ownerScope: { type: 'user', userId: vm.owner_user_id },
      model: 'gpt-5',
      modelFamily: 'openai',
      protocol: 'openai.responses',
      nodeTypes: ['codex_vm'],
      sessionId,
    })
  const sessionId = randomUUID()
  const holder = await acquire(sessionId)
  await runtime.commitLease(holder.lease_id)
  const independent = await acquire(randomUUID())
  assert.equal(independent.selected_node.node_id, vm.id)
  await runtime.releaseLease(independent.lease_id, 'ok')
  const start = Date.now()
  const release = delay(61_200).then(() => runtime.releaseLease(holder.lease_id, 'ok'))
  const next = await acquire(sessionId)
  const waited = Date.now() - start
  await release
  assert.ok(waited > 60_000, `same-session wait was ${waited}ms`)
  assert.equal(next.selected_node.node_id, vm.id)
  await runtime.releaseLease(next.lease_id, 'ok')
  t.diagnostic(`Codex FIFO wait: ${waited}ms`)
})

test('single Claude VM: separate agents run concurrently, ordinary turns and tool replies share bounded FIFO waits', {
  timeout: 90000,
}, async (t) => {
  const vm = {
    id: 'vm-a',
    owner_user_id: 'tenant-a',
    status: 'running',
    schedulable: true,
    policy: { maxConcurrency: 12 },
    claude: { account_uuid: 'acct-a', account_tier: 'max' },
  }
  const runtime = await startSingleVm(t, vm, {
    snapshot: () => ({ accounts: [{ account_id: 'acct-a', vm_id: vm.id, status: 'active' }] }),
  })
  const sessionId = randomUUID()
  const params = {
    apiKeyKind: 'managed',
    apiKeyRecord: {
      id: 'key-fixture',
      user_id: 'tenant-a',
      category: 'oauth',
      group_type: 'anthropic',
      allowed_vms: [vm.id],
      pool_binding_mode: 'legacy_scope',
    },
    ownerScope: { type: 'user', userId: 'tenant-a' },
    model: 'claude-opus-5-6',
    protocol: 'anthropic.messages',
    nodeTypes: ['claude_vm'],
    sessionId,
  }
  const holder = await runtime.acquireNode(params)
  await runtime.commitLease(holder.lease_id)
  const runner = new FailoverRunner({ schedulerRuntime: runtime })
  const tool = [
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
  ]
  const start = Date.now()
  const calls = []
  const dispatch = (messages, sid, target = runner, signal, allowQueue = true) =>
    target.run({
      ...params,
      signal,
      allowQueue,
      requestId: randomUUID(),
      inboundIdentity: { sessionId: sid },
      canonicalBody: { model: params.model, messages },
      callAttempt: async ({ candidate, onCommit }) => {
        calls.push({ sid, tool: messages === tool, elapsed: Date.now() - start, vm: candidate.vmId })
        onCommit()
        return {
          ok: true,
          status: 200,
          committed: true,
          terminalState: 'verified',
          body: {
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: params.model,
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        }
      },
    })
  const body = { metadata: { user_id: JSON.stringify({ session_id: sessionId, device_id: 'a'.repeat(64) }) } }
  const { sessionId: agent } = resolveInboundIdentity({ body, headers: { 'x-claude-code-agent-id': 'independent' } })
  assert.equal(agent, agentSessionId(sessionId, 'independent'))
  assert.notEqual(agent, sessionId)
  assert.equal(resolveInboundIdentity({ body }).sessionId, sessionId)
  const normal = [...tool, { role: 'assistant', content: 'done' }, { role: 'user', content: 'next' }]
  const separate = await dispatch(normal, agent)
  assert.equal(separate.finalState, 'verified', JSON.stringify(separate))
  assert.equal(calls.length, 1)
  const assertQueue = async (depth, leases) => {
    const until = Date.now() + 2500
    let actual
    do {
      const live = await runtime.fetchLiveSnapshot({ force: true, allowStale: false })
      actual = [live.nodes.reduce((sum, node) => sum + node.session_queue_depth, 0), live.active_leases]
      if (actual[0] === depth && actual[1] === leases) return
      await delay(25)
    } while (Date.now() < until)
    assert.deepEqual(actual, [depth, leases])
  }
  const budgetStart = Date.now()
  const limited = await dispatch(
    tool,
    sessionId,
    new FailoverRunner({ schedulerRuntime: runtime, config: { total_retry_deadline_ms: 300 } }),
  )
  assert.equal(limited.body?.error?.code, 'session_queue_timeout', JSON.stringify(limited))
  const budgetElapsed = Date.now() - budgetStart
  assert.ok(budgetElapsed >= 250 && budgetElapsed < 3000)
  const short = new FailoverRunner({ schedulerRuntime: runtime, config: { total_retry_deadline_ms: 350 } })
  const shortStart = Date.now()
  const shortResult = await dispatch(normal, sessionId, short, undefined, false)
  assert.equal(shortResult.body?.error?.code, 'session_queue_timeout')
  const shortElapsed = Date.now() - shortStart
  assert.ok(shortElapsed >= 300 && shortElapsed < 3000)
  const controller = new AbortController()
  const cancelled = dispatch(tool, sessionId, runner, controller.signal)
  await assertQueue(1, 1)
  controller.abort()
  assert.equal((await cancelled).status, 499)
  await assertQueue(0, 1)
  const fifoStart = Date.now()
  const regular = dispatch(normal, sessionId)
  await assertQueue(1, 1)
  const reply = dispatch(tool, sessionId)
  await assertQueue(2, 1)
  await delay(61200)
  await assertQueue(2, 1)
  assert.equal(calls.length, 1)
  await runtime.releaseLease(holder.lease_id, 'ok')
  const [regularResult, result] = await Promise.all([regular, reply])
  assert.equal(regularResult.finalState, 'verified', JSON.stringify(regularResult))
  assert.equal(result.finalState, 'verified', JSON.stringify(result))
  assert.deepEqual(
    calls.map((c) => c.sid),
    [agent, sessionId, sessionId],
  )
  assert.deepEqual(
    calls.map((c) => c.tool),
    [false, false, true],
  )
  assert.ok(calls[1].elapsed - (fifoStart - start) > 60000)
  assert.ok(calls.every((c) => c.vm === vm.id))
  const next = await dispatch(normal, sessionId, runner, undefined, false)
  assert.equal(next.finalState, 'verified', JSON.stringify(next))
  assert.equal(calls.length, 4)
  await assertQueue(0, 0)
  t.diagnostic(
    JSON.stringify({
      toolBudgetMs: budgetElapsed,
      normalBudgetMs: shortElapsed,
      agentMs: calls[0].elapsed,
      ordinaryWaitMs: calls[1].elapsed - (fifoStart - start),
      toolWaitMs: calls[2].elapsed - (fifoStart - start),
      nextAfterToolMs: calls[3].elapsed - calls[2].elapsed,
    }),
  )
})
