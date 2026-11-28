create or replace function boss_private.is_staff_superadmin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select boss_private.staff_profile() ->> 'role') is not distinct from 'admin'
    and exists (
      select from auth.users
      where id = (select auth.uid())
        and raw_app_meta_data -> 'boss_superadmin' = 'true'::jsonb
    );
$$;

create function boss_private.grant_staff_superadmin(target_id text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_auth_id uuid;
begin
  if not (select boss_private.is_staff_superadmin()) then
    raise exception 'Super Admin access required' using errcode = '42501';
  end if;

  select auth_user_id into target_auth_id
  from public.users
  where id = target_id and role = 'admin' and is_active
  for update;
  if target_auth_id is null then return false; end if;

  update auth.users
  set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb)
      || pg_catalog.jsonb_build_object('boss_superadmin', true),
    updated_at = pg_catalog.now()
  where id = target_auth_id and email_confirmed_at is not null;
  return found;
end;
$$;

create function public.boss_grant_staff_superadmin(target_id text)
returns boolean
language sql
set search_path = ''
as $$ select boss_private.grant_staff_superadmin(target_id); $$;

create function boss_private.staff_superadmin_ids()
returns text[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(pg_catalog.array_agg(u.id::text), '{}'::text[])
  from public.users u join auth.users a on a.id = u.auth_user_id
  where (select boss_private.staff_can(array['hr']))
    and u.role = 'admin' and u.is_active
    and a.raw_app_meta_data -> 'boss_superadmin' = 'true'::jsonb;
$$;

create function public.boss_staff_superadmin_ids()
returns text[]
language sql
stable
set search_path = ''
as $$ select boss_private.staff_superadmin_ids(); $$;

revoke all on function boss_private.grant_staff_superadmin(text), public.boss_grant_staff_superadmin(text),
  boss_private.staff_superadmin_ids(), public.boss_staff_superadmin_ids() from public, anon;
grant execute on function boss_private.grant_staff_superadmin(text), public.boss_grant_staff_superadmin(text),
  boss_private.staff_superadmin_ids(), public.boss_staff_superadmin_ids() to authenticated;
