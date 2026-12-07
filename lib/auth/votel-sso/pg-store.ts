// Postgres implementation of SsoStore (migration 118). Server-only.
import crypto from 'node:crypto';
import { query } from '@/lib/db';
import type { SchoolRef, SsoStore } from './types';

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
type Row = { id: string; name: string; ghl_location_id: string; role: 'staff' | 'admin'; votel_subaccount_id: string | null };
const toRef = (r: Row): SchoolRef => ({ id: r.id, name: r.name, ghlLocationId: r.ghl_location_id, role: r.role, votelSubaccountId: r.votel_subaccount_id });

export const pgSsoStore: SsoStore = {
  async claimJti(issuer, jti, expiresAtS) {
    const { rowCount } = await query(
      `INSERT INTO votel_sso_seen_jti (issuer, jti, expires_at) VALUES ($1,$2,to_timestamp($3)) ON CONFLICT DO NOTHING`, [issuer, jti, expiresAtS]);
    // opportunistic cleanup of long-expired rows
    void query(`DELETE FROM votel_sso_seen_jti WHERE expires_at < now() - interval '1 day'`).catch(() => {});
    return (rowCount ?? 0) === 1;
  },
  async authorizedSchools(issuer, sub, companyIds) {
    if (companyIds.length === 0) return [];
    const { rows } = await query<Row>(
      `SELECT DISTINCT ON (s.id) s.id, s.name, s.ghl_location_id, m.role, cs.votel_subaccount_id
         FROM votel_sso_memberships m
         JOIN votel_sso_company_schools cs ON cs.issuer = m.issuer AND cs.school_id = m.school_id AND cs.status = 'active' AND cs.company_id = ANY($3::text[])
         JOIN schools s ON s.id = m.school_id
        WHERE m.issuer = $1 AND m.sub = $2 AND m.status = 'active'
        ORDER BY s.id`, [issuer, sub, companyIds]);
    return rows.map(toRef);
  },
  async stillAuthorized(issuer, sub, schoolId) {
    const { rows } = await query<Row>(
      `SELECT s.id, s.name, s.ghl_location_id, m.role, (SELECT cs.votel_subaccount_id FROM votel_sso_company_schools cs WHERE cs.issuer=m.issuer AND cs.school_id=m.school_id AND cs.status='active' LIMIT 1) AS votel_subaccount_id
         FROM votel_sso_memberships m JOIN schools s ON s.id = m.school_id
        WHERE m.issuer=$1 AND m.sub=$2 AND m.school_id=$3 AND m.status='active'
          AND EXISTS (SELECT 1 FROM votel_sso_company_schools cs WHERE cs.issuer=m.issuer AND cs.school_id=m.school_id AND cs.status='active')`, [issuer, sub, schoolId]);
    return rows[0] ? toRef(rows[0]) : null;
  },
  async issueCode(c) {
    const raw = crypto.randomBytes(32).toString('base64url');
    await query(
      `INSERT INTO votel_sso_codes (code_hash, kind, issuer, sub, school_id, allowed_school_ids, binding_hash, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6::uuid[],$7, now() + ($8 || ' seconds')::interval)`,
      [hash(raw), c.kind, c.issuer, c.sub, c.schoolId, c.allowedSchoolIds, c.bindingHash, String(c.ttlS)]);
    return raw;
  },
  async redeemCode(code, bindingHash) {
    const { rows } = await query<{ kind: 'session' | 'selection'; issuer: string; sub: string; school_id: string | null; allowed_school_ids: string[] }>(
      `UPDATE votel_sso_codes SET used_at = now()
        WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now() AND (binding_hash IS NULL OR binding_hash = $2)
        RETURNING kind, issuer, sub, school_id, allowed_school_ids`, [hash(code), bindingHash]);
    const r = rows[0];
    return r ? { kind: r.kind, issuer: r.issuer, sub: r.sub, schoolId: r.school_id, allowedSchoolIds: r.allowed_school_ids } : null;
  },
  async recordEvent(e) {
    await query(`INSERT INTO votel_sso_events (event, outcome, sub_hash, ip, detail) VALUES ($1,$2,$3,$4,$5)`, [e.event, e.outcome, e.subHash ?? null, e.ip ?? null, e.detail ?? null]).catch(() => {});
  },
  async countEvents(by, event, windowS) {
    const { rows } = await query<{ n: string }>(
      `SELECT count(*)::text n FROM votel_sso_events WHERE event=$1 AND created_at > now() - ($2 || ' seconds')::interval AND ($3::text IS NULL OR ip=$3) AND ($4::text IS NULL OR sub_hash=$4)`,
      [event, String(windowS), by.ip ?? null, by.subHash ?? null]);
    return Number(rows[0]?.n ?? 0);
  },
};
