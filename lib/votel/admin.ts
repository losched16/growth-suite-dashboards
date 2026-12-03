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
  votelFormId: string; version: string; academicYear: string; dueDate: string | null; required?: boolean;
  familyId: string | null; studentId: string | null; eligibility: { gradeLevels?: string[] };
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseAssignment(get: (k: string) => string | null): { ok: true; value: AssignmentInput } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const s = (k: string) => (get(k) ?? '').trim();
  const votelFormId = s('votel_form_id'); const version = s('version');
  const academicYear = s('academic_year'); const dueDate = s('due_date') || null;
  const familyId = s('family_id') || null; const studentId = s('student_id') || null;
  const required = ['on', 'true', '1'].includes(s('required'));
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
  return { ok: true, value: { votelFormId, version, academicYear, dueDate, required, familyId, studentId, eligibility: gradeLevels.length ? { gradeLevels } : {} } };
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

// ---- plain-language compatibility explanations ------------------------------
/** Why a node cannot be imported yet, and what the school can do about it. Never silently omits a field. */
export function explainIssue(code: string, message: string): { title: string; action: string } {
  switch (code) {
    case 'type_unsupported':
      if (/payment/i.test(message)) return { title: 'Payment fields are not supported yet', action: 'Payment forms stay in the existing billing flow. Remove the payment element from this Votel form, or keep collecting payment where you do today.' };
      return { title: 'This field type is not supported in the parent portal yet', action: 'Replace it with a supported type (text, long text, date of birth, dropdown, checkbox, consent, file upload, signature, phone, email) in the Votel form builder, then Refresh.' };
    case 'node_behaviour_unsupported':
      return { title: 'This field has rules the portal would ignore (conditional logic, validation or defaults)', action: 'The portal does not evaluate Votel conditional/validation rules, so importing it could show or accept the wrong things. Remove the rule or split the form, then Refresh.' };
    case 'node_property_unknown': return { title: 'This field uses a setting the portal does not understand', action: 'Remove the setting in Votel (or ask support to review it), then Refresh.' };
    case 'full_name_mapping_ambiguous': return { title: "A 'full name' field is mapped to the contact's own name", action: 'Unmap it, or map it to a custom student field, in Votel.' };
    case 'contact_field_unsupported': return { title: 'This field is mapped to a contact field the portal cannot use', action: 'Map it to a custom field (or no field) in Votel.' };
    case 'contact_field_duplicate': return { title: 'Two fields are mapped to the same contact field', action: 'Give each field its own mapping in Votel.' };
    case 'mapping_on_signature': return { title: 'A signature cannot be saved to a contact field', action: 'Unmap the signature field in Votel (signatures are stored with the submission).' };
    case 'button_action_unsupported': return { title: 'This button does something other than submit', action: 'Use a standard submit button.' };
    case 'select_no_options': return { title: 'A dropdown has no options', action: 'Add options in Votel.' };
    default: return { title: message, action: 'Fix this in the Votel form builder, then Refresh.' };
  }
}

// ---- per-family completion view --------------------------------------------
export type FamilyState = 'completed' | 'pending' | 'syncing' | 'needs_attention' | 'conflict';
export function familyState(subs: Array<Pick<SubLite, 'syncStatus'>>): FamilyState {
  if (subs.length === 0) return 'pending';
  if (subs.some((s) => s.syncStatus === 'conflict')) return 'conflict';
  if (subs.some((s) => ['failed', 'failed_permanent', 'unverified'].includes(s.syncStatus))) return 'needs_attention';
  if (subs.some((s) => ['pending', 'in_flight'].includes(s.syncStatus))) return 'syncing';
  return 'completed';
}
