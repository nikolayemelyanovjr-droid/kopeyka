-- Publish only per-user invalidation markers. Never publish family data.
begin;
create table if not exists public.account_family_notices (
  notice_id uuid primary key default gen_random_uuid(),
  owner uuid not null unique references auth.users(id) on delete cascade,
  touched_at timestamptz not null default clock_timestamp()
);
alter table public.account_family_notices enable row level security;
revoke all on table public.account_family_notices from public, anon, authenticated;
grant select on table public.account_family_notices to authenticated;
drop policy if exists kopeyka_own_family_notice on public.account_family_notices;
create policy kopeyka_own_family_notice on public.account_family_notices
  for select to authenticated using (owner = (select auth.uid()));

create or replace function kopeyka_family.notice_family_revision() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.account_family_notices (owner)
  select m.uid from kopeyka_family.members m where m.family_id = new.id order by m.uid
  on conflict (owner) do update set touched_at = clock_timestamp();
  return null;
end;
$$;
revoke all on function kopeyka_family.notice_family_revision() from public, anon, authenticated;
drop trigger if exists kopeyka_family_revision_notice on kopeyka_family.families;
create trigger kopeyka_family_revision_notice after update of rev on kopeyka_family.families
for each row when (old.rev is distinct from new.rev) execute function kopeyka_family.notice_family_revision();

create or replace function kopeyka_family.notice_member_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare who uuid := case when tg_op = 'DELETE' then old.uid else new.uid end;
begin
  -- A removed member must hear about revocation without re-reading family rows.
  -- If the underlying account itself was deleted, its prior notice cascades.
  insert into public.account_family_notices (owner)
  select u.id from auth.users u where u.id = who
  on conflict (owner) do update set touched_at = clock_timestamp();
  return null;
end;
$$;
revoke all on function kopeyka_family.notice_member_change() from public, anon, authenticated;
drop trigger if exists kopeyka_notice_member_change on kopeyka_family.members;
create trigger kopeyka_notice_member_change after insert or delete on kopeyka_family.members
for each row execute function kopeyka_family.notice_member_change();

do $$
begin
  if not exists (select from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  if exists (select from pg_publication_tables where pubname = 'supabase_realtime'
             and schemaname = 'kopeyka_family') then
    raise exception 'Family data must not be in the Realtime publication';
  end if;
  if not exists (select from pg_publication_tables where pubname = 'supabase_realtime'
                 and schemaname = 'public' and tablename = 'account_family_notices') then
    alter publication supabase_realtime add table public.account_family_notices;
  end if;
end;
$$;
notify pgrst, 'reload schema';
commit;
