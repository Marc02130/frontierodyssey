-- model_calls: one row per attempted call to a paid model provider, written by
-- edge functions before the provider is called. Every function instance counts
-- the same rows, so the hourly cap holds across instances.
CREATE TABLE public.model_calls (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  function_name VARCHAR(50) NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_model_calls_user_function_created
  ON public.model_calls (user_id, function_name, created_at DESC);

-- No policies: only the service role reads or writes usage, so users cannot
-- delete rows to reset their count.
ALTER TABLE public.model_calls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.model_calls FROM anon, authenticated;
