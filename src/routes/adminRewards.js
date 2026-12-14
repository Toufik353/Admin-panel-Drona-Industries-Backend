import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, notFound, parse } from '../lib/errors.js';
import { requireRole } from '../middleware/auth.js';
import { getSettings, inr, loadLevels, serializeBenefit } from '../services/orders.js';

/** Dealer levels, the benefits each level unlocks, and the requests dealers make for them. */
const router = Router();
const UUID_RE = /^[0-9a-f-]{36}$/i;
const ownerOnly = requireRole('owner');
const optional = (max) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? null : v), z.string().trim().max(max).nullable().optional());

// ---- levels ------------------------------------------------------------------------------------
router.get('/levels', async (req, res) => {
  const [levels, counts] = await Promise.all([
    loadLevels(),
    // How many dealers currently sit at each level.
    query(
      `WITH p AS (
         SELECT d.id, coalesce(sum(o.subtotal) FILTER (WHERE o.status <> 'cancelled'), 0) AS purchases
           FROM dealers d LEFT JOIN orders o ON o.dealer_id = d.id GROUP BY d.id)
       SELECT (SELECT l.key FROM dealer_levels l WHERE l.min_purchase <= p.purchases
                ORDER BY l.min_purchase DESC LIMIT 1) AS key, count(*)::int AS n
         FROM p GROUP BY 1`,
    ),
  ]);
  const n = new Map(counts.rows.map((r) => [r.key, r.n]));
  res.json({ levels: levels.map((l) => ({ ...l, dealerCount: n.get(l.key) ?? 0 })) });
});

router.put('/levels', ownerOnly, async (req, res) => {
  const body = parse(
    z.object({
      levels: z
        .array(z.object({ key: z.string(), minPurchase: z.number({ error: 'Enter an amount.' }).min(0).max(1e10) }))
        .min(1),
    }),
    req.body,
  );
  const current = await loadLevels();
  const next = current.map((l) => ({ ...l, minPurchase: body.levels.find((b) => b.key === l.key)?.minPurchase ?? l.minPurchase }));
  if (next[0].minPurchase !== 0) throw badRequest(`${next[0].name} is the starting level, so its limit must be 0.`);
  for (let i = 1; i < next.length; i += 1) {
    if (next[i].minPurchase <= next[i - 1].minPurchase) {
      throw badRequest(`${next[i].name} must need more purchases than ${next[i - 1].name}.`);
    }
  }
  const changes = {};
  await withTransaction(async (db) => {
    for (const l of next) {
      const before = current.find((c) => c.key === l.key).minPurchase;
      if (before === l.minPurchase) continue;
      await db.query('UPDATE dealer_levels SET min_purchase = $2 WHERE key = $1', [l.key, l.minPurchase]);
      changes[l.name] = { from: inr(before), to: inr(l.minPurchase) };
    }
    if (Object.keys(changes).length) {
      await audit(db, { req, action: 'levels.updated', summary: 'Changed the purchase limits for dealer levels', changes });
    }
  });
  res.json({ levels: await loadLevels() });
});

// ---- benefits catalogue ------------------------------------------------------------------------
const benefitSchema = z.object({
  levelKey: z.string().min(1, 'Choose a level.'),
  kind: z.enum(['gift', 'trip', 'voucher'], { error: 'Choose a type.' }),
  title: z.string().trim().min(2, 'Enter a name.').max(120),
  description: optional(300),
  titleHi: optional(120),
  descriptionHi: optional(300),
  isActive: z.boolean().default(true),
});

router.get('/benefits', async (req, res) => {
  const { rows } = await query(
    `SELECT b.*, (SELECT count(*)::int FROM benefit_requests r WHERE r.benefit_id = b.id) AS request_count
       FROM benefits b JOIN dealer_levels l ON l.key = b.level_key ORDER BY l.position, b.position, b.created_at`,
  );
  res.json({ items: rows.map((b) => ({ ...serializeBenefit(b), requestCount: b.request_count })) });
});

async function checkLevel(key) {
  const { rows } = await query('SELECT 1 FROM dealer_levels WHERE key = $1', [key]);
  if (!rows[0]) throw badRequest('Choose a level.', { levelKey: 'Choose a level.' });
}

router.post('/benefits', async (req, res) => {
  const body = parse(benefitSchema, req.body);
  await checkLevel(body.levelKey);
  const benefit = await withTransaction(async (db) => {
    const { rows } = await db.query(
      `INSERT INTO benefits (level_key, kind, title, description, title_hi, description_hi, is_active, position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, (SELECT coalesce(max(position), 0) + 1 FROM benefits)) RETURNING *`,
      [body.levelKey, body.kind, body.title, body.description ?? null, body.titleHi ?? null, body.descriptionHi ?? null, body.isActive],
    );
    await audit(db, { req, action: 'benefit.created', summary: `Added benefit "${body.title}"` });
    return rows[0];
  });
  res.status(201).json({ benefit: serializeBenefit(benefit) });
});

router.put('/benefits/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) throw notFound('Benefit not found.');
  const body = parse(benefitSchema, req.body);
  await checkLevel(body.levelKey);
  const benefit = await withTransaction(async (db) => {
    const { rows } = await db.query(
      `UPDATE benefits SET level_key = $2, kind = $3, title = $4, description = $5, title_hi = $6,
              description_hi = $7, is_active = $8, updated_at = now() WHERE id = $1 RETURNING *`,
      [req.params.id, body.levelKey, body.kind, body.title, body.description ?? null, body.titleHi ?? null,
        body.descriptionHi ?? null, body.isActive],
    );
    if (!rows[0]) throw notFound('Benefit not found.');
    await audit(db, { req, action: 'benefit.updated', summary: `Changed benefit "${body.title}"` });
    return rows[0];
  });
  res.json({ benefit: serializeBenefit(benefit) });
});

router.delete('/benefits/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) throw notFound('Benefit not found.');
  await withTransaction(async (db) => {
    const { rows } = await db.query('SELECT title FROM benefits WHERE id = $1', [req.params.id]);
    if (!rows[0]) throw notFound('Benefit not found.');
    const used = await db.query('SELECT 1 FROM benefit_requests WHERE benefit_id = $1 LIMIT 1', [req.params.id]);
    if (used.rows[0]) throw conflict('Dealers have requested this benefit, so it cannot be removed. Hide it instead.');
    await db.query('DELETE FROM benefits WHERE id = $1', [req.params.id]);
    await audit(db, { req, action: 'benefit.deleted', summary: `Removed benefit "${rows[0].title}"` });
  });
  res.status(204).end();
});

// ---- requests from dealers -----------------------------------------------------------------------
const REQUEST_SQL = `
  SELECT r.*, b.title, b.kind, b.level_key, d.business_name, d.dealer_code, d.mobile, d.city, a.name AS handled_by_name
    FROM benefit_requests r
    JOIN benefits b ON b.id = r.benefit_id
    JOIN dealers d ON d.id = r.dealer_id
    LEFT JOIN admin_users a ON a.id = r.handled_by`;
const serializeRequest = (r) => ({
  id: r.id, status: r.status, note: r.note, requestedAt: r.requested_at, decidedAt: r.decided_at,
  deliveredAt: r.delivered_at, handledByName: r.handled_by_name,
  benefit: { id: r.benefit_id, title: r.title, kind: r.kind, levelKey: r.level_key },
  dealer: { id: r.dealer_id, businessName: r.business_name, dealerCode: r.dealer_code, mobile: r.mobile, city: r.city },
});

router.get('/requests', async (req, res) => {
  const q = parse(
    z.object({
      status: z.enum(['requested', 'approved', 'delivered', 'rejected']).optional(),
      dealerId: z.string().uuid().optional(),
    }),
    req.query,
  );
  const where = [];
  const params = [];
  if (q.status) { params.push(q.status); where.push(`r.status = $${params.length}`); }
  if (q.dealerId) { params.push(q.dealerId); where.push(`r.dealer_id = $${params.length}`); }
  const [list, counts] = await Promise.all([
    query(`${REQUEST_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.requested_at DESC LIMIT 300`, params),
    query('SELECT status, count(*)::int AS n FROM benefit_requests GROUP BY status'),
  ]);
  const byStatus = { requested: 0, approved: 0, delivered: 0, rejected: 0 };
  for (const c of counts.rows) byStatus[c.status] = c.n;
  res.json({ items: list.rows.map(serializeRequest), counts: byStatus });
});

const REQUEST_TRANSITIONS = { requested: ['approved', 'rejected'], approved: ['delivered', 'rejected'], delivered: [], rejected: [] };

router.post('/requests/:id/status', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) throw notFound('Request not found.');
  const body = parse(
    z.object({ status: z.enum(['approved', 'rejected', 'delivered']), note: z.string().trim().max(500).optional() }),
    req.body,
  );
  if (body.status === 'rejected' && !body.note) throw badRequest('Give a reason for rejecting.', { note: 'Give a reason for rejecting.' });
  await withTransaction(async (db) => {
    const { rows } = await db.query(`${REQUEST_SQL} WHERE r.id = $1 FOR UPDATE OF r`, [req.params.id]);
    const r = rows[0];
    if (!r) throw notFound('Request not found.');
    if (!REQUEST_TRANSITIONS[r.status].includes(body.status)) throw conflict(`This request is already ${r.status}.`);
    await db.query(
      `UPDATE benefit_requests SET status = $2, note = coalesce($3, note), handled_by = $4,
              decided_at = CASE WHEN $2 IN ('approved', 'rejected') THEN now() ELSE decided_at END,
              delivered_at = CASE WHEN $2 = 'delivered' THEN now() ELSE delivered_at END
        WHERE id = $1`,
      [r.id, body.status, body.note || null, req.admin.id],
    );
    await audit(db, {
      req, action: `benefit.${body.status}`, dealerId: r.dealer_id,
      summary: `"${r.title}" for ${r.business_name} marked ${body.status}`,
      changes: body.note ? { Note: body.note } : null,
    });
  });
  res.json({ ok: true });
});

// ---- company-wide order settings ---------------------------------------------------------------
router.get('/settings', async (req, res) => res.json(await getSettings()));

router.put('/settings', ownerOnly, async (req, res) => {
  const body = parse(
    z.object({
      gstPercent: z.number({ error: 'Enter a percentage.' }).min(0).max(50),
      creditDays: z.number({ error: 'Enter a number of days.' }).int().min(1).max(365),
    }),
    req.body,
  );
  const before = await getSettings();
  await withTransaction(async (db) => {
    await db.query('UPDATE app_settings SET gst_percent = $1, credit_days = $2, updated_at = now(), updated_by = $3', [
      body.gstPercent, body.creditDays, req.admin.id,
    ]);
    const changes = {};
    if (before.gstPercent !== body.gstPercent) changes['GST %'] = { from: before.gstPercent, to: body.gstPercent };
    if (before.creditDays !== body.creditDays) changes['Credit days'] = { from: before.creditDays, to: body.creditDays };
    if (Object.keys(changes).length) await audit(db, { req, action: 'settings.updated', summary: 'Changed order settings', changes });
  });
  res.json(await getSettings());
});

export default router;
