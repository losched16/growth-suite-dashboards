// Trusted configuration for the Votel native-app SSO bridge ("Growth Suite Connect").
// Fail closed: any missing/invalid value => the bridge is unusable (returns a typed error, never a default).
// Values come ONLY from server env; nothing here is read from a request.

export interface VotelSsoConfig {
  issuer: string;            // e.g. https://<platform>/api/app-backend/<app public id>
  audience: string;          // e.g. app:<app public id>
  jwksUrl: string;           // MUST be https and (by default) under the issuer
  allowedOrigins: string[];  // exact origins of the native app frontend, https only
  trustedAppId: string;      // <app public id>; must match the issuer path and the audience
  allowServerToServer: boolean; // accept exchange calls without an Origin header (app server function)
  sessionTtlS: number;       // SSO session lifetime (<= 15 min default: matches token staleness window)
  codeTtlS: number;          // handoff code lifetime
}

export type ConfigResult = { ok: true; config: VotelSsoConfig } | { ok: false; reason: string };
type Env = Record<string, string | undefined>;

/** Disabled by default; never on in production. Staging-only gate mirrors votelAdminEnabled(). */
export function votelSsoEnabled(env: Env = process.env): boolean {
  if (env.VERCEL_ENV === 'production') return false;
  return env.VOTEL_SSO_ENABLED === 'true';
}

const httpsUrl = (v: string): URL | null => { try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password ? u : null; } catch { return null; } };

export function loadVotelSsoConfig(env: Env = process.env): ConfigResult {
  if (!votelSsoEnabled(env)) return { ok: false, reason: 'disabled' };
  const issuer = (env.VOTEL_SSO_ISSUER ?? '').trim().replace(/\/+$/, '');
  const audience = (env.VOTEL_SSO_AUDIENCE ?? '').trim();
  const jwksUrl = (env.VOTEL_SSO_JWKS_URL ?? '').trim();
  const trustedAppId = (env.VOTEL_SSO_APP_ID ?? '').trim();
  const origins = (env.VOTEL_SSO_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);

  if (!issuer || !audience || !jwksUrl || !trustedAppId || origins.length === 0) return { ok: false, reason: 'incomplete_config' };
  const iu = httpsUrl(issuer); const ju = httpsUrl(jwksUrl);
  if (!iu || !ju) return { ok: false, reason: 'non_https_config' };
  if (audience !== `app:${trustedAppId}`) return { ok: false, reason: 'audience_app_mismatch' };
  if (!iu.pathname.endsWith(`/${trustedAppId}`)) return { ok: false, reason: 'issuer_app_mismatch' };
  // The JWKS must live under the issuer: a client (or a config typo) can never point us at an arbitrary key host.
  if (ju.origin !== iu.origin || !ju.pathname.startsWith(iu.pathname + '/')) return { ok: false, reason: 'jwks_not_under_issuer' };
  const allowedOrigins: string[] = [];
  for (const o of origins) {
    const u = httpsUrl(o);
    if (!u || u.origin !== o.replace(/\/+$/, '') || o.includes('*')) return { ok: false, reason: 'bad_allowed_origin' };
    allowedOrigins.push(u.origin);
  }
  const ttl = Number(env.VOTEL_SSO_SESSION_TTL_S ?? 900);
  const codeTtl = Number(env.VOTEL_SSO_CODE_TTL_S ?? 60);
  if (!Number.isFinite(ttl) || ttl < 60 || ttl > 3600) return { ok: false, reason: 'bad_session_ttl' };
  if (!Number.isFinite(codeTtl) || codeTtl < 10 || codeTtl > 120) return { ok: false, reason: 'bad_code_ttl' };
  return { ok: true, config: { issuer, audience, jwksUrl, allowedOrigins, trustedAppId, allowServerToServer: env.VOTEL_SSO_ALLOW_SERVER_TO_SERVER === 'true', sessionTtlS: ttl, codeTtlS: codeTtl } };
}
