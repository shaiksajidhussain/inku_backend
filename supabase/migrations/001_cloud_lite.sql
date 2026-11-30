-- INKU Cloud Lite: one generic, user-owned sync table + idempotency log. Identity is auth.users (no profiles table, no passwords stored here).
-- kind: library | progress | read | history | bookmark | category   key: stable client id (e.g. "<sourceId>|<mangaId>", "<mangaId>|<chapterKey>")
-- Run once in the Supabase SQL editor after review.

create sequence if not exists public.sync_rev_seq;

create table if not exists public.sync_records (
  user_id    uuid   not null references auth.users(id) on delete cascade,
  kind       text   not null check (kind in ('library','progress','read','history','bookmark','category')),
  key        text   not null check (char_length(key) between 1 and 300),
  data       jsonb  not null default '{}'::jsonb check (pg_column_size(data) < 65536),
  deleted    boolean not null default false,                   -- tombstone: stops deleted items reappearing from older devices
  rev        bigint not null default nextval('public.sync_rev_seq'),   -- server-issued cursor
  updated_at timestamptz not null default now(),
  primary key (user_id, kind, key)
);
create index if not exists sync_records_user_rev on public.sync_records (user_id, rev);

create table if not exists public.sync_mutations (               -- idempotency: a replayed mutation id is ignored
  user_id uuid not null references auth.users(id) on delete cascade,
  id      text not null check (char_length(id) between 8 and 64),
  at      timestamptz not null default now(),
  primary key (user_id, id)
);

alter table public.sync_records   enable row level security;
alter table public.sync_mutations enable row level security;
create policy sync_records_own   on public.sync_records   for all using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy sync_mutations_own on public.sync_mutations for all using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Atomic batch push, runs as the caller (RLS applies). Returns {applied, duplicate, conflicts}.
-- A mutation carrying baseRev older than the stored rev is NOT applied; the current server record is returned so the client can resolve and resend with a new id.
create or replace function public.sync_push(mutations jsonb) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare
  m jsonb; cur public.sync_records; uid uuid := auth.uid();
  applied text[] := '{}'; dup text[] := '{}'; conflicts jsonb := '[]'::jsonb;
begin
  if uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if jsonb_array_length(mutations) > 200 then raise exception 'too many mutations'; end if;
  for m in select * from jsonb_array_elements(mutations) loop
    insert into public.sync_mutations (user_id, id) values (uid, m->>'id') on conflict do nothing;
    if not found then dup := dup || (m->>'id'); continue; end if;
    select * into cur from public.sync_records where user_id = uid and kind = m->>'kind' and key = m->>'key' for update;
    if found and (m->>'baseRev') is not null and (m->>'baseRev')::bigint < cur.rev then
      conflicts := conflicts || jsonb_build_object('id', m->>'id', 'kind', cur.kind, 'key', cur.key, 'rev', cur.rev, 'deleted', cur.deleted, 'data', cur.data);
      continue;
    end if;
    insert into public.sync_records (user_id, kind, key, data, deleted)
      values (uid, m->>'kind', m->>'key', case when m->>'op' = 'delete' then '{}'::jsonb else coalesce(m->'data', '{}'::jsonb) end, m->>'op' = 'delete')
    on conflict (user_id, kind, key) do update
      set data = excluded.data, deleted = excluded.deleted, rev = nextval('public.sync_rev_seq'), updated_at = now();
    applied := applied || (m->>'id');
  end loop;
  return jsonb_build_object('applied', to_jsonb(applied), 'duplicate', to_jsonb(dup), 'conflicts', conflicts);
end $$;
