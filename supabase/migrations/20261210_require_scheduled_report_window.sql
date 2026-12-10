-- Solo se aceptan reportes para semanas programadas por el equipo.
-- La ventana abre el sábado en America/Bogota y cierra en due_at,
-- salvo que el integrante tenga una prórroga aprobada vigente.
drop policy if exists "reports_insert" on public.reports;
create policy "reports_insert" on public.reports for insert to authenticated
with check (
  user_id = auth.uid()
  and public.is_active_user()
  and not public.is_report_manager()
  and exists (
    select 1
    from public.report_schedules s
    where s.weekend = reports.weekend
      and s.weekend <= (now() at time zone 'America/Bogota')::date
      and (
        s.due_at >= now()
        or exists (
          select 1
          from public.extension_requests x
          where x.user_id = auth.uid()
            and x.weekend = reports.weekend
            and x.status = 'aprobada'
            and x.approved_until >= now()
        )
      )
  )
);
