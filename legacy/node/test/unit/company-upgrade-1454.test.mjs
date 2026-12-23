import test from 'node:test'
import assert from 'node:assert/strict'
import { openTestDatabase, createPgTestSchema, dropPgTestSchema } from '../lib/pg-test-db.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFrozenSqliteDatabase } from '../../../../legacy/scripts/seed-mock-sqlite.mjs'
import { migrateSqliteToPostgres } from '../../../../legacy/scripts/migrate-sqlite-to-pg.mjs'
import { createPgSyncDb } from '../../src/lib/db/pg/pg-sync-db.mjs'
import { resolvePgConfig } from '../../src/lib/db/pg/config.mjs'
import { tenantTestKey } from '../../src/company/tenant-test.mjs'
import { ApiKeyStore } from '../../src/lib/admin/api-keys.mjs'

test('tenant tests select only an owned, usable key covering the VM, without minting credentials', async () => {
  const { db, close } = await openTestDatabase({ prefix: 'company_tenant_test' })
  try {
    const store = new ApiKeyStore({ db, hashSecret: 'synthetic-upgrade-test' })
    store.users.insert({
      id: 'tenant',
      email: 'tenant@example.test',
      username: 'tenant',
      password_hash: 'fixture',
      role: 'user',
      concurrency: 12,
    })
    store.users.insert({
      id: 'other',
      email: 'other@example.test',
      username: 'other',
      password_hash: 'fixture',
      role: 'user',
    })
    const vm = { id: 'vm-owned', owner_user_id: 'tenant', platform: 'anthropic' }
    store.create({ name: 'foreign', user_id: 'other' })
    const own = store.create({
      name: 'own',
      user_id: 'tenant',
      group_type: 'anthropic',
      allowed_vms: [vm.id],
      max_concurrency: 1,
    })
    const read = () => tenantTestKey({ store, userId: 'tenant', vm })
    const count = store.list().length
    assert.equal(read(), own.key)
    assert.equal(tenantTestKey({ store, userId: 'other', vm }), null)
    assert.equal(store.acquire(store.getById(own.id)).ok, true)
    assert.equal(read(), null, 'concurrency remains enforced')
    store.release(own.id)
    store.update(own.id, { status: 'disabled' })
    assert.equal(read(), null)
    assert.equal(store.list().length, count)
  } finally {
    await close()
  }
})

test('offline SQLite import preserves opaque tenant records and historical billing on PG', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'company-import-'))
  const file = path.join(dir, 'synthetic.db')
  const sqlite = createFrozenSqliteDatabase(file)
  const { schema, schemaUrl } = await createPgTestSchema({ prefix: 'company_import' })
  let db
  t.after(async () => {
    await db?.close()
    await dropPgTestSchema(schema)
    fs.rmSync(dir, { recursive: true, force: true })
  })
  sqlite.exec(`
    INSERT INTO users(id,email,username,password_hash,role,concurrency) VALUES('tenant','fixture@example.test','fixture','opaque-password','user',24);
    INSERT INTO api_keys(id,name,key,status,user_id,quota_used,max_concurrency,key_secret) VALUES('key-fixture','client','opaque-key-hash','active','tenant',12.345678,24,'opaque-encrypted-key');
    INSERT INTO vms(id,name,vm_json) VALUES('vm-fixture','fixture','{"id":"vm-fixture","owner_user_id":"tenant","identity":"opaque-identity","proxy":"opaque-proxy"}');
    INSERT INTO usage_logs(id,request_id,created_at,user_id,vm_owner_user_id,total_cost,actual_cost,input_tokens,output_tokens) VALUES('bill','request','2026-11-01T00:00:00Z','tenant','tenant',0.123456789,0.246913578,1234,567);
  `)
  const tables = ['users', 'api_keys', 'vms', 'usage_logs']
  const before = Object.fromEntries(
    tables.map((table) => [
      table,
      sqlite
        .prepare(`SELECT * FROM ${table}`)
        .all()
        .map((row) => ({ ...row })),
    ]),
  )
  sqlite.close()
  const result = await migrateSqliteToPostgres({ sqlitePath: file, pgUrl: schemaUrl, verify: true })
  assert.equal(result.verification.ok, true)
  db = await createPgSyncDb(resolvePgConfig({ connectionString: schemaUrl }))
  for (const table of tables) {
    const columns = Object.keys(before[table][0])
    const after = db.prepare(`SELECT ${columns.map((column) => '"' + column + '"').join(',')} FROM ${table}`).all()
    assert.deepEqual(
      after.map((row) => ({ ...row })),
      before[table],
      table,
    )
  }
})
