import { enqueueWrite, flushWrites, pendingWrites } from '../lib/db/write-behind.mjs'
import { getPgLogWriter } from '../lib/db/pg/pg-log-writer.mjs'

export function retainFailedPgUsage(repo, summary) {
  const record = structuredClone(summary)
  enqueueWrite(() => repo.insertSummaryIfAbsent(record))
  return true
}

export function pendingAccountingWrites(apiKeys, writer = getPgLogWriter()) {
  const stats = writer?.stats?.() || {}
  return (
    pendingWrites() +
    Number(stats.queued || 0) +
    Number(stats.activeChannels || 0) +
    Number(apiKeys?.usageFlushStats?.().pending || 0)
  )
}

export async function flushAccounting(apiKeys, writer = getPgLogWriter()) {
  await writer?.flush?.()
  await apiKeys?.flushUsage?.()
  flushWrites()
  if (pendingAccountingWrites(apiKeys, writer) !== 0) {
    throw Object.assign(new Error('accounting writes remain uncommitted'), { code: 'WRITE_BEHIND_PENDING' })
  }
}
