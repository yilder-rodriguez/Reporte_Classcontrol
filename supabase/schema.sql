-- =====================================================
--  Reportes ClassControl - Esquema para Supabase
--  Ejecutar completo en: Supabase > SQL Editor > New query
-- =====================================================

-- 1) PERFILES (uno por usuario de Auth) ---------------------------------
create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  full_name   text not null,
  email       text,
  role        text not null default 'documentor' check (role in ('backend','frontend','documentor','fullstack','member','admin')),
  is_active   boolean not null default true,
  created_at  timestamptz not null default now()
);
alter table public.profiles add column if not exists email text;
alter table public.profiles add column if not exists is_active boolean not null default true;

-- Crea el perfil automáticamente al registrarse
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, full_name, email, role)
  values (new.id, coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email,'@',1)), new.email,
    case when new.raw_user_meta_data->>'role' in ('backend','frontend','documentor') then new.raw_user_meta_data->>'role' else 'documentor' end);
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Helper: ¿el usuario actual es admin?
create or replace function public.is_active_user()
returns boolean language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and is_active);
$$;

create or replace function public.is_admin()
returns boolean language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role in ('fullstack','admin') and is_active);
$$;

-- 2) REPORTES ------------------------------------------------------------
create table if not exists public.reports (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  weekend        date not null,                         -- sábado del fin de semana reportado
  title          text not null,
  description    text,
  status         text not null default 'enviado' check (status in ('enviado','aprobado','rechazado')),
  admin_comment  text,
  reviewed_by    uuid references public.profiles(id),
  created_at     timestamptz not null default now()
);
create index if not exists reports_weekend_idx on public.reports (weekend desc);
create index if not exists reports_user_idx    on public.reports (user_id);

-- 3) EVIDENCIAS (archivos asociados a un reporte) ------------------------
create table if not exists public.evidences (
  id          uuid primary key default gen_random_uuid(),
  report_id   uuid not null references public.reports(id) on delete cascade,
  file_path   text not null,          -- ruta dentro del bucket 'evidencias'
  file_name   text not null,
  mime_type   text,
  created_at  timestamptz not null default now()
);
create index if not exists evidences_report_idx on public.evidences (report_id);

-- 3b) Fechas límite, solicitudes de prórroga y avisos ----------------------
create table if not exists public.report_schedules (
  weekend date primary key,
  due_at timestamptz not null,
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now()
);
create table if not exists public.extension_requests (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references public.profiles(id),
  weekend date not null, reason text not null, evidence_path text not null,
  status text not null default 'pendiente' check(status in ('pendiente','aprobada','rechazada')),
  requested_at timestamptz not null default now(), reviewed_by uuid references public.profiles(id),
  reviewed_at timestamptz, approved_until timestamptz
);
create table if not exists public.email_outbox (
  id bigint generated always as identity primary key, recipient text not null, subject text not null,
  body text not null, created_at timestamptz not null default now(), sent_at timestamptz
);

alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check check (role in ('backend','frontend','documentor','fullstack','member','admin'));
alter table public.profiles alter column role set default 'documentor';

update public.profiles p set email = u.email from auth.users u where p.id = u.id and p.email is distinct from u.email;

create or replace function public.is_active_user()
returns boolean language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and is_active);
$$;

create or replace function public.is_admin()
returns boolean language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role in ('fullstack','admin') and is_active);
$$;

alter table public.report_schedules enable row level security;
alter table public.extension_requests enable row level security;
alter table public.email_outbox enable row level security;
grant select on public.report_schedules to authenticated;
grant insert, update on public.report_schedules to authenticated;
grant select, insert on public.extension_requests to authenticated;
grant update on public.extension_requests to authenticated;
drop policy if exists "schedules_read" on public.report_schedules;
create policy "schedules_read" on public.report_schedules for select to authenticated using (public.is_active_user());
drop policy if exists "schedules_admin_write" on public.report_schedules;
create policy "schedules_admin_write" on public.report_schedules for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "extensions_read" on public.extension_requests;
create policy "extensions_read" on public.extension_requests for select to authenticated using ((user_id = auth.uid() and public.is_active_user()) or public.is_admin());
drop policy if exists "extensions_create" on public.extension_requests;
create policy "extensions_create" on public.extension_requests for insert to authenticated with check (
  user_id = auth.uid() and public.is_active_user() and status = 'pendiente' and evidence_path like auth.uid()::text || '/prorrogas/%'
);
drop policy if exists "extensions_admin_update" on public.extension_requests;
create policy "extensions_admin_update" on public.extension_requests for update to authenticated using (public.is_admin()) with check (public.is_admin());

create or replace function public.review_extension(p_id uuid, p_approve boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Solo fullstack puede revisar'; end if;
  update public.extension_requests set status = case when p_approve then 'aprobada' else 'rechazada' end,
    reviewed_by = auth.uid(), reviewed_at = now(), approved_until = case when p_approve then now() + interval '1 day' else null end
    where id = p_id and status = 'pendiente';
end $$;

-- Asignar manualmente fullstack a cada administrador después de su registro.
-- update public.profiles set role='fullstack' where id=(select id from auth.users where email='correo@ejemplo.com');

-- 4) PERMISOS POR COLUMNA (el miembro no puede auto-aprobarse) -----------
revoke insert, update on public.reports from authenticated;
grant  select, delete on public.reports to authenticated;
grant  insert (weekend, title, description) on public.reports to authenticated;
grant  update (weekend, title, description) on public.reports to authenticated;

-- Revisión del admin mediante función segura
create or replace function public.review_report(p_id uuid, p_status text, p_comment text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Solo un administrador puede revisar'; end if;
  if p_status not in ('aprobado','rechazado','enviado') then raise exception 'Estado inválido'; end if;
  update public.reports
     set status = p_status, admin_comment = p_comment, reviewed_by = auth.uid()
   where id = p_id;
end $$;

-- 5) ROW LEVEL SECURITY --------------------------------------------------
alter table public.profiles  enable row level security;
alter table public.reports   enable row level security;
alter table public.evidences enable row level security;

-- profiles
drop policy if exists "profiles_select" on public.profiles;
create policy "profiles_select" on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_admin());

-- reports
drop policy if exists "reports_select" on public.reports;
drop policy if exists "reports_insert" on public.reports;
drop policy if exists "reports_update" on public.reports;
drop policy if exists "reports_delete" on public.reports;
create policy "reports_select" on public.reports for select to authenticated
  using ((user_id = auth.uid() and public.is_active_user()) or public.is_admin());
create policy "reports_insert" on public.reports for insert to authenticated
  with check (user_id = auth.uid() and public.is_active_user() and (
    not exists (select 1 from public.report_schedules s where s.weekend = reports.weekend and s.due_at < now())
    or exists (select 1 from public.extension_requests x where x.user_id = auth.uid()
      and x.weekend = reports.weekend and x.status = 'aprobada' and x.approved_until >= now())
  ));
create policy "reports_update" on public.reports for update to authenticated
  using (user_id = auth.uid() and public.is_active_user() and status <> 'aprobado');
create policy "reports_delete" on public.reports for delete to authenticated
  using ((user_id = auth.uid() and public.is_active_user() and status <> 'aprobado') or public.is_admin());

-- evidences
drop policy if exists "evidences_select" on public.evidences;
drop policy if exists "evidences_insert" on public.evidences;
drop policy if exists "evidences_delete" on public.evidences;
create policy "evidences_select" on public.evidences for select to authenticated
  using (exists (select 1 from public.reports r
                 where r.id = report_id and ((r.user_id = auth.uid() and public.is_active_user()) or public.is_admin())));
create policy "evidences_insert" on public.evidences for insert to authenticated
  with check (exists (select 1 from public.reports r
                      where r.id = report_id and r.user_id = auth.uid() and public.is_active_user()));
create policy "evidences_delete" on public.evidences for delete to authenticated
  using (exists (select 1 from public.reports r
                      where r.id = report_id and ((r.user_id = auth.uid() and public.is_active_user() and r.status <> 'aprobado') or public.is_admin())));

-- 6) STORAGE (bucket privado para los archivos) --------------------------
insert into storage.buckets (id, name, public)
values ('evidencias', 'evidencias', false)
on conflict (id) do nothing;
update storage.buckets set file_size_limit = 10485760 where id = 'evidencias';

drop policy if exists "evid_storage_insert" on storage.objects;
drop policy if exists "evid_storage_select" on storage.objects;
drop policy if exists "evid_storage_delete" on storage.objects;

-- Cada usuario sube dentro de su carpeta: <user_id>/<report_id>/archivo
create policy "evid_storage_insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'evidencias' and public.is_active_user() and (storage.foldername(name))[1] = auth.uid()::text);
create policy "evid_storage_select" on storage.objects for select to authenticated
  using (bucket_id = 'evidencias' and (((storage.foldername(name))[1] = auth.uid()::text and public.is_active_user()) or public.is_admin()));
create policy "evid_storage_delete" on storage.objects for delete to authenticated
  using (bucket_id = 'evidencias' and (((storage.foldername(name))[1] = auth.uid()::text and public.is_active_user()) or public.is_admin()));

-- 7) HACER FULLSTACK A LA CUENTA INICIAL (después de crearla en Auth > Users)
-- update public.profiles set role = 'fullstack' where id = (select id from auth.users where email = 'correo-del-fullstack@ejemplo.com');
