/**
 * /api/crm/respond?t=<signedActionToken>
 * Procesa las respuestas rápidas con un clic desde los correos de cotización:
 * - interested: Cancela seguimientos, alerta a la ejecutiva + jsp.seguros.eirl@gmail.com, confirma al cliente
 * - evaluating ("Miraré más opciones"): Mantiene el plazo elegido por la ejecutiva y adapta el Mail 2 a modo comparativo
 * - declined ("No me interesa"): Cancela seguimientos, agradece y pregunta si desea recibir información futura
 * - future_yes / future_no: Guarda preferencia de información futura tras declinar
 */
const { getDb } = require('../_lib/firebaseAdmin');
const { verifySignedToken, signActionToken, escapeHtml, applySecurityHeaders, getBaseUrl } = require('../_lib/security');
const { computeFollowupSchedule, formatInZone } = require('../_lib/timezone');
const { sendEmail, cancelScheduledEmail, buildStepEmailContent, sendInterestedAlert, SENDER_EMAIL } = require('../_lib/resendMailer');

function renderClientPage({ title, badge, heading, bodyHtml }) {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${escapeHtml(title)} · JSP Seguros</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>
    :root { --bg:#FAF8F5; --navy:#152238; --emerald:#059669; --border:#EAE6DF; --muted:#4B5565; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif; background: var(--bg); color: var(--navy); min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { width: 100%; max-width: 540px; background: #FFF; border: 1px solid var(--border); border-radius: 20px; padding: 34px 28px; box-shadow: 0 12px 32px rgba(21,34,56,0.08); text-align: center; }
    .logo { height: 40px; margin-bottom: 18px; }
    .badge { display: inline-block; padding: 5px 14px; border-radius: 9999px; font-size: 12px; font-weight: 700; background: #EEF8F5; color: var(--emerald); margin-bottom: 14px; }
    h1 { font-size: 23px; line-height: 1.25; margin: 0 0 12px; color: var(--navy); }
    p { font-size: 15px; line-height: 1.6; color: var(--muted); margin: 0 0 18px; }
    .actions { display: flex; flex-direction: column; gap: 10px; margin: 22px 0 8px; }
    .btn { display: inline-block; padding: 13px 22px; border-radius: 9999px; font-weight: 700; font-size: 14.5px; text-decoration: none; transition: transform 0.15s ease; }
    .btn:hover { transform: translateY(-1px); }
    .btn-primary { background: var(--emerald); color: #FFF; }
    .btn-navy { background: var(--navy); color: #FFF; }
    .btn-outline { background: #FFF; color: var(--navy); border: 1.5px solid #D1CAC0; }
    .footer { margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--border); font-size: 12.5px; color: #6B7280; }
  </style>
</head>
<body>
  <main class="card">
    <img src="/logo-green-horizontal.png?v=5" alt="JSP Seguros" class="logo" />
    <div><span class="badge">${escapeHtml(badge)}</span></div>
    <h1>${escapeHtml(heading)}</h1>
    ${bodyHtml}
    <div class="footer">
      JSP Seguros · Jeanette Salinas Ponce (Corredora Titular CMF)<br>
      <a href="https://www.segurosjsp.com" style="color:#059669;text-decoration:none;font-weight:600;">www.segurosjsp.com</a>
    </div>
  </main>
</body>
</html>`;
}

module.exports = async function handler(req, res) {
  applySecurityHeaders(res);

  // Evitar ejecuciones accidentales por escáneres de enlaces con HEAD
  if (req.method === 'HEAD') {
    return res.status(200).end();
  }

  const token = String(req.query?.t || '').trim();
  const payload = verifySignedToken(token);
  if (!payload || payload.t !== 'quote_action' || !payload.q || !payload.a) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(400).send(renderClientPage({
      title: 'Enlace expirado',
      badge: 'JSP Seguros',
      heading: 'Este enlace ya expiró o no es válido',
      bodyHtml: `<p>Si necesitas retomar tu cotización, escríbenos directamente a <a href="mailto:contacto@segurosjsp.com" style="color:#059669;">contacto@segurosjsp.com</a> o visita nuestra web.</p><div class="actions"><a href="https://www.segurosjsp.com" class="btn btn-navy">Ir a segurosjsp.com</a></div>`
    }));
  }

  try {
    const db = getDb();
    const quoteRef = db.collection('crm_quotes').doc(payload.q);
    const snap = await quoteRef.get();
    if (!snap.exists) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(404).send(renderClientPage({
        title: 'Cotización no encontrada',
        badge: 'JSP Seguros',
        heading: 'No encontramos esta cotización',
        bodyHtml: `<p>Es posible que la propuesta haya sido cerrada. Contáctanos en <a href="https://www.segurosjsp.com">www.segurosjsp.com</a>.</p>`
      }));
    }

    const quote = { id: snap.id, ...snap.data() };
    const baseUrl = getBaseUrl(req);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const action = payload.a;

    if (action === 'interested') {
      const alreadyNotified = quote.lastClientAction?.action === 'interested';
      const updates = {
        status: 'interested',
        updatedAt: nowIso,
        lastClientAction: {
          action: 'interested',
          respondedAt: nowIso,
          viaMailStep: payload.s || 1
        }
      };

      if (quote.scheduledEmails?.mail2Status === 'scheduled' && quote.scheduledEmails?.mail2Id) {
        await cancelScheduledEmail(quote.scheduledEmails.mail2Id);
        updates['scheduledEmails.mail2Status'] = 'cancelled';
      }
      if (quote.scheduledEmails?.mail3Status === 'scheduled' && quote.scheduledEmails?.mail3Id) {
        await cancelScheduledEmail(quote.scheduledEmails.mail3Id);
        updates['scheduledEmails.mail3Status'] = 'cancelled';
      }

      await quoteRef.update(updates);

      if (!alreadyNotified) {
        await sendInterestedAlert({ quote, baseUrl });
        await db.collection('crm_activities').add({
          quoteId: quote.id,
          ownerId: quote.ownerId,
          actorName: quote.clientName,
          type: 'client_interested',
          message: `🔥 El cliente hizo clic en "Me interesa" (Mail ${payload.s || 1}). Se cancelaron envíos futuros y se alertó a ${quote.ownerEmail} y jsp.seguros.eirl@gmail.com.`,
          createdAt: nowIso
        });
      }

      const cleanPhone = String(quote.ownerPhone || '56996173591').replace(/[^\d]/g, '') || '56996173591';
      const waMsg = encodeURIComponent(`Hola ${quote.ownerName}! Soy ${quote.clientName}, acabo de confirmar "Me interesa" en mi cotización de ${quote.insuranceType}.`);

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(renderClientPage({
        title: '¡Excelente decisión!',
        badge: 'Confirmación Recibida',
        heading: `¡Excelente, ${quote.clientName}! Ya avisamos a ${quote.ownerName}`,
        bodyHtml: `
          <p>Recibimos tu confirmación de interés por tu cotización de <strong>${escapeHtml(quote.insuranceType)}</strong>. <strong>${escapeHtml(quote.ownerName)}</strong> se comunicará contigo a la brevedad para gestionar tu póliza.</p>
          <div class="actions">
            <a href="https://wa.me/${cleanPhone}?text=${waMsg}" class="btn btn-primary">Si deseas acelerar, escribe por WhatsApp</a>
            <a href="https://www.segurosjsp.com" class="btn btn-outline">Volver al sitio web</a>
          </div>
        `
      }));
    }

    if (action === 'evaluating') {
      const updates = {
        status: 'evaluating',
        updatedAt: nowIso,
        lastClientAction: {
          action: 'evaluating',
          respondedAt: nowIso,
          viaMailStep: payload.s || 1
        }
      };

      // Si Mail 2 todavía estaba pendiente/programado en versión estándar, lo reemplazamos por la versión comparativa
      // respetando el plazo programado que definió la ejecutiva (ajustado si ya venció, siempre respetando 08:30 AM del país del cliente)
      if (quote.scheduledEmails?.mail2Status === 'scheduled' && quote.scheduledEmails?.mail2Mode !== 'comparative') {
        if (quote.scheduledEmails.mail2Id) {
          await cancelScheduledEmail(quote.scheduledEmails.mail2Id);
        }
        const origTargetMs = Date.parse(quote.scheduledEmails.mail2SendAt || '');
        let targetSendAtMs = origTargetMs;
        const tz = quote.clientTimezone || 'America/Santiago';

        if (!origTargetMs || origTargetMs < nowMs + 5 * 60 * 1000) {
          const fallbackSched = computeFollowupSchedule({
            baseUtcMs: nowMs,
            delay2Hours: Math.max(1, Number(quote.delay2Hours) || 4),
            delay3Hours: Math.max(2, Number(quote.delay3Hours) || 8),
            clientTimezone: tz
          });
          targetSendAtMs = fallbackSched.mail2UtcMs;
        }

        const mail2Iso = new Date(targetSendAtMs).toISOString();
        const compContent = buildStepEmailContent({ quote, baseUrl, step: 2, mode: 'comparative' });
        const resComp = await sendEmail({
          from: SENDER_EMAIL,
          to: [quote.clientEmail],
          reply_to: quote.ownerEmail,
          subject: compContent.subject,
          html: compContent.html,
          scheduled_at: mail2Iso
        });

        if (resComp.ok) {
          updates['scheduledEmails.mail2Id'] = resComp.data?.id || null;
          updates['scheduledEmails.mail2SendAt'] = mail2Iso;
          updates['scheduledEmails.mail2LocalDisplay'] = formatInZone(targetSendAtMs, tz);
          updates['scheduledEmails.mail2ChileDisplay'] = formatInZone(targetSendAtMs, 'America/Santiago');
          updates['scheduledEmails.mail2Mode'] = 'comparative';
        }
      }

      await quoteRef.update(updates);

      if (quote.lastClientAction?.action !== 'evaluating') {
        await db.collection('crm_activities').add({
          quoteId: quote.id,
          ownerId: quote.ownerId,
          actorName: quote.clientName,
          type: 'client_evaluating',
          message: `🔍 El cliente respondió "Miraré más opciones" (Mail ${payload.s || 1}). Se mantiene el plazo de seguimiento decidido por la ejecutiva con enfoque comparativo.`,
          createdAt: nowIso
        });
      }

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(renderClientPage({
        title: 'Tómate tu tiempo',
        badge: 'Evaluando Opciones',
        heading: 'Excelente, compara con total tranquilidad',
        bodyHtml: `
          <p>En <strong>JSP Seguros</strong> valoramos que compares coberturas y deducibles sin presiones. ${escapeHtml(quote.ownerName)} te enviará una guía breve en el horario programado para ayudarte a evaluar lo más importante más allá del precio.</p>
          <div class="actions">
            <a href="https://www.segurosjsp.com" class="btn btn-navy">Visitar segurosjsp.com</a>
          </div>
        `
      }));
    }

    if (action === 'declined') {
      const updates = {
        status: quote.status === 'not_interested_info' ? 'not_interested_info' : 'not_interested_stop',
        updatedAt: nowIso,
        lastClientAction: {
          action: 'declined',
          respondedAt: nowIso,
          viaMailStep: payload.s || 1
        }
      };

      if (quote.scheduledEmails?.mail2Status === 'scheduled' && quote.scheduledEmails?.mail2Id) {
        await cancelScheduledEmail(quote.scheduledEmails.mail2Id);
        updates['scheduledEmails.mail2Status'] = 'cancelled';
      }
      if (quote.scheduledEmails?.mail3Status === 'scheduled' && quote.scheduledEmails?.mail3Id) {
        await cancelScheduledEmail(quote.scheduledEmails.mail3Id);
        updates['scheduledEmails.mail3Status'] = 'cancelled';
      }

      await quoteRef.update(updates);

      if (quote.lastClientAction?.action !== 'declined') {
        await db.collection('crm_activities').add({
          quoteId: quote.id,
          ownerId: quote.ownerId,
          actorName: quote.clientName,
          type: 'client_declined',
          message: `❌ El cliente indicó "No me interesa por ahora" (Mail ${payload.s || 1}). Se cancelaron los correos pendientes.`,
          createdAt: nowIso
        });
      }

      const yesUrl = `${baseUrl}/api/crm/respond?t=${encodeURIComponent(signActionToken({ quoteId: quote.id, action: 'future_yes', step: payload.s || 1 }))}`;
      const noUrl = `${baseUrl}/api/crm/respond?t=${encodeURIComponent(signActionToken({ quoteId: quote.id, action: 'future_no', step: payload.s || 1 }))}`;

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(renderClientPage({
        title: 'Muchas gracias por avisarnos',
        badge: 'Seguimiento Detenido',
        heading: `¡Muchas gracias por tu tiempo, ${quote.clientName}!`,
        bodyHtml: `
          <p>Hemos detenido los mensajes de seguimiento de esta cotización para no molestarte.</p>
          <p style="color:#152238;font-weight:600;">Antes de cerrar: ¿te gustaría recibir información útil de seguros o un recordatorio amistoso cuando se acerque tu próxima renovación?</p>
          <div class="actions">
            <a href="${yesUrl}" class="btn btn-primary">Sí, me gustaría recibir información más adelante</a>
            <a href="${noUrl}" class="btn btn-outline">No, gracias por todo</a>
          </div>
        `
      }));
    }

    if (action === 'future_yes') {
      await quoteRef.update({
        status: 'not_interested_info',
        updatedAt: nowIso,
        'lastClientAction.wantsMoreInfo': true,
        'lastClientAction.preferenceAt': nowIso
      });
      await db.collection('crm_activities').add({
        quoteId: quote.id,
        ownerId: quote.ownerId,
        actorName: quote.clientName,
        type: 'client_future_info',
        message: '📩 Tras declinar la oferta actual, el cliente SÍ quiere recibir información útil en el futuro.',
        createdAt: nowIso
      });

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(renderClientPage({
        title: 'Preferencia guardada',
        badge: 'Información Futura',
        heading: '¡Perfecto, te mantendremos al tanto!',
        bodyHtml: `<p>Solo te compartiremos consejos clave y recordatorios útiles cuando realmente aporten valor. Muchas gracias por confiar en JSP Seguros.</p><div class="actions"><a href="https://www.segurosjsp.com" class="btn btn-navy">Ir a segurosjsp.com</a></div>`
      }));
    }

    if (action === 'future_no') {
      await quoteRef.update({
        status: 'not_interested_stop',
        updatedAt: nowIso,
        'lastClientAction.wantsMoreInfo': false,
        'lastClientAction.preferenceAt': nowIso
      });
      await db.collection('crm_activities').add({
        quoteId: quote.id,
        ownerId: quote.ownerId,
        actorName: quote.clientName,
        type: 'client_future_info',
        message: '🔕 El cliente indicó que prefiere no recibir más información por ahora.',
        createdAt: nowIso
      });

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(renderClientPage({
        title: 'Preferencia registrada',
        badge: 'Confirmado',
        heading: 'Listo, respetamos tu decisión',
        bodyHtml: `<p>No recibirás más correos de nuestra parte. Si algún día necesitas asesoría independiente ante la CMF, siempre estaremos disponibles en <a href="https://www.segurosjsp.com" style="color:#059669;">segurosjsp.com</a>.</p>`
      }));
    }

    return res.status(400).send('Acción desconocida.');
  } catch (err) {
    console.error('[CRM Respond error]:', err);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(500).send(renderClientPage({
      title: 'Error temporal',
      badge: 'JSP Seguros',
      heading: 'Ocurrió un inconveniente temporal',
      bodyHtml: `<p>Por favor intenta nuevamente en unos segundos o escríbenos a <a href="mailto:contacto@segurosjsp.com">contacto@segurosjsp.com</a>.</p>`
    }));
  }
};
