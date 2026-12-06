-- Agrega el rol de gerente de reportes con permisos de solo lectura.
alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check
  check (role in ('backend','frontend','documentor','fullstack','member','admin','gerente'));

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, full_name, email, role)
  values (new.id, coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email,'@',1)), new.email,
    case when new.raw_user_meta_data->>'role' in ('backend','frontend','documentor')
      then new.raw_user_meta_data->>'role' else 'documentor' end);
  return new;
end $$;

create or replace function public.is_report_manager()
returns boolean language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'gerente' and is_active);
$$;
create or replace view public.report_people with (security_barrier = true) as
  select id, full_name, role, is_active from public.profiles
  where public.is_admin() or public.is_report_manager();
grant select on public.report_people to authenticated;

drop policy if exists "schedules_read" on public.report_schedules;
create policy "schedules_read" on public.report_schedules for select to authenticated
  using (public.is_active_user() and not public.is_report_manager());
drop policy if exists "extensions_read" on public.extension_requests;
create policy "extensions_read" on public.extension_requests for select to authenticated
  using ((user_id = auth.uid() and public.is_active_user() and not public.is_report_manager()) or public.is_admin());

drop policy if exists "profiles_select" on public.profiles;
create policy "profiles_select" on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_admin());

drop policy if exists "reports_select" on public.reports;
create policy "reports_select" on public.reports for select to authenticated
  using ((user_id = auth.uid() and public.is_active_user()) or public.is_admin() or public.is_report_manager());
drop policy if exists "reports_insert" on public.reports;
create policy "reports_insert" on public.reports for insert to authenticated
  with check (user_id = auth.uid() and public.is_active_user() and not public.is_report_manager() and (
    not exists (select 1 from public.report_schedules s where s.weekend = reports.weekend and s.due_at < now())
    or exists (select 1 from public.extension_requests x where x.user_id = auth.uid()
      and x.weekend = reports.weekend and x.status = 'aprobada' and x.approved_until >= now())
  ));
drop policy if exists "reports_update" on public.reports;
create policy "reports_update" on public.reports for update to authenticated
  using (user_id = auth.uid() and public.is_active_user() and not public.is_report_manager() and status <> 'aprobado');
drop policy if exists "reports_delete" on public.reports;
create policy "reports_delete" on public.reports for delete to authenticated
  using ((user_id = auth.uid() and public.is_active_user() and not public.is_report_manager() and status <> 'aprobado') or public.is_admin());

drop policy if exists "evidences_select" on public.evidences;
create policy "evidences_select" on public.evidences for select to authenticated
  using (exists (select 1 from public.reports r where r.id = report_id and
    ((r.user_id = auth.uid() and public.is_active_user()) or public.is_admin() or public.is_report_manager())));
drop policy if exists "evidences_delete" on public.evidences;
create policy "evidences_delete" on public.evidences for delete to authenticated
  using (exists (select 1 from public.reports r where r.id = report_id and
    ((r.user_id = auth.uid() and public.is_active_user() and not public.is_report_manager() and r.status <> 'aprobado') or public.is_admin())));
drop policy if exists "evidences_insert" on public.evidences;
revoke insert on public.evidences from authenticated;

drop policy if exists "extensions_create" on public.extension_requests;
create policy "extensions_create" on public.extension_requests for insert to authenticated with check (
  user_id = auth.uid() and public.is_active_user() and not public.is_report_manager() and status = 'pendiente' and
  (evidence_path like auth.uid()::text || '/prorrogas/%' or evidence_path like 'https://files.filebeam.xyz/%')
);

drop policy if exists "team_memberships_read" on public.team_memberships;
create policy "team_memberships_read" on public.team_memberships for select to authenticated
  using (public.is_active_user() and (user_id = auth.uid() or public.is_admin() or public.is_report_manager()));

drop policy if exists "evid_storage_insert" on storage.objects;
drop policy if exists "evid_storage_select" on storage.objects;
drop policy if exists "evid_storage_delete" on storage.objects;
create policy "evid_storage_insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'evidencias' and public.is_active_user() and not public.is_report_manager()
    and (storage.foldername(name))[1] = auth.uid()::text);
create policy "evid_storage_select" on storage.objects for select to authenticated
  using (bucket_id = 'evidencias' and (((storage.foldername(name))[1] = auth.uid()::text and public.is_active_user())
    or public.is_admin() or (public.is_report_manager() and exists (
      select 1 from public.evidences e join public.reports r on r.id=e.report_id where e.file_path=storage.objects.name
    ))));
create policy "evid_storage_delete" on storage.objects for delete to authenticated
  using (bucket_id = 'evidencias' and not public.is_report_manager()
    and (((storage.foldername(name))[1] = auth.uid()::text and public.is_active_user()) or public.is_admin()));
