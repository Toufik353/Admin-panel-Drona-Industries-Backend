import { query } from '../db.js';

export const ORDER_STATUSES = ['placed', 'confirmed', 'dispatched', 'delivered', 'cancelled'];
export const PAYMENT_METHODS = ['upi', 'credit', 'bank', 'cod'];
export const PAYMENT_METHOD_LABELS = {
  upi: 'UPI',
  credit: 'Dealer credit',
  bank: 'Bank transfer',
  cod: 'Cash or cheque on delivery',
};
export const ORDER_STATUS_LABELS = {
  placed: 'Placed',
  confirmed: 'Confirmed',
  dispatched: 'Dispatched',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};
// Which statuses an order may move to from each status.
export const ORDER_TRANSITIONS = {
  placed: ['confirmed', 'cancelled'],
  confirmed: ['dispatched', 'cancelled'],
  dispatched: ['delivered'],
  delivered: [],
  cancelled: [],
};

const num = (v) => (v === null || v === undefined ? null : Number(v));
export const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
export const inr = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Price list cells are numbers, or text such as "4963 (35kg)"; returns the rupee amount or null. */
export function parsePrice(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== 'string') return null;
  const m = value.replace(/,/g, '').match(/^\s*(\d+(?:\.\d+)?)/);
  return m && Number(m[1]) > 0 ? Number(m[1]) : null;
}

export async function getSettings(db = { query }) {
  const { rows } = await db.query('SELECT gst_percent, credit_days FROM app_settings');
  return { gstPercent: Number(rows[0].gst_percent), creditDays: rows[0].credit_days };
}

export const serializeLevel = (l) => ({
  key: l.key,
  name: l.name,
  nameHi: l.name_hi,
  position: l.position,
  minPurchase: Number(l.min_purchase),
});

export async function loadLevels(db = { query }) {
  const { rows } = await db.query('SELECT * FROM dealer_levels ORDER BY position');
  return rows.map(serializeLevel);
}

/**
 * A dealer's purchases, level and credit position.
 * Purchases are the pre-tax value of every order that has not been cancelled.
 * Credit in use is the full value of unpaid, not-cancelled orders placed on dealer credit.
 */
export async function dealerStanding(dealerId, db = { query }) {
  const [levels, totals] = await Promise.all([
    loadLevels(db),
    db.query(
      `SELECT d.credit_limit,
              coalesce(sum(o.subtotal) FILTER (WHERE o.status <> 'cancelled'), 0) AS purchases,
              count(o.id) FILTER (WHERE o.status <> 'cancelled')::int AS order_count,
              coalesce(sum(o.total) FILTER (WHERE o.status <> 'cancelled' AND o.payment_method = 'credit'
                                              AND o.payment_status = 'due'), 0) AS credit_used,
              coalesce(sum(o.total) FILTER (WHERE o.status <> 'cancelled' AND o.payment_status = 'due'), 0) AS outstanding
         FROM dealers d LEFT JOIN orders o ON o.dealer_id = d.id
        WHERE d.id = $1 GROUP BY d.id`,
      [dealerId],
    ),
  ]);
  const t = totals.rows[0];
  const purchases = Number(t.purchases);
  const level = [...levels].reverse().find((l) => purchases >= l.minPurchase) ?? levels[0];
  const nextLevel = levels.find((l) => l.minPurchase > purchases) ?? null;
  const limit = Number(t.credit_limit);
  const used = Number(t.credit_used);
  return {
    purchases,
    orderCount: t.order_count,
    outstanding: Number(t.outstanding),
    level,
    nextLevel,
    amountToNextLevel: nextLevel ? round2(nextLevel.minPurchase - purchases) : null,
    credit: { limit, used, available: Math.max(0, round2(limit - used)) },
  };
}

export const serializeOrder = (o) => ({
  id: o.id,
  orderNo: o.order_no,
  status: o.status,
  priceListNumber: o.price_list_number,
  subtotal: num(o.subtotal),
  gstPercent: num(o.gst_percent),
  gstAmount: num(o.gst_amount),
  total: num(o.total),
  itemCount: o.item_count ?? undefined,
  quantity: o.quantity === undefined ? undefined : Number(o.quantity),
  payment: {
    method: o.payment_method,
    status: o.payment_status,
    dueOn: o.payment_due_on,
    paidAt: o.paid_at,
  },
  dispatchNote: o.dispatch_note,
  cancelReason: o.cancel_reason,
  placedAt: o.placed_at,
  confirmedAt: o.confirmed_at,
  dispatchedAt: o.dispatched_at,
  deliveredAt: o.delivered_at,
  cancelledAt: o.cancelled_at,
});

export const serializeOrderItem = (i) => ({
  id: i.id,
  priceItemId: i.price_item_id,
  code: i.code,
  name: i.name,
  sectionTitle: i.section_title,
  packSize: i.pack_size,
  quantity: i.quantity,
  unitPrice: num(i.unit_price),
  lineTotal: num(i.line_total),
});

export async function loadOrderItems(orderId, db = { query }) {
  const { rows } = await db.query('SELECT * FROM order_items WHERE order_id = $1 ORDER BY position', [orderId]);
  return rows.map(serializeOrderItem);
}

export const serializeBenefit = (b) => ({
  id: b.id,
  levelKey: b.level_key,
  kind: b.kind,
  title: b.title,
  description: b.description,
  titleHi: b.title_hi,
  descriptionHi: b.description_hi,
  isActive: b.is_active,
  position: b.position,
});
