-- Platform setup the FrontierOdyssey migrations run on top of.
-- Transcribed from the Supabase versions pinned by the self-hosted stack
-- current with this commit (supabase/supabase docker-compose.yml at
-- 0a40e0e5e59043549877ab393e34f7ebe5f5a8e1, 2025-04-25):
--   supabase/postgres 15.8.1.060
--     migrations/db/init-scripts/00000000000000-initial-schema.sql
--     migrations/db/init-scripts/00000000000001-auth-schema.sql
--   supabase/auth v2.171.0
--     migrations/20211202183645_update_auth_uid.up.sql
--       (replaces auth.uid; namespace default is auth, internal/conf/configuration.go)
--     migrations/20240612123726_enable_rls_update_grants.up.sql
--       (enables row security on auth.users)
-- Only the statements that decide Data API access to public tables are included.

CREATE ROLE supabase_admin NOINHERIT CREATEROLE CREATEDB LOGIN SUPERUSER REPLICATION BYPASSRLS;

CREATE ROLE anon NOLOGIN NOINHERIT;
CREATE ROLE authenticated NOLOGIN NOINHERIT;
CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;

CREATE USER authenticator NOINHERIT;
GRANT anon TO authenticator;
GRANT authenticated TO authenticator;
GRANT service_role TO authenticator;
GRANT supabase_admin TO authenticator;

GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres, anon, authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO postgres, anon, authenticated, service_role;

ALTER ROLE postgres SET search_path TO public, extensions;
ALTER ROLE authenticator SET search_path TO public, extensions;
ALTER ROLE anon SET search_path TO public, extensions;
ALTER ROLE authenticated SET search_path TO public, extensions;

ALTER ROLE anon SET statement_timeout = '3s';
ALTER ROLE authenticated SET statement_timeout = '8s';

CREATE SCHEMA IF NOT EXISTS auth;

CREATE TABLE auth.users (
  id uuid NOT NULL UNIQUE,
  email varchar(255) UNIQUE,
  raw_user_meta_data jsonb,
  CONSTRAINT users_pkey PRIMARY KEY (id)
);

-- Final auth.uid after GoTrue's update_auth_uid migration. PostgREST 12.2.11
-- stores the verified token only in request.jwt.claims (src/PostgREST/Query.hs).
CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT nullif(
    coalesce(
      current_setting('request.jwt.claim.sub', true),
      (current_setting('request.jwt.claims', true)::jsonb ->> 'sub')
    ),
    ''
  )::uuid
$$;

GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

ALTER TABLE auth.users ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON auth.users TO postgres WITH GRANT OPTION;
