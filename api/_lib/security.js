/**
 * Utilidades de seguridad para JSP Seguros CRM:
 * - Hash de contraseñas con crypto.scryptSync + salt aleatorio
 * - Sesiones firmadas en cookie HttpOnly (__Host-jsp_crm_session en producción)
 * - Tokens firmados HMAC-SHA256 para botones de respuesta rápida y descarga PDF
 * - Sanitización / escape HTML para correos y páginas de respuesta
 */
const crypto = require('crypto');

const SESSION_TTL_SEC = 60 * 60 * 24 * 7; // 7 días

function getSigningSecret() {
  if (process.env.CRM_SESSION_SECRET && process.env.CRM_SESSION_SECRET.trim().length >= 16) {
    return process.env.CRM_SESSION_SECRET.trim();
  }
  // Derivado determinista del entorno servidor si CRM_SESSION_SECRET aún no se declara explícitamente
  const seed = [
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '',
    process.env.FIREBASE_PRIVATE_KEY || '',
    process.env.RESEND_API_KEY || ''
  ].join('|');

  if (seed.replace(/\|/g, '').length > 0) {
    return crypto.createHash('sha256').update(`jsp-crm-key:${seed}`).digest('hex');
  }
  if (process.env.VERCEL_ENV === 'production') {
    const err = new Error('CRM_SESSION_SECRET no configurado en producción.');
    err.code = 'SECRET_NOT_CONFIGURED';
    throw err;
  }
  return 'dev-local-only-secret-do-not-use-in-prod';
}

function b64urlEncode(bufOrStr) {
  return Buffer.from(bufOrStr)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function b64urlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, originalHex] = parts;
  const derivedBuf = crypto.scryptSync(String(password), salt, 64);
  const originalBuf = Buffer.from(originalHex, 'hex');
  if (derivedBuf.length !== originalBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, originalBuf);
}

function signPayload(payloadObj) {
  const secret = getSigningSecret();
  const data = b64urlEncode(JSON.stringify(payloadObj));
  const sig = b64urlEncode(crypto.createHmac('sha256', secret).update(data).digest());
  return `${data}.${sig}`;
}

function verifySignedToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  if (!data || !sig) return null;
  const secret = getSigningSecret();
  const expectedSig = b64urlEncode(crypto.createHmac('sha256', secret).update(data).digest());
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(b64urlDecode(data).toString('utf8'));
    if (parsed.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function isHttpsRequest(req) {
  const proto = req.headers['x-forwarded-proto'] || '';
  return proto === 'https' || process.env.VERCEL === '1';
}

function getCookieName(req) {
  return isHttpsRequest(req) ? '__Host-jsp_crm_session' : 'jsp_crm_session';
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function createSessionCookie(req, user) {
  const payload = {
    uid: user.id,
    email: user.email,
    role: user.role,
    name: user.name,
    sv: Number(user.sessionVersion || 1),
    exp: Date.now() + SESSION_TTL_SEC * 1000
  };
  const token = signPayload(payload);
  const name = getCookieName(req);
  const attrs = [
    `${name}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${SESSION_TTL_SEC}`,
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (isHttpsRequest(req)) attrs.push('Secure');
  return attrs.join('; ');
}

function clearSessionCookie(req) {
  const name = getCookieName(req);
  const attrs = [
    `${name}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (isHttpsRequest(req)) attrs.push('Secure');
  return attrs.join('; ');
}

function readSessionFromRequest(req) {
  const cookies = parseCookies(req);
  const token = cookies['__Host-jsp_crm_session'] || cookies['jsp_crm_session'];
  if (!token) return null;
  const session = verifySignedToken(token);
  if (!session || !session.uid || !session.role) return null;
  return session;
}

async function requireAuth(req, db) {
  const session = readSessionFromRequest(req);
  if (!session) return null;
  // Verificar en tiempo real contra Firestore que el usuario sigue activo y su sessionVersion coincide
  const snap = await db.collection('crm_users').doc(session.uid).get();
  if (!snap.exists) return null;
  const user = snap.data();
  if (!user.active) return null;
  if (Number(user.sessionVersion || 1) !== Number(session.sv || 1)) return null;
  return {
    id: snap.id,
    uid: snap.id,
    name: user.name,
    email: user.email,
    phone: user.phone || '',
    role: user.role,
    mustChangePassword: Boolean(user.mustChangePassword)
  };
}

function signActionToken({ quoteId, action, step = 1, validDays = 35 }) {
  return signPayload({
    t: 'quote_action',
    q: quoteId,
    a: action,
    s: step,
    exp: Date.now() + validDays * 24 * 60 * 60 * 1000
  });
}

function signPdfToken(quoteId, pdfId, validDays = 45) {
  return signPayload({
    t: 'quote_pdf',
    q: quoteId,
    p: pdfId,
    exp: Date.now() + validDays * 24 * 60 * 60 * 1000
  });
}

function signPasswordResetToken(userId, email, sessionVersion, validHours = 48) {
  return signPayload({
    t: 'pwd_reset',
    u: userId,
    e: email,
    sv: Number(sessionVersion || 1),
    exp: Date.now() + validHours * 60 * 60 * 1000
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function applySecurityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function getBaseUrl(req) {
  if (process.env.VERCEL_ENV === 'production') {
    return 'https://www.segurosjsp.com';
  }
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'www.segurosjsp.com';
  const proto = req.headers['x-forwarded-proto'] || (host.includes('localhost') ? 'http' : 'https');
  return `${proto}://${host}`;
}

module.exports = {
  hashPassword,
  verifyPassword,
  signPayload,
  verifySignedToken,
  createSessionCookie,
  clearSessionCookie,
  requireAuth,
  signActionToken,
  signPdfToken,
  signPasswordResetToken,
  escapeHtml,
  applySecurityHeaders,
  getBaseUrl
};
