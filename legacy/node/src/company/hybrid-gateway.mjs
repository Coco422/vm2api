import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import readline from 'node:readline'

// Node remains the rolling controller and topology writer. Rust owns the public
// listener, the Codex data plane and the single, embedded scheduler.
export function configureHybrid(env) {
  if (env.VM2API_HYBRID_CODEX !== '1') return null
  if (
    env.KIN_STANDBY === '1' ||
    env.KIN_GATEWAY_EMBEDDED === '1' ||
    env.KIN_SCHEDULER_LISTEN ||
    (env.KIN_SCHEDULER_SOCKET && !env.KIN_SCHEDULER_SOCK) ||
    (env.VM2API_ROLLING_CHILD && env.VM2API_ROLLING_CHILD !== 'container')
  ) {
    throw new Error('Codex hybrid requires a standalone or container rolling controller with a local scheduler')
  }
  const port = Number(env.PORT || 8787)
  const nodePort = Number(env.KIN_NODE_INTERNAL_PORT || 8788)
  if (port === nodePort || ![port, nodePort].every((n) => Number.isInteger(n) && n > 0 && n <= 65535))
    throw new Error('Invalid hybrid listener ports')
  const address = env.HOST || '0.0.0.0'
  Object.assign(env, {
    KIN_GATEWAY_EMBEDDED: '1',
    KIN_GATEWAY_LISTEN_HOST: address,
    KIN_GATEWAY_LISTEN_PORT: String(port),
    KIN_NODE_INTERNAL_PORT: String(nodePort),
    KIN_CONTROL_PLANE: 'node',
    KIN_SCHEDULER_TOPOLOGY_OWNER: 'node',
    KIN_RUST_DATAPLANE_MODE: 'all',
    KIN_RUST_DATAPLANE_PLATFORMS: 'codex',
    KIN_SCHEDULER_TOKEN: env.KIN_SCHEDULER_TOKEN || randomBytes(32).toString('hex'),
    HOST: '127.0.0.1',
    PORT: String(nodePort),
  })
  return { address, port }
}

export function createHybridGateway(listener) {
  let child
  let stopped
  let stopping = false
  let failed = false
  let pending
  function finish(ok) {
    if (!pending) return
    clearTimeout(pending.timer)
    pending.resolve(ok)
    pending = null
  }
  function request(command, timeout = 6000) {
    if (pending || !child?.stdin.writable) return Promise.resolve(false)
    return new Promise((resolve) => {
      // A slow flush defers handoff. Keep the old controller serving and don't
      // let a late acknowledgement satisfy a subsequent command.
      const timer = setTimeout(() => resolve(false), timeout)
      pending = { resolve, timer, ready: !command }
      if (command) child.stdin.write(command + '\n')
    })
  }
  return {
    listener,
    fail() {
      failed = true
    },
    async start(project, onFailure) {
      const env = {
        ...process.env,
        HOST: listener.address,
        PORT: String(listener.port),
        KIN_GATEWAY_MANAGE_NODE: '0',
        KIN_ROUTE_OWNER_INFERENCE: 'rust',
        VM2API_COMPANY_PIPE: '1',
      }
      for (const key of [
        'VM2API_BOOTSTRAP_LOCK_FD',
        'VM2API_ROLLING_CHILD',
        'KIN_GATEWAY_EMBEDDED',
        'VM2API_HYBRID_CODEX',
      ])
        delete env[key]
      child = spawn(env.KIN_GATEWAY_BIN || path.join(project, 'bin', 'kin-gateway'), [], {
        env,
        cwd: project,
        stdio: ['pipe', 'pipe', 'inherit'],
      })
      stopped = new Promise((resolve) => {
        child.once('error', () => finish(false))
        child.once('close', (code) => {
          finish(false)
          resolve(code)
          if (!stopping) {
            failed = true
            console.error('[hybrid] Rust gateway unavailable; refusing standalone Node fallback')
            void onFailure()
          }
        })
      })
      child.stdin.on('error', () => finish(false))
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        let event
        try {
          event = JSON.parse(line)
        } catch {}
        if (event?.event === 'company-ready' && pending?.ready) finish(true)
        else if (event?.event === 'company-gate' && pending && !pending.ready) finish(event.ok === true)
        else console.error(line)
      })
      if (!(await request(null, 30000))) {
        child.stdin.end()
        throw new Error('Hybrid gateway startup failed')
      }
    },
    async open() {
      if (!(await request('open'))) throw new Error('Hybrid gateway admission failed')
    },
    idle: () => request('check'),
    async seal() {
      if (!child || failed) return
      if (!(await request('seal')))
        throw Object.assign(new Error('Rust requests or accounting pending'), { code: 'WRITE_BEHIND_PENDING' })
    },
    async stop() {
      if (!child) return
      stopping = true
      child.stdin.end()
      if ((await stopped) !== 0) failed = true
    },
    get failed() {
      return failed
    },
  }
}

const listener = configureHybrid(process.env)
export const hybrid = listener && createHybridGateway(listener)
