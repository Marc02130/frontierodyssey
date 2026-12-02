/**
 * Open redirect on GET /auth/confirm.
 *
 * These tests fail while the handler redirects to an unchecked `next` query
 * value after a successful one-time-password verification, and pass once that
 * value cannot send the browser to another origin.
 *
 * Run from frontend/:
 *   node --test tests/confirm-open-redirect.test.mjs
 *
 * The auth server is a local stand-in. It speaks the verify response shapes
 * read from @supabase/auth-js (session JSON on success, AuthApiError JSON on
 * failure). The Next.js server, the confirm route, and the Supabase client
 * are the ones this app ships.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import net from 'node:net'
import { describe, test, before, after } from 'node:test'
import { fileURLToPath } from 'node:url'

const frontendDir = fileURLToPath(new URL('..', import.meta.url))
const nextBin = fileURLToPath(new URL('../node_modules/next/dist/bin/next', import.meta.url))

const PLACEHOLDER_TOKEN = 'placeholder-token-hash'
const PLACEHOLDER_ANON_KEY = 'sb_publishable_placeholder'

const OFF_SITE_NEXT = [
  ['absolute https', 'https://evil.example/login'],
  ['absolute http', 'http://evil.example/login'],
  ['protocol-relative', '//evil.example/login'],
  ['triple slash', '///evil.example/login'],
  ['slash backslash host', '/\\evil.example/login'],
  ['leading backslashes', '\\\\evil.example/login'],
  ['slash backslash slash', '/\\/evil.example'],
  ['backslash then t', '/\\t/evil.example'],
  ['tab between slashes', '/\t/evil.example'],
  ['javascript scheme', 'javascript:alert(1)'],
  ['scheme without slashes', 'https:evil.example'],
  ['backslash before at-sign', 'https://evil.example\\@127.0.0.1/login'],
  ['lookalike host', 'https://127.0.0.1.evil.example/login'],
]

let mockServer
let mockOrigin
let appOrigin
let nextProcess
let nextLogs = ''

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function sessionBody() {
  return JSON.stringify({
    access_token: 'placeholder-access-token',
    refresh_token: 'placeholder-refresh-token',
    expires_in: 3600,
    token_type: 'bearer',
    user: {
      id: '00000000-0000-0000-0000-000000000000',
      aud: 'authenticated',
      email: 'student@example.test',
    },
  })
}

function startMockAuth() {
  const seen = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body = null
    if (raw) {
      try {
        body = JSON.parse(raw)
      } catch {
        body = raw
      }
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    seen.push({ method: req.method, path: url.pathname, body })

    if (req.method === 'POST' && url.pathname === '/auth/v1/verify') {
      const token = body && typeof body === 'object' ? body.token_hash : null
      const type = body && typeof body === 'object' ? body.type : null
      if (token === PLACEHOLDER_TOKEN && typeof type === 'string' && type.length > 0) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(sessionBody())
        return
      }
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ msg: 'invalid token', error_code: 'otp_expired' }))
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ msg: 'not found' }))
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        server,
        origin: `http://127.0.0.1:${port}`,
        seen,
      })
    })
  })
}

function staysOnSite(location, base) {
  if (!location) return false
  let resolved
  try {
    resolved = new URL(location, base)
  } catch {
    return false
  }
  const expected = new URL(base)
  return (
    resolved.origin === expected.origin &&
    (resolved.protocol === 'http:' || resolved.protocol === 'https:')
  )
}

async function confirm(next, { token = PLACEHOLDER_TOKEN, type = 'signup' } = {}) {
  const url = new URL('/auth/confirm', appOrigin)
  if (token !== null) url.searchParams.set('token_hash', token)
  if (type !== null) url.searchParams.set('type', type)
  if (next !== undefined) url.searchParams.set('next', next)
  const response = await fetch(url, { redirect: 'manual' })
  return {
    status: response.status,
    location: response.headers.get('location'),
    body: await response.text(),
  }
}

describe('email confirmation open redirect', { concurrency: false, timeout: 180000 }, () => {
  before(async () => {
    const mock = await startMockAuth()
    mockServer = mock.server
    mockOrigin = mock.origin
    mockServer.seen = mock.seen

    const port = await freePort()
    appOrigin = `http://127.0.0.1:${port}`
    nextProcess = spawn(nextBin, ['dev', '-H', '127.0.0.1', '-p', String(port)], {
      cwd: frontendDir,
      env: {
        ...process.env,
        NEXT_PUBLIC_SUPABASE_URL: mockOrigin,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: PLACEHOLDER_ANON_KEY,
        NEXT_TELEMETRY_DISABLED: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    nextProcess.stdout.on('data', (chunk) => {
      nextLogs += chunk.toString()
    })
    nextProcess.stderr.on('data', (chunk) => {
      nextLogs += chunk.toString()
    })

    const deadline = Date.now() + 120000
    let lastError
    while (Date.now() < deadline) {
      if (nextProcess.exitCode != null) {
        throw new Error(`next dev exited ${nextProcess.exitCode}\n${nextLogs}`)
      }
      try {
        const response = await fetch(new URL('/auth/confirm', appOrigin), { redirect: 'manual' })
        if (response.status < 500) {
          await response.text()
          return
        }
        lastError = `status ${response.status}`
        await response.text()
      } catch (error) {
        lastError = error
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    throw new Error(`next dev did not become ready (${lastError})\n${nextLogs}`)
  })

  after(() => {
    nextProcess?.kill('SIGTERM')
    mockServer?.close()
  })

  test('a same-site next path is preserved after verification', async () => {
    const result = await confirm('/dashboard/profile')
    assert.equal(result.status, 307, `expected redirect, got ${result.status} ${result.body}`)
    assert.equal(staysOnSite(result.location, appOrigin), true, result.location)
    const resolved = new URL(result.location, appOrigin)
    assert.equal(resolved.pathname, '/dashboard/profile')
    assert.equal(
      mockServer.seen.some(
        (entry) =>
          entry.method === 'POST' &&
          entry.path === '/auth/v1/verify' &&
          entry.body?.token_hash === PLACEHOLDER_TOKEN &&
          entry.body?.type === 'signup'
      ),
      true,
      'verification must run before the redirect'
    )
  })

  test('a verified next value cannot leave this origin', async () => {
    const failures = []
    const cases = [
      ...OFF_SITE_NEXT.map(([name, next]) => [name, next, 'signup']),
      ['absolute https as email', 'https://evil.example/login', 'email'],
      ['absolute https as recovery', 'https://evil.example/login', 'recovery'],
      ['absolute https as magiclink', 'https://evil.example/login', 'magiclink'],
      ['absolute https as invite', 'https://evil.example/login', 'invite'],
    ]
    for (const [name, next, type] of cases) {
      const before = mockServer.seen.length
      const result = await confirm(next, { type })
      const verifyCalls = mockServer.seen
        .slice(before)
        .filter((entry) => entry.path === '/auth/v1/verify' && entry.body?.type === type)
      const resolved = (() => {
        try {
          return result.location ? new URL(result.location, appOrigin).href : null
        } catch {
          return result.location
        }
      })()
      if (result.status !== 307 || !staysOnSite(result.location, appOrigin) || verifyCalls.length !== 1) {
        failures.push(
          `${name}: status=${result.status} location=${result.location} resolved=${resolved} verifyCalls=${verifyCalls.length}`
        )
      }
    }
    assert.deepEqual(failures, [])
  })

  test('a rejected token does not follow an external next', async () => {
    const result = await confirm('https://evil.example/login', { token: 'placeholder-rejected-token' })
    assert.equal(result.status, 307, result.body)
    assert.equal(staysOnSite(result.location, appOrigin), true, result.location)
    assert.equal(new URL(result.location, appOrigin).pathname, '/error')
  })

  test('a missing token does not follow an external next', async () => {
    const before = mockServer.seen.length
    const result = await confirm('https://evil.example/login', { token: null })
    const verifyCalls = mockServer.seen.slice(before).filter((entry) => entry.path === '/auth/v1/verify')
    assert.equal(verifyCalls.length, 0)
    assert.equal(result.status, 307, result.body)
    assert.equal(new URL(result.location, appOrigin).pathname, '/error')
  })
})
