/**
 * /api/crm/quotes
 * Gestión de cotizaciones y secuencias automáticas (CRM Multi-Usuario):
 * - GET: lista cotizaciones + actividades (Admin ve todo y puede filtrar; Ejecutiva solo ve las suyas)
 * - POST: crea cotización (texto y/o PDF), programa Mail 2 y Mail 3 según país/zona horaria del cliente (regla 08:30 AM) y envía Mail 1
 * - PATCH: actualiza estado, agrega nota, reprograma seguimiento, envía Mail 2 ahora, cancela secuencia o reasigna (Admin)
 */
const { getDb } = require('../_lib/firebaseAdmin');
const { requireAuth, applySecurityHeaders, getBaseUrl } = require('../_lib/security');
const { CLIENT_TIMEZONES, FOLLOWUP_PRESETS, computeFollowupSchedule, formatInZone } = require('../_lib/timezone');
const { sendEmail, cancelScheduledEmail, buildStepEmailContent, SENDER_EMAIL } = require('../_lib/resendMailer');

const MAX_PDF_BASE64_LEN = 3_600_000; // ~2.6 MB binario
const CHUNK_SIZE = 600_000;

function parseBody(req) {
  if (!req.body) return {};
  return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
}

async function logActivity(db, { quoteId, ownerId, actorName, type, message }) {
  await db.collection('crm_activities').add({
    quoteId,
    ownerId,
    actorName,
    type,
    message,
    createdAt: new Date().toISOString()
  });
}

async function savePdfChunks(db, { pdfId, quoteId, ownerId, fileName, contentBase64 }) {
  const cleanB64 = String(contentBase64).replace(/^data:application\/pdf;base64,/i, '').trim();
  if (!cleanB64 || cleanB64.length > MAX_PDF_BASE64_LEN) {
    throw new Error('El archivo PDF excede el tamaño máximo permitido (2.5 MB).');
  }

  const chunks = [];
  for (let i = 0; i < cleanB64.length; i += CHUNK_SIZE) {
    chunks.push(cleanB64.slice(i, i + CHUNK_SIZE));
  }

  const batch = db.batch();
  batch.set(db.collection('crm_pdfs').doc(pdfId), {
    quoteId,
    ownerId,
    fileName,
    chunkCount: chunks.length,
    approxBytes: Math.round((cleanB64.length * 3) / 4),
    createdAt: new Date().toISOString()
  });

  chunks.forEach((chunk, idx) => {
    batch.set(db.collection('crm_pdf_chunks').doc(`${pdfId}_${idx}`), {
      pdfId,
      index: idx,
      data: chunk
    });
  });

  await batch.commit();
  return cleanB64;
}

module.exports = async function handler(req, res) {
  applySecurityHeaders(res);

  try {
    const db = getDb();
    const session = await requireAuth(req, db);
    if (!session) {
      return res.status(401).json({ error: 'Sesión requerida.' });
    }

    if (req.method === 'GET') {
      const ownerFilter = session.role === 'admin' && req.query?.ownerId ? String(req.query.ownerId) : null;

      let quotesQuery = db.collection('crm_quotes');
      let actsQuery = db.collection('crm_activities');

      if (session.role !== 'admin') {
        quotesQuery = quotesQuery.where('ownerId', '==', session.uid);
        actsQuery = actsQuery.where('ownerId', '==', session.uid);
      } else if (ownerFilter) {
        quotesQuery = quotesQuery.where('ownerId', '==', ownerFilter);
        actsQuery = actsQuery.where('ownerId', '==', ownerFilter);
      }

      const [quotesSnap, actsSnap] = await Promise.all([
        quotesQuery.limit(250).get(),
        actsQuery.limit(400).get()
      ]);

      const quotes = quotesSnap.docs
        .map((doc) => ({ id: doc.id, ...doc.data() }))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

      const activities = actsSnap.docs
        .map((doc) => ({ id: doc.id, ...doc.data() }))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

      return res.status(200).json({
        quotes,
        activities,
        timezones: CLIENT_TIMEZONES,
        presets: FOLLOWUP_PRESETS
      });
    }

    if (req.method === 'POST') {
      const body = parseBody(req);

      const clientName = String(body.clientName || '').trim();
      const clientEmail = String(body.clientEmail || '').trim().toLowerCase();
      const clientPhone = String(body.clientPhone || '').trim();
      const clientCountry = String(body.clientCountry || 'Chile').trim();
      const clientTimezone = String(body.clientTimezone || 'America/Santiago').trim();

      const insuranceType = String(body.insuranceType || '').trim();
      const quoteTitle = String(body.quoteTitle || '').trim();
      const coverageSummary = String(body.coverageSummary || '').trim();
      const premiumText = String(body.premiumText || '').trim();
      const validityText = String(body.validityText || '15 días corridos').trim();
      const notes = String(body.notes || '').trim();
      const amountNumeric = Number(body.amountNumeric || 0) || 0;
      const currency = ['CLP', 'UF', 'USD'].includes(body.currency) ? body.currency : 'CLP';

      const cadencePreset = String(body.cadencePreset || 'medio').trim();
      const presetCfg = FOLLOWUP_PRESETS[cadencePreset];
      const delay2Hours = body.delay2Hours !== undefined ? Number(body.delay2Hours) : (presetCfg?.delay2Hours || 24);
      const delay3Hours = body.delay3Hours !== undefined ? Number(body.delay3Hours) : (presetCfg?.delay3Hours || 48);

      const pdfInput = body.pdf && body.pdf.contentBase64 ? body.pdf : null;
      const sourceLeadId = body.sourceLeadId ? String(body.sourceLeadId).trim() : null;

      if (!clientName || clientName.length < 2) {
        return res.status(400).json({ error: 'Ingresa el nombre del cliente.' });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
        return res.status(400).json({ error: 'Ingresa un correo electrónico válido para el cliente.' });
      }
      if (!insuranceType) {
        return res.status(400).json({ error: 'Selecciona o indica el tipo de seguro.' });
      }
      if (!coverageSummary && !pdfInput) {
        return res.status(400).json({ error: 'Ingresa el detalle de la cotización o adjunta un PDF.' });
      }

      // Determinar dueña de la cotización (Admin puede emitir asignando a otra ejecutiva si lo pide)
      let owner = session;
      if (session.role === 'admin' && body.assignToUserId && body.assignToUserId !== session.uid) {
        const targetSnap = await db.collection('crm_users').doc(String(body.assignToUserId)).get();
        if (!targetSnap.exists || !targetSnap.data().active) {
          return res.status(400).json({ error: 'La ejecutiva asignada no es válida o está inactiva.' });
        }
        const td = targetSnap.data();
        owner = {
          uid: targetSnap.id,
          name: td.name,
          email: td.email,
          phone: td.phone || ''
        };
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const quoteRef = db.collection('crm_quotes').doc();
      const quoteId = quoteRef.id;
      const baseUrl = getBaseUrl(req);

      let hasPdf = false;
      let pdfId = null;
      let pdfFileName = null;
      let cleanPdfBase64 = null;

      if (pdfInput) {
        pdfFileName = String(pdfInput.fileName || 'cotizacion-jsp.pdf').replace(/[^\w.\- ()]/g, '_').slice(0, 120);
        pdfId = `pdf_${quoteId}`;
        cleanPdfBase64 = await savePdfChunks(db, {
          pdfId,
          quoteId,
          ownerId: owner.uid,
          fileName: pdfFileName,
          contentBase64: pdfInput.contentBase64
        });
        hasPdf = true;
      }

      const schedule = computeFollowupSchedule({
        baseUtcMs: nowMs,
        delay2Hours,
        delay3Hours,
        clientTimezone
      });

      const quoteDoc = {
        ownerId: owner.uid,
        ownerName: owner.name,
        ownerEmail: owner.email,
        ownerPhone: owner.phone || '',
        clientName,
        clientEmail,
        clientPhone,
        clientCountry,
        clientTimezone: schedule.timeZone,
        insuranceType,
        quoteTitle,
        coverageSummary,
        premiumText,
        validityText,
        notes,
        amountNumeric,
        currency,
        hasPdf,
        pdfId,
        pdfFileName,
        cadencePreset,
        delay2Hours: schedule.delay2Hours,
        delay3Hours: schedule.delay3Hours,
        status: 'sent',
        sourceLeadId,
        scheduledEmails: {
          mail1Id: null,
          mail1SentAt: nowIso,
          mail2Id: null,
          mail2SendAt: schedule.mail2Iso,
          mail2LocalDisplay: schedule.mail2LocalDisplay,
          mail2ChileDisplay: schedule.mail2ChileDisplay,
          mail2ShiftedByQuietHours: schedule.mail2ShiftedByQuietHours,
          mail2Mode: 'standard',
          mail2Status: 'pending',
          mail3Id: null,
          mail3SendAt: schedule.mail3Iso,
          mail3LocalDisplay: schedule.mail3LocalDisplay,
          mail3ChileDisplay: schedule.mail3ChileDisplay,
          mail3ShiftedByQuietHours: schedule.mail3ShiftedByQuietHours,
          mail3Status: 'pending'
        },
        lastClientAction: null,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      const quoteWithId = { id: quoteId, ...quoteDoc };

      // 1. Enviar Mail 1 inmediatamente (con adjunto PDF si existe + botones de respuesta rápida)
      const mail1Content = buildStepEmailContent({ quote: quoteWithId, baseUrl, step: 1 });
      const mail1Payload = {
        from: SENDER_EMAIL,
        to: [clientEmail],
        reply_to: owner.email,
        subject: mail1Content.subject,
        html: mail1Content.html
      };
      if (hasPdf && cleanPdfBase64) {
        mail1Payload.attachments = [
          {
            filename: pdfFileName,
            content: cleanPdfBase64
          }
        ];
      }

      const mail1Res = await sendEmail(mail1Payload);
      if (!mail1Res.ok) {
        return res.status(502).json({
          error: `Error enviando el correo inicial con Resend: ${mail1Res.data?.message || 'Error desconocido'}`
        });
      }
      quoteDoc.scheduledEmails.mail1Id = mail1Res.data?.id || null;

      // 2. Programar Mail 2 en Resend (respetando 08:30 AM en zona horaria del cliente)
      const mail2Content = buildStepEmailContent({ quote: quoteWithId, baseUrl, step: 2, mode: 'standard' });
      const mail2Res = await sendEmail({
        from: SENDER_EMAIL,
        to: [clientEmail],
        reply_to: owner.email,
        subject: mail2Content.subject,
        html: mail2Content.html,
        scheduled_at: schedule.mail2Iso
      });
      if (mail2Res.ok) {
        quoteDoc.scheduledEmails.mail2Id = mail2Res.data?.id || null;
        quoteDoc.scheduledEmails.mail2Status = 'scheduled';
      } else {
        quoteDoc.scheduledEmails.mail2Status = 'error';
        quoteDoc.scheduledEmails.mail2Error = mail2Res.data?.message || 'No programado';
      }

      // 3. Programar Mail 3 en Resend
      const mail3Content = buildStepEmailContent({ quote: quoteWithId, baseUrl, step: 3 });
      const mail3Res = await sendEmail({
        from: SENDER_EMAIL,
        to: [clientEmail],
        reply_to: owner.email,
        subject: mail3Content.subject,
        html: mail3Content.html,
        scheduled_at: schedule.mail3Iso
      });
      if (mail3Res.ok) {
        quoteDoc.scheduledEmails.mail3Id = mail3Res.data?.id || null;
        quoteDoc.scheduledEmails.mail3Status = 'scheduled';
      } else {
        quoteDoc.scheduledEmails.mail3Status = 'error';
        quoteDoc.scheduledEmails.mail3Error = mail3Res.data?.message || 'No programado';
      }

      await quoteRef.set(quoteDoc);

      await logActivity(db, {
        quoteId,
        ownerId: owner.uid,
        actorName: session.name,
        type: 'quote_sent',
        message: `Cotización enviada a ${clientName} (${clientCountry} · ${schedule.timeZone}). Mail 2 programado: ${schedule.mail2LocalDisplay} hora cliente (${schedule.mail2ShiftedByQuietHours ? 'ajustado a 08:30 AM local' : `en ${schedule.delay2Hours}h`}).`
      });

      if (sourceLeadId) {
        await db.collection('solicitudes_web_jsp').doc(sourceLeadId).update({
          estado: 'cotizado',
          quoteId,
          assignedTo: owner.uid,
          assignedName: owner.name,
          updatedAt: nowIso
        }).catch(() => {});
      }

      return res.status(201).json({
        success: true,
        quote: { id: quoteId, ...quoteDoc }
      });
    }

    if (req.method === 'PATCH') {
      const body = parseBody(req);
      const quoteId = String(body.quoteId || '').trim();
      const action = String(body.action || '').trim();
      if (!quoteId || !action) {
        return res.status(400).json({ error: 'quoteId y action son obligatorios.' });
      }

      const ref = db.collection('crm_quotes').doc(quoteId);
      const snap = await ref.get();
      if (!snap.exists) {
        return res.status(404).json({ error: 'Cotización no encontrada.' });
      }

      const quote = { id: snap.id, ...snap.data() };
      if (session.role !== 'admin' && quote.ownerId !== session.uid) {
        return res.status(403).json({ error: 'No tienes permiso para modificar esta cotización.' });
      }

      const nowIso = new Date().toISOString();
      const baseUrl = getBaseUrl(req);

      if (action === 'add_note') {
        const note = String(body.note || '').trim();
        if (!note) return res.status(400).json({ error: 'Escribe una nota antes de guardar.' });
        await logActivity(db, {
          quoteId,
          ownerId: quote.ownerId,
          actorName: session.name,
          type: 'note',
          message: note
        });
        await ref.update({ updatedAt: nowIso });
        return res.status(200).json({ success: true });
      }

      if (action === 'update_status') {
        const nextStatus = String(body.status || '').trim();
        const allowed = ['sent', 'evaluating', 'interested', 'won', 'not_interested_info', 'not_interested_stop'];
        if (!allowed.includes(nextStatus)) {
          return res.status(400).json({ error: 'Estado inválido.' });
        }

        const updates = { status: nextStatus, updatedAt: nowIso };
        if (['won', 'interested', 'not_interested_info', 'not_interested_stop'].includes(nextStatus)) {
          if (quote.scheduledEmails?.mail2Status === 'scheduled' && quote.scheduledEmails?.mail2Id) {
            await cancelScheduledEmail(quote.scheduledEmails.mail2Id);
            updates['scheduledEmails.mail2Status'] = 'cancelled';
          }
          if (quote.scheduledEmails?.mail3Status === 'scheduled' && quote.scheduledEmails?.mail3Id) {
            await cancelScheduledEmail(quote.scheduledEmails.mail3Id);
            updates['scheduledEmails.mail3Status'] = 'cancelled';
          }
        }

        await ref.update(updates);
        await logActivity(db, {
          quoteId,
          ownerId: quote.ownerId,
          actorName: session.name,
          type: 'status_change',
          message: `Estado actualizado a "${nextStatus}".`
        });
        const refreshed = await ref.get();
        return res.status(200).json({ success: true, quote: { id: refreshed.id, ...refreshed.data() } });
      }

      if (action === 'cancel_sequence') {
        const updates = { updatedAt: nowIso };
        if (quote.scheduledEmails?.mail2Status === 'scheduled' && quote.scheduledEmails?.mail2Id) {
          await cancelScheduledEmail(quote.scheduledEmails.mail2Id);
          updates['scheduledEmails.mail2Status'] = 'cancelled';
        }
        if (quote.scheduledEmails?.mail3Status === 'scheduled' && quote.scheduledEmails?.mail3Id) {
          await cancelScheduledEmail(quote.scheduledEmails.mail3Id);
          updates['scheduledEmails.mail3Status'] = 'cancelled';
        }
        await ref.update(updates);
        await logActivity(db, {
          quoteId,
          ownerId: quote.ownerId,
          actorName: session.name,
          type: 'email_cancelled',
          message: 'Secuencia de correos pendientes cancelada manualmente.'
        });
        const refreshed = await ref.get();
        return res.status(200).json({ success: true, quote: { id: refreshed.id, ...refreshed.data() } });
      }

      if (action === 'send_mail2_now') {
        if (quote.scheduledEmails?.mail2Status === 'scheduled' && quote.scheduledEmails?.mail2Id) {
          await cancelScheduledEmail(quote.scheduledEmails.mail2Id);
        }
        const mode = quote.status === 'evaluating' ? 'comparative' : (quote.scheduledEmails?.mail2Mode || 'standard');
        const mail2Content = buildStepEmailContent({ quote, baseUrl, step: 2, mode });
        const sent = await sendEmail({
          from: SENDER_EMAIL,
          to: [quote.clientEmail],
          reply_to: quote.ownerEmail,
          subject: mail2Content.subject,
          html: mail2Content.html
        });
        if (!sent.ok) {
          return res.status(502).json({ error: sent.data?.message || 'Error enviando Mail 2.' });
        }
        await ref.update({
          updatedAt: nowIso,
          'scheduledEmails.mail2Id': sent.data?.id || null,
          'scheduledEmails.mail2Status': 'sent_manual',
          'scheduledEmails.mail2SendAt': nowIso
        });
        await logActivity(db, {
          quoteId,
          ownerId: quote.ownerId,
          actorName: session.name,
          type: 'email_scheduled',
          message: `Segundo mensaje (${mode === 'comparative' ? 'comparativo' : 'seguimiento'}) enviado manualmente al instante.`
        });
        const refreshed = await ref.get();
        return res.status(200).json({ success: true, quote: { id: refreshed.id, ...refreshed.data() } });
      }

      if (action === 'reschedule_mail2') {
        const delayHours = Math.max(1, Math.min(700, Number(body.delayHours) || 24));
        if (quote.scheduledEmails?.mail2Status === 'scheduled' && quote.scheduledEmails?.mail2Id) {
          await cancelScheduledEmail(quote.scheduledEmails.mail2Id);
        }
        const sched = computeFollowupSchedule({
          baseUtcMs: Date.now(),
          delay2Hours: delayHours,
          delay3Hours: delayHours + 24,
          clientTimezone: quote.clientTimezone || 'America/Santiago'
        });
        const mode = quote.status === 'evaluating' ? 'comparative' : 'standard';
        const mail2Content = buildStepEmailContent({ quote, baseUrl, step: 2, mode });
        const resMail2 = await sendEmail({
          from: SENDER_EMAIL,
          to: [quote.clientEmail],
          reply_to: quote.ownerEmail,
          subject: mail2Content.subject,
          html: mail2Content.html,
          scheduled_at: sched.mail2Iso
        });
        if (!resMail2.ok) {
          return res.status(502).json({ error: resMail2.data?.message || 'No se pudo reprogramar Mail 2.' });
        }
        await ref.update({
          updatedAt: nowIso,
          delay2Hours,
          'scheduledEmails.mail2Id': resMail2.data?.id || null,
          'scheduledEmails.mail2SendAt': sched.mail2Iso,
          'scheduledEmails.mail2LocalDisplay': formatInZone(sched.mail2UtcMs, sched.timeZone),
          'scheduledEmails.mail2ChileDisplay': formatInZone(sched.mail2UtcMs, 'America/Santiago'),
          'scheduledEmails.mail2ShiftedByQuietHours': sched.mail2ShiftedByQuietHours,
          'scheduledEmails.mail2Mode': mode,
          'scheduledEmails.mail2Status': 'scheduled'
        });
        await logActivity(db, {
          quoteId,
          ownerId: quote.ownerId,
          actorName: session.name,
          type: 'email_scheduled',
          message: `Mail 2 reprogramado para ${sched.mail2LocalDisplay} hora del cliente (${sched.timeZone}).`
        });
        const refreshed = await ref.get();
        return res.status(200).json({ success: true, quote: { id: refreshed.id, ...refreshed.data() } });
      }

      if (action === 'reassign') {
        if (session.role !== 'admin') {
          return res.status(403).json({ error: 'Solo Jeanette (Admin) puede reasignar cotizaciones.' });
        }
        const targetUid = String(body.targetUserId || '').trim();
        const targetSnap = await db.collection('crm_users').doc(targetUid).get();
        if (!targetSnap.exists || !targetSnap.data().active) {
          return res.status(400).json({ error: 'Ejecutiva de destino no válida.' });
        }
        const td = targetSnap.data();
        await ref.update({
          ownerId: targetSnap.id,
          ownerName: td.name,
          ownerEmail: td.email,
          ownerPhone: td.phone || '',
          updatedAt: nowIso
        });
        await logActivity(db, {
          quoteId,
          ownerId: targetSnap.id,
          actorName: session.name,
          type: 'reassigned',
          message: `Cotización reasignada a ${td.name} por ${session.name}.`
        });
        const refreshed = await ref.get();
        return res.status(200).json({ success: true, quote: { id: refreshed.id, ...refreshed.data() } });
      }

      return res.status(400).json({ error: 'Acción no reconocida.' });
    }

    res.setHeader('Allow', ['GET', 'POST', 'PATCH']);
    return res.status(405).json({ error: 'Método no permitido.' });
  } catch (err) {
    console.error('[CRM Quotes error]:', err);
    return res.status(500).json({ error: err.message || 'Error en el módulo de cotizaciones.' });
  }
};
