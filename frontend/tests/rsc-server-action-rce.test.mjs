/**
 * Spec for the App Router Flight decoder shipped with next@15.3.2.
 *
 * An unauthenticated POST of a multipart Server Action to an app page reaches
 * decodeReplyFromBusboy in the Next server (no session cookie). On the
 * vulnerable decoder that request runs in the server process: it can write a
 * file the server then serves, and it can read the process environment.
 *
 * These tests expect that not to happen. They fail while next@15.3.2 is
 * installed and pass once the app is upgraded to a patched Next.js release
 * (15.5.18 or newer) whose decoder rejects the reference.
 *
 * Run from frontend/:
 *   npm install
 *   node --test tests/rsc-server-action-rce.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

const frontendRoot = path.resolve(import.meta.dirname, '..');
const nextBin = path.join(frontendRoot, 'node_modules', 'next', 'dist', 'bin', 'next');
const publicProbe = path.join(frontendRoot, 'public', '__rsc_probe.txt');
const marker = path.join(tmpdir(), `frontier-rsc-probe-${process.pid}.txt`);

const pageRoutes = ['/', '/login', '/signup', '/dashboard'];

function flightForm(markerPath, publicPath) {
  const prefix =
    `try{process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(markerPath)}, 'keys:'+Object.keys(process.env).length)}catch(e){}` +
    `try{process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(publicPath)}, 'served')}catch(e){}` +
    `try{arguments[0]()}catch(e){}\n`;
  const chunk0 = JSON.stringify({
    then: '$1:__proto__:then',
    status: 'resolved_model',
    reason: -1,
    value: JSON.stringify({ then: '$B1337' }),
    _response: {
      _prefix: prefix,
      _chunks: '$Q2',
      _formData: { get: '$1:constructor:constructor' },
    },
  });
  const form = new FormData();
  form.append('0', chunk0);
  form.append('1', '"$@0"');
  form.append('2', '[]');
  return form;
}

function listenPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function waitForHttp(url, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  return (async () => {
    let lastError = 'no response';
    while (Date.now() < deadline) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
        if (response.status > 0) {
          await response.arrayBuffer().catch(() => {});
          return;
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Next server did not accept requests (${lastError})`);
  })();
}

function removeProbeFiles() {
  for (const file of [marker, publicProbe]) {
    if (existsSync(file)) rmSync(file, { force: true });
  }
}

describe('App page Flight posts do not run in the server process', () => {
  let child;
  let baseUrl;

  before(async () => {
    removeProbeFiles();
    const port = await listenPort();
    baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [nextBin, 'dev', '-H', '127.0.0.1', '-p', String(port)], {
      cwd: frontendRoot,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    child.stdout?.resume();
    child.stderr?.resume();
    await waitForHttp(`${baseUrl}/`, 90000);
  });

  after(async () => {
    if (child && child.pid) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    }
    removeProbeFiles();
  });

  for (const route of pageRoutes) {
    test(`unauthenticated flight post to ${route} does not execute or alter served files`, async () => {
      removeProbeFiles();
      const response = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'Next-Action': 'x' },
        body: flightForm(marker, publicProbe),
        signal: AbortSignal.timeout(20000),
      }).catch((error) => error);

      assert.equal(
        existsSync(marker),
        false,
        `server process wrote ${marker} while handling ${route}`,
      );
      assert.equal(
        existsSync(publicProbe),
        false,
        `server process wrote a file under public/ while handling ${route}`,
      );

      const served = await fetch(`${baseUrl}/__rsc_probe.txt`, {
        signal: AbortSignal.timeout(10000),
      });
      const body = await served.text();
      assert.notEqual(body, 'served');
      assert.equal(response instanceof Error, false, response instanceof Error ? response.message : '');
    });
  }

  test('flight post to the auth confirm route handler does not execute', async () => {
    removeProbeFiles();
    await fetch(`${baseUrl}/auth/confirm`, {
      method: 'POST',
      headers: { 'Next-Action': 'x' },
      body: flightForm(marker, publicProbe),
      signal: AbortSignal.timeout(20000),
    }).catch(() => {});

    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(publicProbe), false);
  });
});
