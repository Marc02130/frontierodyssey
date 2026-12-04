-- user_profile: Stores user profile summary
CREATE TABLE public.user_profile (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, 
  profile_summary TEXT NOT NULL,
  is_draft BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_user_profile_is_draft ON public.user_profile(is_draft);

-- user_profile: Students can view/insert/update/delete only their own summary
ALTER TABLE public.user_profile ENABLE ROW LEVEL SECURITY;
CREATE POLICY user_profile_select ON public.user_profile FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY user_profile_insert ON public.user_profile FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY user_profile_update ON public.user_profile FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY user_profile_delete ON public.user_profile FOR DELETE TO authenticated USING (user_id = auth.uid());
