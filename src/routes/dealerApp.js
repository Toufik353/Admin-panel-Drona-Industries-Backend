import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { query, withTransaction } from '../db.js';
import { audit } from '../lib/audit.js';
import { HttpError, badRequest, notFound, parse, unauthorized } from '../lib/errors.js';
import { hashPassword, passwordSchema, verifyPassword } from '../lib/security.js';
import { requireDealer } from '../middleware/auth.js';
import { serializeDealerSelf } from '../services/dealers.js';
import { CURRENT_PRICE_LIST_SQL, loadPriceList } from '../services/priceLists.js';
import {
  accessTokenFor,
  issueRefreshToken,
  revokeAllSessions,
  revokeRefreshToken,
  rotateRefreshToken,
} from '../services/sessions.js';
import { makeAuthLimiter } from './adminAuth.js';

/**
 * API consumed by the Dealer Mobile App. Every data route is scoped to the
 * dealer identified by the access token; there is no way to address another
 * dealer's record.
 */
const router = Router();
// Dealers often share an office or carrier IP, so this is looser than the admin limit.
const loginLimiter = makeAuthLimiter(100);

const STATUS_MESSAGES = {
  pending: 'Your account is not activated yet. Use the invitation link you were sent.',
  inactive: 'Your account has been deactivated. Please contact the company.',
  suspended: 'Your account has been suspended. Please contact the company.',
};

const blocked = (status) => new HttpError(403, STATUS_MESSAGES[status], { code: `account_${status}` });

const dealerActor = (d) => ({
  actorType: 'dealer',
  actorId: d.id,
  actorLabel: `${d.business_name} (${d.dealer_code})`,
  dealerId: d.id,
});

async function sessionResponse(req, dealer) {
  const refresh = await issueRefreshToken(null, 'dealer', dealer.id, req);
  return {
    accessToken: accessTokenFor('dealer', dealer),
    expiresIn: config.accessTokenTtlSeconds,
    refreshToken: refresh.token,
    refreshTokenExpiresAt: refresh.expiresAt,
    dealer: serializeDealerSelf(dealer),
  };
}

router.post('/auth/login', loginLimiter, async (req, res) => {
  const body = parse(
    z.object({
      identifier: z.string().trim().min(3, 'Enter your email or mobile number.').max(200),
      password: z.string().min(1, 'Enter your password.').max(200),
    }),
    req.body,
  );
  const { rows } = await query('SELECT * FROM dealers WHERE email = $1 OR mobile = $1 LIMIT 1', [body.identifier.toLowerCase()]);
  const dealer = rows[0];
  const ok = await verifyPassword(body.password, dealer?.password_hash);
  // Unknown accounts, wrong passwords and never-activated accounts all get the same answer.
  if (!ok) throw unauthorized('Incorrect login details.', 'invalid_credentials');
  if (dealer.status !== 'active') throw blocked(dealer.status);

  const { rows: updated } = await query('UPDATE dealers SET last_login_at = now() WHERE id = $1 RETURNING *', [dealer.id]);
  await audit(null, { req, ...dealerActor(dealer), action: 'dealer.login', summary: `${dealer.business_name} signed in to the app` });
  res.json(await sessionResponse(req, updated[0]));
});

router.post('/auth/refresh', async (req, res) => {
  const { refreshToken } = parse(z.object({ refreshToken: z.string().min(20).max(200) }), req.body);
  const rotated = await rotateRefreshToken('dealer', refreshToken, req);
  if (!rotated) throw unauthorized('Please sign in again.', 'session_expired');
  const { rows } = await query('SELECT * FROM dealers WHERE id = $1', [rotated.subjectId]);
  const dealer = rows[0];
  if (!dealer || dealer.status !== 'active') {
    await revokeRefreshToken('dealer', rotated.token);
    throw dealer ? blocked(dealer.status) : unauthorized('Please sign in again.', 'session_expired');
  }
  res.json({
    accessToken: accessTokenFor('dealer', dealer),
    expiresIn: config.accessTokenTtlSeconds,
    refreshToken: rotated.token,
    refreshTokenExpiresAt: rotated.expiresAt,
    dealer: serializeDealerSelf(dealer),
  });
});

router.post('/auth/logout', async (req, res) => {
  const { refreshToken } = parse(z.object({ refreshToken: z.string().min(20).max(200) }), req.body);
  await revokeRefreshToken('dealer', refreshToken);
  res.status(204).end();
});

router.post('/auth/change-password', requireDealer, async (req, res) => {
  const body = parse(z.object({ currentPassword: z.string().min(1).max(200), newPassword: passwordSchema }), req.body);
  if (!(await verifyPassword(body.currentPassword, req.dealer.password_hash))) {
    throw badRequest('Your current password is incorrect.', { currentPassword: 'Your current password is incorrect.' });
  }
  if (body.currentPassword === body.newPassword) {
    throw badRequest('Choose a different password.', { newPassword: 'The new password must differ from the current one.' });
  }
  const passwordHash = await hashPassword(body.newPassword);
  const dealer = await withTransaction(async (db) => {
    await db.query('UPDATE dealers SET password_hash = $1, must_change_password = false, updated_at = now() WHERE id = $2', [
      passwordHash,
      req.dealer.id,
    ]);
    await revokeAllSessions(db, 'dealer', req.dealer.id);
    await audit(db, {
      req,
      ...dealerActor(req.dealer),
      action: 'dealer.password_changed',
      summary: `${req.dealer.business_name} changed their password`,
    });
    const fresh = await db.query('SELECT * FROM dealers WHERE id = $1', [req.dealer.id]);
    return fresh.rows[0];
  });
  res.json(await sessionResponse(req, dealer));
});

router.get('/me', requireDealer, (req, res) => res.json({ dealer: serializeDealerSelf(req.dealer) }));

/** A temporary password only unlocks the profile and the change-password call. */
function requirePasswordChanged(req, res, next) {
  if (req.dealer.must_change_password) {
    throw new HttpError(403, 'Change your temporary password to continue.', { code: 'password_change_required' });
  }
  next();
}

router.get('/price-list', requireDealer, requirePasswordChanged, async (req, res) => {
  const { rows } = await query(CURRENT_PRICE_LIST_SQL);
  if (!rows[0]) throw notFound('No price list has been published yet.');
  const list = await loadPriceList(rows[0].id);
  // Internal bookkeeping (who imported it, source file) is not sent to dealers.
  const { createdByName, publishedByName, sourceFilename, sourceSheet, status, createdAt, ...publicList } = list;
  res.json({ priceList: publicList });
});

export default router;
