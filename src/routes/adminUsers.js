import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db.js';
import { audit } from '../lib/audit.js';
import { badRequest, notFound, parse } from '../lib/errors.js';
import { sendMail } from '../lib/mailer.js';
import { createOneTimeToken } from '../services/oneTimeTokens.js';
import { revokeAllSessions } from '../services/sessions.js';
import { serializeAdmin } from './adminAuth.js';

// Mounted behind requireAdmin + requireRole('owner').
const router = Router();
const UUID_RE = /^[0-9a-f-]{36}$/i;

const serialize = (a) => ({ ...serializeAdmin(a), hasPassword: !!a.password_hash, dealerCount: a.dealer_count ?? 0 });

const LIST_SQL = `
  SELECT a.*, (SELECT count(*)::int FROM dealers d WHERE d.assigned_admin_id = a.id) AS dealer_count
    FROM admin_users a`;

router.get('/', async (req, res) => {
  const { rows } = await query(`${LIST_SQL} ORDER BY a.created_at`);
  res.json({ items: rows.map(serialize) });
});

async function issueSetPasswordLink(db, req, admin, purpose) {
  const created = await createOneTimeToken(db, { type: 'admin', id: admin.id, purpose, createdBy: req.admin.id });
  return created;
}

const mailLink = (admin, link) =>
  sendMail({
    to: admin.email,
    subject: 'Set your admin portal password',
    text: `Hello ${admin.name},\n\nUse this link to set your password for the dealer admin portal:\n\n${link}`,
  });

router.post('/', async (req, res) => {
  const body = parse(
    z.object({
      name: z.string().trim().min(2, 'Enter a name.').max(120),
      email: z.string().trim().toLowerCase().email('Enter a valid email address.').max(200),
      role: z.enum(['owner', 'admin']),
    }),
    req.body,
  );
  const { admin, invite } = await withTransaction(async (db) => {
    const { rows } = await db.query(
      'INSERT INTO admin_users (name, email, role, created_by) VALUES ($1, $2, $3, $4) RETURNING *',
      [body.name, body.email, body.role, req.admin.id],
    );
    const created = await issueSetPasswordLink(db, req, rows[0], 'invite');
    await audit(db, {
      req,
      action: 'admin.created',
      summary: `Added ${rows[0].name} (${rows[0].email}) as ${rows[0].role}`,
    });
    return { admin: rows[0], invite: created };
  });
  res.status(201).json({
    admin: serialize(admin),
    credentials: { mode: 'invite', link: invite.link, expiresAt: invite.expiresAt, emailed: await mailLink(admin, invite.link) },
  });
});

router.param('id', (req, res, next, id) => (UUID_RE.test(id) ? next() : next(notFound('Admin not found.'))));

router.patch('/:id', async (req, res) => {
  const body = parse(
    z.object({
      name: z.string().trim().min(2).max(120).optional(),
      role: z.enum(['owner', 'admin']).optional(),
      isActive: z.boolean().optional(),
    }),
    req.body,
  );
  const { rows } = await query('SELECT * FROM admin_users WHERE id = $1', [req.params.id]);
  const target = rows[0];
  if (!target) throw notFound('Admin not found.');

  const isSelf = target.id === req.admin.id;
  if (isSelf && (body.role !== undefined && body.role !== target.role)) throw badRequest('You cannot change your own role.');
  if (isSelf && body.isActive === false) throw badRequest('You cannot disable your own account.');

  const losesOwner = target.role === 'owner' && target.is_active && (body.role === 'admin' || body.isActive === false);

  const changes = {};
  if (body.name !== undefined && body.name !== target.name) changes.Name = { from: target.name, to: body.name };
  if (body.role !== undefined && body.role !== target.role) changes.Role = { from: target.role, to: body.role };
  if (body.isActive !== undefined && body.isActive !== target.is_active) {
    changes.Status = { from: target.is_active ? 'enabled' : 'disabled', to: body.isActive ? 'enabled' : 'disabled' };
  }
  if (!Object.keys(changes).length) return res.json({ admin: serialize(target) });

  const updated = await withTransaction(async (db) => {
    if (losesOwner) {
      await db.query('LOCK TABLE admin_users IN EXCLUSIVE MODE');
      const others = await db.query(`SELECT 1 FROM admin_users WHERE role = 'owner' AND is_active AND id <> $1 LIMIT 1`, [target.id]);
      if (!others.rows[0]) throw badRequest('At least one active owner is required.');
    }
    await db.query(
      `UPDATE admin_users SET name = $1, role = $2, is_active = $3, updated_at = now() WHERE id = $4`,
      [body.name ?? target.name, body.role ?? target.role, body.isActive ?? target.is_active, target.id],
    );
    // A role change or disabling must not survive in already-issued tokens.
    if (changes.Role || body.isActive === false) await revokeAllSessions(db, 'admin', target.id);
    await audit(db, {
      req,
      action: 'admin.updated',
      summary: `Updated admin ${target.name} (${target.email})`,
      changes,
    });
    const fresh = await db.query(`${LIST_SQL} WHERE a.id = $1`, [target.id]);
    return fresh.rows[0];
  });
  res.json({ admin: serialize(updated) });
});

/** Issues a fresh set-password link (first-time invitation or a reset). */
router.post('/:id/password-link', async (req, res) => {
  const { rows } = await query('SELECT * FROM admin_users WHERE id = $1', [req.params.id]);
  const target = rows[0];
  if (!target) throw notFound('Admin not found.');
  if (!target.is_active) throw badRequest('Enable this admin before sending a link.');
  const purpose = target.password_hash ? 'reset' : 'invite';
  const created = await withTransaction(async (db) => {
    const link = await issueSetPasswordLink(db, req, target, purpose);
    await audit(db, {
      req,
      action: 'admin.password_reset',
      summary: `Issued a set-password link for ${target.name} (${target.email})`,
    });
    return link;
  });
  res.json({
    credentials: {
      mode: purpose === 'invite' ? 'invite' : 'reset_link',
      link: created.link,
      expiresAt: created.expiresAt,
      emailed: await mailLink(target, created.link),
    },
  });
});

export default router;
