import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db.js';
import { audit } from '../lib/audit.js';
import { HttpError, conflict, notFound, parse } from '../lib/errors.js';
import { requireDealer, requirePasswordChanged } from '../middleware/auth.js';
import { serializeDealerSelf } from '../services/dealers.js';
import {
  PAYMENT_METHODS,
  dealerStanding,
  getSettings,
  inr,
  loadOrderItems,
  parsePrice,
  round2,
  serializeBenefit,
  serializeOrder,
} from '../services/orders.js';
import { CURRENT_PRICE_LIST_SQL } from '../services/priceLists.js';

/**
 * Ordering, levels and benefits for the Dealer Mobile App. Every route acts on the
 * signed-in dealer only; prices and totals are always worked out on the server.
 */
const router = Router();
router.use(requireDealer, requirePasswordChanged);

const UUID_RE = /^[0-9a-f-]{36}$/i;
const actor = (d) => ({
  actorType: 'dealer',
  actorId: d.id,
  actorLabel: `${d.business_name} (${d.dealer_code})`,
  dealerId: d.id,
});

const ORDER_LIST_SQL = `
  SELECT o.*, (SELECT count(*)::int FROM order_items i WHERE i.order_id = o.id) AS item_count,
         (SELECT coalesce(sum(quantity), 0) FROM order_items i WHERE i.order_id = o.id) AS quantity
    FROM orders o`;

// ---- level, benefits and credit ----------------------------------------------------------------
router.get('/rewards', async (req, res) => {
  const [standing, benefits, requests, levels] = await Promise.all([
    dealerStanding(req.dealer.id),
    query('SELECT * FROM benefits WHERE is_active ORDER BY position, created_at'),
    query(
      `SELECT DISTINCT ON (benefit_id) benefit_id, status, requested_at FROM benefit_requests
        WHERE dealer_id = $1 ORDER BY benefit_id, requested_at DESC`,
      [req.dealer.id],
    ),
    query('SELECT key, position FROM dealer_levels'),
  ]);
  const rank = new Map(levels.rows.map((l) => [l.key, l.position]));
  const latest = new Map(requests.rows.map((r) => [r.benefit_id, r]));
  res.json({
    ...standing,
    benefits: benefits.rows.map((b) => ({
      ...serializeBenefit(b),
      unlocked: rank.get(b.level_key) <= standing.level.position,
      request: latest.has(b.id)
        ? { status: latest.get(b.id).status, requestedAt: latest.get(b.id).requested_at }
        : null,
    })),
  });
});

router.post('/benefits/:id/request', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) throw notFound('Benefit not found.');
  const { rows } = await query(
    `SELECT b.*, l.position AS level_position, l.name AS level_name
       FROM benefits b JOIN dealer_levels l ON l.key = b.level_key WHERE b.id = $1 AND b.is_active`,
    [req.params.id],
  );
  const benefit = rows[0];
  if (!benefit) throw notFound('Benefit not found.');
  const standing = await dealerStanding(req.dealer.id);
  if (benefit.level_position > standing.level.position) {
    throw new HttpError(403, `This benefit unlocks at ${benefit.level_name}.`, { code: 'benefit_locked' });
  }
  let request;
  try {
    ({ rows: [request] } = await query(
      'INSERT INTO benefit_requests (dealer_id, benefit_id) VALUES ($1, $2) RETURNING id, status, requested_at',
      [req.dealer.id, benefit.id],
    ));
  } catch (err) {
    if (err.code === '23505') throw conflict('You have already requested this benefit.');
    throw err;
  }
  await audit(null, {
    req, ...actor(req.dealer), action: 'benefit.requested',
    summary: `${req.dealer.business_name} requested "${benefit.title}"`,
  });
  res.status(201).json({ request: { id: request.id, status: request.status, requestedAt: request.requested_at } });
});

// ---- orders ------------------------------------------------------------------------------------
router.get('/orders', async (req, res) => {
  const { rows } = await query(`${ORDER_LIST_SQL} WHERE o.dealer_id = $1 ORDER BY o.placed_at DESC LIMIT 200`, [
    req.dealer.id,
  ]);
  res.json({ items: rows.map(serializeOrder) });
});

router.get('/orders/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) throw notFound('Order not found.');
  const { rows } = await query('SELECT * FROM orders WHERE id = $1 AND dealer_id = $2', [req.params.id, req.dealer.id]);
  if (!rows[0]) throw notFound('Order not found.');
  res.json({ order: { ...serializeOrder(rows[0]), items: await loadOrderItems(rows[0].id) } });
});

const orderSchema = z.object({
  items: z
    .array(
      z.object({
        itemId: z.string().uuid('Unknown product.'),
        packSize: z.string().trim().min(1).max(60),
        quantity: z.number({ error: 'Enter a quantity.' }).int().min(1, 'Quantity must be at least 1.').max(9999),
      }),
    )
    .min(1, 'Add at least one item.')
    .max(100, 'An order can have at most 100 lines.'),
  paymentMethod: z.enum(PAYMENT_METHODS, { error: 'Choose how you will pay.' }),
});

router.post('/orders', async (req, res) => {
  const body = parse(orderSchema, req.body);

  // The same product and pack entered twice becomes one line.
  const wanted = new Map();
  for (const line of body.items) {
    const key = `${line.itemId}|${line.packSize}`;
    wanted.set(key, { ...line, quantity: (wanted.get(key)?.quantity ?? 0) + line.quantity });
  }

  const result = await withTransaction(async (db) => {
    // Serialises this dealer's orders so two at once cannot both spend the same credit.
    await db.query('SELECT id FROM dealers WHERE id = $1 FOR UPDATE', [req.dealer.id]);

    const { rows: current } = await db.query(
      `SELECT id, list_number FROM price_lists WHERE id = (${CURRENT_PRICE_LIST_SQL})`,
    );
    if (!current[0]) throw new HttpError(409, 'No price list is available right now.', { code: 'no_price_list' });

    const ids = [...new Set(body.items.map((l) => l.itemId))];
    const { rows: products } = await db.query(
      `SELECT i.id, i.name, i.prices, s.title AS section_title,
              lpad((s.position + 1)::text, 2, '0') || coalesce(i.code, '') AS code
         FROM price_items i JOIN price_sections s ON s.id = i.section_id
        WHERE s.price_list_id = $1 AND i.kind = 'item' AND i.id = ANY($2::uuid[])`,
      [current[0].id, ids],
    );
    const byId = new Map(products.map((p) => [p.id, p]));

    const lines = [];
    for (const line of wanted.values()) {
      const product = byId.get(line.itemId);
      const unitPrice = product ? parsePrice(product.prices[line.packSize]) : null;
      if (!product || unitPrice === null) {
        // The app is probably showing an older price list.
        throw new HttpError(409, 'Some items are no longer on the current price list. Please refresh and try again.', {
          code: 'price_list_changed',
        });
      }
      lines.push({ ...line, product, unitPrice, lineTotal: round2(unitPrice * line.quantity) });
    }

    const settings = await getSettings(db);
    const subtotal = round2(lines.reduce((sum, l) => sum + l.lineTotal, 0));
    const gstAmount = round2((subtotal * settings.gstPercent) / 100);
    const total = round2(subtotal + gstAmount);

    const before = await dealerStanding(req.dealer.id, db);
    if (body.paymentMethod === 'credit' && total > before.credit.available) {
      throw new HttpError(409, 'Not enough credit for this order.', { code: 'insufficient_credit' });
    }

    const dueDays = body.paymentMethod === 'credit' ? settings.creditDays : body.paymentMethod === 'bank' ? 3 : null;
    const { rows: [order] } = await db.query(
      `INSERT INTO orders (dealer_id, price_list_id, price_list_number, subtotal, gst_percent, gst_amount, total,
                           payment_method, payment_due_on)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $9::int IS NULL THEN NULL ELSE current_date + $9::int END)
       RETURNING *`,
      [req.dealer.id, current[0].id, current[0].list_number, subtotal, settings.gstPercent, gstAmount, total,
        body.paymentMethod, dueDays],
    );
    let position = 0;
    for (const l of lines) {
      position += 1;
      await db.query(
        `INSERT INTO order_items (order_id, position, price_item_id, code, name, section_title, pack_size,
                                  quantity, unit_price, line_total)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [order.id, position, l.product.id, l.product.code, l.product.name, l.product.section_title, l.packSize,
          l.quantity, l.unitPrice, l.lineTotal],
      );
    }
    await audit(db, {
      req, ...actor(req.dealer), action: 'order.placed',
      summary: `${req.dealer.business_name} placed order ${order.order_no} for ${inr(total)}`,
      changes: { Lines: lines.length, 'Pre-tax value': subtotal, Total: total, Payment: body.paymentMethod },
    });
    const after = await dealerStanding(req.dealer.id, db);
    return { order, before, after };
  });

  res.status(201).json({
    order: { ...serializeOrder(result.order), items: await loadOrderItems(result.order.id) },
    level: result.after.level,
    levelChanged: result.after.level.key !== result.before.level.key,
    credit: result.after.credit,
  });
});

// ---- shop details the dealer may change themselves -----------------------------------------------
const profileSchema = z
  .object({
    businessName: z.string().trim().min(2, 'Shop name is required.').max(160),
    fullName: z.string().trim().min(2, 'Owner name is required.').max(120),
    mobile: z.string().trim().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit mobile number.'),
    gstNumber: z.preprocess(
      (v) => (typeof v === 'string' ? v.trim().toUpperCase() || null : v),
      z.string().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/, 'Enter a valid 15-character GSTIN.').nullable(),
    ),
    address: z.string().trim().min(5, 'Address is required.').max(300),
  })
  .partial();
const PROFILE_COLUMNS = {
  businessName: ['business_name', 'Business name'],
  fullName: ['full_name', 'Dealer name'],
  mobile: ['mobile', 'Mobile number'],
  gstNumber: ['gst_number', 'GST number'],
  address: ['address', 'Address'],
};

router.patch('/me', async (req, res) => {
  const body = parse(profileSchema, req.body);
  const sets = [];
  const values = [];
  const changes = {};
  for (const [field, [column, label]] of Object.entries(PROFILE_COLUMNS)) {
    if (body[field] === undefined || body[field] === req.dealer[column]) continue;
    values.push(body[field]);
    sets.push(`${column} = $${values.length}`);
    changes[label] = { from: req.dealer[column], to: body[field] };
  }
  if (!sets.length) return res.json({ dealer: serializeDealerSelf(req.dealer) });

  values.push(req.dealer.id);
  const dealer = await withTransaction(async (db) => {
    const { rows } = await db.query(
      `UPDATE dealers SET ${sets.join(', ')}, updated_at = now() WHERE id = $${values.length} RETURNING *`,
      values,
    );
    await audit(db, {
      req, ...actor(req.dealer), action: 'dealer.profile_updated',
      summary: `${rows[0].business_name} updated their shop details from the app`,
      changes,
    });
    return rows[0];
  });
  res.json({ dealer: serializeDealerSelf(dealer) });
});

export default router;
