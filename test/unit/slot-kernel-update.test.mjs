import test from 'node:test'
import assert from 'node:assert/strict'
import { updateSlotKernel } from '../../src/lib/vm/slot-kernel-update.mjs'

function fixture(options = {}) {
  const vm = { id: 'vm-fixture', status: options.running === false ? 'stopped' : 'running' }
  const topology = {
    id: 'unchanged-container',
    slots: 2,
    memory: 3 * 2 ** 30,
    swap: 5 * 2 ** 30,
    running: vm.status === 'running',
  }
  const calls = []
  const args = {
    vm,
    project: '/fixture',
    routing: {},
    watchdog: { hold() {}, release() {} },
    poolScheduler: { vmInflight: new Map() },
  }
  const ops = {
    inspect: async () => topology,
    current: () => vm,
    maintenance: async ({ operation }) => {
      calls.push('hold')
      try {
        return await operation()
      } finally {
        calls.push('release')
      }
    },
    health: async () => ({ ok: true, ready_slots: topology.slots, closed_slots: 0 }),
    publish: async () => {
      calls.push('publish')
      return { ok: true, wrap: { pushed: true } }
    },
    restart: async () => {
      calls.push('restart')
      return { ok: true }
    },
    block: () => calls.push('block'),
    beginUpdate: () => ({ tag: 'fixture' }),
    finishUpdate: () => true,
    ...options.ops,
  }
  return { calls, run: () => updateSlotKernel(args, ops), args, ops }
}
test('active slot publishes and restarts under a single hold', async () => {
  const f = fixture()
  assert.equal((await f.run()).ok, true)
  assert.deepEqual(f.calls, ['hold', 'publish', 'restart', 'release'])
})
test('stopped slot publishes without starting it', async () => {
  const f = fixture({ running: false })
  assert.equal((await f.run()).restarted, false)
  assert.deepEqual(f.calls, ['publish'])
})
test('unknown health, active work, wrong topology and timeout prevent publication', async () => {
  for (const ops of [
    { health: async () => ({ ok: true }) },
    { health: async () => ({ ok: true, ready_slots: 1, closed_slots: 0, queued: 1 }) },
    {
      inspect: async () => {
        throw new Error('slot_update_topology_unsupported')
      },
    },
    { maintenance: async () => ({ ok: false, code: 'slot_drain_timeout' }) },
  ]) {
    const f = fixture({ ops })
    assert.equal((await f.run()).ok, false)
    assert.ok(!f.calls.includes('publish'))
    assert.ok(!f.calls.includes('restart'))
  }
})
test('partial publication or failed restart blocks scheduling before releasing hold', async () => {
  for (const key of ['publish', 'restart']) {
    const f = fixture()
    f.ops[key] = async () => ({ ok: false })
    assert.equal((await f.run()).ok, false)
    assert.deepEqual(f.calls.slice(-2), ['block', 'release'])
  }
})

test('remote topology accepts tenant scheduling pause only with a physically running unpaused Docker slot', async () => {
  const { inspectWrapUpdateTopology } = await import('../../src/lib/cluster/remote-slot.mjs')
  const id = 'vm-fixture'
  const vm = {
    id,
    node_id: 'node-fixture',
    platform: 'anthropic',
    status: 'paused',
    schedule_off: true,
    schedule_off_reason: 'tenant_paused',
    runtime: { container: 'slot' },
  }
  const before = structuredClone(vm)
  const root = '/fixture/vms/' + id
  const slot = {
    Id: 'same-slot',
    Config: { Cmd: ['/opt/kin-live/kin-kernel'], Labels: { 'kin.vm.id': id } },
    HostConfig: { NetworkMode: 'private', Memory: 3 * 2 ** 30, MemorySwap: 5 * 2 ** 30 },
    State: { Status: 'running', Running: true, Paused: false },
    Mounts: [
      { Type: 'bind', Source: root + '/slot-bin', Destination: '/opt/kin-live', RW: false },
      { Type: 'bind', Source: root + '/run', Destination: '/run/kin' },
    ],
    NetworkSettings: { Networks: { private: { IPAddress: '192.0.2.5', IPAMConfig: { IPv4Address: '192.0.2.5' } } } },
  }
  const helper = {
    Id: 'same-helper',
    Config: { Labels: { 'kin.egress.vm': id } },
    HostConfig: { NetworkMode: 'host' },
    State: { Running: true, StartedAt: 'fixture' },
  }
  const ops = {
    sessionFor: async () => ({ host: { root: '/fixture' } }),
    inspect: async (_, name) => (name === 'slot' ? slot : helper),
    inspectNetwork: async () => ({ Driver: 'bridge', Id: 'fixed' }),
    readConfig: async () =>
      JSON.stringify({ vm_id: id, claude_bin: '/opt/kin-live/cli-node', dataplane: 'wrap', slots_per_worker: 2 }),
  }
  assert.equal((await inspectWrapUpdateTopology(vm, {}, ops)).running, true)
  assert.deepEqual(vm, before)
  for (const patch of [{ schedule_off: false }, { schedule_off_reason: 'operator' }, { status: 'stopped' }]) {
    await assert.rejects(inspectWrapUpdateTopology({ ...vm, ...patch }, {}, ops), /topology_unsupported/)
  }
  for (const state of [
    { Status: 'paused', Running: true, Paused: true },
    { Status: 'running', Running: true, Paused: true },
    { Status: 'exited', Running: false, Paused: false },
    { Status: 'exited', Running: true, Paused: false },
  ]) {
    slot.State = state
    await assert.rejects(inspectWrapUpdateTopology(vm, {}, ops), /topology_unsupported/)
  }
})

test('remote controller rejects mismatched local config bytes and capacity before publishing or restarting', async (t) => {
  const fs = await import('node:fs/promises'),
    path = await import('node:path'),
    os = await import('node:os'),
    crypto = await import('node:crypto')
  const { expectedKernelSlots } = await import('../../src/lib/transport/rust-kernel-supervisor.mjs')
  const { slotExec } = await import('../../src/lib/vm/slot-runtime.mjs')
  const f = fixture()
  f.args.project = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-config-drift-'))
  t.after(() => fs.rm(f.args.project, { recursive: true, force: true }))
  f.args.vm.node_id = 'node'
  const dir = path.join(f.args.project, 'vms', f.args.vm.id, 'run')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'kernel.json'), '{}')
  const wanted = expectedKernelSlots(slotExec(f.args.project, f.args.vm))
  const digest = crypto.createHash('sha256').update('{}').digest('hex')
  for (const [slots, configSha] of [
    [wanted, '0'.repeat(64)],
    [wanted + 1, digest],
  ]) {
    f.ops.inspect = async () => ({ running: true, slots, configSha })
    f.ops.health = async () => ({ ok: true, ready_slots: slots, closed_slots: 0 })
    assert.equal((await f.run()).code, 'slot_kernel_config_drift')
  }
  assert.ok(!f.calls.includes('publish'))
  assert.ok(!f.calls.includes('restart'))
})

test('remote dynamic IPv4 requires the owned single-endpoint isolated bridge', async () => {
  const { inspectWrapUpdateTopology, slotEgressNames } = await import('../../src/lib/cluster/remote-slot.mjs')
  const id = 'vm-fixture',
    cid = 'a'.repeat(64),
    names = slotEgressNames(id),
    ip = '192.0.2.2'
  const vm = { id, node_id: 'node', platform: 'anthropic', status: 'running' }
  const dir = '/root/vms/' + id
  const original = {
    slot: {
      Id: cid,
      Config: {
        Cmd: ['/opt/kin-live/kin-kernel'],
        Labels: { 'kin.vm.id': id },
      },
      HostConfig: { NetworkMode: names.network },
      State: {
        Status: 'running',
        Running: true,
        Paused: false,
        StartedAt: 'instant',
      },
      Mounts: [
        {
          Type: 'bind',
          Destination: '/opt/kin-live',
          Source: dir + '/slot-bin',
          RW: false,
        },
        { Type: 'bind', Destination: '/run/kin', Source: dir + '/run' },
      ],
      NetworkSettings: {
        Networks: {
          [names.network]: {
            IPAddress: ip,
            IPAMConfig: null,
            EndpointID: 'end',
            NetworkID: 'net',
          },
        },
      },
    },
    net: {
      Id: 'net',
      Name: names.network,
      Driver: 'bridge',
      Labels: { 'kin.egress.vm': id },
      Options: {
        'com.docker.network.bridge.name': names.bridge,
        'com.docker.network.bridge.enable_ip_masquerade': 'false',
        'com.docker.network.bridge.enable_icc': 'false',
      },
      Containers: { [cid]: { EndpointID: 'end', IPv4Address: ip + '/28' } },
    },
    helper: {
      Id: 'helper',
      State: { Running: true },
      Config: { Labels: { 'kin.egress.vm': id } },
      HostConfig: { NetworkMode: 'host' },
    },
  }
  async function check(change, capture) {
    const { slot, net, helper } = structuredClone(original)
    change?.(slot, net, slot.NetworkSettings.Networks[names.network], net.Containers[cid])
    return inspectWrapUpdateTopology(
      vm,
      {},
      {
        sessionFor: async () => ({ host: { root: '/root' } }),
        inspect: async (_, name) => (name === names.egress ? helper : slot),
        inspectNetwork: async () => net,
        capture,
        readConfig: async () =>
          JSON.stringify({
            vm_id: id,
            claude_bin: '/opt/kin-live/cli-node',
            dataplane: 'wrap',
            slots_per_worker: 20,
          }),
      },
    )
  }
  function legacySlot(slot, net, endpoint) {
    slot.Name = '/fixture'
    slot.Image = 'sha256:' + 'b'.repeat(64)
    slot.Config.Cmd = ['/opt/kin/kin-kernel', '--gateway-worker', '--config', '/run/kin/kernel.json']
    slot.HostConfig.ReadonlyRootfs = true
    endpoint.MacAddress = '02:42:c0:00:02:02'
    net.Id = endpoint.NetworkID = 'c'.repeat(64)
  }
  const wrapper = 'b9accdf6411d78e161f539f0811bae1dae225800d9c01d4f075690ad8c2fb367'
  const telemetry = 'f57d4e71081bbca0b5bc2ba15886a7149c3e34c256a890ec51e084a9fcd14288'
  const capture =
    (kernel, shim = wrapper) =>
    async (_, target) => {
      assert.equal(target, cid)
      return { exitCode: 0, stdout: shim + '  /opt/kin/kin-kernel\n' + kernel + '  /opt/kin/kin-kernel.bin\n' }
    }
  for (const known of [telemetry, '25cd83e35466d914d109c627d10a6e6e88bb4e8df1e3f9288dc0dcc18ae108ca']) {
    assert.equal((await check(legacySlot, capture(known))).legacyWrap.oldId, cid)
  }
  await assert.rejects(check(legacySlot, capture('0'.repeat(64))), /topology_unsupported/)
  await assert.rejects(check(legacySlot, capture(telemetry, '0'.repeat(64))), /topology_unsupported/)
  assert.equal((await check()).dynamicBridge, true)
  for (const mutate of [
    (s) => {
      s.Id = 'short'
    },
    (s) => {
      s.State.StartedAt = ''
    },
    (s) => {
      s.State.Running = false
    },
    (s) => {
      s.State.Paused = true
    },
    (s) => {
      s.HostConfig.NetworkMode = 'bridge'
    },
    (s) => {
      s.Config.Cmd = ['other']
    },
    (_, n) => {
      n.Name = 'other'
    },
    (_, n) => {
      n.Driver = 'other'
    },
    (_, n) => {
      n.Labels = {}
    },
    (_, n) => {
      n.Options['com.docker.network.bridge.name'] = 'other'
    },
    (_, n) => {
      delete n.Options['com.docker.network.bridge.enable_icc']
    },
    (_, n) => {
      n.Options['com.docker.network.bridge.enable_ip_masquerade'] = 'true'
    },
    (_, n) => {
      n.Containers.other = {}
    },
    (_, n) => {
      n.Containers = { other: {} }
    },
    (_, n) => {
      n.Id = ''
    },
    (_, n, e) => {
      e.NetworkID = 'other'
    },
    (_, n, e) => {
      e.EndpointID = 'other'
    },
    (_, n, e, m) => {
      m.EndpointID = ''
    },
    (_, n, e) => {
      e.IPAddress = ''
    },
    (_, n, e, m) => {
      m.IPv4Address = '192.0.2.3/28'
    },
    (_, n, e) => {
      e.IPAMConfig = {}
    },
    (_, n, e) => {
      delete e.IPAMConfig
    },
  ])
    await assert.rejects(check(mutate), /slot_update_topology_unsupported/)
})

test('remote dedicated restart targets full ID and requires a new running generation', async () => {
  const { restartDedicatedWrapSlot } = await import('../../src/lib/cluster/remote-slot.mjs')
  const vm = { id: 'vm-test', node_id: 'node' },
    before = { id: 'a'.repeat(64), dynamicBridge: true }
  for (const mode of ['ok', 'error', 'same', 'wrong-id']) {
    let restarted = false
    const ops = {
      sessionFor: async () => ({ docker: {} }),
      inspect: async (_, id) => ({
        Id: mode === 'wrong-id' ? 'other' : id,
        State: {
          Status: 'running',
          Paused: false,
          StartedAt: restarted && mode !== 'same' ? 'new' : 'old',
        },
        Config: { Labels: { 'kin.vm.id': vm.id } },
      }),
      action: async (_, id, action) => {
        assert.equal(id, before.id)
        assert.equal(action, 'restart')
        restarted = true
        if (mode === 'error') throw Error('engine error')
      },
    }
    if (mode === 'ok') await restartDedicatedWrapSlot(vm, before, ops)
    else await assert.rejects(restartDedicatedWrapSlot(vm, before, ops))
    assert.equal(restarted, mode !== 'wrong-id')
  }
})

test('dedicated restart waits for all expected healthy slots and blocks on any drift', async () => {
  const { waitDedicatedWrapHealth } = await import('../../src/lib/vm/slot-kernel-update.mjs')
  for (const patch of [
    { ready: false },
    { ok: false },
    { healthy: false },
    { recovering: true },
    { ready_slots: 19 },
    { closed_slots: 1 },
  ]) {
    assert.equal(
      (
        await waitDedicatedWrapHealth({}, 20, {
          timeoutMs: 0,
          health: async () => ({
            ok: true,
            ready_slots: 20,
            closed_slots: 0,
            ...patch,
          }),
        })
      ).ok,
      false,
    )
  }
  assert.equal(
    (
      await waitDedicatedWrapHealth({}, 20, {
        timeoutMs: 0,
        health: async () => ({ ok: true, ready_slots: 20, closed_slots: 0 }),
      })
    ).ok,
    true,
  )
  for (const mode of ['ok', 'engine-error', 'not-ready', 'ip-changed']) {
    const f = fixture()
    const base = await f.ops.inspect()
    let restarted = false
    f.ops.inspect = async () => ({
      ...base,
      dynamicBridge: true,
      ip: restarted && mode === 'ip-changed' ? 'new' : 'old',
    })
    f.ops.restartDedicated = async () => {
      restarted = true
      if (mode === 'engine-error') throw Error('restart')
    }
    f.ops.waitDedicated = async () => ({ ok: mode !== 'not-ready' })
    assert.equal((await f.run()).ok, mode === 'ok')
    assert.equal(restarted, true)
    assert.ok(!f.calls.includes('restart'))
    if (mode !== 'ok') assert.deepEqual(f.calls.slice(-2), ['block', 'release'])
  }
})

test('work admitted during payload transfer prevents restart and leaves the slot blocked', async () => {
  const f = fixture()
  let checks = 0
  f.ops.health = async () =>
    ++checks === 1
      ? { ok: true, ready_slots: 2, closed_slots: 0 }
      : { ok: true, ready_slots: 1, closed_slots: 0, memory: { running: 1 } }
  assert.equal((await f.run()).ok, false)
  assert.deepEqual(f.calls, ['hold', 'publish', 'block', 'release'])
})

test('legacy overcount exception requires independent native and memory counters exactly', async () => {
  const { legacyWrapCounterIdle } = await import('../../src/lib/vm/slot-kernel-update.mjs')
  const h = {
    ok: true,
    healthy: true,
    recovering: false,
    ready_slots: 28,
    closed_slots: 0,
    native_host: { protocol_version: 2, slots: 20 },
    memory: { native_host: { protocol_version: 2, slots: 20 }, running: 0, pending: 0, inflight_payload: 0 },
  }
  assert.equal(legacyWrapCounterIdle(h, 20), true)
  for (const key of ['running', 'pending', 'inflight_payload']) {
    for (const value of [undefined, null, 1, -1, '0', false]) {
      const bad = structuredClone(h)
      bad.memory[key] = value
      assert.equal(legacyWrapCounterIdle(bad, 20), false)
    }
  }
  for (const change of [
    (x) => {
      x.ready_slots = 19
    },
    (x) => {
      x.closed_slots = 1
    },
    (x) => {
      x.healthy = false
    },
    (x) => {
      x.native_host.slots = 28
    },
    (x) => {
      x.memory.native_host.protocol_version = 1
    },
    (x) => {
      delete x.memory.native_host
    },
  ]) {
    const bad = structuredClone(h)
    change(bad)
    assert.equal(legacyWrapCounterIdle(bad, 20), false)
  }
  assert.equal(legacyWrapCounterIdle(h, 28), false)
})

async function remoteFixture(t) {
  const fs = await import('node:fs/promises'),
    os = await import('node:os'),
    path = await import('node:path'),
    crypto = await import('node:crypto')
  const f = fixture()
  f.args.project = await fs.mkdtemp(path.join(os.tmpdir(), 'forward-slot-test-'))
  t.after(() => fs.rm(f.args.project, { recursive: true, force: true }))
  f.args.vm.node_id = 'node'
  f.args.vm.runtime = { container: 'kin-fixture', container_id: 'old' }
  const dir = path.join(f.args.project, 'vms', f.args.vm.id, 'run')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'kernel.json'), '{}')
  const before = {
    id: 'old',
    running: true,
    slots: 20,
    dynamicBridge: true,
    configSha: crypto.createHash('sha256').update('{}').digest('hex'),
  }
  f.ops.inspect = async () => before
  f.ops.health = async () => ({ ok: true, ready_slots: 20, closed_slots: 0 })
  f.ops.restartDedicated = async () => f.calls.push('restart')
  f.ops.waitDedicated = async () => ({ ok: true })
  return { f, before }
}

test('legacy idle proof is pinned across two health samples and payload publication', async (t) => {
  for (const mode of ['ok', 'unpinned', 'new-cli', 'busy-memory', 'node-busy']) {
    const { f } = await remoteFixture(t)
    const h = {
      ok: true,
      healthy: true,
      recovering: false,
      ready_slots: 28,
      closed_slots: 0,
      cli_pid: 20,
      native_host: { protocol_version: 2, slots: 20 },
      memory: { native_host: { protocol_version: 2, slots: 20 }, running: 0, pending: 0, inflight_payload: 0 },
    }
    let reads = 0,
      proofs = 0
    f.ops.health = async () => {
      const row = structuredClone(h)
      if (++reads === 2 && mode === 'new-cli') row.cli_pid = 21
      if (mode === 'busy-memory') row.memory.running = 1
      return row
    }
    f.ops.legacyIdleKernel = async (_vm, top, expected) => {
      assert.equal(top.slots, 20)
      proofs++
      if (mode === 'node-busy') f.args.poolScheduler.vmInflight.set(f.args.vm.id, 1)
      return mode === 'unpinned' ? null : { generation: 'same' }
    }
    const result = await f.run()
    assert.equal(result.ok, mode === 'ok', mode)
    assert.equal(f.calls.includes('publish'), mode === 'ok', mode)
    if (mode === 'ok') assert.equal(proofs, 4)
  }
})

test('legacy migration persists only the new runtime identity after health and preservation checks', async (t) => {
  for (const mode of ['ok', 'health-fail', 'missing-record', 'topology-drift']) {
    const { f, before } = await remoteFixture(t)
    before.legacyWrap = { profile: 'private-memory-only' }
    let migrated = false
    f.ops.inspect = async () =>
      migrated
        ? {
            ...Object.fromEntries(Object.entries(before).filter(([k]) => !['legacyWrap', 'dynamicBridge'].includes(k))),
            id: 'new',
            ...(mode === 'topology-drift' ? { slots: 21 } : {}),
          }
        : before
    f.ops.saveMigration = async (r) => f.calls.push('receipt:' + r.stage)
    f.ops.migrateLegacy = async (_vm, top, receipt) => {
      assert.equal(top, before)
      f.calls.push('migrate')
      await receipt({ stage: 'fenced' })
      migrated = true
      return { oldId: 'old', newId: 'new', backup: 'retained', startedAt: 'new-start' }
    }
    f.ops.waitDedicated = async () => {
      f.calls.push('ready')
      return { ok: mode !== 'health-fail' }
    }
    f.ops.persistMigration = (_project, id, patch) => {
      f.calls.push('persist')
      if (mode === 'missing-record') return null
      const record = structuredClone(f.args.vm)
      patch(record)
      assert.equal(record.runtime.container_id, 'new')
      assert.equal(record.runtime.started_at, 'new-start')
      return record
    }
    const r = await f.run()
    assert.equal(r.ok, mode === 'ok', mode)
    assert.equal(f.calls.includes('receipt:verified'), mode === 'ok', mode)
    if (mode !== 'ok') assert.equal(f.calls.at(-2), 'block')
    if (mode === 'ok') assert.deepEqual(r.container_migration, { old_id: 'old', new_id: 'new', backup: 'retained' })
  }
})

test('partial updates use persistent maintenance failure rather than an automatically recoverable start fault', async () => {
  const f = fixture()
  f.ops.publish = async () => ({ ok: false })
  let reason
  f.ops.block = (_project, _id, value, detail) => {
    reason = value
    assert.equal(detail.code, 'slot_update_incomplete')
  }
  assert.equal((await f.run()).ok, false)
  assert.equal(reason, 'maintenance_failed')
})

test('persistent update marker survives controller restart and completion restores the prior fault and tenant pause', async (t) => {
  const fs = await import('node:fs/promises'),
    os = await import('node:os'),
    path = await import('node:path')
  const { beginSlotUpdate, finishSlotUpdate } = await import('../../src/lib/vm/slot-kernel-update.mjs')
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'persistent-update-'))
  t.after(() => fs.rm(project, { recursive: true, force: true }))
  await fs.mkdir(path.join(project, 'vms'))
  const file = path.join(project, 'vms', 'vm-test.json'),
    prior = { reason: 'credential_refresh_failed', detail: { code: 'fixture' }, at: 'earlier' }
  await fs.writeFile(
    file,
    JSON.stringify({
      id: 'vm-test',
      status: 'paused',
      schedule_off: true,
      schedule_off_reason: 'tenant_paused',
      unschedulable: prior,
    }),
  )
  const pending = beginSlotUpdate(project, 'vm-test')
  let record = JSON.parse(await fs.readFile(file))
  assert.equal(record.unschedulable.reason, 'maintenance_failed')
  assert.equal(record.unschedulable.detail.code, 'slot_update_in_progress')
  assert.equal(record.schedulable, false)
  assert.throws(() => beginSlotUpdate(project, 'vm-test'), /slot_update_pending/)
  finishSlotUpdate(project, 'vm-test', pending)
  record = JSON.parse(await fs.readFile(file))
  assert.deepEqual(record.unschedulable, prior)
  assert.equal(record.schedule_off, true)
  assert.equal(record.schedule_off_reason, 'tenant_paused')
  assert.throws(() => beginSlotUpdate(project, 'missing'), /slot_update_superseded/)
})
