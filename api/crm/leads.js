/**
 * /api/crm/leads
 * Bandeja de solicitudes entrantes desde la web pública (solicitudes_web_jsp):
 * - Admin (Jeanette): ve todas las solicitudes web y puede asignarlas a ejecutivas
 * - Ejecutiva: solo ve las solicitudes que le fueron asignadas (assignedTo === session.uid)
 */
const { getDb } = require('../_lib/firebaseAdmin');
const { requireAuth, applySecurityHeaders } = require('../_lib/security');

function parseBody(req) {
  if (!req.body) return {};
  return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
}

function normalizeLead(doc) {
  const d = doc.data();
  const createdMs = d.fecha?.toMillis ? d.fecha.toMillis() : (d.createdAt ? Date.parse(d.createdAt) : 0);
  return {
    id: doc.id,
    name: d.nombre || d.name || 'Visitante Web',
    phone: d.telefono || d.phone || '',
    email: d.email || '',
    subject: d.asunto || d.subject || d.tipoSeguro || 'Consulta General',
    notes: d.notas || d.notes || (d.vehiculo ? `Vehículo: ${d.vehiculo} · Matrícula: ${d.paisMatricula || ''} · Duración: ${d.duracion || ''}` : ''),
    status: d.estado || 'nuevo',
    origin: d.origen || d.plataforma || 'segurosjsp.com',
    assignedTo: d.assignedTo || null,
    assignedName: d.assignedName || null,
    quoteId: d.quoteId || null,
    createdAt: createdMs ? new Date(createdMs).toISOString() : null,
    createdMs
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

    if (req.method === 'GET') {
      let query = db.collection('solicitudes_web_jsp');
      if (session.role !== 'admin') {
        query = query.where('assignedTo', '==', session.uid);
      }
      const snap = await query.limit(100).get();
      const leads = snap.docs
        .map(normalizeLead)
        .sort((a, b) => (b.createdMs || 0) - (a.createdMs || 0));

      return res.status(200).json({ leads });
    }

    if (req.method === 'PATCH') {
      const body = parseBody(req);
      const leadId = String(body.leadId || '').trim();
      if (!leadId) {
        return res.status(400).json({ error: 'leadId es obligatorio.' });
      }

      const ref = db.collection('solicitudes_web_jsp').doc(leadId);
      const snap = await ref.get();
      if (!snap.exists) {
        return res.status(404).json({ error: 'Solicitud no encontrada.' });
      }

      const current = snap.data();
      if (session.role !== 'admin' && current.assignedTo !== session.uid) {
        return res.status(403).json({ error: 'No tienes permiso sobre esta solicitud.' });
      }

      const updates = { updatedAt: new Date().toISOString() };

      if (body.assignedTo !== undefined) {
        if (session.role !== 'admin') {
          return res.status(403).json({ error: 'Solo Jeanette (Admin) puede asignar solicitudes.' });
        }
        if (!body.assignedTo) {
          updates.assignedTo = null;
          updates.assignedName = null;
        } else {
          const targetSnap = await db.collection('crm_users').doc(String(body.assignedTo)).get();
          if (!targetSnap.exists || !targetSnap.data().active) {
            return res.status(400).json({ error: 'Ejecutiva seleccionada no válida o inactiva.' });
          }
          updates.assignedTo = targetSnap.id;
          updates.assignedName = targetSnap.data().name;
        }
      }

      if (typeof body.status === 'string' && ['nuevo', 'en_gestion', 'cotizado', 'descartado'].includes(body.status)) {
        updates.estado = body.status;
      }

      await ref.update(updates);
      const refreshed = await ref.get();
      return res.status(200).json({ success: true, lead: normalizeLead(refreshed) });
    }

    res.setHeader('Allow', ['GET', 'PATCH']);
    return res.status(405).json({ error: 'Método no permitido.' });
  } catch (err) {
    console.error('[CRM Leads error]:', err);
    return res.status(500).json({ error: 'Error consultando solicitudes web.' });
  }
};
