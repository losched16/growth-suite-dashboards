// Direct Votel sidebar ("custom Web Address" menu) SSO token verification — PHASE 1 DIAGNOSTIC ONLY.
// The parent (https://app.votel.ai) posts an HS256 JWT signed with a per-menu secret. This module proves the
// signature and the claim/binding contract and returns a REDACTED report. It never creates a session and never
// touches school data. The raw token, secret and signature are never logged, returned or stored.
//
// Trust rules: signing secret, expected issuer, expected audience, expected menu item id and supported roles come
// ONLY from server configuration. Nothing the token says about itself is trusted until the signature and every
// configured binding match, and any binding that is not configured keeps the result "not verified for access".

import crypto from 'node:crypto';
import { compactVerify, errors } from 'jose';

export type SecretEncoding = 'utf8' | 'base64' | 'base64url' | 'hex';
export interface MenuSsoConfig {
  secret: string;                 // VOTEL_MENU_SSO_SECRET (sensitive env)
  encoding: SecretEncoding | 'auto'; // 'auto' = DIAGNOSTIC discovery of which encoding verifies; pin one before use
  parentOrigin: string;           // exact trusted parent origin, e.g. https://app.votel.ai
  issuer: string;                 // expected iss (observed to equal the parent origin)
  audience: string | null;        // expected aud — unknown until proven; null => reported, not verified
  itemId: string | null;          // expected menu item_id (trusted Votel config) — null => reported, not verified
  itemIdFp: string | null;        // PROVISIONAL: sha256-12 of the item_id observed in a real launch; used only when itemId is null
  roles: string[];                // supported user_role values; empty => reported, not verified (fail closed)
  maxLifetimeS: number;
  allowImpersonation: boolean;    // default false
}
export type MenuCfgResult = { ok: true; config: MenuSsoConfig } | { ok: false; reason: string };
type Env = Record<string, string | undefined>;

export function menuSsoDiagnosticEnabled(env: Env = process.env): boolean {
  if (env.VERCEL_ENV === 'production' && env.DIAGNOSTIC_ONLY !== 'true') return false; // never on the real production app
  return env.VOTEL_MENU_SSO_DIAGNOSTIC_ENABLED === 'true';
}

export function loadMenuSsoConfig(env: Env = process.env): MenuCfgResult {
  if (!menuSsoDiagnosticEnabled(env)) return { ok: false, reason: 'disabled' };
  const secret = env.VOTEL_MENU_SSO_SECRET ?? '';
  if (secret.length < 16) return { ok: false, reason: 'secret_not_configured' };
  let parent: URL; try { parent = new URL((env.VOTEL_MENU_SSO_PARENT_ORIGIN ?? '').trim()); } catch { return { ok: false, reason: 'parent_origin_not_configured' }; }
  if (parent.protocol !== 'https:' || parent.origin !== (env.VOTEL_MENU_SSO_PARENT_ORIGIN ?? '').trim().replace(/\/+$/, '')) return { ok: false, reason: 'bad_parent_origin' };
  const enc = (env.VOTEL_MENU_SSO_SECRET_ENCODING ?? 'auto') as MenuSsoConfig['encoding'];
  if (!['utf8', 'base64', 'base64url', 'hex', 'auto'].includes(enc)) return { ok: false, reason: 'bad_secret_encoding' };
  const life = Number(env.VOTEL_MENU_SSO_MAX_LIFETIME_S ?? 900);
  if (!Number.isFinite(life) || life < 30 || life > 3600) return { ok: false, reason: 'bad_lifetime' };
  const opt = (v: string | undefined) => (v && v.trim() ? v.trim() : null);
  // Provisional item-id fingerprint pins are a staging-diagnostic aid ONLY; never accepted in production authentication.
  if (opt(env.VOTEL_MENU_SSO_ITEM_ID_FP) && !opt(env.VOTEL_MENU_SSO_ITEM_ID) && env.GS_ENVIRONMENT !== 'staging') return { ok: false, reason: 'provisional_item_pin_not_allowed' };
  return { ok: true, config: {
    secret, encoding: enc, parentOrigin: parent.origin, issuer: opt(env.VOTEL_MENU_SSO_ISSUER) ?? parent.origin,
    audience: opt(env.VOTEL_MENU_SSO_AUDIENCE), itemId: opt(env.VOTEL_MENU_SSO_ITEM_ID), itemIdFp: opt(env.VOTEL_MENU_SSO_ITEM_ID_FP)?.toLowerCase() ?? null,
    roles: (env.VOTEL_MENU_SSO_ROLES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    maxLifetimeS: life, allowImpersonation: env.VOTEL_MENU_SSO_ALLOW_IMPERSONATION === 'true',
  } };
}

export interface ReplayStore {
  /** true when (issuer, jti) is new and now recorded atomically; false => replay. */
  claim(issuer: string, jti: string, expiresAtS: number): Promise<boolean>;
  count(by: { ip?: string; subHash?: string }, windowS: number): Promise<number>;
  record(e: { outcome: string; subHash?: string | null; ip?: string | null }): Promise<void>;
}

const keyBytes = (s: string, enc: SecretEncoding): Uint8Array | null => {
  try {
    if (enc === 'utf8') return new TextEncoder().encode(s);
    if (enc === 'hex') return /^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0 ? Uint8Array.from(Buffer.from(s, 'hex')) : null;
    const b = Buffer.from(s, enc); return b.length >= 16 ? Uint8Array.from(b) : null;
  } catch { return null; }
};

export interface Candidate { name: string; bytes: Uint8Array }
/**
 * Key candidates for the configured secret. PINNED mode: exactly the one configured encoding, secret used verbatim.
 * 'auto' (diagnostic discovery only): every common encoding of the secret as pasted, of the whitespace-trimmed secret, and of
 * the trimmed secret with a leading "word_" prefix removed. Which candidate verifies is reported so ONE can be pinned.
 */
export function secretCandidates(secret: string, encoding: SecretEncoding | 'auto'): Candidate[] {
  const transforms: Array<[string, string]> = encoding === 'auto'
    ? [['as-is', secret], ['trimmed', secret.trim()], ['unprefixed', secret.trim().replace(/^[A-Za-z0-9]{1,12}_/, '')]]
    : [['as-is', secret]];
  const encs: SecretEncoding[] = encoding === 'auto' ? ['utf8', 'base64', 'base64url', 'hex'] : [encoding];
  const out: Candidate[] = []; const seen = new Set<string>();
  for (const [tn, tv] of transforms) for (const e of encs) {
    if (!tv) continue;
    const b = keyBytes(tv, e); if (!b) continue;
    const id = Buffer.from(b).toString('hex'); if (seen.has(id)) continue; seen.add(id);
    out.push({ name: tn === 'as-is' ? e : `${tn}+${e}`, bytes: b });
  }
  return out;
}

/** Non-secret facts about the configured secret (length, edge whitespace, character class). Never the value or a hash of it. */
export function secretShape(secret: string) {
  const t = secret.trim();
  const charset = /^[0-9a-fA-F]+$/.test(t) ? 'hex' : /^[A-Za-z0-9+/]+={0,2}$/.test(t) ? 'base64' : /^[A-Za-z0-9_-]+={0,2}$/.test(t) ? 'base64url' : /^[\x21-\x7e]+$/.test(t) ? 'printable-ascii' : 'other';
  const pm = /^[A-Za-z0-9]{1,12}_/.exec(t);
  return { length: secret.length, edge_whitespace: secret !== t, charset, has_word_prefix: !!pm, prefix_length: pm ? pm[0].length : 0, has_quotes: /^["'].*["']$/.test(t) };
}

/** Redacted description of a value: shape, length and a short non-reversible fingerprint (never the value). */
export function redact(v: unknown) {
  if (typeof v !== 'string') return { type: typeof v, present: v !== undefined && v !== null };
  const shape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? 'uuid' : /^https?:\/\//.test(v) ? 'url' : /^[A-Za-z0-9_-]+$/.test(v) ? 'token' : 'text';
  return { type: 'string', shape, length: v.length, fp: crypto.createHash('sha256').update(v).digest('hex').slice(0, 12) };
}
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const fingerprintOf = (v: string) => sha(v).slice(0, 12);

export const REQUIRED_STRINGS = ['iss', 'aud', 'sub', 'tenant_id', 'user_id', 'jti', 'item_id', 'user_role'] as const;
export const LIMITS = { ipPer10Min: 30, subPer10Min: 20, windowS: 600 };

type St = 'pass' | 'fail' | 'not_configured';
export interface MenuReport {
  verified_signature: boolean;
  verified_for_access: boolean;       // true only when EVERY binding is configured and matches. Phase 1 never grants access anyway.
  access_granted: false;
  reason?: string;
  secret_encoding?: string;           // which key candidate verified (e.g. utf8, trimmed+base64)
  checks: Record<string, St | string | number | boolean | string[] | null>;
  observed?: Record<string, unknown>; // redacted
  transport?: Record<string, unknown>;   // token length/fingerprint only (never the token)
  attempts?: Array<{ candidate: string; key_bytes: number; outcome: string }>;
  unverified?: Record<string, unknown>;  // structure of an UNVERIFIED token; informational only, never trusted
  secret_info?: Record<string, unknown>; // only when VOTEL_MENU_SSO_VERBOSE=true
  build?: Record<string, unknown>;
}
export interface VerifyResult { status: number; report: MenuReport }

const fail = (status: number, reason: string, extra: Partial<MenuReport> = {}): VerifyResult => ({ status, report: { verified_signature: false, verified_for_access: false, access_granted: false, reason, checks: {}, ...extra } });

/** Structure of a token whose signature has NOT been verified: header fields and claim NAMES only, no values. Informational. */
function unverifiedShape(t: string, c: MenuSsoConfig) {
  const dec = (x: string) => { try { return JSON.parse(Buffer.from(x, 'base64url').toString('utf8')) as Record<string, unknown>; } catch { return null; } };
  const [h, p, sg] = t.split('.'); const hh = dec(h); const pp = dec(p);
  return {
    header: hh ? { alg: typeof hh.alg === 'string' ? hh.alg : typeof hh.alg, typ: typeof hh.typ === 'string' && /^[A-Za-z+/.-]{1,16}$/.test(hh.typ) ? hh.typ : typeof hh.typ, kid_present: 'kid' in hh } : 'not_json',
    signature_bytes: Buffer.from(sg ?? '', 'base64url').length,
    payload_claim_names: pp ? Object.keys(pp).sort() : 'not_json',
    iss_matches_expected: pp ? pp.iss === c.issuer : null,
    exp_minus_iat_s: pp && typeof pp.exp === 'number' && typeof pp.iat === 'number' ? pp.exp - pp.iat : null,
  };
}

export async function verifyMenuSso(i: { config: MenuSsoConfig; store: ReplayStore; token: unknown; messageOrigin: string | null; ip: string | null; nowS?: number; clientTokenFp?: string | null; clientTokenLength?: number | null; verbose?: boolean; build?: { deployment?: string | null; commit?: string | null; env?: string | null } }): Promise<VerifyResult> {
  const { config: c, store } = i; const now = i.nowS ?? Math.floor(Date.now() / 1000);
  if (i.messageOrigin !== c.parentOrigin) { await store.record({ outcome: 'reject:origin', ip: i.ip }); return fail(403, 'untrusted_parent_origin'); }
  if (i.ip && (await store.count({ ip: i.ip }, LIMITS.windowS)) >= LIMITS.ipPer10Min) return fail(429, 'rate_limited');
  await store.record({ outcome: 'attempt', ip: i.ip });
  const t = i.token;
  if (typeof t !== 'string' || t.length < 20 || t.length > 8192 || t.split('.').length !== 3) { await store.record({ outcome: 'reject:malformed', ip: i.ip }); return fail(400, 'malformed_token'); }

  const tokenFp = sha(t).slice(0, 12);
  const transport = { token_length: t.length, token_fp: tokenFp, segment_lengths: t.split('.').map((x) => x.length) } as Record<string, unknown>;
  if (typeof i.clientTokenFp === 'string') { transport.client_fp = i.clientTokenFp; transport.client_length = i.clientTokenLength ?? null; transport.intact = i.clientTokenFp === tokenFp && i.clientTokenLength === t.length; }
  const verbose = i.verbose === true;
  const build = { deployment: i.build?.deployment ?? null, commit: i.build?.commit ?? null, env: i.build?.env ?? null };

  // Signature: HS256 only, against the pinned key (or, in diagnostic 'auto' mode, each plausible encoding of the same secret).
  const cands = secretCandidates(c.secret, c.encoding);
  const attempts: NonNullable<MenuReport['attempts']> = [];
  let payloadBytes: Uint8Array | null = null; let header: Record<string, unknown> | null = null; let usedEnc: string | undefined;
  for (const cand of cands) {
    try { const r = await compactVerify(t, cand.bytes, { algorithms: ['HS256'] }); payloadBytes = r.payload; header = r.protectedHeader as Record<string, unknown>; usedEnc = cand.name; attempts.push({ candidate: cand.name, key_bytes: cand.bytes.length, outcome: 'verified' }); break; }
    catch (err) {
      if (err instanceof errors.JOSEAlgNotAllowed) { await store.record({ outcome: 'reject:alg', ip: i.ip }); return fail(401, 'algorithm_not_allowed', { transport, unverified: unverifiedShape(t, c), build }); }
      attempts.push({ candidate: cand.name, key_bytes: cand.bytes.length, outcome: err instanceof errors.JWSSignatureVerificationFailed ? 'signature_mismatch' : `error:${(err as { code?: string }).code ?? 'unknown'}` });
    }
  }
  if (!payloadBytes || !header) {
    // Distinguish a genuine cryptographic mismatch from any other failure instead of folding everything into invalid_signature.
    const mism = attempts.filter((a) => a.outcome === 'signature_mismatch').length;
    const other = attempts.filter((a) => a.outcome !== 'signature_mismatch');
    const reason = cands.length === 0 ? 'secret_unusable' : other.length ? 'verification_error' : 'invalid_signature';
    await store.record({ outcome: `reject:${reason}`, ip: i.ip });
    return fail(401, reason, { transport, attempts, unverified: unverifiedShape(t, c), build, ...(verbose ? { secret_info: secretShape(c.secret) } : {}), checks: { candidates_tried: cands.length, signature_mismatches: mism, other_errors: other.length } });
  }

  let p: Record<string, unknown>;
  try { p = JSON.parse(new TextDecoder().decode(payloadBytes)); if (!p || typeof p !== 'object' || Array.isArray(p)) throw 0; } catch { return fail(401, 'invalid_payload'); }

  const checks: MenuReport['checks'] = {};
  const missing = REQUIRED_STRINGS.filter((k) => typeof p[k] !== 'string' || !(p[k] as string).length);
  const numOk = typeof p.exp === 'number' && typeof p.iat === 'number';
  checks.required_claims_missing = missing as string[]; if (!numOk) (checks.required_claims_missing as string[]).push('exp/iat');
  checks.header_alg = String(header.alg); checks.header_has_kid = 'kid' in header;
  checks.issuer = p.iss === c.issuer ? 'pass' : 'fail';
  checks.audience = c.audience === null ? 'not_configured' : p.aud === c.audience ? 'pass' : 'fail';
  checks.item_binding = c.itemId !== null ? (p.item_id === c.itemId ? 'pass' : 'fail')
    : c.itemIdFp !== null ? (typeof p.item_id === 'string' && fingerprintOf(p.item_id) === c.itemIdFp ? 'pass' : 'fail')
    : 'not_configured';
  checks.item_binding_source = c.itemId !== null ? 'configured_id' : c.itemIdFp !== null ? 'provisional_fingerprint' : 'none';
  const exp = typeof p.exp === 'number' ? p.exp : 0; const iat = typeof p.iat === 'number' ? p.iat : 0;
  checks.expiry = numOk && now <= exp + 5 ? 'pass' : 'fail';
  checks.issued_at = numOk && iat <= now + 60 ? 'pass' : 'fail';
  checks.lifetime_s = numOk ? exp - iat : null; checks.lifetime_within_max = numOk && exp - iat > 0 && exp - iat <= c.maxLifetimeS;
  checks.impersonating = p.impersonating === false ? 'pass' : p.impersonating === true ? (c.allowImpersonation ? 'pass' : 'fail') : 'fail'; // missing/non-boolean fails closed
  checks.role = c.roles.length === 0 ? 'not_configured' : typeof p.user_role === 'string' && c.roles.includes(p.user_role) ? 'pass' : 'fail';
  const roleRaw = typeof p.user_role === 'string' && /^[A-Za-z _-]{1,32}$/.test(p.user_role) ? p.user_role : null; // enum-like values are safe to show

  const observed = {
    iss: redact(p.iss), aud: redact(p.aud), item_id: redact(p.item_id), tenant_id: redact(p.tenant_id), user_id: redact(p.user_id),
    sub_equals_user_id: p.sub === p.user_id, parent_tenant_id_present: typeof p.parent_tenant_id === 'string' && !!p.parent_tenant_id,
    tenant_differs_from_parent: typeof p.parent_tenant_id === 'string' ? p.parent_tenant_id !== p.tenant_id : null,
    user_role: roleRaw ?? redact(p.user_role), surface: typeof p.surface === 'string' && /^[a-z_-]{1,24}$/i.test(p.surface) ? p.surface : redact(p.surface),
    locale: typeof p.locale === 'string' && /^[A-Za-z_-]{2,12}$/.test(p.locale) ? p.locale : redact(p.locale), impersonating: typeof p.impersonating,
  };
  const hard = missing.length === 0 && numOk && checks.issuer === 'pass' && checks.expiry === 'pass' && checks.issued_at === 'pass' && checks.lifetime_within_max === true && checks.impersonating === 'pass';
  if (!hard) { await store.record({ outcome: 'reject:claims', ip: i.ip }); return { status: 401, report: { verified_signature: true, verified_for_access: false, access_granted: false, reason: 'claims_rejected', secret_encoding: usedEnc, checks, observed, transport, build } }; }

  const subHash = sha(`${c.issuer}\n${p.user_id}`).slice(0, 32);
  if ((await store.count({ subHash }, LIMITS.windowS)) >= LIMITS.subPer10Min) return fail(429, 'rate_limited');
  // Atomic replay protection — only for tokens whose signature and base claims are valid, so garbage cannot fill the table.
  const fresh = await store.claim(`menu-sso:${c.issuer}`, p.jti as string, exp);
  checks.jti = fresh ? 'fresh' : 'replay';
  if (!fresh) { await store.record({ outcome: 'reject:replay', subHash, ip: i.ip }); return { status: 401, report: { verified_signature: true, verified_for_access: false, access_granted: false, reason: 'replayed_token', secret_encoding: usedEnc, checks, observed, transport, build } }; }

  const bound = checks.audience === 'pass' && checks.item_binding === 'pass' && checks.role === 'pass';
  const mismatch = checks.audience === 'fail' || checks.item_binding === 'fail' || checks.role === 'fail';
  await store.record({ outcome: bound ? 'verified' : mismatch ? 'reject:binding' : 'verified_unbound', subHash, ip: i.ip });
  return { status: mismatch ? 401 : 200, report: {
    verified_signature: true, verified_for_access: bound, access_granted: false, secret_encoding: usedEnc,
    reason: mismatch ? 'binding_mismatch' : bound ? undefined : 'bindings_not_configured', checks, observed, transport, build,
  } };
}
