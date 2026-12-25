-- Additive transport for encrypted family data. Apply after the family and profile schemas.
-- Read exactly the existing membership-scoped state, including only the caller's key wrap.
-- A family revision pins membership, member projections, profile and key wrap across pages.
create or replace function public.family_state_part(p_family uuid, p_expected bigint, p_index integer)
returns jsonb language plpgsql stable security invoker set search_path = ''
as $read$
declare
  snapshot jsonb;
  gid uuid;
  revision bigint;
  payload text;
begin
  if p_index is null or p_index not between 0 and 8191 or p_expected is null or p_expected < 0 then
    raise exception 'Invalid family page' using errcode = '22023';
  end if;
  snapshot := public.family_state();
  if snapshot is null then return null; end if;
  gid := (snapshot->>'family_id')::uuid;
  revision := (snapshot->>'rev')::bigint;
  if not (p_index = 0 and p_family is null and p_expected = 0)
     and (gid is distinct from p_family or revision <> p_expected) then
    return jsonb_build_object('family_id', gid, 'rev', revision);
  end if;
  payload := snapshot::text;
  return jsonb_build_object('family_id', gid, 'rev', revision, 'total', length(payload),
                            'part', substr(payload, 1 + p_index * 8192, 8192));
end;
$read$;
revoke all on function public.family_state_part(uuid,bigint,integer) from public, anon, authenticated;
grant execute on function public.family_state_part(uuid,bigint,integer) to authenticated;

-- One bounded upload per member. Leaving the family drops any unfinished upload,
-- including when the account rejoins the same group later.
create table if not exists kopeyka_family.incoming (
  owner uuid not null references kopeyka_family.members(uid) on delete cascade,
  family_id uuid not null,
  idx integer not null check (idx between 0 and 511),
  expected bigint not null,
  iv text not null,
  digest text not null,
  total integer not null check (total between 24 and 4194304),
  chunk text not null check (octet_length(chunk) between 1 and 8192),
  touched timestamptz not null default now(),
  primary key (owner, idx)
);
alter table kopeyka_family.incoming enable row level security;
revoke all on kopeyka_family.incoming from public, anon, authenticated;

-- Only encrypted, filtered projections enter this endpoint. Never stage payments or commands.
-- -1 = staged, 0 = restart from a fresh read, positive = committed member revision.
create or replace function kopeyka_family.family_publish_part(
  p_family uuid, p_expected bigint, p_iv text, p_digest text, p_index integer, p_total integer, p_chunk text
) returns bigint language plpgsql security definer set search_path = ''
as $write$
declare
  caller uuid := kopeyka_family.actor();
  ciphertext text;
  saved bigint;
begin
  if p_family is null or p_expected is null or p_expected not between 0 and 9007199254740990
    or p_total is null or p_total not between 24 and 4194304
    or p_index is null or p_index not between 0 and 511
    or p_iv is null or p_iv !~ '^[A-Za-z0-9_-]{16}$'
    or p_digest is null or p_digest !~ '^[0-9a-f]{64}$'
    or p_chunk is null or octet_length(p_chunk) not between 1 and 8192
    or p_chunk !~ '^[A-Za-z0-9_-]+$' then
    raise exception 'Invalid family part' using errcode = '22023';
  end if;
  if length(p_chunk) <> least(8192, p_total - p_index * 8192) then
    raise exception 'Invalid family part length' using errcode = '22023';
  end if;
  perform kopeyka_family.lock_member(p_family, caller);
  if not exists (select from kopeyka_family.members
      where uid = caller and family_id = p_family and rev = p_expected) then return 0; end if;
  if p_index = 0 then
    delete from kopeyka_family.incoming where owner = caller or touched < now() - interval '1 hour';
  else
    if not exists (select from kopeyka_family.incoming
      where owner = caller and family_id = p_family and idx = 0
        and digest = p_digest and expected = p_expected and iv = p_iv and total = p_total
        and touched >= now() - interval '1 hour') then return 0; end if;
  end if;

  insert into kopeyka_family.incoming(owner, family_id, idx, expected, iv, digest, total, chunk)
    values (caller, p_family, p_index, p_expected, p_iv, p_digest, p_total, p_chunk)
    on conflict do nothing;
  if not found then return 0; end if;
  if p_index * 8192 + length(p_chunk) < p_total then return -1; end if;

  select string_agg(chunk, '' order by idx) into ciphertext
    from kopeyka_family.incoming where owner = caller and family_id = p_family
      and expected = p_expected and iv = p_iv and digest = p_digest and total = p_total;
  if length(ciphertext) is distinct from p_total
    or encode(sha256(convert_to(ciphertext, 'UTF8')), 'hex') is distinct from p_digest then
    delete from kopeyka_family.incoming where owner = caller;
    return 0;
  end if;

  -- Reuse the normal membership checks, compare-and-swap and Realtime notification.
  saved := kopeyka_family.family_publish(p_family, p_expected,
    jsonb_build_object('v', 1, 'alg', 'A256GCM', 'iv', p_iv, 'ciphertext', ciphertext));
  delete from kopeyka_family.incoming where owner = caller;
  return saved;
end;
$write$;

create or replace function public.family_publish_part(
  p_family uuid, p_expected bigint, p_iv text, p_digest text, p_index integer, p_total integer, p_chunk text
) returns bigint language sql volatile security invoker set search_path = ''
as $rpc$
  select kopeyka_family.family_publish_part(p_family,p_expected,p_iv,p_digest,p_index,p_total,p_chunk)
$rpc$;
revoke all on function public.family_publish_part(uuid,bigint,text,text,integer,integer,text),
  kopeyka_family.family_publish_part(uuid,bigint,text,text,integer,integer,text) from public,anon,authenticated;
grant execute on function public.family_publish_part(uuid,bigint,text,text,integer,integer,text),
  kopeyka_family.family_publish_part(uuid,bigint,text,text,integer,integer,text) to authenticated;
notify pgrst, 'reload schema';
