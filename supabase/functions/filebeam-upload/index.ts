import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_REPORT_IMAGES = 10;

function sniffImage(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((value, i) => bytes[i] === value)) return 'image/png';
  const head = new TextDecoder().decode(bytes.subarray(0, 6));
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(0, 4)) === 'RIFF' && new TextDecoder().decode(bytes.subarray(8, 12)) === 'WEBP') return 'image/webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 0x2a))) return 'image/tiff';
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(4, 8)) === 'ftyp') {
    const brand = new TextDecoder().decode(bytes.subarray(8, 12));
    if (['avif', 'avis', 'heic', 'heix', 'hevc', 'mif1'].includes(brand)) return brand.startsWith('hei') ? 'image/heic' : 'image/avif';
  }
  return null;
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: cors });
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);

  try {
    const url = Deno.env.get('SUPABASE_URL');
    const anon = Deno.env.get('SUPABASE_ANON_KEY');
    const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !anon || !service) throw new Error('Falta configurar Supabase en la función.');

    const authorization = req.headers.get('Authorization') || '';
    const auth = createClient(url, anon, { global: { headers: { Authorization: authorization } } });
    const { data: { user }, error: authError } = await auth.auth.getUser();
    if (authError || !user) return json({ error: 'No autorizado.' }, 401);

    const db = createClient(url, service);
    const { data: profile, error: profileError } = await db.from('profiles')
      .select('is_active,role').eq('id', user.id).single();
    if (profileError || !profile || !profile.is_active) return json({ error: 'La cuenta no está activa.' }, 403);
    if (profile.role === 'gerente') return json({ error: 'El rol gerente solo puede consultar y exportar reportes.' }, 403);

    const form = await req.formData();
    const file = form.get('file');
    const purpose = form.get('purpose');
    if (!(file instanceof File)) return json({ error: 'Falta el archivo de imagen.' }, 400);
    if (file.size === 0 || file.size > MAX_BYTES) return json({ error: 'Cada imagen debe pesar entre 1 byte y 10 MB.' }, 400);

    const bytes = new Uint8Array(await file.arrayBuffer());
    const mimeType = sniffImage(bytes);
    if (!mimeType) return json({ error: 'El archivo no tiene un formato de imagen permitido.' }, 400);

    let reportId: string | null = null;
    if (purpose === 'report') {
      const requestedReportId = form.get('reportId');
      if (typeof requestedReportId !== 'string' || !requestedReportId) return json({ error: 'Falta el reporte.' }, 400);
      reportId = requestedReportId;
      const { data: report, error: reportError } = await db.from('reports')
        .select('id,user_id,status').eq('id', reportId).single();
      if (reportError || !report || report.user_id !== user.id || report.status === 'aprobado') {
        return json({ error: 'No puedes adjuntar imágenes a este reporte.' }, 403);
      }
      const { count, error: countError } = await db.from('evidences')
        .select('id', { count: 'exact', head: true }).eq('report_id', reportId);
      if (countError) throw countError;
      if ((count || 0) >= MAX_REPORT_IMAGES) return json({ error: `El reporte ya alcanzó el máximo de ${MAX_REPORT_IMAGES} imágenes.` }, 400);
    } else if (purpose === 'extension') {
      const weekend = form.get('weekend');
      if (typeof weekend !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(weekend)) {
        return json({ error: 'La semana de la prórroga no es válida.' }, 400);
      }
      const { data: schedule, error: scheduleError } = await db.from('report_schedules')
        .select('due_at').eq('weekend', weekend).maybeSingle();
      if (scheduleError) throw scheduleError;
      if (!schedule || new Date(schedule.due_at).getTime() >= Date.now()) {
        return json({ error: 'Solo puedes solicitar una prórroga después de vencer el plazo.' }, 403);
      }
      const [{ count: reportCount, error: reportError }, { count: extensionCount, error: extensionError }] = await Promise.all([
        db.from('reports').select('id', { count: 'exact', head: true }).eq('user_id', user.id).eq('weekend', weekend),
        db.from('extension_requests').select('id', { count: 'exact', head: true }).eq('user_id', user.id).eq('weekend', weekend),
      ]);
      if (reportError) throw reportError;
      if (extensionError) throw extensionError;
      if ((reportCount || 0) > 0) return json({ error: 'Ya entregaste el reporte de esa semana.' }, 403);
      if ((extensionCount || 0) > 0) return json({ error: 'Ya existe una solicitud de prórroga para esa semana.' }, 403);
    } else {
      return json({ error: 'Tipo de carga no válido.' }, 400);
    }

    const upload = new FormData();
    upload.append('file', new Blob([bytes], { type: mimeType }), file.name || 'evidencia');
    const response = await fetch('https://api.filebeam.xyz/', { method: 'POST', body: upload });
    const responseText = (await response.text()).trim();
    if (!response.ok) throw new Error(`Filebeam respondió ${response.status}: ${responseText.slice(0, 300)}`);

    let imageUrl = responseText;
    try {
      const parsed = JSON.parse(responseText);
      imageUrl = typeof parsed === 'string' ? parsed : parsed.url || parsed.link || parsed.data || '';
    } catch { /* Filebeam documenta una URL como texto plano. */ }
    const parsedUrl = new URL(imageUrl);
    if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'files.filebeam.xyz') {
      throw new Error('Filebeam devolvió una dirección de imagen inesperada.');
    }
    if (reportId) {
      const { error: insertError } = await db.from('evidences').insert({
        report_id: reportId,
        file_path: parsedUrl.toString(),
        file_name: file.name.slice(0, 255) || 'evidencia',
        mime_type: mimeType,
      });
      if (insertError) throw new Error(`La imagen se subió, pero no se pudo guardar en el reporte: ${insertError.message}`);
    }
    return json({ url: parsedUrl.toString(), mimeType });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'No se pudo subir la imagen.';
    return json({ error: message }, 502);
  }
});
