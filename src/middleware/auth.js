import { query } from '../db.js';
import { HttpError, forbidden, unauthorized } from '../lib/errors.js';
import { verifyAccessToken } from '../lib/security.js';

function readClaims(req, expectedType) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) throw unauthorized();
  let claims;
  try {
    claims = verifyAccessToken(token);
  } catch {
    throw unauthorized('Your session has expired.', 'token_expired');
  }
  if (claims.typ !== expectedType) throw unauthorized();
  return claims;
}

/** Requires a signed-in, active admin. The account is re-read on every request. */
export async function requireAdmin(req, res, next) {
  const claims = readClaims(req, 'admin');
  const { rows } = await query(
    'SELECT id, name, email, role, is_active, token_version, last_login_at FROM admin_users WHERE id = $1',
    [claims.sub],
  );
  const admin = rows[0];
  if (!admin || !admin.is_active || admin.token_version !== claims.tv) {
    throw unauthorized('Your session is no longer valid.', 'session_revoked');
  }
  req.admin = admin;
  next();
}

export const requireRole = (...roles) => (req, res, next) => {
  if (!roles.includes(req.admin?.role)) throw forbidden();
  next();
};

/**
 * Requires a signed-in dealer whose account is still active. Because status and
 * token version are checked on every request, suspending or revoking a dealer
 * takes effect immediately, not when the access token expires.
 */
export async function requireDealer(req, res, next) {
  const claims = readClaims(req, 'dealer');
  const { rows } = await query('SELECT * FROM dealers WHERE id = $1', [claims.sub]);
  const dealer = rows[0];
  if (!dealer || dealer.token_version !== claims.tv) {
    throw unauthorized('Your session is no longer valid.', 'session_revoked');
  }
  if (dealer.status !== 'active') {
    throw new HttpError(403, 'This account is not active.', { code: `account_${dealer.status}` });
  }
  req.dealer = dealer;
  next();
}

/** A temporary password only unlocks the profile and the change-password call. */
export function requirePasswordChanged(req, res, next) {
  if (req.dealer.must_change_password) {
    throw new HttpError(403, 'Change your temporary password to continue.', { code: 'password_change_required' });
  }
  next();
}
