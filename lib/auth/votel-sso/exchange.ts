// Core logic for POST /api/auth/votel/exchange and the code redemption step. Framework-free so it is unit-testable
// with locally generated keys and an in-memory store. The route files only translate HTTP <-> these functions.
//
// Trust model: a verified token proves "this app user (issuer+sub) is signed in to Growth Suite Connect". It does NOT
// authorize anything by itself. Authorization = explicit local membership (issuer, sub, school) AND an explicit
// company->school mapping that the token's company_ids actually include. Email, name, labels and
// company_access_level are advisory display values and never grant access or roles.

import crypto from 'node:crypto';
import type { JWTVerifyGetKey } from 'jose';
import type { VotelSsoConfig } from './config.ts';
import { verifyVotelIdentity } from './verify.ts';
import type { SchoolRef, SsoStore } from './types.ts';

export const LIMITS = { ipPer10Min: 30, subPer10Min: 20, windowS: 600 };
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const hashSub = (issuer: string, sub: string) => sha(`${issuer}\n${sub}`).slice(0, 32);

export interface HttpResult { status: number; body: Record<string, unknown>; headers?: Record<string, string> }
const fail = (status: number, error: string, headers?: Record<string, string>): HttpResult => ({ status, body: { error }, headers });

export interface ExchangeInput {
  config: VotelSsoConfig; keys: JWTVerifyGetKey; store: SsoStore;
  contentType: string | null; origin: string | null; ip: string | null;
  body: unknown; bearer?: string | null; nowS?: number;
}

export function originAllowed(config: VotelSsoConfig, origin: string | null): boolean {
  if (origin === null) return config.allowServerToServer;
  return config.allowedOrigins.includes(origin);
}

export async function handleExchange(i: ExchangeInput): Promise<HttpResult> {
  const { config, store } = i;
  const ip = i.ip;
  // CSRF / confused-deputy hardening: JSON only (a cross-site <form> cannot send it without CORS preflight) + exact Origin match.
  if (!i.contentType || !/^application\/json\b/i.test(i.contentType)) return fail(415, 'unsupported_media_type');
  if (!originAllowed(config, i.origin)) { await store.recordEvent({ event: 'exchange', outcome: 'untrusted_origin', ip }); return fail(403, 'forbidden_origin'); }
  if (ip && (await store.countEvents({ ip }, 'exchange', LIMITS.windowS)) >= LIMITS.ipPer10Min) return fail(429, 'rate_limited', { 'Retry-After': '60' });
  await store.recordEvent({ event: 'exchange', outcome: 'attempt', ip });

  const b = (i.body && typeof i.body === 'object' ? i.body : {}) as Record<string, unknown>;
  // Preferred: Authorization: Bearer <identity token> (Votel-supported). The body field is accepted as a fallback only.
  const v = await verifyVotelIdentity(i.bearer ?? b.token, config, i.keys, i.nowS);
  if (!v.ok) {
    await store.recordEvent({ event: 'exchange', outcome: `reject:${v.reason}`, ip });
    if (v.reason === 'jwks_unavailable') return fail(503, 'sso_unavailable', { 'Retry-After': '5' }); // availability, not a verdict; no session
    return fail(401, 'invalid_token');
  }
  const id = v.identity;
  const subHash = hashSub(id.issuer, id.sub);
  if ((await store.countEvents({ subHash }, 'exchange', LIMITS.windowS)) >= LIMITS.subPer10Min) return fail(429, 'rate_limited', { 'Retry-After': '60' });

  // Replay: each token (jti) is accepted exactly once. Recorded BEFORE any membership work so a concurrent replay cannot race.
  const fresh = await store.claimJti(id.issuer, id.jti, id.exp);
  if (!fresh) { await store.recordEvent({ event: 'exchange', outcome: 'reject:replay', subHash, ip }); return fail(401, 'invalid_token'); }

  const schools = await store.authorizedSchools(id.issuer, id.sub, id.companyIds);
  if (schools.length === 0) {
    // New / unlinked / revoked users get nothing: no school list, no names, no hints about which schools exist.
    await store.recordEvent({ event: 'exchange', outcome: 'no_membership', subHash, ip });
    return fail(403, 'no_school_access');
  }
  const bindingHash = typeof b.binding === 'string' && b.binding.length >= 16 && b.binding.length <= 256 ? sha(b.binding) : null;
  await store.recordEvent({ event: 'exchange', outcome: schools.length === 1 ? 'ok' : 'ok_multi', subHash, ip });

  if (schools.length === 1) {
    const code = await store.issueCode({ kind: 'session', issuer: id.issuer, sub: id.sub, schoolId: schools[0].id, allowedSchoolIds: [schools[0].id], bindingHash, ttlS: config.codeTtlS });
    return { status: 200, body: { status: 'ok', code, expires_in: config.codeTtlS } };
  }
  // Several authorized schools and the current Votel subaccount cannot be verified from the token: let the user choose.
  // The (client-supplied, unverified) subaccount hint may only PRE-SELECT among already-authorized schools; it never skips selection.
  const hint = typeof b.school_hint === 'string' ? b.school_hint : null;
  const pre = hint ? schools.filter((s) => s.votelSubaccountId === hint) : [];
  const code = await store.issueCode({ kind: 'selection', issuer: id.issuer, sub: id.sub, schoolId: null, allowedSchoolIds: schools.map((s) => s.id), bindingHash, ttlS: config.codeTtlS });
  return { status: 200, body: { status: 'select_school', code, expires_in: config.codeTtlS, schools: schools.map((s) => ({ id: s.id, name: s.name })), preselected: pre.length === 1 ? pre[0].id : null } };
}

export interface RedeemInput {
  config: VotelSsoConfig; store: SsoStore; contentType: string | null; origin: string | null; ownOrigin: string; ip: string | null;
  body: unknown;
}
/** Same-origin dashboard path for the post-login navigation; anything else falls back to the school home. */
export function safeNextPath(next: unknown, ghlLocationId: string): string {
  const home = `/school/${encodeURIComponent(ghlLocationId)}?chrome=embed`;
  if (typeof next !== 'string' || next.length > 500 || !next.startsWith('/') || next.startsWith('//') || next.includes('\\') || next.split(/[?#]/)[0].split('/').includes('..') || /[\u0000-\u001f]/.test(next)) return home;
  const prefix = `/school/${encodeURIComponent(ghlLocationId)}`;
  const path = next.split(/[?#]/)[0];
  if (path !== prefix && !path.startsWith(prefix + '/')) return home;
  return next.includes('chrome=') ? next : next + (next.includes('?') ? '&' : '?') + 'chrome=embed';
}

export type RedeemOk = { status: 200; school: SchoolRef; issuer: string; sub: string };

/** Redeems a handoff code for a session. POST only, code in the body (never a URL), exact Origin check, single use. */
export async function handleRedeem(i: RedeemInput): Promise<HttpResult | RedeemOk> {
  const { config, store } = i;
  if (!i.contentType || !/^application\/json\b/i.test(i.contentType)) return fail(415, 'unsupported_media_type');
  // Browser handoff POSTs come from our own origin (dashboard page) or the exact app origin; anything else is refused.
  if (!i.origin || (i.origin !== i.ownOrigin && !config.allowedOrigins.includes(i.origin))) { await store.recordEvent({ event: 'redeem', outcome: 'untrusted_origin', ip: i.ip }); return fail(403, 'forbidden_origin'); }
  if (i.ip && (await store.countEvents({ ip: i.ip }, 'redeem', LIMITS.windowS)) >= LIMITS.ipPer10Min) return fail(429, 'rate_limited', { 'Retry-After': '60' });
  await store.recordEvent({ event: 'redeem', outcome: 'attempt', ip: i.ip });
  const b = (i.body && typeof i.body === 'object' ? i.body : {}) as Record<string, unknown>;
  if (typeof b.code !== 'string' || b.code.length < 20 || b.code.length > 200) return fail(400, 'bad_request');
  const bindingHash = typeof b.binding === 'string' && b.binding.length >= 16 && b.binding.length <= 256 ? sha(b.binding) : null;
  const c = await store.redeemCode(b.code, bindingHash);
  if (!c) { await store.recordEvent({ event: 'redeem', outcome: 'reject:code', ip: i.ip }); return fail(401, 'invalid_code'); }
  let schoolId = c.schoolId;
  if (c.kind === 'selection') {
    const chosen = typeof b.school_id === 'string' ? b.school_id : null;
    if (!chosen || !c.allowedSchoolIds.includes(chosen)) { await store.recordEvent({ event: 'redeem', outcome: 'reject:school_not_allowed', subHash: hashSub(c.issuer, c.sub), ip: i.ip }); return fail(403, 'no_school_access'); }
    schoolId = chosen;
  }
  if (!schoolId) return fail(401, 'invalid_code');
  // Membership is re-checked at redemption, so a grant revoked after the exchange never becomes a session.
  const school = await store.stillAuthorized(c.issuer, c.sub, schoolId);
  if (!school) { await store.recordEvent({ event: 'redeem', outcome: 'reject:revoked', subHash: hashSub(c.issuer, c.sub), ip: i.ip }); return fail(403, 'no_school_access'); }
  await store.recordEvent({ event: 'redeem', outcome: 'ok', subHash: hashSub(c.issuer, c.sub), ip: i.ip });
  return { status: 200, school, issuer: c.issuer, sub: c.sub };
}
