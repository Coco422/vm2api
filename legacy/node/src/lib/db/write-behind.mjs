/** Single-connection, transactional write batches. Keep failed work in order until committed.
 * Callbacks must contain replay-safe database writes; this is an in-memory queue,
 * not protection against SIGKILL, power loss or a destroyed database.
 */
let batchSize = 32
let maxQueueSize = 10000
const metrics = {
  enqueued: 0,
  flushed: 0,
  batches: 0,
  overflows: 0,
  overflowDrains: 0,
  errors: 0,
  dropped: 0,
  highWaterMark: 0,
  lastFlushMs: 0,
}
const RETRY_MS = 1000
const queue = []
let scheduled = null
let db = null
let rollbackFailed = false

export function armWriteBehind(database, opts) {
  if (opts) configureWriteBehind(opts)
  const next = database || null
  if (next !== db && queue.length) throw pendingError()
  db = next
  if (!db) cancelScheduled()
}

export function writeBehindArmed() {
  return !!db
}

export function enqueueWrite(fn) {
  if (!db) throw new Error('write-behind database is not armed')
  if (typeof fn !== 'function') return false
  metrics.enqueued++
  if (queue.length >= maxQueueSize) {
    metrics.overflows++
    if (!drainBatch()) metrics.overflowDrains++
    // Never drop accepted billing. Failed batches remain ordered until recovery.
  }
  queue.push(fn)
  metrics.highWaterMark = Math.max(metrics.highWaterMark, queue.length)
  schedule()
  return true
}

function cancelScheduled() {
  if (scheduled) {
    clearImmediate(scheduled)
    clearTimeout(scheduled)
    scheduled = null
  }
}

function pendingError(cause) {
  const err = new Error(`write-behind has ${queue.length} uncommitted write(s)`, { cause })
  err.code = 'WRITE_BEHIND_PENDING'
  return err
}

export function flushWrites() {
  cancelScheduled()
  while (queue.length) {
    const failure = drainBatch()
    if (failure) {
      schedule(true)
      throw pendingError(failure)
    }
  }
}

export function pendingWrites() {
  return queue.length
}

function schedule(retry = false) {
  if (scheduled || !queue.length || !db) return
  const run = () => {
    scheduled = null
    const failure = drainBatch()
    if (failure) console.warn('[write-behind] batch retained; retrying:', failure.message)
    schedule(!!failure)
  }
  scheduled = retry ? setTimeout(run, RETRY_MS) : setImmediate(run)
  scheduled.unref?.()
}

function drainBatch() {
  if (!queue.length) return null
  if (!db) return new Error('database is not armed')
  if (rollbackFailed) return new Error('rollback failed; database connection requires recovery')
  // Do not remove work until COMMIT succeeds. Failed callbacks roll the entire batch back.
  const batch = queue.slice(0, batchSize)
  const started = performance.now()
  const nested = db.isTransaction || db.inTransaction
  let began = false
  try {
    db.exec(nested ? 'SAVEPOINT wb_outer_batch' : db.engine === 'postgres' ? 'BEGIN' : 'BEGIN IMMEDIATE')
    began = true
    for (const fn of batch) fn()
    db.exec(nested ? 'RELEASE SAVEPOINT wb_outer_batch' : 'COMMIT')
    queue.splice(0, batch.length)
    metrics.flushed += batch.length
    metrics.batches++
    metrics.lastFlushMs = performance.now() - started
    return null
  } catch (err) {
    metrics.errors++
    if (began) {
      try {
        db.exec(nested ? 'ROLLBACK TO SAVEPOINT wb_outer_batch' : 'ROLLBACK')
        if (nested) db.exec('RELEASE SAVEPOINT wb_outer_batch')
      } catch {
        // An uncertain transaction must never be replayed or declared flushed.
        rollbackFailed = true
      }
    }
    return err
  }
}

export function configureWriteBehind({ maxQueueSize: max, batchSize: batch } = {}) {
  if (max !== undefined)
    maxQueueSize = Number.isFinite(Number(max)) && Number(max) > 0 ? Math.trunc(Number(max)) : 10000
  if (batch !== undefined)
    batchSize = Number.isFinite(Number(batch)) && Number(batch) > 0 ? Math.trunc(Number(batch)) : 32
}
export function writeBehindStats() {
  return { armed: !!db, queued: queue.length, maxQueueSize, batchSize, draining: !!scheduled, ...metrics }
}
export function resetWriteBehindStats() {
  for (const k of Object.keys(metrics)) metrics[k] = 0
  metrics.highWaterMark = queue.length
}
