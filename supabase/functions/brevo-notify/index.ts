import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });

  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const anon = Deno.env.get('SUPABASE_ANON_KEY')!;
    const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const apiKey = Deno.env.get('BREVO_API_KEY')!;
    const fromEmail = Deno.env.get('BREVO_SENDER_EMAIL')!;
    const fromName = Deno.env.get('BREVO_SENDER_NAME') || 'ClassControl';

    const jwt = req.headers.get('Authorization') || '';
    const auth = createClient(url, anon, { global: { headers: { Authorization: jwt } } });

    const { data: { user }, error: authError } = await auth.auth.getUser();
    if (authError || !user) return new Response('No autorizado', { status: 401, headers: cors });

    const db = createClient(url, service);
    const { data: profile } = await db.from('profiles').select('role,full_name').eq('id', user.id).single();
    const { action, reportId, weekend, dueAt } = await req.json();

    if (action === 'report_submitted') {
      if (profile?.role === 'gerente') return new Response('El rol gerente solo puede consultar y exportar reportes.', { status: 403, headers: cors });
      if (!reportId) return new Response('Falta reportId', { status: 400, headers: cors });

      const { data: report } = await db.from('reports').select('weekend,title,user_id').eq('id', reportId).single();
      if (!report || report.user_id !== user.id) return new Response('Reporte no válido', { status: 403, headers: cors });

      const { data: admins } = await db.from('profiles').select('id,full_name').in('role', ['fullstack', 'admin']);
      const recipients = [];

      for (const admin of admins || []) {
        const { data } = await db.auth.admin.getUserById(admin.id);
        if (data.user?.email) {
          recipients.push({ email: data.user.email, name: admin.full_name });
        }
      }

      await sendMail(apiKey, fromEmail, fromName, recipients, `Reporte recibido: ${report.title}`, `${profile?.full_name || 'Un integrante'} entregó el reporte de la semana ${report.weekend}.`);

    } else if (action === 'missing_members') {
      if (!['fullstack', 'admin'].includes(profile?.role || '')) return new Response('Solo fullstack', { status: 403, headers: cors });
      if (!weekend) return new Response('Falta weekend', { status: 400, headers: cors });

      const [{ data: members }, { data: reports }] = await Promise.all([
        db.from('profiles').select('id,full_name,role').not('role', 'in', '(fullstack,admin,gerente)'),
        db.from('reports').select('user_id').eq('weekend', weekend)
      ]);

      const delivered = new Set((reports || []).map(r => r.user_id));
      const missing = (members || []).filter(m => !delivered.has(m.id));

      const recipients = [];
      for (const member of missing) {
        const { data } = await db.auth.admin.getUserById(member.id);
        if (data.user?.email) {
          recipients.push({ email: data.user.email, name: member.full_name });
        }
      }

      await sendMail(apiKey, fromEmail, fromName, recipients, `Reporte pendiente: semana ${weekend}`, `Aún no aparece tu reporte de la semana ${weekend}. Si tienes inconvenientes, comunícate directamente con el equipo fullstack.`);

      const { data: admins } = await db.from('profiles').select('id,full_name').in('role', ['fullstack', 'admin']);
      const adminRecipients = [];

      for (const admin of admins || []) {
        const { data } = await db.auth.admin.getUserById(admin.id);
        if (data.user?.email) {
          adminRecipients.push({ email: data.user.email, name: admin.full_name });
        }
      }

      await sendMail(apiKey, fromEmail, fromName, adminRecipients, `Integrantes sin reporte: semana ${weekend}`, missing.length ? `Faltan: ${missing.map(m => m.full_name).join(', ')}.` : 'Todos los integrantes entregaron.');

    } else if (action === 'deadline_reminder') {
      if (!['fullstack', 'admin'].includes(profile?.role || '')) return new Response('Solo fullstack', { status: 403, headers: cors });
      if (!weekend || !dueAt) return new Response('Falta la fecha límite', { status: 400, headers: cors });

      const { data: members } = await db.from('profiles').select('id,full_name').not('role', 'in', '(fullstack,admin,gerente)');
      const recipients = [];

      for (const member of members || []) {
        const { data } = await db.auth.admin.getUserById(member.id);
        if (data.user?.email) {
          recipients.push({ email: data.user.email, name: member.full_name });
        }
      }

      await sendMail(apiKey, fromEmail, fromName, recipients, `Fecha límite de reporte: semana ${weekend}`, `Recuerda enviar tu reporte semanal antes del ${new Date(dueAt).toLocaleString('es-CO', { timeZone: 'America/Bogota' })}.`);

    } else {
      return new Response('Acción no válida', { status: 400, headers: cors });
    }

    return Response.json({ ok: true }, { headers: cors });

  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500, headers: cors });
  }
});

async function sendMail(apiKey: string, sender: string, senderName: string, to: Array<{ email: string; name: string }>, subject: string, text: string) {
  if (!to.length) return;

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'content-type': 'application/json',
      accept: 'application/json'
    },
    body: JSON.stringify({
      sender: { email: sender, name: senderName },
      to,
      subject,
      textContent: text
    })
  });

  if (!response.ok) {
    throw new Error(`Brevo respondió ${response.status}: ${await response.text()}`);
  }
}
