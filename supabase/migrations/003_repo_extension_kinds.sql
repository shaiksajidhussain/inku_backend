-- Allows two more record kinds in sync_records: 'repository' and 'extension' (the list of repositories / installed extensions a user can restore on another device).
-- Run once. Existing rows are untouched.
alter table public.sync_records drop constraint if exists sync_records_kind_check;
alter table public.sync_records add constraint sync_records_kind_check
  check (kind in ('library','progress','read','history','bookmark','category','repository','extension'));
