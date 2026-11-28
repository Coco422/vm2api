import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const oldId = 'a'.repeat(64)
const nextId = 'b'.repeat(64)

async function scenario(t, { failure, policy = false, globalPolicy = false, delayRetire = false }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rolling-fence-'))
  for (const name of ['supervisor.mjs', 'container-worker.mjs'])
    await fs.copyFile(new URL('../../src/company/rolling/' + name, import.meta.url), path.join(dir, name))
  const { createRollingSupervisor } = await import(pathToFileURL(path.join(dir, 'supervisor.mjs')))
  const events = path.join(dir, 'starts')
  const fake = path.join(dir, 'docker')
  const originalPath = process.env.PATH
  const old = { containerId: oldId, context: 'test', port: 12001 }
  const next = { containerId: nextId, context: 'test', port: 12002, forwardOnly: policy }
  await fs.writeFile(
    fake,
    `#!${process.execPath}
const fs=require('node:fs'), rl=require('node:readline'), args=process.argv.slice(2);
const id=args.at(-1), prev=id===${JSON.stringify(oldId)}, fail=${JSON.stringify(failure)};
fs.appendFileSync(${JSON.stringify(dir)}+'/calls',args.join(' ')+'\\n');
if(args.includes('inspect')){
  const fmt=args[args.indexOf('--format')+1];
  if(fmt.includes('RestartPolicy')) console.log('"created" "no" true false "managed"');
  else if(fmt.includes('NetworkMode')) console.log('host');
  else console.log('exited 0');
} else if(args.includes('kill')){
  process.kill(Number(fs.readFileSync(${JSON.stringify(dir)}+'/pid-'+id,'utf8')),'SIGTERM');
} else if(args.includes('start')){
  fs.writeFileSync(${JSON.stringify(dir)}+'/pid-'+id,String(process.pid));
  fs.appendFileSync(${JSON.stringify(events)},(prev?'old':'next')+'\\n');
  if(!prev && fail==='crash')process.exit(1);
  const r=rl.createInterface({input:process.stdin});
  r.on('line',line=>{
    const m=JSON.parse(line);
    const send=v=>console.log('VM2API_ROLLING '+JSON.stringify({...v,session:m.session}));
    if(m.type==='hello')send({type:'ready',protocol:1,address:'127.0.0.1',port:prev?12001:12002});
    if(m.type==='drain')send({type:'drained',id:m.id});
    if(m.type==='retire')setTimeout(()=>process.exit(0),prev && ${delayRetire}?1800:0);
  });
}
`,
    { mode: 0o700 },
  )
  process.env.PATH = dir + path.delimiter + originalPath
  const app = createRollingSupervisor({
    releases: { old, next },
    env: process.env,
    verify: ({ name }) => {
      if (name === 'next' && failure === 'readiness') throw Error('verification failure')
    },
    forwardOnly: globalPolicy,
    drainMs: 1100,
    waitMs: 1600,
    startMs: 3000,
    queueLimit: 4,
  })
  t.after(async () => {
    if (app.status().state === 'serving') {
      process.kill(app.status().pid, 'SIGTERM')
      for (let i = 0; i < 100 && app.status().state === 'serving'; i++)
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
    await app.stop()
    process.env.PATH = originalPath
    await fs.rm(dir, { recursive: true, force: true })
  })
  await app.start('old')
  return { app, dir, starts: async () => (await fs.readFile(events, 'utf8')).trim().split('\n') }
}

for (const failure of ['crash', 'readiness']) {
  test('forward-only container fences previous release on ' + failure, async (t) => {
    const { app, starts } = await scenario(t, { failure, policy: true })
    await assert.rejects(app.change('next'))
    assert.equal(app.status().state, 'offline')
    assert.ok(app.status().pid, 'exit 74 must preserve the live parent sole-child fence')
    assert.deepEqual(await starts(), ['old', 'next'])
  })
}

test('forward-only target retires explicitly and cleanly during the next handoff', async (t) => {
  const { app, starts } = await scenario(t, { policy: true })
  assert.equal(await app.change('next'), 'switched')
  assert.equal(await app.change('old'), 'switched')
  assert.deepEqual(await starts(), ['old', 'next', 'old'])
})

test('new supervisor blocks restoration even when readiness budget expires before fork', async (t) => {
  const { app, starts } = await scenario(t, { policy: true, delayRetire: true })
  await assert.rejects(app.change('next'), /budget exhausted/)
  assert.equal(app.status().state, 'offline')
  assert.deepEqual(await starts(), ['old'])
})

test('global policy blocks restoration for an unflagged target', async (t) => {
  const { app, starts } = await scenario(t, { failure: 'crash', globalPolicy: true })
  await assert.rejects(app.change('next'))
  assert.deepEqual(await starts(), ['old', 'next'])
})

test('unflagged default still restores the prior release on a known clean stop', async (t) => {
  const { app, starts } = await scenario(t, { failure: 'crash' })
  assert.equal(await app.change('next'), 'rolled-back')
  assert.deepEqual(await starts(), ['old', 'next', 'old'])
})

const candidatePolicy = JSON.stringify({ schema: 1, allowed: { context: 'test', containerId: nextId } })

test('cold-start allowlist fences old fallback before Docker even if budget expires before candidate fork', async (t) => {
  const { app, dir, starts } = await scenario(t, { delayRetire: true })
  await fs.writeFile(path.join(dir, 'activation-policy.json'), candidatePolicy, { mode: 0o600 })
  await assert.rejects(app.change('next'))
  assert.equal(app.status().state, 'offline')
  assert.ok(app.status().pid)
  assert.deepEqual(await starts(), ['old'])
  const calls = (await fs.readFile(path.join(dir, 'calls'), 'utf8'))
    .split('\n')
    .filter((s) => s.includes('RestartPolicy'))
  assert.equal(calls.length, 1)
})

test('cold-start allowlist permits the exact candidate and imposes its fence independently of registry flags', async (t) => {
  const { app, dir, starts } = await scenario(t, { failure: 'readiness' })
  await fs.writeFile(path.join(dir, 'activation-policy.json'), candidatePolicy, { mode: 0o600 })
  await assert.rejects(app.change('next'))
  assert.ok(app.status().pid)
  assert.deepEqual(await starts(), ['old', 'next'])
})

for (const failure of ['json', 'schema', 'context', 'id', 'mode', 'symlink']) {
  test('activation policy rejects ' + failure + ' before Docker inspection', async (t) => {
    const { app, dir, starts } = await scenario(t, {})
    const p = path.join(dir, 'activation-policy.json')
    const values = {
      json: '{',
      schema: '{}',
      context: candidatePolicy.replace('"test"', '"other"'),
      id: candidatePolicy.replace(nextId, 'd'.repeat(64)),
    }
    if (failure === 'symlink') await fs.symlink(path.join(dir, 'missing'), p)
    else await fs.writeFile(p, values[failure] ?? candidatePolicy, { mode: failure === 'mode' ? 0o644 : 0o600 })
    await assert.rejects(app.change('next'))
    assert.ok(app.status().pid)
    assert.deepEqual(await starts(), ['old'])
    const calls = (await fs.readFile(path.join(dir, 'calls'), 'utf8'))
      .split('\n')
      .filter((s) => s.includes('RestartPolicy'))
    assert.equal(calls.length, 1)
  })
}
