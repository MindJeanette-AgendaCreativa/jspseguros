/**
 * /api/crm/users
 * Administración exclusiva del Admin (Jeanette):
 * - GET: lista todas las cuentas del equipo (ejecutivas + admin)
 * - POST: crea una nueva ejecutiva y le envía invitación para definir contraseña (o clave temporal)
 * - PATCH: activa/desactiva ejecutiva, actualiza datos o reenvía enlace de contraseña
 */
const crypto = require('crypto');
const { getDb } = require('../_lib/firebaseAdmin');
const {
  requireAuth,
  hashPassword,
  signPasswordResetToken,
  applySecurityHeaders,
  getBaseUrl,
  escapeHtml
} = require('../_lib/security');
const { SENDER_EMAIL, sendEmail, wrapEmailLayout } = require('../_lib/resendMailer');

function parseBody(req) {
  if (!req.body) return {};
  return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
}

function sanitizeUser(doc) {
  const d = doc.data();
  return {
    id: doc.id,
    name: d.name,
    email: d.email,
    phone: d.phone || '',
    role: d.role,
    active: Boolean(d.active),
    mustChangePassword: Boolean(d.mustChangePassword),
    createdAt: d.createdAt || null
  };
}

module.exports = async function handler(req, res) {
  applySecurityHeaders(res);

  try {
    const db = getDb();
    const session = await requireAuth(req, db);
    if (!session) {
      return res.status(401).json({ error: 'Sesión requerida.' });
    }
    if (session.role !== 'admin') {
      return res.status(403).json({ error: 'Solo la Administradora (Jeanette) puede gestionar usuarios.' });
    }

    if (req.method === 'GET') {
      const snap = await db.collection('crm_users').get();
      const users = snap.docs
        .map(sanitizeUser)
        .sort((a, b) => (a.role === 'admin' ? -1 : b.role === 'admin' ? 1 : a.name.localeCompare(b.name)));
      return res.status(200).json({ users });
    }

    if (req.method === 'POST') {
      const body = parseBody(req);
      const name = String(body.name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const phone = String(body.phone || '').trim();
      const tempPassword = String(body.tempPassword || '').trim();
      const sendInvite = body.sendInvite !== false;

      if (!name || name.length < 2) {
        return res.status(400).json({ error: 'Ingresa el nombre completo de la ejecutiva.' });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Ingresa un correo electrónico válido.' });
      }

      const existing = await db.collection('crm_users').where('email', '==', email).limit(1).get();
      if (!existing.empty) {
        return res.status(409).json({ error: 'Ya existe un usuario registrado con ese correo.' });
      }

      const rawPassword = tempPassword.length >= 8
        ? tempPassword
        : crypto.randomBytes(12).toString('base64url');

      const nowIso = new Date().toISOString();
      const userRef = db.collection('crm_users').doc();
      const newUser = {
        name,
        email,
        phone,
        role: 'executive',
        active: true,
        passwordHash: hashPassword(rawPassword),
        sessionVersion: 1,
        mustChangePassword: true,
        createdAt: nowIso,
        createdBy: session.uid
      };

      await userRef.set(newUser);

      let inviteSent = false;
      if (sendInvite) {
        const token = signPasswordResetToken(userRef.id, email, 1, 72);
        const setupUrl = `${getBaseUrl(req)}/crm?reset=${encodeURIComponent(token)}`;
        const html = wrapEmailLayout({
          subtitle: 'Invitación al CRM Comercial · JSP Seguros',
          bodyHtml: `
            <h2 style="margin: 0 0 12px; font-size: 19px; color: #152238;">¡Bienvenida al equipo, ${escapeHtml(name)}!</h2>
            <p style="font-size: 14.5px; line-height: 1.6; color: #4B5565;">
              <strong>Jeanette Salinas Ponce</strong> creó tu acceso privado al CRM Cotizador de <strong>JSP Seguros</strong>.
              Desde aquí podrás emitir tus cotizaciones, programar seguimientos automáticos y gestionar únicamente tus propias ventas.
            </p>
            <div style="text-align: center; margin: 24px 0;">
              <a href="${setupUrl}" style="display: inline-block; background-color: #059669; color: #FFFFFF; font-weight: 700; font-size: 14px; padding: 13px 26px; border-radius: 9999px; text-decoration: none;">
                Crear mi Contraseña y Entrar al CRM
              </a>
            </div>
            <p style="font-size: 13px; color: #6B7280;">
              Tu usuario de ingreso es: <strong>${escapeHtml(email)}</strong>
              ${tempPassword.length >= 8 ? `<br>Contraseña temporal asignada: <strong>${escapeHtml(tempPassword)}</strong>` : ''}
            </p>
          `
        });
        const mailRes = await sendEmail({
          from: SENDER_EMAIL,
          to: [email],
          subject: 'Tu acceso al CRM Cotizador · JSP Seguros',
          html
        });
        inviteSent = mailRes.ok;
      }

      return res.status(201).json({
        success: true,
        inviteSent,
        user: {
          id: userRef.id,
          name: newUser.name,
          email: newUser.email,
          phone: newUser.phone,
          role: 'executive',
          active: true,
          mustChangePassword: true,
          createdAt: nowIso
        }
      });
    }

    if (req.method === 'PATCH') {
      const body = parseBody(req);
      const userId = String(body.userId || '').trim();
      if (!userId) {
        return res.status(400).json({ error: 'userId es obligatorio.' });
      }

      const ref = db.collection('crm_users').doc(userId);
      const snap = await ref.get();
      if (!snap.exists) {
        return res.status(404).json({ error: 'Usuario no encontrado.' });
      }

      const current = snap.data();
      const updates = { updatedAt: new Date().toISOString() };

      if (typeof body.name === 'string' && body.name.trim().length >= 2) {
        updates.name = body.name.trim();
      }
      if (typeof body.phone === 'string') {
        updates.phone = body.phone.trim();
      }
      if (typeof body.active === 'boolean') {
        if (current.role === 'admin' && body.active === false) {
          return res.status(400).json({ error: 'No puedes desactivar la cuenta Administradora principal.' });
        }
        updates.active = body.active;
        // Incrementar sessionVersion cierra inmediatamente cualquier sesión abierta de esa usuaria
        updates.sessionVersion = Number(current.sessionVersion || 1) + 1;
      }

      if (body.resendInvite) {
        const token = signPasswordResetToken(snap.id, current.email, updates.sessionVersion || current.sessionVersion || 1, 72);
        const setupUrl = `${getBaseUrl(req)}/crm?reset=${encodeURIComponent(token)}`;
        const html = wrapEmailLayout({
          subtitle: 'Enlace de Acceso · CRM JSP Seguros',
          bodyHtml: `
            <h2 style="margin: 0 0 12px; font-size: 19px; color: #152238;">Hola ${escapeHtml(updates.name || current.name)},</h2>
            <p style="font-size: 14.5px; line-height: 1.6; color: #4B5565;">
              Aquí tienes un nuevo enlace para definir o actualizar tu contraseña en <strong>segurosjsp.com/crm</strong>:
            </p>
            <div style="text-align: center; margin: 24px 0;">
              <a href="${setupUrl}" style="display: inline-block; background-color: #059669; color: #FFFFFF; font-weight: 700; font-size: 14px; padding: 13px 26px; border-radius: 9999px; text-decoration: none;">
                Configurar Contraseña
              </a>
            </div>
          `
        });
        await sendEmail({
          from: SENDER_EMAIL,
          to: [current.email],
          subject: 'Nuevo enlace de acceso · CRM JSP Seguros',
          html
        });
      }

      await ref.update(updates);
      const refreshed = await ref.get();
      return res.status(200).json({ success: true, user: sanitizeUser(refreshed) });
    }

    res.setHeader('Allow', ['GET', 'POST', 'PATCH']);
    return res.status(405).json({ error: 'Método no permitido.' });
  } catch (err) {
    console.error('[CRM Users error]:', err);
    return res.status(500).json({ error: 'Error gestionando usuarios del CRM.' });
  }
};
