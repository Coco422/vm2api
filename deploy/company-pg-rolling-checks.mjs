// Private PG release checks. The operator pins source-bound images and complete
// startup definitions; requests cannot register a Docker target or change authority.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const configKeys = [
  'Entrypoint',
  'Cmd',
  'Env',
  'OpenStdin',
  'Tty',
  'Labels',
  'WorkingDir',
  'User',
  'StopSignal',
]
const hostKeys = [
  'NetworkMode',
  'RestartPolicy',
  'Init',
  'Memory',
  'MemorySwap',
  'NanoCpus',
  'CapAdd',
  'CapDrop',
  'SecurityOpt',
  'ReadonlyRootfs',
]
const canonical = (value) =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, canonical(value[key])]),
        )
      : value
export function pgControllerDefinitionDigest(item) {
  const value = {
    image: item.Image,
    config: Object.fromEntries(configKeys.map((key) => [key, item.Config?.[key] ?? null])),
    host: Object.fromEntries(hostKeys.map((key) => [key, item.HostConfig?.[key] ?? null])),
    mounts: (item.Mounts || [])
      .map(({ Type, Source, Destination, RW }) => [Type, Source, Destination, RW])
      .sort((a, b) => a[2].localeCompare(b[2], 'en')),
  }
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')
}
export function createPgReleaseChecks({
  directory,
  inspect = async (id) =>
    JSON.parse(
      (
        await run('docker', ['--context', 'default', 'inspect', '--format', '{{json .}}', id], {
          timeout: 8000,
        })
      ).stdout,
    ),
  running = async () =>
    (
      await run(
        'docker',
        [
          '--context',
          'default',
          'ps',
          '--no-trunc',
          '--filter',
          'label=vm2api.rolling=managed',
          '--format',
          '{{.ID}}',
        ],
        { timeout: 8000 },
      )
    ).stdout
      .trim()
      .split('\n')
      .filter(Boolean),
  health = async ({ port, version, signal }) => {
    const h = await fetch(`http://127.0.0.1:${port}/health`, { signal, headers: { Connection: 'close' } })
    if (!h.ok || (await h.json()).status !== 'ok') throw Error('private health rejected')
    const token = fs.readFileSync(path.join(directory, 'verify-token'), 'utf8').trim()
    const r = await fetch(`http://127.0.0.1:${port}/api/panel/me`, {
      signal,
      headers: { Authorization: 'Bearer ' + token, Connection: 'close' },
    })
    if (!r.ok || (await r.json()).data?.version !== version) throw Error('private version rejected')
  },
}) {
  const read = (name) => {
    if (!path.isAbsolute(directory)) throw Error('absolute private PG control directory required')
    const dir = fs.lstatSync(directory)
    if (!dir.isDirectory() || dir.isSymbolicLink() || dir.uid !== process.getuid() || dir.mode & 0o077)
      throw Error('PG control directory is not private')
    const file = path.join(directory, name),
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 262144)
        throw Error('invalid private PG control file')
      return JSON.parse(fs.readFileSync(fd, 'utf8'))
    } finally {
      fs.closeSync(fd)
    }
  }
  const state = () => {
    const pins = read('pins.json'),
      phase = read('phase.json'),
      manifest = read('releases.json')
    if (
      pins.schema !== 2 ||
      phase.schema !== 1 ||
      phase.authority !== 'postgres' ||
      phase.state !== 'PG_READY' ||
      phase.generation !== pins.generation
    )
      throw Error('committed PG authority required')
    return { pins, phase, manifest }
  }
  // Old schema-2 entries inherit the version in effect when the registry was created.
  // Never fall back to the previous release's version after a failed candidate check.
  function releaseVersion(name, pins) {
    const pin = pins.allowed[name]
    const version = Object.hasOwn(pin, 'version') ? pin.version : pins.version
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw Error('invalid pinned PG version')
    return version
  }
  async function pinned(name, target, context) {
    const pin = context.pins.allowed?.[name]
    if (
      !pin ||
      typeof target !== 'object' ||
      target === null ||
      JSON.stringify(canonical(context.manifest.releases[name])) !== JSON.stringify(canonical(target)) ||
      target.containerId !== pin.containerId ||
      target.imageId !== pin.imageId ||
      target.context !== 'default' ||
      !/^[a-f0-9]{64}$/.test(target.containerId) ||
      !Number.isInteger(target.port) ||
      target.port < 1 ||
      target.port > 65535
    )
      throw Error('pinned PG release required')
    releaseVersion(name, context.pins)
    const item = await inspect(target.containerId)
    if (
      item.Id !== target.containerId ||
      item.Image !== target.imageId ||
      item.Config?.Labels?.['vm2api.rolling'] !== 'managed' ||
      item.Config?.Labels?.['vm2api.rolling.protocol'] !== '1' ||
      item.Config?.Labels?.['org.opencontainers.image.revision'] !== pin.revision ||
      item.HostConfig?.RestartPolicy?.Name !== 'no' ||
      item.HostConfig?.Init !== true ||
      !item.Config?.OpenStdin ||
      item.Config?.Tty ||
      pgControllerDefinitionDigest(item) !== pin.definition_sha256
    )
      throw Error('PG controller startup definition differs')
    return item
  }
  return {
    async beforeStart({ name, target }) {
      const context = state(),
        item = await pinned(name, target, context)
      if (item.State.Running || (await running()).length) throw Error('another controller retains ownership')
    },
    async recoverInitial({ name }) {
      const context = state(),
        fallback = context.pins.fallbacks?.[name]
      if (typeof fallback !== 'string' || fallback === name || !context.pins.allowed[fallback])
        throw Error('no compatible PG recovery target')
      return fallback
    },
    async preflight({ current, name, previous, candidate }) {
      const context = state()
      if (
        !(await pinned(current, previous, context)).State.Running ||
        (await pinned(name, candidate, context)).State.Running ||
        previous.containerId === candidate.containerId
      )
        throw Error('PG ownership differs')
    },
    async verify({ name, port, signal }) {
      const context = state(),
        target = context.manifest.releases[name],
        item = await pinned(name, target, context),
        owners = await running()
      if (
        !item.State.Running ||
        port !== target.port ||
        owners.length !== 1 ||
        owners[0] !== target.containerId
      )
        throw Error('unique pinned PG owner required')
      await health({ port, signal, version: releaseVersion(name, context.pins) })
    },
  }
}
let defaults
const checks = () =>
  (defaults ||= createPgReleaseChecks({ directory: process.env.VM2API_PG_ROLLING_DIR || '/run/rolling' }))
export const beforeStart = (args) => checks().beforeStart(args)
export const recoverInitial = (args) => checks().recoverInitial(args)
export const preflight = (args) => checks().preflight(args)
export const verify = (args) => checks().verify(args)
