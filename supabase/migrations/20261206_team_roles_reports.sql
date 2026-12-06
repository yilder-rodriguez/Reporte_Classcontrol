create table if not exists public.teams (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  is_active boolean not null default true,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now()
);

create table if not exists public.team_memberships (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  team_id uuid not null references public.teams(id),
  valid_from timestamptz not null default now(),
  valid_to timestamptz,
  assigned_by uuid references public.profiles(id)
);
create unique index if not exists team_memberships_one_current_idx
  on public.team_memberships(user_id) where valid_to is null;

alter table public.reports add column if not exists role_snapshot text;
alter table public.reports add column if not exists team_name_snapshot text;
update public.reports r set role_snapshot = p.role
  from public.profiles p where p.id = r.user_id and r.role_snapshot is null;
update public.reports set role_snapshot = 'documentor' where role_snapshot is null;
update public.reports set team_name_snapshot = 'Sin equipo' where team_name_snapshot is null;
alter table public.reports alter column role_snapshot set default 'documentor';
alter table public.reports alter column role_snapshot set not null;
alter table public.reports alter column team_name_snapshot set default 'Sin equipo';
alter table public.reports alter column team_name_snapshot set not null;

create or replace function public.snapshot_report_team_role()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  select p.role into new.role_snapshot from public.profiles p where p.id = new.user_id;
  select t.name into new.team_name_snapshot
    from public.team_memberships m join public.teams t on t.id = m.team_id
    where m.user_id = new.user_id and m.valid_to is null and m.valid_from <= now() and t.is_active
    order by m.valid_from desc limit 1;
  new.role_snapshot := coalesce(new.role_snapshot, 'documentor');
  new.team_name_snapshot := coalesce(new.team_name_snapshot, 'Sin equipo');
  return new;
end $$;
drop trigger if exists reports_snapshot_team_role on public.reports;
create trigger reports_snapshot_team_role before insert on public.reports
for each row execute function public.snapshot_report_team_role();

alter table public.teams enable row level security;
alter table public.team_memberships enable row level security;
grant select on public.teams, public.team_memberships to authenticated;
revoke insert, update, delete on public.teams, public.team_memberships from authenticated;
drop policy if exists "teams_active_read" on public.teams;
create policy "teams_active_read" on public.teams for select to authenticated
  using (public.is_active_user() and (is_active or public.is_admin()));
drop policy if exists "team_memberships_read" on public.team_memberships;
create policy "team_memberships_read" on public.team_memberships for select to authenticated
  using (public.is_active_user() and (user_id = auth.uid() or public.is_admin()));
