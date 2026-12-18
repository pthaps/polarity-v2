-- Polarity hardening: close public read/write access to analyses + feedback.
--
-- ORDER MATTERS. Do these steps in this order or /api/traction and /api/feedback will start failing:
--   1. In Supabase → Project Settings → API, copy the `service_role` key.
--   2. Set it as SUPABASE_KEY in your server env (Vercel → Settings → Environment Variables) and redeploy.
--      The service role key bypasses RLS and must NEVER be exposed to the browser (no NEXT_PUBLIC_ prefix).
--   3. Only then run this file in the Supabase SQL Editor.
--
-- After this, the anon key can no longer read or write these tables; only the server (service role) can.

drop policy if exists "Allow anonymous insert" on analyses;
drop policy if exists "Allow anonymous select" on analyses;
drop policy if exists "Allow anonymous insert feedback" on feedback;
drop policy if exists "Allow anonymous select feedback" on feedback;

-- RLS stays enabled with no policies, i.e. deny-by-default for anon/authenticated roles.
alter table analyses enable row level security;
alter table feedback enable row level security;
