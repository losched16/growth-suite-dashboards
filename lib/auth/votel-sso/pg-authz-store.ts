// Postgres stores for direct Votel SSO (staging DB only; migration 120). Server-only.
import { query } from '@/lib/db';
import type { AuthzStore, Integration, SecretVersion } from './authz';
import type { SessionRecord, SessionStore } from './direct-session';

export async function loadRegistry(): Promise<Integration[]> {
  const { rows } = await query<Record<string, unknown>>(
    `SELECT i.id, i.votel_tenant_id, i.school_id, i.menu_item_id, i.issuer, i.audience, i.api_credential_ref, i.allowed_roles, i.allowed_features, i.allowed_user_ids, i.status, i.environment,
            COALESCE(json_agg(json_build_object('version', s.version, 'ref', s.secret_ref, 'state', s.state,
              'nb', extract(epoch from s.not_before)::bigint, 'na', extract(epoch from s.not_after)::bigint) ORDER BY s.version) FILTER (WHERE s.id IS NOT NULL), '[]') AS secrets
       FROM votel_integration i LEFT JOIN votel_integration_secret s ON s.integration_id = i.id
      WHERE i.status = 'active' GROUP BY i.id`);
  return rows.map((r) => ({
    id: String(r.id), tenantId: String(r.votel_tenant_id), schoolId: String(r.school_id), itemId: String(r.menu_item_id), issuer: String(r.issuer), audience: String(r.audience),
    apiCredentialRef: (r.api_credential_ref as string | null) ?? null, allowedRoles: r.allowed_roles as string[], allowedFeatures: r.allowed_features as string[], allowedUserIds: (r.allowed_user_ids as string[] | null) ?? [],
    status: r.status as 'active' | 'disabled', environment: r.environment as 'staging' | 'production',
    secrets: (r.secrets as Array<{ version: number; ref: string; state: SecretVersion['state']; nb: number | null; na: number | null }>).map((s) => ({ version: s.version, secretRef: s.ref, state: s.state, notBefore: s.nb ?? undefined, notAfter: s.na ?? undefined })),
  }));
}

export const pgAuthzStore: AuthzStore = {
  async schoolForTenant(tenantId) {
    const { rows } = await query<{ school_id: string; status: 'pending' | 'active' | 'suspended' }>(`SELECT school_id, status FROM votel_tenant_school WHERE votel_tenant_id = $1`, [tenantId]);
    return rows[0] ? { schoolId: rows[0].school_id, status: rows[0].status } : null;
  },
  async localGrants(tenantId, userId, schoolId) {
    const { rows } = await query<{ feature: string }>(`SELECT feature FROM votel_local_feature_grant WHERE votel_tenant_id=$1 AND votel_user_id=$2 AND school_id=$3 AND revoked_at IS NULL`, [tenantId, userId, schoolId]);
    return new Set(rows.map((r) => r.feature));
  },
};

const E = (c: string) => `extract(epoch from ${c})::bigint`;
const toRec = (r: Record<string, unknown>): SessionRecord => ({
  idHash: String(r.id_hash), tenantId: String(r.votel_tenant_id), userId: String(r.votel_user_id), schoolId: String(r.school_id), integrationId: String(r.integration_id), capabilities: r.capabilities as string[],
  createdAtS: Number(r.c), lastSeenS: Number(r.ls), lastRecheckS: Number(r.lr), absoluteExpS: Number(r.ae), revokedAtS: r.ra === null ? null : Number(r.ra), revokeReason: (r.revoke_reason as string | null) ?? null,
});
const COLS = `id_hash, votel_tenant_id, votel_user_id, school_id, integration_id, capabilities, revoke_reason, ${E('created_at')} c, ${E('last_seen_at')} ls, ${E('last_recheck_at')} lr, ${E('absolute_expires_at')} ae, ${E('revoked_at')} ra`;

export const pgSessionStore: SessionStore = {
  async insert(r) {
    await query(`INSERT INTO votel_direct_session (id_hash, votel_tenant_id, votel_user_id, school_id, integration_id, capabilities, created_at, last_seen_at, last_recheck_at, absolute_expires_at)
                 VALUES ($1,$2,$3,$4,$5,$6,to_timestamp($7),to_timestamp($8),to_timestamp($9),to_timestamp($10))`,
      [r.idHash, r.tenantId, r.userId, r.schoolId, r.integrationId, r.capabilities, r.createdAtS, r.lastSeenS, r.lastRecheckS, r.absoluteExpS]);
  },
  async get(h) { const { rows } = await query(`SELECT ${COLS} FROM votel_direct_session WHERE id_hash=$1`, [h]); return rows[0] ? toRec(rows[0]) : null; },
  async update(h, p) {
    const sets: string[] = []; const v: unknown[] = [h];
    const add = (sql: string, val: unknown) => { v.push(val); sets.push(sql.replace('$$', `$${v.length}`)); };
    if (p.lastSeenS !== undefined) add('last_seen_at = to_timestamp($$)', p.lastSeenS);
    if (p.lastRecheckS !== undefined) add('last_recheck_at = to_timestamp($$)', p.lastRecheckS);
    if (p.capabilities !== undefined) add('capabilities = $$', p.capabilities);
    if (p.revokedAtS !== undefined && p.revokedAtS !== null) add('revoked_at = COALESCE(revoked_at, to_timestamp($$))', p.revokedAtS);
    if (p.revokeReason !== undefined) add('revoke_reason = COALESCE(revoke_reason, $$)', p.revokeReason);
    if (sets.length) await query(`UPDATE votel_direct_session SET ${sets.join(', ')} WHERE id_hash = $1`, v);
  },
  async activeFor(t, u) { const { rows } = await query(`SELECT ${COLS} FROM votel_direct_session WHERE votel_tenant_id=$1 AND votel_user_id=$2 AND revoked_at IS NULL`, [t, u]); return rows.map(toRec); },
  async revokeWhere(f, reason, nowS) {
    const { rowCount } = await query(`UPDATE votel_direct_session SET revoked_at = to_timestamp($1), revoke_reason = $2
        WHERE revoked_at IS NULL AND ($3::text IS NULL OR votel_tenant_id=$3) AND ($4::text IS NULL OR votel_user_id=$4) AND ($5::text IS NULL OR school_id=$5) AND ($6::uuid IS NULL OR integration_id=$6)`,
      [nowS, reason, f.tenantId ?? null, f.userId ?? null, f.schoolId ?? null, f.integrationId ?? null]);
    return rowCount ?? 0;
  },
};

export async function audit(e: { tenant?: string | null; user?: string | null; schoolId?: string | null; decision: 'allow' | 'deny'; reason: string; ageS?: number; sensitive?: boolean }, fp: (v: string) => string): Promise<void> {
  await query(`INSERT INTO votel_authz_audit (tenant_fp, user_fp, school_id, decision, reason, snapshot_age_s, sensitive) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [e.tenant ? fp(e.tenant) : null, e.user ? fp(e.user) : null, e.schoolId ?? null, e.decision, e.reason, e.ageS ?? null, e.sensitive ?? false]).catch(() => {});
}
