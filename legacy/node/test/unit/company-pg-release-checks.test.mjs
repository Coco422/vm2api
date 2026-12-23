import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createPgReleaseChecks, pgControllerDefinitionDigest } from '../../../../deploy/company-pg-rolling-checks.mjs'

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-release-checks-'))
  await fs.chmod(directory, 0o700)
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const revision = '1'.repeat(40),
    generation = '2'.repeat(40),
    items = {},
    targets = {},
    allowed = {}
  const versions = []
  let owners = [],
    healthCalls = 0
  for (const [name, c] of [
    ['pg-a', 'a'],
    ['pg-b', 'b'],
  ]) {
    const id = c.repeat(64),
      image = 'sha256:' + c.repeat(64)
    items[id] = {
      Id: id,
      Image: image,
      Config: {
        Entrypoint: ['entry'],
        Cmd: ['run'],
        Env: ['DATABASE_URL=synthetic-only'],
        OpenStdin: true,
        Tty: false,
        Labels: {
          'vm2api.rolling': 'managed',
          'vm2api.rolling.protocol': '1',
          'org.opencontainers.image.revision': revision,
        },
      },
      HostConfig: { NetworkMode: 'host', RestartPolicy: { Name: 'no' }, Init: true },
      Mounts: [{ Type: 'bind', Source: '/synthetic/data', Destination: '/opt/vm2api/data', RW: true }],
      State: { Running: false },
    }
    targets[name] = { containerId: id, imageId: image, context: 'default', port: 18788 }
    allowed[name] = {
      containerId: id,
      imageId: image,
      revision,
      definition_sha256: pgControllerDefinitionDigest(items[id]),
    }
  }
  const pins = { schema: 2, generation, version: '2.0.31', allowed, fallbacks: { 'pg-a': 'pg-b', 'pg-b': 'pg-a' } },
    phase = { schema: 1, authority: 'postgres', state: 'PG_READY', generation },
    manifest = { releases: targets }
  const write = async (name, value) => fs.writeFile(path.join(directory, name), JSON.stringify(value), { mode: 0o600 })
  await write('pins.json', pins)
  await write('phase.json', phase)
  await write('releases.json', manifest)
  const checks = createPgReleaseChecks({
    directory,
    inspect: async (id) => structuredClone(items[id]),
    running: async () => owners,
    health: async ({ version }) => {
      versions.push(version)
      healthCalls++
    },
  })
  return {
    checks,
    versions,
    items,
    targets,
    pins,
    phase,
    manifest,
    write,
    setOwners: (x) => (owners = x),
    healthCalls: () => healthCalls,
    directory,
  }
}
test('PG preparation and readiness require the pinned definition and unique owner', async (t) => {
  const f = await fixture(t)
  await f.checks.beforeStart({ name: 'pg-a', target: f.targets['pg-a'] })
  const id = f.targets['pg-a'].containerId
  f.items[id].State.Running = true
  f.setOwners([id])
  await f.checks.verify({ name: 'pg-a', port: 18788 })
  assert.equal(f.healthCalls(), 1)
  f.setOwners([id, f.targets['pg-b'].containerId])
  await assert.rejects(f.checks.verify({ name: 'pg-a', port: 18788 }), /unique/)
  assert.equal(f.healthCalls(), 1)
})
test('a durable PG hold rejects candidate verification and restoration without changing authority', async (t) => {
  const f = await fixture(t)
  f.phase.state = 'PG_HOLD'
  await f.write('phase.json', f.phase)
  await assert.rejects(f.checks.beforeStart({ name: 'pg-a', target: f.targets['pg-a'] }), /authority/)
  await assert.rejects(f.checks.recoverInitial({ name: 'pg-b' }), /authority/)
  await assert.rejects(f.checks.verify({ name: 'pg-a', port: 18788 }), /authority/)
  assert.equal(f.phase.authority, 'postgres')
  assert.equal(f.healthCalls(), 0)
})
test('unregistered source, changed credentials and altered mounts fail before admission', async (t) => {
  const f = await fixture(t),
    id = f.targets['pg-a'].containerId
  await assert.rejects(f.checks.beforeStart({ name: 'sqlite', target: f.targets['pg-a'] }), /pinned/)
  const original = structuredClone(f.items[id])
  for (const mutate of [
    (x) => x.Config.Env.push('DATABASE_URL=another-db'),
    (x) => (x.Mounts[0].RW = false),
    (x) => (x.Image = 'sha256:' + 'c'.repeat(64)),
    (x) => (x.HostConfig.RestartPolicy.Name = 'always'),
  ]) {
    f.items[id] = structuredClone(original)
    mutate(f.items[id])
    await assert.rejects(f.checks.beforeStart({ name: 'pg-a', target: f.targets['pg-a'] }), /differs/)
  }
  assert.equal(f.healthCalls(), 0)
})
test('private registry can admit a new source-bound PG release while retaining prior compatible targets', async (t) => {
  const f = await fixture(t)
  const id = 'c'.repeat(64),
    item = structuredClone(f.items[f.targets['pg-b'].containerId])
  item.Id = id
  item.Image = 'sha256:' + id
  item.Config.Labels['org.opencontainers.image.revision'] = '3'.repeat(40)
  f.items[id] = item
  f.targets['pg-next'] = { containerId: id, imageId: item.Image, context: 'default', port: 18788 }
  f.allowed = f.pins.allowed
  f.allowed['pg-next'] = {
    containerId: id,
    imageId: item.Image,
    revision: '3'.repeat(40),
    definition_sha256: pgControllerDefinitionDigest(item),
  }
  await f.write('pins.json', f.pins)
  await f.write('releases.json', f.manifest)
  const previous = f.targets['pg-a']
  f.items[previous.containerId].State.Running = true
  f.setOwners([previous.containerId])
  await f.checks.preflight({ current: 'pg-a', name: 'pg-next', previous, candidate: f.targets['pg-next'] })
  assert.equal(await f.checks.recoverInitial({ name: 'pg-a' }), 'pg-b')
})
test('wrong generation and public registry permissions fail closed', async (t) => {
  const f = await fixture(t)
  f.phase.generation = 'f'.repeat(40)
  await f.write('phase.json', f.phase)
  await assert.rejects(f.checks.beforeStart({ name: 'pg-a', target: f.targets['pg-a'] }), /authority/)
  f.phase.generation = f.pins.generation
  await f.write('phase.json', f.phase)
  await fs.chmod(path.join(f.directory, 'pins.json'), 0o644)
  await assert.rejects(f.checks.recoverInitial({ name: 'pg-a' }), /private/)
  assert.equal(f.healthCalls(), 0)
})

test('readiness follows the pinned release across upgrade and automatic fallback', async (t) => {
  const f = await fixture(t)
  f.pins.allowed['pg-b'].version = '2.0.253'
  await f.write('pins.json', f.pins)
  for (const name of ['pg-a', 'pg-b', 'pg-a']) {
    const id = f.targets[name].containerId
    f.items[id].State.Running = true
    f.setOwners([id])
    await f.checks.verify({ name, port: 18788 })
    f.items[id].State.Running = false
  }
  assert.deepEqual(f.versions, ['2.0.31', '2.0.253', '2.0.31'])
  f.setOwners([])
  for (const version of ['', null, 253, 'latest']) {
    f.pins.allowed['pg-b'].version = version
    await f.write('pins.json', f.pins)
    await assert.rejects(f.checks.beforeStart({ name: 'pg-b', target: f.targets['pg-b'] }), /version/)
  }
})
