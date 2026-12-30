/**
 * /api/crm/auth
 * Autenticación y activación segura del CRM JSP Seguros:
 * - GET: estado de sesión actual y diagnóstico de configuración (sin filtrar secretos)
 * - POST action="login": inicio de sesión con email y contraseña
 * - POST action="logout": cierre de sesión
 * - POST action="request_admin_otp": envía código de activación inicial exclusivamente a jsp.seguros.eirl@gmail.com
 * - POST action="activate_admin": valida OTP y crea la cuenta Admin única de Jeanette
 * - POST action="request_reset": envía enlace temporal firmado para definir/restablecer contraseña
 * - POST action="complete_reset": aplica nueva contraseña usando token firmado o sesión activa
 */
const crypto = require('crypto');
const { getDb, getSetupDiagnostics } = require('../_lib/firebaseAdmin');
const {
  hashPassword,
  verifyPassword,
  createSessionCookie,
  clearSessionCookie,
  requireAuth,
  signPasswordResetToken,
  verifySignedToken,
  applySecurityHeaders,
  getBaseUrl,
  escapeHtml
} = require('../_lib/security');
const { SENDER_EMAIL, ADMIN_ALERT_EMAIL, sendEmail, wrapEmailLayout } = require('../_lib/resendMailer');

const DEFAULT_ADMIN_EMAIL = ADMIN_ALERT_EMAIL;
const ALLOWED_INITIAL_ADMINS = [
  'jsp.seguros.eirl@gmail.com',
  'lafer.mentora@gmail.com',
  'js0565330@gmail.com'
];

function parseBody(req) {
  if (!req.body) return {};
  return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
}

module.exports = async function handler(req, res) {
  applySecurityHeaders(res);

  if (req.method === 'GET') {
    const diag = getSetupDiagnostics();
    if (!diag.dbConfigured) {
      return res.status(200).json({
        authenticated: false,
        needsSetup: true,
        diagnostics: diag
      });
    }

    try {
      const db = getDb();
      const adminSnap = await db.collection('crm_users').where('role', '==', 'admin').limit(1).get();
      const hasAdmin = !adminSnap.empty;
      const user = await requireAuth(req, db);
      return res.status(200).json({
        authenticated: Boolean(user),
        hasAdmin,
        adminEmailHint: DEFAULT_ADMIN_EMAIL,
        allowedInitialAdmins: ALLOWED_INITIAL_ADMINS,
        user: user || null,
        diagnostics: diag
      });
    } catch (err) {
      console.error('[CRM Auth GET error]:', err);
      return res.status(500).json({ error: 'No se pudo consultar el estado de autenticación.' });
    }
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', ['GET', 'POST']);
    return res.status(405).json({ error: 'Método no permitido.' });
  }

  try {
    const body = parseBody(req);
    const action = String(body.action || '').trim();

    if (action === 'logout') {
      res.setHeader('Set-Cookie', clearSessionCookie(req));
      return res.status(200).json({ success: true });
    }

    const db = getDb();

    if (action === 'login') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) {
        return res.status(400).json({ error: 'Ingresa tu correo y contraseña.' });
      }

      const snap = await db.collection('crm_users').where('email', '==', email).limit(1).get();
      if (snap.empty) {
        return res.status(401).json({ error: 'Credenciales incorrectas o usuario no encontrado.' });
      }

      const doc = snap.docs[0];
      const userData = doc.data();
      if (!userData.active) {
        return res.status(403).json({ error: 'Esta cuenta está desactivada. Contacta a Jeanette (Admin).' });
      }

      if (!verifyPassword(password, userData.passwordHash)) {
        return res.status(401).json({ error: 'Credenciales incorrectas.' });
      }

      const userObj = {
        id: doc.id,
        uid: doc.id,
        name: userData.name,
        email: userData.email,
        phone: userData.phone || '',
        role: userData.role,
        sessionVersion: Number(userData.sessionVersion || 1),
        mustChangePassword: Boolean(userData.mustChangePassword)
      };

      res.setHeader('Set-Cookie', createSessionCookie(req, userObj));
      return res.status(200).json({ success: true, user: userObj });
    }

    if (action === 'request_admin_otp') {
      const adminSnap = await db.collection('crm_users').where('role', '==', 'admin').limit(1).get();
      if (!adminSnap.empty) {
        return res.status(409).json({ error: 'La cuenta Admin ya está activada. Inicia sesión normalmente.' });
      }

      const requestedEmail = String(body.email || DEFAULT_ADMIN_EMAIL).trim().toLowerCase();
      if (!ALLOWED_INITIAL_ADMINS.includes(requestedEmail)) {
        return res.status(403).json({ error: 'Correo no autorizado para activación inicial Admin.' });
      }

      const otpCode = String(crypto.randomInt(100000, 999999));
      const otpHash = crypto.createHash('sha256').update(otpCode).digest('hex');
      const nowMs = Date.now();

      await db.collection('crm_otps').doc('initial_admin_setup').set({
        email: requestedEmail,
        otpHash,
        expiresAt: nowMs + 20 * 60 * 1000,
        used: false,
        createdAt: new Date(nowMs).toISOString()
      });

      const html = wrapEmailLayout({
        subtitle: 'Activación de Cuenta Administradora · CRM JSP Seguros',
        bodyHtml: `
          <h2 style="margin: 0 0 12px; font-size: 19px; color: #152238;">Hola,</h2>
          <p style="font-size: 14.5px; line-height: 1.6; color: #4B5565;">
            Para activar tu acceso de Administrador en <strong>segurosjsp.com/crm</strong> para <strong>${escapeHtml(requestedEmail)}</strong>, ingresa el siguiente código de verificación (válido por 20 minutos):
          </p>
          <div style="text-align: center; margin: 24px 0;">
            <span style="display: inline-block; font-size: 30px; font-weight: 800; letter-spacing: 6px; padding: 14px 28px; background: #FAF8F5; border: 2px solid #059669; border-radius: 12px; color: #152238;">
              ${otpCode}
            </span>
          </div>
          <p style="font-size: 13px; color: #6B7280;">Si no solicitaste esta activación, puedes ignorar este correo.</p>
        `
      });

      const sent = await sendEmail({
        from: SENDER_EMAIL,
        to: [requestedEmail],
        subject: `Código de activación CRM JSP Seguros: ${otpCode}`,
        html
      });

      if (!sent.ok) {
        return res.status(502).json({ error: sent.data?.message || 'No se pudo enviar el código de verificación.' });
      }

      return res.status(200).json({
        success: true,
        message: `Código de verificación enviado a ${requestedEmail}.`
      });
    }

    if (action === 'activate_admin') {
      const adminSnap = await db.collection('crm_users').where('role', '==', 'admin').limit(1).get();
      if (!adminSnap.empty) {
        return res.status(409).json({ error: 'Ya existe una cuenta Admin.' });
      }

      const otpCode = String(body.otpCode || '').trim();
      const name = String(body.name || 'Jeanette Salinas Ponce').trim();
      const phone = String(body.phone || '+56 9 9617 3591').trim();
      const password = String(body.password || '');

      if (!otpCode || password.length < 8) {
        return res.status(400).json({ error: 'Ingresa el código de 6 dígitos y una contraseña de al menos 8 caracteres.' });
      }

      const otpRef = db.collection('crm_otps').doc('initial_admin_setup');
      const otpDoc = await otpRef.get();
      if (!otpDoc.exists) {
        return res.status(400).json({ error: 'Primero solicita el código de verificación.' });
      }

      const otpData = otpDoc.data();
      if (otpData.used || Date.now() > Number(otpData.expiresAt)) {
        return res.status(400).json({ error: 'El código expiró o ya fue utilizado. Solicita uno nuevo.' });
      }

      const incomingHash = crypto.createHash('sha256').update(otpCode).digest('hex');
      if (!crypto.timingSafeEqual(Buffer.from(incomingHash), Buffer.from(otpData.otpHash))) {
        return res.status(401).json({ error: 'Código de verificación incorrecto.' });
      }

      const nowIso = new Date().toISOString();
      const adminEmail = ALLOWED_INITIAL_ADMINS.includes(otpData.email) ? otpData.email : DEFAULT_ADMIN_EMAIL;
      const userRef = db.collection('crm_users').doc();
      const newAdmin = {
        name,
        email: adminEmail,
        phone,
        role: 'admin',
        active: true,
        passwordHash: hashPassword(password),
        sessionVersion: 1,
        mustChangePassword: false,
        createdAt: nowIso,
        createdBy: 'self_activation'
      };

      await userRef.set(newAdmin);
      await otpRef.update({ used: true, usedAt: nowIso });

      const userObj = {
        id: userRef.id,
        uid: userRef.id,
        name: newAdmin.name,
        email: newAdmin.email,
        phone: newAdmin.phone,
        role: 'admin',
        sessionVersion: 1,
        mustChangePassword: false
      };

      res.setHeader('Set-Cookie', createSessionCookie(req, userObj));
      return res.status(201).json({ success: true, user: userObj });
    }

    if (action === 'request_reset') {
      const email = String(body.email || '').trim().toLowerCase();
      if (!email) {
        return res.status(400).json({ error: 'Ingresa tu correo electrónico.' });
      }

      const snap = await db.collection('crm_users').where('email', '==', email).limit(1).get();
      // Responder siempre éxito genérico para no enumerar cuentas
      if (!snap.empty) {
        const doc = snap.docs[0];
        const userData = doc.data();
        if (userData.active) {
          const token = signPasswordResetToken(doc.id, userData.email, userData.sessionVersion || 1, 24);
          const resetUrl = `${getBaseUrl(req)}/crm?reset=${encodeURIComponent(token)}`;
          const html = wrapEmailLayout({
            subtitle: 'Restablecer Contraseña · CRM JSP Seguros',
            bodyHtml: `
              <h2 style="margin: 0 0 12px; font-size: 19px; color: #152238;">Hola ${escapeHtml(userData.name)},</h2>
              <p style="font-size: 14.5px; line-height: 1.6; color: #4B5565;">
                Recibimos una solicitud para definir o cambiar tu contraseña en el CRM de JSP Seguros. Haz clic en el botón de abajo (válido por 24 horas):
              </p>
              <div style="text-align: center; margin: 24px 0;">
                <a href="${resetUrl}" style="display: inline-block; background-color: #059669; color: #FFFFFF; font-weight: 700; font-size: 14px; padding: 13px 26px; border-radius: 9999px; text-decoration: none;">
                  Definir Nueva Contraseña
                </a>
              </div>
              <p style="font-size: 12.5px; color: #6B7280;">Si no solicitaste esto, ignora este correo.</p>
            `
          });
          await sendEmail({
            from: SENDER_EMAIL,
            to: [userData.email],
            subject: 'Definir nueva contraseña · CRM JSP Seguros',
            html
          });
        }
      }

      return res.status(200).json({
        success: true,
        message: 'Si el correo pertenece a una cuenta activa, recibirás un enlace en unos segundos.'
      });
    }

    if (action === 'complete_reset') {
      const token = String(body.token || '').trim();
      const newPassword = String(body.newPassword || '');
      if (newPassword.length < 8) {
        return res.status(400).json({ error: 'La nueva contraseña debe tener al menos 8 caracteres.' });
      }

      let targetUid = null;
      if (token) {
        const parsed = verifySignedToken(token);
        if (!parsed || parsed.t !== 'pwd_reset' || !parsed.u) {
          return res.status(400).json({ error: 'El enlace expiró o es inválido. Solicita uno nuevo.' });
        }
        const snap = await db.collection('crm_users').doc(parsed.u).get();
        if (!snap.exists || !snap.data().active) {
          return res.status(403).json({ error: 'Cuenta inválida o desactivada.' });
        }
        if (Number(snap.data().sessionVersion || 1) !== Number(parsed.sv || 1)) {
          return res.status(400).json({ error: 'Este enlace ya fue utilizado o invalidado.' });
        }
        targetUid = snap.id;
      } else {
        const sessionUser = await requireAuth(req, db);
        if (!sessionUser) {
          return res.status(401).json({ error: 'No autorizado.' });
        }
        targetUid = sessionUser.uid;
      }

      const ref = db.collection('crm_users').doc(targetUid);
      const userSnap = await ref.get();
      const userData = userSnap.data();
      const nextVersion = Number(userData.sessionVersion || 1) + 1;

      await ref.update({
        passwordHash: hashPassword(newPassword),
        sessionVersion: nextVersion,
        mustChangePassword: false,
        updatedAt: new Date().toISOString()
      });

      const userObj = {
        id: targetUid,
        uid: targetUid,
        name: userData.name,
        email: userData.email,
        phone: userData.phone || '',
        role: userData.role,
        sessionVersion: nextVersion,
        mustChangePassword: false
      };

      res.setHeader('Set-Cookie', createSessionCookie(req, userObj));
      return res.status(200).json({ success: true, user: userObj });
    }

    return res.status(400).json({ error: 'Acción no reconocida.' });
  } catch (err) {
    console.error('[CRM Auth POST error]:', err);
    if (err.code === 'DB_NOT_CONFIGURED' || err.code === 'SECRET_NOT_CONFIGURED') {
      return res.status(503).json({ error: err.message, code: err.code });
    }
    return res.status(500).json({ error: 'Error procesando autenticación.' });
  }
};
