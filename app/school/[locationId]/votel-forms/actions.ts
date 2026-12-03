'use server';

// Server actions for the staging-only Votel Forms screen.
// Each action: (1) re-checks the staging flag, (2) re-resolves the school from the
// locationId on the route (never from a form field), (3) validates input server-side.

import { notFound, redirect } from 'next/navigation';
import { loadSchoolByLocationId } from '@/lib/dashboards/loader';
import { votelAdminEnabled, checkApproval, parseAssignment, writableCandidates } from '@/lib/votel/admin';
import { createReadOnlyVotelClient } from '@/lib/votel/admin-server';
import { adaptVotelForm } from '@/lib/votel/form-adapter';
import * as q from '@/lib/votel/admin-queries';

async function guard(locationId: string) {
  if (!votelAdminEnabled()) notFound();
  const school = await loadSchoolByLocationId(locationId);
  if (!school) notFound();
  return school;
}
const back = (locationId: string, msg: string, kind: 'msg' | 'err' = 'msg') =>
  redirect(`/school/${encodeURIComponent(locationId)}/votel-forms?${kind}=${encodeURIComponent(msg)}`);

export async function registerFormAction(locationId: string, formData: FormData) {
  const school = await guard(locationId);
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
