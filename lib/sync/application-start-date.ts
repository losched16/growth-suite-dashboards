// Carry the application's "Requested Start Date" onto the child's Initial Start Date.
//
// The Growth Suite application survey stores the parent's requested start date in one
// generic contact field (requested_start_date) — it never reaches student_N_initial_start_date,
// so new students sat with a blank "Initial Start Date" on the roster and dashboards. The
// portal application already writes it to the child's slot; this closes the survey gap.
//
// Safe by construction:
//   - only Pre-Enrolled / Pending children (never an Enrolled child, whose date is history);
//   - Student 1 only — the survey writes Student 1, so that is the child the date belongs to;
//   - fills BLANKS only: re-reads the contact right before writing and never overwrites a date
//     that a person, workflow or the portal application already set;
//   - capped per run.
//
// Gated on schools.settings.copy_requested_start_date (default off).

import { query } from '@/lib/db';
import { loadGhlClient } from '@/lib/ghl/client';
import { loadSchoolSettings } from '@/lib/school-settings';

const MAX_WRITES_PER_RUN = 40;

export interface StartDateResult {
  ran: boolean;
  dry_run: boolean;
  set: number;
  skipped: number;
  errors: number;
  students: string[];
}

// '2026-12-14', '2026-12-14T00:00:00.000Z' or a GHL epoch-ms string -> 'YYYY-MM-DD' (or null).
function toIsoDate(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (m) return m[1];
  if (/^\d{10,13}$/.test(s)) {
    const d = new Date(Number(s.length === 10 ? Number(s) * 1000 : s));
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  return null;
}

export async function copyRequestedStartDate(
  schoolId: string,
  opts?: { dryRun?: boolean; limit?: number; force?: boolean },
): Promise<StartDateResult> {
  const dryRun = opts?.dryRun === true;
  const limit = Math.min(opts?.limit ?? MAX_WRITES_PER_RUN, MAX_WRITES_PER_RUN);
  const result: StartDateResult = { ran: false, dry_run: dryRun, set: 0, skipped: 0, errors: 0, students: [] };
  const settings = await loadSchoolSettings(schoolId);
  if (!settings.copy_requested_start_date && !opts?.force) return result;
  result.ran = true;

  // Candidates from the last sync: Student 1 of a Pre-Enrolled / Pending child with a blank
  // initial start date, on a contact that carries a requested start date.
  const { rows } = await query<{ cid: string; first_name: string | null; last_name: string | null; req: string }>(
    `SELECT s.metadata->>'ghl_contact_id' AS cid, s.first_name, s.last_name, v.value AS req
       FROM students s
       JOIN ghl_contact_field_values v
         ON v.school_id = s.school_id
        AND v.ghl_contact_id = s.metadata->>'ghl_contact_id'
        AND v.field_key = 'requested_start_date'
      WHERE s.school_id = $1 AND s.status = 'active'
        AND s.metadata->>'ghl_slot' = '1'
        AND lower(btrim(coalesce(s.metadata->>'enrollment_status', ''))) IN ('pre-enrolled', 'pending')
        AND btrim(coalesce(s.metadata->>'initial_start_date', '')) = ''
        AND btrim(coalesce(v.value, '')) <> ''`,
    [schoolId],
  );
  if (rows.length === 0) return result;

  const client = await loadGhlClient(schoolId);
  const { data: cf } = await client.axios.get<{ customFields?: Array<{ id: string; fieldKey?: string }> }>(
    `/locations/${client.locationId}/customFields`,
    { params: { model: 'contact' } },
  );
  let targetId: string | undefined;
  let reqId: string | undefined;
  for (const f of cf.customFields ?? []) {
    const k = (f.fieldKey ?? '').replace(/^contact\./, '');
    if (k === 'student_1_initial_start_date') targetId = f.id;
    if (k === 'requested_start_date') reqId = f.id;
  }
  if (!targetId || !reqId) return result;

  for (const r of rows) {
    if (result.set >= limit) break;
    try {
      // Re-read: never overwrite a value that landed since the last sync, and use the live request.
      const { data } = await client.axios.get<{ contact?: { customFields?: Array<{ id: string; value?: unknown }> } }>(
        `/contacts/${r.cid}`,
      );
      const fields = data.contact?.customFields ?? [];
      const cur = fields.find((f) => f.id === targetId)?.value;
      if (String(cur ?? '').trim() !== '') { result.skipped++; continue; }
      const date = toIsoDate(fields.find((f) => f.id === reqId)?.value) ?? toIsoDate(r.req);
      if (!date) { result.skipped++; continue; }
      if (!dryRun) {
        await client.axios.put(`/contacts/${r.cid}`, { customFields: [{ id: targetId, field_value: date }] });
        await new Promise((res) => setTimeout(res, 250));
      }
      result.set++;
      result.students.push(`${r.first_name ?? ''} ${r.last_name ?? ''} → ${date}`.trim());
    } catch (e) {
      result.errors++;
      console.warn('[application-start-date] failed for contact', r.cid, ':', e instanceof Error ? e.message : String(e));
    }
  }
  return result;
}
