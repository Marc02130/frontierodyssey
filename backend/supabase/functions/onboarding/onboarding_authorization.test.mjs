/**
 * Authorization tests for the onboarding edge function.
 *
 * They exercise the deployed handler (backend/supabase/functions/onboarding/index.ts)
 * against PostgREST 16.8 and PostgreSQL, with the roles and grants from
 * supabase/postgres init (service_role BYPASSRLS; anon and authenticated granted
 * on public tables) and auth.uid()/auth.role() from supabase/auth v2.170.0.
 *
 * The Hugging Face client is @huggingface/inference 4.14.2, pinned by
 * backend/supabase/functions/onboarding/deno.json. Its chatCompletion posts the
 * message array to router.huggingface.co after reading the model mapping from
 * huggingface.co. Those two hosts are answered locally so the transcript bytes
 * can be observed. No request leaves this machine.
 *
 * Expected while the handler trusts body.user_id and the service-role key:
 * these tests fail. They pass once a caller can write and bill only for the
 * subject of their own user access token.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const ROOT = '/workspace';
const FN_DIR = `${ROOT}/backend/supabase/functions/onboarding`;
const DB = 'frontierodyssey';
const JWT_SECRET = 'test-only-jwt-secret-0123456789abcd';
const DB_PASSWORD = 'test-only-db-password';
const HF_API_KEY = 'test-only-hf-key';
const MODEL_ID = 'test-org/test-onboard-model';
const VICTIM_ID = '11111111-1111-4111-8111-111111111111';
const ATTACKER_ID = '22222222-2222-4222-8222-222222222222';
const FRESH_ID = '33333333-3333-4333-8333-333333333333';
const VICTIM_SECRET = 'victim-secret-prior-answer-science';
const ATTACKER_TEXT = 'attacker-forged-onboarding-line';
const GATEWAY_PORT = 54321;
const PGRST_PORT = 3001;
const FN_PORT = 8000;
const HF_LOG = '/tmp/onboarding-hf-requests.jsonl';
const HOSTS_MARKER_BEGIN = '# onboarding-authz-test-begin';
const HOSTS_MARKER_END = '# onboarding-authz-test-end';

const children = [];
let gatewayServer;
let tlsServer;

function b64url(value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return buf.toString('base64url');
}

function signJwt(payload) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function verifyJwt(token) {
  const [header, body, sig] = token.split('.');
  if (!header || !body || !sig) return null;
  const expected = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return JSON.parse(Buffer.from(body, 'base64url').toString());
}

const now = Math.floor(Date.now() / 1000);
const serviceRoleJwt = signJwt({ role: 'service_role', iss: 'supabase', iat: now, exp: now + 60 * 60 });
const anonJwt = signJwt({ role: 'anon', iss: 'supabase', iat: now, exp: now + 60 * 60 });
const attackerJwt = signJwt({
  role: 'authenticated',
  aud: 'authenticated',
  sub: ATTACKER_ID,
  iss: 'supabase',
  iat: now,
  exp: now + 60 * 60,
});

function psql(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn('sudo', ['-u', 'postgres', 'psql', '-d', DB, '-v', 'ON_ERROR_STOP=1', '-tA'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(err || out || `psql exited ${code}`));
      else resolve(out.trim());
    });
    child.stdin.end(sql);
  });
}

function psqlFile(file, database = DB) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'sudo',
      ['-u', 'postgres', 'psql', '-d', database, '-v', 'ON_ERROR_STOP=1', '-f', file],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let err = '';
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(err || `psql ${file} exited ${code}`));
      else resolve();
    });
  });
}

function run(cmd, args, opts = {}) {
  const { input, ...spawnOpts } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...spawnOpts, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`${cmd} ${args.join(' ')} exited ${code}\n${err}\n${out}`));
      else resolve(out);
    });
    if (opts.input) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

function waitForPort(port, host = '127.0.0.1', timeoutMs = 30000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect(port, host);
      socket.once('connect', () => {
        socket.end();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) reject(new Error(`timed out waiting for ${host}:${port}`));
        else setTimeout(attempt, 150);
      });
    };
    attempt();
  });
}

async function ensureClusterRoles() {
  const sql = `
DO $$ BEGIN CREATE ROLE anon NOLOGIN NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE USER supabase_admin WITH SUPERUSER CREATEDB CREATEROLE REPLICATION BYPASSRLS PASSWORD '${DB_PASSWORD}'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE USER authenticator NOINHERIT LOGIN PASSWORD '${DB_PASSWORD}'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER USER authenticator WITH PASSWORD '${DB_PASSWORD}';
ALTER ROLE service_role WITH BYPASSRLS;
`;
  await run('sudo', ['-u', 'postgres', 'psql', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], { input: sql });
}

async function resetDatabase() {
  await ensureClusterRoles();
  await run('sudo', ['-u', 'postgres', 'psql', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DB} WITH (FORCE);`]);
  await run('sudo', ['-u', 'postgres', 'psql', '-d', 'postgres', '-c', `CREATE DATABASE ${DB} OWNER supabase_admin;`]);
  await psqlFile('/tmp/onboarding-authz-bootstrap.sql');
  for (const file of [
    `${ROOT}/backend/supabase/migrations/000001_initial_schema.sql`,
    `${ROOT}/backend/supabase/migrations/000002_user_profile.sql`,
    `${ROOT}/backend/supabase/migrations/000003_message_rls.sql`,
    `${ROOT}/backend/supabase/migrations/000004_challenge_system_tables.sql`,
  ]) {
    await psql(`SET ROLE supabase_admin;\n\\i ${file}\n`);
  }
  // 000005 adds the topic check the handler's inserts rely on. Its final
  // COMMENT names a column this migration never creates, so stop before that.
  const fifth = fs.readFileSync(`${ROOT}/backend/supabase/migrations/000005_challenge_system_updates.sql`, 'utf8');
  const applicable = fifth.split('COMMENT ON COLUMN public.challenges.difficulty_level')[0];
  fs.writeFileSync('/tmp/onboarding-authz-000005.sql', applicable);
  await psqlFile('/tmp/onboarding-authz-000005.sql');
  // The handler records every model attempt in model_calls before the provider.
  await psql(`SET ROLE supabase_admin;\n\\i ${ROOT}/backend/supabase/migrations/000007_model_calls.sql\n`);
}

function seedSql() {
  return `
DELETE FROM public.messages;
DELETE FROM public.conversations;
DELETE FROM public.user_profile;
DELETE FROM public.user_info;
DELETE FROM auth.users;
INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('${VICTIM_ID}', 'victim@example.test', '{}'),
  ('${ATTACKER_ID}', 'attacker@example.test', '{}'),
  ('${FRESH_ID}', 'fresh@example.test', '{}');
INSERT INTO public.user_info (id, email, user_type) VALUES
  ('${VICTIM_ID}', 'victim@example.test', 'student'),
  ('${ATTACKER_ID}', 'attacker@example.test', 'student'),
  ('${FRESH_ID}', 'fresh@example.test', 'student');
INSERT INTO public.user_profile (user_id, profile_summary) VALUES
  ('${VICTIM_ID}', 'victim profile summary');
INSERT INTO public.conversations (conversation_id, user_id, topic_type) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '${VICTIM_ID}', 'onboard');
INSERT INTO public.messages (conversation_id, user_id, sender_type, message_type, topic, message, is_draft) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '${VICTIM_ID}', 'ai', 'onboard_interests', 'onboarding', 'What subject do you like?', true),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '${VICTIM_ID}', 'student', 'onboard_interests', 'onboarding', '${VICTIM_SECRET}', true);
`;
}

function writeBootstrapSql() {
  fs.writeFileSync(
    '/tmp/onboarding-authz-bootstrap.sql',
    `
GRANT anon TO authenticator;
GRANT authenticated TO authenticator;
GRANT service_role TO authenticator;
GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role, authenticator;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON FUNCTIONS TO postgres, anon, authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION supabase_admin;
CREATE TABLE auth.users (
  instance_id uuid NULL,
  id uuid NOT NULL UNIQUE,
  aud varchar(255) NULL,
  role varchar(255) NULL,
  email varchar(255) NULL UNIQUE,
  encrypted_password varchar(255) NULL,
  confirmed_at timestamptz NULL,
  invited_at timestamptz NULL,
  confirmation_token varchar(255) NULL,
  confirmation_sent_at timestamptz NULL,
  recovery_token varchar(255) NULL,
  recovery_sent_at timestamptz NULL,
  email_change_token varchar(255) NULL,
  email_change varchar(255) NULL,
  email_change_sent_at timestamptz NULL,
  last_sign_in_at timestamptz NULL,
  raw_app_meta_data jsonb NULL,
  raw_user_meta_data jsonb NULL,
  is_super_admin bool NULL,
  created_at timestamptz NULL,
  updated_at timestamptz NULL,
  CONSTRAINT users_pkey PRIMARY KEY (id)
);
CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;
CREATE OR REPLACE FUNCTION auth.role()
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
  )::text
$$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

SET ROLE supabase_admin;
CREATE OR REPLACE FUNCTION public.has_role(role_name text)
RETURNS BOOLEAN AS $$
BEGIN
  RETURN (SELECT EXISTS (
    SELECT 1 FROM auth.users
    WHERE id = auth.uid()
    AND raw_user_meta_data->>'role' = role_name
  ));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;
RESET ROLE;
`,
  );
}

function startPostgrest() {
  fs.writeFileSync(
    '/tmp/onboarding-authz-postgrest.conf',
    `
db-uri = "postgres://authenticator:${DB_PASSWORD}@127.0.0.1:5432/${DB}"
db-schemas = "public"
db-anon-role = "anon"
db-extra-search-path = "public"
jwt-secret = "${JWT_SECRET}"
server-host = "127.0.0.1"
server-port = ${PGRST_PORT}
`,
  );
  const child = spawn('/tmp/postgrest/postgrest', ['/tmp/onboarding-authz-postgrest.conf'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let log = '';
  child.stderr.on('data', (chunk) => {
    log += chunk;
  });
  child.stdout.on('data', (chunk) => {
    log += chunk;
  });
  child.on('exit', (code) => {
    if (code && code !== 0 && !child.killed) {
      console.error(log);
    }
  });
  return child;
}

function proxyToPostgrest(req, res) {
  const path = req.url.replace(/^\/rest\/v1/, '') || '/';
  const headers = { ...req.headers, host: `127.0.0.1:${PGRST_PORT}` };
  const upstream = http.request(
    { hostname: '127.0.0.1', port: PGRST_PORT, method: req.method, path, headers },
    (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', (err) => {
    res.writeHead(502);
    res.end(err.message);
  });
  req.pipe(upstream);
}

function startGateway() {
  gatewayServer = http.createServer((req, res) => {
    if (req.url.startsWith('/rest/v1')) {
      proxyToPostgrest(req, res);
      return;
    }
    if (req.method === 'GET' && req.url.split('?')[0] === '/auth/v1/user') {
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      const claims = token ? verifyJwt(token) : null;
      if (!claims || claims.role !== 'authenticated' || !claims.sub) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'invalid user token', code: 401 }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: claims.sub,
          aud: claims.aud || 'authenticated',
          role: 'authenticated',
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  gatewayServer.listen(GATEWAY_PORT, '127.0.0.1');
  return once(gatewayServer, 'listening');
}

function recordHf(req, body) {
  fs.appendFileSync(
    HF_LOG,
    `${JSON.stringify({ method: req.method, host: req.headers.host, url: req.url, body: body.toString('utf8') })}\n`,
  );
}

function startModelStandIn() {
  const key = fs.readFileSync('/tmp/onboarding-authz-key.pem');
  const cert = fs.readFileSync('/tmp/onboarding-authz-cert.pem');
  tlsServer = https.createServer({ key, cert }, (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      recordHf(req, body);
      const host = req.headers.host || '';
      if (host.startsWith('huggingface.co') && req.url.startsWith('/api/models/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            inferenceProviderMapping: {
              'hf-inference': {
                providerId: 'stub-model',
                status: 'live',
                task: 'conversational',
              },
            },
          }),
        );
        return;
      }
      // The handler stores the model text in messages.message, which the schema
      // limits to 250 characters. A real max_tokens=50 reply fits. Echo only the
      // user turns, and only enough to show whether the prior answer was present.
      let reply = 'stub-model-reply';
      try {
        const parsed = JSON.parse(body.toString('utf8') || '{}');
        const userText = (parsed.messages || [])
          .filter((message) => message.role === 'user')
          .map((message) => message.content)
          .join(' ');
        if (userText.includes('victim-secret-prior-answer-science')) {
          reply = 'repeat victim-secret-prior-answer-science';
        } else if (userText) {
          reply = userText.slice(0, 180);
        }
      } catch {
        reply = 'stub-model-reply';
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    });
  });
  tlsServer.listen(443, '0.0.0.0');
  return once(tlsServer, 'listening');
}

async function installHosts() {
  const block = `${HOSTS_MARKER_BEGIN}\n127.0.0.1 huggingface.co router.huggingface.co\n${HOSTS_MARKER_END}\n`;
  await run('sudo', [
    'python3',
    '-c',
    'import pathlib,sys; p=pathlib.Path("/etc/hosts"); t=p.read_text(); b=sys.stdin.read();\n'
      + 'p.write_text(t if b.splitlines()[0] in t else t + b)',
  ], { input: block });
}

async function removeHosts() {
  await run('sudo', [
    'python3',
    '-c',
    `import pathlib,re
p=pathlib.Path('/etc/hosts')
t=p.read_text()
p.write_text(re.sub(r'${HOSTS_MARKER_BEGIN}[\\s\\S]*?${HOSTS_MARKER_END}\\n?', '', t))
`,
  ]);
}

function startFunction() {
  const child = spawn(
    '/home/ubuntu/.deno/bin/deno',
    [
      'run',
      '--allow-net',
      '--allow-env',
      '--allow-read',
      '--unsafely-ignore-certificate-errors=huggingface.co,router.huggingface.co',
      '--config',
      'deno.json',
      'index.ts',
    ],
    {
      cwd: FN_DIR,
      env: {
        ...process.env,
        SUPABASE_URL: `http://127.0.0.1:${GATEWAY_PORT}`,
        SUPABASE_SERVICE_ROLE_KEY: serviceRoleJwt,
        HF_API_KEY,
        ONBOARD_HF_MODEL: MODEL_ID,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  child.stdout.on('data', (chunk) => process.stdout.write(`[fn] ${chunk}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[fn] ${chunk}`));
  return child;
}

function hfCalls() {
  if (!fs.existsSync(HF_LOG)) return [];
  return fs
    .readFileSync(HF_LOG, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function chatCalls() {
  return hfCalls().filter((call) => call.method === 'POST' && call.url.includes('/chat/completions'));
}

async function postOnboarding(authorization, body) {
  const response = await fetch(`http://127.0.0.1:${FN_PORT}/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authorization}`,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, text };
}

async function messageRows() {
  const raw = await psql(
    `SELECT user_id::text || '|' || sender_type || '|' || message FROM public.messages ORDER BY message_id;`,
  );
  return raw ? raw.split('\n').filter(Boolean) : [];
}

async function conversationOwners() {
  const raw = await psql(`SELECT user_id::text FROM public.conversations ORDER BY user_id;`);
  return raw ? raw.split('\n').filter(Boolean) : [];
}

async function testAnonCallerCannotUseAnotherAccount() {
  await psql(seedSql());
  fs.writeFileSync(HF_LOG, '');
  const before = await messageRows();
  const result = await postOnboarding(anonJwt, { user_id: VICTIM_ID, response: ATTACKER_TEXT });
  const after = await messageRows();
  const chats = chatCalls();
  const sentSecret = chats.some((call) => call.body.includes(VICTIM_SECRET));
  const forgedOnVictim = after.some((row) => row.startsWith(`${VICTIM_ID}|student|${ATTACKER_TEXT}`));
  assert.ok(
    result.status === 401 || result.status === 403,
    `anon caller should be rejected, got ${result.status} ${result.text}`,
  );
  assert.deepEqual(after, before, `anon caller changed messages:\n${after.join('\n')}`);
  assert.equal(sentSecret, false, `model request included the other student's answer:\n${chats.map((c) => c.body).join('\n')}`);
  assert.equal(forgedOnVictim, false, 'forged student row was stored on the victim');
  assert.equal(result.text.includes(VICTIM_SECRET), false, `response disclosed the prior answer: ${result.text}`);
}

async function testUserTokenActsOnlyOnItsSubject() {
  await psql(seedSql());
  fs.writeFileSync(HF_LOG, '');
  const result = await postOnboarding(attackerJwt, { user_id: VICTIM_ID, response: ATTACKER_TEXT });
  const after = await messageRows();
  const chats = chatCalls();
  const sentSecret = chats.some((call) => call.body.includes(VICTIM_SECRET));
  const forgedOnVictim = after.some((row) => row.includes(`${VICTIM_ID}|`) && row.endsWith(`|${ATTACKER_TEXT}`));
  const storedForSubject = after.some((row) => row.startsWith(`${ATTACKER_ID}|student|${ATTACKER_TEXT}`));
  assert.equal(result.status, 200, `token subject should be able to onboard, got ${result.status} ${result.text}`);
  assert.equal(sentSecret, false, `model request included another student's answer:\n${chats.map((c) => c.body).join('\n')}`);
  assert.equal(forgedOnVictim, false, `body user id was written:\n${after.join('\n')}`);
  assert.equal(storedForSubject, true, `message was not stored for the token subject:\n${after.join('\n')}`);
  assert.equal(result.text.includes(VICTIM_SECRET), false, `response disclosed the other student's answer: ${result.text}`);
  const victimStillThere = after.some((row) => row.startsWith(`${VICTIM_ID}|student|${VICTIM_SECRET}`));
  assert.equal(victimStillThere, true, 'victim transcript was removed');
}

async function testAnonCallerCannotOpenAnotherAccount() {
  await psql(seedSql());
  fs.writeFileSync(HF_LOG, '');
  const result = await postOnboarding(anonJwt, { user_id: FRESH_ID });
  const owners = await conversationOwners();
  const chats = chatCalls();
  assert.ok(result.status === 401 || result.status === 403, `opening chat should be rejected, got ${result.status} ${result.text}`);
  assert.equal(owners.includes(FRESH_ID), false, `conversation was created for ${FRESH_ID}: ${owners.join(',')}`);
  const freshMessages = (await messageRows()).filter((row) => row.startsWith(FRESH_ID));
  assert.deepEqual(freshMessages, [], `messages were written for ${FRESH_ID}`);
  assert.equal(chats.length, 0, `model was called for another account:\n${chats.map((c) => c.body).join('\n')}`);
}

async function testAttackerTokenCannotOpenAnotherAccount() {
  await psql(seedSql());
  fs.writeFileSync(HF_LOG, '');
  const result = await postOnboarding(attackerJwt, { user_id: FRESH_ID });
  const owners = await conversationOwners();
  const rows = await messageRows();
  assert.equal(owners.includes(FRESH_ID), false, `fresh account gained a conversation: ${owners.join(',')}`);
  assert.equal(
    rows.some((row) => row.startsWith(FRESH_ID)),
    false,
    `fresh account gained messages:\n${rows.join('\n')}`,
  );
  if (result.status === 200) {
    assert.equal(owners.includes(ATTACKER_ID), true, 'successful call did not open the token subject conversation');
    assert.equal(
      rows.some((row) => row.startsWith(ATTACKER_ID)),
      true,
      'successful call did not store the model turn for the token subject',
    );
  } else {
    assert.ok(result.status === 401 || result.status === 403, `unexpected status ${result.status} ${result.text}`);
  }
}

async function main() {
  writeBootstrapSql();
  await resetDatabase();
  await psql(seedSql());
  startPostgrest();
  await waitForPort(PGRST_PORT);
  await startGateway();
  const probe = await fetch(`http://127.0.0.1:${GATEWAY_PORT}/rest/v1/user_info?select=id`, {
    headers: { authorization: `Bearer ${anonJwt}`, apikey: anonJwt },
  });
  const probeBody = await probe.text();
  if (!probe.ok) {
    throw new Error(`database API rejected the anon key (${probe.status}): ${probeBody}`);
  }
  startFunction();
  await waitForPort(FN_PORT, '127.0.0.1', 60000);
  await run('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-keyout',
    '/tmp/onboarding-authz-key.pem',
    '-out',
    '/tmp/onboarding-authz-cert.pem',
    '-days',
    '1',
    '-nodes',
    '-subj',
    '/CN=router.huggingface.co',
    '-addext',
    'subjectAltName=DNS:router.huggingface.co,DNS:huggingface.co',
  ]);
  await installHosts();
  await startModelStandIn();
  const tests = [
    testAnonCallerCannotUseAnotherAccount,
    testUserTokenActsOnlyOnItsSubject,
    testAnonCallerCannotOpenAnotherAccount,
    testAttackerTokenCannotOpenAnotherAccount,
  ];
  const failures = [];
  try {
    for (const test of tests) {
      try {
        await test();
        console.log(`passed ${test.name}`);
      } catch (err) {
        failures.push(`${test.name}: ${err.message}`);
        console.error(`failed ${test.name}: ${err.message}`);
      }
    }
    if (failures.length) {
      throw new Error(failures.join('\n'));
    }
    console.log('all authorization tests passed');
  } finally {
    await removeHosts();
  }
}

async function shutdown() {
  if (tlsServer) tlsServer.close();
  if (gatewayServer) gatewayServer.close();
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
}

main()
  .then(async () => {
    await shutdown();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error(err);
    await shutdown();
    await removeHosts().catch((cleanupErr) => console.error(cleanupErr));
    process.exit(1);
  });
