// Phase 2 (staging, flag-gated, deny-by-default): registry resolution + staff authorization.
// Votel is the source of truth for staff existence/status/role/permissions WHEN verified live; the Growth Suite owns the
// tenant->school mapping and the explicit feature policy. Never authorizes by email, tenant name or parent_tenant_id,
// and never treats role === 'owner' as unrestricted access.

import { compactVerify } from 'jose';
import type { MenuSsoConfig } from './menu-sso.ts';

export interface SecretVersion { version: number; secretRef: string; state: 'next' | 'active' | 'retiring' | 'revoked'; notBefore?: number; notAfter?: number }
export interface Integration {
  id: string; tenantId: string; schoolId: string; itemId: string; issuer: string; audience: string;
  apiCredentialRef: string | null; allowedRoles: string[]; allowedFeatures: string[]; allowedUserIds?: string[]; /* non-empty => ONLY these Votel user ids may use this integration */
  status: 'active' | 'disabled'; environment: 'staging' | 'production'; secrets: SecretVersion[];
}
export type SecretResolver = (ref: string) => string | null;

// ---- feature policy -------------------------------------------------------------------------------------------
export interface FeatureRule { feature: string; sensitive: boolean; source: 'votel' | 'local'; votelPermissions?: string[] }
export const FEATURE_RULES: FeatureRule[] = [
  { feature: 'school.dashboard.view', sensitive: false, source: 'votel', votelPermissions: ['dashboard:view'] },
  { feature: 'school.contacts.view', sensitive: false, source: 'votel', votelPermissions: ['contacts:view'] },
  { feature: 'school.enrollment.view', sensitive: false, source: 'votel', votelPermissions: ['contacts:view', 'forms:view'] },
  { feature: 'school.forms.view', sensitive: false, source: 'votel', votelPermissions: ['forms:view'] },
  { feature: 'school.forms.publish', sensitive: true, source: 'votel', votelPermissions: ['forms:update', 'contacts:update'] },
  // Custom Growth Suite features Votel cannot represent: explicit local grant required, never inferred from role.
  { feature: 'school.parent_portal.publish', sensitive: true, source: 'local' },
  { feature: 'school.staff_directory.view', sensitive: false, source: 'local' },
];

// ---- registry ---------------------------------------------------------------------------------------------------
export function validateIntegration(i: Integration, productionLike: boolean): string[] {
  const e: string[] = [];
  if (!i.itemId || !i.itemId.trim()) e.push('item_id_missing');       // exact UUID only; no provisional fingerprint in a registry row
  if (!/^https:\/\/[^/]+$/.test(i.audience)) e.push('audience_not_origin');
  if (!i.tenantId || !i.schoolId) e.push('mapping_missing');
  if (i.allowedRoles.length === 0) e.push('roles_missing');
  if (productionLike && i.environment !== 'production') e.push('environment_mismatch');
  return e;
}

/** Unverified claims may ONLY pick which configurations to try. */
export function candidateIntegrations(reg: Integration[], unverified: { item_id?: unknown; aud?: unknown }): Integration[] {
  if (typeof unverified.item_id !== 'string' || typeof unverified.aud !== 'string') return [];
  return reg.filter((i) => i.status === 'active' && i.itemId === unverified.item_id && i.audience === unverified.aud && validateIntegration(i, false).length === 0);
}

export function usableSecrets(i: Integration, nowS: number, resolve: SecretResolver): Array<{ version: number; secret: string }> {
  return i.secrets
    .filter((s) => s.state !== 'revoked' && (s.notBefore === undefined || nowS >= s.notBefore) && (s.notAfter === undefined || nowS <= s.notAfter))
    .map((s) => ({ version: s.version, secret: resolve(s.secretRef) }))
    .filter((s): s is { version: number; secret: string } => !!s.secret)
    .slice(0, 4);
}

function unverifiedClaims(token: string): { item_id?: unknown; aud?: unknown } {
  try { return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) ?? {}; } catch { return {}; }
}

export type Selection =
  | { ok: true; integrationsMatched: Integration[]; secretVersion: number; secret: string; candidatesTried: number }
  | { ok: false; reason: 'no_candidate' | 'no_usable_secret' | 'signature_invalid' };

/** Side-effect free: finds which (integration set, secret) verifies the signature. Final tenant/item/aud binding is done by bindVerified(). */
export async function selectByRegistry(token: string, reg: Integration[], nowS: number, resolve: SecretResolver): Promise<Selection> {
  const cands = candidateIntegrations(reg, unverifiedClaims(token));
  if (cands.length === 0) return { ok: false, reason: 'no_candidate' };
  const bySecret = new Map<string, { version: number; ints: Integration[] }>();
  for (const i of cands) for (const s of usableSecrets(i, nowS, resolve)) {
    const e = bySecret.get(s.secret); if (e) e.ints.push(i); else bySecret.set(s.secret, { version: s.version, ints: [i] });
  }
  if (bySecret.size === 0) return { ok: false, reason: 'no_usable_secret' };
  for (const [secret, v] of bySecret) {
    try { await compactVerify(token, new TextEncoder().encode(secret), { algorithms: ['HS256'] }); return { ok: true, integrationsMatched: v.ints, secretVersion: v.version, secret, candidatesTried: bySecret.size }; } catch { /* try next */ }
  }
  return { ok: false, reason: 'signature_invalid' };
}

/** After signature verification: the verified tenant must match exactly one candidate integration. */
export function bindVerified(matched: Integration[], v: { tenant_id: string; item_id: string; aud: string }): Integration | null {
  const m = matched.filter((i) => i.tenantId === v.tenant_id && i.itemId === v.item_id && i.audience === v.aud);
  return m.length === 1 ? m[0] : null;
}

export function configFor(i: Integration, secret: string, parentOrigin: string): MenuSsoConfig {
  return { secret, encoding: 'utf8', parentOrigin, issuer: i.issuer, audience: i.audience, itemId: i.itemId, itemIdFp: null, roles: i.allowedRoles, maxLifetimeS: 900, allowImpersonation: false };
}

// ---- staff directory (Votel) ------------------------------------------------------------------------------------
export interface StaffSnapshot { status: 'active' | 'invited' | 'deactivated' | 'removed' | 'unknown'; role: string; permissions: Record<string, boolean> | null; checkedAtS: number; source: 'live' | 'webhook' | 'reconcile' }
export type DirectoryResult = { ok: true; snapshot: StaffSnapshot } | { ok: false; reason: string };
export interface StaffDirectory { lookup(i: Integration, userId: string, nowS: number): Promise<DirectoryResult> }
type FetchJson = (path: string, credentialRef: string) => Promise<{ status: number; body: unknown }>;

/** Live lookup against the verified GET /api/users + GET /api/roles shapes (see DIRECT-SSO-VOTEL-STAFF-API.md). */
export function votelStaffDirectory(fetchJson: FetchJson): StaffDirectory {
  return { async lookup(i, userId, nowS) {
    if (!i.apiCredentialRef) return { ok: false, reason: 'no_api_credential' };
    let u, r;
    try { u = await fetchJson('/users', i.apiCredentialRef); r = await fetchJson('/roles', i.apiCredentialRef); } catch { return { ok: false, reason: 'api_unreachable' }; }
    if (u.status !== 200 || r.status !== 200) return { ok: false, reason: 'api_error' };
    const ub = u.body as { users?: Array<Record<string, unknown>>; total_count?: unknown }; const rb = r.body as { roles?: Array<Record<string, unknown>> };
    if (!Array.isArray(ub?.users) || !Array.isArray(rb?.roles)) return { ok: false, reason: 'schema_unexpected' };
    const me = ub.users.find((x) => x.id === userId);
    if (!me) return { ok: false, reason: typeof ub.total_count === 'number' && ub.total_count > ub.users.length ? 'not_found_paginated_unverified' : 'not_found' };
    const st = me.status === 'active' && !me.sign_in_locked_reason ? 'active' : me.status === 'invited' || me.invitation_status ? 'invited' : me.status === 'deactivated' ? 'deactivated' : 'unknown';
    const role = typeof me.role === 'string' ? me.role : '';
    const def = rb.roles.find((x) => x.name === role);
    const perms = def && def.permissions && typeof def.permissions === 'object' ? (def.permissions as Record<string, boolean>) : null; // owner has no role definition => null => no Votel-sourced features
    return { ok: true, snapshot: { status: st, role, permissions: perms, checkedAtS: nowS, source: 'live' } };
  } };
}

// ---- authorization -----------------------------------------------------------------------------------------------
export interface AuthzStore {
  schoolForTenant(tenantId: string): Promise<{ schoolId: string; status: 'pending' | 'active' | 'suspended' } | null>;
  localGrants(tenantId: string, userId: string, schoolId: string): Promise<Set<string>>;
}
export const LIMITS_AUTHZ = { maxStaleS: 900, maxLiveAgeSensitiveS: 120 };
export type AuthzResult =
  | { allow: true; schoolId: string; capabilities: string[]; snapshotAgeS: number }
  | { allow: false; reason: string };

export async function authorizeStaff(a: {
  integration: Integration; claims: { tenant_id: string; user_id: string; user_role: string };
  directory: StaffDirectory; store: AuthzStore; nowS: number; requireSensitiveLive?: boolean;
}): Promise<AuthzResult> {
  const { integration: i, claims: c } = a;
  if (i.status !== 'active') return { allow: false, reason: 'integration_disabled' };
  if (i.tenantId !== c.tenant_id) return { allow: false, reason: 'tenant_mismatch' };
  const map = await a.store.schoolForTenant(c.tenant_id);
  if (!map) return { allow: false, reason: 'unknown_tenant' };
  if (map.status !== 'active') return { allow: false, reason: 'tenant_not_active' };
  if (map.schoolId !== i.schoolId) return { allow: false, reason: 'school_mapping_conflict' };
  const d = await a.directory.lookup(i, c.user_id, a.nowS);
  if (!d.ok) return { allow: false, reason: `directory_${d.reason}` };
  const s = d.snapshot;
  if (s.status !== 'active') return { allow: false, reason: 'staff_not_active' };
  if (a.nowS - s.checkedAtS > LIMITS_AUTHZ.maxStaleS) return { allow: false, reason: 'snapshot_stale' };
  if (s.role !== c.user_role) return { allow: false, reason: 'role_mismatch' };
  if (!i.allowedRoles.includes(s.role)) return { allow: false, reason: 'role_not_allowed' };
  if (i.allowedUserIds && i.allowedUserIds.length > 0 && !i.allowedUserIds.includes(c.user_id)) return { allow: false, reason: 'user_not_allowlisted' };
  const local = await a.store.localGrants(c.tenant_id, c.user_id, map.schoolId);
  const caps: string[] = [];
  for (const rule of FEATURE_RULES) {
    if (!i.allowedFeatures.includes(rule.feature)) continue;
    if (a.requireSensitiveLive && rule.sensitive && (s.source !== 'live' || a.nowS - s.checkedAtS > LIMITS_AUTHZ.maxLiveAgeSensitiveS)) continue;
    // An explicit, audited local grant (admin-created, per tenant+user+school+feature) always satisfies a feature for ACTIVE Votel staff;
    // otherwise Votel-sourced features require every mapped Votel permission to be exactly true (unknown/missing => false).
    const viaVotel = rule.source === 'votel' && !!s.permissions && (rule.votelPermissions ?? []).length > 0 && (rule.votelPermissions ?? []).every((p) => s.permissions![p] === true);
    const ok = local.has(rule.feature) || viaVotel;
    if (ok) caps.push(rule.feature);
  }
  if (caps.length === 0) return { allow: false, reason: 'no_capabilities' };
  return { allow: true, schoolId: map.schoolId, capabilities: caps, snapshotAgeS: a.nowS - s.checkedAtS };
}
