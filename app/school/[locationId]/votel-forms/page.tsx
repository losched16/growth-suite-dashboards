// /school/[locationId]/votel-forms — STAGING-ONLY Parent Portal → Votel Forms management.
//
// Schools discover/register NATIVE Votel forms (built in Votel's own form builder), review the
// compatibility report, approve an import (choosing which custom fields may be written back),
// publish/unpublish it to the parent portal, assign it to all families / one family / one student,
// and track pending, completed and failed-sync submissions. This is NOT a form builder.
// Off unless VOTEL_FORMS_ADMIN_ENABLED=true and not production.

import { notFound } from 'next/navigation';
import { loadSchoolByLocationId } from '@/lib/dashboards/loader';
import { AutoSubmitForm } from '@/lib/widgets/components/_shared/AutoSubmitForm';
import { PreserveEmbedParams, clearHref } from '@/lib/widgets/components/_shared/PreserveEmbedParams';
import { votelAdminEnabled, rollup, writableCandidates, STATUS_LABEL } from '@/lib/votel/admin';
import { createReadOnlyVotelClient } from '@/lib/votel/admin-server';
import { adaptVotelForm } from '@/lib/votel/form-adapter';
import type { VotelForm } from '@/lib/votel/types';
import * as q from '@/lib/votel/admin-queries';
import {
  registerFormAction, resolveConflictAction, decideImportAction, createAssignmentAction, setAssignmentStatusAction, retrySyncAction,
} from './actions';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

type Params = Promise<{ locationId: string }>;
type SP = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? '';

export default async function VotelFormsPage({ params, searchParams }: { params: Params; searchParams: SP }) {
  if (!votelAdminEnabled()) notFound();
  const { locationId } = await params;
  const sp = await searchParams;
  const school = await loadSchoolByLocationId(locationId);
  if (!school) notFound();
  const current = { chrome: one(sp.chrome) || undefined, embed_token: one(sp.embed_token) || undefined } as Record<string, string | undefined>;
  const statusFilter = one(sp.status);

  const [imports, assignments, subs] = await Promise.all([q.listImports(school.id), q.listAssignments(school.id), q.listSubmissions(school.id)]);

  // Discovery is a READ of Votel (no contact data); only when asked.
  let discovered: Array<{ form: VotelForm; ok: boolean; errors: number }> = [];
  let discoverError = '';
  if (one(sp.discover) === '1') {
    try {
      discovered = (await createReadOnlyVotelClient().listForms()).map((form) => {
        const r = adaptVotelForm(form).report;
        return { form, ok: r.ok, errors: r.issues.filter((i) => i.severity === 'error').length };
      });
    } catch { discoverError = 'Could not list forms from Votel.'; }
  }
  const registered = new Set(imports.map((i) => i.votel_form_id));

  const rows = await Promise.all(assignments.map(async (a) => {
    const eligible = await q.eligibleFamilyIds(school.id, a);
    const mine = subs.filter((s) => s.assignmentId === a.id);
    return { a, mine, r: rollup(eligible, mine) };
  }));

  return (
    <main className="flex flex-1 flex-col bg-slate-50 p-6 min-h-screen">
      <div className="mx-auto w-full max-w-5xl space-y-8">
        <header>
          <p className="inline-block rounded bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900">STAGING ONLY</p>
          <h1 className="mt-2 text-xl font-semibold text-slate-900">Parent Portal — Votel Forms</h1>
          <p className="text-sm text-slate-600">Forms are built in Votel. Here you register them, approve what may be written back to the contact, and publish them to parents. {school.name}</p>
          {one(sp.msg) && <p role="status" className="mt-3 rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{one(sp.msg)}</p>}
          {one(sp.err) && <p role="alert" className="mt-3 rounded border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{one(sp.err)}</p>}
        </header>

        {/* 1. Discover */}
        <section className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="font-medium">1 · Discover Votel forms</h2>
          <p className="text-sm text-slate-600">Lists every form in the connected Votel account (schemas only — no contact data is read).</p>
          <a className="mt-2 inline-block rounded bg-slate-900 px-3 py-1.5 text-sm text-white" href={`?${new URLSearchParams({ ...(current.chrome ? { chrome: current.chrome } : {}), discover: '1' })}`}>Discover forms</a>
          {discoverError && <p className="mt-2 text-sm text-rose-700">{discoverError}</p>}
          {discovered.length > 0 && (
            <table className="mt-3 w-full text-sm"><thead><tr className="text-left text-slate-500"><th>Form</th><th>Status</th><th>Version</th><th>Compatibility</th><th /></tr></thead><tbody>
              {discovered.map(({ form, ok, errors }) => (
                <tr key={form.id} className="border-t">
                  <td className="py-1.5">{form.name}</td><td>{form.status}</td><td>{String(form.version)}</td>
                  <td>{ok ? <span className="text-emerald-700">compatible</span> : <span className="text-rose-700">{errors} unsupported element(s)</span>}</td>
                  <td className="text-right">{registered.has(form.id)
                    ? <span className="text-slate-400">registered</span>
                    : <form action={registerFormAction.bind(null, locationId)}><input type="hidden" name="votel_form_id" value={form.id} /><button className="rounded border px-2 py-0.5">Register</button></form>}</td>
                </tr>))}
            </tbody></table>)}
        </section>

        {/* 2. Imports */}
        <section className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="font-medium">2 · Review & approve imports</h2>
          {imports.length === 0 ? <p className="text-sm text-slate-500">Nothing registered yet.</p> : imports.map((i) => (
            <details key={i.id} className="border-t py-2">
              <summary className="cursor-pointer text-sm">
                <strong>{i.name}</strong> v{i.version} · <span className={i.status === 'approved' ? 'text-emerald-700' : i.status === 'rejected' ? 'text-rose-700' : 'text-amber-700'}>{i.status.replace('_', ' ')}</span>
                {' · '}{i.compat_report.mapped} mapped field(s){i.compat_report.rejected ? ` · ${i.compat_report.rejected} unsupported` : ''}
              </summary>
              {i.compat_report.issues.filter((x) => x.severity !== 'info').length > 0 && (
                <ul className="mt-2 list-disc pl-5 text-xs text-slate-600">{i.compat_report.issues.filter((x) => x.severity !== 'info').map((x, n) => <li key={n}><strong>{x.severity}</strong> {x.nodeId ?? ''} {x.message}</li>)}</ul>)}
              {i.status === 'pending_review' && (
                <form action={decideImportAction.bind(null, locationId, i.id, 'approve')} className="mt-2 text-sm">
                  <p className="text-slate-600">Fields the portal may write back to the Votel contact (everything else is prefill-only; name/email/phone are never written):</p>
                  {writableCandidates(i.mappings).map((f) => <label key={f} className="mr-4 inline-flex items-center gap-1"><input type="checkbox" name="writable" value={f} /> {f}</label>)}
                  <div className="mt-2 flex gap-2">
                    <button disabled={!i.compat_report.ok} className="rounded bg-emerald-700 px-3 py-1 text-white disabled:opacity-40">Approve</button>
                    <button formAction={decideImportAction.bind(null, locationId, i.id, 'reject')} className="rounded border px-3 py-1">Reject</button>
                  </div>
                </form>)}
              {i.status === 'approved' && <p className="mt-2 text-xs text-slate-600">Writable: {i.writable_contact_fields.join(', ') || 'none (prefill only)'}</p>}
            </details>))}
        </section>

        {/* 3. Assign & publish */}
        <section className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="font-medium">3 · Assign & publish</h2>
          <form action={createAssignmentAction.bind(null, locationId)} className="mt-2 grid grid-cols-2 gap-2 text-sm">
            <select name="form_ref" className="col-span-2 rounded border p-1" required defaultValue="">
              <option value="" disabled>Approved form…</option>
              {imports.filter((i) => i.status === 'approved').map((i) => <option key={i.id} value={`${i.votel_form_id}|${i.version}`}>{i.name} v{i.version}</option>)}
            </select>
            <input name="academic_year" placeholder="Academic year, e.g. 2026-27" className="rounded border p-1" required />
            <input name="due_date" type="date" className="rounded border p-1" />
            <input name="family_id" placeholder="Family id (blank = all families)" className="rounded border p-1" />
            <input name="student_id" placeholder="Student id (optional, needs family)" className="rounded border p-1" />
            <input name="grade_levels" placeholder="Grade levels (recorded only — not enforced in v1)" className="col-span-2 rounded border p-1" />
            <button className="col-span-2 rounded bg-slate-900 px-3 py-1.5 text-white">Create draft assignment</button>
          </form>
        </section>

        {/* 4. Tracking */}
        <section className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="font-medium">4 · Tracking</h2>
          <AutoSubmitForm className="my-2 flex items-center gap-2 text-sm">
            <PreserveEmbedParams current={current} />
            <label>Show <select name="status" defaultValue={statusFilter} className="rounded border p-1">
              <option value="">all submissions</option><option value="attention">needs attention</option><option value="ok">synced</option></select></label>
            <a href={clearHref(current)} className="text-slate-500 underline">clear</a>
            <noscript><button>Apply</button></noscript>
          </AutoSubmitForm>
          {rows.length === 0 ? <p className="text-sm text-slate-500">No assignments yet.</p> : rows.map(({ a, mine, r }) => (
            <details key={a.id} className="border-t py-2">
              <summary className="cursor-pointer text-sm">
                <strong>{a.name}</strong> v{a.version} · {a.academic_year}{a.due_date ? ` · due ${a.due_date}` : ''} · <em>{a.status}</em>
                {' — '}{r.completed}/{r.eligible} completed · {r.pending} pending · <span className={r.needsAttention ? 'font-semibold text-rose-700' : ''}>{r.needsAttention} need attention</span>
              </summary>
              <div className="mt-2 flex gap-2 text-sm">
                {a.status !== 'published' && <form action={setAssignmentStatusAction.bind(null, locationId, a.id, 'published')}><button className="rounded bg-emerald-700 px-2 py-0.5 text-white">Publish</button></form>}
                {a.status === 'published' && <form action={setAssignmentStatusAction.bind(null, locationId, a.id, 'unpublished')}><button className="rounded border px-2 py-0.5">Unpublish</button></form>}
              </div>
              <table className="mt-2 w-full text-xs"><tbody>
                {mine.filter((s) => statusFilter === 'attention' ? !['synced', 'no_changes'].includes(s.syncStatus) : statusFilter === 'ok' ? ['synced', 'no_changes'].includes(s.syncStatus) : true).map((s) => (
                  <tr key={s.id} className="border-t"><td className="py-1">{s.createdAt.slice(0, 16)}</td><td>{STATUS_LABEL[s.syncStatus]}</td><td className="text-slate-500">{s.lastError ?? ''}</td>
                    <td className="text-right">
                      {['failed', 'unverified'].includes(s.syncStatus) && <form action={retrySyncAction.bind(null, locationId, s.id)}><button className="rounded border px-2">Retry</button></form>}
                      {s.syncStatus === 'conflict' && (
                        <span className="inline-flex gap-1">
                          <form action={resolveConflictAction.bind(null, locationId, s.id, 'keep')}><button className="rounded border px-2" title="Keep the newer value in Votel; drop the parent's change">Keep Votel value</button></form>
                          <form action={resolveConflictAction.bind(null, locationId, s.id, 'apply')}><button className="rounded border px-2" title="Overwrite Votel with the parent's answer">Apply parent answer</button></form>
                        </span>)}
                    </td></tr>))}
              </tbody></table>
            </details>))}
        </section>
      </div>
    </main>
  );
}
