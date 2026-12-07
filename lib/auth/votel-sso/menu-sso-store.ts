// Postgres ReplayStore for the diagnostic. Uses ONLY the two tables below (migration 119); the isolated diagnostic
// deployment connects with a role that can touch nothing else.
import { query } from '@/lib/db';
import type { ReplayStore } from './menu-sso';

export const pgMenuStore: ReplayStore = {
  async claim(issuer, jti, expiresAtS) {
    const { rowCount } = await query(`INSERT INTO votel_menu_sso_seen_jti (issuer, jti, expires_at) VALUES ($1,$2,to_timestamp($3)) ON CONFLICT DO NOTHING`, [issuer, jti, expiresAtS]);
    return (rowCount ?? 0) === 1;
  },
  async count(by, windowS) {
    const { rows } = await query<{ n: string }>(`SELECT count(*)::text n FROM votel_menu_sso_events WHERE created_at > now() - ($1 || ' seconds')::interval AND ($2::text IS NULL OR ip=$2) AND ($3::text IS NULL OR sub_hash=$3)`, [String(windowS), by.ip ?? null, by.subHash ?? null]);
    return Number(rows[0]?.n ?? 0);
  },
  async record(e) { await query(`INSERT INTO votel_menu_sso_events (outcome, sub_hash, ip) VALUES ($1,$2,$3)`, [e.outcome, e.subHash ?? null, e.ip ?? null]).catch(() => {}); },
};
