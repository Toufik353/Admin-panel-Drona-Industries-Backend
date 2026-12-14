import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, notFound, parse } from '../lib/errors.js';
import {
  ORDER_STATUSES,
  ORDER_STATUS_LABELS,
  ORDER_TRANSITIONS,
  PAYMENT_METHODS,
  dealerStanding,
  inr,
  loadOrderItems,
  serializeOrder,
} from '../services/orders.js';

/** Orders placed from the dealer app: review, confirm, dispatch, deliver, and record payment. */
const router = Router();
const UUID_RE = /^[0-9a-f-]{36}$/i;

const LIST_SQL = `
  SELECT o.*, d.business_name, d.dealer_code, d.city, d.state,
         (SELECT count(*)::int FROM order_items i WHERE i.order_id = o.id) AS item_count,
         (SELECT coalesce(sum(quantity), 0) FROM order_items i WHERE i.order_id = o.id) AS quantity
    FROM orders o JOIN dealers d ON d.id = o.dealer_id`;

const withDealer = (o) => ({
  ...serializeOrder(o),
  dealer: { id: o.dealer_id, businessName: o.business_name, dealerCode: o.dealer_code, city: o.city, state: o.state },
});

/** Counts for the dashboard and the sidebar: what is waiting for an admin. */
router.get('/summary', async (req, res) => {
  const { rows } = await query(
    `SELECT count(*) FILTER (WHERE status = 'placed')::int AS to_confirm,
            count(*) FILTER (WHERE status = 'confirmed')::int AS to_dispatch,
            count(*) FILTER (WHERE status = 'dispatched')::int AS in_transit,
            count(*) FILTER (WHERE status <> 'cancelled' AND payment_status = 'due')::int AS payments_due,
            coalesce(sum(total) FILTER (WHERE status <> 'cancelled' AND payment_status = 'due'), 0) AS amount_due,
            count(*) FILTER (WHERE status <> 'cancelled' AND payment_status = 'due'
                               AND payment_due_on < current_date)::int AS payments_overdue,
            coalesce(sum(subtotal) FILTER (WHERE status <> 'cancelled'
                               AND placed_at >= date_trunc('month', now())), 0) AS sales_this_month,
            count(*) FILTER (WHERE status <> 'cancelled' AND placed_at >= date_trunc('month', now()))::int AS orders_this_month,
            (SELECT count(*)::int FROM benefit_requests WHERE status = 'requested') AS benefit_requests
       FROM orders`,
  );
  const r = rows[0];
  res.json({
    toConfirm: r.to_confirm, toDispatch: r.to_dispatch, inTransit: r.in_transit,
    paymentsDue: r.payments_due, amountDue: Number(r.amount_due), paymentsOverdue: r.payments_overdue,
    salesThisMonth: Number(r.sales_this_month), ordersThisMonth: r.orders_this_month,
    benefitRequests: r.benefit_requests,
  });
});

router.get('/', async (req, res) => {
  const q = parse(
    z.object({
      q: z.string().trim().max(100).optional(),
      status: z.enum(ORDER_STATUSES).optional(),
      payment: z.enum(['due', 'paid', 'overdue']).optional(),
      method: z.enum(PAYMENT_METHODS).optional(),
      dealerId: z.string().uuid().optional(),
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(20),
    }),
    req.query,
  );
  const where = [];
  const params = [];
  const add = (sql, value) => {
    params.push(value);
    where.push(sql.replace('?', `$${params.length}`));
  };
  // Tabs count every status, so the status filter is applied after counting.
  if (q.q) add(`(o.order_no ILIKE ? OR d.business_name ILIKE $${params.length + 1} OR d.dealer_code ILIKE $${params.length + 1})`, `%${q.q}%`);
  if (q.payment === 'overdue') where.push(`o.payment_status = 'due' AND o.payment_due_on < current_date AND o.status <> 'cancelled'`);
  else if (q.payment) add('o.payment_status = ?', q.payment);
  if (q.method) add('o.payment_method = ?', q.method);
  if (q.dealerId) add('o.dealer_id = ?', q.dealerId);
  const base = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const counts = await query(
    `SELECT o.status, count(*)::int AS n FROM orders o JOIN dealers d ON d.id = o.dealer_id ${base} GROUP BY o.status`,
    params,
  );
  const listParams = [...params];
  let listWhere = base;
  if (q.status) {
    listParams.push(q.status);
    listWhere = `${base ? `${base} AND` : 'WHERE'} o.status = $${listParams.length}`;
  }
  listParams.push(q.pageSize, (q.page - 1) * q.pageSize);
  const { rows } = await query(
    `${LIST_SQL} ${listWhere} ORDER BY o.placed_at DESC LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams,
  );
  const byStatus = Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0]));
  for (const c of counts.rows) byStatus[c.status] = c.n;
  const all = Object.values(byStatus).reduce((a, b) => a + b, 0);
  res.json({
    items: rows.map(withDealer),
    total: q.status ? byStatus[q.status] : all,
    page: q.page,
    pageSize: q.pageSize,
    counts: { all, ...byStatus },
  });
});

/** Level, purchases and credit for one dealer (shown on the dealer profile). */
router.get('/standing/:dealerId', async (req, res) => {
  if (!UUID_RE.test(req.params.dealerId)) throw notFound('Dealer not found.');
  const { rows } = await query('SELECT 1 FROM dealers WHERE id = $1', [req.params.dealerId]);
  if (!rows[0]) throw notFound('Dealer not found.');
  res.json(await dealerStanding(req.params.dealerId));
});

router.put('/credit-limit/:dealerId', async (req, res) => {
  if (!UUID_RE.test(req.params.dealerId)) throw notFound('Dealer not found.');
  const body = parse(
    z.object({
      creditLimit: z.number({ error: 'Enter an amount.' }).min(0, 'Enter zero or more.').max(100000000, 'That amount is too large.'),
    }),
    req.body,
  );
  await withTransaction(async (db) => {
    const { rows } = await db.query('SELECT id, business_name, credit_limit FROM dealers WHERE id = $1 FOR UPDATE', [
      req.params.dealerId,
    ]);
    if (!rows[0]) throw notFound('Dealer not found.');
    const before = Number(rows[0].credit_limit);
    if (before === body.creditLimit) return;
    await db.query('UPDATE dealers SET credit_limit = $2, updated_at = now() WHERE id = $1', [rows[0].id, body.creditLimit]);
    await audit(db, {
      req, action: 'dealer.credit_limit_changed', dealerId: rows[0].id,
      summary: `Credit limit for ${rows[0].business_name} changed from ${inr(before)} to ${inr(body.creditLimit)}`,
      changes: { 'Credit limit': { from: before, to: body.creditLimit } },
    });
  });
  res.json(await dealerStanding(req.params.dealerId));
});

async function loadOrder(id, db = { query }) {
  if (!UUID_RE.test(id)) throw notFound('Order not found.');
  const { rows } = await db.query(`${LIST_SQL} WHERE o.id = $1`, [id]);
  if (!rows[0]) throw notFound('Order not found.');
  return rows[0];
}

router.get('/:id', async (req, res) => {
  const order = await loadOrder(req.params.id);
  const [items, standing, contact] = await Promise.all([
    loadOrderItems(order.id),
    dealerStanding(order.dealer_id),
    query('SELECT full_name, mobile, email, address, pin_code, gst_number FROM dealers WHERE id = $1', [order.dealer_id]),
  ]);
  const c = contact.rows[0];
  res.json({
    order: {
      ...withDealer(order),
      paymentNote: order.payment_note,
      items,
      allowedStatuses: ORDER_TRANSITIONS[order.status],
    },
    dealer: {
      fullName: c.full_name, mobile: c.mobile, email: c.email, address: c.address, pinCode: c.pin_code,
      gstNumber: c.gst_number, level: standing.level, purchases: standing.purchases, credit: standing.credit,
    },
  });
});

const STAMP = { confirmed: 'confirmed_at', dispatched: 'dispatched_at', delivered: 'delivered_at', cancelled: 'cancelled_at' };

router.post('/:id/status', async (req, res) => {
  const body = parse(
    z.object({
      status: z.enum(['confirmed', 'dispatched', 'delivered', 'cancelled']),
      note: z.string().trim().max(500).optional(),
    }),
    req.body,
  );
  if (body.status === 'cancelled' && !body.note) {
    throw badRequest('Give a reason for cancelling.', { note: 'Give a reason for cancelling.' });
  }
  await withTransaction(async (db) => {
    if (!UUID_RE.test(req.params.id)) throw notFound('Order not found.');
    const { rows } = await db.query(
      `SELECT o.*, d.business_name FROM orders o JOIN dealers d ON d.id = o.dealer_id WHERE o.id = $1 FOR UPDATE OF o`,
      [req.params.id],
    );
    const order = rows[0];
    if (!order) throw notFound('Order not found.');
    if (!ORDER_TRANSITIONS[order.status].includes(body.status)) {
      throw conflict(`An order that is ${ORDER_STATUS_LABELS[order.status].toLowerCase()} cannot be marked ${ORDER_STATUS_LABELS[body.status].toLowerCase()}.`);
    }
    if (body.status === 'cancelled' && order.payment_status === 'paid') {
      throw conflict('This order is marked as paid. Mark the payment as due before cancelling it.');
    }
    await db.query(
      `UPDATE orders SET status = $2, ${STAMP[body.status]} = now(), updated_at = now(),
              dispatch_note = CASE WHEN $2 = 'dispatched' THEN $3 ELSE dispatch_note END,
              cancel_reason = CASE WHEN $2 = 'cancelled' THEN $3 ELSE cancel_reason END
        WHERE id = $1`,
      [order.id, body.status, body.note || null],
    );
    await audit(db, {
      req, action: `order.${body.status}`, dealerId: order.dealer_id,
      summary: `Order ${order.order_no} (${order.business_name}) marked ${ORDER_STATUS_LABELS[body.status].toLowerCase()}`,
      changes: {
        Status: { from: ORDER_STATUS_LABELS[order.status], to: ORDER_STATUS_LABELS[body.status] },
        ...(body.note ? { [body.status === 'cancelled' ? 'Reason' : 'Note']: body.note } : {}),
      },
    });
  });
  res.json({ ok: true });
});

/** Records that money was received (or reverses that). Nothing is charged or transferred here. */
router.post('/:id/payment', async (req, res) => {
  const body = parse(
    z.object({ status: z.enum(['paid', 'due']), note: z.string().trim().max(500).optional() }),
    req.body,
  );
  await withTransaction(async (db) => {
    if (!UUID_RE.test(req.params.id)) throw notFound('Order not found.');
    const { rows } = await db.query(
      `SELECT o.*, d.business_name FROM orders o JOIN dealers d ON d.id = o.dealer_id WHERE o.id = $1 FOR UPDATE OF o`,
      [req.params.id],
    );
    const order = rows[0];
    if (!order) throw notFound('Order not found.');
    if (order.status === 'cancelled') throw conflict('This order was cancelled.');
    if (order.payment_status === body.status) return;
    await db.query(
      `UPDATE orders SET payment_status = $2, paid_at = CASE WHEN $2 = 'paid' THEN now() ELSE NULL END,
              payment_note = $3, updated_at = now() WHERE id = $1`,
      [order.id, body.status, body.note || null],
    );
    await audit(db, {
      req, action: body.status === 'paid' ? 'order.payment_recorded' : 'order.payment_reopened', dealerId: order.dealer_id,
      summary:
        body.status === 'paid'
          ? `Payment of ${inr(order.total)} recorded for order ${order.order_no} (${order.business_name})`
          : `Payment for order ${order.order_no} (${order.business_name}) marked as due again`,
      changes: body.note ? { Note: body.note } : null,
    });
  });
  res.json({ ok: true });
});

export default router;
