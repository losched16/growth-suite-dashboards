// Hard guard: a school configured for Votel (row in votel_school_accounts) must NEVER run legacy GHL roster/attribute
// synchronisation or GHL-webhook family creation. The legacy snapshot sync DELETEs and re-INSERTs the family graph
// (families/parents/students) — running it for a migrated school would destroy or invalidate Votel-linked records.
//
// FAIL CLOSED: any database error propagates (the guarded operation does not run). If the Votel tables do not exist
// (migration not applied) no school is a Votel school and legacy behaviour is unchanged.
import { query } from '@/lib/db';

export class VotelSchoolSyncBlockedError extends Error {
  readonly votelSchool = true;
  constructor(op: string) { super(`GHL ${op} is disabled: this school is configured for Votel`); this.name = 'VotelSchoolSyncBlockedError'; }
}

type Q = (sql: string, params: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

export async function isVotelSchool(schoolId: string, q: Q = query as unknown as Q): Promise<boolean> {
  // Two statements on purpose: Postgres resolves relation names at PARSE time, so a single query that mentions
  // votel_school_accounts would error (even inside an untaken CASE branch) when the migration is not applied.
  const reg = await q(`SELECT to_regclass('public.votel_school_accounts') IS NOT NULL AS present`, []);
  if (reg.rows[0]?.present !== true) return false;
  const { rows } = await q(`SELECT EXISTS (SELECT 1 FROM votel_school_accounts WHERE school_id = $1::uuid) AS v`, [schoolId]);
  return rows[0]?.v === true;
}

export async function assertNotVotelSchool(schoolId: string, op: string, q?: Q): Promise<void> {
  if (await isVotelSchool(schoolId, q)) throw new VotelSchoolSyncBlockedError(op);
}
