import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { LiveLogCache } from '../../src/lib/cache/live-log-cache.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'
import { armWriteBehind, flushWrites } from '../../src/lib/db/write-behind.mjs'

async function fixture(t, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-owner-'))
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'owner_keep' })
  const live = new LiveLogCache()
  const store = new RequestLogStore({ dataDir: dir, db, mode, cache: { liveLogs: live } })
  let current = 'A'
  store.repo.vmOwnerOf = () => current
  armWriteBehind(db)
  t.after(async () => {
    flushWrites()
    armWriteBehind(null)
    await close()
    live.clearLocal()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return {
    store,
    live,
    transfer: (id) => {
      current = id
    },
    visible: async (id, owner) =>
      (await live.listLiveAndRecent({ ownerUserId: owner })).some((r) => r.request_id === id),
  }
}

for (const mode of ['normal', 'off']) {
  test(mode + ' bill retains authenticated caller across transfers before finish and commit', async (t) => {
    const { store, live, transfer, visible } = await fixture(t, mode)
    const ctx = store.start({ headers: {}, apiKeyRecord: { user_id: 'A' } }, { vm_id: 'vm-1', owner_user_id: 'B' })
    transfer('B')
    store.updatePhase(ctx.request_id, { vm_id: 'vm-1', phase: 'streaming' })
    assert.equal(await visible(ctx.request_id, 'B'), false)
    if (mode === 'normal') assert.equal(await visible(ctx.request_id, 'A'), true)
    const row = store.finish(ctx, { vm_id: 'vm-1', status: 200 })
    transfer('C')
    flushWrites()
    assert.equal(live.getInflightUserId(ctx.request_id), null)
    assert.equal(row.user_id, 'A')
    assert.equal(row.vm_owner_user_id, 'A')
    assert.equal(store.repo.belongsToOwner(ctx.request_id, 'A'), true)
    for (const other of ['B', 'C']) {
      assert.equal(store.repo.belongsToOwner(ctx.request_id, other), false)
      assert.equal(await visible(ctx.request_id, other), false)
    }
  })
}

test('late authentication binds live phases and the ledger; abort clears caller state', async (t) => {
  const { store, live, transfer, visible } = await fixture(t, 'normal')
  const req = new EventEmitter()
  req.headers = {}
  const ctx = store.start(req)
  store.updatePhase(ctx.request_id, { user_id: 'A', phase: 'routing' })
  assert.equal(live.getInflightUserId(ctx.request_id), 'A')
  transfer('B')
  store.updatePhase(ctx.request_id, { vm_id: 'vm-1' })
  assert.equal(await visible(ctx.request_id, 'B'), false)
  req.emit('aborted')
  assert.equal(live.getInflightUserId(ctx.request_id), null)
  store.updatePhase(ctx.request_id, { vm_id: 'vm-1' })
  assert.equal(await visible(ctx.request_id, 'A'), false)
  assert.equal(await visible(ctx.request_id, 'B'), false)
  const late = store.start({ headers: {} })
  const row = store.finish(late, { user_id: 'A', vm_id: 'vm-1', status: 200 })
  flushWrites()
  assert.equal(row.vm_owner_user_id, 'A')
  assert.equal(store.repo.belongsToOwner(late.request_id, 'B'), false)
})

test('master keeps actual VM ownership; a non-VM request has no VM owner', async (t) => {
  const { store, visible } = await fixture(t, 'normal')
  const master = store.start({ headers: {}, apiKeyKind: 'master' })
  store.updatePhase(master.request_id, { vm_id: 'vm-1' })
  assert.equal(await visible(master.request_id, 'A'), true)
  const row = store.finish(master, { vm_id: 'vm-1', status: 200 })
  assert.equal(row.user_id, null)
  assert.equal(row.vm_owner_user_id, 'A')
  const endpoint = store.start({ headers: {}, apiKeyRecord: { user_id: 'A' } })
  assert.equal(store.finish(endpoint, { status: 200 }).vm_owner_user_id, null)
})
