// DB access for the staging-only Votel Forms screen.
//
// STATUS: PROPOSED / UNTESTED AGAINST A DATABASE. Targets the tables in
// growth-suite-parent-portal/docs/votel/proposed-migrations/votel_001_foundation.sql,
// which are NOT applied anywhere. Every query is scoped by school_id.

import { query } from '@/lib/db';
import { adaptVotelForm, type CompatReport } from './form-adapter.ts';
import type { VotelForm } from './types.ts';
import type { AssignmentInput, SubLite } from './admin.ts';
import type { SyncStatus } from './types.ts';

export interface ImportRow {
  id: string; votel_form_id: string; version: string; schema_hash: string; status: 'pending_review' | 'approved' | 'rejected';
  compat_report: CompatReport;
  writable_contact_fields: string[]; mappings: Record<string, string>; name: string; imported_at: string;
  nodes: Array<Record<string, unknown> & { id: string }>;
}

export async function listImports(schoolId: string): Promise<ImportRow[]> {
  const { rows } = await query<ImportRow>(
    `SELECT i.id, i.votel_form_id, i.version, i.schema_hash, i.status, i.compat_report, i.writable_contact_fields, i.imported_at::text, i.nodes,
            COALESCE(f.name, '(unregistered)') AS name,
            (SELECT COALESCE(jsonb_object_agg(n->>'id', n->>'contactField'), '{}'::jsonb)
               FROM jsonb_array_elements(i.nodes) n WHERE COALESCE(n->>'contactField', '') <> '') AS mappings
       FROM votel_form_imports i LEFT JOIN votel_forms f ON f.school_id = i.school_id AND f.votel_form_id = i.votel_form_id
      WHERE i.school_id = $1 ORDER BY i.imported_at DESC`, [schoolId]);
  return rows;
}

/** Register a form and record its CURRENT version as a pending_review import (idempotent on version+hash). */
export async function registerAndImport(schoolId: string, form: VotelForm): Promise<{ importId: string | null; ok: boolean }> {
  const adapted = adaptVotelForm(form);
  await query(`INSERT INTO votel_forms (school_id, votel_form_id, name, slug) VALUES ($1,$2,$3,$4)
               ON CONFLICT (school_id, votel_form_id) DO UPDATE SET name = EXCLUDED.name, slug = EXCLUDED.slug`,
    [schoolId, form.id, form.name, form.slug]);
  const { rows } = await query<{ id: string }>(
    `INSERT INTO votel_form_imports (school_id, votel_form_id, version, schema_hash, nodes, compat_report)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)
     ON CONFLICT (school_id, votel_form_id, version, schema_hash) DO NOTHING RETURNING id`,
    [schoolId, form.id, adapted.report.version, adapted.report.schemaHash, JSON.stringify(form.nodes), JSON.stringify(adapted.report)]);
  return { importId: rows[0]?.id ?? null, ok: adapted.report.ok };
}

export async function setImportDecision(schoolId: string, importId: string, status: 'approved' | 'rejected', writable: string[], by: string): Promise<boolean> {
  const r = await query(
    `UPDATE votel_form_imports SET status = $3, writable_contact_fields = $4::text[], approved_by = $5, approved_at = now()
      WHERE id = $2 AND school_id = $1 AND status = 'pending_review'`, [schoolId, importId, status, status === 'approved' ? writable : [], by]);
  return (r.rowCount ?? 0) === 1;
}

export interface AssignmentRow {
  id: string; votel_form_id: string; version: string; status: string; family_id: string | null; student_id: string | null;
  academic_year: string; due_date: string | null; required: boolean; eligibility: { gradeLevels?: string[] }; name: string;
}
export async function listAssignments(schoolId: string): Promise<AssignmentRow[]> {
  const { rows } = await query<AssignmentRow>(
    `SELECT a.id, a.votel_form_id, a.version, a.status, a.family_id, a.student_id, a.academic_year, a.due_date::text, a.required, a.eligibility,
            COALESCE(f.name, '(unregistered)') AS name
       FROM votel_form_assignments a LEFT JOIN votel_forms f ON f.school_id = a.school_id AND f.votel_form_id = a.votel_form_id
      WHERE a.school_id = $1 ORDER BY a.created_at DESC`, [schoolId]);
  return rows;
}

/** Publishing requires an APPROVED import for exactly (form, version) in this school. */
export async function createAssignment(schoolId: string, a: AssignmentInput): Promise<{ ok: true } | { ok: false; error: string }> {
  const { rows: imp } = await query(`SELECT 1 FROM votel_form_imports WHERE school_id=$1 AND votel_form_id=$2 AND version=$3 AND status='approved' LIMIT 1`, [schoolId, a.votelFormId, a.version]);
  if (imp.length === 0) return { ok: false, error: 'That form version has no approved import.' };
  if (a.familyId) {
    const { rows } = await query(`SELECT 1 FROM families WHERE id=$1 AND school_id=$2`, [a.familyId, schoolId]);
    if (rows.length === 0) return { ok: false, error: 'Family not found in this school.' };
  }
  if (a.studentId) {
    const { rows } = await query(`SELECT 1 FROM students WHERE id=$1 AND family_id=$2`, [a.studentId, a.familyId]);
    if (rows.length === 0) return { ok: false, error: 'Student is not in that family.' };
  }
  await query(`INSERT INTO votel_form_assignments (school_id, votel_form_id, version, family_id, student_id, academic_year, due_date, required, eligibility)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
    [schoolId, a.votelFormId, a.version, a.familyId, a.studentId, a.academicYear, a.dueDate, a.required === true, JSON.stringify(a.eligibility)]);
  return { ok: true };
}

export interface FamilyOption { id: string; name: string }
/** Pickers: scoped to the school; names only (no contact data). */
export async function listFamilies(schoolId: string): Promise<FamilyOption[]> {
  const { rows } = await query<FamilyOption>(`SELECT id, COALESCE(NULLIF(display_name,''), 'Family ' || left(id::text, 8)) AS name FROM families WHERE school_id=$1 ORDER BY name LIMIT 500`, [schoolId]);
  return rows;
}
export interface StudentOption { id: string; name: string }
export async function listFamilyStudents(schoolId: string, familyId: string): Promise<StudentOption[]> {
  const { rows } = await query<StudentOption>(
    `SELECT s.id, trim(coalesce(s.first_name,'') || ' ' || coalesce(s.last_name,'')) AS name FROM students s JOIN families f ON f.id = s.family_id
      WHERE f.school_id=$1 AND s.family_id=$2 ORDER BY s.first_name`, [schoolId, familyId]);
  return rows;
}

export async function setAssignmentStatus(schoolId: string, id: string, status: 'published' | 'unpublished' | 'closed'): Promise<boolean> {
  const r = await query(`UPDATE votel_form_assignments SET status=$3, updated_at=now() WHERE id=$2 AND school_id=$1`, [schoolId, id, status]);
  return (r.rowCount ?? 0) === 1;
}

/** Family display names for the completion table (school-scoped). */
export async function familyNames(schoolId: string, ids: string[]): Promise<Record<string, string>> {
  if (ids.length === 0) return {};
  const { rows } = await query<{ id: string; name: string }>(`SELECT id, COALESCE(NULLIF(display_name,''), 'Family ' || left(id::text, 8)) AS name FROM families WHERE school_id=$1 AND id = ANY($2::uuid[])`, [schoolId, ids]);
  return Object.fromEntries(rows.map((r) => [r.id, r.name]));
}

export async function eligibleFamilyIds(schoolId: string, a: Pick<AssignmentRow, 'family_id'>): Promise<string[]> {
  if (a.family_id) return [a.family_id];
  const { rows } = await query<{ family_id: string }>(`SELECT DISTINCT family_id FROM parents WHERE school_id=$1 AND status='active'`, [schoolId]);
  return rows.map((r) => r.family_id);
}

export interface SubDetail extends SubLite { id: string; lastError: string | null; attempts: number; createdAt: string; assignmentId: string }
export async function listSubmissions(schoolId: string): Promise<SubDetail[]> {
  const { rows } = await query<{ id: string; family_id: string; student_id: string | null; sync_status: SyncStatus; last_error: string | null; attempts: number; created_at: string; assignment_id: string }>(
    `SELECT id, family_id, student_id, sync_status, last_error, attempts, created_at::text, assignment_id FROM votel_submissions WHERE school_id=$1 ORDER BY created_at DESC LIMIT 2000`, [schoolId]);
  return rows.map((r) => ({ id: r.id, familyId: r.family_id, studentId: r.student_id, syncStatus: r.sync_status, lastError: r.last_error, attempts: r.attempts, createdAt: r.created_at, assignmentId: r.assignment_id }));
}

/** Queue a failed/unverified sync for the portal's reconciler. Never writes to Votel from here. */
export async function queueRetry(schoolId: string, submissionId: string): Promise<boolean> {
  const r = await query(`UPDATE votel_submissions SET sync_status='pending', next_attempt_at=now(), updated_at=now()
                          WHERE id=$2 AND school_id=$1 AND sync_status IN ('failed','unverified')`, [schoolId, submissionId]);
  return (r.rowCount ?? 0) === 1;
}

/**
 * Resolve a stale-overwrite conflict (a human decision; automation never does this).
 *  apply: re-queue the parent's answer; the portal re-reads Votel and overwrites (baseline reset).
 *  keep : keep Votel's newer value; the parent's change is dropped (row becomes no_changes, reason recorded).
 */
export async function resolveConflict(schoolId: string, submissionId: string, decision: 'apply' | 'keep'): Promise<boolean> {
  const r = decision === 'apply'
    ? await query(`UPDATE votel_submissions SET sync_status='pending', attempts=0, next_attempt_at=now(), last_error='conflict_resolved_apply',
                           patch = jsonb_set(patch, '{before}', '{}'::jsonb), updated_at=now()
                    WHERE id=$2 AND school_id=$1 AND sync_status='conflict'`, [schoolId, submissionId])
    : await query(`UPDATE votel_submissions SET sync_status='no_changes', next_attempt_at=NULL, last_error='conflict_kept_votel_value', updated_at=now()
                    WHERE id=$2 AND school_id=$1 AND sync_status='conflict'`, [schoolId, submissionId]);
  return (r.rowCount ?? 0) === 1;
}

export interface FileMeta { id: string; fieldKey: string; originalFilename: string; mimeType: string; sizeBytes: number; sha256: string; uploadedAt: string }
/** Metadata only (never the bytes). Scoped by school. Downloads go through a guarded route, not this query. */
export async function listSubmissionFiles(schoolId: string, submissionId: string): Promise<FileMeta[]> {
  const { rows } = await query<{ id: string; field_key: string; original_filename: string; mime_type: string; size_bytes: number; sha256: string; uploaded_at: string }>(
    `SELECT id, field_key, original_filename, mime_type, size_bytes, sha256, uploaded_at::text FROM votel_submission_files WHERE school_id = $1 AND submission_id = $2 ORDER BY uploaded_at, id`, [schoolId, submissionId]);
  return rows.map((r) => ({ id: r.id, fieldKey: r.field_key, originalFilename: r.original_filename, mimeType: r.mime_type, sizeBytes: r.size_bytes, sha256: r.sha256, uploadedAt: r.uploaded_at }));
}

/** Newest APPROVED import of a form other than `exceptVersion` (used to detect material version changes). */
export async function latestApprovedImport(schoolId: string, votelFormId: string, exceptVersion: string): Promise<ImportRow | null> {
  return (await listImports(schoolId)).find((i) => i.votel_form_id === votelFormId && i.status === 'approved' && i.version !== exceptVersion) ?? null;
}

export interface TargetRow { familyId: string; studentId: string | null }
/** Who a publish applies to. Always school-scoped. Per-student = one assignment per student (portal supports one student per assignment). */
export async function publishTargets(schoolId: string, familyId: string | null, scope: 'family' | 'student'): Promise<TargetRow[] | 'school_wide'> {
  if (scope === 'family') return familyId ? [{ familyId, studentId: null }] : 'school_wide';
  const { rows } = await query<{ family_id: string; id: string }>(
    `SELECT s.family_id, s.id FROM students s JOIN families f ON f.id = s.family_id
      WHERE f.school_id = $1 AND ($2::uuid IS NULL OR s.family_id = $2::uuid)
        AND EXISTS (SELECT 1 FROM parents p WHERE p.family_id = f.id AND p.school_id = $1 AND p.status = 'active')
      ORDER BY s.family_id, s.id LIMIT 500`, [schoolId, familyId]);
  return rows.map((r) => ({ familyId: r.family_id, studentId: r.id }));
}

/** Idempotent: an identical (form, version, family, student, year) assignment is re-published instead of duplicated. */
export async function publishAssignment(schoolId: string, a: { votelFormId: string; version: string; academicYear: string; dueDate: string | null; required: boolean; familyId: string | null; studentId: string | null }): Promise<'created' | 'republished'> {
  const { rows } = await query<{ id: string }>(
    `SELECT id FROM votel_form_assignments WHERE school_id=$1 AND votel_form_id=$2 AND version=$3 AND academic_year=$4
        AND COALESCE(family_id::text,'')=COALESCE($5::text,'') AND COALESCE(student_id::text,'')=COALESCE($6::text,'') LIMIT 1`,
    [schoolId, a.votelFormId, a.version, a.academicYear, a.familyId, a.studentId]);
  // A newer version replaces older published versions for the same audience/year (parents never see two copies).
  await query(`UPDATE votel_form_assignments SET status='unpublished', updated_at=now() WHERE school_id=$1 AND votel_form_id=$2 AND version<>$3 AND academic_year=$4 AND status='published'
                 AND COALESCE(family_id::text,'')=COALESCE($5::text,'') AND COALESCE(student_id::text,'')=COALESCE($6::text,'')`,
    [schoolId, a.votelFormId, a.version, a.academicYear, a.familyId, a.studentId]);
  if (rows[0]) {
    await query(`UPDATE votel_form_assignments SET status='published', due_date=$3, required=$4, updated_at=now() WHERE id=$2 AND school_id=$1`, [schoolId, rows[0].id, a.dueDate, a.required]);
    return 'republished';
  }
  await query(`INSERT INTO votel_form_assignments (school_id, votel_form_id, version, status, family_id, student_id, academic_year, due_date, required, eligibility)
               VALUES ($1,$2,$3,'published',$4,$5,$6,$7,$8,'{}'::jsonb)`, [schoolId, a.votelFormId, a.version, a.familyId, a.studentId, a.academicYear, a.dueDate, a.required]);
  return 'created';
}
