// Verification of a Votel Web App identity token (ES256 JWT, 15 min). Pure: the key source is injected so
// tests use locally generated keys and production uses the remote JWKS pinned in config.

import { createRemoteJWKSet, jwtVerify, errors } from 'jose';
import type { JWTVerifyGetKey } from 'jose';
import type { VotelSsoConfig } from './config.ts';

export interface VotelIdentity {
  issuer: string; sub: string; jti: string; exp: number; iat: number;
  email: string | null; name: string | null;           // display only — NEVER used to identify or authorize
  companyIds: string[]; labels: string[]; companyAccessLevel: string | null; // advisory only
}
export type VerifyFailure = 'malformed' | 'invalid_signature' | 'bad_issuer' | 'bad_audience' | 'expired' | 'missing_claims' | 'too_long_lived' | 'jwks_unavailable' | 'invalid';
export type VerifyResult = { ok: true; identity: VotelIdentity } | { ok: false; reason: VerifyFailure };

export const MAX_TOKEN_LIFETIME_S = 15 * 60 + 60; // documented 15 min + 60 s skew allowance
const MAX_TOKEN_CHARS = 8192;

/** Remote JWKS pinned to the configured URL. Short timeout; jose caches keys and applies a cooldown on refetch. */
export function remoteKeySource(config: Pick<VotelSsoConfig, 'jwksUrl'>): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(config.jwksUrl), { timeoutDuration: 3000, cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 }) as unknown as JWTVerifyGetKey;
}

const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);

export async function verifyVotelIdentity(token: unknown, config: VotelSsoConfig, keys: JWTVerifyGetKey, nowS = Math.floor(Date.now() / 1000)): Promise<VerifyResult> {
  if (typeof token !== 'string' || token.length < 20 || token.length > MAX_TOKEN_CHARS || token.split('.').length !== 3) return { ok: false, reason: 'malformed' };
  try {
    const { payload } = await jwtVerify(token, keys, { issuer: config.issuer, audience: config.audience, algorithms: ['ES256'], currentDate: new Date(nowS * 1000), clockTolerance: 5 });
    const sub = str(payload.sub); const jti = str(payload.jti);
    const exp = typeof payload.exp === 'number' ? payload.exp : null; const iat = typeof payload.iat === 'number' ? payload.iat : null;
    if (!sub || !jti || exp === null || iat === null) return { ok: false, reason: 'missing_claims' };
    if (exp - iat > MAX_TOKEN_LIFETIME_S || iat > nowS + 60) return { ok: false, reason: 'too_long_lived' };
    const ids = Array.isArray(payload.company_ids) ? (payload.company_ids as unknown[]).map((x) => String(x)).filter(Boolean) : [];
    return { ok: true, identity: {
      issuer: config.issuer, sub, jti, exp, iat,
      email: str(payload.email), name: str(payload.name),
      companyIds: [...new Set(ids)], labels: Array.isArray(payload.labels) ? (payload.labels as unknown[]).map(String) : [],
      companyAccessLevel: str(payload.company_access_level),
    } };
  } catch (e) {
    if (e instanceof errors.JWTExpired) return { ok: false, reason: 'expired' };
    if (e instanceof errors.JWTClaimValidationFailed) {
      if (e.claim === 'iss') return { ok: false, reason: 'bad_issuer' };
      if (e.claim === 'aud') return { ok: false, reason: 'bad_audience' };
      return { ok: false, reason: 'missing_claims' };
    }
    if (e instanceof errors.JWSSignatureVerificationFailed || e instanceof errors.JOSEAlgNotAllowed || e instanceof errors.JWKSNoMatchingKey || e instanceof errors.JWKSMultipleMatchingKeys) return { ok: false, reason: 'invalid_signature' };
    if (e instanceof errors.JWKSTimeout || (e instanceof errors.JOSEError && e.code === 'ERR_JOSE_GENERIC' && /JWKS|fetch/i.test(e.message))) return { ok: false, reason: 'jwks_unavailable' };
    if (e instanceof errors.JWKSInvalid) return { ok: false, reason: 'jwks_unavailable' };
    if (e instanceof errors.JWSInvalid || e instanceof errors.JWTInvalid) return { ok: false, reason: 'malformed' };
    // Network-level failures from the key source (fetch/TypeError/etc.) are an availability problem, not a verdict on the token.
    if (!(e instanceof errors.JOSEError)) return { ok: false, reason: 'jwks_unavailable' };
    return { ok: false, reason: 'invalid' };
  }
}
