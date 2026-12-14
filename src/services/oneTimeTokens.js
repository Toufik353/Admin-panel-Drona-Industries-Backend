import { config } from '../config.js';
import { pool } from '../db.js';
import { randomToken, sha256 } from '../lib/security.js';

/**
 * Issues an invitation or password-reset token. Earlier unused tokens for the same
 * account are invalidated so only the latest link works.
 * @param {{type: 'admin'|'dealer', id: string, purpose: 'invite'|'reset', createdBy?: string}} opts
 */
export async function createOneTimeToken(db, { type, id, purpose, createdBy }) {
  const q = db || pool;
  await q.query(
    `UPDATE one_time_tokens SET used_at = now()
      WHERE subject_type = $1 AND subject_id = $2 AND used_at IS NULL`,
    [type, id],
  );
  const token = randomToken();
  const ttlMs = purpose === 'invite' ? config.inviteTtlHours * 3600_000 : config.resetTtlMinutes * 60_000;
  const expiresAt = new Date(Date.now() + ttlMs);
  await q.query(
    `INSERT INTO one_time_tokens (subject_type, subject_id, purpose, token_hash, expires_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [type, id, purpose, sha256(token), expiresAt, createdBy || null],
  );
  return { token, expiresAt, link: setPasswordLink(token) };
}

/** The token travels in the URL fragment so it never reaches server or proxy logs. */
export const setPasswordLink = (token) => `${config.webAppUrl}/set-password#token=${token}`;

export async function findValidToken(db, rawToken) {
  const { rows } = await (db || pool).query(
    `SELECT * FROM one_time_tokens
      WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
    [sha256(rawToken)],
  );
  return rows[0] || null;
}

export async function pendingInvite(dealerId) {
  const { rows } = await pool.query(
    `SELECT expires_at, created_at FROM one_time_tokens
      WHERE subject_type = 'dealer' AND subject_id = $1 AND purpose = 'invite'
        AND used_at IS NULL AND expires_at > now()
      ORDER BY created_at DESC LIMIT 1`,
    [dealerId],
  );
  return rows[0] ? { expiresAt: rows[0].expires_at, issuedAt: rows[0].created_at } : null;
}
