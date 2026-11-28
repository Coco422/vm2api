import { isIPv4 } from 'node:net'
import { isDeepStrictEqual as equal } from 'node:util'
import {
  containerAction,
  createContainerRaw,
  dockerJson,
  imageIdOrNull,
  inspectContainerOrNull,
  renameContainer,
} from './docker-remote.mjs'

const legacy = ['/opt/kin/kin-kernel', '--gateway-worker', '--config', '/run/kin/kernel.json']
const live = ['/opt/kin-live/kin-kernel', ...legacy.slice(1)]
const fullId = /^[0-9a-f]{64}$/
const imageId = /^sha256:[0-9a-f]{64}$/

function check(condition, code) {
  if (!condition) throw new Error(code)
}

function mounts(info) {
  return structuredClone(info.Mounts).sort((a, b) => a.Destination.localeCompare(b.Destination))
}

// The caller verifies the dedicated bridge, wrapper provenance and actual bind paths under the VM lock.
export function legacyWrapProfile(info) {
  const host = info?.HostConfig
  const config = info?.Config
  const name = info?.Name?.replace(/^\//, '')
  const network = host?.NetworkMode
  const endpoints = info?.NetworkSettings?.Networks || {}
  const endpoint = endpoints[network]
  if (
    !fullId.test(info?.Id) ||
    !imageId.test(info?.Image) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}$/.test(name || '') ||
    !equal(config?.Cmd, legacy) ||
    config.Entrypoint?.length ||
    !config.Labels?.['kin.vm.id'] ||
    host.ReadonlyRootfs !== true ||
    host.AutoRemove ||
    host.VolumesFrom?.length ||
    info.State?.Running !== true ||
    info.State.Paused !== false ||
    info.State.Status !== 'running' ||
    !info.State.StartedAt ||
    !Array.isArray(info.Mounts) ||
    info.Mounts.some((m) => m.Type !== 'bind' && m.Type !== 'tmpfs') ||
    !info.Mounts.some((m) => m.Type === 'bind' && m.Destination === '/opt/kin-live' && m.RW === false) ||
    Object.keys(endpoints).length !== 1 ||
    !fullId.test(endpoint?.NetworkID) ||
    !isIPv4(endpoint?.IPAddress) ||
    (endpoint.MacAddress && !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(endpoint.MacAddress)) ||
    endpoint.GlobalIPv6Address ||
    endpoint.LinkLocalIPv6Address ||
    (endpoint.IPAMConfig?.IPv4Address && endpoint.IPAMConfig.IPv4Address !== endpoint.IPAddress)
  )
    return null
  return structuredClone({
    oldId: info.Id,
    startedAt: info.State.StartedAt,
    name,
    image: info.Image,
    config,
    host,
    mounts: mounts(info),
    network,
    networkId: endpoint.NetworkID,
    ip: endpoint.IPAddress,
    mac: endpoint.MacAddress || '',
    aliases: endpoint.Aliases || [],
    ipam: endpoint.IPAMConfig || null,
    driverOpts: endpoint.DriverOpts || null,
  })
}

function configFor(profile) {
  return { ...structuredClone(profile.config), Cmd: [...live], Image: profile.image }
}

function checkCreatedConfig(profile, next) {
  // Docker normalizes the unset OOM-kill override to false when the container starts.
  const host = { ...next.HostConfig }
  if (next.State?.Status === 'created' && host.OomKillDisable == null && profile.host.OomKillDisable === false)
    host.OomKillDisable = false
  if (next.State?.Status === 'created' && host.OomKillDisable === false && profile.host.OomKillDisable == null)
    host.OomKillDisable = profile.host.OomKillDisable
  check(
    equal(next.Config, configFor(profile)) && equal(host, profile.host) && equal(mounts(next), profile.mounts),
    'forward_wrap_config_changed',
  )
}

export function assertForwardWrapPreserved(profile, next) {
  check(
    fullId.test(next?.Id) &&
      next.Id !== profile.oldId &&
      next.Name === '/' + profile.name &&
      next.Image === profile.image &&
      next.State?.Running === true &&
      next.State.Paused === false &&
      next.State.Status === 'running',
    'forward_wrap_identity_changed',
  )
  checkCreatedConfig(profile, next)
  const endpoints = next.NetworkSettings.Networks
  const ep = endpoints[profile.network]
  check(
    Object.keys(endpoints).length === 1 &&
      ep?.NetworkID === profile.networkId &&
      ep.IPAddress === profile.ip &&
      ep.IPAMConfig?.IPv4Address === profile.ip &&
      (!profile.mac || ep.MacAddress === profile.mac) &&
      equal(ep.Aliases || [], profile.aliases) &&
      equal(ep.DriverOpts || null, profile.driverOpts),
    'forward_wrap_endpoint_changed',
  )
}

async function fence(docker, id) {
  await dockerJson(docker, {
    method: 'POST',
    path: '/containers/' + id + '/update',
    body: { RestartPolicy: { Name: 'no' } },
  })
}

// The caller keeps maintenance held and can persist each receipt before its associated Engine request.
export async function migrateWrapForward(docker, vm, profile, { ops = {}, onReceipt } = {}) {
  const inspect = ops.inspect || inspectContainerOrNull,
    action = ops.action || containerAction
  const rename = ops.rename || renameContainer,
    create = ops.create || createContainerRaw
  check(
    profile && vm?.id === profile.config.Labels['kin.vm.id'] && fullId.test(profile.oldId),
    'forward_wrap_scope_mismatch',
  )
  const backup = profile.name.slice(0, 41) + '-retained-' + profile.oldId.slice(0, 12)
  const receipt = { oldId: profile.oldId, newId: null, name: profile.name, backup, stage: 'preflight' }
  const stage = async (value) => {
    receipt.stage = value
    await onReceipt?.({ ...receipt })
  }
  try {
    check(equal(legacyWrapProfile(await inspect(docker, profile.oldId)), profile), 'forward_wrap_profile_changed')
    check(
      (await inspect(docker, profile.name))?.Id === profile.oldId && !(await inspect(docker, backup)),
      'forward_wrap_name_collision',
    )
    check((await (ops.imageId || imageIdOrNull)(docker, profile.image)) === profile.image, 'forward_wrap_image_missing')
    const endpoint = {
      IPAMConfig: { ...profile.ipam, IPv4Address: profile.ip },
      Aliases: profile.aliases,
      ...(profile.mac ? { MacAddress: profile.mac } : {}),
      ...(profile.driverOpts ? { DriverOpts: profile.driverOpts } : {}),
    }
    const body = {
      ...configFor(profile),
      // An omitted/null entrypoint inherits the image default. Docker uses [''] to explicitly clear it.
      Entrypoint: [''],
      HostConfig: structuredClone(profile.host),
      NetworkingConfig: { EndpointsConfig: { [profile.network]: endpoint } },
    }
    await stage('fence-old')
    await (ops.fence || fence)(docker, profile.oldId)
    const fenced = await inspect(docker, profile.oldId)
    check(
      fenced?.HostConfig?.RestartPolicy?.Name === 'no' &&
        equal(
          legacyWrapProfile({
            ...fenced,
            HostConfig: { ...fenced.HostConfig, RestartPolicy: profile.host.RestartPolicy },
          }),
          profile,
        ),
      'forward_wrap_old_not_fenced',
    )
    await stage('stop-old')
    await action(docker, profile.oldId, 'stop', { t: 30 })
    const stopped = await inspect(docker, profile.oldId)
    check(
      stopped?.Id === profile.oldId && stopped.State?.Status === 'exited' && stopped.State.Running === false,
      'forward_wrap_old_not_stopped',
    )
    await stage('rename-old')
    await rename(docker, profile.oldId, backup)
    await stage('create-new')
    receipt.newId = await create(docker, profile.name, body)
    check(fullId.test(receipt.newId) && receipt.newId !== profile.oldId, 'forward_wrap_create_identity')
    await stage('check-created')
    const created = await inspect(docker, receipt.newId)
    check(
      created?.Id === receipt.newId &&
        created.Image === profile.image &&
        created.Name === '/' + profile.name &&
        created.State?.Status === 'created',
      'forward_wrap_create_identity',
    )
    checkCreatedConfig(profile, created)
    await stage('start-new')
    await action(docker, receipt.newId, 'start')
    await stage('verify-new')
    const next = await inspect(docker, receipt.newId)
    check(next?.Id === receipt.newId, 'forward_wrap_create_identity')
    assertForwardWrapPreserved(profile, next)
    check(!!next.State.StartedAt, 'forward_wrap_create_identity')
    receipt.startedAt = next.State.StartedAt
    await stage('running')
    return receipt
  } catch (cause) {
    // Engine errors may quote config. Persist only stage and immutable identities.
    const error = new Error('forward_wrap_migration_failed', { cause })
    error.receipt = { ...receipt }
    throw error
  }
}
