-- INKU Cloud Lite — two user-owned tables (+ one per-user revision head). Identity is auth.users; no passwords/tokens/images stored.
-- Review fixes vs the first draft:
--  * rev is a PER-USER counter taken under a row lock (sync_heads). A global sequence is not commit-ordered, so a pull cursor could skip a
--    slower transaction's row; per-user serialization makes rev order == commit order.
--  * Clients get SELECT only. All writes go through sync_push (SECURITY DEFINER), which takes NO user-id parameter: it uses auth.uid() from the
--    verified JWT and filters every statement by it. A caller cannot name another identity or write rows directly, so they cannot forge rev/tombstones.
--  * EXECUTE on sync_push is revoked from public/anon; only `authenticated` may call it.

create table if not exists public.sync_heads (
  user_id uuid primary key references auth.users(id) on delete cascade,
  rev     bigint not null default 0
);

create table if not exists public.sync_records (
  user_id    uuid    not null references auth.users(id) on delete cascade,
  kind       text    not null check (kind in ('library','progress','read','history','bookmark','category')),
  key        text    not null check (char_length(key) between 1 and 300),
  data       jsonb   not null default '{}'::jsonb check (pg_column_size(data) < 65536),
  deleted    boolean not null default false,                 -- tombstone: older devices can't resurrect deleted items
  rev        bigint  not null,                               -- per-user, strictly increasing
  updated_at timestamptz not null default now(),
  primary key (user_id, kind, key)
);
create unique index if not exists sync_records_user_rev on public.sync_records (user_id, rev);   -- pull cursor + pagination

create table if not exists public.sync_mutations (          -- idempotency log
  user_id uuid not null references auth.users(id) on delete cascade,
  id      text not null check (char_length(id) between 8 and 64),
  at      timestamptz not null default now(),
  primary key (user_id, id)
);

alter table public.sync_heads     enable row level security;
alter table public.sync_records   enable row level security;
alter table public.sync_mutations enable row level security;
revoke all on public.sync_heads, public.sync_records, public.sync_mutations from anon, authenticated;
grant select on public.sync_records to authenticated;                         -- the only direct access clients get
create policy sync_records_read on public.sync_records for select to authenticated using (user_id = (select auth.uid()));

create or replace function public.sync_push(mutations jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  m jsonb; cur public.sync_records; head bigint;
  applied text[] := '{}'; dup text[] := '{}'; conflicts jsonb := '[]'::jsonb; revs jsonb := '{}'::jsonb;
begin
  if uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if jsonb_typeof(mutations) <> 'array' or jsonb_array_length(mutations) > 200 then raise exception 'bad batch'; end if;

  insert into public.sync_heads (user_id) values (uid) on conflict do nothing;
  select rev into head from public.sync_heads where user_id = uid for update;     -- serialises this user's pushes until commit

  for m in select * from jsonb_array_elements(mutations) loop
    if (m->>'op') not in ('put','delete') then raise exception 'bad op'; end if;
    insert into public.sync_mutations (user_id, id) values (uid, m->>'id') on conflict do nothing;
    if not found then dup := dup || (m->>'id'); continue; end if;
    select * into cur from public.sync_records where user_id = uid and kind = m->>'kind' and key = m->>'key';
    if found and (m->>'baseRev') is not null and (m->>'baseRev')::bigint < cur.rev then
      conflicts := conflicts || jsonb_build_object('id', m->>'id', 'kind', cur.kind, 'key', cur.key, 'rev', cur.rev, 'deleted', cur.deleted, 'data', cur.data);
      continue;                                                                    -- not applied; client resolves and resends with a new id
    end if;
    head := head + 1;
    insert into public.sync_records (user_id, kind, key, data, deleted, rev)
      values (uid, m->>'kind', m->>'key', case when m->>'op' = 'delete' then '{}'::jsonb else coalesce(m->'data', '{}'::jsonb) end, m->>'op' = 'delete', head)
    on conflict (user_id, kind, key) do update set data = excluded.data, deleted = excluded.deleted, rev = excluded.rev, updated_at = now();
    applied := applied || (m->>'id'); revs := revs || jsonb_build_object(m->>'id', head);
  end loop;

  update public.sync_heads set rev = head where user_id = uid;
  return jsonb_build_object('applied', to_jsonb(applied), 'duplicate', to_jsonb(dup), 'conflicts', conflicts, 'revs', revs, 'rev', head);
end $$;
revoke all on function public.sync_push(jsonb) from public, anon;
grant execute on function public.sync_push(jsonb) to authenticated;
