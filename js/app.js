'use strict';

/* =====================================================
   Reportes ClassControl - lógica del frontend
   Supabase: Auth + Postgres (RLS) + Storage
   ===================================================== */

const BUCKET = 'evidencias';
const MAX_FILE_MB = 10;
const roleLabels = { backend: 'Programador de backend', frontend: 'Programador de frontend', documentor: 'Documentador', fullstack: 'Programador fullstack', member: 'Integrante', admin: 'Administrador' };

let sb = null; // cliente de Supabase (se crea en boot)

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  user: null,
  profile: null,
  mine: [],      // reportes propios
  all: [],       // todos los reportes (solo admin)
  members: []    // perfiles (solo admin)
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
    if (f.size > MAX_FILE_MB * 1024 * 1024) return `"${f.name}" supera ${MAX_FILE_MB} MB.`;
  }
  return null;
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
  $('#auth-view').classList.add('d-none');
  $('#app-view').classList.remove('d-none');
  $('#nav-name').textContent = state.profile.full_name;
  $('#nav-role').textContent = roleLabels[state.profile.role] || 'Integrante';
  $('#tab-admin').classList.toggle('d-none', !isFullstack());

  initNewForm();
  $('#adm-weekend').value = currentWeekendISO();
  await refreshAll();
  showView('mine');
}

/* ---------- Navegación ---------- */
function showView(name) {
  $$('[data-view-panel]').forEach(p => p.classList.toggle('d-none', p.dataset.viewPanel !== name));
  $$('#main-tabs .nav-link').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  window.scrollTo({ top: 0 });
}

/* ---------- Carga de datos ---------- */
async function refreshAll() {
  try {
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
  const [reps, mems, extensions] = await Promise.all([
    sb.from('reports').select('*, evidences(count)')
      .order('weekend', { ascending: false })
      .order('created_at', { ascending: false }),
    sb.from('profiles').select('*').order('full_name'),
    sb.from('extension_requests').select('*').eq('status','pendiente').order('requested_at')
  ]);
  if (reps.error) throw reps.error;
  if (mems.error) throw mems.error;
  if (extensions.error) throw extensions.error;
  state.all = reps.data || [];
  state.members = mems.data || [];
  state.extensions = extensions.data || [];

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
  body.innerHTML=state.members.map(m=>{
    const active=m.is_active!==false, privileged=['admin','fullstack'].includes(m.role), self=m.id===state.user.id;
    return `<tr><td class="fw-semibold">${esc(m.full_name)}</td><td>${esc(m.email||'—')}</td><td>${esc(roleLabels[m.role]||m.role)}</td><td><span class="badge ${active?'text-bg-success':'text-bg-secondary'}">${active?'Activa':'Desactivada'}</span></td><td class="text-end">${privileged||self?'<span class="small text-muted">Protegida</span>':`<button class="btn btn-sm ${active?'btn-outline-danger':'btn-outline-success'}" data-user-toggle="${esc(m.id)}" data-next-active="${!active}">${active?'Desactivar':'Activar'}</button>`}</td></tr>`;
  }).join('')||'<tr><td colspan="5" class="text-muted">No hay cuentas registradas.</td></tr>';
  $$('[data-user-toggle]',body).forEach(button=>button.addEventListener('click',async()=>{
    const shouldActivate=button.dataset.nextActive==='true';
    const person=state.members.find(m=>m.id===button.dataset.userToggle);
    if(!person)return;
    if(!confirm(`${shouldActivate?'¿Activar':'¿Desactivar'} la cuenta de ${person.full_name}?`))return;
    setBusy(button,true,shouldActivate?'Activando…':'Desactivando…');
    const {data,error}=await sb.functions.invoke('manage-user',{body:{userId:person.id,active:shouldActivate}});
    if(error){
      let message=error.message;
      try{const payload=await error.context?.json();message=payload?.error||payload?.message||message;}catch{}
      toast(message,'danger');setBusy(button,false);return;
    }
    toast(`Cuenta ${shouldActivate?'activada':'desactivada'}.`);await loadAdminData();
  }));
}

async function loadSchedule() {
  const {data,error}=await sb.from('report_schedules').select('*').eq('weekend',currentWeekendISO()).maybeSingle();
  if(error) throw error;
  const {data:ext}=await sb.from('extension_requests').select('*').eq('user_id',state.user.id).eq('weekend',currentWeekendISO()).order('requested_at',{ascending:false}).limit(1).maybeSingle();
  state.schedule=data; state.extension=ext;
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
  $('#new-weekend').disabled=!!(due<new Date()&&!done&&!(state.extension?.status==='aprobada'&&new Date(state.extension.approved_until)>new Date()));
  $('#btn-save').disabled=$('#new-weekend').disabled;
}

function emptyRow(cols, text) {
  return `<tr><td colspan="${cols}"><div class="empty-state"><i class="bi bi-inbox"></i>${esc(text)}</div></td></tr>`;
}

function renderMine() {
  renderBanner();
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
  $('#new-weekend-hint').textContent = v ? `Se registrará como: ${weekendLabel(snapISO(v))}` : '';
}

function initNewForm() {
  $('#form-new').reset();
  $('#new-weekend').value = currentWeekendISO();
  $('#new-files-list').innerHTML = '';
  updateWeekendHint();
}

async function uploadEvidences(reportId, files, onProgress) {
  let ok = 0;
  const failed = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    onProgress?.(i + 1, files.length);
    const path = `${state.user.id}/${reportId}/${Date.now()}_${i}_${safeName(f.name)}`;
    const up = await sb.storage.from(BUCKET).upload(path, f, { contentType: f.type || undefined, upsert: false });
    if (up.error) { failed.push(`${f.name} (${up.error.message})`); continue; }
    const ins = await sb.from('evidences').insert({
      report_id: reportId, file_path: path, file_name: f.name, mime_type: f.type || null
    });
    if (ins.error) {
      await sb.storage.from(BUCKET).remove([path]);
      failed.push(`${f.name} (${ins.error.message})`);
      continue;
    }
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
  if (!title) return toast('Escribe un título para el reporte.', 'warning');
  if (!files.length && !description) return toast('Escribe una descripción o adjunta evidencia.', 'warning');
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
            <input id="add-files" type="file" class="form-control" multiple accept="*/*">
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

    const signed = await sb.storage.from(BUCKET).createSignedUrls(evs.map(e => e.file_path), 3600);
    const urls = {};
    (signed.data || []).forEach(s => { if (s.signedUrl) urls[s.path] = s.signedUrl; });

    grid.innerHTML = evs.map(ev => evidenceCard(ev, urls[ev.file_path], canEdit)).join('');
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
  if (!confirm('¿Quitar esta evidencia?')) return;
  try {
    await sb.storage.from(BUCKET).remove([path]);
    const { error } = await sb.from('evidences').delete().eq('id', evId);
    if (error) throw error;
    toast('Evidencia eliminada.');
    await refreshAll();
    renderEvidences(r, canEdit);
  } catch (err) {
    fail(err, 'No se pudo eliminar la evidencia');
  }
}

async function deleteReport(r) {
  if (!confirm('¿Eliminar este reporte y todas sus evidencias? Esta acción no se puede deshacer.')) return;
  try {
    const { data: evs } = await sb.from('evidences').select('file_path').eq('report_id', r.id);
    if (evs?.length) await sb.storage.from(BUCKET).remove(evs.map(e => e.file_path));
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
      <td class="text-end"><button class="btn btn-sm btn-outline-primary" type="button">Revisar</button></td>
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
  const missing = state.members.filter(m => !['admin','fullstack'].includes(m.role) && !delivered.has(m.id));
  box.innerHTML = missing.length
    ? `<div class="text-muted mb-2">${esc(weekendLabel(wk))}</div>` +
      missing.map(m => `<div class="d-flex align-items-center gap-2 mb-1"><i class="bi bi-circle-fill text-danger" style="font-size:.5rem"></i>${esc(m.full_name)}</div>`).join('')
    : '<span class="text-success"><i class="bi bi-check-circle-fill me-1"></i>Todos entregaron.</span>';
}

function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // evita inyección de fórmulas en Excel
  return `"${s.replace(/"/g, '""')}"`;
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

function exportCSV() {
  const rows = exportRows();
  if (!rows.length) return toast('No hay datos para exportar.', 'warning');
  const head = ['Fin de semana (sábado)', 'Integrante', 'Título', 'Descripción', 'Estado', 'Comentario admin', 'Evidencias', 'Enviado'];
  const lines = [head.map(csvCell).join(',')];
  rows.forEach(r => lines.push([
    r.weekend, memberName(r.user_id), r.title, r.description || '',
    (STATUS[r.status] || STATUS.enviado).label, r.admin_comment || '', evCount(r),
    new Date(r.created_at).toLocaleString('es-CO')
  ].map(csvCell).join(',')));

  const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `reportes_${$('#adm-export-period').value}_${$('#adm-weekend').value || currentWeekendISO()}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(a.href);
}

async function requestExtension() {
  const file = $('#extension-photo').files[0], reason = $('#extension-reason').value.trim();
  if (!file || !file.type.startsWith('image/')) return toast('Adjunta una foto de evidencia.', 'warning');
  if (!reason) return toast('Explica el motivo de la solicitud.', 'warning');
  const id = crypto.randomUUID(), path = `${state.user.id}/prorrogas/${id}_${safeName(file.name)}`;
  const up = await sb.storage.from(BUCKET).upload(path,file,{contentType:file.type});
  if (up.error) return fail(up.error,'No se pudo subir la evidencia');
  const {error}=await sb.from('extension_requests').insert({user_id:state.user.id,weekend:currentWeekendISO(),reason,evidence_path:path});
  if(error){await sb.storage.from(BUCKET).remove([path]);return fail(error,'No se pudo enviar la solicitud');}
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
  const exts=state.extensions||[];
  $('#adm-extensions').innerHTML='<h6>Solicitudes de prórroga</h6>'+ (exts.length?exts.map(x=>`<div class="border rounded p-2 mb-2"><strong>${esc(memberName(x.user_id))}</strong> · ${esc(weekendLabel(x.weekend))}<p class="mb-1">${esc(x.reason)}</p><button class="btn btn-sm btn-outline-primary me-1" data-evidence="${esc(x.evidence_path)}">Ver foto</button><button class="btn btn-sm btn-success" data-extension="${esc(x.id)}">Aprobar un día</button><button class="btn btn-sm btn-outline-danger ms-1" data-extension="${esc(x.id)}" data-approve="false">Rechazar</button></div>`).join(''):'<p class="text-muted small">No hay solicitudes pendientes.</p>');
  $$('[data-extension]').forEach(b=>b.onclick=async()=>{const {error}=await sb.rpc('review_extension',{p_id:b.dataset.extension,p_approve:b.dataset.approve!=='false'});if(error)return fail(error,'No se pudo revisar');toast('Solicitud revisada.');await refreshAll();});
  $$('[data-evidence]').forEach(b=>b.onclick=async()=>{const {data,error}=await sb.storage.from(BUCKET).createSignedUrl(b.dataset.evidence,3600);if(error)return fail(error,'No se pudo abrir la foto');window.open(data.signedUrl,'_blank','noopener');});
}

async function exportHTML(kind) {
  const rows=exportRows(); if(!rows.length)return toast('No hay datos para exportar.','warning');
  const period=$('#adm-export-period').value, title=`Reporte ${period==='week'?'semanal':period==='month'?'mensual':'general'} ClassControl`;
  if(kind==='ppt') {
    if(!window.PptxGenJS)return toast('No cargó el generador de PowerPoint.','danger');
    const ppt=new window.PptxGenJS(); ppt.layout='LAYOUT_WIDE'; ppt.author='ClassControl';
    for(const r of rows){const slide=ppt.addSlide();slide.addText(title,{x:.5,y:.35,w:12,h:.4,fontSize:22,bold:true,color:'3730A3'});slide.addText(r.title,{x:.7,y:1.2,w:11.8,h:.7,fontSize:26,bold:true});slide.addText(`${memberName(r.user_id)} · ${weekendLabel(r.weekend)} · ${(STATUS[r.status]||STATUS.enviado).label}`,{x:.7,y:2,w:11.8,h:.4,fontSize:14,color:'555555'});slide.addText(r.description||'Sin descripción',{x:.7,y:2.7,w:11.8,h:3.7,fontSize:18,breakLine:false,fit:'shrink'});}
    await ppt.writeFile({fileName:`reportes_${period}_${$('#adm-weekend').value||currentWeekendISO()}.pptx`}); return;
  }
  const body=rows.map(r=>`<section style="page-break-after:always"><h1>${esc(r.title)}</h1><p>${esc(weekendLabel(r.weekend))} · ${esc(memberName(r.user_id))} · ${esc((STATUS[r.status]||STATUS.enviado).label)}</p><p>${esc(r.description||'')}</p></section>`).join('');
  const doc=`<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>${body}`;
  const blob=new Blob([doc],{type:'application/msword;charset=utf-8'}),a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=`reportes_word_${period}_${$('#adm-weekend').value||currentWeekendISO()}.doc`;a.click();URL.revokeObjectURL(a.href);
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
  });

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
    $('#new-files-list').innerHTML = [...e.target.files].map(f => {
      const big = f.size > MAX_FILE_MB * 1024 * 1024;
      return `<li class="${big ? 'text-danger' : 'text-muted'}"><i class="bi bi-paperclip"></i> ${esc(f.name)} · ${(f.size / 1024 / 1024).toFixed(2)} MB${big ? ' (demasiado grande)' : ''}</li>`;
    }).join('');
  });
  $('#form-new').addEventListener('submit', submitNewReport);

  // Panel admin
  ['#adm-weekend', '#adm-member', '#adm-status'].forEach(s => $(s).addEventListener('input', renderAdmin));
  $('#adm-search').addEventListener('input', renderAdmin);
  $('#adm-all-weekends').addEventListener('click', () => { $('#adm-weekend').value = ''; renderAdmin(); });
  $('#adm-export').addEventListener('click', exportCSV);
  $('#btn-extension').addEventListener('click', requestExtension);
  $('#btn-schedule').addEventListener('click', saveSchedule);
  $('#btn-notify-missing').addEventListener('click', async()=>{const {error}=await sb.functions.invoke('brevo-notify',{body:{action:'missing_members',weekend:snapISO($('#schedule-weekend').value)}});if(error)return fail(error,'No se pudieron notificar los pendientes');toast('Avisos enviados a quienes faltan.');});
  $('#adm-word').addEventListener('click', () => exportHTML('word'));
  $('#adm-ppt').addEventListener('click', () => exportHTML('ppt'));
  $('#schedule-weekend').value = currentWeekendISO();
  $('#adm-body').addEventListener('click', e => {
    const tr = e.target.closest('tr[data-id]');
    if (tr) openReport(tr.dataset.id);
  });
}

document.addEventListener('DOMContentLoaded', boot);
