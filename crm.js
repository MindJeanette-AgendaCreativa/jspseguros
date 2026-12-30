/**
 * JSP SEGUROS · CRM COTIZADOR MULTI-USUARIO
 * Panel privado (/crm) para Jeanette (Admin) y su equipo de ejecutivas.
 */

const STATUS_META = {
  interested: { label: '🔥 Me interesa', cls: 'st-interested' },
  evaluating: { label: '🔍 Mirando opciones', cls: 'st-evaluating' },
  sent: { label: '📤 Enviada / En secuencia', cls: 'st-sent' },
  won: { label: '🏆 Cerrada (Ganada)', cls: 'st-won' },
  not_interested_info: { label: '📩 No interesa (Pide info)', cls: 'st-not_interested_info' },
  not_interested_stop: { label: '🔕 Cerrada sin interés', cls: 'st-not_interested_stop' }
};

const PRESET_HOURS = {
  rapido: { d2: 4, d3: 8 },
  medio: { d2: 24, d3: 48 },
  largo: { d2: 48, d3: 96 }
};

const FALLBACK_TIMEZONES = [
  { code: 'CL', label: 'Chile (Santiago)', timeZone: 'America/Santiago', dial: '+56' },
  { code: 'AR', label: 'Argentina (Buenos Aires)', timeZone: 'America/Argentina/Buenos_Aires', dial: '+54' },
  { code: 'BR', label: 'Brasil (São Paulo / Brasilia)', timeZone: 'America/Sao_Paulo', dial: '+55' },
  { code: 'UY', label: 'Uruguay (Montevideo)', timeZone: 'America/Montevideo', dial: '+598' },
  { code: 'PY', label: 'Paraguay (Asunción)', timeZone: 'America/Asuncion', dial: '+595' },
  { code: 'BO', label: 'Bolivia (La Paz)', timeZone: 'America/La_Paz', dial: '+591' },
  { code: 'PE', label: 'Perú (Lima)', timeZone: 'America/Lima', dial: '+51' },
  { code: 'CO', label: 'Colombia (Bogotá)', timeZone: 'America/Bogota', dial: '+57' },
  { code: 'EC', label: 'Ecuador (Quito)', timeZone: 'America/Guayaquil', dial: '+593' },
  { code: 'MX', label: 'México (Ciudad de México)', timeZone: 'America/Mexico_City', dial: '+52' },
  { code: 'US-E', label: 'EE.UU. Este (Miami / NY)', timeZone: 'America/New_York', dial: '+1' },
  { code: 'ES', label: 'España (Madrid)', timeZone: 'Europe/Madrid', dial: '+34' }
];

const state = {
  user: null,
  users: [],
  quotes: [],
  activities: [],
  leads: [],
  policies: [],
  timezones: FALLBACK_TIMEZONES,
  resetToken: new URLSearchParams(window.location.search).get('reset') || '',
  pendingPdf: null
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg) {
  const el = $('crm-toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { el.hidden = true; }, 3500);
}

function showFeedback(el, msg, isError = false) {
  if (!el) return;
  el.textContent = msg;
  el.className = `form-feedback ${isError ? 'is-error' : 'is-success'}`;
  el.hidden = false;
}

async function apiJson(url, options = {}) {
  const resp = await fetch(url, {
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    },
    ...options
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data.error || `Error HTTP ${resp.status}`);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

/* ============================================================================
   MOTOR DE HORARIO DEL CLIENTE EN NAVEGADOR (Vista Previa Exacta 08:30 AM)
   ============================================================================ */
function getLocalParts(utcMs, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });
  const parts = fmt.formatToParts(new Date(utcMs));
  const m = {};
  for (const p of parts) {
    if (p.type !== 'literal') m[p.type] = Number(p.value);
  }
  return {
    year: m.year,
    month: m.month,
    day: m.day,
    hour: m.hour === 24 ? 0 : m.hour,
    minute: m.minute
  };
}

function zonedWallTimeToUtcMs({ year, month, day, hour, minute }, timeZone) {
  let guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  for (let i = 0; i < 3; i++) {
    const l = getLocalParts(guess, timeZone);
    const diff = Date.UTC(year, month - 1, day, hour, minute, 0) - Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, 0);
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function adjustQuietHours(candidateMs, timeZone) {
  const l = getLocalParts(candidateMs, timeZone);
  const mins = l.hour * 60 + l.minute;
  if (mins < 8 * 60 + 30) {
    return {
      utcMs: zonedWallTimeToUtcMs({ year: l.year, month: l.month, day: l.day, hour: 8, minute: 30 }, timeZone),
      shifted: true
    };
  }
  if (mins >= 21 * 60) {
    const d = new Date(Date.UTC(l.year, l.month - 1, l.day + 1, 12, 0, 0));
    return {
      utcMs: zonedWallTimeToUtcMs({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: 8, minute: 30 }, timeZone),
      shifted: true
    };
  }
  return { utcMs: candidateMs, shifted: false };
}

function formatInZone(utcMs, timeZone) {
  return new Date(utcMs).toLocaleString('es-CL', {
    timeZone,
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
}

function updateSchedulePreview() {
  const tzSelect = $('q-client-tz');
  const clockEl = $('q-client-local-clock');
  const previewEl = $('schedule-preview-box');
  if (!tzSelect || !previewEl) return;

  const tz = tzSelect.value || 'America/Santiago';
  const nowMs = Date.now();
  if (clockEl) {
    clockEl.textContent = `Hora actual en destino: ${formatInZone(nowMs, tz)}`;
  }

  const selectedCadence = document.querySelector('input[name="cadence"]:checked')?.value || 'medio';
  const customRow = $('custom-hours-row');
  if (customRow) customRow.hidden = selectedCadence !== 'personalizado';

  let d2 = 24;
  let d3 = 48;
  if (selectedCadence === 'personalizado') {
    d2 = Math.max(1, Number($('q-delay-2')?.value) || 24);
    d3 = Math.max(d2 + 1, Number($('q-delay-3')?.value) || 48);
  } else if (PRESET_HOURS[selectedCadence]) {
    d2 = PRESET_HOURS[selectedCadence].d2;
    d3 = PRESET_HOURS[selectedCadence].d3;
  }

  const a2 = adjustQuietHours(nowMs + d2 * 3600000, tz);
  const gap = Math.max(2 * 3600000, (d3 - d2) * 3600000);
  const a3 = adjustQuietHours(Math.max(nowMs + d3 * 3600000, a2.utcMs + gap), tz);

  previewEl.innerHTML = `
    <strong>Programación automática respetando 08:30 AM del país del cliente:</strong><br>
    • <strong>Mail 1:</strong> Sale al instante ahora.<br>
    • <strong>Mail 2:</strong> ${escapeHtml(formatInZone(a2.utcMs, tz))} hora cliente (${escapeHtml(formatInZone(a2.utcMs, 'America/Santiago'))} Chile)
      ${a2.shifted ? ' <em>(🌙 ajustado a 08:30 AM local)</em>' : ''}<br>
    • <strong>Mail 3:</strong> ${escapeHtml(formatInZone(a3.utcMs, tz))} hora cliente (${escapeHtml(formatInZone(a3.utcMs, 'America/Santiago'))} Chile)
      ${a3.shifted ? ' <em>(🌙 ajustado a 08:30 AM local)</em>' : ''}
  `;
}

function detectTimezoneFromPhone(phone) {
  const clean = String(phone || '').replace(/\s+/g, '');
  if (!clean.startsWith('+')) return null;
  // Ordenar por prefijo más largo primero (+598 antes que +5)
  const sorted = [...state.timezones].sort((a, b) => b.dial.length - a.dial.length);
  const match = sorted.find((t) => clean.startsWith(t.dial));
  return match ? match.timeZone : null;
}

/* ============================================================================
   DIALOGS NATIVOS & ACCESIBILIDAD
   ============================================================================ */
function setupDialogs() {
  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = $(btn.getAttribute('data-close-dialog'));
      if (target && target.open) target.close();
    });
  });

  // Fallback de light-dismiss donde closedby="any" no está disponible (Safari)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    document.querySelectorAll('dialog.crm-dialog').forEach((dialog) => {
      let downOutside = false;
      const isOutside = (e) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      dialog.addEventListener('pointerdown', (e) => { downOutside = isOutside(e); });
      dialog.addEventListener('pointerup', (e) => {
        if (downOutside && isOutside(e) && dialog.open) dialog.close();
      });
    });
  }

  document.querySelectorAll('[data-toggle-pwd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = $(btn.getAttribute('data-toggle-pwd'));
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', String(show));
      btn.textContent = show ? 'Ocultar' : 'Ver';
    });
  });
}

/* ============================================================================
   AUTENTICACIÓN Y ACTIVACIÓN
   ============================================================================ */
async function bootstrap() {
  setupDialogs();
  bindEvents();

  try {
    const status = await apiJson('/api/crm/auth');
    if (status.needsSetup && status.diagnostics) {
      renderDiagnostics(status.diagnostics);
      showAuthView('login');
      return;
    }

    if (state.resetToken) {
      showAuthView('reset');
      return;
    }

    if (status.authenticated && status.user) {
      enterApp(status.user);
      return;
    }

    if (!status.hasAdmin) {
      if ($('admin-hint-email') && status.adminEmailHint) {
        $('admin-hint-email').textContent = status.adminEmailHint;
      }
      showAuthView('admin_setup');
    } else {
      showAuthView('login');
    }
  } catch (err) {
    showAuthView('login');
    showFeedback($('login-feedback'), err.message || 'No se pudo conectar con el servidor.', true);
  }
}

function renderDiagnostics(diag) {
  const box = $('setup-diagnostics');
  if (!box) return;
  const items = [];
  if (!diag.dbConfigured) items.push(`• Base de datos Firebase Admin: <strong>Pendiente</strong> (${escapeHtml(diag.dbError || 'Falta FIREBASE_SERVICE_ACCOUNT_JSON')})`);
  if (!diag.resendConfigured) items.push('• Correo Resend: <strong>Pendiente</strong> (Falta RESEND_API_KEY)');
  if (items.length > 0) {
    box.innerHTML = `<strong>Configuración de servidor pendiente en Vercel:</strong><br>${items.join('<br>')}`;
    box.hidden = false;
  } else {
    box.hidden = true;
  }
}

function showAuthView(mode) {
  $('auth-shell').hidden = false;
  $('app-shell').hidden = true;
  $('admin-setup-section').hidden = mode !== 'admin_setup';
  $('reset-password-section').hidden = mode !== 'reset';
  $('login-section').hidden = mode !== 'login';
}

async function enterApp(user) {
  state.user = user;
  $('auth-shell').hidden = true;
  $('app-shell').hidden = false;

  const isAdmin = user.role === 'admin';
  $('user-name-label').textContent = user.name;
  const badge = $('user-role-badge');
  badge.textContent = isAdmin ? 'Admin' : 'Ejecutiva';
  badge.classList.toggle('is-admin', isAdmin);

  $('tab-btn-team').hidden = !isAdmin;
  $('admin-owner-filter-wrap').hidden = !isAdmin;
  $('admin-team-metrics').hidden = !isAdmin;
  $('th-owner').hidden = !isAdmin;
  $('q-assign-wrap').hidden = !isAdmin;
  if ($('btn-sync-sheet')) $('btn-sync-sheet').hidden = !isAdmin;
  if ($('btn-pull-sheet')) $('btn-pull-sheet').hidden = !isAdmin;

  $('quotes-scope-subtitle').textContent = isAdmin
    ? 'Vista Administradora: ves tus cotizaciones y el desempeño completo de tu equipo.'
    : 'Vista Ejecutiva: aquí ves únicamente tus propias cotizaciones, ventas y actividades.';

  await loadAllData();

  if (user.mustChangePassword) {
    showToast('Por seguridad, te recomendamos actualizar tu contraseña temporal.');
    $('pwd-modal').showModal();
  }
}

/* ============================================================================
   CARGA Y RENDER DE DATOS CRM
   ============================================================================ */
async function loadAllData() {
  const promises = [loadQuotes(), loadLeads(), loadPolicies()];
  if (state.user?.role === 'admin') {
    promises.push(loadUsers());
  }
  await Promise.all(promises);
  populateTimezoneSelect();
  updateSchedulePreview();
}

async function loadPolicies() {
  try {
    const ownerFilter = state.user?.role === 'admin' ? ($('filter-owner')?.value || '') : '';
    const url = ownerFilter ? `/api/crm/policies?ownerId=${encodeURIComponent(ownerFilter)}` : '/api/crm/policies';
    const data = await apiJson(url);
    state.policies = data.policies || [];
    renderPoliciesTable();
  } catch (err) {
    console.warn('Error cargando base de datos:', err);
  }
}

async function loadQuotes() {
  const ownerFilter = state.user?.role === 'admin' ? ($('filter-owner')?.value || '') : '';
  const url = ownerFilter ? `/api/crm/quotes?ownerId=${encodeURIComponent(ownerFilter)}` : '/api/crm/quotes';
  const data = await apiJson(url);
  state.quotes = data.quotes || [];
  state.activities = data.activities || [];
  if (Array.isArray(data.timezones) && data.timezones.length > 0) {
    state.timezones = data.timezones;
  }
  renderKpis();
  renderAdminTeamMetrics();
  renderQuotesTable();
}

async function loadLeads() {
  try {
    const data = await apiJson('/api/crm/leads');
    state.leads = data.leads || [];
    const pendingCount = state.leads.filter((l) => l.status === 'nuevo').length;
    const pill = $('leads-count-pill');
    if (pill) {
      pill.textContent = String(pendingCount);
      pill.hidden = pendingCount === 0;
    }
    renderLeadsTable();
  } catch (err) {
    console.warn('Error cargando leads:', err);
  }
}

async function loadUsers() {
  const data = await apiJson('/api/crm/users');
  state.users = data.users || [];
  renderTeamTable();
  populateAdminUserSelectors();
}

function populateTimezoneSelect() {
  const sel = $('q-client-tz');
  if (!sel || sel.options.length > 0) return;
  for (const tz of state.timezones) {
    const opt = document.createElement('option');
    opt.value = tz.timeZone;
    opt.textContent = `${tz.label} (${tz.dial})`;
    opt.dataset.country = tz.label.split(' (')[0];
    sel.appendChild(opt);
  }
  sel.value = 'America/Santiago';
}

function populateAdminUserSelectors() {
  const filterSel = $('filter-owner');
  const assignSel = $('q-assign-owner');
  const activeUsers = state.users.filter((u) => u.active);

  if (filterSel) {
    const prev = filterSel.value;
    filterSel.innerHTML = '<option value="">Todo el equipo (Admin)</option>';
    for (const u of state.users) {
      const opt = document.createElement('option');
      opt.value = u.id;
      opt.textContent = `${u.name}${u.role === 'admin' ? ' (Admin)' : ''}${!u.active ? ' [Pausada]' : ''}`;
      filterSel.appendChild(opt);
    }
    filterSel.value = prev;
  }

  if (assignSel) {
    assignSel.innerHTML = '';
    for (const u of activeUsers) {
      const opt = document.createElement('option');
      opt.value = u.id;
      opt.textContent = `${u.name}${u.role === 'admin' ? ' (Admin)' : ''}`;
      assignSel.appendChild(opt);
    }
    if (state.user) assignSel.value = state.user.uid;
  }
}

function renderKpis() {
  const qs = state.quotes;
  $('kpi-total').textContent = String(qs.length);
  $('kpi-interested').textContent = String(qs.filter((q) => q.status === 'interested').length);
  $('kpi-evaluating').textContent = String(qs.filter((q) => q.status === 'evaluating').length);
  $('kpi-won').textContent = String(qs.filter((q) => q.status === 'won').length);
  $('kpi-active-seq').textContent = String(qs.filter((q) =>
    q.scheduledEmails?.mail2Status === 'scheduled' || q.scheduledEmails?.mail3Status === 'scheduled'
  ).length);
}

function renderAdminTeamMetrics() {
  if (state.user?.role !== 'admin') return;
  const container = $('team-metrics-list');
  if (!container) return;

  const byOwner = new Map();
  for (const q of state.quotes) {
    const key = q.ownerId;
    if (!byOwner.has(key)) {
      byOwner.set(key, { name: q.ownerName, total: 0, interested: 0, won: 0 });
    }
    const row = byOwner.get(key);
    row.total++;
    if (q.status === 'interested') row.interested++;
    if (q.status === 'won') row.won++;
  }

  if (byOwner.size === 0) {
    container.innerHTML = '<span class="hint-text">Sin actividad de equipo aún.</span>';
    return;
  }

  container.innerHTML = '';
  for (const [, stat] of byOwner.entries()) {
    const card = document.createElement('div');
    card.className = 'metric-exec-chip';
    card.innerHTML = `
      <strong>${escapeHtml(stat.name)}</strong>
      <span>${stat.total} cotizaciones · 🔥 ${stat.interested} interesadas · 🏆 ${stat.won} cerradas</span>
    `;
    container.appendChild(card);
  }
}

function renderQuotesTable() {
  const tbody = $('quotes-tbody');
  const empty = $('quotes-empty');
  const search = ($('quotes-search')?.value || '').trim().toLowerCase();
  const statusFilter = $('filter-status')?.value || '';

  const filtered = state.quotes.filter((q) => {
    if (statusFilter && q.status !== statusFilter) return false;
    if (search) {
      const hay = `${q.clientName} ${q.clientEmail} ${q.insuranceType} ${q.quoteTitle || ''} ${q.ownerName}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  tbody.innerHTML = '';
  empty.hidden = filtered.length > 0;
  const isAdmin = state.user?.role === 'admin';

  for (const q of filtered) {
    const tr = document.createElement('tr');
    const st = STATUS_META[q.status] || { label: q.status, cls: 'st-sent' };
    const m2 = q.scheduledEmails?.mail2Status || '—';
    const m3 = q.scheduledEmails?.mail3Status || '—';
    const seqSummary = [
      `M1: Enviado`,
      `M2: ${m2 === 'scheduled' ? `${q.scheduledEmails.mail2LocalDisplay || ''}` : m2}`,
      `M3: ${m3 === 'scheduled' ? `${q.scheduledEmails.mail3LocalDisplay || ''}` : m3}`
    ].join(' · ');

    tr.innerHTML = `
      <td>
        <span class="cell-main">${escapeHtml(q.clientName)}</span>
        <span class="cell-sub">${escapeHtml(q.clientEmail)} · ${escapeHtml(q.clientCountry || '')}</span>
      </td>
      <td>
        <span class="cell-main">${escapeHtml(q.insuranceType)}</span>
        <span class="cell-sub">${escapeHtml(q.quoteTitle || q.premiumText || 'Propuesta estándar')}${q.hasPdf ? ' · 📄 PDF' : ''}</span>
      </td>
      <td>
        <span class="status-pill ${st.cls}">${st.label}</span>
        ${q.lastClientAction?.action ? `<span class="cell-sub">Clic en Mail ${q.lastClientAction.viaMailStep || 1}</span>` : ''}
      </td>
      <td>
        <span class="cell-sub">${escapeHtml(seqSummary)}</span>
        <span class="cell-sub">Zona: ${escapeHtml(q.clientTimezone || 'America/Santiago')}</span>
      </td>
      ${isAdmin ? `<td><span class="cell-main">${escapeHtml(q.ownerName)}</span></td>` : ''}
      <td>
        <button type="button" class="btn btn-secondary btn-sm btn-open-detail" data-quote-id="${escapeHtml(q.id)}">Gestionar</button>
      </td>
    `;
    tbody.appendChild(tr);
  }
}

function renderLeadsTable() {
  const tbody = $('leads-tbody');
  const empty = $('leads-empty');
  tbody.innerHTML = '';
  empty.hidden = state.leads.length > 0;
  const isAdmin = state.user?.role === 'admin';

  for (const lead of state.leads) {
    const tr = document.createElement('tr');
    const dateStr = lead.createdAt ? new Date(lead.createdAt).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' }) : '—';

    let assignHtml = escapeHtml(lead.assignedName || 'Sin asignar');
    if (isAdmin) {
      const options = [`<option value="">Sin asignar (Jeanette)</option>`]
        .concat(state.users.filter((u) => u.active).map((u) =>
          `<option value="${escapeHtml(u.id)}" ${lead.assignedTo === u.id ? 'selected' : ''}>${escapeHtml(u.name)}</option>`
        )).join('');
      assignHtml = `<select class="control-select lead-assign-sel" data-lead-id="${escapeHtml(lead.id)}" aria-label="Asignar a">${options}</select>`;
    }

    tr.innerHTML = `
      <td><span class="cell-sub">${escapeHtml(dateStr)}</span></td>
      <td>
        <span class="cell-main">${escapeHtml(lead.name)}</span>
        <span class="cell-sub">${escapeHtml(lead.email)} · ${escapeHtml(lead.phone)}</span>
      </td>
      <td>
        <span class="cell-main">${escapeHtml(lead.subject)}</span>
        <span class="cell-sub">${escapeHtml(String(lead.notes || '').slice(0, 120))}</span>
      </td>
      <td><span class="status-pill st-sent">${escapeHtml(lead.status)}</span></td>
      <td>${assignHtml}</td>
      <td>
        <button type="button" class="btn btn-accent btn-sm btn-quote-from-lead" data-lead-id="${escapeHtml(lead.id)}">Cotizar ahora</button>
      </td>
    `;
    tbody.appendChild(tr);
  }
}

function renderTeamTable() {
  const tbody = $('team-tbody');
  if (!tbody) return;
  tbody.innerHTML = '';

  for (const u of state.users) {
    const isMe = state.user && u.id === state.user.uid;
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>
        <span class="cell-main">${escapeHtml(u.name)} ${isMe ? '(Tú)' : ''}</span>
        <span class="cell-sub">${escapeHtml(u.email)} ${u.phone ? `· ${escapeHtml(u.phone)}` : ''}</span>
      </td>
      <td><span class="role-badge ${u.role === 'admin' ? 'is-admin' : ''}">${u.role === 'admin' ? 'Admin (Total)' : 'Ejecutiva'}</span></td>
      <td><span class="status-pill ${u.active ? 'st-interested' : 'st-not_interested_stop'}">${u.active ? 'Activa' : 'Pausada'}</span></td>
      <td>
        <div style="display:flex; gap:6px; flex-wrap:wrap;">
          ${!isMe ? `<button type="button" class="btn btn-secondary btn-sm btn-toggle-user" data-user-id="${escapeHtml(u.id)}" data-active="${!u.active}">${u.active ? 'Pausar' : 'Activar'}</button>` : ''}
          ${!isMe ? `<button type="button" class="btn btn-ghost btn-sm btn-toggle-role" data-user-id="${escapeHtml(u.id)}" data-next-role="${u.role === 'admin' ? 'executive' : 'admin'}">${u.role === 'admin' ? 'Pasar a Ejecutiva' : 'Hacer Admin'}</button>` : ''}
          <button type="button" class="btn btn-ghost btn-sm btn-set-code" data-user-id="${escapeHtml(u.id)}" data-user-name="${escapeHtml(u.name)}">Asignar código</button>
          <button type="button" class="btn btn-ghost btn-sm btn-resend-invite" data-user-id="${escapeHtml(u.id)}">Enviar enlace</button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  }
}

function openQuoteModalFromLead(lead = null) {
  const form = $('quote-form');
  form.reset();
  state.pendingPdf = null;
  $('q-pdf-status').textContent = 'El PDF se adjuntará al Mail 1 y tendrá enlace de descarga segura en toda la secuencia.';
  $('btn-clear-pdf').hidden = true;
  $('quote-form-feedback').hidden = true;
  $('q-source-lead-id').value = lead ? lead.id : '';

  populateTimezoneSelect();
  if (lead) {
    $('q-client-name').value = lead.name || '';
    $('q-client-email').value = lead.email || '';
    $('q-client-phone').value = lead.phone || '';
    $('q-insurance-type').value = lead.subject || '';
    $('q-notes').value = lead.notes ? `En respuesta a tu consulta: ${lead.notes}` : '';
    const detected = detectTimezoneFromPhone(lead.phone);
    if (detected) $('q-client-tz').value = detected;
  }

  if (state.user?.role === 'admin' && $('q-assign-owner')) {
    $('q-assign-owner').value = state.user.uid;
  }

  updateSchedulePreview();
  $('quote-modal').showModal();
}

function openDetailModal(quoteId) {
  const q = state.quotes.find((item) => item.id === quoteId);
  if (!q) return;
  const acts = state.activities.filter((a) => a.quoteId === quoteId);
  const st = STATUS_META[q.status] || { label: q.status, cls: 'st-sent' };
  const isAdmin = state.user?.role === 'admin';

  const body = $('detail-modal-body');
  body.innerHTML = `
    <div class="detail-grid">
      <div class="detail-box">
        <h2>Cliente y Propuesta</h2>
        <strong>${escapeHtml(q.clientName)}</strong><br>
        <span>${escapeHtml(q.clientEmail)} · ${escapeHtml(q.clientPhone || 'Sin teléfono')}</span><br>
        <span>País/Zona: ${escapeHtml(q.clientCountry)} (${escapeHtml(q.clientTimezone)})</span><hr style="border:none;border-top:1px solid #EAE6DF;margin:8px 0;">
        <strong>${escapeHtml(q.insuranceType)}</strong> ${q.quoteTitle ? `· ${escapeHtml(q.quoteTitle)}` : ''}<br>
        ${q.premiumText ? `<span>Prima: <strong>${escapeHtml(q.premiumText)}</strong></span><br>` : ''}
        <span class="status-pill ${st.cls}" style="margin-top:6px;">${st.label}</span>
        ${q.hasPdf && q.pdfId ? `<div style="margin-top:10px;"><a href="/api/crm/pdf?id=${encodeURIComponent(q.pdfId)}" target="_blank" rel="noopener" class="btn btn-secondary btn-sm">📄 Abrir PDF Adjunto</a></div>` : ''}
      </div>

      <div class="detail-box">
        <h2>Secuencia Automática</h2>
        <div>• <strong>Mail 1:</strong> Enviado</div>
        <div>• <strong>Mail 2:</strong> ${escapeHtml(q.scheduledEmails?.mail2Status || '—')} (${escapeHtml(q.scheduledEmails?.mail2LocalDisplay || '—')} hora cliente / ${escapeHtml(q.scheduledEmails?.mail2ChileDisplay || '—')} Chile)</div>
        <div>• <strong>Mail 3:</strong> ${escapeHtml(q.scheduledEmails?.mail3Status || '—')} (${escapeHtml(q.scheduledEmails?.mail3LocalDisplay || '—')} hora cliente / ${escapeHtml(q.scheduledEmails?.mail3ChileDisplay || '—')} Chile)</div>
        <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:12px;">
          <button type="button" class="btn btn-accent btn-sm" id="dt-send-m2">Enviar Mail 2 ahora</button>
          <button type="button" class="btn btn-secondary btn-sm" id="dt-cancel-seq">Detener secuencia</button>
          <button type="button" class="btn btn-primary btn-sm" id="dt-to-policy">Guardar en Base de Datos</button>
        </div>
      </div>
    </div>

    <div class="detail-box" style="margin-bottom: 16px;">
      <h2>Gestión Comercial &amp; Reprogramación</h2>
      <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center;">
        <select id="dt-status-select" class="control-select" aria-label="Cambiar estado">
          <option value="sent" ${q.status === 'sent' ? 'selected' : ''}>📤 Enviada / En secuencia</option>
          <option value="evaluating" ${q.status === 'evaluating' ? 'selected' : ''}>🔍 Mirando opciones</option>
          <option value="interested" ${q.status === 'interested' ? 'selected' : ''}>🔥 Me interesa</option>
          <option value="won" ${q.status === 'won' ? 'selected' : ''}>🏆 Cerrada (Ganada)</option>
          <option value="not_interested_info" ${q.status === 'not_interested_info' ? 'selected' : ''}>📩 No interesa (Pide info futura)</option>
          <option value="not_interested_stop" ${q.status === 'not_interested_stop' ? 'selected' : ''}>🔕 Cerrada sin interés</option>
        </select>
        <button type="button" class="btn btn-primary btn-sm" id="dt-save-status">Guardar Estado</button>

        <input type="text" id="dt-resched-hrs" inputmode="numeric" value="${escapeHtml(q.delay2Hours || 24)}" style="width:70px; min-height:38px; padding:4px 8px; border:1px solid #D1CAC0; border-radius:8px;" aria-label="Horas para Mail 2" />
        <button type="button" class="btn btn-secondary btn-sm" id="dt-resched-btn">Reprogramar Mail 2 (hrs)</button>
      </div>

      ${isAdmin ? `
      <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-top:10px; padding-top:10px; border-top:1px solid #EAE6DF;">
        <label for="dt-reassign-sel" style="font-size:0.82rem; font-weight:700;">Reasignar ejecutiva:</label>
        <select id="dt-reassign-sel" class="control-select">
          ${state.users.filter((u) => u.active).map((u) => `<option value="${escapeHtml(u.id)}" ${q.ownerId === u.id ? 'selected' : ''}>${escapeHtml(u.name)}</option>`).join('')}
        </select>
        <button type="button" class="btn btn-secondary btn-sm" id="dt-reassign-btn">Reasignar</button>
      </div>` : ''}
    </div>

    <div class="detail-box">
      <h2>Historial de Actividades</h2>
      <form id="dt-note-form" style="display:flex; gap:8px; margin-bottom:10px;">
        <input type="text" id="dt-note-input" placeholder="Agregar nota interna (ej: Llamé por WhatsApp)..." style="flex:1; min-height:40px; padding:6px 12px; border:1px solid #D1CAC0; border-radius:8px;" required />
        <button type="submit" class="btn btn-primary btn-sm">Guardar Nota</button>
      </form>
      <ul class="timeline-list">
        ${acts.length === 0 ? '<li class="timeline-item">Sin actividades registradas aún.</li>' : acts.map((a) => `
          <li class="timeline-item">
            <div>${escapeHtml(a.message)}</div>
            <div class="timeline-meta">${escapeHtml(a.actorName)} · ${escapeHtml(new Date(a.createdAt).toLocaleString('es-CL'))}</div>
          </li>
        `).join('')}
      </ul>
    </div>
  `;

  $('dt-save-status').onclick = async () => {
    await apiJson('/api/crm/quotes', {
      method: 'PATCH',
      body: JSON.stringify({ quoteId, action: 'update_status', status: $('dt-status-select').value })
    });
    showToast('Estado actualizado.');
    await loadQuotes();
    openDetailModal(quoteId);
  };

  $('dt-send-m2').onclick = async () => {
    await apiJson('/api/crm/quotes', {
      method: 'PATCH',
      body: JSON.stringify({ quoteId, action: 'send_mail2_now' })
    });
    showToast('Mail 2 enviado al cliente.');
    await loadQuotes();
    openDetailModal(quoteId);
  };

  $('dt-cancel-seq').onclick = async () => {
    await apiJson('/api/crm/quotes', {
      method: 'PATCH',
      body: JSON.stringify({ quoteId, action: 'cancel_sequence' })
    });
    showToast('Secuencia pendiente cancelada.');
    await loadQuotes();
    openDetailModal(quoteId);
  };

  $('dt-to-policy').onclick = () => {
    $('detail-modal').close();
    openPolicyModal(null, q);
  };

  $('dt-resched-btn').onclick = async () => {
    const hrs = Number($('dt-resched-hrs').value) || 24;
    await apiJson('/api/crm/quotes', {
      method: 'PATCH',
      body: JSON.stringify({ quoteId, action: 'reschedule_mail2', delayHours: hrs })
    });
    showToast('Mail 2 reprogramado respetando horario del cliente.');
    await loadQuotes();
    openDetailModal(quoteId);
  };

  if ($('dt-reassign-btn')) {
    $('dt-reassign-btn').onclick = async () => {
      await apiJson('/api/crm/quotes', {
        method: 'PATCH',
        body: JSON.stringify({ quoteId, action: 'reassign', targetUserId: $('dt-reassign-sel').value })
      });
      showToast('Cotización reasignada.');
      await loadQuotes();
      openDetailModal(quoteId);
    };
  }

  $('dt-note-form').onsubmit = async (e) => {
    e.preventDefault();
    const note = $('dt-note-input').value.trim();
    if (!note) return;
    await apiJson('/api/crm/quotes', {
      method: 'PATCH',
      body: JSON.stringify({ quoteId, action: 'add_note', note })
    });
    showToast('Nota agregada.');
    await loadQuotes();
    openDetailModal(quoteId);
  };

  $('detail-modal').showModal();
}

/* ============================================================================
   EVENTOS GLOBALES DEL CRM
   ============================================================================ */
function bindEvents() {
  // Activación Admin OTP
  $('setup-admin-email')?.addEventListener('change', (e) => {
    const val = e.target.value;
    if ($('setup-name')) {
      $('setup-name').value = val === 'lafer.mentora@gmail.com' ? 'Fer (Dirección / Admin)' : 'Jeanette Salinas Ponce';
    }
  });

  $('btn-send-admin-otp')?.addEventListener('click', async () => {
    try {
      const email = $('setup-admin-email')?.value || 'lafer.mentora@gmail.com';
      const res = await apiJson('/api/crm/auth', {
        method: 'POST',
        body: JSON.stringify({ action: 'request_admin_otp', email })
      });
      showFeedback($('setup-feedback'), res.message, false);
    } catch (err) {
      showFeedback($('setup-feedback'), err.message, true);
    }
  });

  $('admin-activate-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await apiJson('/api/crm/auth', {
        method: 'POST',
        body: JSON.stringify({
          action: 'activate_admin',
          otpCode: $('setup-otp').value.trim(),
          name: $('setup-name').value.trim(),
          phone: $('setup-phone').value.trim(),
          password: $('setup-password').value
        })
      });
      await enterApp(res.user);
    } catch (err) {
      showFeedback($('setup-feedback'), err.message, true);
    }
  });

  // Login
  $('login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await apiJson('/api/crm/auth', {
        method: 'POST',
        body: JSON.stringify({
          action: 'login',
          email: $('login-email').value.trim(),
          password: $('login-password').value
        })
      });
      await enterApp(res.user);
    } catch (err) {
      showFeedback($('login-feedback'), err.message, true);
    }
  });

  // Recuperar contraseña
  $('btn-forgot-password')?.addEventListener('click', async () => {
    const email = $('login-email').value.trim();
    if (!email) {
      showFeedback($('login-feedback'), 'Escribe primero tu correo arriba y vuelve a hacer clic.', true);
      return;
    }
    try {
      const res = await apiJson('/api/crm/auth', {
        method: 'POST',
        body: JSON.stringify({ action: 'request_reset', email })
      });
      showFeedback($('login-feedback'), res.message, false);
    } catch (err) {
      showFeedback($('login-feedback'), err.message, true);
    }
  });

  $('reset-complete-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await apiJson('/api/crm/auth', {
        method: 'POST',
        body: JSON.stringify({
          action: 'complete_reset',
          token: state.resetToken,
          newPassword: $('reset-new-password').value
        })
      });
      window.history.replaceState({}, '', '/crm');
      state.resetToken = '';
      await enterApp(res.user);
    } catch (err) {
      showFeedback($('reset-feedback'), err.message, true);
    }
  });

  $('btn-back-to-login')?.addEventListener('click', () => {
    window.history.replaceState({}, '', '/crm');
    state.resetToken = '';
    showAuthView('login');
  });

  $('btn-logout')?.addEventListener('click', async () => {
    await apiJson('/api/crm/auth', { method: 'POST', body: JSON.stringify({ action: 'logout' }) }).catch(() => {});
    state.user = null;
    showAuthView('login');
  });

  $('btn-change-pwd')?.addEventListener('click', () => {
    $('cp-feedback').hidden = true;
    $('change-pwd-form').reset();
    $('pwd-modal').showModal();
  });

  $('change-pwd-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiJson('/api/crm/auth', {
        method: 'POST',
        body: JSON.stringify({ action: 'complete_reset', newPassword: $('cp-new-pwd').value })
      });
      $('pwd-modal').close();
      showToast('Contraseña actualizada correctamente.');
    } catch (err) {
      showFeedback($('cp-feedback'), err.message, true);
    }
  });

  // Navegación Tabs
  document.querySelectorAll('.crm-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll('.crm-tab').forEach((b) => {
        const active = b.dataset.tab === tab;
        b.classList.toggle('active', active);
        if (active) b.setAttribute('aria-current', 'page');
        else b.removeAttribute('aria-current');
      });
      $('panel-quotes').hidden = tab !== 'quotes';
      $('panel-policies').hidden = tab !== 'policies';
      $('panel-leads').hidden = tab !== 'leads';
      $('panel-team').hidden = tab !== 'team';
    });
  });

  // Filtros
  $('quotes-search')?.addEventListener('input', renderQuotesTable);
  $('policies-search')?.addEventListener('input', renderPoliciesTable);
  $('filter-status')?.addEventListener('change', renderQuotesTable);
  $('filter-owner')?.addEventListener('change', () => { loadQuotes(); loadPolicies(); });
  $('btn-refresh-leads')?.addEventListener('click', loadLeads);

  // Abrir modal nueva cotización
  $('btn-new-quote-top')?.addEventListener('click', () => openQuoteModalFromLead(null));
  $('btn-empty-new-quote')?.addEventListener('click', () => openQuoteModalFromLead(null));

  // Auto-detección de país/zona horaria por prefijo telefónico y vista previa
  $('q-client-phone')?.addEventListener('input', (e) => {
    const detected = detectTimezoneFromPhone(e.target.value);
    if (detected && $('q-client-tz').value !== detected) {
      $('q-client-tz').value = detected;
      updateSchedulePreview();
    }
  });
  $('q-client-tz')?.addEventListener('change', updateSchedulePreview);
  document.querySelectorAll('input[name="cadence"]').forEach((r) => r.addEventListener('change', updateSchedulePreview));
  $('q-delay-2')?.addEventListener('input', updateSchedulePreview);
  $('q-delay-3')?.addEventListener('input', updateSchedulePreview);

  // Carga PDF
  $('q-pdf-file')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      showFeedback($('quote-form-feedback'), 'Solo se permiten archivos en formato PDF.', true);
      e.target.value = '';
      return;
    }
    if (file.size > 2.5 * 1024 * 1024) {
      showFeedback($('quote-form-feedback'), 'El PDF supera el máximo de 2.5 MB.', true);
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      state.pendingPdf = {
        fileName: file.name,
        contentBase64: String(reader.result || '').split(',')[1] || ''
      };
      $('q-pdf-status').textContent = `PDF listo: ${file.name} (${Math.round(file.size / 1024)} KB)`;
      $('btn-clear-pdf').hidden = false;
      $('quote-form-feedback').hidden = true;
    };
    reader.readAsDataURL(file);
  });

  $('btn-clear-pdf')?.addEventListener('click', () => {
    state.pendingPdf = null;
    $('q-pdf-file').value = '';
    $('q-pdf-status').textContent = 'El PDF se adjuntará al Mail 1 y tendrá enlace de descarga segura en toda la secuencia.';
    $('btn-clear-pdf').hidden = true;
  });

  // Enviar nueva cotización
  $('quote-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('btn-submit-quote');
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Enviando y programando...';
    $('quote-form-feedback').hidden = true;

    try {
      const tzSel = $('q-client-tz');
      const selectedOpt = tzSel.options[tzSel.selectedIndex];
      const cadencePreset = document.querySelector('input[name="cadence"]:checked')?.value || 'medio';

      const payload = {
        clientName: $('q-client-name').value.trim(),
        clientEmail: $('q-client-email').value.trim(),
        clientPhone: $('q-client-phone').value.trim(),
        clientTimezone: tzSel.value,
        clientCountry: selectedOpt?.dataset.country || 'Chile',
        insuranceType: $('q-insurance-type').value.trim(),
        quoteTitle: $('q-title').value.trim(),
        premiumText: $('q-premium').value.trim(),
        amountNumeric: $('q-amount-num').value.trim(),
        currency: $('q-currency').value,
        validityText: $('q-validity').value.trim(),
        coverageSummary: $('q-summary').value.trim(),
        notes: $('q-notes').value.trim(),
        cadencePreset,
        delay2Hours: cadencePreset === 'personalizado' ? Number($('q-delay-2').value) : PRESET_HOURS[cadencePreset].d2,
        delay3Hours: cadencePreset === 'personalizado' ? Number($('q-delay-3').value) : PRESET_HOURS[cadencePreset].d3,
        pdf: state.pendingPdf,
        sourceLeadId: $('q-source-lead-id').value || null
      };

      if (state.user?.role === 'admin' && $('q-assign-owner')?.value) {
        payload.assignToUserId = $('q-assign-owner').value;
      }

      await apiJson('/api/crm/quotes', {
        method: 'POST',
        body: JSON.stringify(payload)
      });

      $('quote-modal').close();
      showToast('Cotización enviada (Mail 1) y secuencia programada.');
      await loadAllData();
    } catch (err) {
      showFeedback($('quote-form-feedback'), err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  // Delegación de eventos en tablas
  $('quotes-tbody')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.btn-open-detail');
    if (btn) openDetailModal(btn.dataset.quoteId);
  });

  $('leads-tbody')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.btn-quote-from-lead');
    if (btn) {
      const lead = state.leads.find((l) => l.id === btn.dataset.leadId);
      if (lead) openQuoteModalFromLead(lead);
    }
  });

  $('leads-tbody')?.addEventListener('change', async (e) => {
    const sel = e.target.closest('.lead-assign-sel');
    if (!sel) return;
    await apiJson('/api/crm/leads', {
      method: 'PATCH',
      body: JSON.stringify({ leadId: sel.dataset.leadId, assignedTo: sel.value || null })
    });
    showToast('Solicitud asignada.');
    await loadLeads();
  });

  // Equipo (Admin)
  $('create-user-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await apiJson('/api/crm/users', {
        method: 'POST',
        body: JSON.stringify({
          name: $('new-user-name').value.trim(),
          email: $('new-user-email').value.trim(),
          role: $('new-user-role').value,
          phone: $('new-user-phone').value.trim(),
          tempPassword: $('new-user-temp-pwd').value.trim(),
          sendInvite: $('new-user-send-invite').checked
        })
      });
      $('create-user-form').reset();
      $('new-user-send-invite').checked = true;
      showFeedback($('create-user-feedback'), res.inviteSent ? 'Usuario creado. Le enviamos un correo con el enlace para que cree su propia contraseña.' : 'Usuario creado correctamente.', false);
      await loadUsers();
    } catch (err) {
      showFeedback($('create-user-feedback'), err.message, true);
    }
  });

  $('team-tbody')?.addEventListener('click', async (e) => {
    const toggleBtn = e.target.closest('.btn-toggle-user');
    if (toggleBtn) {
      await apiJson('/api/crm/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: toggleBtn.dataset.userId, active: toggleBtn.dataset.active === 'true' })
      });
      showToast('Estado de usuario actualizado.');
      await loadUsers();
      return;
    }

    const roleBtn = e.target.closest('.btn-toggle-role');
    if (roleBtn) {
      await apiJson('/api/crm/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: roleBtn.dataset.userId, role: roleBtn.dataset.nextRole })
      });
      showToast('Rol actualizado.');
      await loadUsers();
      return;
    }

    const codeBtn = e.target.closest('.btn-set-code');
    if (codeBtn) {
      const newCode = prompt(`Asigna el nuevo código / contraseña de ingreso para ${codeBtn.dataset.userName} (mínimo 6 caracteres):`);
      if (!newCode || newCode.trim().length < 6) return;
      await apiJson('/api/crm/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: codeBtn.dataset.userId, newTempPassword: newCode.trim() })
      });
      showToast('Nuevo código de ingreso guardado.');
      return;
    }

    const inviteBtn = e.target.closest('.btn-resend-invite');
    if (inviteBtn) {
      await apiJson('/api/crm/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: inviteBtn.dataset.userId, resendInvite: true })
      });
      showToast('Enlace de acceso enviado por correo.');
    }
  });

  // Base de Datos de Pólizas (17 campos exactos)
  $('btn-new-policy')?.addEventListener('click', () => openPolicyModal(null, null));
  $('btn-import-policies')?.addEventListener('click', () => {
    $('import-form').reset();
    $('import-feedback').hidden = true;
    $('import-preview-count').textContent = '';
    $('import-modal').showModal();
  });
  $('btn-export-policies')?.addEventListener('click', exportPoliciesCsv);
  $('btn-sync-sheet')?.addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/crm/policies', {
        method: 'POST',
        body: JSON.stringify({ action: 'sync_sheet' })
      });
      showToast(`Planilla Drive actualizada (${res.syncedRows} filas).`);
    } catch (err) {
      alert(err.message);
    }
  });
  $('btn-pull-sheet')?.addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/crm/policies', {
        method: 'POST',
        body: JSON.stringify({ action: 'pull_sheet' })
      });
      showToast(`Importadas ${res.importedCount} filas nuevas desde Drive.`);
      await loadPolicies();
    } catch (err) {
      alert(err.message);
    }
  });

  $('policy-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pid = $('p-id').value.trim();
    const payload = {
      policyId: pid || undefined,
      sourceQuoteId: $('p-source-quote-id').value.trim() || null,
      asegurado: $('p-asegurado').value.trim(),
      rut: $('p-rut').value.trim(),
      fono: $('p-fono').value.trim(),
      correo: $('p-correo').value.trim(),
      compania: $('p-compania').value.trim(),
      ramo: $('p-ramo').value.trim(),
      polizaAntigua: $('p-antigua').value.trim(),
      polizaNueva: $('p-nueva').value.trim(),
      plan: $('p-plan').value.trim(),
      riesgo: $('p-riesgo').value.trim(),
      vigencia: $('p-vigencia').value.trim(),
      primaAnual: $('p-anual').value.trim(),
      primaMensual: $('p-mensual').value.trim(),
      cuotas: $('p-cuotas').value.trim(),
      us: $('p-us').value.trim(),
      agente: $('p-agente').value.trim(),
      observacion: $('p-observacion').value.trim()
    };
    try {
      await apiJson('/api/crm/policies', {
        method: pid ? 'PATCH' : 'POST',
        body: JSON.stringify(payload)
      });
      $('policy-modal').close();
      showToast('Registro guardado en Firebase.');
      await loadPolicies();
    } catch (err) {
      showFeedback($('policy-form-feedback'), err.message, true);
    }
  });

  $('policies-tbody')?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('.btn-edit-policy');
    if (editBtn) {
      const p = state.policies.find((x) => x.id === editBtn.dataset.policyId);
      if (p) openPolicyModal(p, null);
      return;
    }
    const delBtn = e.target.closest('.btn-del-policy');
    if (delBtn && confirm('¿Eliminar este registro de la base de datos?')) {
      await apiJson('/api/crm/policies', {
        method: 'PATCH',
        body: JSON.stringify({ policyId: delBtn.dataset.policyId, action: 'delete' })
      });
      showToast('Registro eliminado.');
      await loadPolicies();
    }
  });

  $('import-raw-text')?.addEventListener('input', () => {
    const rows = parseSpreadsheetRows($('import-raw-text').value);
    $('import-preview-count').textContent = `${rows.length} fila(s) válidas detectadas.`;
  });

  $('import-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const rows = parseSpreadsheetRows($('import-raw-text').value);
    if (rows.length === 0) {
      showFeedback($('import-feedback'), 'No se detectaron filas válidas.', true);
      return;
    }
    try {
      const res = await apiJson('/api/crm/policies', {
        method: 'POST',
        body: JSON.stringify({ rows })
      });
      $('import-modal').close();
      showToast(`Se importaron ${res.importedCount} registros a Firebase.`);
      await loadPolicies();
    } catch (err) {
      showFeedback($('import-feedback'), err.message, true);
    }
  });
}

function renderPoliciesTable() {
  const tbody = $('policies-tbody');
  const empty = $('policies-empty');
  if (!tbody) return;
  const search = ($('policies-search')?.value || '').trim().toLowerCase();

  const filtered = state.policies.filter((p) => {
    if (!search) return true;
    const hay = `${p.asegurado} ${p.rut} ${p.correo} ${p.compania} ${p.ramo} ${p.polizaAntigua} ${p.polizaNueva} ${p.agente}`.toLowerCase();
    return hay.includes(search);
  });

  tbody.innerHTML = '';
  if (empty) empty.hidden = filtered.length > 0;

  for (const p of filtered) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><span class="cell-main">${escapeHtml(p.asegurado)}</span></td>
      <td>${escapeHtml(p.rut)}</td>
      <td>${escapeHtml(p.fono)}</td>
      <td>${escapeHtml(p.correo)}</td>
      <td>${escapeHtml(p.compania)}</td>
      <td>${escapeHtml(p.ramo)}</td>
      <td>${escapeHtml(p.polizaAntigua)}</td>
      <td>${escapeHtml(p.polizaNueva)}</td>
      <td>${escapeHtml(p.plan)}</td>
      <td>${escapeHtml(p.riesgo)}</td>
      <td>${escapeHtml(p.vigencia)}</td>
      <td>${escapeHtml(p.primaAnual)}</td>
      <td>${escapeHtml(p.primaMensual)}</td>
      <td>${escapeHtml(p.cuotas)}</td>
      <td>${escapeHtml(p.us)}</td>
      <td>${escapeHtml(p.agente)}</td>
      <td><span class="cell-sub">${escapeHtml(p.observacion)}</span></td>
      <td>
        <div style="display:flex; gap:6px;">
          <button type="button" class="btn btn-secondary btn-sm btn-edit-policy" data-policy-id="${escapeHtml(p.id)}">Editar</button>
          <button type="button" class="btn btn-ghost btn-sm btn-del-policy" data-policy-id="${escapeHtml(p.id)}">✕</button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  }
}

function openPolicyModal(existing = null, fromQuote = null) {
  $('policy-form').reset();
  $('policy-form-feedback').hidden = true;
  $('p-id').value = existing ? existing.id : '';
  $('p-source-quote-id').value = fromQuote ? fromQuote.id : (existing?.sourceQuoteId || '');

  if (existing) {
    $('p-asegurado').value = existing.asegurado || '';
    $('p-rut').value = existing.rut || '';
    $('p-fono').value = existing.fono || '';
    $('p-correo').value = existing.correo || '';
    $('p-compania').value = existing.compania || '';
    $('p-ramo').value = existing.ramo || '';
    $('p-antigua').value = existing.polizaAntigua || '';
    $('p-nueva').value = existing.polizaNueva || '';
    $('p-plan').value = existing.plan || '';
    $('p-riesgo').value = existing.riesgo || '';
    $('p-vigencia').value = existing.vigencia || '';
    $('p-anual').value = existing.primaAnual || '';
    $('p-mensual').value = existing.primaMensual || '';
    $('p-cuotas').value = existing.cuotas || '';
    $('p-us').value = existing.us || '';
    $('p-agente').value = existing.agente || '';
    $('p-observacion').value = existing.observacion || '';
  } else if (fromQuote) {
    $('p-asegurado').value = fromQuote.clientName || '';
    $('p-fono').value = fromQuote.clientPhone || '';
    $('p-correo').value = fromQuote.clientEmail || '';
    $('p-ramo').value = fromQuote.insuranceType || '';
    $('p-plan').value = fromQuote.quoteTitle || '';
    $('p-vigencia').value = fromQuote.validityText || '';
    $('p-mensual').value = fromQuote.premiumText || '';
    $('p-agente').value = fromQuote.ownerName || state.user?.name || '';
    $('p-observacion').value = fromQuote.notes || '';
  } else {
    $('p-agente').value = state.user?.name || '';
  }
  $('policy-modal').showModal();
}

function parseSpreadsheetRows(rawText) {
  const lines = String(rawText || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const out = [];
  for (const line of lines) {
    const sep = line.includes('\t') ? '\t' : ';';
    const cols = line.split(sep).map((c) => c.trim());
    const first = (cols[0] || '').toUpperCase();
    // Saltar encabezados si el usuario los copió junto con los datos
    if (first === 'ASEGURADO' || first === 'POLIZA' || (!cols[0] && (cols[6] || '').toUpperCase() === 'POLIZA')) {
      continue;
    }
    if (!cols[0]) continue;
    out.push({
      asegurado: cols[0] || '',
      rut: cols[1] || '',
      fono: cols[2] || '',
      correo: cols[3] || '',
      compania: cols[4] || '',
      ramo: cols[5] || '',
      polizaAntigua: cols[6] || '',
      polizaNueva: cols[7] || '',
      plan: cols[8] || '',
      riesgo: cols[9] || '',
      vigencia: cols[10] || '',
      primaAnual: cols[11] || '',
      primaMensual: cols[12] || '',
      cuotas: cols[13] || '',
      us: cols[14] || '',
      agente: cols[15] || '',
      observacion: cols[16] || ''
    });
  }
  return out;
}

function exportPoliciesCsv() {
  const headers = ['ASEGURADO', 'RUT', 'FONO', 'CORREO', 'COMPAÑÍA', 'RAMO', 'ANTIGUA', 'NUEVA', 'PLAN', 'RIESGO', 'VIGENCIA', 'ANUAL', 'MENSUAL', 'CUOTAS', 'U$', 'AGENTE', 'OBSERVACION'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [headers.join(',')];
  for (const p of state.policies) {
    rows.push([
      p.asegurado, p.rut, p.fono, p.correo, p.compania, p.ramo, p.polizaAntigua, p.polizaNueva,
      p.plan, p.riesgo, p.vigencia, p.primaAnual, p.primaMensual, p.cuotas, p.us, p.agente, p.observacion
    ].map(esc).join(','));
  }
  const blob = new Blob(['\uFEFF' + rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `jsp-seguros-base-datos-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

bootstrap();
