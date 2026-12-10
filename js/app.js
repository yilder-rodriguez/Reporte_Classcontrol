'use strict';

/* =====================================================
   Reportes ClassControl - lógica del frontend
   Supabase: Auth + Postgres (RLS) + Storage
   ===================================================== */

const BUCKET = 'evidencias';
const MAX_FILE_MB = 10;
const MAX_REPORT_IMAGES = 10;
const roleLabels = { backend: 'Programador de backend', frontend: 'Programador de frontend', documentor: 'Documentador', fullstack: 'Programador fullstack', member: 'Integrante', admin: 'Administrador', gerente: 'Gerente de reportes' };

let sb = null; // cliente de Supabase (se crea en boot)
let refreshTimer = null;
let idleTimer = null;
const SESSION_LOCK = 'classcontrol-active-session';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  user: null,
  profile: null,
  mine: [],      // reportes propios
  schedules: [], // fechas límite visibles para la cuenta
  all: [],       // todos los reportes (solo admin)
  members: [],   // perfiles (solo admin)
  teams: [],
  teamMemberships: []
};

const STATUS = {
  enviado:   { label: 'Pendiente', cls: 'text-bg-warning' },
  aprobado:  { label: 'Aprobado',  cls: 'text-bg-success' },
  rechazado: { label: 'Rechazado', cls: 'text-bg-danger' }
};

/* ---------- Utilidades ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const isAdmin = () => state.profile?.role === 'admin';
const isFullstack = () => ['admin', 'fullstack'].includes(state.profile?.role);
const isExactFullstack = () => state.profile?.role === 'fullstack';
const isReportManager = () => state.profile?.role === 'gerente';
const statusBadge = s => {
  const m = STATUS[s] || STATUS.enviado;
  return `<span class="badge ${m.cls}">${m.label}</span>`;
};
const evCount = r => r.evidences?.[0]?.count ?? 0;
const memberName = id => state.members.find(m => m.id === id)?.full_name || 'Desconocido';

const pad = n => String(n).padStart(2, '0');
const toISO = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseISO = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };

// Sábado "de ese fin de semana": sábado -> el mismo; domingo -> el día anterior;
// entre semana -> el sábado más reciente.
function weekendSaturday(d) {
  const r = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = r.getDay(); // 0=dom ... 6=sáb
  r.setDate(r.getDate() - (day === 6 ? 0 : day + 1));
  return r;
}
const snapISO = iso => toISO(weekendSaturday(parseISO(iso)));
const currentWeekendISO = () => toISO(weekendSaturday(new Date()));

const fmt = (d, o) => new Intl.DateTimeFormat('es-CO', o).format(d);
function weekendLabel(iso) {
  const sat = parseISO(iso);
  const sun = new Date(sat); sun.setDate(sun.getDate() + 1);
  const o = { weekday: 'short', day: 'numeric', month: 'short' };
  return `${fmt(sat, o)} – ${fmt(sun, o)} ${sat.getFullYear()}`;
}

function toast(msg, type = 'success') {
  const el = document.createElement('div');
  el.className = `toast align-items-center text-bg-${type} border-0`;
  el.setAttribute('role', 'alert');
  el.innerHTML = `<div class="d-flex"><div class="toast-body">${esc(msg)}</div>
    <button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button></div>`;
  $('#toasts').appendChild(el);
  el.addEventListener('hidden.bs.toast', () => el.remove());
  new bootstrap.Toast(el, { delay: 5000 }).show();
}

function fail(err, ctx) {
  console.error(ctx, err);
  toast(`${ctx}: ${err?.message || err}`, 'danger');
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })])
    .finally(() => clearTimeout(timer));
}

function setBusy(btn, busy, text) {
  if (busy) {
    btn.dataset.label = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner-border spinner-border-sm me-2"></span>${esc(text || 'Procesando…')}`;
  } else {
    btn.disabled = false;
    if (btn.dataset.label) btn.innerHTML = btn.dataset.label;
  }
}

const safeName = n => n.normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-zA-Z0-9._-]+/g, '_');

function validateFiles(files) {
  for (const f of files) {
    if (!isImageFile(f)) return `"${f.name}" no es una imagen válida.`;
    if (f.size > MAX_FILE_MB * 1024 * 1024) return `"${f.name}" supera ${MAX_FILE_MB} MB.`;
  }
  return null;
}

function isImageFile(file) {
  return /^image\/(jpeg|png|gif|webp|avif|heic|heif|bmp|tiff?)$/i.test(file.type) ||
    /\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|tiff?)$/i.test(file.name);
}

const isFilebeamUrl = value => {
  try { const url = new URL(value); return url.protocol === 'https:' && url.hostname === 'files.filebeam.xyz'; }
  catch { return false; }
};

async function uploadImageToFilebeam(file, fields = {}) {
  const form = new FormData();
  form.append('file', file, file.name);
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const { data: { session }, error: sessionError } = await sb.auth.getSession();
  if (sessionError || !session?.access_token) throw new Error('Tu sesión expiró. Vuelve a iniciar sesión.');
  const response = await fetch(`${CONFIG.SUPABASE_URL}/functions/v1/filebeam-upload`, {
    method: 'POST',
    headers: { apikey: CONFIG.SUPABASE_ANON_KEY, Authorization: `Bearer ${session.access_token}` },
    body: form
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Falló la carga de imagen (${response.status}).`);
  if (!data?.url || !isFilebeamUrl(data.url)) throw new Error('Filebeam devolvió una URL inesperada.');
  return { url: data.url, mimeType: data.mimeType };
}

function authError(msg) {
  const map = {
    'Invalid login credentials': 'Correo o contraseña incorrectos.',
    'Email not confirmed': 'Debes confirmar tu correo antes de ingresar.',
    'User already registered': 'Ese correo ya está registrado.'
  };
  return map[msg] || msg;
}

function showAuthMsg(text, type = 'danger') {
  const box = $('#auth-msg');
  box.className = `alert alert-${type}`;
  box.textContent = text;
}

/* ---------- Arranque y sesión ---------- */
const configured = () =>
  typeof CONFIG !== 'undefined' &&
  CONFIG.SUPABASE_URL && !CONFIG.SUPABASE_URL.includes('TU-PROYECTO') &&
  CONFIG.SUPABASE_ANON_KEY && !CONFIG.SUPABASE_ANON_KEY.includes('TU-ANON');

async function boot() {
  if (!configured()) {
    $('#config-warning').classList.remove('d-none');
    return;
  }
  sb = window.supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY);
  bindEvents();

  const { data: { session } } = await sb.auth.getSession();
  await handleSession(session);

  // setTimeout evita bloqueos al llamar a Supabase dentro del callback
  sb.auth.onAuthStateChange((event, s) => {
    if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') setTimeout(() => handleSession(s), 0);
  });
}

async function handleSession(session) {
  if (!session) {
    clearTimeout(idleTimer);
    clearInterval(refreshTimer);
    state.user = null; state.profile = null;
    $('#app-view').classList.add('d-none');
    $('#auth-view').classList.remove('d-none');
    return;
  }
  if (state.user?.id === session.user.id && state.profile) return; // ya cargado

  state.user = session.user;
  const { data, error } = await sb.from('profiles').select('*').eq('id', session.user.id).single();
  if (error || !data) {
    showAuthMsg('No se encontró tu perfil. Verifica que ejecutaste supabase/schema.sql.');
    $('#auth-view').classList.remove('d-none');
    await sb.auth.signOut();
    return;
  }
  if (data.is_active === false) {
    showAuthMsg('Tu cuenta está desactivada. Comunícate con el equipo fullstack.');
    $('#auth-view').classList.remove('d-none');
    await sb.auth.signOut();
    return;
  }
  state.profile = data;
  await enterApp();
}

async function enterApp() {
  const tabSession = sessionStorage.getItem(SESSION_LOCK) || crypto.randomUUID();
  sessionStorage.setItem(SESSION_LOCK, tabSession);
  localStorage.setItem(SESSION_LOCK, JSON.stringify({ userId: state.user.id, tabSession }));
  const { error: registerError } = await sb.functions.invoke('user-session', { body: { action: 'register', sessionKey: tabSession } });
  if (registerError) console.warn('No se pudo registrar la sesión exclusiva. Despliega user-session y ejecuta la migración active_user_sessions.', registerError);
  if (!window.classControlSessionEventsBound) {
    window.classControlSessionEventsBound = true;
    window.addEventListener('storage', e => {
      if (e.key !== SESSION_LOCK || !e.newValue || !state.user) return;
      const active = JSON.parse(e.newValue);
      if (active.userId === state.user.id && active.tabSession !== sessionStorage.getItem(SESSION_LOCK)) {
        sb.auth.signOut(); toast('Se inició sesión con esta cuenta en otra pestaña.');
      }
    });
    window.classControlResetIdle = () => {
      clearTimeout(idleTimer);
      if (state.user) idleTimer = setTimeout(async () => { await sb.auth.signOut(); toast('Sesión cerrada por un minuto de inactividad.', 'warning'); }, 60000);
    };
    ['pointerdown','pointermove','keydown','scroll','touchstart'].forEach(event => document.addEventListener(event, window.classControlResetIdle, { passive: true }));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) window.classControlResetIdle(); });
  }
  window.classControlResetIdle();
  clearInterval(refreshTimer);
  refreshTimer = setInterval(async () => {
    if (!state.user || document.hidden) return;
    const { data, error } = await sb.functions.invoke('user-session', { body: { action: 'check', sessionKey: tabSession } });
    if (!error && data?.active === false) { toast('Tu cuenta inició sesión en otro dispositivo.'); await sb.auth.signOut(); return; }
    await refreshAll();
  }, 30000);
  $('#auth-view').classList.add('d-none');
  $('#app-view').classList.remove('d-none');
  $('#nav-name').textContent = state.profile.full_name;
  $('#nav-role').textContent = roleLabels[state.profile.role] || 'Integrante';
  const canViewTeamReports = isFullstack() || isReportManager();
  $('#tab-admin').classList.toggle('d-none', !canViewTeamReports);
  $('#tab-ai-detector').classList.toggle('d-none', !isExactFullstack());
  $('#tab-admin button').textContent = isReportManager() ? 'Reportes del equipo' : 'Panel del equipo';
  $('#admin-management').classList.toggle('d-none', !isFullstack());
  ['mine','new'].forEach(view => {
    const tab = $(`#main-tabs [data-view="${view}"]`);
    if (tab) tab.closest('li').classList.toggle('d-none', isReportManager());
  });

  initNewForm();
  $('#adm-weekend').value = isReportManager() ? '' : currentWeekendISO();
  if (isReportManager()) $('#adm-export-period').value = 'all';
  await refreshAll();
  if (isExactFullstack()) renderAIDetectorReports();
  showView(isReportManager() ? 'admin' : 'mine');
}

/* ---------- Navegación ---------- */
function showView(name) {
  if (isReportManager() && name !== 'admin') return;
  if (name === 'ai-detector' && !isExactFullstack()) return;
  $$('[data-view-panel]').forEach(p => p.classList.toggle('d-none', p.dataset.viewPanel !== name));
  $$('#main-tabs .nav-link').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  window.scrollTo({ top: 0 });
}

/* ---------- Detector IA: reporte/FileBeam y código ---------- */
function renderAIDetectorReports() {
  const select = $('#ai-report-select');
  if (!select || !isExactFullstack()) return;
  const reports = [...state.all].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  select.innerHTML = '<option value="">Selecciona un reporte…</option>' + reports.map(report => {
    const member = memberName(report.user_id);
    return `<option value="${esc(report.id)}">${esc(member)} · ${esc(weekendLabel(report.weekend))} · ${esc(report.title || 'Sin título')}</option>`;
  }).join('');
}

function renderAIResult(result, provider, extraNotice = '') {
  const percent = Math.max(0, Math.min(100, Number(result.confidence_percentage) || 0));
  const riskClasses = { Bajo: 'success', Medio: 'warning', Alto: 'danger' };
  const riskClass = riskClasses[result.risk_level] || 'secondary';
  const assessment = result.is_ai_generated ? 'Señales compatibles con generación por IA' : 'Señales insuficientes para estimar generación por IA';
  const indicators = Array.isArray(result.indicators) ? result.indicators : [];
  return `
    <div class="border rounded-3 p-3 p-md-4 bg-light mb-3">
      <h5 class="fw-bold mb-3">Resultado de ${esc(provider)}</h5>
      <div class="d-flex flex-wrap justify-content-between align-items-start gap-2 mb-3">
        <div><div class="small text-muted">${esc(assessment)}</div><div class="display-6 fw-bold">${percent}%</div></div>
        <span class="badge text-bg-${riskClass} fs-6">Riesgo ${esc(result.risk_level || 'Sin determinar')}</span>
      </div>
      <div class="progress mb-3" role="progressbar" aria-label="Estimación de IA" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><div class="progress-bar ${percent >= 67 ? 'bg-danger' : percent >= 34 ? 'bg-warning' : 'bg-success'}" style="width:${percent}%"></div></div>
      <p class="mb-3">${esc(result.summary || '')}</p>
      ${indicators.length ? `<h6 class="fw-semibold">Señales observadas</h6><ul class="mb-0">${indicators.map(item => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}
      ${extraNotice ? `<p class="small text-muted mt-3 mb-0">${esc(extraNotice)}</p>` : ''}
      <p class="small text-muted mt-3 mb-0">El porcentaje es una estimación del modelo, no una probabilidad calibrada ni una prueba de autoría.</p>
    </div>`;
}

async function runAIDetector(button, payload, busyText, providers) {
  if (!isExactFullstack()) return toast('Este módulo está disponible únicamente para Full Stack.', 'danger');
  const resultBox = $('#ai-analysis-result');
  resultBox.innerHTML = '<div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Analizando…</div>';
  setBusy(button, true, busyText);
  try {
    const outcomes = await Promise.all(providers.map(async provider => {
      const functionName = provider === 'Groq' ? 'ai-detector-groq' : 'ai-detector';
      try {
        const { data, error } = await sb.functions.invoke(functionName, { body: payload });
        if (error) {
          let message = error.message;
          try { const response = await error.context?.json(); message = response?.error || response?.message || message; } catch {}
          if (/failed to send a request to the edge function/i.test(message)) {
            message = `No se pudo conectar con ${functionName}. Confirma que esa función esté desplegada en este proyecto de Supabase y revisa sus Logs.`;
          }
          throw new Error(message);
        }
        return { provider, data };
      } catch (error) {
        return { provider, error: error?.message || 'No se pudo completar el análisis.' };
      }
    }));
    resultBox.innerHTML = outcomes.map(outcome => outcome.error
      ? `<div class="alert alert-danger"><strong>${esc(outcome.provider)}:</strong> ${esc(outcome.error)}</div>`
      : renderAIResult(outcome.data.result, outcome.provider, outcome.data.notice || '')).join('');
  } finally {
    setBusy(button, false);
  }
}

/* ---------- Carga de datos ---------- */
async function refreshAll() {
  try {
    if (isReportManager()) {
      await loadAdminData();
      renderAdmin();
      return;
    }
    await loadMine();
    await loadSchedule();
    if (isFullstack()) await loadAdminData();
    renderMine();
    if (isFullstack()) renderAdmin();
  } catch (err) {
    fail(err, 'No se pudieron cargar los datos');
  }
}

async function loadMine() {
  const { data, error } = await sb.from('reports')
    .select('*, evidences(count)')
    .eq('user_id', state.user.id)
    .order('weekend', { ascending: false })
    .order('created_at', { ascending: false });
  if (error) throw error;
  state.mine = data || [];
}

async function loadAdminData() {
  const [reps, mems, extensions, teams, memberships] = await Promise.all([
    sb.from('reports').select('*, evidences(count)')
      .order('weekend', { ascending: false })
      .order('created_at', { ascending: false }),
    (isReportManager()
      ? sb.from('report_people').select('id,full_name,role,is_active').order('full_name')
      : sb.from('profiles').select('*').order('full_name')),
    sb.from('extension_requests').select('*').order('requested_at'),
    sb.from('teams').select('*').order('name'),
    sb.from('team_memberships').select('*').is('valid_to', null)
  ]);
  if (reps.error) throw reps.error;
  if (mems.error) throw mems.error;
  if (extensions.error) throw extensions.error;

  // Reports and people should remain visible even if the optional team
  // tables have not been installed in this Supabase project yet.
  state.all = reps.data || [];
  state.members = mems.data || [];
  state.extensions = extensions.data || [];
  state.teams = teams.error ? [] : (teams.data || []);
  state.teamMemberships = memberships.error ? [] : (memberships.data || []);
  if (isExactFullstack()) renderAIDetectorReports();
  if (teams.error || memberships.error) {
    console.warn('La información de reportes cargó, pero no se pudieron cargar los equipos. Ejecuta la migración 20261206_team_roles_reports.sql en Supabase.', teams.error || memberships.error);
  }

  const sel = $('#adm-member');
  const current = sel.value;
  sel.innerHTML = '<option value="">Todos</option>' +
    state.members.map(m => `<option value="${esc(m.id)}">${esc(m.full_name)}</option>`).join('');
  sel.value = current;
  renderAdminRequests();
  renderAdminUsers();
}

function renderAdminUsers() {
  const body=$('#adm-users');
  if(!body)return;
  const roleOptions = ['backend', 'frontend', 'documentor', 'gerente', 'member'];
  body.innerHTML=state.members.map(m=>{
    const active=m.is_active!==false, privileged=['admin','fullstack'].includes(m.role), self=m.id===state.user.id;
    const currentTeam = state.teamMemberships.find(x=>x.user_id===m.id)?.team_id || '';
    const roleControl = privileged
      ? `<span class="small">${esc(roleLabels[m.role]||m.role)}</span>`
      : `<select class="form-select form-select-sm" data-role-user="${esc(m.id)}" aria-label="Rol de ${esc(m.full_name)}">${roleOptions.map(role=>`<option value="${role}" ${m.role===role?'selected':''}>${esc(roleLabels[role])}</option>`).join('')}</select>`;
    const teamControl = `<select class="form-select form-select-sm" data-team-user="${esc(m.id)}" aria-label="Equipo de ${esc(m.full_name)}"><option value="">Sin equipo</option>${state.teams.filter(t=>t.is_active).map(t=>`<option value="${esc(t.id)}" ${currentTeam===t.id?'selected':''}>${esc(t.name)}</option>`).join('')}</select>`;
    return `<tr><td class="fw-semibold">${esc(m.full_name)}</td><td>${esc(m.email||'—')}</td><td>${roleControl}</td><td>${teamControl}</td><td><span class="badge ${active?'text-bg-success':'text-bg-secondary'}">${active?'Activa':'Desactivada'}</span></td><td class="text-end">${privileged||self?'<span class="small text-muted">Protegida</span>':`<button class="btn btn-sm ${active?'btn-outline-danger':'btn-outline-success'}" data-user-toggle="${esc(m.id)}" data-next-active="${!active}">${active?'Desactivar':'Activar'}</button>`}</td></tr>`;
  }).join('')||'<tr><td colspan="6" class="text-muted">No hay cuentas registradas.</td></tr>';
  const teamList=$('#adm-team-list');
  if(teamList) teamList.innerHTML=state.teams.length?state.teams.map(t=>`<span class="badge rounded-pill text-bg-light border me-1 mb-1">${esc(t.name)}${t.is_active?'':' · Inactivo'}</span>`).join(''):'<span class="small text-muted">Crea el primer equipo para asignar integrantes.</span>';

  $$('[data-role-user]',body).forEach(select=>select.addEventListener('change',async()=>{
    const member=state.members.find(m=>m.id===select.dataset.roleUser); if(!member)return;
    try { await invokeManageUser({action:'role',userId:member.id,role:select.value}); toast(`Rol de ${member.full_name} actualizado.`); await loadAdminData(); }
    catch(error) { fail(error,'No se pudo cambiar el rol'); await loadAdminData(); }
  }));
  $$('[data-team-user]',body).forEach(select=>select.addEventListener('change',async()=>{
    const member=state.members.find(m=>m.id===select.dataset.teamUser); if(!member)return;
    try { await invokeManageUser({action:'team',userId:member.id,teamId:select.value||null}); toast(`Equipo de ${member.full_name} actualizado.`); await loadAdminData(); }
    catch(error) { fail(error,'No se pudo cambiar el equipo'); await loadAdminData(); }
  }));
  $$('[data-user-toggle]',body).forEach(button=>button.addEventListener('click',async()=>{
    const shouldActivate=button.dataset.nextActive==='true';
    const person=state.members.find(m=>m.id===button.dataset.userToggle);
    if(!person)return;
    if(!confirm(`${shouldActivate?'¿Activar':'¿Desactivar'} la cuenta de ${person.full_name}?`))return;
    setBusy(button,true,shouldActivate?'Activando…':'Desactivando…');
    try { await invokeManageUser({userId:person.id,active:shouldActivate}); }
    catch(error){toast(error.message,'danger');setBusy(button,false);return;}
    toast(`Cuenta ${shouldActivate?'activada':'desactivada'}.`);await loadAdminData();
  }));
}

async function invokeManageUser(body) {
  const {data,error}=await sb.functions.invoke('manage-user',{body});
  if(error){
    let message=error.message;
    try{const payload=await error.context?.json();message=payload?.error||payload?.message||message;}catch{}
    if (/Failed to send a request to the Edge Function|FunctionsFetchError/i.test(message)) {
      message='No se pudo conectar con la función manage-user. Confirma que esté desplegada en Supabase y vuelve a publicar la página.';
    }
    throw new Error(message);
  }
  return data;
}

async function loadSchedule() {
  const {data,error}=await sb.from('report_schedules').select('weekend,due_at')
    .gte('weekend',currentWeekendISO()).order('weekend',{ascending:true}).limit(12);
  if(error) throw error;
  const {data:ext}=await sb.from('extension_requests').select('*').eq('user_id',state.user.id).eq('weekend',currentWeekendISO()).order('requested_at',{ascending:false}).limit(1).maybeSingle();
  state.schedules=data||[];
  state.schedule=state.schedules.find(item=>item.weekend===currentWeekendISO())||null;
  state.extension=ext;
  renderSubmissionWeeks();
}

/* ---------- Mis reportes ---------- */
function renderBanner() {
  const iso = currentWeekendISO();
  const done = state.mine.some(r => r.weekend === iso);
  const box = $('#weekend-banner');
  box.className = `alert ${done ? 'alert-success' : 'alert-warning'} d-flex align-items-center gap-2`;
  box.innerHTML = done
    ? `<i class="bi bi-check-circle-fill"></i><span>Ya entregaste tu reporte del fin de semana <strong>${esc(weekendLabel(iso))}</strong>.</span>`
    : `<i class="bi bi-exclamation-triangle-fill"></i><span>Aún no has entregado tu reporte del fin de semana <strong>${esc(weekendLabel(iso))}</strong>. <a href="#" id="banner-new" class="alert-link">Crear reporte</a></span>`;
  const due=state.schedule?.due_at ? new Date(state.schedule.due_at) : null;
  const countdown=$('#deadline-countdown'), extension=$('#extension-box');
  if (!due) { countdown.classList.add('d-none'); extension.classList.add('d-none'); return; }
  countdown.classList.remove('d-none');
  const remaining=due-Date.now();
  countdown.className=`alert ${remaining>0?'alert-info':'alert-danger'}`;
  countdown.textContent=done ? `Reporte enviado · límite ${due.toLocaleString('es-CO')}` : remaining>0 ? `Tiempo para entregar: ${Math.floor(remaining/86400000)} días, ${Math.floor(remaining%86400000/3600000)} horas · ${due.toLocaleString('es-CO')}` : state.extension?.status==='pendiente' ? 'Tu solicitud de prórroga está pendiente de revisión.' : state.extension?.status==='aprobada'&&new Date(state.extension.approved_until)>new Date() ? `Prórroga aprobada hasta ${new Date(state.extension.approved_until).toLocaleString('es-CO')}` : 'Venció el plazo. Solicita una prórroga adjuntando evidencia.';
  extension.classList.toggle('d-none',done||remaining>0||!!state.extension);
  updateWeekendHint();
}

function renderSchedules() {
  const box=$('#schedule-list');
  if(!box)return;
  const schedules=state.schedules||[];
  if(!schedules.length) {
    box.innerHTML='<div class="text-muted small">Todavía no hay fechas límite programadas.</div>';
    return;
  }
  box.innerHTML=schedules.map(schedule=>{
    const due=new Date(schedule.due_at), submitted=state.mine.some(report=>report.weekend===schedule.weekend);
    const expired=due<=new Date();
    const label=submitted?'Reporte enviado':expired?'Plazo vencido':'Próxima';
    const badge=submitted?'text-bg-success':expired?'text-bg-secondary':'text-bg-primary';
    return `<div class="d-flex flex-wrap justify-content-between align-items-center gap-2 border-bottom py-2">
      <div><strong>${esc(weekendLabel(schedule.weekend))}</strong><div class="small text-muted">Fecha límite: ${esc(due.toLocaleString('es-CO',{dateStyle:'medium',timeStyle:'short'}))}</div></div>
      <span class="badge ${badge}">${label}</span>
    </div>`;
  }).join('');
}

function emptyRow(cols, text) {
  return `<tr><td colspan="${cols}"><div class="empty-state"><i class="bi bi-inbox"></i>${esc(text)}</div></td></tr>`;
}

function renderMine() {
  renderBanner();
  renderSchedules();
  const wkVal = $('#mine-weekend').value;
  const wk = wkVal ? snapISO(wkVal) : '';
  const st = $('#mine-status').value;
  const rows = state.mine.filter(r => (!wk || r.weekend === wk) && (!st || r.status === st));

  $('#mine-body').innerHTML = rows.length ? rows.map(r => `
    <tr class="clickable" data-id="${esc(r.id)}">
      <td class="text-nowrap">${esc(weekendLabel(r.weekend))}</td>
      <td><div class="fw-semibold">${esc(r.title)}</div></td>
      <td class="text-center"><span class="badge rounded-pill text-bg-light border"><i class="bi bi-paperclip"></i> ${evCount(r)}</span></td>
      <td>${statusBadge(r.status)}</td>
      <td class="text-end"><button class="btn btn-sm btn-outline-primary" type="button">Ver</button></td>
    </tr>`).join('') : emptyRow(5, 'No hay reportes para mostrar.');
}

/* ---------- Nuevo reporte ---------- */
function updateWeekendHint() {
  const v = $('#new-weekend').value;
  const hint = $('#new-weekend-hint');
  const lock = $('#new-report-lock');
  if (!v) {
    const hasSchedules = (state.schedules || []).length > 0;
    const reason = hasSchedules
      ? 'Selecciona una semana programada por Full Stack para habilitar la entrega.'
      : 'Full Stack aún no ha programado semanas de entrega.';
    hint.textContent = '';
    lock.textContent = reason;
    lock.classList.remove('d-none', 'alert-danger');
    lock.classList.add('alert-info');
    $('#new-files').disabled = true;
    $('#btn-save').disabled = true;
    return;
  }

  const weekend = snapISO(v);
  const schedule = (state.schedules || []).find(item => item.weekend === weekend);
  const reason = reportSubmissionBlockReason(weekend);
  const waiting = !!schedule && Date.now() < parseISO(weekend).getTime();
  const expired = !!schedule && !waiting && !!reason;

  hint.textContent = `Se registrará como: ${weekendLabel(weekend)}`;
  lock.textContent = reason;
  lock.classList.toggle('d-none', !reason);
  lock.classList.toggle('alert-info', waiting);
  lock.classList.toggle('alert-danger', expired);
  $('#new-files').disabled = !!reason;
  $('#btn-save').disabled = !!reason;
}

function renderSubmissionWeeks() {
  const select = $('#new-weekend');
  if (!select) return;
  const previous = select.value;
  const schedules = state.schedules || [];
  if (!schedules.length) {
    select.innerHTML = '<option value="">No hay semanas programadas</option>';
    select.disabled = true;
    updateWeekendHint();
    return;
  }

  select.disabled = false;
  select.innerHTML = '<option value="">Selecciona una semana programada…</option>' + schedules.map(schedule => {
    const reason = reportSubmissionBlockReason(schedule.weekend);
    const dueAt = new Date(schedule.due_at);
    const status = reason.includes('sábado')
      ? ` · Abre el ${parseISO(schedule.weekend).toLocaleDateString('es-CO')}`
      : reason ? ' · Plazo vencido' : ` · Límite ${dueAt.toLocaleDateString('es-CO')}`;
    return `<option value="${esc(schedule.weekend)}" ${reason ? 'disabled' : ''}>${esc(weekendLabel(schedule.weekend))}${esc(status)}</option>`;
  }).join('');

  const available = schedules.filter(schedule => !reportSubmissionBlockReason(schedule.weekend));
  const preferred = schedules.find(schedule => schedule.weekend === previous && !reportSubmissionBlockReason(schedule.weekend))
    || schedules.find(schedule => schedule.weekend === currentWeekendISO() && !reportSubmissionBlockReason(schedule.weekend))
    || available[0];
  select.value = preferred?.weekend || '';
  updateWeekendHint();
}

function reportSubmissionBlockReason(value) {
  const weekend = snapISO(value);
  const opensAt = parseISO(weekend);
  const schedule = (state.schedules || []).find(item => item.weekend === weekend);
  if (!schedule) return 'Full Stack aún no ha programado entregas para esta semana.';
  if (Date.now() < opensAt.getTime()) {
    return `Las entregas para esta semana se habilitan el sábado ${opensAt.toLocaleDateString('es-CO')}.`;
  }
  const dueAt = schedule?.due_at ? new Date(schedule.due_at) : null;
  const extension = state.extension?.weekend === weekend ? state.extension : null;
  const extensionOpen = extension?.status === 'aprobada' && new Date(extension.approved_until) > new Date();
  if (dueAt && dueAt <= new Date() && !extensionOpen) {
    return extension?.status === 'pendiente'
      ? 'El plazo venció y tu solicitud de prórroga sigue pendiente.'
      : 'El plazo de esta semana ya venció. Solicita una prórroga para poder entregar.';
  }
  return '';
}

function initNewForm() {
  $('#form-new').reset();
  renderSubmissionWeeks();
  $('#new-files-list').innerHTML = '';
}

async function uploadEvidences(reportId, files, onProgress) {
  let ok = 0;
  const failed = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    onProgress?.(i + 1, files.length);
    try { await uploadImageToFilebeam(f, { purpose: 'report', reportId }); }
    catch (error) { failed.push(`${f.name} (${error.message})`); continue; }
    ok++;
  }
  return { ok, failed };
}

async function submitNewReport(e) {
  e.preventDefault();
  const btn = $('#btn-save');
  const weekendVal = $('#new-weekend').value;
  const title = $('#new-title').value.trim();
  const description = $('#new-desc').value.trim();
  const files = [...$('#new-files').files];

  if (!weekendVal) return toast('Elige el fin de semana.', 'warning');
  const blockedReason = reportSubmissionBlockReason(weekendVal);
  if (blockedReason) return toast(blockedReason, 'warning');
  if (!title) return toast('Escribe un título para el reporte.', 'warning');
  if (!files.length && !description) return toast('Escribe una descripción o adjunta evidencia.', 'warning');
  if (files.length > MAX_REPORT_IMAGES) return toast(`Puedes adjuntar máximo ${MAX_REPORT_IMAGES} imágenes por reporte.`, 'warning');
  const bad = validateFiles(files);
  if (bad) return toast(bad, 'warning');

  setBusy(btn, true, 'Guardando…');
  try {
    const { data: rep, error } = await sb.from('reports')
      .insert({ weekend: snapISO(weekendVal), title, description: description || null })
      .select().single();
    if (error) throw error;

    const res = await uploadEvidences(rep.id, files, (i, n) => {
      btn.innerHTML = `<span class="spinner-border spinner-border-sm me-2"></span>Subiendo ${i}/${n}…`;
    });
    const notice = await sb.functions.invoke('brevo-notify', {body:{action:'report_submitted',reportId:rep.id}});
    if (notice.error) console.warn('No se pudo enviar aviso por correo:', notice.error);
    if (res.failed.length) toast(`Reporte guardado, pero fallaron ${res.failed.length} archivo(s): ${res.failed[0]}`, 'warning');
    else toast(notice.error ? 'Reporte enviado. El aviso por correo no se pudo enviar.' : 'Reporte enviado y equipo fullstack notificado.');

    initNewForm();
    await refreshAll();
    showView('mine');
  } catch (err) {
    fail(err, 'No se pudo guardar el reporte');
  } finally {
    setBusy(btn, false);
  }
}

/* ---------- Detalle de un reporte ---------- */
const iconFor = ev => {
  const n = (ev.file_name || '').toLowerCase();
  if (n.endsWith('.pdf')) return 'bi-file-earmark-pdf';
  if (/\.(docx?|txt)$/.test(n)) return 'bi-file-earmark-text';
  if (/\.xlsx?$/.test(n)) return 'bi-file-earmark-spreadsheet';
  if (/\.pptx?$/.test(n)) return 'bi-file-earmark-slides';
  if (n.endsWith('.zip')) return 'bi-file-earmark-zip';
  return 'bi-file-earmark';
};

function evidenceCard(ev, url, canDelete) {
  const isImg = (ev.mime_type || '').startsWith('image/');
  const thumb = isImg && url
    ? `<img src="${esc(url)}" alt="${esc(ev.file_name)}" loading="lazy">`
    : `<i class="bi ${iconFor(ev)}"></i>`;
  const link = url
    ? `<a class="evidence-thumb" href="${esc(url)}" target="_blank" rel="noopener">${thumb}</a>`
    : `<div class="evidence-thumb">${thumb}</div>`;
  const del = canDelete
    ? `<button class="btn btn-link btn-sm text-danger p-0" type="button" data-del-evid="${esc(ev.id)}" data-path="${esc(ev.file_path)}" title="Quitar"><i class="bi bi-trash"></i></button>`
    : '';
  return `<div class="col-6 col-md-4"><div class="evidence-card">${link}
    <div class="evidence-meta"><span class="text-truncate" title="${esc(ev.file_name)}">${esc(ev.file_name)}</span>${del}</div>
  </div></div>`;
}

function findReport(id) {
  return state.mine.find(r => r.id === id) || state.all.find(r => r.id === id);
}

async function openReport(id) {
  const r = findReport(id);
  if (!r) return;
  const mine = r.user_id === state.user.id;
  const canEdit = (mine && r.status !== 'aprobado') || isFullstack();
  const author = mine ? state.profile.full_name : memberName(r.user_id);

  const content = $('#modal-report-content');
  content.innerHTML = `
    <div class="modal-header">
      <div>
        <h5 class="modal-title fw-bold">${esc(r.title)}</h5>
        <div class="text-muted small">${esc(author)} · ${esc(weekendLabel(r.weekend))}</div>
      </div>
      <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Cerrar"></button>
    </div>
    <div class="modal-body">
      <div class="mb-3">${statusBadge(r.status)}</div>
      ${r.description ? `<p class="pre-wrap">${esc(r.description)}</p>` : '<p class="text-muted fst-italic">Sin descripción.</p>'}
      ${r.admin_comment ? `<div class="alert alert-secondary"><strong>Comentario del administrador:</strong><div class="pre-wrap">${esc(r.admin_comment)}</div></div>` : ''}

      <h6 class="fw-bold mt-4">Evidencias</h6>
      <div class="row g-3" id="evid-grid"><div class="col-12 text-muted">Cargando…</div></div>

      ${mine && r.status !== 'aprobado' ? `
        <div class="border rounded p-3 mt-4 bg-light">
          <label class="form-label fw-semibold" for="add-files">Agregar más evidencias</label>
          <div class="input-group">
            <input id="add-files" type="file" class="form-control" multiple accept="image/*">
            <button id="btn-add-files" class="btn btn-primary" type="button"><i class="bi bi-upload me-1"></i>Subir</button>
          </div>
        </div>` : ''}

      ${isFullstack() ? `
        <div class="border rounded p-3 mt-4">
          <h6 class="fw-bold">Revisión</h6>
          <div class="btn-group w-100 mb-3" role="group">
            <input type="radio" class="btn-check" name="rev-status" id="rev-ok" value="aprobado" ${r.status === 'aprobado' ? 'checked' : ''}>
            <label class="btn btn-outline-success" for="rev-ok"><i class="bi bi-check-lg"></i> Aprobar</label>
            <input type="radio" class="btn-check" name="rev-status" id="rev-pend" value="enviado" ${r.status === 'enviado' ? 'checked' : ''}>
            <label class="btn btn-outline-warning" for="rev-pend">Pendiente</label>
            <input type="radio" class="btn-check" name="rev-status" id="rev-no" value="rechazado" ${r.status === 'rechazado' ? 'checked' : ''}>
            <label class="btn btn-outline-danger" for="rev-no"><i class="bi bi-x-lg"></i> Rechazar</label>
          </div>
          <textarea id="rev-comment" class="form-control mb-3" rows="3" placeholder="Comentario para el integrante (opcional)">${esc(r.admin_comment || '')}</textarea>
          <button id="btn-review" class="btn btn-primary" type="button">Guardar revisión</button>
        </div>` : ''}
    </div>
    <div class="modal-footer justify-content-between">
      ${canEdit ? '<button id="btn-del-report" class="btn btn-outline-danger" type="button"><i class="bi bi-trash me-1"></i>Eliminar reporte</button>' : '<span></span>'}
      <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cerrar</button>
    </div>`;

  const modal = bootstrap.Modal.getOrCreateInstance($('#modal-report'));
  modal.show();

  renderEvidences(r, canEdit);

  $('#btn-add-files')?.addEventListener('click', () => addEvidences(r));
  $('#btn-review')?.addEventListener('click', () => reviewReport(r));
  $('#btn-del-report')?.addEventListener('click', () => deleteReport(r));
}

async function renderEvidences(r, canEdit) {
  const grid = $('#evid-grid');
  try {
    const { data: evs, error } = await sb.from('evidences').select('*')
      .eq('report_id', r.id).order('created_at');
    if (error) throw error;
    if (!evs.length) { grid.innerHTML = '<div class="col-12 text-muted">Sin evidencias.</div>'; return; }

    const storedPaths = evs.map(e => e.file_path).filter(path => !isFilebeamUrl(path));
    const signed = storedPaths.length
      ? await sb.storage.from(BUCKET).createSignedUrls(storedPaths, 3600)
      : { data: [], error: null };
    if (signed.error) throw signed.error;
    const urls = {};
    (signed.data || []).forEach(s => { if (s.signedUrl) urls[s.path] = s.signedUrl; });

    grid.innerHTML = evs.map(ev => evidenceCard(ev, isFilebeamUrl(ev.file_path) ? ev.file_path : urls[ev.file_path], canEdit)).join('');
    $$('[data-del-evid]', grid).forEach(b =>
      b.addEventListener('click', () => deleteEvidence(r, b.dataset.delEvid, b.dataset.path, canEdit)));
  } catch (err) {
    grid.innerHTML = `<div class="col-12 text-danger">No se pudieron cargar las evidencias: ${esc(err.message)}</div>`;
  }
}

async function addEvidences(r) {
  const files = [...$('#add-files').files];
  if (!files.length) return toast('Elige al menos un archivo.', 'warning');
  const bad = validateFiles(files);
  if (bad) return toast(bad, 'warning');
  const { count, error: countError } = await sb.from('evidences').select('id', { count: 'exact', head: true }).eq('report_id', r.id);
  if (countError) return fail(countError, 'No se pudo comprobar el límite de imágenes');
  if ((count || 0) + files.length > MAX_REPORT_IMAGES) {
    return toast(`Este reporte ya tiene ${count || 0} imágenes. El máximo es ${MAX_REPORT_IMAGES}.`, 'warning');
  }

  const btn = $('#btn-add-files');
  setBusy(btn, true, 'Subiendo…');
  try {
    const res = await uploadEvidences(r.id, files);
    if (res.failed.length) toast(`Fallaron ${res.failed.length} archivo(s): ${res.failed[0]}`, 'warning');
    else toast('Evidencias agregadas.');
    $('#add-files').value = '';
    await refreshAll();
    renderEvidences(r, true);
  } catch (err) {
    fail(err, 'No se pudieron subir los archivos');
  } finally {
    setBusy(btn, false);
  }
}

async function deleteEvidence(r, evId, path, canEdit) {
  if (!confirm(isFilebeamUrl(path)
    ? '¿Quitar esta imagen del reporte? FileBeam no permite borrarla del servidor y su enlace público seguirá funcionando.'
    : '¿Quitar esta evidencia?')) return;
  try {
    if (!isFilebeamUrl(path)) {
      const { error: storageError } = await sb.storage.from(BUCKET).remove([path]);
      if (storageError) throw storageError;
    }
    const { error } = await sb.from('evidences').delete().eq('id', evId);
    if (error) throw error;
    toast(isFilebeamUrl(path) ? 'Imagen quitada del reporte; FileBeam conserva el archivo público.' : 'Evidencia eliminada.');
    await refreshAll();
    renderEvidences(r, canEdit);
  } catch (err) {
    fail(err, 'No se pudo eliminar la evidencia');
  }
}

async function deleteReport(r) {
  if (!confirm('¿Eliminar este reporte? Las imágenes de FileBeam tienen enlaces públicos y no se borrarán del servidor.')) return;
  try {
    const { data: evs, error: evidencesError } = await sb.from('evidences').select('file_path').eq('report_id', r.id);
    if (evidencesError) throw evidencesError;
    const legacyPaths = (evs || []).map(e => e.file_path).filter(path => !isFilebeamUrl(path));
    if (legacyPaths.length) {
      const { error: storageError } = await sb.storage.from(BUCKET).remove(legacyPaths);
      if (storageError) throw storageError;
    }
    const { data, error } = await sb.from('reports').delete().eq('id', r.id).select();
    if (error) throw error;
    if (!data?.length) throw new Error('No tienes permiso para eliminar este reporte.');
    bootstrap.Modal.getInstance($('#modal-report'))?.hide();
    toast('Reporte eliminado.');
    await refreshAll();
  } catch (err) {
    fail(err, 'No se pudo eliminar el reporte');
  }
}

async function reviewReport(r) {
  const status = $('input[name="rev-status"]:checked')?.value;
  const comment = $('#rev-comment').value.trim();
  if (!status) return toast('Elige un estado.', 'warning');
  const btn = $('#btn-review');
  setBusy(btn, true, 'Guardando…');
  try {
    const { error } = await sb.rpc('review_report', { p_id: r.id, p_status: status, p_comment: comment || null });
    if (error) throw error;
    toast('Revisión guardada.');
    bootstrap.Modal.getInstance($('#modal-report'))?.hide();
    await refreshAll();
  } catch (err) {
    fail(err, 'No se pudo guardar la revisión');
  } finally {
    setBusy(btn, false);
  }
}

/* ---------- Panel del equipo (admin) ---------- */
function adminFiltered() {
  const wkVal = $('#adm-weekend').value;
  const wk = wkVal ? snapISO(wkVal) : '';
  const mem = $('#adm-member').value;
  const st = $('#adm-status').value;
  const q = $('#adm-search').value.trim().toLowerCase();
  return state.all.filter(r =>
    (!wk || r.weekend === wk) &&
    (!mem || r.user_id === mem) &&
    (!st || r.status === st) &&
    (!q || `${r.title} ${r.description || ''}`.toLowerCase().includes(q)));
}

function statTile(label, num, color) {
  return `<div class="col-6 col-md-3"><div class="stat-tile" style="--tile:${color}">
    <div class="stat-num">${num}</div><div class="stat-label">${label}</div></div></div>`;
}

function renderAdmin() {
  const rows = adminFiltered();
  const count = s => rows.filter(r => r.status === s).length;

  $('#adm-stats').innerHTML =
    statTile('Reportes', rows.length, '#4f46e5') +
    statTile('Pendientes', count('enviado'), '#f59e0b') +
    statTile('Aprobados', count('aprobado'), '#22c55e') +
    statTile('Rechazados', count('rechazado'), '#ef4444');

  $('#adm-count').textContent = `${rows.length} reporte(s)`;
  $('#adm-body').innerHTML = rows.length ? rows.map(r => `
    <tr class="clickable" data-id="${esc(r.id)}">
      <td class="text-nowrap">${esc(weekendLabel(r.weekend))}</td>
      <td class="text-nowrap">${esc(memberName(r.user_id))}</td>
      <td><div class="fw-semibold">${esc(r.title)}</div></td>
      <td class="text-center"><span class="badge rounded-pill text-bg-light border"><i class="bi bi-paperclip"></i> ${evCount(r)}</span></td>
      <td>${statusBadge(r.status)}</td>
      <td class="text-end"><button class="btn btn-sm btn-outline-primary" type="button">${isReportManager()?'Ver':'Revisar'}</button></td>
    </tr>`).join('') : emptyRow(6, 'No hay reportes con esos filtros.');

  renderMissing();
}

function renderMissing() {
  const box = $('#adm-missing');
  const wkVal = $('#adm-weekend').value;
  if (!wkVal) {
    box.innerHTML = '<span class="text-muted">Elige un fin de semana para ver quién no ha entregado.</span>';
    return;
  }
  const wk = snapISO(wkVal);
  const delivered = new Set(state.all.filter(r => r.weekend === wk).map(r => r.user_id));
  const requested = new Set((state.extensions || []).filter(x => x.weekend === wk).map(x => x.user_id));
  const missing = state.members.filter(m => m.is_active !== false && !['admin','fullstack','gerente'].includes(m.role) && !delivered.has(m.id) && !requested.has(m.id));
  box.innerHTML = missing.length
    ? `<div class="text-muted mb-2">${esc(weekendLabel(wk))}</div>` +
      missing.map(m => `<div class="border-bottom py-2"><div class="d-flex align-items-center gap-2"><i class="bi bi-circle-fill text-danger" style="font-size:.5rem"></i><span>${esc(m.full_name)}</span></div><button class="btn btn-sm btn-outline-primary mt-1" data-request-permission="${esc(m.id)}" data-weekend="${esc(wk)}"><i class="bi bi-envelope me-1"></i>Solicitar evidencias o permiso</button></div>`).join('')
    : (state.extensions || []).some(x => x.weekend === wk && x.status === 'pendiente')
      ? '<span class="text-info"><i class="bi bi-hourglass-split me-1"></i>Los integrantes que faltaban ya solicitaron permiso; revisa las solicitudes.</span>'
      : '<span class="text-success"><i class="bi bi-check-circle-fill me-1"></i>Todos entregaron o ya solicitaron permiso.</span>';
}

function exportRows() {
  const period=$('#adm-export-period').value, value=$('#adm-weekend').value;
  const base=state.all.filter(r=>{
    const member=$('#adm-member').value, status=$('#adm-status').value, q=$('#adm-search').value.trim().toLowerCase();
    return (!member||r.user_id===member)&&(!status||r.status===status)&&(!q||`${r.title} ${r.description||''}`.toLowerCase().includes(q));
  });
  if(period==='all')return base;
  const day=snapISO(value||currentWeekendISO());
  return base.filter(r=>period==='week'?r.weekend===day:r.weekend.slice(0,7)===day.slice(0,7));
}

const reportRole = r => r.role_snapshot || state.members.find(m=>m.id===r.user_id)?.role || 'Sin rol histórico';
const reportTeam = r => r.team_name_snapshot || 'Sin equipo';

function exportPeriodLabel() {
  const period=$('#adm-export-period').value;
  const date=$('#adm-weekend').value || currentWeekendISO();
  if(period==='week') return `Semana ${weekendLabel(snapISO(date))}`;
  if(period==='month') return `Mes ${date.slice(0,7)}`;
  return 'Todo el historial disponible';
}

async function loadExportEvidence(rows) {
  const byReport = new Map(rows.map(r=>[r.id,[]]));
  if(!rows.length)return byReport;
  let evidenceResult;
  try {
    evidenceResult = await withTimeout(
      sb.from('evidences').select('id,report_id,file_path,file_name,mime_type')
        .in('report_id',rows.map(r=>r.id)).order('created_at'),
      12000, 'Tiempo de espera al consultar evidencias'
    );
  } catch(error) {
    console.warn('No se pudieron consultar las evidencias; se exportarán los reportes sin imágenes.', error);
    return byReport;
  }
  const {data:evidences,error}=evidenceResult;
  if(error) { console.warn('No se pudieron consultar las evidencias; se exportarán los reportes sin imágenes.', error); return byReport; }
  const legacy=(evidences||[]).filter(e=>!isFilebeamUrl(e.file_path));
  let signed={data:[],error:null};
  if(legacy.length) {
    try {
      signed=await withTimeout(
        sb.storage.from(BUCKET).createSignedUrls(legacy.map(e=>e.file_path),3600),
        12000, 'Tiempo de espera al firmar evidencias'
      );
    } catch(error) { signed={data:[],error}; }
  }
  if(signed.error) console.warn('No se pudieron firmar algunas evidencias antiguas; se exportarán las evidencias disponibles.', signed.error);
  const signedByPath=new Map((signed.data||[]).map(x=>[x.path,x.signedUrl]));
  (evidences||[]).forEach(e=>{
    const url=isFilebeamUrl(e.file_path)?e.file_path:signedByPath.get(e.file_path);
    byReport.get(e.report_id)?.push({...e,url:url||null});
  });
  return byReport;
}

async function makeExportRecords(rows, evidence) {
  const { data: { session } } = await sb.auth.getSession();
  const accessToken = session?.access_token;
  return rows.map(r => ({
    team: reportTeam(r), role: roleLabels[reportRole(r)] || reportRole(r), member: memberName(r.user_id),
    weekend: weekendLabel(r.weekend), weekendDate: parseISO(r.weekend), title: r.title || '', description: r.description || '',
    status: (STATUS[r.status] || STATUS.enviado).label, comment: r.admin_comment || '', created_at: r.created_at,
    createdLabel: new Date(r.created_at).toLocaleString('es-CO'),
    expectedEvidenceCount: r.evidences?.[0]?.count || 0,
    evidences: (evidence.get(r.id) || []).map(item => ({
      ...item,
      fetchUrl: isFilebeamUrl(item.url) && item.id
        ? `${CONFIG.SUPABASE_URL}/functions/v1/filebeam-image?evidence_id=${encodeURIComponent(item.id)}`
        : item.url,
      accessToken: isFilebeamUrl(item.url) ? accessToken : null,
      apiKey: isFilebeamUrl(item.url) ? CONFIG.SUPABASE_ANON_KEY : null
    }))
  }));
}

function exportFilename(extension) {
  return `informe_classcontrol_${window.ReportExport.safeFilenamePart($('#adm-export-period').value)}_${window.ReportExport.safeFilenamePart($('#adm-weekend').value || currentWeekendISO())}.${extension}`;
}

async function exportExcel() {
  const button = $('#adm-export'), rows = exportRows();
  if (!rows.length) return toast('No hay datos para exportar.', 'warning');
  setBusy(button, true, 'Preparando Excel…');
  try {
    const evidence = await loadExportEvidence(rows);
    const result = await window.ReportExport.excel({ reports: await makeExportRecords(rows, evidence), filename: exportFilename('xlsx') });
    toast(result?.skippedImages ? `Excel generado; se omitieron ${result.skippedImages} imágenes. Confirma que filebeam-image esté desplegada.` : 'Archivo Excel generado.');
  } catch (error) { fail(error, 'No se pudo generar el Excel'); }
  finally { setBusy(button, false); }
}

async function requestExtension() {
  const file = $('#extension-photo').files[0], reason = $('#extension-reason').value.trim();
  if (!file || !isImageFile(file)) return toast('Adjunta una foto de evidencia.', 'warning');
  const bad = validateFiles([file]);
  if (bad) return toast(bad, 'warning');
  if (!reason) return toast('Explica el motivo de la solicitud.', 'warning');
  let uploaded;
  try { uploaded = await uploadImageToFilebeam(file, { purpose: 'extension', weekend: currentWeekendISO() }); }
  catch (error) { return fail(error, 'No se pudo subir la evidencia'); }
  const {error}=await sb.from('extension_requests').insert({user_id:state.user.id,weekend:currentWeekendISO(),reason,evidence_path:uploaded.url});
  if(error)return fail(error,'No se pudo guardar la solicitud');
  $('#extension-box').classList.add('d-none'); toast('Solicitud enviada para revisión.');
}

async function saveSchedule() {
  const weekend=$('#schedule-weekend').value, due=$('#schedule-due').value;
  if(!weekend||!due) return toast('Indica la semana y su fecha límite.','warning');
  const {error}=await sb.from('report_schedules').upsert({weekend:snapISO(weekend),due_at:new Date(due).toISOString(),updated_by:state.user.id});
  if(error)return fail(error,'No se pudo guardar la fecha');
  const reminder=await sb.functions.invoke('brevo-notify',{body:{action:'deadline_reminder',weekend:snapISO(weekend),dueAt:new Date(due).toISOString()}});
  toast(reminder.error?'Fecha límite guardada; no se pudo enviar el correo de aviso.':'Fecha límite guardada y correo de aviso enviado.',reminder.error?'warning':'success');
  await loadSchedule(); renderMine();
}

function renderAdminRequests() {
  const exts=(state.extensions||[]).filter(x=>x.status==='pendiente');
  $('#adm-extensions').innerHTML='<h6>Solicitudes de prórroga</h6>'+ (exts.length?exts.map(x=>`<div class="border rounded p-2 mb-2"><strong>${esc(memberName(x.user_id))}</strong> · ${esc(weekendLabel(x.weekend))}<p class="mb-1">${esc(x.reason)}</p><button class="btn btn-sm btn-outline-primary me-1" data-evidence="${esc(x.evidence_path)}">Ver foto</button><button class="btn btn-sm btn-success" data-extension="${esc(x.id)}">Aprobar un día</button><button class="btn btn-sm btn-outline-danger ms-1" data-extension="${esc(x.id)}" data-approve="false">Rechazar</button></div>`).join(''):'<p class="text-muted small">No hay solicitudes pendientes.</p>');
  $$('[data-extension]').forEach(b=>b.onclick=async()=>{const {error}=await sb.rpc('review_extension',{p_id:b.dataset.extension,p_approve:b.dataset.approve!=='false'});if(error)return fail(error,'No se pudo revisar');toast('Solicitud revisada.');await refreshAll();});
  $$('[data-evidence]').forEach(b=>b.onclick=async()=>{
    const path=b.dataset.evidence;
    if(isFilebeamUrl(path)){window.open(path,'_blank','noopener');return;}
    const {data,error}=await sb.storage.from(BUCKET).createSignedUrl(path,3600);
    if(error)return fail(error,'No se pudo abrir la foto');
    window.open(data.signedUrl,'_blank','noopener');
  });
}

async function exportHTML(kind) {
  if(kind!=='word') return;
  const rows=exportRows(); if(!rows.length)return toast('No hay datos para exportar.','warning');
  const period=$('#adm-export-period').value, periodLabel=exportPeriodLabel();
  let evidence;
  try { evidence=await loadExportEvidence(rows); }
  catch(error) { return fail(error,'No se pudieron cargar las imágenes del informe'); }
  const dateGenerated=new Date().toLocaleString('es-CO',{dateStyle:'long',timeStyle:'short'});
  const title=`Informe de trabajo · Sistema ClassControl · ${periodLabel}`;
  const grouped=new Map();
  rows.forEach(r=>{
    const key=reportTeam(r); if(!grouped.has(key))grouped.set(key,[]); grouped.get(key).push(r);
  });
  const teamSections=[...grouped.entries()].sort(([a],[b])=>a.localeCompare(b,'es')).map(([team,teamRows])=>{
    const roleGroups=new Map();
    teamRows.forEach(r=>{const role=reportRole(r);if(!roleGroups.has(role))roleGroups.set(role,[]);roleGroups.get(role).push(r);});
    const rolesHtml=[...roleGroups.entries()].sort(([a],[b])=>(roleLabels[a]||a).localeCompare(roleLabels[b]||b,'es')).map(([role,roleRows])=>
      `<h3>${esc(roleLabels[role]||role)}</h3>${roleRows.map(r=>{
        const images=(evidence.get(r.id)||[]).filter(e=>e.url&&e.mime_type?.startsWith('image/'));
        const imageHtml=images.length?`<div class="images">${images.map(img=>`<figure><a href="${esc(img.url)}"><img src="${esc(img.url)}" alt="${esc(img.file_name)}"></a><figcaption>${esc(img.file_name)}</figcaption></figure>`).join('')}</div>`:'<p class="muted">Sin imágenes adjuntas.</p>';
        return `<article class="report"><h2>${esc(r.title)}</h2><p class="meta"><strong>${esc(memberName(r.user_id))}</strong> · ${esc(weekendLabel(r.weekend))} · Entregado: ${esc(new Date(r.created_at).toLocaleString('es-CO'))} · Estado: ${esc((STATUS[r.status]||STATUS.enviado).label)}</p><h4>Trabajo realizado</h4><div class="description">${esc(r.description||'Sin descripción.')}</div>${r.admin_comment?`<p><strong>Comentario de revisión:</strong> ${esc(r.admin_comment)}</p>`:''}<h4>Evidencias</h4>${imageHtml}</article>`;
      }).join('')}`
    ).join('');
    return `<section><h2 class="team">${esc(team)}</h2>${rolesHtml}</section>`;
  }).join('');
  const roster=state.members.filter(m=>m.is_active!==false&&!['admin','fullstack','gerente'].includes(m.role));
  const periodRows=state.all.filter(r=>period==='all'||(period==='week'?r.weekend===snapISO($('#adm-weekend').value||currentWeekendISO()):r.weekend.slice(0,7)===($('#adm-weekend').value||currentWeekendISO()).slice(0,7)));
  const deliveredInPeriod=new Set(periodRows.map(r=>r.user_id));
  const noReport=roster.filter(m=>!deliveredInPeriod.has(m.id));
  const noReportHtml=noReport.length?`<section class="no-report"><h2>Integrantes activos sin reporte en este informe</h2><ul>${noReport.map(m=>{
    const teamId=state.teamMemberships.find(x=>x.user_id===m.id)?.team_id;
    const team=state.teams.find(t=>t.id===teamId)?.name||'Sin equipo';
    return `<li>${esc(m.full_name)} · ${esc(roleLabels[m.role]||m.role)} · ${esc(team)}</li>`;
  }).join('')}</ul><p class="muted">Esta lista usa los roles y equipos actuales al generar el documento.</p></section>`:'';
  const roleSummary=[...new Set([...rows.map(reportRole),...state.members.filter(m=>m.is_active!==false).map(m=>m.role)])].map(role=>roleLabels[role]||role).sort((a,b)=>a.localeCompare(b,'es')).join(', ')||'Sin roles';
  const doc=`<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
    body{font-family:Arial,sans-serif;color:#172033;line-height:1.5;margin:36px}h1{font-size:28px;color:#253478;margin-bottom:4px}h2{color:#253478;border-bottom:1px solid #ccd3e8;padding-bottom:6px}h2.team{margin-top:34px;background:#f2f4fb;padding:10px}h3{color:#3949ab;margin-top:22px}h4{margin:14px 0 4px}.cover{border-bottom:4px solid #4f46e5;padding-bottom:20px;margin-bottom:26px}.muted,.meta{color:#526078}.report{border:1px solid #d7dced;border-radius:8px;padding:16px;margin:14px 0 22px;page-break-inside:avoid}.description{white-space:pre-wrap}.images{display:flex;flex-wrap:wrap;gap:12px}.images figure{margin:0;width:31%;}.images img{width:100%;max-height:280px;object-fit:contain;border:1px solid #d7dced;border-radius:5px}.images figcaption{font-size:11px;color:#526078}.no-report{margin-top:30px;background:#f8fafc;padding:12px}@media print{body{margin:18mm}.report{break-inside:avoid}}
    </style></head><body><header class="cover"><p><strong>EQUIPO DEL SISTEMA CLASSCONTROL</strong></p><h1>Informe de trabajo del equipo</h1><p><strong>Período:</strong> ${esc(periodLabel)}<br><strong>Fecha de generación:</strong> ${esc(dateGenerated)}<br><strong>Reportes:</strong> ${rows.length} · <strong>Integrantes con entregas:</strong> ${new Set(rows.map(r=>r.user_id)).size}<br><strong>Roles incluidos:</strong> ${esc(roleSummary)}</p><p>Este informe reúne el trabajo descrito por cada integrante, su equipo y rol al momento de la entrega, las fechas, revisiones y evidencias adjuntas.</p></header>${teamSections}${noReportHtml}<footer><hr><small>ClassControl · Informe generado el ${esc(dateGenerated)}</small></footer></body></html>`;
  const blob=new Blob([doc],{type:'application/msword;charset=utf-8'}),a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=`informe_classcontrol_${period}_${$('#adm-weekend').value||currentWeekendISO()}.doc`;a.click();URL.revokeObjectURL(a.href);
}

async function exportPowerPoint() {
  const button = $('#adm-ppt'), rows = exportRows();
  if (!rows.length) return toast('No hay datos para exportar.', 'warning');
  setBusy(button, true, 'Preparando PowerPoint…');
  try {
    const evidence = await loadExportEvidence(rows), records = await makeExportRecords(rows, evidence);
    const roles = [...new Set([...rows.map(reportRole), ...state.members.filter(m => m.is_active !== false).map(m => m.role)])]
      .map(role => roleLabels[role] || role).sort((a, b) => a.localeCompare(b, 'es')).join(' · ') || 'Sin roles';
    const result = await window.ReportExport.powerpoint({
      reports: records, title: 'Informe de trabajo del equipo ClassControl', periodLabel: exportPeriodLabel(),
      generated: new Date().toLocaleString('es-CO', { dateStyle: 'long', timeStyle: 'short' }),
      filename: exportFilename('pptx'), roles
    });
    toast(result?.skippedImages ? `PowerPoint generado; se omitieron ${result.skippedImages} imágenes. Confirma que filebeam-image esté desplegada.` : 'Archivo PowerPoint generado.');
  } catch (error) { fail(error, 'No se pudo generar el PowerPoint'); }
  finally { setBusy(button, false); }
}

/* ---------- Eventos ---------- */
function bindEvents() {
  // Login
  $('#form-login').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = e.submitter || $('button[type=submit]', e.target);
    setBusy(btn, true, 'Ingresando…');
    const { error } = await sb.auth.signInWithPassword({
      email: $('#login-email').value.trim(),
      password: $('#login-pass').value
    });
    setBusy(btn, false);
    if (error) showAuthMsg(authError(error.message));
  });

  // Alta de usuarios: el servidor valida que quien llama sea fullstack.
  $('#form-create-user').addEventListener('submit', async e => {
    e.preventDefault();
    const btn=$('#btn-create-user'), name=$('#user-name').value.trim(), password=$('#user-password').value;
    if(password.length<8)return toast('La contraseña inicial debe tener al menos 8 caracteres.','warning');
    setBusy(btn,true,'Creando…');
    try {
      const {data,error}=await sb.functions.invoke('create-user',{body:{fullName:name,email:$('#user-email').value.trim(),password,role:$('#user-role').value}});
      if(error){let message=error.message;try{const payload=await error.context?.json();message=payload?.error||payload?.message||message;}catch{}throw new Error(message);}
      $('#form-create-user').reset(); toast(`Cuenta creada para ${data.fullName}.`); await loadAdminData();
    } catch(err) { fail(err,'No se pudo crear la cuenta'); }
    finally { setBusy(btn,false); }
  });

  $('#form-create-team').addEventListener('submit', async e => {
    e.preventDefault();
    const form=e.currentTarget, button=$('button[type="submit"]',form), name=$('#team-name').value.trim();
    if(name.length<2)return toast('El nombre del equipo debe tener al menos 2 caracteres.','warning');
    setBusy(button,true,'Creando…');
    try {
      await invokeManageUser({action:'create_team',name});
      form.reset(); toast(`Equipo “${name}” creado.`); await loadAdminData();
    } catch(error) { fail(error,'No se pudo crear el equipo'); }
    finally { setBusy(button,false); }
  });

  $('#btn-logout').addEventListener('click', () => sb.auth.signOut());

  // Navegación
  $('#main-tabs').addEventListener('click', e => {
    const b = e.target.closest('[data-view]');
    if (b) showView(b.dataset.view);
  });
  document.addEventListener('click', e => {
    const g = e.target.closest('[data-goto]');
    if (g) showView(g.dataset.goto);
    if (e.target.closest('#banner-new')) { e.preventDefault(); showView('new'); }
    const mode = e.target.closest('[data-ai-mode]');
    if (mode) {
      const reportMode = mode.dataset.aiMode === 'report';
      $('#ai-report-panel').classList.toggle('d-none', !reportMode);
      $('#ai-code-panel').classList.toggle('d-none', reportMode);
      $$('[data-ai-mode]').forEach(button => {
        const active = button === mode;
        button.classList.toggle('active', active);
        button.setAttribute('aria-selected', String(active));
      });
      $('#ai-analysis-result').innerHTML = '';
    }
  });

  const bindAIButtons = (buttons, payloadFactory, label) => buttons.forEach(({ selector, providers }) => {
    $(selector).addEventListener('click', () => {
      const payload = payloadFactory();
      if (!payload) return;
      runAIDetector($(selector), payload, `Analizando con ${label}…`, providers);
    });
  });
  bindAIButtons([
    { selector: '#ai-report-gemini', providers: ['Gemini'] },
    { selector: '#ai-report-groq', providers: ['Groq'] },
    { selector: '#ai-report-both', providers: ['Gemini', 'Groq'] },
  ], () => {
    const reportId = $('#ai-report-select').value;
    if (!reportId) { toast('Selecciona un reporte para analizar.', 'warning'); return null; }
    return { type: 'report', reportId };
  }, 'reporte');
  bindAIButtons([
    { selector: '#ai-code-gemini', providers: ['Gemini'] },
    { selector: '#ai-code-groq', providers: ['Groq'] },
    { selector: '#ai-code-both', providers: ['Gemini', 'Groq'] },
  ], () => {
    const code = $('#ai-code-input').value.trim();
    if (!code) { toast('Pega el código que quieres analizar.', 'warning'); return null; }
    if (code.length > 30000) { toast('El código supera el límite de 30.000 caracteres.', 'warning'); return null; }
    return { type: 'code', code };
  }, 'código');

  // Mis reportes
  ['#mine-weekend', '#mine-status'].forEach(s => $(s).addEventListener('input', renderMine));
  $('#mine-clear').addEventListener('click', () => {
    $('#mine-weekend').value = ''; $('#mine-status').value = ''; renderMine();
  });
  $('#mine-body').addEventListener('click', e => {
    const tr = e.target.closest('tr[data-id]');
    if (tr) openReport(tr.dataset.id);
  });

  // Nuevo reporte
  $('#new-weekend').addEventListener('change', updateWeekendHint);
  $('#new-files').addEventListener('change', e => {
    const files = [...e.target.files];
    if (files.length > MAX_REPORT_IMAGES) {
      e.target.value = '';
      $('#new-files-list').innerHTML = '';
      return toast(`Puedes adjuntar máximo ${MAX_REPORT_IMAGES} imágenes por reporte.`, 'warning');
    }
    $('#new-files-list').innerHTML = files.map(f => {
      const invalid = !isImageFile(f) || f.size > MAX_FILE_MB * 1024 * 1024;
      return `<li class="${invalid ? 'text-danger' : 'text-muted'}"><i class="bi bi-image"></i> ${esc(f.name)} · ${(f.size / 1024 / 1024).toFixed(2)} MB${invalid ? ' (formato no permitido o supera 10 MB)' : ''}</li>`;
    }).join('');
  });
  $('#form-new').addEventListener('submit', submitNewReport);

  // Panel admin
  ['#adm-weekend', '#adm-member', '#adm-status'].forEach(s => $(s).addEventListener('input', renderAdmin));
  $('#adm-search').addEventListener('input', renderAdmin);
  $('#adm-all-weekends').addEventListener('click', () => { $('#adm-weekend').value = ''; renderAdmin(); });
  $('#adm-export').addEventListener('click', exportExcel);
  $('#btn-extension').addEventListener('click', requestExtension);
  $('#btn-schedule').addEventListener('click', saveSchedule);
  $('#btn-notify-missing').addEventListener('click', async()=>{const {error}=await sb.functions.invoke('brevo-notify',{body:{action:'missing_members',weekend:snapISO($('#schedule-weekend').value)}});if(error)return fail(error,'No se pudieron notificar los pendientes');toast('Avisos enviados a quienes faltan.');});
  $('#adm-missing').addEventListener('click', async e=>{const button=e.target.closest('[data-request-permission]');if(!button)return;setBusy(button,true,'Enviando…');const {error}=await sb.functions.invoke('brevo-notify',{body:{action:'request_extension_invite',weekend:button.dataset.weekend,reportId:button.dataset.requestPermission}});if(error){setBusy(button,false);return fail(error,'No se pudo enviar el correo');}toast('Correo enviado al integrante.');});
  $('#adm-word').addEventListener('click', () => exportHTML('word'));
  $('#adm-ppt').addEventListener('click', exportPowerPoint);
  $('#schedule-weekend').value = currentWeekendISO();
  $('#adm-body').addEventListener('click', e => {
    const tr = e.target.closest('tr[data-id]');
    if (tr) openReport(tr.dataset.id);
  });
}

document.addEventListener('DOMContentLoaded', boot);
