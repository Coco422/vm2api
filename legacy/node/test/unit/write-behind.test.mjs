import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { withTransaction } from '../../src/lib/db/database.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'
import { createPgLogWriter } from '../../src/lib/db/pg/pg-log-writer.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { retainFailedPgUsage, pendingAccountingWrites, flushAccounting } from '../../src/company/accounting-barrier.mjs'
import {
  configureWriteBehind,
  resetWriteBehindStats,
  writeBehindStats,
  armWriteBehind,
  enqueueWrite,
  flushWrites,
  pendingWrites,
  writeBehindArmed,
} from '../../src/lib/db/write-behind.mjs'

test('finish returns before the usage row is written, and flush commits it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-write-behind-'))
  const { db, close } = await openTestDatabase({ prefix: 'wb_finish' })
  const store = new RequestLogStore({ dataDir: dir, db, mode: 'normal' })
  armWriteBehind(db)
  try {
    const ctx = store.start({ headers: {}, socket: {} }, { protocol: 'anthropic.messages', pathName: '/v1/messages' })
    const summary = store.finish(ctx, { status: 200, model: 'claude-haiku-4-5', input_tokens: 3, output_tokens: 1 })
    assert.equal(pendingWrites() > 0, true)
    assert.equal(store.repo.getByRequestId(summary.request_id), null)
    flushWrites()
    assert.equal(pendingWrites(), 0)
    assert.equal(store.repo.getByRequestId(summary.request_id)?.status, 200)
    assert.equal(writeBehindArmed(), true)
  } finally {
    armWriteBehind(null)
    flushWrites()
    await close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

for (const phase of ['BEGIN IMMEDIATE', 'statement', 'COMMIT']) {
  test(`${phase} failure keeps an atomic batch and replays each ledger row once`, async () => {
    const { enqueueWrite } = await import('../../src/lib/db/write-behind.mjs')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-write-behind-fault-'))
    const { db, close } = await openTestDatabase({ prefix: 'wb_company' })
    db.exec('CREATE TABLE fault_ledger (id TEXT PRIMARY KEY, amount INTEGER)')
    let fail = true
    armWriteBehind({
      exec(sql) {
        if (fail && sql === phase) throw new Error(`injected ${phase}`)
        return db.exec(sql)
      },
    })
    const insert = db.prepare('INSERT INTO fault_ledger VALUES (?, ?) ON CONFLICT(id) DO NOTHING')
    try {
      enqueueWrite(() => insert.run('a', 3))
      enqueueWrite(() => {
        if (phase === 'statement' && fail) throw new Error('injected statement')
        insert.run('b', 7)
      })
      assert.throws(flushWrites, { code: 'WRITE_BEHIND_PENDING' })
      assert.equal(pendingWrites(), 2)
      assert.equal(db.prepare('SELECT count(*) AS n FROM fault_ledger').get().n, 0)
      assert.throws(() => armWriteBehind(null), { code: 'WRITE_BEHIND_PENDING' })
      fail = false
      flushWrites()
      flushWrites()
      assert.equal(pendingWrites(), 0)
      assert.deepEqual(
        { ...db.prepare('SELECT count(*) AS n, sum(amount) AS total FROM fault_ledger').get() },
        { n: 2, total: 10 },
      )
    } finally {
      fail = false
      flushWrites()
      armWriteBehind(null)
      await close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('a failed summary insert is retained; retry preserves completion-time ownership', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-write-behind-summary-'))
  const { db, close } = await openTestDatabase({ prefix: 'wb_company' })
  const store = new RequestLogStore({ dataDir: dir, db, mode: 'normal' })
  armWriteBehind(db)
  const insert = store.repo.insertSummaryIfAbsent.bind(store.repo)
  let fail = true
  let owner = 'original-owner'
  store.repo.vmOwnerOf = () => owner
  store.repo.insertSummaryIfAbsent = (summary) => {
    if (fail) throw new Error('injected ledger failure')
    return insert(summary)
  }
  try {
    const ctx = store.start({ headers: {}, socket: {} }, { protocol: 'anthropic.messages', pathName: '/v1/messages' })
    const row = store.finish(ctx, { status: 200, vm_id: 'vm-owned', input_tokens: 5, model: 'claude-haiku-4-5' })
    owner = 'new-owner'
    assert.throws(flushWrites, { code: 'WRITE_BEHIND_PENDING' })
    assert.equal(pendingWrites(), 1)
    fail = false
    flushWrites()
    assert.equal(store.repo.getByRequestId(row.request_id).vm_owner_user_id, 'original-owner')
  } finally {
    fail = false
    flushWrites()
    armWriteBehind(null)
    await close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('graceful shutdown waits for queued ledger recovery before reporting completion', async () => {
  const { enqueueWrite } = await import('../../src/lib/db/write-behind.mjs')
  const { createGracefulShutdown } = await import('../../src/lib/http/graceful-shutdown.mjs')
  let fail = true
  let committed = false
  const exits = []
  armWriteBehind({
    exec(sql) {
      if (fail && sql === 'COMMIT') throw new Error('injected commit')
    },
  })
  enqueueWrite(() => {
    committed = true
  })
  const shutdown = createGracefulShutdown({
    logger: { log() {}, warn() {} },
    afterDrain: () => {
      flushWrites()
      armWriteBehind(null)
    },
    exit: (code) => exits.push(code),
  })
  const done = shutdown.shutdown()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(exits, [])
  assert.equal(pendingWrites(), 1)
  fail = false
  await done
  assert.equal(committed, true)
  assert.equal(pendingWrites(), 0)
  assert.deepEqual(exits, [0])
})

test('write-behind enforces bounded maxQueueSize by draining a batch synchronously on overflow without data loss', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-write-behind-cap-'))
  const { db, close } = await openTestDatabase({ prefix: 'wb_company' })
  resetWriteBehindStats()
  armWriteBehind(db, { maxQueueSize: 5, batchSize: 3 })
  try {
    const stmt = db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
    const ts = new Date().toISOString()
    for (let i = 1; i <= 10; i += 1) {
      enqueueWrite(() => stmt.run(`wb_k_${i}`, JSON.stringify(i), ts))
      assert.ok(pendingWrites() <= 5, `queue length ${pendingWrites()} must not exceed maxQueueSize=5`)
    }

    const beforeFlush = writeBehindStats()
    assert.ok(beforeFlush.overflows >= 1)
    assert.ok(beforeFlush.overflowDrains >= 1)
    assert.ok(beforeFlush.flushed >= 3)
    assert.equal(beforeFlush.dropped, 0)
    assert.ok(beforeFlush.highWaterMark <= 5)

    flushWrites()
    assert.equal(pendingWrites(), 0)
    const afterFlush = writeBehindStats()
    assert.equal(afterFlush.enqueued, 10)
    assert.equal(afterFlush.flushed, 10)
    assert.equal(afterFlush.dropped, 0)
    assert.equal(afterFlush.errors, 0)

    const count = db.prepare("SELECT COUNT(*) AS c FROM settings WHERE key LIKE 'wb_k_%'").get().c
    assert.equal(count, 10)
  } finally {
    configureWriteBehind({ maxQueueSize: 10_000, batchSize: 32 })
    armWriteBehind(null)
    flushWrites()
    await close()
  }
})

test('failed callbacks retain the complete batch and unarmed writes fail closed', async () => {
  const { db, close } = await openTestDatabase({ prefix: 'wb_retry' })
  let fail = true
  armWriteBehind(db, { maxQueueSize: 4, batchSize: 4 })
  const insert = db.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING',
  )
  try {
    enqueueWrite(() => insert.run('before-fault', '1', new Date().toISOString()))
    enqueueWrite(() => {
      if (fail) throw new Error('recoverable failure')
    })
    enqueueWrite(() => insert.run('after-fault', '2', new Date().toISOString()))
    assert.throws(flushWrites, { code: 'WRITE_BEHIND_PENDING' })
    assert.equal(pendingWrites(), 3)
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM settings WHERE key IN ('before-fault', 'after-fault')").get().n,
      0,
    )
    fail = false
    flushWrites()
    assert.equal(pendingWrites(), 0)
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM settings WHERE key IN ('before-fault', 'after-fault')").get().n,
      2,
    )
    armWriteBehind(null)
    assert.throws(() => enqueueWrite(() => {}), /not armed/)
    assert.equal(pendingWrites(), 0)
  } finally {
    fail = false
    flushWrites()
    armWriteBehind(null)
    configureWriteBehind({ maxQueueSize: 10_000, batchSize: 32 })
    await close()
  }
})

test('PG write failure stays behind the accounting barrier and replays once with original ownership', async () => {
  const { db, close } = await openTestDatabase({ prefix: 'company_pg_failed_usage' })
  const repo = new UsageLogsRepo(db)
  let databaseUnavailable = true
  armWriteBehind({
    exec(sql) {
      if (databaseUnavailable) throw new Error('test database temporarily unavailable')
      return db.exec(sql)
    },
  })
  const writer = createPgLogWriter(
    {
      async query() {
        throw new Error('test PG writer failure')
      },
    },
    {
      flushIntervalMs: 60_000,
      onError() {},
      onRetainUsage: (summary) => retainFailedPgUsage(repo, summary),
    },
  )
  try {
    writer.enqueueUsageLog({
      id: 'pg-retry',
      request_id: 'pg-retry',
      created_at: new Date().toISOString(),
      vm_id: 'reused-vm',
      user_id: 'original-tenant',
      vm_owner_user_id: 'original-tenant',
      status: 200,
      input_tokens: 5,
      actual_cost: 3,
    })
    await writer.flush()
    assert.equal(writer.stats().dropped, 0)
    assert.equal(pendingAccountingWrites(null, writer), 1)
    await assert.rejects(flushAccounting(null, writer), { code: 'WRITE_BEHIND_PENDING' })
    assert.equal(repo.getByRequestId('pg-retry'), null)
    databaseUnavailable = false
    await flushAccounting(null, writer)
    await flushAccounting(null, writer)
    assert.equal(pendingAccountingWrites(null, writer), 0)
    assert.equal(repo.getByRequestId('pg-retry').vm_owner_user_id, 'original-tenant')
    assert.equal(repo.getByRequestId('pg-retry').actual_cost, 3)
    assert.equal(db.prepare('SELECT count(*) AS n FROM usage_logs').get().n, 1)
  } finally {
    databaseUnavailable = false
    await writer.close()
    flushWrites()
    armWriteBehind(null)
    await close()
  }
})

test('a rejected PG enqueue falls back to retained ledger writes', async () => {
  const { db, close } = await openTestDatabase({ prefix: 'company_pg_full_usage' })
  armWriteBehind(db)
  const rejectedWriter = { enqueueUsageLog: () => false, stats: () => ({ closed: false }) }
  const store = new RequestLogStore({ db, mode: 'normal', pgLogWriter: rejectedWriter })
  try {
    const req = store.start({ headers: {}, apiKeyRecord: { user_id: 'alice' } })
    store.finish(req, { status: 200, vm_id: 'vm-a', total_cost: 2 })
    assert.equal(pendingWrites(), 1)
    flushWrites()
    assert.equal(store.repo.getByRequestId(req.request_id).user_id, 'alice')
  } finally {
    flushWrites()
    armWriteBehind(null)
    await close()
  }
})

test('write-behind uses savepoint inside active outer transaction without issuing COMMIT/ROLLBACK', async () => {
  const sqlLog = []
  const mockDb = {
    engine: 'postgres',
    isTransaction: true,
    exec(sql) {
      sqlLog.push(sql)
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        throw new Error(`unexpected top-level transaction statement while isTransaction=true: ${sql}`)
      }
    },
  }

  resetWriteBehindStats()
  armWriteBehind(mockDb, { maxQueueSize: 2, batchSize: 2 })
  try {
    const executed = []
    enqueueWrite(() => executed.push('w1'))
    let fail = true
    enqueueWrite(() => {
      if (fail) throw new Error('item-boom')
      executed.push('w2')
    })
    assert.throws(flushWrites, { code: 'WRITE_BEHIND_PENDING' })
    assert.equal(pendingWrites(), 2)
    fail = false
    executed.length = 0
    enqueueWrite(() => executed.push('w3'))
    flushWrites()

    assert.equal(pendingWrites(), 0)
    assert.deepEqual(executed, ['w1', 'w2', 'w3'])
    assert.equal(mockDb.isTransaction, true)
    assert.ok(sqlLog.includes('SAVEPOINT wb_outer_batch'))
    assert.ok(sqlLog.includes('RELEASE SAVEPOINT wb_outer_batch'))
    assert.ok(sqlLog.includes('ROLLBACK TO SAVEPOINT wb_outer_batch'))
    assert.ok(!sqlLog.includes('COMMIT'))
    assert.ok(!sqlLog.includes('ROLLBACK'))

    const stats = writeBehindStats()
    assert.equal(stats.flushed, 3)
    assert.equal(stats.dropped, 0)
    assert.equal(stats.errors, 1)
  } finally {
    configureWriteBehind({ maxQueueSize: 10_000, batchSize: 32 })
    armWriteBehind(null)
    flushWrites()
  }
})

test('write-behind inside real PG18 withTransaction does not prematurely commit outer transaction on rollback', async () => {
  const { db, close } = await openTestDatabase({ prefix: 'wb_outer_tx' })
  resetWriteBehindStats()
  armWriteBehind(db, { maxQueueSize: 4, batchSize: 2 })
  try {
    const ts = new Date().toISOString()
    const stmt = db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
    assert.throws(() => {
      withTransaction(db, () => {
        stmt.run('outer_uncommitted_key', JSON.stringify('secret'), ts)
        enqueueWrite(() => stmt.run('wb_nested_key', JSON.stringify('nested'), ts))
        flushWrites()
        throw new Error('abort_outer_tx')
      })
    }, /abort_outer_tx/)

    const outerRow = db.prepare("SELECT value FROM settings WHERE key = 'outer_uncommitted_key'").get()
    const nestedRow = db.prepare("SELECT value FROM settings WHERE key = 'wb_nested_key'").get()
    assert.equal(outerRow, undefined, 'outer uncommitted write must roll back when outer tx aborts')
    assert.equal(nestedRow, undefined, 'nested write-behind savepoint must roll back with outer tx')
  } finally {
    configureWriteBehind({ maxQueueSize: 10_000, batchSize: 32 })
    armWriteBehind(null)
    flushWrites()
    await close()
  }
})

test('flushWrites reschedules background drain when drainBatch temporarily fails to begin', async () => {
  let failBegin = true
  const mockDb = {
    engine: 'postgres',
    inTransaction: false,
    exec(sql) {
      if (sql === 'BEGIN' && failBegin) {
        throw new Error('temporary_tx_busy')
      }
    },
  }

  resetWriteBehindStats()
  armWriteBehind(mockDb, { maxQueueSize: 16, batchSize: 4 })
  try {
    const ran = []
    enqueueWrite(() => ran.push('deferred-1'))
    assert.throws(flushWrites, { code: 'WRITE_BEHIND_PENDING' })
    assert.equal(pendingWrites(), 1)

    failBegin = false
    await new Promise((r) => setTimeout(r, 1200))
    assert.equal(pendingWrites(), 0)
    assert.deepEqual(ran, ['deferred-1'])
  } finally {
    configureWriteBehind({ maxQueueSize: 10_000, batchSize: 32 })
    armWriteBehind(null)
    flushWrites()
  }
})
