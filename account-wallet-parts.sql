-- Additive transport for clients on unreliable connections. Apply after account-schema.sql.
-- Existing wallets, heads, RLS policies and the commit function are left unchanged.
create schema if not exists kopeyka_wallet;
revoke all on schema kopeyka_wallet from public, anon, authenticated;
grant usage on schema kopeyka_wallet to authenticated;

-- One bounded, temporary upload per account. Only the RPC can access the rows.
create table if not exists kopeyka_wallet.incoming (
  owner uuid not null references auth.users(id) on delete cascade,
  idx integer not null check (idx between 0 and 511),
  expected bigint not null,
  iv text not null,
  digest text not null,
  total integer not null check (total between 24 and 4194304),
  chunk text not null check (octet_length(chunk) between 1 and 8192),
  touched timestamptz not null default now(),
  primary key (owner, idx)
);
alter table kopeyka_wallet.incoming enable row level security;
revoke all on kopeyka_wallet.incoming from public, anon, authenticated;

-- SECURITY INVOKER: use the same SELECT policy as an ordinary download.
create or replace function public.read_account_wallet_part(p_index integer, p_expected bigint)
returns jsonb language sql stable security invoker set search_path = ''
as $read$
  select jsonb_build_object('owner', w.owner, 'rev', w.rev) ||
    case when p_expected = w.rev or (p_expected = 0 and p_index = 0)
      then jsonb_build_object('v', w.data->'v', 'alg', w.data->'alg', 'iv', w.data->'iv',
        'total', length(w.data->>'ciphertext'),
        'part', substr(w.data->>'ciphertext', 1 + p_index * 8192, 8192))
      else '{}'::jsonb end
  from public.account_wallets w
  where w.owner = (select auth.uid()) and p_index between 0 and 511
$read$;
revoke all on function public.read_account_wallet_part(integer, bigint) from public, anon, authenticated;
grant execute on function public.read_account_wallet_part(integer, bigint) to authenticated;

-- -1 = staged, 0 = restart from a fresh read, positive = committed revision.
-- The staging table is outside the Data API. The final write uses the original
-- compare-and-swap, including its envelope validation and Realtime notification.
create or replace function kopeyka_wallet.receive_part(
  p_expected bigint, p_iv text, p_digest text, p_index integer, p_total integer, p_chunk text
) returns bigint language plpgsql security definer set search_path = ''
as $write$
declare
  caller uuid := auth.uid();
  ciphertext text;
  saved bigint;
begin
  if caller is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  if p_expected is null or p_expected not between 0 and 9007199254740990
    or p_total is null or p_total not between 24 and 4194304
    or p_index is null or p_index not between 0 and 511
    or p_iv is null or p_iv !~ '^[A-Za-z0-9_-]{16}$'
    or p_digest is null or p_digest !~ '^[0-9a-f]{64}$'
    or p_chunk is null or octet_length(p_chunk) not between 1 and 8192
    or p_chunk !~ '^[A-Za-z0-9_-]+$' then
    raise exception 'Invalid wallet part' using errcode = '22023';
  end if;
  if length(p_chunk) <> least(8192, p_total - p_index * 8192) then
    raise exception 'Invalid wallet part length' using errcode = '22023';
  end if;
  if coalesce((select rev from public.account_wallets where owner = caller), 0) <> p_expected then
    return 0;
  end if;

  if p_index = 0 then
    -- Clear abandoned fragments on the next transfer. No plaintext is staged.
    delete from kopeyka_wallet.incoming where owner = caller or touched < now() - interval '1 hour';
  else
    perform 1 from kopeyka_wallet.incoming
      where owner = caller and idx = 0 and expected = p_expected and digest = p_digest
        and iv = p_iv and total = p_total and touched >= now() - interval '1 hour'
      for update;
    if not found then return 0; end if;
  end if;
  insert into kopeyka_wallet.incoming(owner, idx, expected, iv, digest, total, chunk)
    values (caller, p_index, p_expected, p_iv, p_digest, p_total, p_chunk)
    on conflict do nothing;
  if not found then return 0; end if;
  if p_index * 8192 + length(p_chunk) < p_total then return -1; end if;

  select string_agg(chunk, '' order by idx) into ciphertext
    from kopeyka_wallet.incoming
    where owner = caller and expected = p_expected and digest = p_digest and iv = p_iv and total = p_total;
  if length(ciphertext) is distinct from p_total
    or encode(sha256(convert_to(ciphertext, 'UTF8')), 'hex') is distinct from p_digest then
    delete from kopeyka_wallet.incoming where owner = caller;
    return 0;
  end if;
  saved := public.write_account_wallet(p_expected,
    jsonb_build_object('v', 1, 'alg', 'A256GCM', 'iv', p_iv, 'ciphertext', ciphertext));
  delete from kopeyka_wallet.incoming where owner = caller;
  return saved;
end;
$write$;
revoke all on function kopeyka_wallet.receive_part(bigint,text,text,integer,integer,text) from public, anon, authenticated;
grant execute on function kopeyka_wallet.receive_part(bigint,text,text,integer,integer,text) to authenticated;

create or replace function public.write_account_wallet_part(
  p_expected bigint, p_iv text, p_digest text, p_index integer, p_total integer, p_chunk text
) returns bigint language sql volatile security invoker set search_path = ''
as $rpc$
  select kopeyka_wallet.receive_part(p_expected, p_iv, p_digest, p_index, p_total, p_chunk)
$rpc$;
revoke all on function public.write_account_wallet_part(bigint,text,text,integer,integer,text) from public, anon, authenticated;
grant execute on function public.write_account_wallet_part(bigint,text,text,integer,integer,text) to authenticated;
notify pgrst, 'reload schema';
