import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runFetchPayload } from '../../../../scripts/fetch-payload.mjs'

test('payload honors per-file repository and tag while preserving the configured mirror and digest checks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'company-payload-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const manifest = path.join(dir, 'manifest.json')
  const file = {
    path: 'bin/sample',
    asset: 'sample',
    repo: 'example/overlay',
    release: 'v2',
    size: 4,
    sha256: createHash('sha256').update('test').digest('hex'),
  }
  fs.writeFileSync(manifest, JSON.stringify({ repo: 'example/base', release: 'v1', files: [file] }))
  const seen = []
  const fetchImpl = async (url) => {
    seen.push(url)
    return new Response('test')
  }
  const run = (name) =>
    runFetchPayload(['--manifest', manifest, '--dest', path.join(dir, name), '--skip-os', '--crag-arch', 'amd64'], {
      fetchImpl,
    })
  const previous = process.env.VM2API_PAYLOAD_BASE_URL
  try {
    delete process.env.VM2API_PAYLOAD_BASE_URL
    await run('origin')
    process.env.VM2API_PAYLOAD_BASE_URL = 'https://mirror.invalid/'
    await run('mirror')
    assert.deepEqual(seen, [
      'https://github.com/example/overlay/releases/download/v2/sample',
      'https://mirror.invalid/v2/sample',
    ])
    file.sha256 = '0'.repeat(64)
    fs.writeFileSync(manifest, JSON.stringify({ repo: 'example/base', release: 'v1', files: [file] }))
    await assert.rejects(run('bad'), /does not match/)
    assert.equal(fs.existsSync(path.join(dir, 'bad', file.path)), false)
  } finally {
    if (previous == null) delete process.env.VM2API_PAYLOAD_BASE_URL
    else process.env.VM2API_PAYLOAD_BASE_URL = previous
  }
})
