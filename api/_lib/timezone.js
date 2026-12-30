/**
 * Motor de zonas horarias y ventana horaria respetuosa (08:30 AM - 20:59)
 * según el país / zona horaria local del CLIENTE.
 *
 * Si un correo programado cae entre 21:00 y 08:29 en la hora local del cliente,
 * se posterga automáticamente a las 08:30 AM del día correspondiente en ese país.
 */

const CLIENT_TIMEZONES = [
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
  { code: 'US-W', label: 'EE.UU. Pacífico (LA)', timeZone: 'America/Los_Angeles', dial: '+1' },
  { code: 'ES', label: 'España (Madrid)', timeZone: 'Europe/Madrid', dial: '+34' }
];

const FOLLOWUP_PRESETS = {
  rapido: { label: 'Cierre Rápido', delay2Hours: 4, delay3Hours: 8 },
  medio: { label: 'Cierre Medio', delay2Hours: 24, delay3Hours: 48 },
  largo: { label: 'Cierre Largo', delay2Hours: 48, delay3Hours: 96 }
};

function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch (_) {
    return false;
  }
}

function getLocalParts(utcMs, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second
  };
}

/**
 * Convierte una fecha/hora de pared (year, month, day, hour, minute) en `timeZone`
 * a timestamp UTC en milisegundos, resolviendo cambios DST de forma iterativa.
 */
function zonedWallTimeToUtcMs({ year, month, day, hour, minute }, timeZone) {
  let guessUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  for (let i = 0; i < 3; i++) {
    const local = getLocalParts(guessUtc, timeZone);
    const localAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, 0);
    const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
    const diffMs = targetAsUtc - localAsUtc;
    if (diffMs === 0) break;
    guessUtc += diffMs;
  }
  return guessUtc;
}

function addCalendarDays(year, month, day, deltaDays) {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate()
  };
}

/**
 * Ajusta un timestamp UTC candidato para respetar horario respetuoso (08:30 a 20:59)
 * en la zona horaria del cliente.
 */
function adjustToClientBusinessHours(candidateUtcMs, timeZone) {
  const local = getLocalParts(candidateUtcMs, timeZone);
  const minutesOfDay = local.hour * 60 + local.minute;
  const MORNING_START = 8 * 60 + 30; // 08:30
  const NIGHT_START = 21 * 60;       // 21:00

  let shifted = false;
  let resolvedMs = candidateUtcMs;

  if (minutesOfDay < MORNING_START) {
    // Entre 00:00 y 08:29 -> esperar a las 08:30 de ese mismo día en el país del cliente
    resolvedMs = zonedWallTimeToUtcMs(
      { year: local.year, month: local.month, day: local.day, hour: 8, minute: 30 },
      timeZone
    );
    shifted = true;
  } else if (minutesOfDay >= NIGHT_START) {
    // Desde 21:00 en adelante -> esperar a las 08:30 del día siguiente en el país del cliente
    const nextDay = addCalendarDays(local.year, local.month, local.day, 1);
    resolvedMs = zonedWallTimeToUtcMs(
      { year: nextDay.year, month: nextDay.month, day: nextDay.day, hour: 8, minute: 30 },
      timeZone
    );
    shifted = true;
  }

  return { utcMs: resolvedMs, shifted };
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

/**
 * Calcula los horarios exactos de Mail 2 y Mail 3 respetando 08:30 AM en `clientTimezone`.
 * Evita colisión si Mail 2 fue desplazado por horario nocturno.
 */
function computeFollowupSchedule({ baseUtcMs = Date.now(), delay2Hours, delay3Hours, clientTimezone = 'America/Santiago' }) {
  const tz = isValidTimeZone(clientTimezone) ? clientTimezone : 'America/Santiago';
  const d2 = Math.max(1, Math.min(700, Number(delay2Hours) || 24));
  const d3 = Math.max(d2 + 1, Math.min(710, Number(delay3Hours) || (d2 * 2)));

  const rawMail2Ms = baseUtcMs + d2 * 3600 * 1000;
  const adj2 = adjustToClientBusinessHours(rawMail2Ms, tz);

  // Garantiza que entre Mail 2 y Mail 3 se mantenga al menos la diferencia elegida
  const gapMs = Math.max(2 * 3600 * 1000, (d3 - d2) * 3600 * 1000);
  const rawMail3Ms = Math.max(baseUtcMs + d3 * 3600 * 1000, adj2.utcMs + gapMs);
  const adj3 = adjustToClientBusinessHours(rawMail3Ms, tz);

  return {
    timeZone: tz,
    delay2Hours: d2,
    delay3Hours: d3,
    mail2UtcMs: adj2.utcMs,
    mail2Iso: new Date(adj2.utcMs).toISOString(),
    mail2ShiftedByQuietHours: adj2.shifted,
    mail2LocalDisplay: formatInZone(adj2.utcMs, tz),
    mail2ChileDisplay: formatInZone(adj2.utcMs, 'America/Santiago'),
    mail3UtcMs: adj3.utcMs,
    mail3Iso: new Date(adj3.utcMs).toISOString(),
    mail3ShiftedByQuietHours: adj3.shifted,
    mail3LocalDisplay: formatInZone(adj3.utcMs, tz),
    mail3ChileDisplay: formatInZone(adj3.utcMs, 'America/Santiago')
  };
}

module.exports = {
  CLIENT_TIMEZONES,
  FOLLOWUP_PRESETS,
  isValidTimeZone,
  computeFollowupSchedule,
  formatInZone
};
