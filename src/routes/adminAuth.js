import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config.js';
import { query, withTransaction } from '../db.js';
import { audit } from '../lib/audit.js';
import { badRequest, forbidden, parse, unauthorized } from '../lib/errors.js';
import { sendMail } from '../lib/mailer.js';
import { hashPassword, passwordSchema, sha256, verifyPassword } from '../lib/security.js';
import { requireAdmin } from '../middleware/auth.js';
import { createOneTimeToken } from '../services/oneTimeTokens.js';
import {
  accessTokenFor,
  issueRefreshToken,
  revokeAllSessions,
  revokeRefreshToken,
  rotateRefreshToken,
} from '../services/sessions.js';

const router = Router();

const COOKIE = 'pd_admin_rt';
const cookieOptions = () => ({
  httpOnly: true,
  secure: config.isProd,
  sameSite: 'strict',
  path: '/api/admin/auth',
  maxAge: config.refreshTokenTtlDays * 86400_000,
});

/** Per-IP limiter for unauthenticated endpoints. Each caller gets its own counter. */
export const makeAuthLimiter = (limit) =>
  rateLimit({
    windowMs: 15 * 60_000,
    limit,
    skip: () => config.env === 'test',
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: { message: 'Too many attempts. Please wait a few minutes and try again.', code: 'rate_limited' } },
  });

const authLimiter = makeAuthLimiter(30);

export const serializeAdmin = (a) => ({
  id: a.id,
  name: a.name,
  email: a.email,
  role: a.role,
  isActive: a.is_active,
  lastLoginAt: a.last_login_at,
  createdAt: a.created_at,
});

async function startSession(req, res, admin) {
  const refresh = await issueRefreshToken(null, 'admin', admin.id, req);
  res.cookie(COOKIE, refresh.token, cookieOptions());
  return { accessToken: accessTokenFor('admin', admin), admin: serializeAdmin(admin) };
}

const emailSchema = z.string().trim().toLowerCase().email('Enter a valid email address.').max(200);

// First-run setup: only works while no owner account exists -------------------
router.get('/setup-status', async (req, res) => {
  const { rows } = await query("SELECT count(*)::int AS n FROM admin_users WHERE role = 'owner'");
  res.json({ needsSetup: rows[0].n === 0, requiresSetupToken: config.isProd && !!config.setupToken });
});

router.post('/setup', authLimiter, async (req, res) => {
  const body = parse(
    z.object({
      name: z.string().trim().min(2, 'Enter your name.').max(120),
      email: emailSchema,
      password: passwordSchema,
      setupToken: z.string().optional(),
    }),
    req.body,
  );
  // The token is only enforced when SETUP_TOKEN is set. Without it, the first visitor can create the owner.
  if (config.isProd && config.setupToken && body.setupToken !== config.setupToken) {
    throw forbidden('A valid setup token is required.');
  }
  const passwordHash = await hashPassword(body.password);
  const admin = await withTransaction(async (db) => {
    await db.query('LOCK TABLE admin_users IN EXCLUSIVE MODE');
    const { rows: existing } = await db.query("SELECT 1 FROM admin_users WHERE role = 'owner' LIMIT 1");
    if (existing.length) throw forbidden('Setup has already been completed.');
    const { rows } = await db.query(
      `INSERT INTO admin_users (name, email, password_hash, role, last_login_at)
       VALUES ($1, $2, $3, 'owner', now()) RETURNING *`,
      [body.name, body.email, passwordHash],
    );
    await audit(db, {
      req,
      actorType: 'admin',
      actorId: rows[0].id,
      actorLabel: `${rows[0].name} (${rows[0].email})`,
      action: 'admin.created',
      summary: `Owner account created for ${rows[0].email}`,
    });
    return rows[0];
  });
  res.status(201).json(await startSession(req, res, admin));
});

// Sign in / out ------------------------------------------------------------------
router.post('/login', authLimiter, async (req, res) => {
  const body = parse(z.object({ email: emailSchema, password: z.string().min(1, 'Enter your password.').max(200) }), req.body);
  const { rows } = await query('SELECT * FROM admin_users WHERE email = $1', [body.email]);
  const admin = rows[0];
  const ok = await verifyPassword(body.password, admin?.password_hash);
  if (!ok) throw unauthorized('Incorrect email or password.', 'invalid_credentials');
  if (!admin.is_active) throw forbidden('This account has been disabled. Contact the owner.');

  const { rows: updated } = await query('UPDATE admin_users SET last_login_at = now() WHERE id = $1 RETURNING *', [admin.id]);
  req.admin = updated[0];
  await audit(null, { req, action: 'admin.login', summary: `${admin.name} signed in` });
  res.json(await startSession(req, res, updated[0]));
});

router.post('/refresh', async (req, res) => {
  const rotated = await rotateRefreshToken('admin', req.cookies?.[COOKIE], req);
  if (!rotated) {
    res.clearCookie(COOKIE, { ...cookieOptions(), maxAge: undefined });
    throw unauthorized('Please sign in again.', 'session_expired');
  }
  const { rows } = await query('SELECT * FROM admin_users WHERE id = $1', [rotated.subjectId]);
  const admin = rows[0];
  if (!admin || !admin.is_active) {
    await revokeRefreshToken('admin', rotated.token);
    res.clearCookie(COOKIE, { ...cookieOptions(), maxAge: undefined });
    throw unauthorized('Please sign in again.', 'session_expired');
  }
  res.cookie(COOKIE, rotated.token, cookieOptions());
  res.json({ accessToken: accessTokenFor('admin', admin), admin: serializeAdmin(admin) });
});

router.post('/logout', async (req, res) => {
  const raw = req.cookies?.[COOKIE];
  if (raw) {
    const { rows } = await query(
      `SELECT a.id, a.name, a.email FROM refresh_tokens r JOIN admin_users a ON a.id = r.subject_id
        WHERE r.token_hash = $1 AND r.subject_type = 'admin' AND r.revoked_at IS NULL`,
      [sha256(raw)],
    );
    await revokeRefreshToken('admin', raw);
    if (rows[0]) {
      await audit(null, {
        req,
        actorType: 'admin',
        actorId: rows[0].id,
        actorLabel: `${rows[0].name} (${rows[0].email})`,
        action: 'admin.logout',
        summary: `${rows[0].name} signed out`,
      });
    }
  }
  res.clearCookie(COOKIE, { ...cookieOptions(), maxAge: undefined });
  res.status(204).end();
});

// Forgot password: the response never reveals whether the email exists -----------
router.post('/forgot-password', authLimiter, async (req, res) => {
  const { email } = parse(z.object({ email: emailSchema }), req.body);
  const { rows } = await query('SELECT id, name, email FROM admin_users WHERE email = $1 AND is_active', [email]);
  if (rows[0]) {
    const { link } = await createOneTimeToken(null, { type: 'admin', id: rows[0].id, purpose: 'reset' });
    const sent = await sendMail({
      to: rows[0].email,
      subject: 'Reset your admin portal password',
      text: `Hello ${rows[0].name},\n\nUse this link to choose a new password. It expires in ${config.resetTtlMinutes} minutes.\n\n${link}\n\nIf you did not ask for this, ignore this email.`,
    });
    if (!sent && !config.isProd) {
      console.log(`[dev] SMTP is not configured. Password reset link for ${rows[0].email}:\n${link}`);
    }
  }
  res.json({ message: 'If that email belongs to an admin account, a reset link has been sent.' });
});

// Signed-in account ------------------------------------------------------------------
router.get('/me', requireAdmin, (req, res) => res.json({ admin: serializeAdmin(req.admin) }));

router.patch('/me', requireAdmin, async (req, res) => {
  const { name } = parse(z.object({ name: z.string().trim().min(2, 'Enter your name.').max(120) }), req.body);
  const { rows } = await query('UPDATE admin_users SET name = $1, updated_at = now() WHERE id = $2 RETURNING *', [name, req.admin.id]);
  res.json({ admin: serializeAdmin(rows[0]) });
});

router.post('/change-password', requireAdmin, async (req, res) => {
  const body = parse(z.object({ currentPassword: z.string().min(1).max(200), newPassword: passwordSchema }), req.body);
  const { rows } = await query('SELECT password_hash FROM admin_users WHERE id = $1', [req.admin.id]);
  if (!(await verifyPassword(body.currentPassword, rows[0].password_hash))) {
    throw badRequest('Your current password is incorrect.', { currentPassword: 'Your current password is incorrect.' });
  }
  if (body.currentPassword === body.newPassword) {
    throw badRequest('Choose a different password.', { newPassword: 'The new password must differ from the current one.' });
  }
  const passwordHash = await hashPassword(body.newPassword);
  const admin = await withTransaction(async (db) => {
    await db.query('UPDATE admin_users SET password_hash = $1, updated_at = now() WHERE id = $2', [passwordHash, req.admin.id]);
    await revokeAllSessions(db, 'admin', req.admin.id); // signs out every other device
    await audit(db, { req, action: 'admin.password_changed', summary: `${req.admin.name} changed their password` });
    const fresh = await db.query('SELECT * FROM admin_users WHERE id = $1', [req.admin.id]);
    return fresh.rows[0];
  });
  res.json(await startSession(req, res, admin));
});

export default router;
