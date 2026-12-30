/**
 * Motor de correos JSP Seguros (Resend REST API):
 * - Mail 1 (cotización inicial + PDF adjunto y/o enlace)
 * - Mail 2 (seguimiento estándar o comparativo si marcó "Miraré más opciones")
 * - Mail 3 (último recordatorio amable)
 * - Botones de respuesta rápida en los 3 correos
 * - Alerta urgente "Me interesa" -> Ejecutiva responsable + copia a jsp.seguros.eirl@gmail.com
 * - Invitaciones / códigos OTP de acceso CRM
 */
const { escapeHtml, signActionToken, signPdfToken } = require('./security');

const SENDER_EMAIL = 'JSP Seguros <contacto@segurosjsp.com>';
const ADMIN_ALERT_EMAIL = 'jsp.seguros.eirl@gmail.com';

async function resendRequest(path, payload = null) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    const err = new Error('RESEND_API_KEY no configurada en el servidor.');
    err.code = 'RESEND_NOT_CONFIGURED';
    throw err;
  }

  const resp = await fetch(`https://api.resend.com${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: payload ? JSON.stringify(payload) : undefined
  });

  const data = await resp.json().catch(() => null);
  return { ok: resp.ok, status: resp.status, data };
}

async function sendEmail(payload) {
  return resendRequest('/emails', payload);
}

async function cancelScheduledEmail(emailId) {
  if (!emailId) return { ok: true, skipped: true };
  try {
    return await resendRequest(`/emails/${encodeURIComponent(emailId)}/cancel`);
  } catch (err) {
    console.warn('[Resend] No se pudo cancelar correo programado:', emailId, err.message);
    return { ok: false, error: err.message };
  }
}

function buildQuickReplyBlock({ quoteId, baseUrl, step }) {
  const interestedUrl = `${baseUrl}/api/crm/respond?t=${encodeURIComponent(signActionToken({ quoteId, action: 'interested', step }))}`;
  const comparingUrl = `${baseUrl}/api/crm/respond?t=${encodeURIComponent(signActionToken({ quoteId, action: 'evaluating', step }))}`;
  const declinedUrl = `${baseUrl}/api/crm/respond?t=${encodeURIComponent(signActionToken({ quoteId, action: 'declined', step }))}`;

  return `
    <div style="margin: 28px 0 18px; padding: 22px 18px; background-color: #FAF8F5; border: 1px solid #EAE6DF; border-radius: 12px; text-align: center;">
      <p style="margin: 0 0 14px; font-size: 13.5px; font-weight: 700; color: #152238; text-transform: uppercase; letter-spacing: 0.04em;">
        Responde con un clic para avanzar a tu ritmo
      </p>
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width: 100%; max-width: 500px; margin: 0 auto;">
        <tr>
          <td style="padding: 5px 0; text-align: center;">
            <a href="${interestedUrl}" style="display: inline-block; width: 92%; max-width: 340px; background-color: #059669; color: #FFFFFF; font-weight: 700; font-size: 14px; padding: 13px 20px; border-radius: 9999px; text-decoration: none; box-shadow: 0 3px 10px rgba(5, 150, 105, 0.25);">
              ✅ Me interesa, quiero avanzar
            </a>
          </td>
        </tr>
        <tr>
          <td style="padding: 5px 0; text-align: center;">
            <a href="${comparingUrl}" style="display: inline-block; width: 92%; max-width: 340px; background-color: #FFFFFF; color: #152238; border: 1.5px solid #152238; font-weight: 700; font-size: 13.5px; padding: 11px 20px; border-radius: 9999px; text-decoration: none;">
              🔍 Miraré más opciones
            </a>
          </td>
        </tr>
        <tr>
          <td style="padding: 5px 0; text-align: center;">
            <a href="${declinedUrl}" style="display: inline-block; width: 92%; max-width: 340px; background-color: #F3EFEA; color: #4B5565; border: 1px solid #D1CAC0; font-weight: 600; font-size: 13px; padding: 10px 20px; border-radius: 9999px; text-decoration: none;">
              ❌ No me interesa por ahora
            </a>
          </td>
        </tr>
      </table>
    </div>
  `;
}

function buildQuoteSummaryCard({ quote, baseUrl }) {
  const pdfSection = quote.hasPdf && quote.pdfId
    ? `
      <div style="margin-top: 16px; text-align: center;">
        <a href="${baseUrl}/api/crm/pdf?id=${encodeURIComponent(quote.pdfId)}&t=${encodeURIComponent(signPdfToken(quote.id, quote.pdfId))}" style="display: inline-block; background-color: #152238; color: #FFFFFF; font-weight: 700; font-size: 13.5px; padding: 11px 22px; border-radius: 10px; text-decoration: none;">
          📄 Descargar Cotización en PDF (${escapeHtml(quote.pdfFileName || 'cotizacion.pdf')})
        </a>
      </div>
    `
    : '';

  return `
    <div style="background-color: #FFFFFF; border: 1px solid #E7E2DA; border-left: 4px solid #059669; border-radius: 10px; padding: 18px 20px; margin: 18px 0;">
      <p style="margin: 0 0 10px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #059669;">
        Resumen de tu Cotización
      </p>
      <table style="width: 100%; border-collapse: collapse; font-size: 13.5px;">
        <tr style="border-bottom: 1px solid #F3EFEA;">
          <td style="padding: 7px 0; color: #6B7280; width: 38%;">Seguro / Ramo:</td>
          <td style="padding: 7px 0; font-weight: 700; color: #152238;">${escapeHtml(quote.insuranceType)}</td>
        </tr>
        ${quote.quoteTitle ? `
        <tr style="border-bottom: 1px solid #F3EFEA;">
          <td style="padding: 7px 0; color: #6B7280;">Propuesta:</td>
          <td style="padding: 7px 0; font-weight: 600; color: #152238;">${escapeHtml(quote.quoteTitle)}</td>
        </tr>` : ''}
        ${quote.premiumText ? `
        <tr style="border-bottom: 1px solid #F3EFEA;">
          <td style="padding: 7px 0; color: #6B7280;">Valor / Prima referencial:</td>
          <td style="padding: 7px 0; font-weight: 700; color: #059669;">${escapeHtml(quote.premiumText)}</td>
        </tr>` : ''}
        ${quote.validityText ? `
        <tr style="border-bottom: 1px solid #F3EFEA;">
          <td style="padding: 7px 0; color: #6B7280;">Vigencia de propuesta:</td>
          <td style="padding: 7px 0; color: #152238;">${escapeHtml(quote.validityText)}</td>
        </tr>` : ''}
      </table>
      ${quote.coverageSummary ? `
      <div style="margin-top: 12px; padding-top: 10px; border-top: 1px solid #F3EFEA;">
        <p style="margin: 0 0 4px; font-size: 12.5px; font-weight: 700; color: #152238;">Detalle y coberturas incluidas:</p>
        <p style="margin: 0; font-size: 13.5px; line-height: 1.55; color: #4B5565; white-space: pre-wrap;">${escapeHtml(quote.coverageSummary)}</p>
      </div>` : ''}
      ${pdfSection}
    </div>
  `;
}

function buildAdvisorFooter({ quote }) {
  const cleanPhone = String(quote.ownerPhone || '').replace(/[^\d+]/g, '');
  const waHref = cleanPhone ? `https://wa.me/${cleanPhone.replace(/^\+/, '')}` : '';
  return `
    <div style="border-top: 1px solid #EAE6DF; padding-top: 18px; margin-top: 22px; font-size: 13px; color: #6B7280; line-height: 1.6;">
      <strong style="color: #152238;">${escapeHtml(quote.ownerName)}</strong><br>
      Asesoría JSP Seguros · Correduría Supervisada por la CMF Chile<br>
      Correo directo: <a href="mailto:${escapeHtml(quote.ownerEmail)}" style="color: #059669;">${escapeHtml(quote.ownerEmail)}</a>
      ${waHref ? ` · WhatsApp: <a href="${waHref}" style="color: #059669;">${escapeHtml(quote.ownerPhone)}</a>` : ''}
    </div>
  `;
}

function wrapEmailLayout({ subtitle, bodyHtml }) {
  return `<!DOCTYPE html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #FAF8F5; margin: 0; padding: 20px; color: #152238;">
  <div style="max-width: 620px; margin: 0 auto; background: #FFFFFF; border-radius: 16px; border: 1px solid #EAE6DF; overflow: hidden; box-shadow: 0 4px 18px rgba(21,34,56,0.06);">
    <div style="background: linear-gradient(135deg, #152238 0%, #059669 100%); padding: 26px 30px; color: #FFFFFF;">
      <div style="font-size: 21px; font-weight: 800; letter-spacing: -0.02em;">JSP Seguros</div>
      <div style="font-size: 13px; color: #D1FAE5; margin-top: 4px;">${escapeHtml(subtitle)}</div>
    </div>
    <div style="padding: 28px 30px;">
      ${bodyHtml}
    </div>
    <div style="background-color: #F8F6F2; padding: 14px 28px; font-size: 11.5px; color: #9CA3AF; text-align: center; border-top: 1px solid #EAE6DF;">
      JSP Seguros · Jeanette Salinas Ponce (Corredora Titular CMF) · www.segurosjsp.com
    </div>
  </div>
</body>
</html>`;
}

function buildStepEmailContent({ quote, baseUrl, step, mode = 'standard' }) {
  const clientName = escapeHtml(quote.clientName);
  const advisorName = escapeHtml(quote.ownerName);
  const insurance = escapeHtml(quote.insuranceType);

  let subject = '';
  let subtitle = '';
  let intro = '';

  if (step === 1) {
    subject = `Tu cotización de ${quote.insuranceType} · JSP Seguros`;
    subtitle = `Propuesta personalizada · "Yo gestiono por ti"`;
    intro = `
      <h2 style="margin: 0 0 12px; font-size: 19px; color: #152238;">Hola ${clientName},</h2>
      <p style="font-size: 15px; line-height: 1.6; color: #4B5565; margin: 0 0 14px;">
        Es un gusto saludarte. Tal como conversamos, <strong>${advisorName}</strong> preparó especialmente tu cotización de <strong>${insurance}</strong>.
      </p>
      ${quote.notes ? `<p style="font-size: 14px; line-height: 1.6; color: #4B5565; margin: 0 0 14px;">${escapeHtml(quote.notes)}</p>` : ''}
    `;
  } else if (step === 2 && mode === 'comparative') {
    subject = `Cómo comparar tu cotización de ${quote.insuranceType} sin letra chica · JSP Seguros`;
    subtitle = 'Guía breve para ayudarte a decidir con tranquilidad';
    intro = `
      <h2 style="margin: 0 0 12px; font-size: 19px; color: #152238;">Hola ${clientName},</h2>
      <p style="font-size: 15px; line-height: 1.6; color: #4B5565; margin: 0 0 12px;">
        Nos alegra que te tomes el tiempo de mirar más opciones. Comparar bien es la mejor forma de proteger tu patrimonio.
      </p>
      <div style="background-color: #EEF8F5; border: 1px solid #BBF7D0; border-radius: 10px; padding: 15px 18px; margin: 14px 0;">
        <p style="margin: 0 0 8px; font-size: 13.5px; font-weight: 700; color: #166534;">3 puntos clave que te recomiendo revisar al comparar:</p>
        <ul style="margin: 0; padding-left: 18px; font-size: 13.5px; line-height: 1.6; color: #166534;">
          <li><strong>Deducibles reales y topes:</strong> muchas pólizas baratas suben el copago justo en el siniestro.</li>
          <li><strong>Respaldo regulado CMF:</strong> trabajamos solo con aseguradoras líderes supervisadas en Chile.</li>
          <li><strong>Defensa en siniestros:</strong> con JSP Seguros no llamas a un call center; te acompañamos directamente.</li>
        </ul>
      </div>
      <p style="font-size: 14px; line-height: 1.6; color: #4B5565;">
        Si quieres que revisemos juntas otra cotización que estés evaluando, simplemente respóndenos este correo.
      </p>
    `;
  } else if (step === 2) {
    subject = `¿Pudiste revisar tu cotización de ${quote.insuranceType}? · JSP Seguros`;
    subtitle = 'Seguimiento cercano de tu propuesta';
    intro = `
      <h2 style="margin: 0 0 12px; font-size: 19px; color: #152238;">Hola ${clientName},</h2>
      <p style="font-size: 15px; line-height: 1.6; color: #4B5565; margin: 0 0 12px;">
        Te escribo brevemente para saber si pudiste revisar la propuesta de <strong>${insurance}</strong> que te enviamos y si tienes alguna duda sobre las coberturas, deducibles o formas de pago.
      </p>
      <p style="font-size: 14.5px; line-height: 1.6; color: #4B5565;">
        Recuerda que podemos ajustar las condiciones a tu medida. Cuéntame en qué etapa vas usando los botones de abajo:
      </p>
    `;
  } else {
    subject = `Último recordatorio de tu cotización de ${quote.insuranceType} · JSP Seguros`;
    subtitle = 'Cierre cordial de seguimiento';
    intro = `
      <h2 style="margin: 0 0 12px; font-size: 19px; color: #152238;">Hola ${clientName},</h2>
      <p style="font-size: 15px; line-height: 1.6; color: #4B5565; margin: 0 0 12px;">
        Paso por última vez para recordar tu cotización de <strong>${insurance}</strong>, ya que las tarifas referenciales pueden actualizarse según vigencia de la aseguradora.
      </p>
      <p style="font-size: 14.5px; line-height: 1.6; color: #4B5565;">
        Para no llenarte la bandeja de mensajes, déjame saber con un clic si deseas avanzar o si cerramos esta gestión por ahora:
      </p>
    `;
  }

  const bodyHtml = `
    ${intro}
    ${buildQuoteSummaryCard({ quote, baseUrl })}
    ${buildQuickReplyBlock({ quoteId: quote.id, baseUrl, step })}
    ${buildAdvisorFooter({ quote })}
  `;

  return {
    subject,
    html: wrapEmailLayout({ subtitle, bodyHtml })
  };
}

async function sendInterestedAlert({ quote, baseUrl }) {
  const recipients = new Set([ADMIN_ALERT_EMAIL]);
  if (quote.ownerEmail) {
    recipients.add(String(quote.ownerEmail).trim().toLowerCase());
  }

  const html = wrapEmailLayout({
    subtitle: '¡ALERTA COMERCIAL PRIORITARIA · CLIENTE INTERESADO!',
    bodyHtml: `
      <div style="background-color: #ECFDF5; border: 1.5px solid #059669; border-radius: 12px; padding: 18px 20px; margin-bottom: 20px;">
        <p style="margin: 0 0 6px; font-size: 12px; font-weight: 800; color: #059669; text-transform: uppercase; letter-spacing: 0.05em;">
          Respuesta Rápida Confirmada
        </p>
        <h2 style="margin: 0; font-size: 20px; color: #152238;">
          ✅ ${escapeHtml(quote.clientName)} hizo clic en «Me interesa»
        </h2>
      </div>

      <p style="font-size: 14.5px; line-height: 1.6; color: #4B5565;">
        Los seguimientos automáticos futuros han sido cancelados para este cliente. Contacta a la brevedad para cerrar la póliza:
      </p>

      <table style="width: 100%; border-collapse: collapse; margin: 16px 0 22px; font-size: 14px;">
        <tr style="border-bottom: 1px solid #F0ECE4;">
          <td style="padding: 8px 0; font-weight: 700; color: #152238; width: 36%;">Cliente:</td>
          <td style="padding: 8px 0;">${escapeHtml(quote.clientName)}</td>
        </tr>
        <tr style="border-bottom: 1px solid #F0ECE4;">
          <td style="padding: 8px 0; font-weight: 700; color: #152238;">Correo:</td>
          <td style="padding: 8px 0;"><a href="mailto:${escapeHtml(quote.clientEmail)}" style="color: #059669;">${escapeHtml(quote.clientEmail)}</a></td>
        </tr>
        <tr style="border-bottom: 1px solid #F0ECE4;">
          <td style="padding: 8px 0; font-weight: 700; color: #152238;">Teléfono / WhatsApp:</td>
          <td style="padding: 8px 0;"><a href="https://wa.me/${escapeHtml(String(quote.clientPhone || '').replace(/[^\d]/g, ''))}" style="color: #059669; font-weight: 700;">${escapeHtml(quote.clientPhone || 'No informado')}</a></td>
        </tr>
        <tr style="border-bottom: 1px solid #F0ECE4;">
          <td style="padding: 8px 0; font-weight: 700; color: #152238;">Seguro / Propuesta:</td>
          <td style="padding: 8px 0; font-weight: 600;">${escapeHtml(quote.insuranceType)}${quote.quoteTitle ? ` · ${escapeHtml(quote.quoteTitle)}` : ''}</td>
        </tr>
        <tr style="border-bottom: 1px solid #F0ECE4;">
          <td style="padding: 8px 0; font-weight: 700; color: #152238;">Ejecutiva asignada:</td>
          <td style="padding: 8px 0;">${escapeHtml(quote.ownerName)} (${escapeHtml(quote.ownerEmail)})</td>
        </tr>
      </table>

      <div style="text-align: center;">
        <a href="${baseUrl}/crm" style="display: inline-block; background-color: #152238; color: #FFFFFF; font-weight: 700; font-size: 14px; padding: 12px 24px; border-radius: 9999px; text-decoration: none;">
          Abrir CRM JSP Seguros
        </a>
      </div>
    `
  });

  return sendEmail({
    from: SENDER_EMAIL,
    to: Array.from(recipients),
    reply_to: quote.clientEmail,
    subject: `🔥 ¡ME INTERESA! ${quote.clientName} quiere avanzar (${quote.insuranceType})`,
    html
  });
}

module.exports = {
  SENDER_EMAIL,
  ADMIN_ALERT_EMAIL,
  sendEmail,
  cancelScheduledEmail,
  buildStepEmailContent,
  sendInterestedAlert,
  wrapEmailLayout
};
