/**
 * Spec for the App Router server-component parser hang
 * (CVE-2025-55184 / CVE-2025-67779) in the Next.js version this app pins.
 *
 * A multipart POST with a Next-Action header is parsed by
 * decodeReplyFromBusboy before the action id is looked up. A flight model
 * whose chunk resolves to a chunk (a thenable cycle) makes that await spin
 * and the process stops accepting new requests.
 *
 * These tests fail while that parser is unpatched and pass once it rejects
 * the cycle and keeps serving. Run:
 *   npm install
 *   node --test --test-concurrency=1 tests/rsc-parser-denial-of-service.test.mjs
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nextBin = path.join(frontendDir, 'node_modules', 'next', 'dist', 'bin', 'next')

const HEALTH_TIMEOUT_MS = 3000
const POST_TIMEOUT_MS = 4000
const READY_TIMEOUT_MS = 60000

function flightBody(fields) {
  const boundary = '----rsc-parser-test'
  let body = ''
  for (const [name, value] of fields) {
    body += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
  }
  body += `--${boundary}--\r\n`
  return {
    boundary,
    body,
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
  })
}

function killServer(child) {
  if (!child || child.pid == null) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // already exited
    }
  }
}

async function startDevServer(port) {
  const child = spawn(process.execPath, [nextBin, 'dev', '-p', String(port), '-H', '127.0.0.1'], {
    cwd: frontendDir,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: '1',
      NODE_ENV: 'development',
    },
  })
  let logs = ''
  child.stdout.on('data', (chunk) => {
    logs += chunk
  })
  child.stderr.on('data', (chunk) => {
    logs += chunk
  })

  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child.exitCode != null) {
      throw new Error(`next dev exited early\n${logs}`)
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(2000),
      })
      if (response.status === 200) {
        return { child, logs: () => logs }
      }
    } catch {
      // still booting or compiling
    }
    await delay(200)
  }
  killServer(child)
  throw new Error(`next dev did not serve / within ${READY_TIMEOUT_MS}ms\n${logs}`)
}

async function postFlight(port, pathname, fields) {
  const { boundary, body } = flightBody(fields)
  try {
    await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method: 'POST',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'next-action': 'not-a-real-action',
        accept: 'text/x-component',
      },
      body,
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    })
  } catch {
    // A patched server responds. An unpatched server never settles this await.
  }
}

async function assertStillServing(port) {
  let response
  try {
    response = await fetch(`http://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    })
  } catch (error) {
    assert.fail(
      `the server stopped answering GET / after the flight post (${error.name || error})`
    )
  }
  assert.equal(
    response.status,
    200,
    'a later request to the public home page should still be served'
  )
}

/**
 * @param {string} pathname
 * @param {Array<[string, string]>} fields
 */
async function expectServerSurvives(pathname, fields) {
  const port = await freePort()
  const server = await startDevServer(port)
  try {
    await postFlight(port, pathname, fields)
    await assertStillServing(port)
  } finally {
    killServer(server.child)
    await delay(200)
  }
}

describe('unpatched server-component parser', { concurrency: 1 }, () => {
  test('a normal multipart server-action post leaves the server answering', async () => {
    await expectServerSurvives('/', [['0', '"hello"']])
  })

  test('a self-referential flight chunk posted to the home page does not stop the server', async () => {
    await expectServerSurvives('/', [['0', '"$@0"']])
  })

  test('a two-chunk flight cycle posted to the home page does not stop the server', async () => {
    await expectServerSurvives('/', [
      ['0', '"$@1"'],
      ['1', '"$@0"'],
    ])
  })

  test('a self-referential flight chunk posted to the dashboard does not stop the server', async () => {
    await expectServerSurvives('/dashboard', [['0', '"$@0"']])
  })

  test('a two-chunk flight cycle posted to the login page does not stop the server', async () => {
    await expectServerSurvives('/login', [
      ['0', '"$@1"'],
      ['1', '"$@0"'],
    ])
  })
})
