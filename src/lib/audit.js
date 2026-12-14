import { pool } from '../db.js';
import { clientIp } from './security.js';

/**
 * Writes one audit-trail entry.
 * @param {{query: Function}|null} db transaction client, or null to use the pool
 * @param {{
 *   req?: import('express').Request,
 *   actorType?: 'admin'|'dealer'|'system', actorId?: string, actorLabel?: string,
 *   action: string, dealerId?: string|null, summary: string, changes?: object|null
 * }} entry When actor fields are omitted the signed-in admin on req is used.
 */
export async function audit(db, entry) {
  const admin = entry.req?.admin;
  const actorType = entry.actorType || (admin ? 'admin' : 'system');
  const actorId = entry.actorId ?? admin?.id ?? null;
  const actorLabel = entry.actorLabel ?? (admin ? `${admin.name} (${admin.email})` : null);
  await (db || pool).query(
    `INSERT INTO audit_logs (actor_type, actor_id, actor_label, action, dealer_id, summary, changes, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      actorType,
      actorId,
      actorLabel,
      entry.action,
      entry.dealerId || null,
      entry.summary,
      entry.changes ? JSON.stringify(entry.changes) : null,
      entry.req ? clientIp(entry.req) : null,
    ],
  );
}

/** Human-readable names for every action the system records. */
export const AUDIT_ACTIONS = {
  'dealer.created': 'Dealer created',
  'dealer.updated': 'Dealer information updated',
  'dealer.activated': 'Dealer activated',
  'dealer.deactivated': 'Dealer deactivated',
  'dealer.suspended': 'Dealer suspended',
  'dealer.invite_sent': 'Invitation issued',
  'dealer.password_reset': 'Dealer password reset',
  'dealer.access_revoked': 'Mobile access revoked',
  'dealer.document_uploaded': 'Document uploaded',
  'dealer.document_deleted': 'Document deleted',
  'dealer.photo_updated': 'Profile photo updated',
  'dealer.account_activated': 'Dealer accepted invitation',
  'dealer.login': 'Dealer signed in',
  'dealer.logout': 'Dealer signed out',
  'dealer.password_changed': 'Dealer changed password',
  'admin.login': 'Admin signed in',
  'admin.logout': 'Admin signed out',
  'admin.created': 'Admin user created',
  'admin.updated': 'Admin user updated',
  'admin.password_changed': 'Admin password changed',
  'admin.password_reset': 'Admin password reset',
  'price_list.imported': 'Price list imported',
  'price_list.published': 'Price list published',
  'price_list.unpublished': 'Price list unpublished',
  'price_list.deleted': 'Price list deleted',
};
