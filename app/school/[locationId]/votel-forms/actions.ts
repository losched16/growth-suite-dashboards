'use server';

// Server actions for the staging-only Votel Forms screen.
// Each action: (1) re-checks the staging flag, (2) re-resolves the school from the
// locationId on the route (never from a form field), (3) validates input server-side.

import { notFound, redirect } from 'next/navigation';
import { cookies } from 'next/headers';
import { SCHOOL_SESSION_COOKIE, verifySchoolSession, sessionHasFeature } from '@/lib/auth/school';
import { loadSchoolByLocationId } from '@/lib/dashboards/loader';
import { votelAdminEnabled, checkApproval, parseAssignment, writableCandidates, parsePublish, defaultWritableFields, diffFormVersions, explainIssue } from '@/lib/votel/admin';
import { createReadOnlyVotelClient } from '@/lib/votel/admin-server';
import { adaptVotelForm } from '@/lib/votel/form-adapter';
import * as q from '@/lib/votel/admin-queries';

// Every action is feature-gated for direct-Votel sessions: viewing/registering needs school.forms.view; anything that publishes,
// assigns, resolves conflicts or retries syncs is SENSITIVE and needs school.forms.publish with a fresh live Votel verification.
async function guard(locationId: string, sensitive = true) {
  if (!votelAdminEnabled()) notFound();
  const school = await loadSchoolByLocationId(locationId);
  if (!school) notFound();
  const ss = await verifySchoolSession((await cookies()).get(SCHOOL_SESSION_COOKIE)?.value);
  if (ss?.via === 'votel-direct') {
    const ok = ss.school_id === school.id && await sessionHasFeature(ss, sensitive ? 'school.forms.publish' : 'school.forms.view', { sensitive });
    if (!ok) notFound();
  }
  return school;
}
const back = (locationId: string, msg: string, kind: 'msg' | 'err' = 'msg') =>
  redirect(`/school/${encodeURIComponent(locationId)}/votel-forms?${kind}=${encodeURIComponent(msg)}`);

export async function registerFormAction(locationId: string, formData: FormData) {
  const school = await guard(locationId, false);
  const votelFormId = String(formData.get('votel_form_id') ?? '');
  // Re-fetch from Votel by id: the browser's copy of the form is never trusted.
  let form;
  try { form = await createReadOnlyVotelClient().getForm(votelFormId); } catch { return back(locationId, 'Could not read that form from Votel.', 'err'); }
  const r = await q.registerAndImport(school.id, form);
  return back(locationId, r.importId ? `Imported ${form.name} v${adaptVotelForm(form).report.version} for review${r.ok ? '' : ' (has compatibility errors)'}.` : 'That exact version is already imported.');
}

export async function decideImportAction(locationId: string, importId: string, decision: 'approve' | 'reject', formData: FormData) {
  const school = await guard(locationId);
  const imp = (await q.listImports(school.id)).find((i) => i.id === importId);
  if (!imp) return back(locationId, 'Import not found.', 'err');
  if (decision === 'reject') { await q.setImportDecision(school.id, importId, 'rejected', [], 'school-admin'); return back(locationId, 'Import rejected.'); }
  const picked = formData.getAll('writable').map(String);
  const allowed = new Set(writableCandidates(imp.mappings));
  const writable = picked.filter((f) => allowed.has(f));
  const check = checkApproval(imp.compat_report, imp.mappings, writable);
  if (!check.ok) return back(locationId, check.errors.join('; '), 'err');
  await q.setImportDecision(school.id, importId, 'approved', writable, 'school-admin');
  return back(locationId, 'Import approved.');
}

export async function createAssignmentAction(locationId: string, formData: FormData) {
  const school = await guard(locationId);
  // The select posts "<votel_form_id>|<version>"; split it here, then validate everything server-side.
  const ref = String(formData.get('form_ref') ?? '').split('|');
  const parsed = parseAssignment((k) => {
    if (k === 'votel_form_id') return ref[0] ?? null;
    if (k === 'version') return ref[1] ?? null;
    const v = formData.get(k); return typeof v === 'string' ? v : null;
  });
  if (!parsed.ok) return back(locationId, parsed.errors.join('; '), 'err');
  const r = await q.createAssignment(school.id, parsed.value);
  return back(locationId, r.ok ? 'Assignment created (draft). Publish it when ready.' : r.error, r.ok ? 'msg' : 'err');
}

export async function setAssignmentStatusAction(locationId: string, id: string, status: 'published' | 'unpublished' | 'closed') {
  const school = await guard(locationId);
  const ok = await q.setAssignmentStatus(school.id, id, status);
  return back(locationId, ok ? `Assignment ${status}.` : 'Assignment not found.', ok ? 'msg' : 'err');
}

export async function resolveConflictAction(locationId: string, submissionId: string, decision: 'apply' | 'keep') {
  const school = await guard(locationId);
  const ok = await q.resolveConflict(school.id, submissionId, decision);
  return back(locationId, ok ? (decision === 'apply' ? 'Parent answer re-queued; Votel will be overwritten after a fresh read.' : "Kept Votel's current value; the parent's change was not applied.") : 'Only conflicts can be resolved here.', ok ? 'msg' : 'err');
}

export async function retrySyncAction(locationId: string, submissionId: string) {
  const school = await guard(locationId);
  const ok = await q.queueRetry(school.id, submissionId);
  return back(locationId, ok ? 'Queued for retry.' : 'Only failed or needs-review submissions can be retried.', ok ? 'msg' : 'err');
}

/**
 * One click: register (idempotent) → compatibility check → safe-default approval → publish.
 * - Incompatible forms are refused with plain-language reasons; nothing is imported as approved.
 * - Writeback defaults to parent-supplied custom fields only; sensitive/operational fields need the
 *   explicit "Advanced field permissions" tick; unmapped nodes never write.
 * - A NEW version of an already-approved form that changes mappings / validation / completion needs the
 *   administrator to review the listed changes before it is published (confirm_review).
 */
export async function publishFormAction(locationId: string, formData: FormData) {
  const school = await guard(locationId);
  const parsed = parsePublish((k) => { const v = formData.get(k); return typeof v === 'string' ? v : null; }, (k) => formData.getAll(k).map(String));
  if (!parsed.ok) return back(locationId, parsed.errors.join('; '), 'err');
  const p = parsed.value;
  let form;
  try { form = await createReadOnlyVotelClient().getForm(p.votelFormId); } catch { return back(locationId, 'Could not read that form from Votel.', 'err'); }
  const adapted = adaptVotelForm(form);
  if (!adapted.report.ok) {
    const first = adapted.report.issues.filter((i) => i.severity === 'error')[0];
    const e = first ? explainIssue(first.code, first.message) : { title: 'This form is not compatible yet', action: 'Fix it in Votel and try again.' };
    return back(locationId, `"${form.name}" cannot be published yet: ${e.title}. ${e.action}`, 'err');
  }
  await q.registerAndImport(school.id, form);
  const version = adapted.report.version;
  const imp = (await q.listImports(school.id)).find((i) => i.votel_form_id === form.id && i.version === version && i.schema_hash === adapted.report.schemaHash);
  if (!imp) return back(locationId, 'Could not record the form import.', 'err');

  if (imp.status === 'rejected') return back(locationId, 'This exact form version was rejected earlier. Change it in Votel (a new version) to publish.', 'err');
  if (imp.status === 'pending_review') {
    const prev = await q.latestApprovedImport(school.id, form.id, version);
    const d = prev ? diffFormVersions(prev.nodes, imp.nodes, prev.writable_contact_fields) : { material: false, reasons: [] as string[] };
    if (d.material && formData.get('confirm_review') !== '1') {
      return back(locationId, `"${form.name}" changed in Votel since you approved it. Review before publishing: ${d.reasons.join(' ')} Open "Form changes to review" below.`, 'err');
    }
    const defaults = defaultWritableFields(imp.mappings);
    const allowedAdvanced = new Set(defaults.needsAuthorization.map((x) => x.field));
    const mappedNow = new Set(Object.values(imp.mappings));
    const carried = d.material ? [] : (prev?.writable_contact_fields ?? []).filter((f) => mappedNow.has(f));
    const writable = [...new Set([...defaults.safe, ...carried, ...p.advancedWritable.filter((f) => allowedAdvanced.has(f))])];
    const check = checkApproval(imp.compat_report, imp.mappings, writable);
    if (!check.ok) return back(locationId, check.errors.join('; '), 'err');
    await q.setImportDecision(school.id, imp.id, 'approved', writable, 'school-admin');
  }
  const targets = await q.publishTargets(school.id, p.familyId, p.scope);
  if (targets !== 'school_wide' && targets.length === 0) return back(locationId, 'No families or students matched, so nothing was published.', 'err');
  let created = 0; let again = 0;
  for (const t of targets === 'school_wide' ? [{ familyId: null, studentId: null }] : targets) {
    const r = await q.publishAssignment(school.id, { votelFormId: form.id, version, academicYear: p.academicYear, dueDate: p.dueDate, required: p.required, familyId: t.familyId, studentId: t.studentId });
    if (r === 'created') created++; else again++;
  }
  return back(locationId, `Published "${form.name}" to the Parent Portal (${created} new${again ? `, ${again} already published` : ''}).`);
}
