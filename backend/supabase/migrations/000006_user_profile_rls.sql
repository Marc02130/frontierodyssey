-- Enforces row level security on public.user_profile for databases where
-- 000002_user_profile.sql was applied before it enabled RLS.
-- Safe to re-run: policies are dropped and recreated with the same definitions.

ALTER TABLE public.user_profile ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_profile_select ON public.user_profile;
DROP POLICY IF EXISTS user_profile_insert ON public.user_profile;
DROP POLICY IF EXISTS user_profile_update ON public.user_profile;
DROP POLICY IF EXISTS user_profile_delete ON public.user_profile;

CREATE POLICY user_profile_select ON public.user_profile FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY user_profile_insert ON public.user_profile FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY user_profile_update ON public.user_profile FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY user_profile_delete ON public.user_profile FOR DELETE TO authenticated USING (user_id = auth.uid());
