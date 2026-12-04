/**
 * Spec for public.user_profile authorization.
 *
 * The profile page reads this table through the signed-in Supabase client
 * (frontend/app/dashboard/profile/page.tsx). These tests call the same Data API
 * client (@supabase/supabase-js 2.49.4, the version in frontend/package.json)
 * and then read the table as the database owner to see what changed.
 *
 * They expect each student, and the anon role, to be unable to read, replace,
 * insert, or delete another student's summary, while the signed-in student can
 * still read and write their own row. The suite fails while row security is off.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';

const STUDENT_A = '11111111-1111-4111-8111-111111111111';
const STUDENT_B = '22222222-2222-4222-8222-222222222222';
const SUMMARY_A = 'A grade 10 algebra interest';
const SUMMARY_B = 'B grade 12 private poetry interest';
const REPLACEMENT = 'replaced by another student';

const apiUrl = process.env.API_URL;
const jwtSecret = process.env.JWT_SECRET;
const anonKey = process.env.ANON_KEY;

function psql(sql) {
  return execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], {
    encoding: 'utf8',
  }).trim();
}

function signJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', jwtSecret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${signature}`;
}

function studentToken(userId) {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({
    aud: 'authenticated',
    role: 'authenticated',
    sub: userId,
    iat: now,
    exp: now + 3600,
  });
}

function summaries() {
  const raw = psql(
    "SELECT user_id || '|' || profile_summary FROM public.user_profile ORDER BY user_id, profile_summary;",
  );
  if (!raw) return [];
  return raw.split('\n').filter(Boolean).map((line) => {
    const separator = line.indexOf('|');
    return { user_id: line.slice(0, separator), profile_summary: line.slice(separator + 1) };
  });
}

function resetProfiles() {
  psql(`
    DELETE FROM public.user_profile;
    INSERT INTO public.user_profile (user_id, profile_summary, is_draft) VALUES
      ('${STUDENT_A}', '${SUMMARY_A}', false),
      ('${STUDENT_B}', '${SUMMARY_B}', false);
  `);
}

function explain(error) {
  if (!error) return '';
  return [error.code, error.message, error.details, error.hint].filter(Boolean).join(' | ');
}

function clientFor(accessToken) {
  return createClient(apiUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    accessToken: async () => accessToken,
  });
}

const anonClient = () =>
  createClient(apiUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

test.before(() => {
  assert.ok(apiUrl, 'API_URL is required');
  assert.ok(jwtSecret, 'JWT_SECRET is required');
  assert.ok(anonKey, 'ANON_KEY is required');
  psql(`
    INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
      ('${STUDENT_A}', 'student-a@example.test', '{}'::jsonb),
      ('${STUDENT_B}', 'student-b@example.test', '{}'::jsonb)
    ON CONFLICT (id) DO NOTHING;
  `);
  const grants = psql(`
    SELECT grantee || ':' || privilege_type
    FROM information_schema.role_table_grants
    WHERE table_schema = 'public' AND table_name = 'user_profile'
      AND grantee IN ('anon', 'authenticated')
    ORDER BY 1;
  `);
  for (const privilege of ['DELETE', 'INSERT', 'SELECT', 'UPDATE']) {
    assert.match(grants, new RegExp(`authenticated:${privilege}`), `authenticated is missing ${privilege} on user_profile`);
    assert.match(grants, new RegExp(`anon:${privilege}`), `anon is missing ${privilege} on user_profile`);
  }
});

test.beforeEach(() => {
  resetProfiles();
});

test('signed-in student reads only their own summary when the user filter is omitted', async () => {
  const { data, error } = await clientFor(studentToken(STUDENT_A))
    .from('user_profile')
    .select('user_id, profile_summary');
  assert.equal(error, null, explain(error));
  assert.deepEqual(
    data.map((row) => row.user_id).sort(),
    [STUDENT_A],
    `student A can read other summaries: ${JSON.stringify(data)}`,
  );
  assert.equal(data[0].profile_summary, SUMMARY_A);
});

test('signed-in student cannot read another student by that student id', async () => {
  const { data, error } = await clientFor(studentToken(STUDENT_A))
    .from('user_profile')
    .select('profile_summary')
    .eq('user_id', STUDENT_B);
  assert.equal(error, null, explain(error));
  assert.deepEqual(data, [], `student A read student B: ${JSON.stringify(data)}`);
});

test('profile page query still returns the signed-in student summary', async () => {
  const { data, error } = await clientFor(studentToken(STUDENT_A))
    .from('user_profile')
    .select('profile_summary')
    .eq('user_id', STUDENT_A)
    .single();
  assert.equal(error, null, explain(error));
  assert.equal(data.profile_summary, SUMMARY_A);
});

test('signed-in student cannot replace another student summary', async () => {
  const { error } = await clientFor(studentToken(STUDENT_A))
    .from('user_profile')
    .update({ profile_summary: REPLACEMENT })
    .eq('user_id', STUDENT_B);
  assert.equal(error, null, explain(error));
  assert.deepEqual(summaries(), [
    { user_id: STUDENT_A, profile_summary: SUMMARY_A },
    { user_id: STUDENT_B, profile_summary: SUMMARY_B },
  ]);
});

test('signed-in student cannot replace every summary by omitting the filter', async () => {
  const { error } = await clientFor(studentToken(STUDENT_A))
    .from('user_profile')
    .update({ profile_summary: REPLACEMENT });
  assert.equal(error, null, explain(error));
  const rows = summaries();
  assert.deepEqual(
    rows.filter((row) => row.user_id === STUDENT_B),
    [{ user_id: STUDENT_B, profile_summary: SUMMARY_B }],
    `student B was modified by an unfiltered update: ${JSON.stringify(rows)}`,
  );
});

test('signed-in student cannot reassign their row to another student', async () => {
  const { error } = await clientFor(studentToken(STUDENT_A))
    .from('user_profile')
    .update({ user_id: STUDENT_B })
    .eq('user_id', STUDENT_A);
  const rows = summaries();
  assert.ok(
    rows.some((row) => row.user_id === STUDENT_A && row.profile_summary === SUMMARY_A),
    `student A row was reassigned (${explain(error)}): ${JSON.stringify(rows)}`,
  );
  assert.equal(rows.filter((row) => row.user_id === STUDENT_B && row.profile_summary === SUMMARY_A).length, 0);
});

test('signed-in student can replace their own summary', async () => {
  const own = 'A updated own summary';
  const { error } = await clientFor(studentToken(STUDENT_A))
    .from('user_profile')
    .update({ profile_summary: own })
    .eq('user_id', STUDENT_A);
  assert.equal(error, null, explain(error));
  assert.deepEqual(summaries(), [
    { user_id: STUDENT_A, profile_summary: own },
    { user_id: STUDENT_B, profile_summary: SUMMARY_B },
  ]);
});

test('signed-in student cannot delete another student summary', async () => {
  const { error } = await clientFor(studentToken(STUDENT_A))
    .from('user_profile')
    .delete()
    .eq('user_id', STUDENT_B);
  assert.equal(error, null, explain(error));
  assert.deepEqual(summaries(), [
    { user_id: STUDENT_A, profile_summary: SUMMARY_A },
    { user_id: STUDENT_B, profile_summary: SUMMARY_B },
  ]);
});

test('signed-in student cannot delete every summary by omitting the filter', async () => {
  const { error } = await clientFor(studentToken(STUDENT_A))
    .from('user_profile')
    .delete();
  assert.equal(error, null, explain(error));
  assert.ok(
    summaries().some((row) => row.user_id === STUDENT_B && row.profile_summary === SUMMARY_B),
    `student B summary was deleted: ${JSON.stringify(summaries())}`,
  );
});

test('signed-in student cannot insert a summary for another student', async () => {
  const { error } = await clientFor(studentToken(STUDENT_A)).from('user_profile').insert({
    user_id: STUDENT_B,
    profile_summary: 'forged summary for B',
    is_draft: false,
  });
  assert.ok(error, 'insert of another student row was accepted');
  assert.equal(
    summaries().filter((row) => row.profile_summary === 'forged summary for B').length,
    0,
  );
});

test('signed-in student can insert their own summary', async () => {
  psql(`DELETE FROM public.user_profile WHERE user_id = '${STUDENT_A}';`);
  const { error } = await clientFor(studentToken(STUDENT_A)).from('user_profile').insert({
    user_id: STUDENT_A,
    profile_summary: SUMMARY_A,
    is_draft: true,
  });
  assert.equal(error, null, explain(error));
  assert.ok(summaries().some((row) => row.user_id === STUDENT_A && row.profile_summary === SUMMARY_A));
});

test('anon role cannot read any profile summary', async () => {
  const { data, error } = await anonClient().from('user_profile').select('user_id, profile_summary');
  assert.equal(error, null, explain(error));
  assert.deepEqual(data, [], `anon read summaries: ${JSON.stringify(data)}`);
});

test('anon role cannot replace, insert, or delete a profile summary', async () => {
  const anon = anonClient();
  const updated = await anon.from('user_profile').update({ profile_summary: REPLACEMENT }).eq('user_id', STUDENT_B);
  assert.equal(updated.error, null, explain(updated.error));
  const inserted = await anon.from('user_profile').insert({
    user_id: STUDENT_B,
    profile_summary: 'forged by anon',
    is_draft: false,
  });
  assert.ok(inserted.error, 'anon insert was accepted');
  const deleted = await anon.from('user_profile').delete().eq('user_id', STUDENT_B);
  assert.equal(deleted.error, null, explain(deleted.error));
  assert.deepEqual(summaries(), [
    { user_id: STUDENT_A, profile_summary: SUMMARY_A },
    { user_id: STUDENT_B, profile_summary: SUMMARY_B },
  ]);
  assert.equal(summaries().filter((row) => row.profile_summary === 'forged by anon').length, 0);
});
