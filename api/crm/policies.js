/**
 * /api/crm/policies
 * Base de Datos Oficial de Clientes y Pólizas en Firebase (`crm_policies`)
 * Mapeo exacto 1-a-1 con la planilla de Google Drive de Jeanette:
 *   POLIZA: ANTIGUA / NUEVA | PRIMAS: ANUAL / MENSUAL | NUMERO: CUOTAS
 *   ASEGURADO, RUT, FONO, CORREO, COMPAÑÍA, RAMO, ANTIGUA, NUEVA,
 *   PLAN, RIESGO, VIGENCIA, ANUAL, MENSUAL, CUOTAS, U$, AGENTE, OBSERVACION
 */
const { getDb } = require('../_lib/firebaseAdmin');
const { requireAuth, applySecurityHeaders } = require('../_lib/security');
const { syncPoliciesToGoogleSheet, readPoliciesFromGoogleSheet } = require('../_lib/sheetsSync');

function parseBody(req) {
  if (!req.body) return {};
  return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
}

function normalizePolicyInput(raw, fallbackOwner) {
  return {
    asegurado: String(raw.asegurado || '').trim(),
    rut: String(raw.rut || '').trim(),
    fono: String(raw.fono || '').trim(),
    correo: String(raw.correo || '').trim().toLowerCase(),
    compania: String(raw.compania || '').trim(),
    ramo: String(raw.ramo || '').trim(),
    polizaAntigua: String(raw.polizaAntigua || '').trim(),
    polizaNueva: String(raw.polizaNueva || '').trim(),
    plan: String(raw.plan || '').trim(),
    riesgo: String(raw.riesgo || '').trim(),
    vigencia: String(raw.vigencia || '').trim(),
    primaAnual: String(raw.primaAnual || '').trim(),
    primaMensual: String(raw.primaMensual || '').trim(),
    cuotas: String(raw.cuotas || '').trim(),
    us: String(raw.us || '').trim(),
    agente: String(raw.agente || fallbackOwner.name || '').trim(),
    observacion: String(raw.observacion || '').trim(),
    sourceQuoteId: raw.sourceQuoteId ? String(raw.sourceQuoteId).trim() : null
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
      const ownerFilter = session.role === 'admin' && req.query?.ownerId ? String(req.query.ownerId) : null;
      let query = db.collection('crm_policies');
      if (session.role !== 'admin') {
        query = query.where('ownerId', '==', session.uid);
      } else if (ownerFilter) {
        query = query.where('ownerId', '==', ownerFilter);
      }
      const snap = await query.limit(500).get();
      const policies = snap.docs
        .map((doc) => ({ id: doc.id, ...doc.data() }))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      return res.status(200).json({ policies });
    }

    if (req.method === 'POST') {
      const body = parseBody(req);

      // Sincronizar toda la cartera Firebase -> Google Sheet oficial de Jeanette (solo Admin)
      if (body.action === 'sync_sheet') {
        if (session.role !== 'admin') {
          return res.status(403).json({ error: 'Solo Jeanette (Admin) puede sincronizar la planilla general de Drive.' });
        }
        const allSnap = await db.collection('crm_policies').limit(1000).get();
        const allPolicies = allSnap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        const result = await syncPoliciesToGoogleSheet(allPolicies);
        return res.status(200).json({ success: true, ...result });
      }

      // Importar filas nuevas desde Google Sheet de Drive -> Firebase (solo Admin)
      if (body.action === 'pull_sheet') {
        if (session.role !== 'admin') {
          return res.status(403).json({ error: 'Solo Jeanette (Admin) puede importar desde la planilla general.' });
        }
        const sheetRows = await readPoliciesFromGoogleSheet();
        if (sheetRows.length === 0) {
          return res.status(200).json({ success: true, importedCount: 0 });
        }
        const existingSnap = await db.collection('crm_policies').limit(1000).get();
        const existingKeys = new Set(existingSnap.docs.map((d) => {
          const x = d.data();
          return `${String(x.asegurado || '').toLowerCase()}|${String(x.rut || '').toLowerCase()}|${String(x.polizaNueva || x.polizaAntigua || '').toLowerCase()}`;
        }));
        const nowIso = new Date().toISOString();
        const batch = db.batch();
        let added = 0;
        for (const r of sheetRows) {
          const key = `${r.asegurado.toLowerCase()}|${r.rut.toLowerCase()}|${(r.polizaNueva || r.polizaAntigua || '').toLowerCase()}`;
          if (existingKeys.has(key)) continue;
          existingKeys.add(key);
          const ref = db.collection('crm_policies').doc();
          batch.set(ref, {
            ...r,
            ownerId: session.uid,
            createdAt: nowIso,
            updatedAt: nowIso
          });
          added++;
          if (added >= 400) break;
        }
        if (added > 0) await batch.commit();
        return res.status(200).json({ success: true, importedCount: added, totalInSheet: sheetRows.length });
      }

      let owner = session;

      if (session.role === 'admin' && body.assignToUserId && body.assignToUserId !== session.uid) {
        const uSnap = await db.collection('crm_users').doc(String(body.assignToUserId)).get();
        if (!uSnap.exists || !uSnap.data().active) {
          return res.status(400).json({ error: 'Agente/ejecutiva asignada no válida.' });
        }
        owner = { uid: uSnap.id, name: uSnap.data().name };
      }

      const nowIso = new Date().toISOString();

      // Importación masiva desde planilla (array `rows`)
      if (Array.isArray(body.rows)) {
        const cleanRows = body.rows
          .slice(0, 400)
          .map((r) => normalizePolicyInput(r, owner))
          .filter((r) => r.asegurado.length > 0);

        if (cleanRows.length === 0) {
          return res.status(400).json({ error: 'No se encontraron filas válidas con ASEGURADO.' });
        }

        const batch = db.batch();
        for (const item of cleanRows) {
          const ref = db.collection('crm_policies').doc();
          batch.set(ref, {
            ...item,
            ownerId: owner.uid,
            createdAt: nowIso,
            updatedAt: nowIso
          });
        }
        await batch.commit();
        return res.status(201).json({ success: true, importedCount: cleanRows.length });
      }

      // Registro individual
      const item = normalizePolicyInput(body, owner);
      if (!item.asegurado || item.asegurado.length < 2) {
        return res.status(400).json({ error: 'El campo ASEGURADO es obligatorio.' });
      }

      const ref = db.collection('crm_policies').doc();
      const docData = {
        ...item,
        ownerId: owner.uid,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      await ref.set(docData);

      return res.status(201).json({ success: true, policy: { id: ref.id, ...docData } });
    }

    if (req.method === 'PATCH') {
      const body = parseBody(req);
      const policyId = String(body.policyId || '').trim();
      if (!policyId) return res.status(400).json({ error: 'policyId es obligatorio.' });

      const ref = db.collection('crm_policies').doc(policyId);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: 'Registro no encontrado.' });

      const existing = snap.data();
      if (session.role !== 'admin' && existing.ownerId !== session.uid) {
        return res.status(403).json({ error: 'No tienes permiso para modificar este registro.' });
      }

      if (body.action === 'delete') {
        await ref.delete();
        return res.status(200).json({ success: true });
      }

      const item = normalizePolicyInput(body, { name: existing.agente || session.name });
      await ref.update({
        ...item,
        updatedAt: new Date().toISOString()
      });
      const updated = await ref.get();
      return res.status(200).json({ success: true, policy: { id: updated.id, ...updated.data() } });
    }

    res.setHeader('Allow', ['GET', 'POST', 'PATCH']);
    return res.status(405).json({ error: 'Método no permitido.' });
  } catch (err) {
    console.error('[CRM Policies error]:', err);
    return res.status(500).json({ error: 'Error gestionando la base de datos de pólizas.' });
  }
};
