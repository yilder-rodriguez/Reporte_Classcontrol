import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' };
serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!, anon = Deno.env.get('SUPABASE_ANON_KEY')!, service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const auth = createClient(url, anon, { global: { headers: { Authorization: req.headers.get('Authorization') || '' } } });
    const { data: { user }, error } = await auth.auth.getUser();
    if (error || !user) return new Response('No autorizado', { status: 401, headers: cors });
    const { action, sessionKey } = await req.json();
    if (typeof sessionKey !== 'string' || sessionKey.length < 20 || sessionKey.length > 100) return new Response('Sesión no válida', { status: 400, headers: cors });
    const db = createClient(url, service);
    if (action === 'register') {
      const { error: writeError } = await db.from('active_user_sessions').upsert({ user_id: user.id, session_key: sessionKey, updated_at: new Date().toISOString() });
      if (writeError) throw writeError;
      return Response.json({ active: true }, { headers: cors });
    }
    if (action === 'check') {
      const { data, error: readError } = await db.from('active_user_sessions').select('session_key').eq('user_id', user.id).maybeSingle();
      if (readError) throw readError;
      return Response.json({ active: data?.session_key === sessionKey }, { headers: cors });
    }
    return new Response('Acción no válida', { status: 400, headers: cors });
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500, headers: cors });
  }
});
