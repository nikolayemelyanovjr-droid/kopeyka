-- Family profile v1.10. Apply after family-schema.sql. Reapplying preserves existing profiles.
begin;

-- V1.9 retained only the current owner. Capture that account once for each
-- existing active family. Already closed families have no identifiable creator.
-- There is no FK to auth.users: deleting the account must never transfer authorship.
alter table kopeyka_family.families add column if not exists creator_id uuid;
update kopeyka_family.families set creator_id = owner_id where creator_id is null and owner_id is not null;

create or replace function kopeyka_family.keep_creator() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.creator_id := new.owner_id;
  elsif new.creator_id is distinct from old.creator_id then
    raise exception 'Family creator cannot change' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function kopeyka_family.keep_creator() from public, anon, authenticated;
drop trigger if exists kopeyka_keep_creator on kopeyka_family.families;
create trigger kopeyka_keep_creator before insert or update of creator_id on kopeyka_family.families
  for each row execute function kopeyka_family.keep_creator();

-- A missing row is a v1.9 family. The client can read its previous name from
-- the encrypted member data until the creator initializes the shared profile.
create table if not exists kopeyka_family.profiles (
  family_id uuid primary key references kopeyka_family.families(id) on delete cascade,
  rev bigint not null check (rev between 1 and 9007199254740991),
  data jsonb not null
);
alter table kopeyka_family.profiles enable row level security;
revoke all on kopeyka_family.profiles from public, anon, authenticated;

-- Keep the v1.9 state shape and membership rule. Add creator identity and the independent profile.
create or replace function kopeyka_family.family_state() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'family_id',f.id,'owner_id',f.owner_id,'creator_id',f.creator_id,'rev',f.rev,'wrapped_key',me.wrapped_key,
    'members',(select jsonb_agg(jsonb_build_object('uid',m.uid,'rev',m.rev,'data',m.data) order by m.joined_at,m.uid)
               from kopeyka_family.members m where m.family_id = f.id),
    'profile_rev',coalesce(p.rev,0),'profile_data',p.data
  )
  from kopeyka_family.members me
  join kopeyka_family.families f on f.id = me.family_id
  left join kopeyka_family.profiles p on p.family_id = f.id
  where me.uid = (select kopeyka_family.actor());
$$;

-- An optional replacement wrapper lets the creator's older devices read the new
-- label. It contains the same group key, encrypted with that creator's personal key.
create or replace function kopeyka_family.family_update_profile(
  p_family uuid, p_expected bigint, p_data jsonb, p_wrapped_key jsonb default null
) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  who uuid := kopeyka_family.actor();
  new_rev bigint;
begin
  perform kopeyka_family.lock_member(p_family,who);
  if not exists (select from kopeyka_family.families where id = p_family and creator_id = who) then
    raise exception 'Only the family creator can update the profile' using errcode = '42501';
  end if;
  if p_expected is null or p_expected < 0 or p_expected >= 9007199254740991 then
    raise exception 'Invalid expected profile revision' using errcode = '22023';
  end if;
  perform kopeyka_family.check_envelope(p_data,16384);
  if p_wrapped_key is not null then
    perform kopeyka_family.check_envelope(p_wrapped_key,16384);
  end if;

  if p_expected = 0 then
    insert into kopeyka_family.profiles(family_id,rev,data) values (p_family,1,p_data)
      on conflict (family_id) do nothing returning rev into new_rev;
  else
    update kopeyka_family.profiles set data = p_data, rev = rev + 1
      where family_id = p_family and rev = p_expected returning rev into new_rev;
  end if;
  if new_rev is null then return 0; end if;

  if p_wrapped_key is not null then
    update kopeyka_family.members set wrapped_key = p_wrapped_key where uid = who and family_id = p_family;
  end if;
  update kopeyka_family.families set rev = rev + 1 where id = p_family;
  return new_rev;
end;
$$;

create or replace function public.family_update_profile(
  p_family uuid, p_expected bigint, p_data jsonb, p_wrapped_key jsonb default null
) returns bigint
language sql security invoker set search_path = '' as $$
  select kopeyka_family.family_update_profile(p_family,p_expected,p_data,p_wrapped_key);
$$;
revoke all on function public.family_update_profile(uuid,bigint,jsonb,jsonb),
  kopeyka_family.family_update_profile(uuid,bigint,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.family_update_profile(uuid,bigint,jsonb,jsonb),
  kopeyka_family.family_update_profile(uuid,bigint,jsonb,jsonb) to authenticated;

notify pgrst,'reload schema';
commit;
