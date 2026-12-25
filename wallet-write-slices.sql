-- Apply after account-wallet-parts.sql and family-parts.sql. This adapter does
-- not change the legacy part protocol, committed data or family transfer RPCs.
begin;

-- Keep one encrypted block per user per channel. A family buffer belongs to
-- the membership itself, so leaving and rejoining cannot resume an old upload.
create table if not exists kopeyka_wallet.slice_buffer (
  owner uuid not null references auth.users(id) on delete cascade,
  shared boolean not null,
  member_id uuid references kopeyka_family.members(uid) on delete cascade,
  family_id uuid,
  expected bigint not null,
  iv text not null,
  digest text not null,
  total integer not null check (total between 24 and 4194304),
  last_index integer not null check (last_index between -1 and 4095),
  block_data text not null check (octet_length(block_data) <= 8192),
  started timestamptz not null default now(),
  primary key (owner, shared),
  check (shared = (family_id is not null) and shared = (member_id is not null)
         and (member_id is null or member_id = owner))
);
alter table kopeyka_wallet.slice_buffer enable row level security;
revoke all on kopeyka_wallet.slice_buffer from public, anon, authenticated;

-- -1 acknowledges a nonfinal slice, 0 requires a fresh read, and only the
-- existing compare-and-swap routines can return a positive committed revision.
create or replace function kopeyka_wallet.receive_slice(
  p_shared boolean, p_family uuid, p_expected bigint, p_iv text,
  p_digest text, p_index integer, p_total integer, p_chunk text
) returns bigint language plpgsql volatile security definer set search_path = ''
as $write$
declare
  caller uuid := kopeyka_family.actor();
  pending kopeyka_wallet.slice_buffer%rowtype;
  block_text text;
  saved bigint := -1;
begin
  if p_shared is distinct from (p_family is not null)
    or p_expected is null or p_expected not between 0 and 9007199254740990
    or p_total is null or p_total not between 24 and 4194304
    or p_index is null or p_index not between 0 and 4095
    or p_iv is null or p_iv !~ '^[A-Za-z0-9_-]{16}$'
    or p_digest is null or p_digest !~ '^[0-9a-f]{64}$'
    or p_chunk is null or octet_length(p_chunk) not between 1 and 1024
    or p_chunk !~ '^[A-Za-z0-9_-]+$' then
    raise exception 'Invalid upload slice' using errcode = '22023';
  end if;
  if length(p_chunk) <> least(1024, p_total - p_index * 1024) then
    raise exception 'Invalid upload slice length' using errcode = '22023';
  end if;

  if p_shared then
    perform kopeyka_family.lock_member(p_family, caller);
    if not exists (select from kopeyka_family.members
                   where uid = caller and family_id = p_family and rev = p_expected) then
      return 0;
    end if;
  elsif coalesce((select rev from public.account_wallets where owner = caller), 0) <> p_expected then
    return 0;
  end if;

  -- Establish a row to lock even for two simultaneous starts. Only slice zero
  -- can start a different encrypted upload, never a later continuation.
  if p_index = 0 then
    delete from kopeyka_wallet.slice_buffer where started < now() - interval '1 hour';
    insert into kopeyka_wallet.slice_buffer
      (owner, shared, member_id, family_id, expected, iv, digest, total, last_index, block_data)
      values (caller, p_shared, case when p_shared then caller end, p_family,
              p_expected, p_iv, p_digest, p_total, -1, '')
      on conflict do nothing;
  end if;
  select * into pending from kopeyka_wallet.slice_buffer
    where owner = caller and shared = p_shared for update;
  if not found or pending.started < now() - interval '1 hour' then return 0; end if;
  if pending.family_id is distinct from p_family then return 0; end if;

  if pending.expected = p_expected and pending.iv = p_iv
     and pending.digest = p_digest and pending.total = p_total then
    -- A lost acknowledgement for the latest nonfinal slice can be retried
    -- once or more without appending or forwarding the same block twice.
    if pending.last_index = p_index and right(pending.block_data, 1024) = p_chunk
       and (p_index + 1) * 1024 < p_total then return -1; end if;
    if pending.last_index + 1 <> p_index then return 0; end if;
  elsif p_index <> 0 then
    return 0;
  end if;

  block_text := case when p_index % 8 = 0 then p_chunk else pending.block_data || p_chunk end;
  if p_index % 8 = 7 or (p_index + 1) * 1024 >= p_total then
    -- These functions re-check revision, permissions, lengths and full digest
    -- before committing. A rejected or completed upload has no retry buffer.
    if p_shared then
      saved := kopeyka_family.family_publish_part(
        p_family, p_expected, p_iv, p_digest, p_index / 8, p_total, block_text);
    else
      saved := kopeyka_wallet.receive_part(
        p_expected, p_iv, p_digest, p_index / 8, p_total, block_text);
    end if;
    if saved <> -1 then
      delete from kopeyka_wallet.slice_buffer where owner = caller and shared = p_shared;
      return saved;
    end if;
  end if;

  update kopeyka_wallet.slice_buffer
    set expected = p_expected, iv = p_iv, digest = p_digest, total = p_total,
        last_index = p_index, block_data = block_text,
        started = case when p_index = 0 then now() else started end
    where owner = caller and shared = p_shared;
  return -1;
end;
$write$;

create or replace function public.write_account_wallet_slice(
  p_expected bigint, p_iv text, p_digest text, p_index integer, p_total integer, p_chunk text
) returns bigint language sql volatile security invoker set search_path = ''
as $rpc$
  select kopeyka_wallet.receive_slice(false, null, p_expected, p_iv, p_digest, p_index, p_total, p_chunk)
$rpc$;

create or replace function public.family_publish_slice(
  p_family uuid, p_expected bigint, p_iv text, p_digest text, p_index integer, p_total integer, p_chunk text
) returns bigint language sql volatile security invoker set search_path = ''
as $rpc$
  select kopeyka_wallet.receive_slice(true, p_family, p_expected, p_iv, p_digest, p_index, p_total, p_chunk)
$rpc$;

revoke all on function
  kopeyka_wallet.receive_slice(boolean,uuid,bigint,text,text,integer,integer,text),
  public.write_account_wallet_slice(bigint,text,text,integer,integer,text),
  public.family_publish_slice(uuid,bigint,text,text,integer,integer,text)
  from public,anon,authenticated;
grant execute on function
  kopeyka_wallet.receive_slice(boolean,uuid,bigint,text,text,integer,integer,text),
  public.write_account_wallet_slice(bigint,text,text,integer,integer,text),
  public.family_publish_slice(uuid,bigint,text,text,integer,integer,text)
  to authenticated;
notify pgrst, 'reload schema';
commit;
