/**
 * Firebase Admin SDK singleton para Serverless Functions de JSP Seguros CRM.
 * Todas las colecciones crm_* están cerradas a clientes en firestore.rules;
 * únicamente el servidor autenticado puede leer y escribir en ellas.
 */
const admin = require('firebase-admin');

const DEFAULT_PROJECT_ID = 'mindjeanette-agendacreativa';

let initError = null;

function parseServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (raw && raw.trim().length > 0) {
    const trimmed = raw.trim();
    try {
      return JSON.parse(trimmed);
    } catch (_) {
      try {
        const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
        return JSON.parse(decoded);
      } catch (err) {
        initError = 'FIREBASE_SERVICE_ACCOUNT_JSON tiene formato inválido.';
        return null;
      }
    }
  }

  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY;
  if (clientEmail && privateKey) {
    return {
      project_id: process.env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID,
      client_email: clientEmail.trim(),
      private_key: privateKey.replace(/\\n/g, '\n')
    };
  }

  return null;
}

function ensureInitialized() {
  if (admin.apps.length > 0) return true;

  const serviceAccount = parseServiceAccount();
  if (!serviceAccount) {
    if (!initError) {
      initError = 'Falta configurar FIREBASE_SERVICE_ACCOUNT_JSON en las variables de entorno de Vercel.';
    }
    return false;
  }

  try {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      projectId: serviceAccount.project_id || process.env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID
    });
    return true;
  } catch (err) {
    initError = `Error inicializando Firebase Admin: ${err.message}`;
    return false;
  }
}

function getDb() {
  if (!ensureInitialized()) {
    const err = new Error(initError || 'Base de datos no configurada.');
    err.code = 'DB_NOT_CONFIGURED';
    throw err;
  }
  return admin.firestore();
}

function getSetupDiagnostics() {
  const ok = ensureInitialized();
  return {
    dbConfigured: ok,
    dbError: ok ? null : initError,
    resendConfigured: Boolean(process.env.RESEND_API_KEY),
    sessionSecretConfigured: Boolean(process.env.CRM_SESSION_SECRET || process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.RESEND_API_KEY)
  };
}

module.exports = {
  getDb,
  getSetupDiagnostics,
  FieldValue: admin.firestore.FieldValue
};
