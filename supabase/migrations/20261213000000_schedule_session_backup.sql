-- Back up live sessions every 2 minutes.
--
-- A live session's check-ins exist only in Redis until the preceptor presses
-- Stop. This job calls the `api` edge function's `internal/checkpoint` route,
-- which copies each live session's attendee set into `session_checkpoints`
-- when it has grown, puts back any session Redis lost, and finalizes sessions
-- abandoned past the buffer TTL. Worst case after a Redis loss: ~2 minutes of
-- check-ins. Cost: one row write per *changed* session per tick — never
-- per attendee — so `meditation_sessions` still gets exactly one write per
-- session.
--
-- The job reads three values from Supabase Vault, so no URL/key/secret lives
-- in this (public) repo. Create them once per project, e.g.:
--   select vault.create_secret('https://<ref>.supabase.co', 'project_url');
--   select vault.create_secret('<anon key>',                'anon_key');
--   select vault.create_secret('<same as CRON_SECRET>',     'cron_secret');
-- and set the matching function secret: `supabase secrets set CRON_SECRET=...`.
-- Until both exist the job's call is simply rejected (the route fails closed).

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- The sweep lists backups least-recently-saved first.
create index if not exists session_checkpoints_updated_at_idx
  on session_checkpoints (updated_at);

-- Idempotent (re)scheduling so re-running this migration is safe.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'checkpoint-live-sessions') then
    perform cron.unschedule('checkpoint-live-sessions');
  end if;
end $$;

select cron.schedule(
  'checkpoint-live-sessions',
  '*/2 * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets
            where name = 'project_url') || '/functions/v1/api/internal/checkpoint',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      -- The gateway's verify_jwt needs a valid JWT; the anon key is public.
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets
                                     where name = 'anon_key'),
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets
                        where name = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
