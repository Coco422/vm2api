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
    !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(endpoint.MacAddress || '') ||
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
  const config = configFor(profile)
  // Some daemons populate the deprecated container-wide field from the endpoint MAC.
  if ((config.MacAddress == null || config.MacAddress === '') && next.Config.MacAddress === profile.mac)
    config.MacAddress = profile.mac
  // Null/absent is the default false OOM-kill override, in both create and running inspect.
  const host = { ...next.HostConfig }
  const originalHost = { ...profile.host }
  if (host.OomKillDisable == null) host.OomKillDisable = false
  if (originalHost.OomKillDisable == null) originalHost.OomKillDisable = false
  check(
    equal(next.Config, config) && equal(host, originalHost) && equal(mounts(next), profile.mounts),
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
      equal(ep.IPAMConfig || null, profile.ipam) &&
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
  const receipt = {
    oldId: profile.oldId,
    newId: null,
    name: profile.name,
    backup,
    stage: 'preflight',
    originalRestartPolicy: structuredClone(profile.host.RestartPolicy),
  }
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
      // Keep Docker's original allocation mode. Supplying a static IPv4 to an
      // automatically allocated network is rejected by some production daemons.
      ...(profile.ipam ? { IPAMConfig: structuredClone(profile.ipam) } : {}),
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
    const code = typeof cause?.code === 'string' && /^[a-zA-Z0-9_]{1,80}$/.test(cause.code) ? cause.code : 'unknown'
    const message = String(cause?.message || '')
    const kind = /user configured subnets|user specified IP address/i.test(message)
      ? 'static_ip_requires_configured_subnet'
      : /bind source path does not exist/i.test(message)
        ? 'bind_source_missing'
        : 'unclassified'
    error.receipt = { ...receipt, failureCode: code, failureKind: kind }
    try {
      await onReceipt?.(error.receipt)
    } catch {
      /* The persistent pending marker still blocks recovery. */
    }
    throw error
  }
}
