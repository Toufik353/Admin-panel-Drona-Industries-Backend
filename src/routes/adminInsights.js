import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { AUDIT_ACTIONS } from '../lib/audit.js';
import { parse } from '../lib/errors.js';
import { DEALER_STATUSES, serializeDealer } from '../services/dealers.js';

const router = Router();

const serializeAudit = (r) => ({
  id: r.id,
  actorType: r.actor_type,
  actorLabel: r.actor_label,
  action: r.action,
  actionLabel: AUDIT_ACTIONS[r.action] || r.action,
  summary: r.summary,
  changes: r.changes,
  ip: r.ip,
  dealerId: r.dealer_id,
  dealerCode: r.dealer_code ?? null,
  dealerName: r.business_name ?? null,
  createdAt: r.created_at,
});

const statusCounts = async () => {
  const { rows } = await query('SELECT status, count(*)::int AS n FROM dealers GROUP BY status');
  const counts = Object.fromEntries(DEALER_STATUSES.map((s) => [s, 0]));
  for (const r of rows) counts[r.status] = r.n;
  return { ...counts, total: Object.values(counts).reduce((a, b) => a + b, 0) };
};

const monthlyRegistrations = (months) =>
  query(
    `SELECT to_char(m, 'YYYY-MM') AS month, count(d.id)::int AS count
       FROM generate_series(date_trunc('month', now()) - ($1::int - 1) * interval '1 month',
                            date_trunc('month', now()), interval '1 month') AS m
       LEFT JOIN dealers d ON date_trunc('month', d.created_at) = m
      GROUP BY m ORDER BY m`,
    [months],
  );

// ---- dashboard -------------------------------------------------------------------
router.get('/dashboard', async (req, res) => {
  const [counts, trend, recent, logins, engagement, activity, newThisMonth] = await Promise.all([
    statusCounts(),
    monthlyRegistrations(12),
    query(
      `SELECT d.*, a.name AS assigned_admin_name FROM dealers d
         LEFT JOIN admin_users a ON a.id = d.assigned_admin_id
        ORDER BY d.created_at DESC LIMIT 6`,
    ),
    query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, count(l.id)::int AS logins, count(DISTINCT l.dealer_id)::int AS dealers
         FROM generate_series(current_date - 13, current_date, interval '1 day') AS day
         LEFT JOIN audit_logs l ON l.action = 'dealer.login' AND l.created_at::date = day::date
        GROUP BY day ORDER BY day`,
    ),
    query(
      `SELECT count(*) FILTER (WHERE last_login_at >= now() - interval '7 days')::int AS active_7d,
              count(*) FILTER (WHERE last_login_at >= now() - interval '30 days')::int AS active_30d,
              count(*) FILTER (WHERE status = 'active' AND last_login_at IS NULL)::int AS never_signed_in
         FROM dealers`,
    ),
    query(
      `SELECT l.*, d.dealer_code, d.business_name FROM audit_logs l
         LEFT JOIN dealers d ON d.id = l.dealer_id
        ORDER BY l.created_at DESC, l.id DESC LIMIT 8`,
    ),
    query(`SELECT count(*)::int AS n FROM dealers WHERE created_at >= date_trunc('month', now())`),
  ]);
  res.json({
    counts,
    newThisMonth: newThisMonth.rows[0].n,
    registrationTrend: trend.rows,
    recentDealers: recent.rows.map(serializeDealer),
    loginActivity: logins.rows,
    engagement: {
      activeLast7Days: engagement.rows[0].active_7d,
      activeLast30Days: engagement.rows[0].active_30d,
      neverSignedIn: engagement.rows[0].never_signed_in,
    },
    recentActivity: activity.rows.map(serializeAudit),
  });
});

// ---- reports ------------------------------------------------------------------------
router.get('/reports', async (req, res) => {
  const { months } = parse(z.object({ months: z.coerce.number().int().min(3).max(36).default(12) }), req.query);
  const [counts, trend, byState, byCity, byType, byAdmin, onboarding] = await Promise.all([
    statusCounts(),
    monthlyRegistrations(months),
    query(
      `SELECT state AS label, count(*)::int AS total, count(*) FILTER (WHERE status = 'active')::int AS active
         FROM dealers GROUP BY state ORDER BY total DESC, state`,
    ),
    query(
      `SELECT min(city) AS label, min(state) AS state, count(*)::int AS total
         FROM dealers GROUP BY lower(city) ORDER BY total DESC, label LIMIT 10`,
    ),
    query('SELECT business_type AS label, count(*)::int AS total FROM dealers GROUP BY business_type ORDER BY total DESC'),
    query(
      `SELECT coalesce(a.name, 'Unassigned') AS label, count(*)::int AS total
         FROM dealers d LEFT JOIN admin_users a ON a.id = d.assigned_admin_id
        GROUP BY a.name ORDER BY total DESC`,
    ),
    query(
      `SELECT count(*) FILTER (WHERE activated_at IS NOT NULL)::int AS activated,
              count(*) FILTER (WHERE activated_at IS NULL AND status = 'pending')::int AS awaiting,
              round(avg(extract(epoch FROM activated_at - created_at) / 3600)
                    FILTER (WHERE activated_at IS NOT NULL AND activated_at > created_at)::numeric, 1) AS avg_hours_to_activate
         FROM dealers`,
    ),
  ]);
  res.json({
    counts,
    registrationTrend: trend.rows,
    byState: byState.rows,
    byCity: byCity.rows,
    byBusinessType: byType.rows,
    byAdmin: byAdmin.rows,
    onboarding: {
      activated: onboarding.rows[0].activated,
      awaitingActivation: onboarding.rows[0].awaiting,
      avgHoursToActivate: onboarding.rows[0].avg_hours_to_activate === null ? null : Number(onboarding.rows[0].avg_hours_to_activate),
    },
  });
});

// ---- audit trail -----------------------------------------------------------------------
router.get('/audit-logs', async (req, res) => {
  const f = parse(
    z.object({
      q: z.string().trim().max(100).optional(),
      action: z.string().trim().max(60).optional(),
      category: z.enum(['dealer', 'admin', 'price_list']).optional(),
      actorType: z.enum(['admin', 'dealer', 'system']).optional(),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(25),
    }),
    Object.fromEntries(Object.entries(req.query).filter(([, v]) => v !== '')),
  );
  const where = [];
  const params = [];
  const add = (v) => `$${params.push(v)}`;
  if (f.q) {
    const p = add(`%${f.q.replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`(l.summary ILIKE ${p} OR l.actor_label ILIKE ${p} OR d.dealer_code ILIKE ${p} OR d.business_name ILIKE ${p})`);
  }
  if (f.action) where.push(`l.action = ${add(f.action)}`);
  if (f.category) where.push(`l.action LIKE ${add(`${f.category}.%`)}`);
  if (f.actorType) where.push(`l.actor_type = ${add(f.actorType)}`);
  if (f.from) where.push(`l.created_at >= ${add(f.from)}::date`);
  if (f.to) where.push(`l.created_at < ${add(f.to)}::date + 1`);
  const sql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const base = 'FROM audit_logs l LEFT JOIN dealers d ON d.id = l.dealer_id';
  const [items, total] = await Promise.all([
    query(
      `SELECT l.*, d.dealer_code, d.business_name ${base} ${sql}
        ORDER BY l.created_at DESC, l.id DESC LIMIT ${f.pageSize} OFFSET ${(f.page - 1) * f.pageSize}`,
      params,
    ),
    query(`SELECT count(*)::int AS n ${base} ${sql}`, params),
  ]);
  res.json({
    items: items.rows.map(serializeAudit),
    total: total.rows[0].n,
    page: f.page,
    pageSize: f.pageSize,
    actions: Object.entries(AUDIT_ACTIONS).map(([value, label]) => ({ value, label })),
  });
});

export default router;
