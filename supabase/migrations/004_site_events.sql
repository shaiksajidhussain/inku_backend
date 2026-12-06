-- Daily counters for the websites: page views and download clicks, per app. Counts only: no IP,
-- user id, cookie or any other identifier is stored. Written and read by the API with the service
-- key; clients get no access (RLS on, no policies, privileges revoked).
create table if not exists public.site_events_daily (
  day   date   not null,
  app   text   not null check (app in ('inku', 'velora')),
  event text   not null check (event in ('view', 'download_ios', 'download_android')),
  count bigint not null default 0,
  primary key (day, app, event)
);
alter table public.site_events_daily enable row level security;
revoke all on public.site_events_daily from anon, authenticated;

-- One atomic increment for today (UTC).
create or replace function public.track_event(p_app text, p_event text) returns void
language sql security definer set search_path = public as $$
  insert into public.site_events_daily (day, app, event, count)
  values ((now() at time zone 'utc')::date, p_app, p_event, 1)
  on conflict (day, app, event) do update set count = public.site_events_daily.count + 1;
$$;
revoke all on function public.track_event(text, text) from public, anon, authenticated;
grant execute on function public.track_event(text, text) to service_role;
