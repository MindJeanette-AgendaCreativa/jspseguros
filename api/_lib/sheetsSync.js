/**
 * Sincronización bidireccional segura entre Firebase (`crm_policies`)
 * y la planilla oficial de Google Drive de Jeanette (`Base de Datos`).
 * Utiliza la misma Cuenta de Servicio (`FIREBASE_SERVICE_ACCOUNT_JSON`) vía OAuth2 JWT.
 */
const crypto = require('crypto');

const DEFAULT_SPREADSHEET_ID = '1d0E_QHY7_OhfUg26appcAL4rKnNpQATQ_I2ug52UhpQ';
const SHEET_TAB = 'Base de Datos';

function getServiceAccountCredentials() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (raw && raw.trim()) {
    try {
      return JSON.parse(raw.trim());
    } catch (_) {
      try {
        return JSON.parse(Buffer.from(raw.trim(), 'base64').toString('utf8'));
      } catch (_) {
        return null;
      }
    }
  }
  if (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
    return {
      client_email: process.env.FIREBASE_CLIENT_EMAIL.trim(),
      private_key: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
    };
  }
  return null;
}

function b64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function getSheetsAccessToken() {
  const creds = getServiceAccountCredentials();
  if (!creds || !creds.client_email || !creds.private_key) {
    const err = new Error('Falta FIREBASE_SERVICE_ACCOUNT_JSON para conectar con Google Sheets.');
    err.code = 'DB_NOT_CONFIGURED';
    throw err;
  }

  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: creds.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  }));

  const unsigned = `${header}.${claim}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(unsigned), creds.private_key);
  const assertion = `${unsigned}.${b64url(signature)}`;

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    })
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    throw new Error(data.error_description || 'No se pudo autenticar con Google Sheets API.');
  }
  return { token: data.access_token, serviceAccountEmail: creds.client_email };
}

function policyToRow(p) {
  return [
    p.asegurado || '',
    p.rut || '',
    p.fono || '',
    p.correo || '',
    p.compania || '',
    p.ramo || '',
    p.polizaAntigua || '',
    p.polizaNueva || '',
    p.plan || '',
    p.riesgo || '',
    p.vigencia || '',
    p.primaAnual || '',
    p.primaMensual || '',
    p.cuotas || '',
    p.us || '',
    p.agente || '',
    p.observacion || ''
  ];
}

async function syncPoliciesToGoogleSheet(policies) {
  const spreadsheetId = process.env.JSP_SHEETS_ID || DEFAULT_SPREADSHEET_ID;
  const { token, serviceAccountEmail } = await getSheetsAccessToken();

  // 1. Limpiar filas de datos desde fila 3 (preserva encabezados exactos en filas 1 y 2)
  const clearUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(`'${SHEET_TAB}'!A3:Q1000`)}:clear`;
  const clearResp = await fetch(clearUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  });

  if (clearResp.status === 403 || clearResp.status === 404) {
    throw new Error(`Comparte la planilla de Google Drive con el correo de servicio (${serviceAccountEmail}) con permiso de Editor para sincronizar automáticamente.`);
  }

  if (policies.length === 0) {
    return { syncedRows: 0, serviceAccountEmail };
  }

  const values = policies.map(policyToRow);
  const updateUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(`'${SHEET_TAB}'!A3:Q${2 + values.length}`)}?valueInputOption=USER_ENTERED`;
  const updResp = await fetch(updateUrl, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ values })
  });

  const updData = await updResp.json().catch(() => ({}));
  if (!updResp.ok) {
    throw new Error(updData.error?.message || 'Error escribiendo en la planilla de Google Drive.');
  }

  return { syncedRows: values.length, serviceAccountEmail };
}

async function readPoliciesFromGoogleSheet() {
  const spreadsheetId = process.env.JSP_SHEETS_ID || DEFAULT_SPREADSHEET_ID;
  const { token, serviceAccountEmail } = await getSheetsAccessToken();

  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(`'${SHEET_TAB}'!A3:Q1000`)}`;
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` }
  });

  if (resp.status === 403 || resp.status === 404) {
    throw new Error(`Comparte la planilla de Google Drive con el correo de servicio (${serviceAccountEmail}) con permiso de Editor.`);
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error?.message || 'No se pudo leer la planilla de Google Drive.');
  }

  const rows = Array.isArray(data.values) ? data.values : [];
  return rows
    .filter((cols) => cols[0] && String(cols[0]).trim().length > 0)
    .map((cols) => ({
      asegurado: String(cols[0] || '').trim(),
      rut: String(cols[1] || '').trim(),
      fono: String(cols[2] || '').trim(),
      correo: String(cols[3] || '').trim().toLowerCase(),
      compania: String(cols[4] || '').trim(),
      ramo: String(cols[5] || '').trim(),
      polizaAntigua: String(cols[6] || '').trim(),
      polizaNueva: String(cols[7] || '').trim(),
      plan: String(cols[8] || '').trim(),
      riesgo: String(cols[9] || '').trim(),
      vigencia: String(cols[10] || '').trim(),
      primaAnual: String(cols[11] || '').trim(),
      primaMensual: String(cols[12] || '').trim(),
      cuotas: String(cols[13] || '').trim(),
      us: String(cols[14] || '').trim(),
      agente: String(cols[15] || '').trim(),
      observacion: String(cols[16] || '').trim()
    }));
}

module.exports = {
  syncPoliciesToGoogleSheet,
  readPoliciesFromGoogleSheet
};
