import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { analyzeCode, analyzeReport } from './gemini.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, x-client-info, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const MAX_REQUEST_BYTES = 160 * 1024;
const MAX_CODE_CHARS = 30_000;
const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_WAIT_MS = 8_000;

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: cors });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Error inesperado al analizar el contenido.';
}

async function readJsonBody(req: Request): Promise<unknown> {
  if (!req.body) throw new Error('La solicitud está vacía.');
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      await reader.cancel();
      throw new Error('La solicitud supera el tamaño permitido.');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder().decode(bytes));
}

function imageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6) {
    const signature = new TextDecoder().decode(bytes.subarray(0, 6));
    if (signature === 'GIF87a' || signature === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(0, 4)) === 'RIFF' &&
      new TextDecoder().decode(bytes.subarray(8, 12)) === 'WEBP') return 'image/webp';
  return null;
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

async function readImage(response: Response): Promise<{ mimeType: string; data: string; size: number }> {
  if (!response.ok || !response.body) throw new Error(`Servidor de imagen respondió ${response.status}.`);
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > MAX_IMAGE_BYTES) throw new Error('Imagen demasiado grande.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_IMAGE_BYTES) {
      await reader.cancel();
      throw new Error('Imagen demasiado grande.');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  const mimeType = imageMime(bytes);
  if (!mimeType) throw new Error('El archivo no es una imagen compatible.');
  return { mimeType, data: base64(bytes), size };
}

async function downloadImage(path: string, supabaseUrl: string, db: ReturnType<typeof createClient>) {
  let imageUrl: URL;
  try { imageUrl = new URL(path); } catch {
    const { data, error } = await db.storage.from('evidencias').createSignedUrl(path, 60);
    if (error || !data?.signedUrl) throw new Error('No se pudo abrir la evidencia de almacenamiento.');
    imageUrl = new URL(data.signedUrl);
    if (imageUrl.origin !== new URL(supabaseUrl).origin) throw new Error('La evidencia no pertenece al almacenamiento del proyecto.');
  }
  if (imageUrl.protocol !== 'https:' || imageUrl.username || imageUrl.password) throw new Error('URL de evidencia no válida.');
  if (imageUrl.hostname !== 'files.filebeam.xyz' && imageUrl.origin !== new URL(supabaseUrl).origin) {
    throw new Error('La evidencia no pertenece a FileBeam ni al almacenamiento del proyecto.');
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MAX_IMAGE_WAIT_MS);
  try {
    const response = await fetch(imageUrl, { signal: controller.signal, redirect: 'error' });
    return await readImage(response);
  } finally {
    clearTimeout(timeout);
  }
}

serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);
  if (Number(req.headers.get('content-length') || 0) > MAX_REQUEST_BYTES) return json({ error: 'La solicitud supera el tamaño permitido.' }, 413);

  try {
    const url = Deno.env.get('SUPABASE_URL');
    const anon = Deno.env.get('SUPABASE_ANON_KEY');
    const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !anon || !service) throw new Error('Falta configurar Supabase para la función.');

    const authorization = req.headers.get('Authorization') || '';
    if (!authorization.startsWith('Bearer ')) return json({ error: 'No autorizado.' }, 401);
    const auth = createClient(url, anon, { global: { headers: { Authorization: authorization } } });
    const { data: { user }, error: authError } = await auth.auth.getUser();
    if (authError || !user) return json({ error: 'No autorizado.' }, 401);

    // La clave de servicio solo se usa para leer el rol de quien ya fue autenticado.
    const serviceDb = createClient(url, service);
    const { data: profile, error: profileError } = await serviceDb.from('profiles')
      .select('role,is_active').eq('id', user.id).maybeSingle();
    if (profileError) throw profileError;
    if (profile?.role !== 'fullstack' || profile.is_active !== true) {
      return json({ error: 'Este módulo está disponible únicamente para cuentas Full Stack activas.' }, 403);
    }

    let body: unknown;
    try { body = await readJsonBody(req); }
    catch (error) {
      const message = errorMessage(error);
      return json({ error: message.includes('supera el tamaño') ? message : 'El contenido de la solicitud no es JSON válido.' }, message.includes('supera el tamaño') ? 413 : 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Solicitud no válida.' }, 400);
    const payload = body as Record<string, unknown>;

    if (payload.type === 'code') {
      if (typeof payload.code !== 'string' || !payload.code.trim()) return json({ error: 'Pega el código que quieres analizar.' }, 400);
      if (payload.code.length > MAX_CODE_CHARS) return json({ error: `El código supera el límite de ${MAX_CODE_CHARS} caracteres.` }, 413);
      const result = await analyzeCode(payload.code);
      return json({ result, notice: 'Análisis de código fuente.' });
    }

    if (payload.type !== 'report' || typeof payload.reportId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.reportId)) {
      return json({ error: 'Selecciona un reporte válido o el tipo de análisis correcto.' }, 400);
    }

    // Las consultas de reportes y evidencias conservan el JWT y las políticas RLS existentes.
    const { data: report, error: reportError } = await auth.from('reports')
      .select('id,title,description,weekend').eq('id', payload.reportId).maybeSingle();
    if (reportError) throw reportError;
    if (!report) return json({ error: 'No se encontró el reporte o no tienes acceso a él.' }, 404);
    const { data: evidences, error: evidenceError } = await auth.from('evidences')
      .select('id,file_path,created_at').eq('report_id', report.id).order('created_at', { ascending: true });
    if (evidenceError) throw evidenceError;

    let bytesTotal = 0;
    let skipped = 0;
    const images: Array<{ mimeType: string; data: string }> = [];
    for (const evidence of (evidences || []).slice(0, MAX_IMAGES)) {
      try {
        const image = await downloadImage(String(evidence.file_path || ''), url, auth);
        if (bytesTotal + image.size > MAX_TOTAL_IMAGE_BYTES) { skipped++; continue; }
        bytesTotal += image.size;
        images.push({ mimeType: image.mimeType, data: image.data });
      } catch (error) {
        skipped++;
        console.warn('Se omitió una evidencia que no se pudo leer para el análisis.', errorMessage(error));
      }
    }
    const totalEvidence = evidences?.length || 0;
    if (totalEvidence > MAX_IMAGES) skipped += totalEvidence - MAX_IMAGES;
    const result = await analyzeReport({
      title: String(report.title || ''),
      description: String(report.description || '').slice(0, 25_000),
      weekend: String(report.weekend || ''),
    }, images);
    const notice = images.length
      ? `Se analizaron el reporte y ${images.length} imagen(es) de evidencia${skipped ? `; se omitieron ${skipped} archivo(s) que no pudieron leerse o excedían los límites` : ''}.`
      : `Se analizó el texto del reporte. No se pudieron incluir imágenes${totalEvidence ? ` (${skipped} omitida(s))` : ' porque no tiene evidencias adjuntas'}.`;
    return json({ result, notice });
  } catch (error) {
    console.error('Falló el módulo de análisis IA.', errorMessage(error));
    const message = errorMessage(error);
    if (message === 'GEMINI_AUTH_ERROR') return json({ error: 'Google rechazó la clave. Reemplaza GEMINI_API_KEY en Supabase por una clave válida.' }, 502);
    if (message === 'GEMINI_REQUEST_ERROR') return json({ error: 'Gemini rechazó el formato del análisis. Revisa los registros de ai-detector en Supabase.' }, 502);
    if (message === 'GEMINI_MODEL_ERROR') return json({ error: 'Gemini no reconoció el modelo configurado. Revisa el modelo y los registros de ai-detector.' }, 502);
    if (message === 'GEMINI_QUOTA_ERROR') return json({ error: 'Gemini alcanzó el límite de uso. Revisa la cuota de la API y vuelve a intentar.' }, 429);
    if (message === 'GEMINI_UPSTREAM_ERROR') return json({ error: 'Gemini no respondió correctamente. Revisa los registros de ai-detector en Supabase.' }, 502);
    const missingKey = /Falta configurar el secreto GEMINI_API_KEY/.test(message);
    return json({ error: missingKey ? message : 'No se pudo completar el análisis. Revisa los registros de ai-detector en Supabase.' }, missingKey ? 503 : 500);
  }
});
