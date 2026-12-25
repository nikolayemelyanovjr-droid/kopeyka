-- Apply after account-wallet-parts.sql and family-parts.sql.
-- Slice indexes are zero-based in units of p_size. The index is bounded
-- before multiplication; each supported size divides a legacy page exactly.
-- Reuse the existing reads so every slice checks access and revision again.
begin;

create or replace function public.read_account_wallet_slice(
  p_index integer, p_expected bigint, p_size integer
) returns jsonb language plpgsql stable security invoker set search_path = ''
as $read$
declare
  pos integer;
  page jsonb;
begin
  if p_size is null or p_size not in (1024, 2048, 4096) then
    raise exception 'Invalid wallet slice size' using errcode = '22023';
  end if;
  if p_index is null or p_index < 0 or p_index >= 4194304 / p_size
      or p_expected is null or p_expected < 0 or (p_expected = 0 and p_index <> 0) then
    raise exception 'Invalid wallet slice' using errcode = '22023';
  end if;
  pos := p_index * p_size;
  page := public.read_account_wallet_part(pos / 8192, p_expected);
  if page is null or not (page ? 'part') then return page; end if;
  return jsonb_set(page, '{part}', to_jsonb(substr(page->>'part', 1 + pos % 8192, p_size)));
end;
$read$;
revoke all on function public.read_account_wallet_slice(integer,bigint,integer) from public, anon, authenticated;
grant execute on function public.read_account_wallet_slice(integer,bigint,integer) to authenticated;

create or replace function public.family_state_slice(
  p_family uuid, p_expected bigint, p_index integer, p_size integer
) returns jsonb language plpgsql stable security invoker set search_path = ''
as $read$
declare
  pos integer;
  page jsonb;
begin
  if p_size is null or p_size not in (1024, 2048, 4096) then
    raise exception 'Invalid family slice size' using errcode = '22023';
  end if;
  if p_index is null or p_index < 0 or p_index >= 67108864 / p_size
      or p_expected is null or p_expected < 0
      or (p_expected = 0 and (p_index <> 0 or p_family is not null))
      or (p_expected > 0 and p_family is null) then
    raise exception 'Invalid family slice' using errcode = '22023';
  end if;
  pos := p_index * p_size;
  page := public.family_state_part(p_family, p_expected, pos / 8192);
  if page is null or not (page ? 'part') then return page; end if;
  return jsonb_set(page, '{part}', to_jsonb(substr(page->>'part', 1 + pos % 8192, p_size)));
end;
$read$;
revoke all on function public.family_state_slice(uuid,bigint,integer,integer) from public, anon, authenticated;
grant execute on function public.family_state_slice(uuid,bigint,integer,integer) to authenticated;

commit;
