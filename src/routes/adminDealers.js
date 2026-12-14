import path from 'node:path';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { query, withTransaction } from '../db.js';
import { audit } from '../lib/audit.js';
import { badRequest, notFound, parse } from '../lib/errors.js';
import { sendMail } from '../lib/mailer.js';
import { generateTemporaryPassword, hashPassword } from '../lib/security.js';
import { assertFileSignature, dealerDir, documentUpload, photoUpload, removeFile } from '../lib/uploads.js';
import {
  BUSINESS_TYPES,
  DEALER_STATUSES,
  EDITABLE_COLUMNS,
  FIELD_LABELS,
  createDealerSchema,
  serializeDealer,
  updateDealerSchema,
} from '../services/dealers.js';
import { createOneTimeToken, pendingInvite } from '../services/oneTimeTokens.js';
import { revokeAllSessions } from '../services/sessions.js';

const router = Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const DEALER_SELECT = `
  SELECT d.*, a.name AS assigned_admin_name, c.name AS created_by_name
    FROM dealers d
    LEFT JOIN admin_users a ON a.id = d.assigned_admin_id
    LEFT JOIN admin_users c ON c.id = d.created_by`;

const loadDealer = async (db, id) => {
  const { rows } = await (db || { query }).query(`${DEALER_SELECT} WHERE d.id = $1`, [id]);
  return rows[0] || null;
};

// Every /:id route gets a validated id and the dealer row on req.dealerRow.
router.param('id', async (req, res, next, id) => {
  try {
    if (!UUID_RE.test(id)) throw notFound('Dealer not found.');
    const dealer = await loadDealer(null, id);
    if (!dealer) throw notFound('Dealer not found.');
    req.dealerRow = dealer;
    next();
  } catch (err) {
    next(err);
  }
});

// ---- listing -----------------------------------------------------------------
const SORTS = {
  createdAt: 'd.created_at',
  dealerCode: 'd.dealer_code',
  fullName: 'lower(d.full_name)',
  businessName: 'lower(d.business_name)',
  city: 'lower(d.city)',
  status: 'd.status',
  lastLoginAt: 'd.last_login_at',
};

const filterSchema = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(DEALER_STATUSES).optional(),
  state: z.string().trim().max(80).optional(),
  city: z.string().trim().max(80).optional(),
  assignedAdminId: z.string().uuid().optional(),
});

const listSchema = filterSchema.extend({
  sort: z.enum(Object.keys(SORTS)).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

const dropBlank = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== '' && v !== undefined));

function buildWhere(f) {
  const where = [];
  const params = [];
  const add = (v) => `$${params.push(v)}`;
  if (f.q) {
    const p = add(`%${f.q.replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`(d.full_name ILIKE ${p} OR d.business_name ILIKE ${p} OR d.contact_person ILIKE ${p}
      OR d.dealer_code ILIKE ${p} OR d.mobile ILIKE ${p} OR d.email::text ILIKE ${p})`);
  }
  if (f.status) where.push(`d.status = ${add(f.status)}`);
  if (f.state) where.push(`d.state = ${add(f.state)}`);
  if (f.city) where.push(`lower(d.city) = lower(${add(f.city)})`);
  if (f.assignedAdminId) where.push(`d.assigned_admin_id = ${add(f.assignedAdminId)}`);
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

router.get('/', async (req, res) => {
  const f = parse(listSchema, dropBlank(req.query));
  const { sql, params } = buildWhere(f);
  const direction = f.order === 'asc' ? 'ASC' : 'DESC';
  const [items, total] = await Promise.all([
    query(
      `${DEALER_SELECT} ${sql}
        ORDER BY ${SORTS[f.sort]} ${direction} NULLS LAST, d.created_at DESC
        LIMIT ${f.pageSize} OFFSET ${(f.page - 1) * f.pageSize}`,
      params,
    ),
    query(`SELECT count(*)::int AS n FROM dealers d ${sql}`, params),
  ]);
  res.json({ items: items.rows.map(serializeDealer), total: total.rows[0].n, page: f.page, pageSize: f.pageSize });
});

/** Values for the filter and form dropdowns. */
router.get('/facets', async (req, res) => {
  const [states, cities, admins, counts] = await Promise.all([
    query('SELECT DISTINCT state FROM dealers ORDER BY state'),
    query('SELECT DISTINCT ON (lower(city)) city, state FROM dealers ORDER BY lower(city)'),
    query('SELECT id, name, role FROM admin_users WHERE is_active ORDER BY name'),
    query('SELECT status, count(*)::int AS n FROM dealers GROUP BY status'),
  ]);
  const statusCounts = Object.fromEntries(DEALER_STATUSES.map((s) => [s, 0]));
  for (const r of counts.rows) statusCounts[r.status] = r.n;
  res.json({
    states: states.rows.map((r) => r.state),
    cities: cities.rows,
    admins: admins.rows,
    statusCounts,
    businessTypes: BUSINESS_TYPES,
  });
});

const csvCell = (value) => {
  let s = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheets treating the cell as a formula
  return `"${s.replace(/"/g, '""')}"`;
};

router.get('/export.csv', async (req, res) => {
  const f = parse(filterSchema, dropBlank(req.query));
  const { sql, params } = buildWhere(f);
  const { rows } = await query(`${DEALER_SELECT} ${sql} ORDER BY d.created_at DESC`, params);
  const columns = [
    ['Dealer ID', 'dealer_code'], ['Dealer name', 'full_name'], ['Contact person', 'contact_person'],
    ['Mobile', 'mobile'], ['Email', 'email'], ['Business name', 'business_name'], ['Business type', 'business_type'],
    ['Registration no.', 'registration_number'], ['GST no.', 'gst_number'], ['Address', 'address'], ['City', 'city'],
    ['State', 'state'], ['PIN code', 'pin_code'], ['Country', 'country'], ['Status', 'status'],
    ['Assigned admin', 'assigned_admin_name'], ['Created', 'created_at'], ['Last login', 'last_login_at'],
  ];
  const iso = (v) => (v instanceof Date ? v.toISOString() : v);
  const lines = [columns.map(([label]) => csvCell(label)).join(',')];
  for (const r of rows) lines.push(columns.map(([, key]) => csvCell(iso(r[key]))).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="dealers-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(`﻿${lines.join('\r\n')}\r\n`);
});

// ---- duplicate check (used by the onboarding wizard before submitting) ---------
router.post('/check-duplicate', async (req, res) => {
  const body = parse(
    z.object({
      mobile: z.string().trim().max(20).optional(),
      email: z.string().trim().toLowerCase().max(200).optional(),
      gstNumber: z.string().trim().toUpperCase().max(20).optional(),
      excludeId: z.string().uuid().optional(),
    }),
    req.body,
  );
  const { rows } = await query(
    `SELECT dealer_code, business_name, mobile, email, gst_number FROM dealers
      WHERE (mobile = $1 OR email = $2 OR gst_number = $3) AND ($4::uuid IS NULL OR id <> $4)`,
    [body.mobile || null, body.email || null, body.gstNumber || null, body.excludeId || null],
  );
  const fields = {};
  for (const r of rows) {
    const who = `${r.business_name} (${r.dealer_code})`;
    if (body.mobile && r.mobile === body.mobile) fields.mobile = `Already registered to ${who}.`;
    if (body.email && r.email === body.email) fields.email = `Already registered to ${who}.`;
    if (body.gstNumber && r.gst_number === body.gstNumber) fields.gstNumber = `Already registered to ${who}.`;
  }
  res.json({ duplicate: Object.keys(fields).length > 0, fields });
});

// ---- create ----------------------------------------------------------------------
async function assertAdminExists(id) {
  if (!id) return;
  const { rows } = await query('SELECT 1 FROM admin_users WHERE id = $1 AND is_active', [id]);
  if (!rows[0]) throw badRequest('Choose a valid admin.', { assignedAdminId: 'Choose a valid, active admin.' });
}

async function emailInvite(dealer, link, expiresAt) {
  return sendMail({
    to: dealer.email,
    subject: 'Your dealer account invitation',
    text: `Hello ${dealer.contact_person},\n\nAn account has been created for ${dealer.business_name} (Dealer ID ${dealer.dealer_code}).\nSet your password with this link, then sign in to the dealer app with your email or mobile number:\n\n${link}\n\nThe link expires on ${expiresAt.toUTCString()}.`,
  });
}

router.post('/', async (req, res) => {
  const body = parse(createDealerSchema, req.body);
  const assignedAdminId = body.assignedAdminId || req.admin.id;
  await assertAdminExists(assignedAdminId);

  const useTemp = body.credentialMode === 'temporary_password';
  const temporaryPassword = useTemp ? generateTemporaryPassword() : null;
  const passwordHash = useTemp ? await hashPassword(temporaryPassword) : null;

  const result = await withTransaction(async (db) => {
    const { rows } = await db.query(
      `INSERT INTO dealers (
         full_name, contact_person, mobile, email, business_name, business_type, registration_number,
         gst_number, address, city, state, pin_code, country, notes, internal_remarks, assigned_admin_id,
         created_by, status, password_hash, must_change_password, activated_at, status_changed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21, now())
       RETURNING id`,
      [
        body.fullName, body.contactPerson, body.mobile, body.email, body.businessName, body.businessType,
        body.registrationNumber ?? null, body.gstNumber ?? null, body.address, body.city, body.state, body.pinCode,
        body.country, body.notes ?? null, body.internalRemarks ?? null, assignedAdminId, req.admin.id,
        useTemp ? 'active' : 'pending', passwordHash, useTemp, useTemp ? new Date() : null,
      ],
    );
    const dealer = await loadDealer(db, rows[0].id);
    const invite = useTemp
      ? null
      : await createOneTimeToken(db, { type: 'dealer', id: dealer.id, purpose: 'invite', createdBy: req.admin.id });
    await audit(db, {
      req,
      action: 'dealer.created',
      dealerId: dealer.id,
      summary: `Onboarded ${dealer.business_name} (${dealer.dealer_code})`,
      changes: { access: useTemp ? 'Temporary password' : 'Invitation link' },
    });
    return { dealer, invite };
  });

  const { dealer, invite } = result;
  const credentials = invite
    ? {
        mode: 'invite',
        link: invite.link,
        expiresAt: invite.expiresAt,
        emailed: await emailInvite(dealer, invite.link, invite.expiresAt),
      }
    : { mode: 'temporary_password', temporaryPassword };
  res.status(201).json({ dealer: serializeDealer(dealer), credentials });
});

// ---- read / update ------------------------------------------------------------------
router.get('/:id', async (req, res) => {
  const [docs, invite, sessions] = await Promise.all([
    query('SELECT count(*)::int AS n FROM dealer_documents WHERE dealer_id = $1', [req.params.id]),
    pendingInvite(req.params.id),
    query(
      `SELECT count(*)::int AS n FROM refresh_tokens
        WHERE subject_type = 'dealer' AND subject_id = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [req.params.id],
    ),
  ]);
  res.json({
    dealer: serializeDealer(req.dealerRow),
    documentCount: docs.rows[0].n,
    pendingInvite: invite,
    activeSessions: sessions.rows[0].n,
  });
});

router.put('/:id', async (req, res) => {
  const body = parse(updateDealerSchema, req.body);
  const current = req.dealerRow;
  if (body.assignedAdminId && body.assignedAdminId !== current.assigned_admin_id) {
    await assertAdminExists(body.assignedAdminId);
  }

  const changes = {};
  const sets = [];
  const params = [];
  for (const [field, column] of Object.entries(EDITABLE_COLUMNS)) {
    if (!(field in body) || body[field] === undefined) continue;
    const next = body[field] ?? null;
    const prev = current[column] ?? null;
    if (next === prev) continue;
    changes[FIELD_LABELS[field]] = { from: prev, to: next };
    sets.push(`${column} = $${params.push(next)}`);
  }
  if (!sets.length) return res.json({ dealer: serializeDealer(current), changed: false });

  const dealer = await withTransaction(async (db) => {
    params.push(current.id);
    await db.query(`UPDATE dealers SET ${sets.join(', ')}, updated_at = now() WHERE id = $${params.length}`, params);
    await audit(db, {
      req,
      action: 'dealer.updated',
      dealerId: current.id,
      summary: `Updated ${Object.keys(changes).join(', ').toLowerCase()} for ${current.business_name}`,
      changes,
    });
    return loadDealer(db, current.id);
  });
  res.json({ dealer: serializeDealer(dealer), changed: true });
});

// ---- account status --------------------------------------------------------------------
const STATUS_ACTION = { active: 'dealer.activated', pending: 'dealer.activated', inactive: 'dealer.deactivated', suspended: 'dealer.suspended' };

router.post('/:id/status', async (req, res) => {
  const body = parse(
    z
      .object({
        status: z.enum(['active', 'inactive', 'suspended']),
        reason: z.string().trim().max(500).optional(),
      })
      .refine((v) => v.status !== 'suspended' || (v.reason && v.reason.length >= 5), {
        path: ['reason'],
        message: 'Give a reason for the suspension (at least 5 characters).',
      }),
    req.body,
  );
  const current = req.dealerRow;
  // A dealer who has never set a password cannot be "active": they return to
  // pending until they accept an invitation.
  const target = body.status === 'active' && !current.password_hash ? 'pending' : body.status;
  if (target === current.status) throw badRequest(`This dealer is already ${current.status}.`);

  const dealer = await withTransaction(async (db) => {
    await db.query(
      `UPDATE dealers SET status = $1, status_reason = $2, status_changed_at = now(), updated_at = now() WHERE id = $3`,
      [target, body.reason || null, current.id],
    );
    if (target === 'inactive' || target === 'suspended') {
      await revokeAllSessions(db, 'dealer', current.id);
      await db.query(
        `UPDATE one_time_tokens SET used_at = now() WHERE subject_type = 'dealer' AND subject_id = $1 AND used_at IS NULL`,
        [current.id],
      );
    }
    await audit(db, {
      req,
      action: STATUS_ACTION[target],
      dealerId: current.id,
      summary: `${current.business_name} changed from ${current.status} to ${target}`,
      changes: { Status: { from: current.status, to: target }, ...(body.reason ? { Reason: body.reason } : {}) },
    });
    return loadDealer(db, current.id);
  });
  res.json({ dealer: serializeDealer(dealer) });
});

// ---- credentials -------------------------------------------------------------------------
router.post('/:id/invite', async (req, res) => {
  const dealer = req.dealerRow;
  if (dealer.password_hash) throw badRequest('This dealer has already set a password. Use "Reset password" instead.');
  if (dealer.status !== 'pending') throw badRequest('Reactivate this dealer before sending an invitation.');

  const invite = await withTransaction(async (db) => {
    const created = await createOneTimeToken(db, { type: 'dealer', id: dealer.id, purpose: 'invite', createdBy: req.admin.id });
    await audit(db, {
      req,
      action: 'dealer.invite_sent',
      dealerId: dealer.id,
      summary: `New invitation issued for ${dealer.business_name}`,
    });
    return created;
  });
  res.json({
    credentials: {
      mode: 'invite',
      link: invite.link,
      expiresAt: invite.expiresAt,
      emailed: await emailInvite(dealer, invite.link, invite.expiresAt),
    },
  });
});

router.post('/:id/reset-password', async (req, res) => {
  const { mode } = parse(z.object({ mode: z.enum(['link', 'temporary_password']) }), req.body);
  const dealer = req.dealerRow;
  if (!dealer.password_hash) throw badRequest('This dealer has not activated their account yet. Send an invitation instead.');
  if (dealer.status !== 'active') throw badRequest('Reactivate this dealer before resetting their password.');

  if (mode === 'temporary_password') {
    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await hashPassword(temporaryPassword);
    await withTransaction(async (db) => {
      await db.query(
        'UPDATE dealers SET password_hash = $1, must_change_password = true, updated_at = now() WHERE id = $2',
        [passwordHash, dealer.id],
      );
      await revokeAllSessions(db, 'dealer', dealer.id);
      await audit(db, {
        req,
        action: 'dealer.password_reset',
        dealerId: dealer.id,
        summary: `Temporary password issued for ${dealer.business_name}`,
        changes: { Method: 'Temporary password' },
      });
    });
    return res.json({ credentials: { mode: 'temporary_password', temporaryPassword } });
  }

  const reset = await withTransaction(async (db) => {
    const created = await createOneTimeToken(db, { type: 'dealer', id: dealer.id, purpose: 'reset', createdBy: req.admin.id });
    await audit(db, {
      req,
      action: 'dealer.password_reset',
      dealerId: dealer.id,
      summary: `Password reset link issued for ${dealer.business_name}`,
      changes: { Method: 'Reset link' },
    });
    return created;
  });
  const emailed = await sendMail({
    to: dealer.email,
    subject: 'Reset your dealer account password',
    text: `Hello ${dealer.contact_person},\n\nUse this link to choose a new password. It expires in ${config.resetTtlMinutes} minutes.\n\n${reset.link}`,
  });
  res.json({ credentials: { mode: 'reset_link', link: reset.link, expiresAt: reset.expiresAt, emailed } });
});

router.post('/:id/revoke-access', async (req, res) => {
  const dealer = req.dealerRow;
  await withTransaction(async (db) => {
    await revokeAllSessions(db, 'dealer', dealer.id);
    await audit(db, {
      req,
      action: 'dealer.access_revoked',
      dealerId: dealer.id,
      summary: `Signed ${dealer.business_name} out of all devices`,
    });
  });
  res.json({ ok: true });
});

// ---- activity ------------------------------------------------------------------------------
router.get('/:id/activity', async (req, res) => {
  const f = parse(
    z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) }),
    req.query,
  );
  const [items, total] = await Promise.all([
    query(
      `SELECT id, actor_type, actor_label, action, summary, changes, created_at FROM audit_logs
        WHERE dealer_id = $1 ORDER BY created_at DESC, id DESC LIMIT ${f.pageSize} OFFSET ${(f.page - 1) * f.pageSize}`,
      [req.params.id],
    ),
    query('SELECT count(*)::int AS n FROM audit_logs WHERE dealer_id = $1', [req.params.id]),
  ]);
  res.json({
    items: items.rows.map((r) => ({
      id: r.id, actorType: r.actor_type, actorLabel: r.actor_label, action: r.action,
      summary: r.summary, changes: r.changes, createdAt: r.created_at,
    })),
    total: total.rows[0].n,
    page: f.page,
    pageSize: f.pageSize,
  });
});

// ---- documents -------------------------------------------------------------------------------
const serializeDocument = (d) => ({
  id: d.id, kind: d.kind, label: d.label, originalName: d.original_name, mime: d.mime,
  sizeBytes: d.size_bytes, uploadedByName: d.uploaded_by_name ?? null, createdAt: d.created_at,
});

router.get('/:id/documents', async (req, res) => {
  const { rows } = await query(
    `SELECT dd.*, a.name AS uploaded_by_name FROM dealer_documents dd
       LEFT JOIN admin_users a ON a.id = dd.uploaded_by
      WHERE dd.dealer_id = $1 ORDER BY dd.created_at DESC`,
    [req.params.id],
  );
  res.json({ items: rows.map(serializeDocument) });
});

router.post('/:id/documents', documentUpload.single('file'), async (req, res) => {
  if (!req.file) throw badRequest('Choose a file to upload.');
  await assertFileSignature(req.file);
  let body;
  try {
    body = parse(
      z.object({ kind: z.enum(['document', 'attachment']).default('document'), label: z.string().trim().max(120).optional() }),
      req.body,
    );
  } catch (err) {
    await removeFile(req.file.path);
    throw err;
  }
  const originalName = path.basename(req.file.originalname).slice(0, 200);
  const { rows } = await withTransaction(async (db) => {
    const inserted = await db.query(
      `INSERT INTO dealer_documents (dealer_id, kind, label, original_name, stored_name, mime, size_bytes, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [req.params.id, body.kind, body.label || null, originalName, req.file.filename, req.file.mimetype, req.file.size, req.admin.id],
    );
    await audit(db, {
      req,
      action: 'dealer.document_uploaded',
      dealerId: req.params.id,
      summary: `Uploaded "${body.label || originalName}" for ${req.dealerRow.business_name}`,
    });
    return inserted;
  });
  res.status(201).json({ document: serializeDocument({ ...rows[0], uploaded_by_name: req.admin.name }) });
});

async function loadDocument(req) {
  if (!UUID_RE.test(req.params.docId)) throw notFound('Document not found.');
  const { rows } = await query('SELECT * FROM dealer_documents WHERE id = $1 AND dealer_id = $2', [req.params.docId, req.params.id]);
  if (!rows[0]) throw notFound('Document not found.');
  return rows[0];
}

router.get('/:id/documents/:docId/download', async (req, res) => {
  const doc = await loadDocument(req);
  res.type(doc.mime);
  res.download(path.join(dealerDir(req.params.id), doc.stored_name), doc.original_name);
});

router.delete('/:id/documents/:docId', async (req, res) => {
  const doc = await loadDocument(req);
  await withTransaction(async (db) => {
    await db.query('DELETE FROM dealer_documents WHERE id = $1', [doc.id]);
    await audit(db, {
      req,
      action: 'dealer.document_deleted',
      dealerId: req.params.id,
      summary: `Deleted "${doc.label || doc.original_name}" from ${req.dealerRow.business_name}`,
    });
  });
  await removeFile(path.join(dealerDir(req.params.id), doc.stored_name));
  res.status(204).end();
});

// ---- profile photo ---------------------------------------------------------------------------------
router.put('/:id/photo', photoUpload.single('file'), async (req, res) => {
  if (!req.file) throw badRequest('Choose an image to upload.');
  await assertFileSignature(req.file);
  const previous = req.dealerRow.photo_file;
  await withTransaction(async (db) => {
    await db.query('UPDATE dealers SET photo_file = $1, photo_mime = $2, updated_at = now() WHERE id = $3', [
      req.file.filename, req.file.mimetype, req.params.id,
    ]);
    await audit(db, {
      req,
      action: 'dealer.photo_updated',
      dealerId: req.params.id,
      summary: `Updated the profile photo of ${req.dealerRow.business_name}`,
    });
  });
  if (previous) await removeFile(path.join(dealerDir(req.params.id), previous));
  res.json({ ok: true });
});

router.get('/:id/photo', async (req, res) => {
  const { photo_file: file, photo_mime: mime } = req.dealerRow;
  if (!file) throw notFound('No photo.');
  res.type(mime);
  res.setHeader('Cache-Control', 'private, max-age=60');
  res.sendFile(path.join(dealerDir(req.params.id), file));
});

router.delete('/:id/photo', async (req, res) => {
  const previous = req.dealerRow.photo_file;
  if (previous) {
    await query('UPDATE dealers SET photo_file = NULL, photo_mime = NULL, updated_at = now() WHERE id = $1', [req.params.id]);
    await removeFile(path.join(dealerDir(req.params.id), previous));
  }
  res.status(204).end();
});

export default router;
