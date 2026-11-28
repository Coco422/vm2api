import assert from 'node:assert/strict'
import test from 'node:test'
import {
  legacyWrapProfile,
  assertForwardWrapPreserved,
  migrateWrapForward,
} from '../../src/lib/cluster/forward-wrap-migration.mjs'

const vm = { id: 'vm-test' },
  oldId = '1'.repeat(64),
  newId = '2'.repeat(64)
function original() {
  return {
    Id: oldId,
    Image: 'sha256:' + '3'.repeat(64),
    Name: '/kin-test',
    State: { StartedAt: 'first', Running: true, Paused: false, Status: 'running' },
    Config: {
      Entrypoint: null,
      Cmd: ['/opt/kin/kin-kernel', '--gateway-worker', '--config', '/run/kin/kernel.json'],
      Env: ['FIXTURE=test'],
      Image: 'fixture:tag',
      Labels: { 'kin.vm.id': vm.id },
    },
    HostConfig: {
      Memory: 123456,
      MemorySwap: 345678,
      NanoCpus: 900000000,
      ReadonlyRootfs: true,
      NetworkMode: 'kin-test-net',
      RestartPolicy: { Name: 'unless-stopped' },
    },
    Mounts: [{ Type: 'bind', Destination: '/opt/kin-live', Source: '/fixture/bin', RW: false }],
    NetworkSettings: {
      Networks: {
        'kin-test-net': {
          NetworkID: 'a'.repeat(64),
          IPAddress: '192.0.2.3',
          IPAMConfig: null,
          MacAddress: '02:42:ac:11:00:02',
          Aliases: ['slot'],
        },
      },
    },
  }
}
function setup(fail) {
  const old = original(),
    profile = legacyWrapProfile(old),
    log = []
  let next = null
  const ops = {
    inspect: async (_, ref) =>
      structuredClone(ref === old.Id || ref === old.Name.slice(1) ? old : ref === newId ? next : null),
    imageId: async (_, ref) => ref,
    fence: async () => {
      log.push('fence')
      old.HostConfig.RestartPolicy = { Name: 'no' }
    },
    action: async (_, id, action) => {
      log.push(action + ':' + id)
      if (fail === action) throw Error('injected')
      if (action === 'stop') {
        old.State = { ...old.State, Running: false, Status: 'exited' }
      } else {
        next.State = { Running: true, Paused: false, Status: 'running', StartedAt: 'new' }
      }
    },
    rename: async (_, id, name) => {
      assert.equal(id, oldId)
      log.push('rename')
      if (fail === 'rename') throw Error('injected')
      old.Name = '/' + name
    },
    create: async (_, name, body) => {
      log.push('create')
      if (fail === 'create') throw Error('injected')
      const { HostConfig, NetworkingConfig, ...config } = body
      assert.deepEqual(config.Entrypoint, [''])
      config.Entrypoint = null
      next = {
        ...original(),
        Id: newId,
        Name: '/' + name,
        Config: config,
        HostConfig,
        State: { Status: 'created' },
        NetworkSettings: {
          Networks: {
            [profile.network]: {
              ...original().NetworkSettings.Networks[profile.network],
              ...NetworkingConfig.EndpointsConfig[profile.network],
            },
          },
        },
      }
      return newId
    },
  }
  return { old, profile, ops, log, next: () => next }
}
test('forward migration pins image, config, environment, resources, mounts, IP and MAC', async () => {
  const f = setup()
  const stages = []
  const receipt = await migrateWrapForward(null, vm, f.profile, { ops: f.ops, onReceipt: (r) => stages.push(r) })
  assert.equal(receipt.newId, newId)
  assert.equal(receipt.stage, 'running')
  assert.equal(receipt.startedAt, 'new')
  assert.equal(f.old.State.Running, false)
  assert.equal(f.old.HostConfig.RestartPolicy.Name, 'no')
  assert.deepEqual(f.log, ['fence', 'stop:' + oldId, 'rename', 'create', 'start:' + newId])
  assert.deepEqual(
    stages.map((x) => x.stage),
    ['fence-old', 'stop-old', 'rename-old', 'create-new', 'check-created', 'start-new', 'verify-new', 'running'],
  )
  assert.equal(JSON.stringify(stages).includes('FIXTURE'), false)
  for (const change of [
    (x) => {
      x.Config.Env = []
    },
    (x) => {
      x.Config.Labels = {}
    },
    (x) => {
      x.HostConfig.MemorySwap = 0
    },
    (x) => {
      x.Mounts = []
    },
    (x) => {
      x.Image = 'drift'
    },
    (x) => {
      x.NetworkSettings.Networks['kin-test-net'].MacAddress = 'ff'
    },
    (x) => {
      x.NetworkSettings.Networks['kin-test-net'].IPAddress = '192.0.2.4'
    },
  ]) {
    const n = structuredClone(f.next())
    change(n)
    assert.throws(() => assertForwardWrapPreserved(f.profile, n))
  }
})
test('unsupported layouts, stale generations and missing images are rejected before mutation', async () => {
  for (const mutate of [
    (x) => x.Config.Cmd.push('extra'),
    (x) => {
      x.Config.Entrypoint = ['sh']
    },
    (x) => {
      x.State.Running = false
    },
    (x) => {
      x.HostConfig.ReadonlyRootfs = false
    },
    (x) => {
      x.HostConfig.AutoRemove = true
    },
    (x) => x.Mounts.push({ Type: 'volume' }),
    (x) => {
      x.Image = 'tag'
    },
    (x) => {
      x.NetworkSettings.Networks.extra = {}
    },
  ]) {
    const x = original()
    mutate(x)
    assert.equal(legacyWrapProfile(x), null)
  }
  for (const drift of ['time', 'image', 'owner', 'backup']) {
    const f = setup()
    if (drift === 'time') f.old.State.StartedAt = 'new'
    if (drift === 'image') f.ops.imageId = async () => null
    if (drift === 'owner') f.old.Config.Labels['kin.vm.id'] = 'another'
    if (drift === 'backup') {
      const inspect = f.ops.inspect
      f.ops.inspect = (d, id) => (id.includes('retained') ? {} : inspect(d, id))
    }
    await assert.rejects(migrateWrapForward(null, vm, f.profile, { ops: f.ops }))
    assert.deepEqual(f.log, [])
  }
})
test('stop, rename, create and start failures never reactivate old container; receipts identify uncertain action', async () => {
  for (const [where, stage] of Object.entries({
    stop: 'stop-old',
    rename: 'rename-old',
    create: 'create-new',
    start: 'start-new',
  })) {
    const f = setup(where)
    await assert.rejects(
      migrateWrapForward(null, vm, f.profile, { ops: f.ops }),
      (e) =>
        e.receipt?.stage === stage &&
        e.receipt.oldId === oldId &&
        e.receipt.newId === (where === 'start' ? newId : null),
    )
    assert.ok(!f.log.includes('start:' + oldId))
    assert.equal(f.old.HostConfig.RestartPolicy.Name, 'no')
  }
})

test('created container configuration mismatch prevents its first start', async () => {
  const f = setup(),
    inspect = f.ops.inspect
  f.ops.inspect = async (d, id) => {
    const item = await inspect(d, id)
    if (item?.State?.Status === 'created') item.HostConfig.OomKillDisable = true
    return item
  }
  await assert.rejects(
    migrateWrapForward(null, vm, f.profile, { ops: f.ops }),
    (e) => e.receipt.stage === 'check-created',
  )
  assert.ok(!f.log.some((x) => x.startsWith('start:')))
  assert.equal(f.old.State.Running, false)
})

test('dynamic allocation is preserved instead of forcing a static address on an automatic subnet', async () => {
  const f = setup()
  const create = f.ops.create
  f.ops.create = async (d, name, body) => {
    assert.equal(Object.hasOwn(body.NetworkingConfig.EndpointsConfig[f.profile.network], 'IPAMConfig'), false)
    return create(d, name, body)
  }
  const receipt = await migrateWrapForward(null, vm, f.profile, { ops: f.ops })
  assert.deepEqual(receipt.originalRestartPolicy, f.profile.host.RestartPolicy)
  const changed = structuredClone(f.next())
  changed.NetworkSettings.Networks[f.profile.network].IPAMConfig = { IPv4Address: f.profile.ip }
  assert.throws(() => assertForwardWrapPreserved(f.profile, changed))
  const missing = original()
  missing.NetworkSettings.Networks[f.profile.network].MacAddress = ''
  assert.equal(legacyWrapProfile(missing), null)
})

test('daemon may project the old endpoint MAC and default OOM setting at create and start', async () => {
  for (const initial of [undefined, null, '']) {
    const f = setup()
    if (initial !== undefined) f.old.Config.MacAddress = initial
    f.old.HostConfig.OomKillDisable = null
    const profile = legacyWrapProfile(f.old)
    const create = f.ops.create
    f.ops.create = async (...args) => {
      const id = await create(...args)
      f.next().Config.MacAddress = profile.mac
      f.next().HostConfig.OomKillDisable = false
      return id
    }
    await migrateWrapForward(null, vm, profile, { ops: f.ops })
    for (const change of [
      (n) => {
        n.Config.MacAddress = '02:42:00:00:00:ff'
      },
      (n) => {
        n.NetworkSettings.Networks[profile.network].MacAddress = '02:42:00:00:00:ff'
      },
      (n) => {
        n.HostConfig.OomKillDisable = true
      },
    ]) {
      const n = structuredClone(f.next())
      change(n)
      assert.throws(() => assertForwardWrapPreserved(profile, n))
    }
    const explicit = structuredClone(profile)
    explicit.config.MacAddress = '02:42:00:00:00:ff'
    assert.throws(() => assertForwardWrapPreserved(explicit, f.next()))
  }
})

test('a different projected MAC rejects the created container before its first start', async () => {
  const f = setup(),
    create = f.ops.create
  f.ops.create = async (...args) => {
    const id = await create(...args)
    f.next().Config.MacAddress = '02:42:00:00:00:ff'
    return id
  }
  await assert.rejects(
    migrateWrapForward(null, vm, f.profile, { ops: f.ops }),
    (e) => e.receipt.stage === 'check-created',
  )
  assert.ok(!f.log.includes('start:' + newId))
})
