-- Family wallets, v1.9. Apply as the project database owner. Safe to reapply.
-- PostgREST exposes only the public RPCs at the end. No email or profile directory.
begin;

create schema if not exists kopeyka_family;
revoke all on schema kopeyka_family from public, anon, authenticated;
grant usage on schema kopeyka_family to authenticated;

create table if not exists kopeyka_family.families (
  id uuid primary key,
  -- Null marks a closed family. Keeping its UUID prevents accidental reopening.
  owner_id uuid,
  rev bigint not null default 1 check (rev between 1 and 9007199254740991)
);
create table if not exists kopeyka_family.members (
  uid uuid primary key references auth.users(id) on delete cascade,
  family_id uuid not null references kopeyka_family.families(id),
  joined_at timestamptz not null default clock_timestamp(),
  wrapped_key jsonb not null,
  rev bigint not null default 0 check (rev between 0 and 9007199254740991),
  data jsonb,
  check ((rev = 0) = (data is null))
);
create index if not exists kopeyka_members_family on kopeyka_family.members(family_id,joined_at,uid);

-- A used, revoked or expired hash cannot be issued again, including after rejoining.
create table if not exists kopeyka_family.invites (
  token_hash text primary key check (token_hash ~ '^[0-9a-f]{64}$'),
  family_id uuid not null references kopeyka_family.families(id),
  expires_at timestamptz not null,
  closed boolean not null default false
);
create index if not exists kopeyka_invites_family_open on kopeyka_family.invites(family_id) where not closed;

-- Participants retain both sides of their transfer history even after an account
-- or membership is removed. Amount, date and endpoint UUIDs are server-readable.
create table if not exists kopeyka_family.transfers (
  id uuid primary key,
  family_id uuid not null references kopeyka_family.families(id),
  sender_id uuid not null,
  recipient_id uuid not null check (recipient_id <> sender_id),
  amount_minor bigint not null check (amount_minor between 1 and 99999999999900),
  date date not null check (date between date '0001-01-01' and date '9999-12-31')
);
create index if not exists kopeyka_transfers_sender on kopeyka_family.transfers(sender_id,date desc,id desc);
create index if not exists kopeyka_transfers_recipient on kopeyka_family.transfers(recipient_id,date desc,id desc);
create index if not exists kopeyka_transfers_family on kopeyka_family.transfers(family_id,date desc,id desc);

alter table kopeyka_family.families enable row level security;
alter table kopeyka_family.members enable row level security;
alter table kopeyka_family.invites enable row level security;
alter table kopeyka_family.transfers enable row level security;
revoke all on all tables in schema kopeyka_family from public, anon, authenticated;

create or replace function kopeyka_family.actor() returns uuid
language plpgsql stable set search_path = '' as $$
declare
  who uuid := auth.uid();
begin
  -- Deleting a Supabase user does not immediately invalidate an issued JWT.
  if who is null or not exists (
    select from auth.users u where u.id = who and u.is_anonymous is not true
  ) then raise exception 'Registered account required' using errcode = '42501'; end if;
  return who;
end;
$$;

create or replace function kopeyka_family.check_envelope(body jsonb, max_chars integer) returns void
language plpgsql immutable set search_path = '' as $$
begin
  if body is null or jsonb_typeof(body) <> 'object' then
    raise exception 'Invalid encrypted envelope' using errcode = '22023';
  end if;
  if (body - array['v','alg','iv','ciphertext']) <> '{}'::jsonb
    or not (body ?& array['v','alg','iv','ciphertext'])
    or body->'v' <> '1'::jsonb or body->'alg' <> '"A256GCM"'::jsonb
    or jsonb_typeof(body->'iv') <> 'string' or (body->>'iv') !~ '^[A-Za-z0-9_-]{16}$'
    or jsonb_typeof(body->'ciphertext') <> 'string'
    or length(body->>'ciphertext') not between 24 and max_chars
    or (body->>'ciphertext') !~ '^[A-Za-z0-9_-]+$' then
    raise exception 'Invalid encrypted envelope' using errcode = '22023';
  end if;
end;
$$;

-- Every write on the same family serializes here. Membership is reread AFTER
-- the lock, so waiting writers cannot act with permissions that were revoked.
create or replace function kopeyka_family.lock_member(p_family uuid, who uuid) returns void
language plpgsql set search_path = '' as $$
begin
  perform 1 from kopeyka_family.families where id = p_family for update;
  if not found or not exists (select from kopeyka_family.members where uid = who and family_id = p_family) then
    raise exception 'Active family membership required' using errcode = '42501';
  end if;
end;
$$;

create or replace function kopeyka_family.member_left() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from kopeyka_family.families where id = old.family_id for update;
  update kopeyka_family.invites set closed = true where family_id = old.family_id and not closed;
  update kopeyka_family.families as f set rev = f.rev + 1,
    owner_id = case when f.owner_id = old.uid then (
      select m.uid from kopeyka_family.members m where m.family_id = old.family_id
      order by m.joined_at,m.uid limit 1
    ) else f.owner_id end
  where f.id = old.family_id;
  return null;
end;
$$;
drop trigger if exists kopeyka_member_left on kopeyka_family.members;
create trigger kopeyka_member_left after delete on kopeyka_family.members
  for each row execute function kopeyka_family.member_left();

create or replace function kopeyka_family.family_head() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('family_id',f.id,'rev',f.rev)
  from kopeyka_family.members m join kopeyka_family.families f on f.id = m.family_id
  where m.uid = (select kopeyka_family.actor());
$$;

create or replace function kopeyka_family.family_state() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('family_id',f.id,'owner_id',f.owner_id,'rev',f.rev,'wrapped_key',me.wrapped_key,
    'members',(select jsonb_agg(jsonb_build_object('uid',m.uid,'rev',m.rev,'data',m.data) order by m.joined_at,m.uid)
               from kopeyka_family.members m where m.family_id = f.id))
  from kopeyka_family.members me join kopeyka_family.families f on f.id = me.family_id
  where me.uid = (select kopeyka_family.actor());
$$;

create or replace function kopeyka_family.family_create(p_family uuid,p_wrapped_key jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  who uuid := kopeyka_family.actor();
  joined uuid;
begin
  if p_family is null then raise exception 'Invalid family' using errcode = '22023'; end if;
  perform kopeyka_family.check_envelope(p_wrapped_key,16384);
  select family_id into joined from kopeyka_family.members where uid = who;
  if joined = p_family then return p_family; end if;
  if joined is not null then raise exception 'Leave your current family first' using errcode = '22023'; end if;
  insert into kopeyka_family.families(id,owner_id) values(p_family,who) on conflict do nothing;
  if not found then
    if exists (select from kopeyka_family.members where uid = who and family_id = p_family) then return p_family; end if;
    raise exception 'Family cannot be created' using errcode = '22023';
  end if;
  insert into kopeyka_family.members(uid,family_id,wrapped_key) values(who,p_family,p_wrapped_key);
  return p_family;
end;
$$;

create or replace function kopeyka_family.family_invite(p_family uuid,p_token_hash text) returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare
  expires timestamptz;
begin
  perform kopeyka_family.lock_member(p_family,kopeyka_family.actor());
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid invitation digest' using errcode = '22023';
  end if;
  expires := clock_timestamp() + interval '24 hours';
  insert into kopeyka_family.invites(token_hash,family_id,expires_at) values(p_token_hash,p_family,expires)
    on conflict do nothing;
  if not found then raise exception 'Generate a fresh invitation' using errcode = '22023'; end if;
  return expires;
end;
$$;

create or replace function kopeyka_family.family_join(p_family uuid,p_token text,p_wrapped_key jsonb,p_confirm boolean) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  who uuid := kopeyka_family.actor();
  digest text;
begin
  if p_confirm is not true then raise exception 'Confirmation required' using errcode = '22023'; end if;
  perform kopeyka_family.check_envelope(p_wrapped_key,16384);
  if p_token is null or p_token !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'Invalid or expired invitation' using errcode = '22023';
  end if;
  digest := encode(sha256(convert_to(p_token,'UTF8')),'hex');
  -- Check possession before locking a family specified by an unaffiliated caller.
  if not exists (select from kopeyka_family.invites where family_id = p_family and token_hash = digest
      and not closed and expires_at > clock_timestamp()) then
    raise exception 'Invalid or expired invitation' using errcode = '22023';
  end if;
  perform 1 from kopeyka_family.families where id = p_family for update;
  if exists (select from kopeyka_family.members where uid = who) then
    raise exception 'Leave your current family first' using errcode = '22023';
  end if;
  update kopeyka_family.invites set closed = true where family_id = p_family and token_hash = digest
    and not closed and expires_at > clock_timestamp();
  if not found then raise exception 'Invalid or expired invitation' using errcode = '22023'; end if;
  insert into kopeyka_family.members(uid,family_id,wrapped_key) values(who,p_family,p_wrapped_key);
  update kopeyka_family.families set rev = rev + 1 where id = p_family;
  return p_family;
end;
$$;

create or replace function kopeyka_family.family_leave(p_family uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  who uuid := kopeyka_family.actor();
begin
  perform kopeyka_family.lock_member(p_family,who);
  delete from kopeyka_family.members where family_id = p_family and uid = who;
  return found;
end;
$$;

create or replace function kopeyka_family.family_remove(p_family uuid,p_member uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  who uuid := kopeyka_family.actor();
begin
  perform kopeyka_family.lock_member(p_family,who);
  if p_member is null or p_member = who or not exists (
    select from kopeyka_family.families where id = p_family and owner_id = who
  ) then raise exception 'Only the owner can remove another member' using errcode = '42501'; end if;
  delete from kopeyka_family.members where family_id = p_family and uid = p_member;
  return found;
end;
$$;

create or replace function kopeyka_family.family_publish(p_family uuid,p_expected bigint,p_data jsonb) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  who uuid := kopeyka_family.actor();
  new_rev bigint;
begin
  if p_expected is null or p_expected < 0 or p_expected >= 9007199254740991 then
    raise exception 'Invalid expected revision' using errcode = '22023';
  end if;
  perform kopeyka_family.check_envelope(p_data,4194304);
  perform kopeyka_family.lock_member(p_family,who);
  update kopeyka_family.members set data = p_data, rev = rev + 1
    where uid = who and family_id = p_family and rev = p_expected returning rev into new_rev;
  if not found then return 0; end if;
  update kopeyka_family.families set rev = rev + 1 where id = p_family;
  return new_rev;
end;
$$;

create or replace function kopeyka_family.family_transfer(p_family uuid,p_id uuid,p_to uuid,p_amount_minor bigint,p_date date) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  who uuid := kopeyka_family.actor();
  previous kopeyka_family.transfers%rowtype;
begin
  if p_family is null or p_id is null or p_to is null or p_to = who
    or p_amount_minor is null or p_amount_minor not between 1 and 99999999999900
    or p_date is null or p_date not between date '0001-01-01' and date '9999-12-31' then
    raise exception 'Invalid transfer' using errcode = '22023';
  end if;
  -- A client retry after leave may acknowledge its own already committed payment.
  -- No retry can change it or send another transfer after the departure.
  perform 1 from kopeyka_family.families where id = p_family for update;
  select * into previous from kopeyka_family.transfers where id = p_id and sender_id = who;
  if found then
    if (previous.family_id,previous.recipient_id,previous.amount_minor,previous.date) =
       (p_family,p_to,p_amount_minor,p_date) then return p_id; end if;
    raise exception 'Transfer ID already used' using errcode = '22023';
  end if;
  if not exists (select from kopeyka_family.members where uid = who and family_id = p_family)
    or not exists (select from kopeyka_family.members where uid = p_to and family_id = p_family) then
    raise exception 'Both accounts must belong to this family' using errcode = '42501';
  end if;
  insert into kopeyka_family.transfers(id,family_id,sender_id,recipient_id,amount_minor,date)
    values(p_id,p_family,who,p_to,p_amount_minor,p_date) on conflict do nothing;
  if not found then raise exception 'Transfer ID already used' using errcode = '22023'; end if;
  update kopeyka_family.families set rev = rev + 1 where id = p_family;
  return p_id;
end;
$$;

create or replace function kopeyka_family.check_page(p_limit integer,p_before_date date,p_before_id uuid) returns void
language plpgsql immutable set search_path = '' as $$
begin
  if (p_before_date is null) <> (p_before_id is null) or p_limit not between 1 and 1000 then
    raise exception 'Invalid page or transfer cursor' using errcode = '22023';
  end if;
end;
$$;

create or replace function kopeyka_family.family_transfers(p_limit integer default null,p_before_date date default null,p_before_id uuid default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  who uuid := kopeyka_family.actor();
begin
  perform kopeyka_family.check_page(p_limit,p_before_date,p_before_id);
  return (
    select coalesce(jsonb_agg(to_jsonb(page) order by page.date desc,page.id desc),'[]'::jsonb) from (
      select t.id,t.family_id,t.sender_id,t.recipient_id,t.amount_minor,t.date from kopeyka_family.transfers t
      where (t.sender_id = who or t.recipient_id = who)
        and (p_before_date is null or (t.date,t.id) < (p_before_date,p_before_id))
      order by t.date desc,t.id desc limit p_limit
    ) as page
  );
end;
$$;

create or replace function kopeyka_family.family_member_transfers(p_family uuid,p_limit integer default null,p_before_date date default null,p_before_id uuid default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  who uuid := kopeyka_family.actor();
begin
  if not exists (select from kopeyka_family.members where uid = who and family_id = p_family) then
    raise exception 'Active family membership required' using errcode = '42501';
  end if;
  perform kopeyka_family.check_page(p_limit,p_before_date,p_before_id);
  return (
    select coalesce(jsonb_agg(to_jsonb(page) order by page.date desc,page.id desc),'[]'::jsonb) from (
      select t.id,t.family_id,t.sender_id,t.recipient_id,t.amount_minor,t.date from kopeyka_family.transfers t
      where t.family_id = p_family and exists (
        select from kopeyka_family.members m where m.family_id = p_family and m.uid in (t.sender_id,t.recipient_id)
      ) and (p_before_date is null or (t.date,t.id) < (p_before_date,p_before_id))
      order by t.date desc,t.id desc limit p_limit
    ) as page
  );
end;
$$;

-- Only these authenticated caller-facing operations cross the private schema
-- boundary. Their private implementations enforce auth.uid() and membership.
create or replace function public.family_head() returns jsonb
language sql stable security invoker set search_path = '' as $$ select kopeyka_family.family_head(); $$;
create or replace function public.family_state() returns jsonb
language sql stable security invoker set search_path = '' as $$ select kopeyka_family.family_state(); $$;
create or replace function public.family_create(p_family uuid,p_wrapped_key jsonb) returns uuid
language sql security invoker set search_path = '' as $$ select kopeyka_family.family_create(p_family,p_wrapped_key); $$;
create or replace function public.family_invite(p_family uuid,p_token_hash text) returns timestamptz
language sql security invoker set search_path = '' as $$ select kopeyka_family.family_invite(p_family,p_token_hash); $$;
create or replace function public.family_join(p_family uuid,p_token text,p_wrapped_key jsonb,p_confirm boolean) returns uuid
language sql security invoker set search_path = '' as $$ select kopeyka_family.family_join(p_family,p_token,p_wrapped_key,p_confirm); $$;
create or replace function public.family_leave(p_family uuid) returns boolean
language sql security invoker set search_path = '' as $$ select kopeyka_family.family_leave(p_family); $$;
create or replace function public.family_remove(p_family uuid,p_member uuid) returns boolean
language sql security invoker set search_path = '' as $$ select kopeyka_family.family_remove(p_family,p_member); $$;
create or replace function public.family_publish(p_family uuid,p_expected bigint,p_data jsonb) returns bigint
language sql security invoker set search_path = '' as $$ select kopeyka_family.family_publish(p_family,p_expected,p_data); $$;
create or replace function public.family_transfer(p_family uuid,p_id uuid,p_to uuid,p_amount_minor bigint,p_date date) returns uuid
language sql security invoker set search_path = '' as $$ select kopeyka_family.family_transfer(p_family,p_id,p_to,p_amount_minor,p_date); $$;
create or replace function public.family_transfers(p_limit integer default null,p_before_date date default null,p_before_id uuid default null) returns jsonb
language sql stable security invoker set search_path = '' as $$ select kopeyka_family.family_transfers(p_limit,p_before_date,p_before_id); $$;
create or replace function public.family_member_transfers(p_family uuid,p_limit integer default null,p_before_date date default null,p_before_id uuid default null) returns jsonb
language sql stable security invoker set search_path = '' as $$ select kopeyka_family.family_member_transfers(p_family,p_limit,p_before_date,p_before_id); $$;

revoke all on all functions in schema kopeyka_family from public, anon, authenticated;
do $$
declare
  schema_name text;
  signature text;
begin
  foreach signature in array array[
    'family_head()', 'family_state()', 'family_create(uuid,jsonb)', 'family_invite(uuid,text)',
    'family_join(uuid,text,jsonb,boolean)', 'family_leave(uuid)', 'family_remove(uuid,uuid)',
    'family_publish(uuid,bigint,jsonb)', 'family_transfer(uuid,uuid,uuid,bigint,date)',
    'family_transfers(integer,date,uuid)', 'family_member_transfers(uuid,integer,date,uuid)'
  ] loop
    foreach schema_name in array array['public','kopeyka_family'] loop
      execute format('revoke all on function %I.%s from public,anon,authenticated',schema_name,signature);
      execute format('grant execute on function %I.%s to authenticated',schema_name,signature);
    end loop;
  end loop;
end;
$$;

notify pgrst,'reload schema';
commit;
