import { config } from '../config.js';
import { pool } from '../db.js';
import { clientIp, randomToken, sha256, signAccessToken } from '../lib/security.js';

const SUBJECT_TABLE = { admin: 'admin_users', dealer: 'dealers' };
const REUSE_GRACE_SECONDS = 20;

/** Creates a refresh token row and returns the raw token (stored only as a hash). */
export async function issueRefreshToken(db, type, subjectId, req) {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + config.refreshTokenTtlDays * 86400_000);
  await (db || pool).query(
    `INSERT INTO refresh_tokens (subject_type, subject_id, token_hash, user_agent, ip, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [type, subjectId, sha256(token), req?.get('user-agent')?.slice(0, 300) || null, req ? clientIp(req) : null, expiresAt],
  );
  return { token, expiresAt };
}

/**
 * Exchanges a refresh token for a new one (single use).
 * Replaying an already-used token (outside a short grace window) is treated as theft:
 * every session of that subject is revoked.
 * @returns {Promise<{subjectId: string, token: string, expiresAt: Date}|null>}
 */
export async function rotateRefreshToken(type, rawToken, req) {
  if (!rawToken) return null;
  const { rows } = await pool.query(
    `UPDATE refresh_tokens SET revoked_at = now()
      WHERE token_hash = $1 AND subject_type = $2 AND revoked_at IS NULL AND expires_at > now()
      RETURNING subject_id`,
    [sha256(rawToken), type],
  );
  if (!rows[0]) {
    // Two browser tabs can race to refresh with the same cookie; that is not theft.
    // Only a token replayed well after it was rotated revokes the whole family.
    const reused = await pool.query(
      `SELECT subject_id FROM refresh_tokens
        WHERE token_hash = $1 AND subject_type = $2 AND revoked_at < now() - interval '${REUSE_GRACE_SECONDS} seconds'`,
      [sha256(rawToken), type],
    );
    if (reused.rows[0]) await revokeAllSessions(null, type, reused.rows[0].subject_id);
    return null;
  }
  const next = await issueRefreshToken(null, type, rows[0].subject_id, req);
  return { subjectId: rows[0].subject_id, ...next };
}

export async function revokeRefreshToken(type, rawToken) {
  if (!rawToken) return;
  await pool.query(
    'UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND subject_type = $2 AND revoked_at IS NULL',
    [sha256(rawToken), type],
  );
}

/** Ends every session: refresh tokens are revoked and issued access tokens stop validating. */
export async function revokeAllSessions(db, type, subjectId) {
  const q = db || pool;
  await q.query(
    'UPDATE refresh_tokens SET revoked_at = now() WHERE subject_type = $1 AND subject_id = $2 AND revoked_at IS NULL',
    [type, subjectId],
  );
  const { rows } = await q.query(
    `UPDATE ${SUBJECT_TABLE[type]} SET token_version = token_version + 1 WHERE id = $1 RETURNING token_version`,
    [subjectId],
  );
  return rows[0]?.token_version;
}

export const accessTokenFor = (type, subject) =>
  signAccessToken({ sub: subject.id, typ: type, tv: subject.token_version, role: subject.role });
