import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const standardRoles = ['backend', 'frontend', 'documentor', 'member', 'gerente'];
const privilegedRoles = ['fullstack', 'admin'];
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: cors });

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
    if (authError || !user) return json({ error: 'Inicia sesión para administrar el equipo.' }, 401);

    const db = createClient(url, service);
    const { data: actor, error: actorError } = await db.from('profiles')
      .select('role,is_active').eq('id', user.id).single();
    if (actorError || !['fullstack', 'admin'].includes(actor?.role || '') || actor?.is_active !== true) {
      return json({ error: 'Solo una cuenta fullstack activa puede administrar el equipo.' }, 403);
    }

    const payload = await req.json();
    const action = payload.action || (typeof payload.active === 'boolean' ? 'active' : '');

    if (action === 'create_team') {
      const name = typeof payload.name === 'string' ? payload.name.trim() : '';
      if (name.length < 2 || name.length > 80) return json({ error: 'El nombre del equipo debe tener entre 2 y 80 caracteres.' }, 400);
      const { data: team, error } = await db.from('teams')
        .insert({ name, created_by: user.id }).select('id,name,is_active').single();
      if (error) throw error;
      return json({ team });
    }

    const userId = payload.userId;
    if (typeof userId !== 'string') return json({ error: 'Falta el integrante.' }, 400);
    const { data: target, error: targetError } = await db.from('profiles')
      .select('id,role,is_active').eq('id', userId).single();
    if (targetError || !target) return json({ error: 'No se encontró la cuenta.' }, 404);

    if (action === 'active') {
      if (userId === user.id) return json({ error: 'No puedes desactivar tu propia cuenta.' }, 400);
      if (privilegedRoles.includes(target.role)) return json({ error: 'Las cuentas fullstack están protegidas.' }, 403);
      if (typeof payload.active !== 'boolean') return json({ error: 'Estado inválido.' }, 400);
      if (target.is_active !== payload.active) {
        const { error } = await db.from('profiles').update({ is_active: payload.active }).eq('id', userId);
        if (error) throw error;
      }
      return json({ id: userId, is_active: payload.active });
    }

    if (action === 'role') {
      if (privilegedRoles.includes(target.role)) return json({ error: 'No se pueden cambiar los roles fullstack o admin desde este panel.' }, 403);
      if (!standardRoles.includes(payload.role)) return json({ error: 'El rol elegido no es válido.' }, 400);
      if (target.role !== payload.role) {
        const { error } = await db.from('profiles').update({ role: payload.role }).eq('id', userId);
        if (error) throw error;
      }
      return json({ id: userId, role: payload.role });
    }

    if (action === 'team') {
      const teamId = payload.teamId;
      if (teamId !== null && typeof teamId !== 'string') return json({ error: 'Equipo inválido.' }, 400);
      if (teamId) {
        const { data: team, error } = await db.from('teams').select('id').eq('id', teamId).eq('is_active', true).single();
        if (error || !team) return json({ error: 'El equipo no existe o está inactivo.' }, 404);
      }
      const { data: current, error: currentError } = await db.from('team_memberships')
        .select('id,team_id').eq('user_id', userId).is('valid_to', null).maybeSingle();
      if (currentError) throw currentError;
      if ((current?.team_id || null) === teamId) return json({ id: userId, teamId });

      if (current) {
        const { error } = await db.from('team_memberships').update({ valid_to: new Date().toISOString() }).eq('id', current.id);
        if (error) throw error;
      }
      if (teamId) {
        const { error } = await db.from('team_memberships').insert({ user_id: userId, team_id: teamId, assigned_by: user.id });
        if (error) throw error;
      }
      return json({ id: userId, teamId });
    }

    return json({ error: 'Acción no válida.' }, 400);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'No se pudo administrar el equipo.' }, 400);
  }
});
