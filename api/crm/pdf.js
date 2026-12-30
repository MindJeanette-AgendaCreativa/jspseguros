/**
 * /api/crm/pdf?id=<pdfId>&t=<signedPdfToken>
 * Entrega el PDF de cotización guardado en Firestore (chunks) mediante token firmado o sesión CRM.
 */
const { getDb } = require('../_lib/firebaseAdmin');
const { verifySignedToken, requireAuth, applySecurityHeaders } = require('../_lib/security');

module.exports = async function handler(req, res) {
  applySecurityHeaders(res);

  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    return res.status(405).send('Método no permitido.');
  }

  const pdfId = String(req.query?.id || '').trim();
  const token = String(req.query?.t || '').trim();

  if (!pdfId) {
    return res.status(400).send('Falta identificador del documento.');
  }

  try {
    const db = getDb();
    let authorized = false;

    if (token) {
      const parsed = verifySignedToken(token);
      if (parsed && parsed.t === 'quote_pdf' && parsed.p === pdfId) {
        authorized = true;
      }
    }

    let session = null;
    if (!authorized) {
      session = await requireAuth(req, db);
      if (session) authorized = true;
    }

    if (!authorized) {
      return res.status(401).send('Enlace no autorizado o expirado.');
    }

    const metaSnap = await db.collection('crm_pdfs').doc(pdfId).get();
    if (!metaSnap.exists) {
      return res.status(404).send('Documento PDF no encontrado.');
    }

    const meta = metaSnap.data();
    if (session && session.role !== 'admin' && meta.ownerId !== session.uid) {
      return res.status(403).send('No tienes acceso a este documento.');
    }

    const chunkCount = Number(meta.chunkCount || 0);
    const chunkSnaps = await Promise.all(
      Array.from({ length: chunkCount }, (_, i) => db.collection('crm_pdf_chunks').doc(`${pdfId}_${i}`).get())
    );

    const b64Parts = chunkSnaps.map((s) => (s.exists ? s.data().data : ''));
    const buffer = Buffer.from(b64Parts.join(''), 'base64');

    const safeName = String(meta.fileName || 'cotizacion-jsp.pdf').replace(/["\r\n]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
    res.setHeader('Content-Length', String(buffer.length));
    return res.status(200).send(buffer);
  } catch (err) {
    console.error('[CRM PDF error]:', err);
    return res.status(500).send('Error recuperando el PDF.');
  }
};
