-- Aplica en proyectos existentes para limitar las evidencias nuevas a 10 imágenes.
create or replace function public.enforce_evidence_image_limit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  image_count integer;
begin
  if new.mime_type is null or new.mime_type not like 'image/%' then
    raise exception 'Solo se permiten imágenes como evidencia';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.report_id::text, 0));
  select count(*) into image_count from public.evidences where report_id = new.report_id;
  if image_count >= 10 then
    raise exception 'Un reporte admite máximo 10 imágenes';
  end if;
  return new;
end $$;

drop trigger if exists evidences_image_limit on public.evidences;
create trigger evidences_image_limit before insert on public.evidences
for each row execute function public.enforce_evidence_image_limit();

drop policy if exists "evidences_insert" on public.evidences;
revoke insert on public.evidences from authenticated;

drop policy if exists "extensions_create" on public.extension_requests;
create policy "extensions_create" on public.extension_requests for insert to authenticated with check (
  user_id = auth.uid() and public.is_active_user() and status = 'pendiente' and
  (evidence_path like auth.uid()::text || '/prorrogas/%' or evidence_path like 'https://files.filebeam.xyz/%')
);
