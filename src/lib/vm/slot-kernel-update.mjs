import fs from 'node:fs/promises'
import crypto from 'node:crypto'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { inspectLocalSlotKernel, publishLocalSlotKernel, restartLocalSlotKernel } from './local-slot-kernel-update.mjs'
import { isDeepStrictEqual } from 'node:util'
import { inspectWrapUpdateTopology, restartDedicatedWrapSlot, migrateLegacyWrapSlot } from '../cluster/remote-slot.mjs'
import { proveLegacyWrapIdleKernel } from '../cluster/wrap-idle-proof.mjs'
import { pushKernelSelection } from '../cluster/remote-slot-files.mjs'
import { rustKernelHealth, rustKernelPaths } from '../transport/rust-kernel-client.mjs'
import { restartRustKernel, wrapHopInflight, expectedKernelSlots } from '../transport/rust-kernel-supervisor.mjs'
import { slotExec } from './slot-runtime.mjs'
import { withSlotMaintenance } from './slot-maintenance.mjs'
import { getVm, markUnschedulable, patchVmRecord } from './vm-registry.mjs'
import { applyUnschedulable, deriveScheduleFields } from '../pool/schedule-state.mjs'

export function beginSlotUpdate(project, id) {
  const tag = crypto.randomUUID()
  let previous = null
  const saved = patchVmRecord(project, id, (record) => {
    if (['slot_update_in_progress', 'slot_update_incomplete'].includes(record.unschedulable?.detail?.code))
      throw new Error('slot_update_pending')
    previous = record.unschedulable || null
    applyUnschedulable(record, 'maintenance_failed', { code: 'slot_update_in_progress', tag })
  })
  if (!saved) throw new Error('slot_update_superseded')
  return { tag, previous }
}

export function finishSlotUpdate(project, id, pending) {
  const saved = patchVmRecord(project, id, (record) => {
    if (record.unschedulable?.detail?.tag !== pending.tag) throw new Error('slot_update_superseded')
    if (pending.previous) record.unschedulable = pending.previous
    else delete record.unschedulable
    deriveScheduleFields(record)
  })
  if (!saved) throw new Error('slot_update_superseded')
  return saved
}

// This old kernel can overcount ready slots after jobs finish. Its independent
// memory admission counters remain authoritative; never infer idle from ready>=total.
export function legacyWrapCounterIdle(health, slots) {
  const native = health?.native_host
  const memory = health?.memory
  return (
    slots === 20 &&
    health?.ok === true &&
    health.healthy === true &&
    health.recovering === false &&
    Number.isSafeInteger(health.ready_slots) &&
    health.ready_slots > slots &&
    health.closed_slots === 0 &&
    native?.protocol_version === 2 &&
    native.slots === 20 &&
    memory?.native_host?.protocol_version === 2 &&
    memory.native_host.slots === 20 &&
    ['running', 'pending', 'inflight_payload'].every((k) => memory[k] === 0)
  )
}

export function sameUpdatedTopology(before, after, migration) {
  if (!migration) return isDeepStrictEqual(before, after)
  if (before.id !== migration.oldId || after.id !== migration.newId || after.legacyWrap) return false
  const omit = ({ id, legacyWrap, dynamicBridge, ...rest }) => rest
  return isDeepStrictEqual(omit(before), omit(after))
}

export async function waitDedicatedWrapHealth(exec, slots, { health = rustKernelHealth, timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs
  do {
    const state = await health(exec, { timeoutMs: 1000 })
    if (
      state?.ok === true &&
      state.ready !== false &&
      state.healthy !== false &&
      state.recovering !== true &&
      state.ready_slots === slots &&
      state.closed_slots === 0
    )
      return { ok: true }
    if (Date.now() < deadline) await delay(250)
  } while (Date.now() < deadline)
  return { ok: false }
}

export async function updateSlotKernel({ project, vm, routing, watchdog, poolScheduler }, ops = {}) {
  const fail = (code) => ({ id: vm.id, ok: false, code })
  if (!poolScheduler?.vmInflight || !watchdog?.hold || !watchdog?.release) return fail('kernel_lifecycle_unavailable')
  const local = !vm.node_id
  const inspect =
    ops.inspect ||
    (local ? (record, config) => inspectLocalSlotKernel(project, record, config) : inspectWrapUpdateTopology)
  let writing = false
  try {
    const before = await inspect(vm, routing)
    const apply = async () => {
      const current = (ops.current || getVm)(project, vm.id)
      if (!current || !isDeepStrictEqual(before, await inspect(current, routing))) return fail('slot_update_superseded')
      const exec = slotExec(project, current)
      let legacyKernelProven = null
      const idle = async () => {
        const health = await (ops.health || rustKernelHealth)(exec)
        const total = before.slots
        let legacyIdle = false
        if (legacyWrapCounterIdle(health, total)) {
          const proof = await (ops.legacyIdleKernel || proveLegacyWrapIdleKernel)(current, before, legacyKernelProven)
          if (!proof) return false
          legacyKernelProven = proof
          await delay(250)
          const second = await (ops.health || rustKernelHealth)(exec)
          legacyIdle =
            legacyWrapCounterIdle(second, total) &&
            Number.isInteger(health.cli_pid) &&
            health.cli_pid > 0 &&
            second.cli_pid === health.cli_pid &&
            second.ready_slots === health.ready_slots &&
            !!(await (ops.legacyIdleKernel || proveLegacyWrapIdleKernel)(current, before, legacyKernelProven))
        }
        if (
          !health?.ok ||
          health.recovering ||
          health.healthy === false ||
          !Number.isInteger(health.ready_slots) ||
          !Number.isInteger(health.closed_slots) ||
          (!legacyIdle && health.ready_slots + health.closed_slots !== total) ||
          ['running', 'pending', 'inflight_payload'].some(
            (k) => health.memory?.[k] != null && health.memory[k] !== 0,
          ) ||
          ['active', 'active_requests', 'waiting', 'queued', 'cleaning'].some(
            (k) => health[k] != null && health[k] !== 0,
          ) ||
          wrapHopInflight(exec) ||
          poolScheduler.vmInflight.get(vm.id)
        )
          return false
        return true
      }
      if (before.running && !(await idle())) return fail('slot_update_busy')
      if (before.running && !local) {
        const bytes = await fs.readFile(rustKernelPaths(exec).configPath)
        if (
          expectedKernelSlots(exec) !== before.slots ||
          crypto.createHash('sha256').update(bytes).digest('hex') !== before.configSha
        )
          return fail('slot_kernel_config_drift')
      }
      let migration = null
      let migrationFile = null
      const saveMigration =
        ops.saveMigration ||
        (async (receipt) => {
          const tmp = migrationFile + '.' + crypto.randomUUID() + '.tmp'
          await fs.writeFile(tmp, JSON.stringify(receipt) + '\n', { mode: 0o600, flag: 'wx' })
          await fs.rename(tmp, migrationFile)
        })
      if (before.legacyWrap && !ops.saveMigration) {
        migrationFile = path.join(path.dirname(rustKernelPaths(exec).configPath), 'forward-wrap-update.json')
        await fs.writeFile(migrationFile, JSON.stringify({ stage: 'prepared', oldId: before.id }) + '\n', {
          mode: 0o600,
          flag: 'wx',
        })
      }
      const onReplace = () => {
        writing = true
      }
      // Persist before the first byte changes. A controller crash must not let a
      // timed-out temporary hold or a healthy kernel automatically resume this slot.
      const pending = (ops.beginUpdate || beginSlotUpdate)(project, vm.id)
      if (!local || ops.publish) onReplace()
      const published =
        local && !ops.publish
          ? await publishLocalSlotKernel(current, project, onReplace)
          : await (ops.publish || pushKernelSelection)(current, project, 'cli-node')
      if (!published?.ok) throw new Error('slot_payload_publish_failed')
      let kernel = { ok: true, skipped: true, reason: 'vm_stopped' }
      if (before.running) {
        if (!isDeepStrictEqual(before, await inspect(current, routing))) throw new Error('slot_update_topology_changed')
        if (!(await idle())) throw new Error('slot_update_became_busy')
        writing = true
        if (before.legacyWrap) {
          migration = await (ops.migrateLegacy || migrateLegacyWrapSlot)(current, before, saveMigration)
          kernel = await (ops.waitDedicated || waitDedicatedWrapHealth)(exec, before.slots)
        } else if (local && !ops.restart) kernel = await restartLocalSlotKernel(exec, before)
        else if (before.dynamicBridge) {
          await (ops.restartDedicated || restartDedicatedWrapSlot)(current, before)
          kernel = await (ops.waitDedicated || waitDedicatedWrapHealth)(exec, before.slots)
        } else kernel = await (ops.restart || restartRustKernel)(exec)
      }
      if (!kernel?.ok) throw new Error('kernel_restart_failed')
      if (!sameUpdatedTopology(before, await inspect(current, routing), migration))
        throw new Error('slot_update_topology_changed')
      if (migration) {
        const saved = (ops.persistMigration || patchVmRecord)(project, vm.id, (record) => {
          if (
            record.node_id !== current.node_id ||
            record.runtime?.container !== current.runtime?.container ||
            record.runtime?.container_id !== current.runtime?.container_id
          )
            throw new Error('slot_update_superseded')
          record.runtime = { ...record.runtime, container_id: migration.newId, started_at: migration.startedAt }
        })
        if (
          !saved ||
          saved.runtime?.container_id !== migration.newId ||
          saved.runtime.started_at !== migration.startedAt
        )
          throw new Error('slot_update_superseded')
      }
      ;(ops.finishUpdate || finishSlotUpdate)(project, vm.id, pending)
      if (migration) await saveMigration({ ...migration, stage: 'verified' })
      return {
        id: vm.id,
        ok: true,
        kernel_changed: !!published.wrap?.pushed,
        restarted: before.running,
        kernel,
        ...(migration
          ? { container_migration: { old_id: migration.oldId, new_id: migration.newId, backup: migration.backup } }
          : {}),
      }
    }
    if (!before.running) return await apply()
    const result = await (ops.maintenance || withSlotMaintenance)({
      projectRoot: project,
      id: vm.id,
      watchdog,
      poolScheduler,
      operation: async () => {
        try {
          return await apply()
        } catch (error) {
          if (writing)
            (ops.block || markUnschedulable)(project, vm.id, 'maintenance_failed', { code: 'slot_update_incomplete' })
          throw error
        }
      },
    })
    return { ...result, id: vm.id }
  } catch (error) {
    const code = [
      'slot_update_topology_unsupported',
      'slot_payload_publish_failed',
      'slot_payload_digest_mismatch',
      'kernel_restart_failed',
      'slot_update_topology_changed',
    ].includes(error.message)
      ? error.message
      : 'slot_update_failed'
    return fail(code)
  }
}
