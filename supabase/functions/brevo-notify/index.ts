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

      const { data: report } = await db.from('reports').select('weekend,title,user_id,created_at').eq('id', reportId).single();
      if (!report || report.user_id !== user.id) return new Response('Reporte no válido', { status: 403, headers: cors });

      const { data: admins } = await db.from('profiles').select('id,full_name').in('role', ['fullstack', 'admin']);
      const recipients = [];

      for (const admin of admins || []) {
        const { data } = await db.auth.admin.getUserById(admin.id);
        if (data.user?.email) {
          recipients.push({ email: data.user.email, name: admin.full_name });
        }
      }

      await sendMail(apiKey, fromEmail, fromName, recipients, `Reporte recibido: ${report.title}`, `<p style="margin:0 0 16px">Hola equipo fullstack,</p><p><strong>${escapeHtml(profile?.full_name || 'Un integrante')}</strong> entregó su reporte de la semana <strong>${report.weekend}</strong>.</p><p>Reporte: ${escapeHtml(report.title)}<br>Fecha y hora: ${new Date(report.created_at).toLocaleString('es-CO', { timeZone: 'America/Bogota' })}</p><p style="color:#64748b">ClassControl · Aviso automático</p>`);

    } else if (action === 'missing_members') {
      if (!['fullstack', 'admin'].includes(profile?.role || '')) return new Response('Solo fullstack', { status: 403, headers: cors });
      if (!weekend) return new Response('Falta weekend', { status: 400, headers: cors });

      const [{ data: members }, { data: reports }, { data: requests }] = await Promise.all([
        db.from('profiles').select('id,full_name,role').eq('is_active', true).not('role', 'in', '(fullstack,admin,gerente)'),
        db.from('reports').select('user_id').eq('weekend', weekend),
        db.from('extension_requests').select('user_id').eq('weekend', weekend)
      ]);

      const delivered = new Set((reports || []).map(r => r.user_id));
      const requested = new Set((requests || []).map(r => r.user_id));
      const missing = (members || []).filter(m => !delivered.has(m.id) && !requested.has(m.id));

      const recipients = [];
      for (const member of missing) {
        const { data } = await db.auth.admin.getUserById(member.id);
        if (data.user?.email) {
          recipients.push({ email: data.user.email, name: member.full_name });
        }
      }

      await sendMail(apiKey, fromEmail, fromName, recipients, `¿Ya enviaste tu reporte? · Semana ${weekend}`, `<p>Hola,</p><p>Aún no aparece tu reporte de la semana <strong>${weekend}</strong>. Si ya lo enviaste, puedes ignorar este mensaje.</p><p>Si tienes una excusa válida, solicita al equipo fullstack permiso para subir el reporte y sus evidencias. Cuando registres una solicitud o entregues el reporte, dejarás de aparecer entre los pendientes de esta semana.</p><p style="color:#64748b">ClassControl · Aviso automático</p>`);

      const { data: admins } = await db.from('profiles').select('id,full_name').in('role', ['fullstack', 'admin']);
      const adminRecipients = [];

      for (const admin of admins || []) {
        const { data } = await db.auth.admin.getUserById(admin.id);
        if (data.user?.email) {
          adminRecipients.push({ email: data.user.email, name: admin.full_name });
        }
      }

      await sendMail(apiKey, fromEmail, fromName, adminRecipients, `Estado de entregas · Semana ${weekend}`, `<p>Resumen de reportes de la semana <strong>${weekend}</strong>.</p><p>${missing.length ? `Pendientes: ${missing.map(m => escapeHtml(m.full_name)).join(', ')}.` : 'Todos entregaron o ya solicitaron permiso.'}</p><p style="color:#64748b">ClassControl · Aviso automático</p>`);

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

      await sendMail(apiKey, fromEmail, fromName, recipients, `Fecha límite de reporte · Semana ${weekend}`, `<p>Hola,</p><p>La fecha límite para entregar el reporte de la semana <strong>${weekend}</strong> es el <strong>${new Date(dueAt).toLocaleString('es-CO', { timeZone: 'America/Bogota' })}</strong>.</p><p>Envía tu reporte y adjunta las evidencias antes de esa fecha. Si tienes una excusa válida, comunícate con fullstack para solicitar permiso.</p><p style="color:#64748b">ClassControl · Aviso automático</p>`);

    } else if (action === 'request_extension_invite') {
      if (!['fullstack', 'admin'].includes(profile?.role || '')) return new Response('Solo fullstack', { status: 403, headers: cors });
      if (!weekend || !reportId) return new Response('Falta integrante o semana', { status: 400, headers: cors });
      const [{ data: member }, { data: reports }, { data: request }] = await Promise.all([
        db.from('profiles').select('id,full_name').eq('id', reportId).single(),
        db.from('reports').select('id').eq('weekend', weekend).eq('user_id', reportId),
        db.from('extension_requests').select('id').eq('weekend', weekend).eq('user_id', reportId).limit(1).maybeSingle()
      ]);
      if (!member || reports?.length || request) return new Response('Ya entregó o ya solicitó permiso', { status: 409, headers: cors });
      const { data: account } = await db.auth.admin.getUserById(member.id);
      if (!account.user?.email) return new Response('El integrante no tiene correo registrado', { status: 404, headers: cors });
      await sendMail(apiKey, fromEmail, fromName, [{ email: account.user.email, name: member.full_name }], `¿Necesitas permiso para entregar? · Semana ${weekend}`, `<p>Hola ${escapeHtml(member.full_name)},</p><p>Aún no aparece tu reporte de la semana <strong>${weekend}</strong>. Si tienes una excusa válida, envía una solicitud de prórroga desde ClassControl y adjunta tus evidencias para que fullstack la revise.</p><p>Al registrar tu solicitud dejarás de aparecer en los avisos de pendientes de esta semana. Cuando entregues el reporte también dejarás de recibirlos.</p><p style="color:#64748b">ClassControl · Aviso automático</p>`);

    } else {
      return new Response('Acción no válida', { status: 400, headers: cors });
    }

    return Response.json({ ok: true }, { headers: cors });

  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500, headers: cors });
  }
});

async function sendMail(apiKey: string, sender: string, senderName: string, to: Array<{ email: string; name: string }>, subject: string, html: string) {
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
      htmlContent: `<div style="font-family:Arial,sans-serif;color:#172033;line-height:1.65;max-width:600px;margin:auto;padding:28px"><div style="background:#283593;color:white;padding:18px 22px;border-radius:12px 12px 0 0;font-size:20px;font-weight:bold">Reportes ClassControl</div><div style="border:1px solid #e2e8f0;border-top:0;padding:24px;border-radius:0 0 12px 12px">${html}</div></div>`,
      textContent: html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&')
    })
  });

  if (!response.ok) {
    throw new Error(`Brevo respondió ${response.status}: ${await response.text()}`);
  }
}

function escapeHtml(value: unknown) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
