import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { configureHybrid, createHybridGateway } from '../../src/company/hybrid-gateway.mjs'
import { resolveDrainTimeoutMs } from '../../src/lib/http/graceful-shutdown.mjs'
import { installRollingChild } from '../../src/lib/http/rolling-child.mjs'

test('hybrid is opt-in and keeps Node as the only topology writer', () => {
  const env = { HOST: '127.0.0.1', PORT: '9800', KIN_GATEWAY_ENABLED: '0', KIN_LEGACY_NODE: '1' }
  const original = { ...env }
  assert.equal(configureHybrid(env), null)
  assert.deepEqual(env, original)
  env.VM2API_HYBRID_CODEX = '1'
  assert.deepEqual(configureHybrid(env), { address: original.HOST, port: 9800 })
  assert.equal(env.HOST, '127.0.0.1')
  assert.equal(env.PORT, '8788')
  assert.equal(env.KIN_RUST_DATAPLANE_PLATFORMS, 'codex')
  assert.equal(env.KIN_SCHEDULER_TOPOLOGY_OWNER, 'node')
  assert.equal(env.KIN_CONTROL_PLANE, 'node')
  assert.ok(env.KIN_SCHEDULER_TOKEN)
  assert.equal(resolveDrainTimeoutMs(env), resolveDrainTimeoutMs(original))
})

test('hybrid fails closed if the local Rust binary is missing', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'missing-gateway-'))
  t.after(() => fs.rmdirSync(project))
  const gateway = createHybridGateway({ address: '127.0.0.1', port: 8787 })
  const failed = Promise.withResolvers()
  await assert.rejects(gateway.start(project, failed.resolve), /startup failed/)
  await failed.promise
  assert.equal(gateway.failed, true)
  await gateway.stop()
})

test('hybrid rejects incompatible ownership and listener settings before binding', () => {
  for (const invalid of [
    { KIN_STANDBY: '1' },
    { KIN_GATEWAY_EMBEDDED: '1' },
    { KIN_SCHEDULER_LISTEN: '127.0.0.1:1234' },
    { VM2API_ROLLING_CHILD: '1' },
    { KIN_NODE_INTERNAL_PORT: '8787' },
    { PORT: '0' },
    { PORT: '65536' },
  ])
    assert.throws(() => configureHybrid({ VM2API_HYBRID_CODEX: '1', ...invalid }))
})

test('hybrid handoff ignores a late Rust flush and keeps pending Node writes on the old controller', async (t) => {
  const channel = new EventEmitter()
  const messages = []
  channel.send = (m) => messages.push(m)
  const first = Promise.withResolvers()
  let checks = 0
  let writes = 0
  let retired = false
  const rolling = installRollingChild(http.createServer(), {
    channel,
    pendingWrites: () => writes,
    shutdown: () => {
      retired = true
    },
    hybrid: {
      listener: { address: '127.0.0.1', port: 9123 },
      idle: () => (++checks === 1 ? first.promise : checks > 2),
    },
  })
  const send = (type, id) => channel.emit('message', { type, id })
  t.after(() => send('resume', 'b'))
  rolling.ready()
  assert.equal(messages.shift().port, 9123)
  send('drain', 'a')
  send('resume', 'a')
  send('drain', 'b')
  first.resolve(true)
  await delay(0)
  send('retire', 'b')
  assert.equal(retired, false)
  assert.deepEqual(messages, [{ type: 'busy', id: 'b' }])
  writes = 1
  await delay(50)
  assert.equal(messages.length, 1)
  writes = 0
  for (let n = 0; n < 20 && messages.length === 1; n++) await delay(25)
  assert.deepEqual(messages.at(-1), { type: 'drained', id: 'b' })
  send('retire', 'b')
  assert.equal(retired, true)
})
