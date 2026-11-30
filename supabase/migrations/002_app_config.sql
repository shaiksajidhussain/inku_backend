-- Key/value config the API reads and writes with the service key (download links shown on the website and in the apps).
-- No client access: RLS on, no policies, privileges revoked. Only the backend (secret key) touches it.
create table if not exists public.app_config (
  key        text primary key check (char_length(key) between 1 and 60),
  value      jsonb not null default '{}'::jsonb check (pg_column_size(value) < 16384),
  updated_at timestamptz not null default now()
);
alter table public.app_config enable row level security;
revoke all on public.app_config from anon, authenticated;
