// Phase 3 (staging, flag-gated): opaque embedded session for direct Votel SSO. The Votel token is never stored or
// placed in the cookie. Every validation re-checks expiry, revocation, cross-school binding and (periodically) live membership.
import { createHash, randomBytes } from 'node:crypto';
import type { AuthzResult } from './authz.ts';

export const SESSION_LIMITS = { idleS: 1800, absoluteS: 28800, recheckS: 300, maxPerUser: 5 };
export const COOKIE_NAME = '__Host-gs_votel_session';

export interface SessionRecord {
  idHash: string; tenantId: string; userId: string; schoolId: string; integrationId: string; capabilities: string[];
  createdAtS: number; lastSeenS: number; lastRecheckS: number; absoluteExpS: number; revokedAtS: number | null; revokeReason: string | null;
}
export interface SessionStore {
  insert(r: SessionRecord): Promise<void>;
  get(idHash: string): Promise<SessionRecord | null>;
  update(idHash: string, patch: Partial<SessionRecord>): Promise<void>;
  activeFor(tenantId: string, userId: string): Promise<SessionRecord[]>;
  revokeWhere(f: { tenantId?: string; userId?: string; schoolId?: string; integrationId?: string }, reason: string, nowS: number): Promise<number>;
}
export const hashId = (id: string) => createHash('sha256').update(id).digest('hex');

export async function issueSession(store: SessionStore, a: { tenantId: string; userId: string; schoolId: string; integrationId: string; capabilities: string[]; nowS: number }) {
  const id = randomBytes(32).toString('base64url');
  const rec: SessionRecord = { idHash: hashId(id), tenantId: a.tenantId, userId: a.userId, schoolId: a.schoolId, integrationId: a.integrationId, capabilities: a.capabilities,
    createdAtS: a.nowS, lastSeenS: a.nowS, lastRecheckS: a.nowS, absoluteExpS: a.nowS + SESSION_LIMITS.absoluteS, revokedAtS: null, revokeReason: null };
  await store.insert(rec);
  // Repeated sidebar launches / many tabs: keep at most N live sessions per tenant-scoped user (oldest revoked).
  const live = (await store.activeFor(a.tenantId, a.userId)).sort((x, y) => y.createdAtS - x.createdAtS);
  for (const old of live.slice(SESSION_LIMITS.maxPerUser)) await store.update(old.idHash, { revokedAtS: a.nowS, revokeReason: 'session_cap' });
  return { id, record: rec };
}

/** Partitioned (CHIPS) cookie so it works in a cross-site iframe under third-party-cookie restrictions. */
export function buildSessionCookie(id: string | null, maxAgeS = SESSION_LIMITS.absoluteS): string {
  return `${COOKIE_NAME}=${id ?? ''}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=${id ? maxAgeS : 0}`;
}

export type Validation =
  | { ok: true; session: SessionRecord; capabilities: string[] }
  | { ok: false; reason: 'no_session' | 'expired_idle' | 'expired_absolute' | 'revoked' | 'cross_school' | 'recheck_denied' };

export async function validateSession(a: {
  store: SessionStore; cookieValue: string | null | undefined; nowS: number; requestedSchoolId?: string;
  recheck: (s: SessionRecord) => Promise<AuthzResult>;   // live membership/permission re-evaluation (Phase 2)
  forceRecheck?: boolean;                                  // sensitive operations
}): Promise<Validation> {
  if (!a.cookieValue) return { ok: false, reason: 'no_session' };
  const idHash = hashId(a.cookieValue);
  const s = await a.store.get(idHash);
  if (!s) return { ok: false, reason: 'no_session' };
  if (s.revokedAtS !== null) return { ok: false, reason: 'revoked' };
  if (a.nowS >= s.absoluteExpS) return { ok: false, reason: 'expired_absolute' };
  if (a.nowS - s.lastSeenS > SESSION_LIMITS.idleS) return { ok: false, reason: 'expired_idle' };
  if (a.requestedSchoolId !== undefined && a.requestedSchoolId !== s.schoolId) return { ok: false, reason: 'cross_school' };
  let caps = s.capabilities;
  if (a.forceRecheck || a.nowS - s.lastRecheckS >= SESSION_LIMITS.recheckS) {
    const r = await a.recheck(s);
    if (!r.allow || r.schoolId !== s.schoolId) { await a.store.update(idHash, { revokedAtS: a.nowS, revokeReason: 'recheck_denied' }); return { ok: false, reason: 'recheck_denied' }; }
    caps = r.capabilities; await a.store.update(idHash, { lastRecheckS: a.nowS, capabilities: caps });
  }
  await a.store.update(idHash, { lastSeenS: a.nowS });
  return { ok: true, session: { ...s, lastSeenS: a.nowS, capabilities: caps }, capabilities: caps };
}
export const can = (v: Validation, feature: string) => v.ok && v.capabilities.includes(feature);
