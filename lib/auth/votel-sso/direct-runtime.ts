// Direct Votel sidebar SSO runtime (staging only, flag-gated, deny-by-default). Server-only.
// Glue: registry -> signature/binding -> live staff verification (school-level API credential) -> opaque session.
import { query } from '@/lib/db';
import { selectByRegistry, bindVerified, configFor, authorizeStaff, votelStaffDirectory, type Integration, type AuthzResult } from './authz';
import { issueSession, validateSession, hashId, SESSION_LIMITS, type SessionRecord } from './direct-session';
import { loadRegistry, pgAuthzStore, pgSessionStore, audit } from './pg-authz-store';
import { verifyMenuSso, fingerprintOf } from './menu-sso';
import { pgMenuStore } from './menu-sso-store';

export const directSsoEnabled = (env: Record<string, string | undefined> = process.env) =>
  env.VOTEL_DIRECT_SSO_ENABLED === 'true' && env.GS_ENVIRONMENT === 'staging';          // never outside staging

const SECRET_REF = /^VOTEL_SSO_SECRET_[A-Z0-9_]{1,60}$/;
const API_REF = /^VOTEL_API_KEY(_[A-Z0-9_]{1,60})?$/;
export const resolveSecretRef = (ref: string) => (SECRET_REF.test(ref) ? process.env[ref] ?? null : null);

/** Read-only call with the school's own API credential (by reference). 2.5 s timeout; errors surface as thrown => fail closed. */
async function fetchVotel(path: string, credRef: string): Promise<{ status: number; body: unknown }> {
  if (!API_REF.test(credRef)) throw new Error('bad_credential_ref');
  const key = process.env[credRef]; if (!key) throw new Error('credential_missing');
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 2500);
  try {
    const r = await fetch(`https://app.votel.ai/api${path}`, { method: 'GET', headers: { 'X-API-Key': key, Accept: 'application/json' }, signal: ctl.signal, cache: 'no-store' });
    return { status: r.status, body: await r.json().catch(() => null) };
  } finally { clearTimeout(t); }
}
const directory = votelStaffDirectory(fetchVotel);

export const SESSION_JWT_VIA = 'votel-direct' as const;
const nowS = () => Math.floor(Date.now() / 1000);

export type Established = { status: number; body: Record<string, unknown>; session?: { id: string; record: SessionRecord; locationId: string } };

export async function establishDirectSession(a: { token: string; messageOrigin: string | null; ip: string | null; now?: number }): Promise<Established> {
  const now = a.now ?? nowS();
  const deny = (status: number, reason: string, ctx: { tenant?: string; user?: string; school?: string } = {}): Established => {
    void audit({ tenant: ctx.tenant, user: ctx.user, schoolId: ctx.school, decision: 'deny', reason }, fingerprintOf);
    return { status, body: { error: status === 403 ? 'forbidden' : 'unauthorized' } };           // generic outward error
  };
  const parent = process.env.VOTEL_MENU_SSO_PARENT_ORIGIN;
  if (!parent || !/^https:\/\/[^/]+$/.test(parent)) return deny(503, 'parent_origin_unconfigured');
  const reg = await loadRegistry();
  const sel = await selectByRegistry(a.token, reg, now, resolveSecretRef);
  if (!sel.ok) return deny(401, `registry_${sel.reason}`);
  let c: Record<string, unknown> = {};
  try { c = JSON.parse(Buffer.from(a.token.split('.')[1], 'base64url').toString('utf8')); } catch { return deny(401, 'payload_unreadable'); }    // signature already verified for these bytes
  if (typeof c.tenant_id !== 'string' || typeof c.item_id !== 'string' || typeof c.aud !== 'string' || typeof c.user_id !== 'string' || typeof c.user_role !== 'string') return deny(401, 'claims_missing');
  const integ = bindVerified(sel.integrationsMatched, { tenant_id: c.tenant_id, item_id: c.item_id, aud: c.aud });
  if (!integ) return deny(403, 'unknown_tenant_or_binding', { tenant: c.tenant_id });
  // Full Phase-1 checks (issuer, expiry, lifetime, impersonation, exact binding, atomic jti replay, rate limits) against THIS integration.
  const v = await verifyMenuSso({ config: configFor(integ, sel.secret, parent), store: pgMenuStore, token: a.token, messageOrigin: a.messageOrigin, ip: a.ip, nowS: now });
  if (!v.report.verified_for_access) return deny(401, `phase1_${v.report.reason ?? 'failed'}`, { tenant: c.tenant_id, user: c.user_id });
  const z = await authorizeStaff({ integration: integ, claims: { tenant_id: c.tenant_id, user_id: c.user_id, user_role: c.user_role }, directory, store: pgAuthzStore, nowS: now });
  if (!z.allow) return deny(403, z.reason, { tenant: c.tenant_id, user: c.user_id, school: integ.schoolId });
  const { rows } = await query<{ ghl_location_id: string }>(`SELECT ghl_location_id FROM schools WHERE id = $1`, [z.schoolId]);
  if (!rows[0]) return deny(403, 'school_missing', { tenant: c.tenant_id, user: c.user_id, school: z.schoolId });
  const s = await issueSession(pgSessionStore, { tenantId: c.tenant_id, userId: c.user_id, schoolId: z.schoolId, integrationId: integ.id, capabilities: z.capabilities, nowS: now });
  void audit({ tenant: c.tenant_id, user: c.user_id, schoolId: z.schoolId, decision: 'allow', reason: 'session_established', ageS: z.snapshotAgeS }, fingerprintOf);
  return { status: 200, body: { status: 'ok' }, session: { id: s.id, record: s.record, locationId: rows[0].ghl_location_id } };
}

async function recheck(s: SessionRecord, requireSensitiveLive: boolean): Promise<AuthzResult> {
  const reg = await loadRegistry(); const integ = reg.find((i) => i.id === s.integrationId);
  if (!integ) return { allow: false, reason: 'integration_gone' };
  // The user's CURRENT role comes from Votel (directory lookup compares it with itself via claims below).
  const d = await directory.lookup(integ, s.userId, nowS());
  if (!d.ok) return { allow: false, reason: `directory_${d.reason}` };
  return authorizeStaff({ integration: integ, claims: { tenant_id: s.tenantId, user_id: s.userId, user_role: d.snapshot.role }, directory, store: pgAuthzStore, nowS: nowS(), requireSensitiveLive });
}

/** Used by verifySchoolSession on EVERY verification: expiry, revocation, cross-school binding and periodic live membership recheck. */
export async function directSessionCheck(claims: { dsid?: string; school_id: string }, o: { force?: boolean; sensitive?: boolean } = {}): Promise<{ ok: boolean; caps: string[] }> {
  try {
    if (!directSsoEnabled() || !claims.dsid) return { ok: false, caps: [] };
    const v = await validateSession({ store: pgSessionStore, cookieValue: claims.dsid, nowS: nowS(), requestedSchoolId: claims.school_id, forceRecheck: o.force || o.sensitive, recheck: (s) => recheck(s, !!o.sensitive) });
    return v.ok ? { ok: true, caps: v.capabilities } : { ok: false, caps: [] };
  } catch { return { ok: false, caps: [] }; }   // fail closed
}

export async function revokeDirectSession(dsid: string): Promise<void> {
  await pgSessionStore.update(hashId(dsid), { revokedAtS: nowS(), revokeReason: 'logout' });
}
export { SESSION_LIMITS };
export type { Integration };
