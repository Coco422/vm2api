import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, afterEach } from 'node:test'
import { openTestDatabase } from '../lib/pg-test-db.mjs'
let pgFixture
let freshHandles = []
beforeEach(async () => {
  pgFixture = await openTestDatabase({ prefix: 'statistics_repo', global: true })
})
afterEach(async () => {
  for (const fixture of freshHandles) await fixture.close()
  freshHandles = []
  await pgFixture?.close()
  pgFixture = null
})
const closeDatabase = () => {}
const createDatabase = () => pgFixture.db
const openDatabase = () => pgFixture.db

import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { StatisticsRepo, resolveWindow } from '../../src/lib/db/repos/statistics-repo.mjs'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { codexBodyToAnthropicMessage } from '../../src/lib/protocol/codex-convert.mjs'

let seq = 0

function seedUsers(db) {
  db.exec(`
    INSERT INTO users (id, email, username, password_hash) VALUES ('u1', 'a@x', 'alice', 'x'), ('u2', 'b@x', 'bob', 'x');
    INSERT INTO api_keys (id, name, key, user_id) VALUES ('k1', 'alice-key', 'sk-1', 'u1'), ('k2', 'bob-key', 'sk-2', 'u2');
    INSERT INTO vms (id, name, vm_json) VALUES ('vm-a', 'Slot A', '{}');
  `)
}

async function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-stats-'))
  const fresh = await openTestDatabase({ prefix: 'fresh_statistics_repo' })
  freshHandles.push(fresh)
  const db = fresh.db

  seedUsers(db)
  return db
}

function seed(db, rows) {
  const repo = new UsageLogsRepo(db)
  for (const r of rows) {
    seq++
    repo.insertSummary({
      id: `log_${seq}`,
      request_id: `req-${seq}`,
      log_mode: 'normal',
      method: 'POST',
      path: '/v1/messages',
      status: 200,
      model: 'claude-sonnet-4',
      ...r,
    })
  }
}

test('day buckets follow local midnights across a DST change', async () => {
  const tz = 'America/New_York'
  const now = Date.parse('2026-03-09T15:00:00Z') // 11:00 EDT, the day after spring-forward
  const { buckets, resolution } = resolveWindow('7days', tz, now)
  assert.equal(resolution, 'day')
  assert.equal(buckets.length, 7)
  assert.equal(new Date(buckets[0]).toISOString(), '2026-03-03T05:00:00.000Z')
  assert.equal(new Date(buckets[5]).toISOString(), '2026-03-08T05:00:00.000Z')
  assert.equal(new Date(buckets[6]).toISOString(), '2026-03-09T04:00:00.000Z')

  const db = await freshDb()
  seed(db, [
    { created_at: '2026-03-09T03:30:00.000Z', total_cost: 1 }, // 23:30 EDT on Mar 8
    { created_at: '2026-03-09T04:30:00.000Z', total_cost: 2 }, // 00:30 EDT on Mar 9
  ])
  const data = new StatisticsRepo(db).statistics({ range: '7days', dimension: 'model', tz, now })
  const cost = data.metrics.cost
  assert.equal(cost[5].date, '2026-03-08T05:00:00.000Z')
  assert.equal(cost[5].s0, 1)
  assert.equal(cost[6].s0, 2)
  assert.equal(data.tz, tz)
  assert.equal(data.since, '2026-03-03T05:00:00.000Z')
})

test('hourly buckets start at local midnight in half-hour zones; bad tz falls back to UTC', async () => {
  const db = await freshDb()
  const now = Date.parse('2026-05-01T00:00:00Z') // 05:30 in Kolkata
  seed(db, [
    { created_at: '2026-04-30T18:29:59.000Z', total_cost: 100 }, // previous local day
    { created_at: '2026-04-30T19:29:00.000Z', total_cost: 1 }, // 00:59 local
    { created_at: '2026-04-30T19:30:00.000Z', total_cost: 2 }, // 01:00 local
  ])
  const repo = new StatisticsRepo(db)
  const data = repo.statistics({ range: 'today', dimension: 'model', tz: 'Asia/Kolkata', now })
  assert.equal(data.resolution, 'hour')
  assert.equal(data.metrics.cost.length, 6)
  assert.equal(data.metrics.cost[0].date, '2026-04-30T18:30:00.000Z')
  assert.equal(data.metrics.cost[0].s0, 1)
  assert.equal(data.metrics.cost[1].s0, 2)
  assert.equal(data.totals.cost, 3)
  const utc = repo.statistics({ range: 'today', tz: 'Mars/Base', now })
  assert.equal(utc.tz, 'UTC')
  assert.equal(utc.since, '2026-05-01T00:00:00.000Z')
})

test('series keep the top 8 by cost, fold the rest into __others__, and name empty values', async () => {
  const db = await freshDb()
  const now = Date.parse('2026-05-01T12:00:00Z')
  const at = '2026-05-01T10:00:00.000Z'
  const rows = []
  for (let i = 1; i <= 10; i++) rows.push({ created_at: at, model: `m${i}`, total_cost: i, input_tokens: 10 })
  rows.push({ created_at: at, model: null, total_cost: 20 })
  seed(db, rows)
  const data = new StatisticsRepo(db).statistics({ range: 'today', dimension: 'model', tz: 'UTC', now })
  assert.deepEqual(
    data.series.map((s) => s.id),
    ['__none__', 'm10', 'm9', 'm8', 'm7', 'm6', 'm5', 'm4', '__others__'],
  )
  assert.equal(data.series[0].name, '未知')
  assert.deepEqual(
    data.series.map((s) => s.dataKey),
    ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'],
  )
  // m1 + m2 + m3 land in others.
  assert.deepEqual(data.seriesTotals.s8, { cost: 6, requests: 3, tokens: 30 })
  const hour10 = data.metrics.requests.find((p) => p.date === at)
  assert.equal(hour10.s8, 3)
  assert.equal(data.metrics.requests[0].s8, 0)
  assert.equal(data.totals.requests, 11)
})

test('deltas compare with the previous equal-length window', async () => {
  const db = await freshDb()
  const now = Date.parse('2026-05-08T12:00:00Z')
  // 7days window = [2026-05-02, now); previous = same span ending 2026-05-02.
  seed(db, [
    { created_at: '2026-05-05T00:00:00.000Z', total_cost: 3, input_tokens: 30 },
    { created_at: '2026-05-06T00:00:00.000Z', total_cost: 3, input_tokens: 30 },
    { created_at: '2026-04-28T00:00:00.000Z', total_cost: 2, input_tokens: 40 },
  ])
  const data = new StatisticsRepo(db).statistics({ range: '7days', tz: 'UTC', now })
  assert.equal(data.deltas.requests, 1)
  assert.equal(data.deltas.cost, 2)
  assert.equal(data.deltas.tokens, 0.5)
  const empty = new StatisticsRepo(db).statistics({ range: 'today', tz: 'UTC', now })
  assert.equal(empty.deltas.requests, null)
})

test('leaderboard sorts by official cost, names entities, and caps the limit', async () => {
  const db = await freshDb()
  const now = Date.parse('2026-05-01T12:00:00Z')
  const at = '2026-05-01T09:00:00.000Z'
  seed(db, [
    {
      created_at: at,
      user_id: 'u1',
      api_key_id: 'k1',
      total_cost: 1,
      actual_cost: 2,
      input_tokens: 80,
      cache_read_tokens: 20,
    },
    { created_at: at, user_id: 'u1', api_key_id: 'k1', total_cost: 1, status: 500, error_code: 'upstream_error' },
    { created_at: at, user_id: 'u2', api_key_id: 'k2', total_cost: 5, duration_ms: 100 },
    { created_at: at, user_id: null, api_key_id: null, total_cost: 0.5 },
  ])
  const repo = new StatisticsRepo(db)
  const board = repo.leaderboard({ range: 'today', scope: 'user', tz: 'UTC', now })
  assert.deepEqual(
    board.entries.map((e) => [e.id, e.name]),
    [
      ['u2', 'bob'],
      ['u1', 'alice'],
      ['__none__', '未知'],
    ],
  )
  const alice = board.entries[1]
  assert.equal(alice.totalRequests, 2)
  assert.equal(alice.successRequests, 1)
  assert.equal(alice.errorRequests, 1)
  assert.equal(alice.successRate, 0.5)
  assert.equal(alice.totalActualCost, 2)
  assert.equal(alice.cacheHitRate, 0.2)
  assert.equal(repo.leaderboard({ range: 'today', scope: 'key', limit: 1, tz: 'UTC', now }).entries[0].name, 'bob-key')
  assert.equal(repo.leaderboard({ range: 'today', scope: 'key', limit: 500, tz: 'UTC', now }).entries.length, 3)
})

test('cache hit rate uses disjoint input plus cache buckets for every route', async () => {
  const now = Date.parse('2026-05-01T12:00:00Z')
  const at = '2026-05-01T09:00:00.000Z'
  const disjoint = { input_tokens: 10, cache_read_tokens: 80, cache_creation_tokens: 10 }
  const cases = [
    {
      name: 'Claude writes previously made 80% display as 100.0%',
      row: { input_tokens: 20, cache_read_tokens: 80_000, cache_creation_tokens: 20_000 },
      rate: 80_000 / 100_020,
      display: '80.0',
    },
    { name: 'Codex kernel stores disjoint input', row: { ...disjoint, via: 'codex-kernel' }, rate: 0.8 },
    {
      name: 'Claude through Responses still uses input+read+write',
      row: {
        path: '/v1/responses',
        protocol: 'openai.responses',
        input_tokens: 20,
        cache_read_tokens: 40,
        cache_creation_tokens: 20,
      },
      rate: 0.5,
    },
    { name: 'cache creation without reads', row: { cache_creation_tokens: 100 }, rate: 0 },
    { name: 'missing input counts', row: { input_tokens: null, output_tokens: 50 }, rate: 0 },
  ]
  for (const { name, row, rate, display } of cases) {
    const db = await freshDb()
    try {
      seed(db, [{ created_at: at, user_id: 'u1', ...row }])
      const repo = new StatisticsRepo(db)
      const totals = repo.statistics({ range: 'today', tz: 'UTC', now }).totals
      const entry = repo.leaderboard({ range: 'today', scope: 'user', tz: 'UTC', now }).entries[0]
      assert.equal(totals.cacheHitRate, rate, `totals: ${name}`)
      assert.equal(entry.cacheHitRate, rate, `leaderboard: ${name}`)
      if (display) assert.equal((entry.cacheHitRate * 100).toFixed(1), display)
    } finally {
      db.close()
    }
  }
})

test('Codex 100k input / 80k cached / 2k out stores 20k input and totals 102k tokens', async () => {
  const now = Date.parse('2026-05-01T12:00:00Z')
  const at = '2026-05-01T09:00:00.000Z'
  const db = await freshDb()
  try {
    seed(db, [
      {
        created_at: at,
        user_id: 'u1',
        via: 'codex-kernel',
        model: 'gpt-5.4',
        input_tokens: 20_000,
        output_tokens: 2_000,
        cache_read_tokens: 80_000,
        cache_creation_tokens: 0,
      },
    ])
    const totals = new StatisticsRepo(db).statistics({ range: 'today', tz: 'UTC', now }).totals
    assert.equal(totals.inputTokens, 20_000)
    assert.equal(totals.tokens, 102_000)
    assert.notEqual(totals.tokens, 182_000)
  } finally {
    db.close()
  }
})

test('API OpenAI replies converted to non-streaming Anthropic retain disjoint historical cache counts', async () => {
  const now = Date.parse('2026-05-01T12:00:00Z')
  const at = '2026-05-01T09:00:00.000Z'
  for (const cacheWrite of [0, 10]) {
    const db = await freshDb()
    try {
      const upstream = {
        model: 'gpt-5.4',
        output: [],
        usage: {
          input_tokens: 100,
          output_tokens: 5,
          input_tokens_details: { cached_tokens: 80, cache_write_tokens: cacheWrite },
        },
      }
      const message = codexBodyToAnthropicMessage(upstream)
      // The API backend persists result.body.usage first. For an assembled
      // Anthropic reply it has already subtracted cache reads and writes.
      seed(db, [
        {
          created_at: at,
          user_id: 'u1',
          api_key_id: 'k1',
          vm_id: 'vm-a',
          model: 'claude-sonnet-4',
          upstream_model: upstream.model,
          pricing_model: 'unpriced',
          via: 'api-kernel',
          protocol: 'anthropic.messages',
          stream: false,
          input_tokens: message.usage.input_tokens,
          output_tokens: message.usage.output_tokens,
          cache_read_tokens: message.usage.cache_read_input_tokens,
          cache_creation_tokens: message.usage.cache_creation_input_tokens,
          total_cost: 0.25,
          actual_cost: 0.2,
        },
      ])
      db.prepare(`UPDATE vms SET owner_user_id = 'u1' WHERE id = 'vm-a'`).run()
      const stored = db.prepare('SELECT * FROM usage_logs').all()
      assert.equal(stored[0].input_tokens, 20 - cacheWrite)
      assert.equal(stored[0].cache_read_tokens, 80)
      assert.equal(stored[0].cache_creation_tokens, cacheWrite)
      const repo = new StatisticsRepo(db)
      const options = { range: 'today', tz: 'UTC', now, owner_user_id: 'u1' }
      const totals = repo.statistics(options).totals
      assert.equal(totals.cacheHitRate, 0.8)
      assert.equal(totals.inputTokens, 20 - cacheWrite)
      assert.equal(totals.cost, 0.25)
      for (const scope of ['user', 'key', 'model', 'vm']) {
        const entry = repo.leaderboard({ ...options, scope }).entries[0]
        assert.equal(entry.cacheHitRate, 0.8, scope)
        assert.equal((entry.cacheHitRate * 100).toFixed(1), '80.0', scope)
        assert.equal(entry.totalActualCost, 0.2, scope)
      }
      // Statistics fix the denominator without rewriting historical usage or billing.
      assert.deepEqual(db.prepare('SELECT * FROM usage_logs').all(), stored)
      seed(db, [
        {
          created_at: at,
          user_id: 'u1',
          via: 'api-kernel',
          protocol: 'anthropic.messages',
          stream: true,
          upstream_model: upstream.model,
          input_tokens: 600,
          cache_read_tokens: 400,
        },
      ])
      assert.equal(repo.statistics(options).totals.cacheHitRate, 480 / 1100)
      assert.equal(repo.leaderboard({ ...options, scope: 'user' }).entries[0].cacheHitRate, 480 / 1100)
    } finally {
      db.close()
    }
  }
})

test('mixed-provider cache rates weight each row by prompt tokens for every scope and owner', async () => {
  const db = await freshDb()
  try {
    const now = Date.parse('2026-05-01T12:00:00Z')
    const at = '2026-05-01T09:00:00.000Z'
    const shared = { created_at: at, user_id: 'u1', api_key_id: 'k1', vm_id: 'vm-a', model: 'shared-alias' }
    seed(db, [
      { ...shared, upstream_model: 'claude-sonnet-4', cache_read_tokens: 80, cache_creation_tokens: 20 },
      { ...shared, via: 'codex-kernel', input_tokens: 500, cache_read_tokens: 400, cache_creation_tokens: 100 },
      { created_at: at, user_id: 'u2', api_key_id: 'k2', input_tokens: 50, cache_read_tokens: 50 },
      // Outside the current window: must not change its denominator.
      { ...shared, created_at: '2026-04-30T23:59:59.000Z', cache_creation_tokens: 10_000 },
    ])
    db.prepare(`UPDATE vms SET owner_user_id = 'u1' WHERE id = 'vm-a'`).run()
    const repo = new StatisticsRepo(db)
    const options = { range: 'today', tz: 'UTC', now }
    const expected = 480 / 1100
    for (const scope of ['user', 'key', 'model', 'vm']) {
      const entries = repo.leaderboard({ ...options, scope, owner_user_id: 'u1' }).entries
      assert.equal(entries.length, 1, scope)
      assert.equal(entries[0].cacheHitRate, expected, scope)
    }
    const mine = repo.statistics({ ...options, owner_user_id: 'u1' }).totals
    assert.equal(mine.cacheHitRate, expected)
    assert.equal(mine.cacheReadTokens, 480)
    assert.equal(mine.cacheCreationTokens, 120)
    // The existing total-token metric is intentionally separate from this fix.
    assert.equal(mine.tokens, 1100)
    assert.equal(repo.statistics(options).totals.cacheHitRate, 530 / 1200)
    const empty = repo.statistics({ ...options, owner_user_id: 'missing-user' }).totals
    assert.equal(empty.cacheHitRate, 0)
  } finally {
    db.close()
  }
})

test('panel routes expose the global user leaderboard and keep private statistics scoped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-stats-route-'))
  const db = openDatabase({ dbPath: path.join(dir, 'panel.db') })
  try {
    seedUsers(db)
    const at = new Date(Date.now() - 1000).toISOString()
    seed(db, [
      {
        created_at: at,
        user_id: 'u1',
        api_key_id: 'k1',
        vm_id: 'vm-a',
        input_tokens: 11,
        total_cost: 1,
        actual_cost: 9,
        outbound_session_id: 'own-session',
      },
      {
        created_at: at,
        user_id: 'u2',
        api_key_id: 'k2',
        vm_id: 'vm-a',
        input_tokens: 29,
        total_cost: 7,
        actual_cost: 0.7,
        outbound_session_id: 'foreign-session',
      },
    ])
    const call = async (role, url) => {
      const response = {}
      const handle = createPanelHandler({
        cfg: { paths: { project: dir } },
        requireAuth(req) {
          req.panelUser = role
          req.panelRole = role
          req.panelUserId = 'u1'
          return true
        },
        json(_res, status, body) {
          response.status = status
          response.body = body
          return true
        },
      })
      await handle({ method: 'GET', url, headers: {} }, {}, new URL(`http://localhost${url}`))
      return response
    }
    assert.equal((await call('user', '/api/panel/statistics?dimension=user')).status, 400)
    assert.equal((await call('user', '/api/panel/statistics/leaderboard?scope=user')).status, 400)
    const vmBoard = await call('user', '/api/panel/statistics/leaderboard?scope=vm')
    assert.equal(vmBoard.status, 400)
    assert.equal((await call('admin', '/api/panel/statistics?range=never')).status, 400)

    const mine = await call('user', '/api/panel/statistics/leaderboard?scope=key&range=today&user_id=u2')
    assert.equal(mine.status, 200)
    assert.deepEqual(
      mine.body.data.entries.map((e) => e.id),
      ['k1'],
    )
    const personal = await call('user', '/api/panel/statistics?dimension=model&user_id=u2')
    assert.equal(personal.body.data.totals.cost, 1)

    const global = await call('user', '/api/panel/statistics?visibility=global&dimension=model&user_id=u2')
    assert.equal(global.status, 200)
    assert.equal(global.body.data.totals.cost, 8)
    assert.equal(global.body.data.totals.requests, 2)
    assert.doesNotMatch(JSON.stringify(global.body), /alice|bob|u1|u2|k1|k2|vm-a|own-session|foreign-session/)
    const globalBoard = await call('user', '/api/panel/statistics/leaderboard?visibility=global&scope=model')
    assert.equal(globalBoard.status, 200)
    assert.equal(globalBoard.body.data.entries[0].totalCost, 8)
    assert.doesNotMatch(JSON.stringify(globalBoard.body), /alice|bob|u1|u2|k1|k2|vm-a|own-session|foreign-session/)
    const userBoard = await call('user', '/api/panel/statistics/leaderboard?visibility=global&scope=user&user_id=u1')
    assert.equal(userBoard.status, 200)
    assert.deepEqual(
      userBoard.body.data.entries.map(({ id, name, totalCost, totalTokens }) => [id, name, totalCost, totalTokens]),
      [
        ['rank-1', 'bob', 7, 29],
        ['rank-2', 'alice', 1, 11],
      ],
    )
    assert.doesNotMatch(JSON.stringify(userBoard.body), /u1|u2|k1|k2|vm-a|own-session|foreign-session|[ab]@x/)
    for (const dimension of ['user', 'key', 'vm']) {
      assert.equal((await call('user', `/api/panel/statistics?visibility=global&dimension=${dimension}`)).status, 400)
    }
    for (const scope of ['key', 'vm']) {
      assert.equal(
        (await call('user', `/api/panel/statistics/leaderboard?visibility=global&scope=${scope}`)).status,
        400,
      )
    }
    const overview = await call('user', '/api/panel/usage-logs/overview?tz=UTC')
    const globalOverview = await call('user', '/api/panel/usage-logs/overview?visibility=global&tz=UTC')
    assert.equal(overview.status, 200)
    assert.equal(globalOverview.status, 200)
    assert.equal(overview.body.data.todayCost, 1)
    assert.equal(globalOverview.body.data.todayCost, 8)
    assert.equal(overview.body.data.activeSessions, 1)
    assert.equal(globalOverview.body.data.activeSessions, 2)
    assert.doesNotMatch(JSON.stringify(globalOverview.body), /alice|bob|u1|u2|k1|k2|vm-a/)

    // Global visibility cannot turn log details, filters or session lists into global queries.
    const privateOptions = await call('user', '/api/panel/usage-logs/filter-options?visibility=global&user_id=u2')
    assert.equal(privateOptions.status, 200)
    assert.doesNotMatch(JSON.stringify(privateOptions.body), /bob|u2|k2/)
    const privateLogs = await call('user', '/api/panel/usage-logs?visibility=global&user_id=u2')
    assert.equal(privateLogs.status, 200)
    assert.doesNotMatch(JSON.stringify(privateLogs.body), /bob|u2|k2/)
    for (const endpoint of ['active-sessions', 'session-suggestions']) {
      const sessions = await call('user', `/api/panel/usage-logs/${endpoint}?visibility=global&user_id=u2`)
      assert.equal(sessions.status, 200)
      assert.match(JSON.stringify(sessions.body), /own-session/)
      assert.doesNotMatch(JSON.stringify(sessions.body), /bob|u2|k2|foreign-session/)
    }
    const all = await call('admin', '/api/panel/statistics?dimension=user&range=today')
    assert.equal(all.status, 200)
    assert.equal(all.body.data.totals.cost, 8)

    const adminBoard = await call('admin', '/api/panel/statistics/leaderboard?scope=user')
    assert.deepEqual(
      adminBoard.body.data.entries.map((entry) => entry.id),
      ['u2', 'u1'],
    )

    db.prepare("INSERT INTO users (id, email, username, password_hash) VALUES ('legacy-id', 'legacy@x', '', 'x')").run()
    seed(db, [{ created_at: at, user_id: 'legacy-id', total_cost: 0.1 }])
    // The fixture inserted a row after the first cached read. Request a fresh ranking.
    const legacy = await call('user', '/api/panel/statistics/leaderboard?visibility=global&scope=user&refresh=1')
    assert.equal(legacy.status, 200)
    assert.equal(legacy.body.data.entries.length, 3)
    assert.equal(legacy.body.data.entries.at(-1).name, '未知')
    assert.doesNotMatch(JSON.stringify(legacy.body), /legacy-id|legacy@x/)
  } finally {
    closeDatabase()
  }
})

test('tenant vm scope lists each owned slot and hides pool slots', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-stats-owned-'))
  const db = openDatabase({ dbPath: path.join(dir, 'panel.db') })
  try {
    seedUsers(db)
    db.exec(`
      UPDATE vms SET owner_user_id = 'u1' WHERE id = 'vm-a';
      INSERT INTO vms (id, name, vm_json, owner_user_id) VALUES
        ('vm-idle', 'Idle', '{}', 'u1'),
        ('vm-pool', 'Pool', '{}', NULL);
    `)
    const at = new Date(Date.now() - 1000).toISOString()
    seed(db, [
      {
        created_at: at,
        user_id: 'u1',
        api_key_id: 'k1',
        vm_id: 'vm-a',
        total_cost: 3,
        input_tokens: 10,
        output_tokens: 4,
        cache_read_tokens: 6,
        cache_creation_tokens: 2,
        cache_creation_5m_tokens: 1,
        cache_creation_1h_tokens: 1,
      },
      {
        created_at: at,
        user_id: 'u1',
        api_key_id: 'k1',
        vm_id: 'vm-pool',
        total_cost: 9,
        input_tokens: 100,
      },
    ])
    const repo = new StatisticsRepo(db)
    const board = repo.leaderboard({ range: 'today', scope: 'vm', owner_user_id: 'u1', limit: 100 })
    assert.deepEqual(
      board.entries.map((entry) => entry.id),
      ['vm-a', 'vm-idle'],
    )
    assert.equal(board.entries[0].name, 'Slot A')
    assert.equal(board.entries[0].totalCost, 3)
    assert.equal(board.entries[0].inputTokens, 10)
    assert.equal(board.entries[0].outputTokens, 4)
    assert.equal(board.entries[0].cacheReadTokens, 6)
    assert.equal(board.entries[0].cacheCreationTokens, 2)
    assert.equal(board.entries[0].cacheCreation5mTokens, 1)
    assert.equal(board.entries[0].cacheCreation1hTokens, 1)
    assert.equal(board.entries[0].totalTokens, 22)
    assert.equal(board.entries[1].name, 'Idle')
    assert.equal(board.entries[1].totalRequests, 0)
    assert.equal(board.entries[1].totalCost, 0)
    const chart = repo.statistics({ range: 'today', dimension: 'vm', owner_user_id: 'u1' })
    assert.deepEqual(
      chart.series.map((series) => series.id),
      ['vm-a'],
    )
    assert.equal(chart.totals.cost, 12)
    assert.equal(chart.totals.inputTokens, 110)
    assert.equal(chart.totals.cacheCreation5mTokens, 1)
  } finally {
    closeDatabase()
  }
})

test('VM-dimension statistics and leaderboard hydrate vm_code, email, and tenant-owned Gemini slots', async () => {
  const db = await freshDb()
  try {
    const now = Date.parse('2026-05-01T12:00:00Z')
    const at = '2026-05-01T09:00:00.000Z'
    const gemRaw = 'gemini-aabbccddeeff001122334455'
    const gemSlot = `gemini:${gemRaw}`
    db.exec(`
      UPDATE vms SET owner_user_id = 'u1' WHERE id = 'vm-a';
      INSERT INTO gemini_environment_owners (env_id, owner_user_id, created_at) VALUES ('${gemRaw}', 'u1', '${at}');
      INSERT INTO slot_identities (slot_id, raw_id, provider, slot_seq, slot_code, email, display_name, active, created_at, updated_at) VALUES
        ('vm-a', 'vm-a', 'anthropic', 1, 'vm-a-01', 'claude@example.com', 'Slot A', 1, '${at}', '${at}'),
        ('${gemSlot}', '${gemRaw}', 'gemini', 1, 'g-01', 'gem@gmail.com', 'Gem 1', 1, '${at}', '${at}');
    `)
    seed(db, [
      { created_at: at, user_id: 'u1', api_key_id: 'k1', vm_id: gemSlot, total_cost: 5, input_tokens: 50 },
      { created_at: at, user_id: 'u1', api_key_id: 'k1', vm_id: 'vm-a', total_cost: 2, input_tokens: 20 },
    ])
    const repo = new StatisticsRepo(db)
    const chart = repo.statistics({ range: 'today', dimension: 'vm', tz: 'UTC', now })
    const gemSeries = chart.series.find((s) => s.id === gemSlot)
    assert.equal(gemSeries.name, 'g-01')
    assert.equal(gemSeries.vm_code, 'g-01')
    assert.equal(gemSeries.email, 'gem@gmail.com')

    const board = repo.leaderboard({ range: 'today', scope: 'vm', tz: 'UTC', now, owner_user_id: 'u1' })
    assert.deepEqual(
      board.entries.map((e) => ({ id: e.id, name: e.name, vm_code: e.vm_code, email: e.email })),
      [
        { id: gemSlot, name: 'g-01', vm_code: 'g-01', email: 'gem@gmail.com' },
        { id: 'vm-a', name: 'vm-a-01', vm_code: 'vm-a-01', email: 'claude@example.com' },
      ],
    )
  } finally {
    db.close()
  }
})
