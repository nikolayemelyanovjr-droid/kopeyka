-- Apply once per Supabase project. Reapplying preserves existing accounts and wallets.
begin;

create table if not exists public.account_wallets (
  owner uuid primary key references auth.users(id) on delete cascade,
  rev bigint not null check (rev between 1 and 9007199254740991),
  data jsonb not null
);

-- Only this small revision marker is included in Realtime notifications.
create table if not exists public.account_wallet_heads (
  -- Deleted rows in logical replication expose their primary key. Keep it opaque.
  head_id uuid primary key default gen_random_uuid(),
  owner uuid not null unique references public.account_wallets(owner) on delete cascade,
  rev bigint not null check (rev between 1 and 9007199254740991)
);

alter table public.account_wallets enable row level security;
alter table public.account_wallet_heads enable row level security;
revoke all on table public.account_wallets, public.account_wallet_heads from public, anon, authenticated;
grant select on table public.account_wallets, public.account_wallet_heads to authenticated;

drop policy if exists kopeyka_read_wallet on public.account_wallets;
create policy kopeyka_read_wallet on public.account_wallets for select to authenticated
  using (owner = (select auth.uid()));
drop policy if exists kopeyka_read_head on public.account_wallet_heads;
create policy kopeyka_read_head on public.account_wallet_heads for select to authenticated
  using (owner = (select auth.uid()));

-- Zero means a concurrent write won. The client must reread, decrypt and merge.
create or replace function public.write_account_wallet(p_expected bigint, p_data jsonb)
returns bigint
language plpgsql security definer set search_path = ''
as $$
declare
  caller uuid := auth.uid();
  next_rev bigint;
begin
  if caller is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_expected is null or p_expected < 0 or p_expected >= 9007199254740991 then
    raise exception 'Invalid expected revision' using errcode = '22023';
  end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    raise exception 'Invalid wallet envelope' using errcode = '22023';
  end if;
  if (p_data - array['v','alg','iv','ciphertext']) <> '{}'::jsonb
    or not (p_data ?& array['v','alg','iv','ciphertext'])
    or p_data->'v' <> '1'::jsonb or p_data->'alg' <> '"A256GCM"'::jsonb
    or jsonb_typeof(p_data->'iv') <> 'string' or (p_data->>'iv') !~ '^[A-Za-z0-9_-]{16}$'
    or jsonb_typeof(p_data->'ciphertext') <> 'string'
    or length(p_data->>'ciphertext') not between 24 and 4194304
    or (p_data->>'ciphertext') !~ '^[A-Za-z0-9_-]+$' then
    raise exception 'Invalid wallet envelope or size' using errcode = '22023';
  end if;

  if p_expected = 0 then
    insert into public.account_wallets(owner, rev, data) values (caller, 1, p_data)
      on conflict (owner) do nothing returning rev into next_rev;
  else
    update public.account_wallets set rev = rev + 1, data = p_data
      where owner = caller and rev = p_expected returning rev into next_rev;
  end if;
  if next_rev is null then return 0; end if;

  insert into public.account_wallet_heads(owner, rev) values (caller, next_rev)
    on conflict (owner) do update set rev = excluded.rev;
  return next_rev;
end;
$$;
revoke all on function public.write_account_wallet(bigint, jsonb) from public, anon, authenticated;
grant execute on function public.write_account_wallet(bigint, jsonb) to authenticated;

do $$
begin
  if not exists (select from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  if exists (select from pg_publication where pubname = 'supabase_realtime' and puballtables)
     or exists (select from pg_publication_namespace pn join pg_publication p on p.oid = pn.pnpubid
       join pg_namespace n on n.oid = pn.pnnspid where p.pubname = 'supabase_realtime' and n.nspname = 'public') then
    raise exception 'Configure supabase_realtime to publish individual tables before applying this schema';
  end if;
  if exists (select from pg_publication_tables where pubname = 'supabase_realtime'
      and schemaname = 'public' and tablename = 'account_wallets') then
    alter publication supabase_realtime drop table public.account_wallets;
  end if;
  if not exists (select from pg_publication_tables where pubname = 'supabase_realtime'
      and schemaname = 'public' and tablename = 'account_wallet_heads') then
    alter publication supabase_realtime add table public.account_wallet_heads;
  end if;
end;
$$;

notify pgrst, 'reload schema';
commit;
