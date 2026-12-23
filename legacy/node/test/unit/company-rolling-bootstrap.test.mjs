import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { createRollingSupervisor } from '../../src/company/rolling/supervisor.mjs'

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-bootstrap-'))
  const cleanup = []
  const heartbeat = setInterval(() => {}, 1000)
  t.after(async () => {
    try {
      for (const fn of cleanup.reverse()) await fn()
      await fs.rm(dir, { recursive: true, force: true })
    } finally {
      clearInterval(heartbeat)
    }
  })
  const worker = async (name) => {
    const file = path.join(dir, name + '.mjs')
    await fs.writeFile(
      file,
      `import http from 'node:http';import fs from 'node:fs';
const name=${JSON.stringify(name)},root=${JSON.stringify(dir)};const lease=root+'/lease';fs.writeFileSync(lease,name,{flag:'wx'});fs.appendFileSync(root+'/starts',name+'\\n');
const server=http.createServer(async(q,s)=>{let body='';for await(const x of q)body+=x;fs.appendFileSync(root+'/requests',JSON.stringify({name,body})+'\\n');s.end(name+':'+body)});
let drain=null;const sockets=new Set();server.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s))});
process.on('message',(m,s)=>{if(m.type==='client'){server.emit('connection',s);s.resume()}if(m.type==='drain'){drain=m.id;server.closeIdleConnections();if(!sockets.size)process.send({type:'drained',id:drain})}if(m.type==='resume')drain=null;if(m.type==='retire'&&drain===m.id)stop()});
function stop(){server.closeAllConnections();server.close(()=>{fs.unlinkSync(lease);process.exit(0)})}process.on('SIGTERM',stop);process.on('disconnect',stop);
server.listen(0,'127.0.0.1',()=>process.send({type:'ready',port:server.address().port}));`,
    )
    return file
  }
  return { dir, worker, defer: (fn) => cleanup.push(fn) }
}
function appFor(releases, extra = {}) {
  return createRollingSupervisor({
    releases,
    env: process.env,
    verify: async () => {},
    drainMs: 200,
    waitMs: 4000,
    startMs: 3000,
    queueLimit: 4,
    ...extra,
  })
}
async function listen(app) {
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  return 'http://127.0.0.1:' + app.server.address().port
}
async function until(fn) {
  for (let n = 0; n < 100; n++) {
    if (await fn()) return
    await delay(20)
  }
  throw Error('condition did not become true')
}

test('initial preparation holds a POST and delivers it once after the owner is ready', async (t) => {
  const f = await fixture(t)
  let release
  const gate = new Promise((r) => (release = r))
  const app = appFor({ pg: await f.worker('pg') }, { beforeStart: () => gate })
  f.defer(() => app.stop())
  const starting = app.start('pg')
  starting.catch(() => {})
  const base = await listen(app)
  const response = fetch(base, {
    method: 'POST',
    body: 'bill-once',
    headers: { Connection: 'close' },
  })
  await until(() => app.status().queued === 1)
  assert.equal(app.status().pid, null)
  release()
  await starting
  assert.equal(await (await response).text(), 'pg:bill-once')
  const rows = (await fs.readFile(path.join(f.dir, 'requests'), 'utf8')).trim().split('\n')
  assert.equal(rows.length, 1)
})

test('expired startup wait is rejected and never delivered to a later owner', async (t) => {
  const f = await fixture(t)
  let release
  const gate = new Promise((r) => (release = r))
  const app = appFor({ pg: await f.worker('pg') }, { beforeStart: () => gate, drainMs: 40, waitMs: 120 })
  f.defer(() => app.stop())
  const starting = app.start('pg')
  starting.catch(() => {})
  const base = await listen(app)
  const response = fetch(base, {
    method: 'POST',
    body: 'expired',
    headers: { Connection: 'close' },
  })
  assert.equal((await response).status, 503)
  assert.equal(app.status().queued, 0)
  release()
  await starting
  assert.equal(
    await (
      await fetch(base, {
        method: 'POST',
        body: 'kept',
        headers: { Connection: 'close' },
      })
    ).text(),
    'pg:kept',
  )
  const rows = (await fs.readFile(path.join(f.dir, 'requests'), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.deepEqual(
    rows.map((r) => r.body),
    ['kept'],
  )
})

test('failed PG readiness releases the lease before the selected PG recovery starts', async (t) => {
  const f = await fixture(t)
  const app = appFor(
    { pgA: await f.worker('pg-a'), pgB: await f.worker('pg-b') },
    {
      verify: async ({ name }) => {
        if (name === 'pgA') throw Error('reject candidate')
      },
      recoverInitial: () => 'pgB',
    },
  )
  f.defer(() => app.stop())
  await app.start('pgA')
  const base = await listen(app)
  assert.equal(app.status().release, 'pgB')
  assert.equal(await (await fetch(base, { headers: { Connection: 'close' } })).text(), 'pg-b:')
  assert.deepEqual((await fs.readFile(path.join(f.dir, 'starts'), 'utf8')).trim().split('\n'), ['pg-a', 'pg-b'])
})

test('pre-migration recovery forwards the queued POST to the existing ingress without starting its controller', async (t) => {
  const f = await fixture(t)
  let calls = 0
  const old = http.createServer(async (q, s) => {
    let b = ''
    for await (const x of q) b += x
    calls++
    s.end('old:' + b)
  })
  old.listen(0, '127.0.0.1')
  await once(old, 'listening')
  f.defer(() => new Promise((r) => old.close(r)))
  let fail
  const gate = new Promise((_, r) => (fail = r))
  const app = appFor(
    {
      pg: await f.worker('pg'),
      old: new URL('../../src/company/rolling/forward-existing-worker.mjs', import.meta.url).pathname,
    },
    {
      env: { ...process.env, VM2API_FORWARD_PORT: String(old.address().port) },
      beforeStart: ({ name }) => (name === 'pg' ? gate : undefined),
      recoverInitial: () => 'old',
    },
  )
  f.defer(() => app.stop())
  const starting = app.start('pg')
  starting.catch(() => {})
  const base = await listen(app)
  const response = fetch(base, {
    method: 'POST',
    body: 'original-body',
    headers: { Connection: 'close' },
  })
  await until(() => app.status().queued === 1)
  fail(Error('defer before authority changes'))
  await starting
  assert.equal(app.status().release, 'old')
  assert.equal(await (await response).text(), 'old:original-body')
  assert.equal(calls, 1)
  await assert.rejects(fs.readFile(path.join(f.dir, 'starts')), {
    code: 'ENOENT',
  })
})

test('stopping preparation aborts the hook and never starts a database owner', async (t) => {
  const f = await fixture(t)
  let entered = false
  const app = appFor(
    { pg: await f.worker('pg') },
    {
      beforeStart: async ({ signal }) => {
        entered = true
        await delay(10000, null, { signal })
      },
    },
  )
  const starting = app.start('pg')
  starting.catch(() => {})
  await until(() => entered)
  await app.stop()
  await assert.rejects(starting)
  assert.equal(app.status().state, 'offline')
  await assert.rejects(fs.readFile(path.join(f.dir, 'starts')), {
    code: 'ENOENT',
  })
})

test('recovery hook failure leaves ingress offline and closes queued clients', async (t) => {
  const f = await fixture(t)
  let fail
  const gate = new Promise((_, r) => (fail = r))
  const app = appFor(
    { pg: await f.worker('pg') },
    {
      beforeStart: () => gate,
      recoverInitial: () => {
        throw Error('no compatible recovery')
      },
    },
  )
  f.defer(() => app.stop())
  const starting = app.start('pg')
  starting.catch(() => {})
  const base = await listen(app)
  const response = fetch(base, { headers: { Connection: 'close' } })
  await until(() => app.status().queued === 1)
  fail(Error('preparation failed'))
  await assert.rejects(starting, /no compatible recovery/)
  assert.equal((await response).status, 503)
  assert.equal(app.status().state, 'offline')
})

test('CLI listens during startup and records the release that actually recovered', async (t) => {
  const f = await fixture(t)
  const worker = await f.worker('recovery')
  const temporary = http.createServer()
  temporary.listen(0, '127.0.0.1')
  await once(temporary, 'listening')
  const port = temporary.address().port
  await new Promise((r) => temporary.close(r))
  const hook = path.join(f.dir, 'checks.mjs'),
    gate = path.join(f.dir, 'continue'),
    socket = path.join(f.dir, 'control.sock')
  await fs.writeFile(
    hook,
    `import fs from 'node:fs';import {setTimeout as delay} from 'node:timers/promises';export async function preflight(){};export async function beforeStart({name,signal}){if(name==='candidate'){while(!fs.existsSync(${JSON.stringify(gate)}))await delay(20,null,{signal});throw Error('synthetic candidate rejection')}};export async function recoverInitial(){return 'recovery'};export async function verify(){}`,
  )
  const conf = {
    socket,
    host: '127.0.0.1',
    port,
    project: f.dir,
    verifyModule: hook,
    listenBeforeStart: true,
    drainMs: 200,
    waitMs: 4000,
    startMs: 3000,
    queueLimit: 4,
    releases: { candidate: worker, recovery: worker },
  }
  const file = path.join(f.dir, 'releases.json')
  await fs.writeFile(file, JSON.stringify(conf))
  const child = spawn(process.execPath, ['scripts/company-rolling.mjs', 'serve', file, 'candidate'], {
    cwd: path.resolve(new URL('../../../..', import.meta.url).pathname),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stderr.on('data', (x) => (logs += x))
  f.defer(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await once(child, 'close')
    }
  })
  const control = () =>
    new Promise((resolve, reject) => {
      const q = http.get({ socketPath: socket, path: '/status' }, (r) => {
        let b = ''
        r.on('data', (x) => (b += x))
        r.on('end', () => resolve(JSON.parse(b)))
      })
      q.on('error', reject)
    })
  await until(async () => {
    if (child.exitCode !== null) throw Error(logs)
    try {
      return (await control()).state === 'starting'
    } catch {
      return false
    }
  })
  const response = fetch('http://127.0.0.1:' + port, {
    method: 'POST',
    body: 'queued-at-start',
    headers: { Connection: 'close' },
  })
  await until(async () => (await control()).queued === 1)
  await fs.writeFile(gate, 'continue')
  assert.equal(await (await response).text(), 'recovery:queued-at-start')
  await until(async () => {
    try {
      return JSON.parse(await fs.readFile(socket + '.release.json', 'utf8')).name === 'recovery'
    } catch {
      return false
    }
  })
})
