import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, x-client-info, content-type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_WAIT_MS = 8000;

function json(message: string, status: number) {
  return Response.json({ error: message }, { status, headers: cors });
}

function sniffImage(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6) {
    const head = new TextDecoder().decode(bytes.subarray(0, 6));
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(0, 4)) === 'RIFF' && new TextDecoder().decode(bytes.subarray(8, 12)) === 'WEBP') return 'image/webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 0x2a))) return 'image/tiff';
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(4, 8)) === 'ftyp') {
    const brand = new TextDecoder().decode(bytes.subarray(8, 12));
    if (['avif', 'avis'].includes(brand)) return 'image/avif';
    if (['heic', 'heix', 'hevc', 'mif1'].includes(brand)) return 'image/heic';
  }
  return null;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'GET') return json('Método no permitido.', 405);

  const evidenceId = new URL(req.url).searchParams.get('evidence_id');
  if (!evidenceId || evidenceId.length > 80) return json('Falta la evidencia.', 400);

  try {
    const url = Deno.env.get('SUPABASE_URL');
    const anon = Deno.env.get('SUPABASE_ANON_KEY');
    if (!url || !anon) throw new Error('Falta configurar Supabase en la función.');
    const authorization = req.headers.get('Authorization') || '';
    const db = createClient(url, anon, { global: { headers: { Authorization: authorization } } });
    const { data: { user }, error: authError } = await db.auth.getUser();
    if (authError || !user) return json('No autorizado.', 401);

    // La consulta usa el JWT del integrante para conservar las políticas RLS actuales.
    const { data: evidence, error } = await db.from('evidences').select('file_path')
      .eq('id', evidenceId).maybeSingle();
    if (error) throw error;
    if (!evidence?.file_path) return json('No tienes acceso a esta evidencia.', 404);

    const imageUrl = new URL(evidence.file_path);
    if (imageUrl.protocol !== 'https:' || imageUrl.hostname !== 'files.filebeam.xyz' || imageUrl.username || imageUrl.password) {
      return json('La evidencia no pertenece al servidor de imágenes permitido.', 400);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), MAX_WAIT_MS);
    try {
      const response = await fetch(imageUrl, { signal: controller.signal, redirect: 'error' });
      if (!response.ok || !response.body) return json(`FileBeam respondió ${response.status}.`, response.status === 404 ? 404 : 502);
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BYTES) {
          await reader.cancel();
          return json('La evidencia supera el tamaño permitido para exportación.', 413);
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      const contentType = sniffImage(bytes);
      if (!contentType) return json('FileBeam devolvió un archivo que no es una imagen válida.', 415);
      return new Response(bytes, {
        headers: {
          ...cors,
          'Content-Type': contentType,
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'AbortError';
    console.error('No se pudo leer la evidencia de FileBeam:', error);
    return json(timedOut ? 'FileBeam tardó demasiado en responder.' : 'No se pudo leer la evidencia.', timedOut ? 504 : 502);
  }
});
