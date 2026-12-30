import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import WebSocket from 'ws'
import { GATEWAY_ROOT, pickFreePort, seedVm } from '../harness.mjs'
import { createPgTestSchema, dropPgTestSchema } from '../lib/pg-test-db.mjs'

test('hybrid: native Codex, Node panel and Claude, rolling handoff on an isolated PG schema', {
  timeout: 125000,
}, async (t) => {
  const root = process.env.COMPANY_TEST_ROOT
  const bin = path.join(root, 'artifacts/quota-scheduler-target/debug/kin-gateway')
  fs.accessSync(bin, fs.constants.X_OK)
  assert.ok(fs.realpathSync(bin).startsWith(fs.realpathSync(root) + path.sep))
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'hy-'))
  const db = await createPgTestSchema({ prefix: 'hybrid' })
  const client = new pg.Client({ connectionString: db.schemaUrl })
  await client.connect()
  const port = await pickFreePort()
  const nodePort = await pickFreePort()
  const base = 'http://127.0.0.1:' + port
  const master = randomUUID()
  const password = randomUUID()
  const session = randomUUID()
  const sock = path.join(project, 'vms/c1/run/codex-kernel.sock')
  fs.mkdirSync(path.dirname(sock), { recursive: true })
  fs.mkdirSync(path.join(project, 'config'))
  fs.mkdirSync(path.join(project, 'web/dist'), { recursive: true })
  fs.writeFileSync(path.join(project, 'web/dist/index.html'), '<title>company-panel-fixture</title>')
  fs.writeFileSync(
    path.join(project, 'config/routing.json'),
    JSON.stringify({
      claude_code_only: false,
      host_memory_pressure: { enabled: false },
      kernel_watchdog: { enabled: false },
      credential_refresh: { enabled: false },
      usage_probe: { enabled: false },
      warmup: { enabled: false },
    }),
  )
  seedVm({ project, id: 'a1' })
  fs.writeFileSync(
    path.join(project, 'vms/c1.json'),
    JSON.stringify({
      id: 'c1',
      name: 'fixture-codex',
      kind: 'codex',
      account_type: 'codex',
      platform: 'openai',
      owner_user_id: 'u1',
      status: 'running',
      schedulable: true,
      policy: { maxConcurrency: 6 },
      kernel_socket: sock,
      runtime: { codex_kernel_socket: sock },
      codex: { chatgpt_account_id: 'fixture', access_token: randomUUID(), plan_type: 'pro' },
    }),
  )
  const hits = []
  const release = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const kernel = http.createServer(async (req, res) => {
    if (req.url !== '/internal/v1/codex/responses') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, status: 'ok' }))
      return
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const envelope = JSON.parse(raw)
    hits.push(envelope.body.model)
    if (hits.length === 1) {
      entered.resolve()
      await release.promise
    }
    const response = {
      id: 'resp_' + randomUUID(),
      model: envelope.body.model,
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'rust-fixture' }] }],
      usage: { input_tokens: 31, output_tokens: 9 },
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_text.delta', delta: 'rust-fixture', output_index: 0, content_index: 0 },
      { type: 'response.completed', response },
    ])
      res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
    res.end()
  })
  kernel.listen(sock)
  await once(kernel, 'listening')
  t.after(() => {
    release.resolve()
    kernel.closeAllConnections()
    kernel.close()
  })
  const proc = spawn(process.execPath, [path.join(GATEWAY_ROOT, 'server.mjs')], {
    cwd: project,
    env: {
      PATH: process.env.PATH,
      HOME: project,
      TMPDIR: os.tmpdir(),
      KIN_PROJECT_ROOT: project,
      KIN_DATA_DIR: path.join(project, 'data'),
      VM2API_DB_DRIVER: 'postgres',
      DATABASE_URL: db.schemaUrl.replace('options=-c+', 'options=-c'),
      KIN_ADMIN_USER: 'admin',
      KIN_ADMIN_PASSWORD: password,
      KIN_CRS_MOCK: '1',
      KIN_KERNEL_BIN: path.join(project, 'mock-kernel'),
      KIN_FAKE_SESSION_OAUTH: '1',
      KIN_BACKUP_DISABLED: '1',
      KIN_API_KEY: master,
      KIN_MOCK_TEXT: 'claude-fixture',
      KIN_MOCK_SCENARIO: 'text',
      KIN_CODEX_KERNEL_MODE: 'per-slot',
      VM2API_DASHBOARD_AGGREGATOR_DISABLED: '1',
      KIN_GATEWAY_BIN: bin,
      KIN_LEGACY_NODE: '1',
      KIN_GATEWAY_ENABLED: '0',
      KIN_NODE_INTERNAL_PORT: String(nodePort),
      VM2API_ROLLING_CHILD: 'container',
      VM2API_HYBRID_CODEX: '1',
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_BASE_URL: base,
    },
  })
  const exited = once(proc, 'exit')
  t.after(async () => {
    if (proc.exitCode === null && !proc.signalCode) {
      proc.kill('SIGTERM')
      await exited
    }
  })
  t.after(async () => {
    await client.end()
    await dropPgTestSchema(db.schema)
    fs.rmSync(project, { recursive: true, force: true })
  })
  const messages = []
  let id = 'handoff'
  const send = (type) => proc.stdin.write(JSON.stringify({ type, session, id }) + '\n')
  const logs = []
  proc.stderr.on('data', (chunk) => logs.push(chunk.toString()))
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    if (line.startsWith('VM2API_ROLLING ')) {
      const msg = JSON.parse(line.slice('VM2API_ROLLING '.length))
      if (msg.session === session) messages.push(msg)
    } else logs.push(line)
  })
  const waitFor = async (type) => {
    for (let i = 0; i < 400; i++) {
      const found = messages.find((m) => m.type === type)
      if (found) return found
      if (proc.exitCode !== null) break
      await delay(50)
    }
    const events = logs.join('\n').match(/\[(?:scheduler-runtime|hybrid|shutdown)\]/g) || []
    throw new Error('hybrid ' + type + ' unavailable, exit ' + proc.exitCode + ', events ' + events.slice(-8).join(' '))
  }
  send('hello')
  assert.equal((await waitFor('ready')).port, port)
  const home = await fetch(base + '/', { redirect: 'manual' })
  assert.equal(home.status, 302)
  assert.equal(home.headers.get('location'), '/cc')
  assert.equal((await fetch(base + '/api/panel/me')).status, 401)
  const login = await fetch(base + '/api/panel/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ username: 'admin', password }),
  })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const me = await fetch(base + '/api/panel/me', { headers: { cookie } })
  assert.equal(me.status, 200)
  assert.match(await (await fetch(base + '/cc')).text(), /company-panel-fixture/)
  assert.equal((await fetch(base + '/api/company/me')).status, 404)
  const post = async (endpoint, key, body, headers = {}) => {
    const r = await fetch(base + endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(78000),
    })
    return { status: r.status, body: await r.text() }
  }
  const claude = await post('/v1/messages', master, {
    model: 'claude-sonnet-4-6',
    max_tokens: 128,
    messages: [{ role: 'user', content: 'hello' }],
  })
  assert.equal(claude.status, 200, claude.body.slice(0, 380))
  assert.match(claude.body, /claude-fixture/)
  const keys = [randomUUID(), randomUUID(), randomUUID()]
  for (const [i, key] of keys.entries()) {
    const user = i === 1 ? 'u2' : 'u1'
    if (i < 2)
      await client.query('INSERT INTO users(id,email,username,password_hash) VALUES ($1,$2,$1,$3)', [
        user,
        user + '@example.test',
        'unused',
      ])
    const hash = createHmac('sha256', master).update(key).digest('hex')
    await client.query(
      `INSERT INTO api_keys(id,name,key,key_hash,user_id,owner_id,permission_tier,allowed_vms,group_type)
      VALUES ($1,$1,$2,$3,$4,$4,'resource',$5,'openai')`,
      ['k' + (i + 1), 'hash:' + hash, hash, user, JSON.stringify(i === 2 ? ['other'] : ['c1'])],
    )
  }
  const request = {
    model: 'gpt-5.4',
    input: 'Give a short example explaining how a queue operates when two clients arrive at the same instant.',
    stream: true,
  }
  const panelToken = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1))
  assert.ok(panelToken.startsWith('kin-panel-'))
  const panelAttempt = await post('/v1/responses', panelToken, request)
  assert.equal(panelAttempt.status, 401, 'panel token cannot call GPT')
  for (const key of keys.slice(1)) {
    const denied = await post('/v1/responses', key, request, { 'x-kin-queue': 'off' })
    assert.ok([403, 429, 503].includes(denied.status))
    t.diagnostic('Denied out-of-scope key with status ' + denied.status)
  }
  assert.equal(hits.length, 0)
  const rootId = randomUUID()
  const threadHeaders = { 'session-id': rootId, 'thread-id': rootId }
  request.prompt_cache_key = rootId
  const parent = post('/v1/responses', keys[0], request, threadHeaders)
  await Promise.race([entered.promise, parent.then(() => assert.fail('parent finished before kernel'))])
  const sub = await post('/v1/responses', keys[0], request, {
    ...threadHeaders,
    'thread-id': randomUUID(),
    'x-codex-parent-thread-id': rootId,
    'x-openai-subagent': 'collab_spawn',
  })
  assert.equal(sub.status, 200, sub.body.slice(0, 240))
  assert.match(sub.body, /rust-fixture/)
  assert.match(sub.body, /event: response\.completed/)
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/v1/responses', {
    headers: { authorization: 'Bearer ' + keys[0] },
  })
  try {
    await once(ws, 'open', { signal: AbortSignal.timeout(4000) })
    const completed = new Promise((resolve, reject) => {
      ws.on('error', reject)
      ws.on('message', (raw) => {
        const evt = JSON.parse(raw)
        if (evt.type === 'response.completed') resolve(evt.response.status)
        if (evt.type === 'error' || evt.type === 'response.failed') reject(new Error(evt.error?.code || evt.type))
      })
    })
    ws.send(
      JSON.stringify({
        type: 'response.create',
        ...request,
        client_metadata: {
          session_id: rootId,
          thread_id: randomUUID(),
          'x-codex-parent-thread-id': rootId,
          'x-openai-subagent': 'collab_spawn',
        },
      }),
    )
    assert.equal(await Promise.race([completed, delay(4500, 'timeout', { ref: false })]), 'completed')
  } finally {
    ws.close()
  }
  assert.equal(hits.length, 3)
  const started = Date.now()
  const follower = post('/v1/responses', keys[0], request, threadHeaders)
  const results = Promise.all([parent, follower])
  results.catch(() => release.resolve())
  send('drain')
  await delay(250)
  assert.equal(hits.length, 3, 'same thread must still serialize')
  assert.ok(!messages.some((m) => m.type === 'drained'), 'active Codex streams must prevent handoff')
  send('resume')
  id = 'next-handoff'
  await Promise.race([delay(61000, null, { ref: false }), follower])
  const waited = Date.now() - started
  assert.ok(waited > 60000, 'same thread completed too early after ' + waited + 'ms')
  t.diagnostic('Codex FIFO wait before parent release: ' + waited + 'ms')
  assert.equal(hits.length, 3, 'parent must retain the session for over 60 seconds')
  release.resolve()
  for (const result of await results) {
    assert.equal(result.status, 200, result.body.slice(0, 300))
    assert.match(result.body, /rust-fixture/)
    assert.match(result.body, /event: response\.completed/)
    assert.doesNotMatch(result.body, /event: response\.failed/)
  }
  assert.equal(hits.length, 4)
  send('drain')
  assert.equal((await waitFor('drained')).id, id)
  const bills = await client.query(
    "select user_id,vm_owner_user_id,api_key_id,vm_id,output_tokens,via,total_cost,scheduler_session_id from usage_logs where status=200 and vm_id='c1'",
  )
  assert.equal(bills.rowCount, 4)
  assert.equal(new Set(bills.rows.map((b) => b.scheduler_session_id)).size, 3)
  for (const bill of bills.rows) {
    assert.deepEqual(
      [bill.user_id, bill.vm_owner_user_id, bill.api_key_id, bill.vm_id, Number(bill.output_tokens)],
      ['u1', 'u1', 'k1', 'c1', 9],
    )
    assert.ok(Number(bill.total_cost) > 0)
    assert.equal(bill.via, 'codex-uds')
  }
  t.diagnostic('HTTP + WS children completed before parent release; 4 Codex bills, 3 scheduler sessions')
  const claudeBills = await client.query("select count(*) as n from usage_logs where vm_id='a1' and status=200")
  assert.equal(Number(claudeBills.rows[0].n), 1)
  const usage = await client.query("select requests,tokens_out from api_keys where id='k1'")
  assert.equal(Number(usage.rows[0].requests), 4)
  assert.equal(Number(usage.rows[0].tokens_out), 36)
  send('retire')
  assert.deepEqual(await exited, [0, null])
})
