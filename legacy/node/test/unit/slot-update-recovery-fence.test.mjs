import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { reviveDownSlots, createSlotBridgeHealer, powerOnSlot } from '../../src/lib/vm/slot-recovery.mjs'
const quiet = { warn() {} }
const fault = { reason: 'maintenance_failed', detail: { code: 'slot_update_incomplete' } }

test('startup recovery rechecks pending state after inspect, after hold and after taking the shared VM lock', async () => {
  for (const phase of ['initial', 'inspect', 'hold', 'lock', 'normal']) {
    const vm = { id: 'vm-test', status: 'running' }
    let current = { ...vm },
      boots = 0,
      inspections = 0,
      holds = 0,
      releases = 0,
      locks = 0
    if (phase === 'initial') current.unschedulable = fault
    const rows = await reviveDownSlots({
      vms: [vm],
      readTarget: () => current,
      logger: quiet,
      withLock: async (_id, run) => {
        locks++
        if (phase === 'lock') current.unschedulable = fault
        return run()
      },
      inspect: async () => {
        inspections++
        if (phase === 'inspect') current.unschedulable = fault
        return { running: false, exists: false }
      },
      watchdog: {
        hold: async () => {
          holds++
          if (phase === 'hold') current.unschedulable = fault
        },
        release: () => releases++,
      },
      powerOn: async () => {
        boots++
        return { ok: true }
      },
    })
    assert.equal(boots, phase === 'normal' ? 1 : 0, phase)
    assert.equal(rows.length, boots, phase)
    assert.equal(locks, 1)
    assert.equal(releases, holds, phase)
    if (['initial', 'lock'].includes(phase)) assert.equal(inspections, 0)
  }
})
test('startup recovery does not boot again when an in-flight watchdog has already restored the container', async () => {
  let restored = false,
    boots = 0
  await reviveDownSlots({
    vms: [{ id: 'vm-test', status: 'running' }],
    inspect: async () => ({ running: restored }),
    watchdog: {
      hold: async () => {
        restored = true
      },
      release() {},
    },
    powerOn: async () => {
      boots++
      return { ok: true }
    },
    logger: quiet,
  })
  assert.equal(boots, 0)
})
test('bridge recovery checks persistent state and caller hold after awaiting liveness', async () => {
  for (const mode of ['pending', 'held', 'normal']) {
    const proxy = { id: 'px-test', host: '192.0.2.10', port: 1080 },
      vm = { id: 'vm-test', status: 'running', proxy }
    let current = { ...vm },
      allowed = true,
      started = 0
    const heal = createSlotBridgeHealer({
      projectRoot: '/fixture',
      logger: quiet,
      ops: {
        getVm: () => current,
        egressAlive: async () => {
          if (mode === 'pending') current.unschedulable = fault
          if (mode === 'held') allowed = false
          return false
        },
        ensureProxyEgress: async () => {
          started++
          return { ok: true }
        },
      },
    })
    await heal([vm], () => allowed)
    assert.equal(started, mode === 'normal' ? 1 : 0, mode)
  }
})
test('node bridges never heal a pending VM even when the caller holds an older snapshot', async () => {
  let heals = 0
  const vm = { id: 'vm-test', node_id: 'node-test', status: 'running' }
  const heal = createSlotBridgeHealer({
    projectRoot: '/fixture',
    logger: quiet,
    ops: {
      getVm: () => ({ ...vm, unschedulable: fault }),
      cluster: () => ({
        slotBridgeStatus: () => ({ link: { state: 'ready' } }),
        healSlotBridges: async () => {
          heals++
          return []
        },
      }),
    },
  })
  await heal([vm])
  assert.equal(heals, 0)
})
test('power-on refuses pending updates before binding any proxy or starting a runtime', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'power-fence-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'vms'))
  fs.writeFileSync(
    path.join(root, 'vms/vm-test.json'),
    JSON.stringify({ id: 'vm-test', status: 'running', unschedulable: fault }),
  )
  let binds = 0,
    starts = 0
  const r = await powerOnSlot({
    projectRoot: root,
    id: 'vm-test',
    proxyPool: {
      ensureBoundToVm: () => {
        binds++
      },
    },
    ops: {
      startSlotReady: async () => {
        starts++
        return { ok: true }
      },
    },
  })
  assert.equal(r.code, 'slot_update_pending')
  assert.equal(binds, 0)
  assert.equal(starts, 0)
})

test('real VM lock serializes startup revival behind an administrator update', async (t) => {
  const { withVmLock } = await import('../../src/lib/vm/vm-file.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-lock-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'vm-test.json')
  const vm = { id: 'vm-test', status: 'running' }
  fs.writeFileSync(file, JSON.stringify(vm))
  let enter, release
  const entered = new Promise((r) => (enter = r)),
    blocked = new Promise((r) => (release = r))
  const operator = withVmLock(file, async () => {
    enter()
    await blocked
    fs.writeFileSync(file, JSON.stringify({ ...vm, unschedulable: fault }))
  })
  await entered
  let inspect = 0,
    boot = 0
  const startup = reviveDownSlots({
    vms: [vm],
    readTarget: () => JSON.parse(fs.readFileSync(file)),
    withLock: (id, run) => withVmLock(file, run),
    inspect: async () => {
      inspect++
      return { running: false }
    },
    powerOn: async () => {
      boot++
      return { ok: true }
    },
    logger: quiet,
  })
  await new Promise((r) => setImmediate(r))
  assert.equal(inspect, 0)
  release()
  await operator
  await startup
  assert.equal(inspect, 0)
  assert.equal(boot, 0)
})
