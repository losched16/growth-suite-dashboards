// Pure logic behind the staging-only "Votel Forms" admin screen. No I/O.
// (Dashboards-only; the shared modules next to it are generated copies.)

import { classifyContactField, isRealDate, type CompatReport } from './form-adapter.ts';
import type { SyncStatus } from './types.ts';

/** Staging-only: never on in production, even if the flag is set by mistake. */
export function votelAdminEnabled(env: Record<string, string | undefined> = process.env): boolean {
  if (env.VERCEL_ENV === 'production') return false;
  return env.VOTEL_FORMS_ADMIN_ENABLED === 'true';
}

// ---- import approval -------------------------------------------------------
export interface ApprovalCheck { ok: boolean; errors: string[] }

/**
 * An import can be approved only if (1) the compat report has no errors and
 * (2) every field the admin marks writable is a custom_* field that this exact
 * form version actually maps. Standard (identity) fields can never be writable.
 */
export function checkApproval(report: Pick<CompatReport, 'ok' | 'issues'>, mappings: Record<string, string>, writable: string[]): ApprovalCheck {
  const errors: string[] = [];
  if (!report.ok) errors.push(`compatibility report has ${report.issues.filter((i) => i.severity === 'error').length} error(s)`);
  const mapped = new Set(Object.values(mappings));
  for (const f of writable) {
    const c = classifyContactField(f);
    if (c.kind === 'invalid') errors.push(`${f}: not a valid contact field`);
    else if (c.kind === 'standard') errors.push(`${f}: identity fields are never writable`);
    else if (!mapped.has(f)) errors.push(`${f}: not mapped by this form version`);
  }
  if (new Set(writable).size !== writable.length) errors.push('duplicate writable fields');
  return { ok: errors.length === 0, errors };
}

/** Writable candidates the admin may tick: mapped custom_* fields only. */
export function writableCandidates(mappings: Record<string, string>): string[] {
  return [...new Set(Object.values(mappings))].filter((f) => classifyContactField(f).kind !== 'standard' && classifyContactField(f).kind !== 'invalid').sort();
}

// ---- assignments -----------------------------------------------------------
export interface AssignmentInput {
  votelFormId: string; version: string; academicYear: string; dueDate: string | null;
  familyId: string | null; studentId: string | null; eligibility: { gradeLevels?: string[] };
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseAssignment(get: (k: string) => string | null): { ok: true; value: AssignmentInput } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const s = (k: string) => (get(k) ?? '').trim();
  const votelFormId = s('votel_form_id'); const version = s('version');
  const academicYear = s('academic_year'); const dueDate = s('due_date') || null;
  const familyId = s('family_id') || null; const studentId = s('student_id') || null;
  if (!UUID.test(votelFormId)) errors.push('form is required');
  if (!version) errors.push('version is required');
  if (!/^\d{4}-\d{2}(\d{2})?$/.test(academicYear)) errors.push('academic year must look like 2026-27');
  if (dueDate && !isRealDate(dueDate)) errors.push('due date must be YYYY-MM-DD');
  if (familyId && !UUID.test(familyId)) errors.push('family is invalid');
  if (studentId && !UUID.test(studentId)) errors.push('student is invalid');
  if (studentId && !familyId) errors.push('a student assignment must name the family');
  const gradeLevels = s('grade_levels').split(',').map((x) => x.trim()).filter(Boolean);
  if (gradeLevels.length && familyId) errors.push('grade-level eligibility only applies to school-wide assignments');
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { votelFormId, version, academicYear, dueDate, familyId, studentId, eligibility: gradeLevels.length ? { gradeLevels } : {} } };
}

// ---- tracking --------------------------------------------------------------
export interface SubLite { familyId: string; studentId: string | null; syncStatus: SyncStatus }
export interface Rollup { eligible: number; completed: number; pending: number; needsAttention: number }

const OK: SyncStatus[] = ['synced', 'no_changes'];
const ATTENTION: SyncStatus[] = ['failed', 'failed_permanent', 'unverified', 'conflict'];

/**
 * pending        = eligible families with NO submission yet
 * completed      = families whose latest-known submission synced (or had nothing to sync)
 * needsAttention = submissions the school must look at: failed / unverified, or still
 *                  `pending` sync (parent answered; CRM not confirmed) — NEVER counted as completed.
 */
export function rollup(eligibleFamilyIds: string[], subs: SubLite[]): Rollup {
  const eligible = new Set(eligibleFamilyIds);
  const byFamily = new Map<string, SubLite[]>();
  for (const s of subs) if (eligible.has(s.familyId)) byFamily.set(s.familyId, [...(byFamily.get(s.familyId) ?? []), s]);
  let completed = 0; let needsAttention = 0;
  for (const list of byFamily.values()) {
    if (list.some((s) => ATTENTION.includes(s.syncStatus) || s.syncStatus === 'pending' || s.syncStatus === 'in_flight')) needsAttention++;
    else if (list.every((s) => OK.includes(s.syncStatus))) completed++;
  }
  return { eligible: eligible.size, completed, needsAttention, pending: eligible.size - byFamily.size };
}

export const STATUS_LABEL: Record<SyncStatus, string> = {
  pending: 'Saved — CRM sync pending', in_flight: 'Syncing…', synced: 'Synced to Votel (verified)',
  failed: 'CRM sync failed — will retry', unverified: 'Needs review', failed_permanent: 'CRM sync failed — gave up', no_changes: 'Saved (nothing to sync)',
  conflict: 'Conflict — Votel changed after the parent opened the form',
};
