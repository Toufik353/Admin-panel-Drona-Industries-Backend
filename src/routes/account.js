import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db.js';
import { audit } from '../lib/audit.js';
import { HttpError, parse } from '../lib/errors.js';
import { hashPassword, passwordSchema, sha256 } from '../lib/security.js';
import { findValidToken } from '../services/oneTimeTokens.js';
import { revokeAllSessions } from '../services/sessions.js';

/**
 * Public endpoints for invitation and password-reset links, shared by admins and
 * dealers. Possession of the single-use token is the only credential.
 */
const router = Router();

const invalid = () => new HttpError(400, 'This link is invalid or has expired. Ask for a new one.', { code: 'invalid_token' });
const tokenSchema = z.string().min(20).max(200);

async function loadSubject(db, token) {
  const table = token.subject_type === 'admin' ? 'admin_users' : 'dealers';
  const { rows } = await (db || { query }).query(`SELECT * FROM ${table} WHERE id = $1`, [token.subject_id]);
  const subject = rows[0];
  if (!subject) throw invalid();
  if (token.subject_type === 'admin' && !subject.is_active) throw invalid();
  if (token.subject_type === 'dealer' && ['inactive', 'suspended'].includes(subject.status)) throw invalid();
  return subject;
}

const maskEmail = (email) => email.replace(/^(.).*?(.?)@/, (m, a, b) => `${a}***${b}@`);

router.post('/token/inspect', async (req, res) => {
  const { token: raw } = parse(z.object({ token: tokenSchema }), req.body);
  const token = await findValidToken(null, raw);
  if (!token) throw invalid();
  const subject = await loadSubject(null, token);
  res.json({
    purpose: token.purpose,
    accountType: token.subject_type,
    name: token.subject_type === 'admin' ? subject.name : subject.contact_person,
    businessName: subject.business_name ?? null,
    dealerCode: subject.dealer_code ?? null,
    email: maskEmail(subject.email),
    expiresAt: token.expires_at,
  });
});

router.post('/token/complete', async (req, res) => {
  const body = parse(z.object({ token: tokenSchema, password: passwordSchema }), req.body);
  const passwordHash = await hashPassword(body.password);

  const result = await withTransaction(async (db) => {
    // Claim the token first so two concurrent requests cannot both use it.
    const claimed = await db.query(
      `UPDATE one_time_tokens SET used_at = now()
        WHERE id = (SELECT id FROM one_time_tokens
                     WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() FOR UPDATE)
        RETURNING *`,
      [sha256(body.token)],
    );
    const token = claimed.rows[0];
    if (!token) throw invalid();
    const subject = await loadSubject(db, token);

    if (token.subject_type === 'admin') {
      await db.query('UPDATE admin_users SET password_hash = $1, updated_at = now() WHERE id = $2', [passwordHash, subject.id]);
      await revokeAllSessions(db, 'admin', subject.id);
      await audit(db, {
        req,
        actorType: 'admin',
        actorId: subject.id,
        actorLabel: `${subject.name} (${subject.email})`,
        action: 'admin.password_changed',
        summary: `${subject.name} set a new password using a ${token.purpose === 'invite' ? 'invitation' : 'reset'} link`,
      });
      return { accountType: 'admin' };
    }

    const activating = subject.status === 'pending';
    await db.query(
      `UPDATE dealers SET password_hash = $1, must_change_password = false,
              status = CASE WHEN status = 'pending' THEN 'active' ELSE status END,
              activated_at = coalesce(activated_at, now()),
              status_changed_at = CASE WHEN status = 'pending' THEN now() ELSE status_changed_at END,
              updated_at = now()
        WHERE id = $2`,
      [passwordHash, subject.id],
    );
    await revokeAllSessions(db, 'dealer', subject.id);
    await audit(db, {
      req,
      actorType: 'dealer',
      actorId: subject.id,
      actorLabel: `${subject.business_name} (${subject.dealer_code})`,
      action: activating ? 'dealer.account_activated' : 'dealer.password_changed',
      dealerId: subject.id,
      summary: activating
        ? `${subject.business_name} accepted the invitation and activated the account`
        : `${subject.business_name} set a new password using a reset link`,
    });
    return { accountType: 'dealer', activated: activating };
  });
  res.json(result);
});

export default router;
