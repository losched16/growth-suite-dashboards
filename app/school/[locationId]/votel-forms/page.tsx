// /school/[locationId]/votel-forms — STAGING-ONLY Parent Portal → Votel Forms management.
//
// Schools discover/register NATIVE Votel forms (built in Votel's own form builder), review the
// compatibility report, approve an import (choosing which custom fields may be written back),
// publish/unpublish it to the parent portal, assign it to all families / one family / one student,
// and track pending, completed and failed-sync submissions. This is NOT a form builder.
// Off unless VOTEL_FORMS_ADMIN_ENABLED=true and not production.

import { notFound } from 'next/navigation';
import { cookies } from 'next/headers';
import { SCHOOL_SESSION_COOKIE, verifySchoolSession, sessionHasFeature } from '@/lib/auth/school';
import { loadSchoolByLocationId } from '@/lib/dashboards/loader';
import { AutoSubmitForm } from '@/lib/widgets/components/_shared/AutoSubmitForm';
import { PreserveEmbedParams, clearHref } from '@/lib/widgets/components/_shared/PreserveEmbedParams';
import { votelAdminEnabled, rollup, writableCandidates, STATUS_LABEL, explainIssue, familyState, defaultWritableFields, diffFormVersions, type FamilyState } from '@/lib/votel/admin';
import { createReadOnlyVotelClient } from '@/lib/votel/admin-server';
import { adaptVotelForm } from '@/lib/votel/form-adapter';
import type { VotelForm } from '@/lib/votel/types';
import * as q from '@/lib/votel/admin-queries';
import {
  registerFormAction, resolveConflictAction, decideImportAction, createAssignmentAction, setAssignmentStatusAction, retrySyncAction, publishFormAction,
} from './actions';

const STATE_TEXT: Record<FamilyState, string> = { completed: 'Completed', pending: 'Not started', syncing: 'Submitted — syncing', needs_attention: 'Needs attention', conflict: 'Conflict — review' };
const STATE_CLS: Record<FamilyState, string> = { completed: 'text-emerald-700', pending: 'text-slate-500', syncing: 'text-sky-700', needs_attention: 'font-semibold text-rose-700', conflict: 'font-semibold text-amber-700' };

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
  {
    // Direct-Votel sessions need the explicit feature capability for THIS school (other session types are unchanged).
    const ss = await verifySchoolSession((await cookies()).get(SCHOOL_SESSION_COOKIE)?.value);
    if (ss?.via === 'votel-direct' && (ss.school_id !== school.id || !(await sessionHasFeature(ss, 'school.forms.view')))) notFound();
  }
  const current = { chrome: one(sp.chrome) || undefined, embed_token: one(sp.embed_token) || undefined } as Record<string, string | undefined>;
  const statusFilter = one(sp.status);

  const [imports, assignments, subs, families] = await Promise.all([q.listImports(school.id), q.listAssignments(school.id), q.listSubmissions(school.id), q.listFamilies(school.id)]);
  const pickFamily = families.some((f) => f.id === one(sp.pick_family)) ? one(sp.pick_family) : '';
  const pickStudents = pickFamily ? await q.listFamilyStudents(school.id, pickFamily) : [];

  // Discovery is a READ of Votel (no contact data); only when asked.
  let discovered: Array<{ form: VotelForm; ok: boolean; errors: number; issues: Array<{ nodeId: string | null; code: string; message: string }>; mappings: Record<string, string> }> = [];
  let discoverError = '';
  {
    // Automatic discovery on every load (form layouts only; no contact data is read).
    try {
      discovered = (await createReadOnlyVotelClient().listForms()).map((form) => {
        const r = adaptVotelForm(form).report;
        const issues = r.issues.filter((i) => i.severity === 'error');
        return { form, ok: r.ok, errors: issues.length, issues, mappings: adaptVotelForm(form).mappings };
      });
    } catch { discoverError = 'Could not list forms from Votel.'; }
  }
  const registered = new Set(imports.map((i) => i.votel_form_id));

  const yr = new Date().getUTCFullYear() + (new Date().getUTCMonth() >= 6 ? 0 : -1);
  const defaultYear = `${yr}-${String((yr + 1) % 100).padStart(2, '0')}`;
  const cards = discovered.filter((d) => d.form.status !== 'draft').map((d) => {
    const ad = adaptVotelForm(d.form);
    const curImp = imports.find((i) => i.votel_form_id === d.form.id && i.version === ad.report.version && i.schema_hash === ad.report.schemaHash);
    const prev = imports.find((i) => i.votel_form_id === d.form.id && i.status === 'approved' && i !== curImp);
    const diff = !curImp || curImp.status !== 'approved' ? (prev ? diffFormVersions(prev.nodes, d.form.nodes as never, prev.writable_contact_fields) : null) : null;
    const published = assignments.filter((a) => a.votel_form_id === d.form.id && a.status === 'published');
    return { ...d, defaults: defaultWritableFields(d.mappings), diff, published, curImp };
  });

  const rows = await Promise.all(assignments.map(async (a) => {
    const eligible = await q.eligibleFamilyIds(school.id, a);
    const mine = subs.filter((s) => s.assignmentId === a.id);
    const names = await q.familyNames(school.id, eligible);
    const perFamily = eligible.map((fid) => ({ fid, name: names[fid] ?? fid.slice(0, 8), state: familyState(mine.filter((s) => s.familyId === fid)), last: mine.find((s) => s.familyId === fid) }));
    return { a, mine, r: rollup(eligible, mine), perFamily };
  }));

  return (
    <main className="flex flex-1 flex-col bg-slate-50 p-6 min-h-screen">
      <div className="mx-auto w-full max-w-5xl space-y-8">
        <header>
          <h1 className="mt-2 text-xl font-semibold text-slate-900">Parent Portal Forms</h1>
          <p className="text-sm text-slate-600">Forms are built in Growth Suite. Publish them to parents here and track who has completed them. {school.name}</p>
          {one(sp.msg) && <p role="status" className="mt-3 rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{one(sp.msg)}</p>}
          {one(sp.err) && <p role="alert" className="mt-3 rounded border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{one(sp.err)}</p>}
        </header>

        {/* Publish: one card per native Votel form */}
        <section className="rounded-lg border border-slate-200 bg-white p-4" data-testid="publish-section">
          <h2 className="font-medium">Publish a form to the Parent Portal</h2>
          <p className="text-sm text-slate-600">Create the form in Growth Suite first. It appears here automatically — pick who completes it and click Publish. Parents then see it under Forms.</p>
          {discoverError && <p className="mt-2 text-sm text-rose-700">{discoverError}</p>}
          {cards.length === 0 && !discoverError && <p className="mt-2 text-sm text-slate-500">No published forms found yet. Build and publish a form in Growth Suite, then reload this page.</p>}
          <div className="mt-3 space-y-4">
            {cards.map((c) => (
              <div key={c.form.id} data-testid="form-card" className="rounded border border-slate-200 p-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="font-medium">{c.form.name} <span className="text-xs font-normal text-slate-500">version {String(c.form.version)}</span></h3>
                  <span className="text-xs">{c.published.length ? <span className="text-emerald-700">Published{c.published.some((p) => !p.family_id) ? ' to all families' : ` · ${c.published.length} assignment(s)`}</span> : <span className="text-slate-500">Not published</span>}</span>
                </div>
                {!c.ok ? (
                  <div data-testid="incompat" className="mt-2 rounded border border-rose-200 bg-rose-50 p-2 text-sm text-rose-900">
                    <p className="font-medium">This form can&apos;t be published yet — {c.errors} thing(s) to fix in Growth Suite:</p>
                    <ul className="mt-1 list-disc pl-5 text-xs">{c.issues.map((i, n) => { const e = explainIssue(i.code, i.message); return <li key={n}><strong>{e.title}.</strong> {e.action}</li>; })}</ul>
                  </div>
                ) : (
                  <>
                    {c.diff && c.diff.material && (
                      <div data-testid="review-changes" className="mt-2 rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">
                        <p className="font-medium">This form changed since you approved it — review before publishing:</p>
                        <ul className="mt-1 list-disc pl-5 text-xs">{c.diff.reasons.map((r, n) => <li key={n}>{r}</li>)}</ul>
                        <p className="mt-1 text-xs">Parents keep seeing the previous version until you publish this one.</p>
                      </div>)}
                    {c.diff && !c.diff.material && <p className="mt-2 text-xs text-slate-500">Minor wording/layout changes since your last approval — they will carry over automatically.</p>}
                    <form action={publishFormAction.bind(null, locationId)} className="mt-2 grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
                      <input type="hidden" name="votel_form_id" value={c.form.id} />
                      {c.diff?.material && <input type="hidden" name="confirm_review" value="1" />}
                      <label className="flex flex-col gap-1">Who completes it
                        <select name="family_id" className="rounded border p-1" defaultValue="" data-testid="who">
                          <option value="">All families</option>{families.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                        </select></label>
                      <label className="flex flex-col gap-1">One form per
                        <select name="scope" className="rounded border p-1" defaultValue="family" data-testid="scope">
                          <option value="family">Family</option><option value="student">Student</option></select></label>
                      <label className="flex flex-col gap-1">Academic year<input name="academic_year" defaultValue={defaultYear} className="rounded border p-1" required /></label>
                      <label className="flex flex-col gap-1">Deadline (optional)<input name="due_date" type="date" className="rounded border p-1" /></label>
                      <label className="flex items-center gap-2 sm:col-span-2"><input type="checkbox" name="required" data-testid="required" /> Required — parents see a &ldquo;Required&rdquo; badge and overdue forms are flagged</label>
                      {c.defaults.needsAuthorization.length > 0 && (
                        <details className="sm:col-span-2" data-testid="advanced-fields">
                          <summary className="cursor-pointer text-slate-600">Advanced field permissions</summary>
                          <p className="mt-1 text-xs text-slate-600">By default parents can update only ordinary family and student information{c.defaults.safe.length ? ` (${c.defaults.safe.join(', ')})` : ''}. These fields look sensitive or operational, so they stay prefill-only unless you authorize them:</p>
                          {c.defaults.needsAuthorization.map((f) => <label key={f.field} className="mr-4 mt-1 inline-flex items-center gap-1 text-xs" title={f.reason}><input type="checkbox" name="advanced_writable" value={f.field} /> {f.field}</label>)}
                        </details>)}
                      <button data-testid="publish-btn" className="rounded bg-emerald-700 px-3 py-2 font-medium text-white sm:col-span-2">Publish to Parent Portal</button>
                    </form>
                  </>)}
              </div>))}
          </div>
        </section>

        <details className="rounded-lg border border-slate-200 bg-white p-4" data-testid="advanced-tools">
          <summary className="cursor-pointer font-medium text-slate-700">Advanced: manual import review &amp; assignments</summary>
          <p className="mt-1 text-xs text-slate-500">Only needed to inspect import history, grant field permissions by hand, or create a draft assignment without publishing.</p>
          <div className="mt-3 space-y-6">
        {/* 1. Discover */}
        <section className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="font-medium">Register a form manually</h2>
          <p className="text-sm text-slate-600">Build the form in Votel&apos;s own form builder, then refresh here. Lists every form in the connected Votel account (form layouts only — no contact data is read).</p>
          <a data-testid="refresh-forms" className="mt-2 inline-block rounded bg-slate-900 px-3 py-1.5 text-sm text-white" href={`?${new URLSearchParams({ ...(current.chrome ? { chrome: current.chrome } : {}), ...(current.embed_token ? { embed_token: current.embed_token } : {}), discover: '1' })}`}>Reload forms</a>
          {discoverError && <p className="mt-2 text-sm text-rose-700">{discoverError}</p>}
          {discovered.length > 0 && (
            <table className="mt-3 w-full text-sm"><thead><tr className="text-left text-slate-500"><th>Form</th><th>Status</th><th>Version</th><th>Compatibility</th><th /></tr></thead><tbody>
              {discovered.map(({ form, ok, errors, issues }) => (
                <tr key={form.id} className="border-t align-top">
                  <td className="py-1.5">{form.name}</td><td>{form.status}</td><td>{String(form.version)}</td>
                  <td>{ok ? <span className="text-emerald-700">compatible</span> : (
                    <details data-testid="incompat"><summary className="cursor-pointer text-rose-700">Cannot be used yet — {errors} thing(s) to fix</summary>
                      <ul className="mt-1 list-disc pl-5 text-xs text-slate-700">{issues.map((i, n) => { const e = explainIssue(i.code, i.message); return <li key={n}><strong>{e.title}.</strong> {e.action} <span className="text-slate-400">({i.nodeId ?? 'form'})</span></li>; })}</ul>
                    </details>)}</td>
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
          <p className="text-sm text-slate-600">Choose who receives the form. Leave the family empty for every family in the school; pick a family for one family; also pick a student for a per-student form.</p>
          <AutoSubmitForm className="mt-2 flex items-center gap-2 text-sm">
            <PreserveEmbedParams current={current} />
            <label>Family <select name="pick_family" defaultValue={pickFamily} className="rounded border p-1" data-testid="pick-family">
              <option value="">All families</option>{families.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select></label>
            <noscript><button>Apply</button></noscript>
          </AutoSubmitForm>
          <form action={createAssignmentAction.bind(null, locationId)} className="mt-2 grid grid-cols-2 gap-2 text-sm">
            <input type="hidden" name="family_id" value={pickFamily} />
            <select name="form_ref" className="col-span-2 rounded border p-1" required defaultValue="" data-testid="form-ref">
              <option value="" disabled>Approved form…</option>
              {imports.filter((i) => i.status === 'approved').map((i) => <option key={i.id} value={`${i.votel_form_id}|${i.version}`}>{i.name} v{i.version}</option>)}
            </select>
            <input name="academic_year" placeholder="Academic year, e.g. 2026-27" className="rounded border p-1" required />
            <label className="flex items-center gap-2">Deadline <input name="due_date" type="date" className="rounded border p-1" /></label>
            <select name="student_id" className="rounded border p-1" defaultValue="" disabled={!pickFamily} data-testid="pick-student">
              <option value="">{pickFamily ? 'Family-level form (no specific student)' : 'Pick a family first to assign per student'}</option>
              {pickStudents.map((st) => <option key={st.id} value={st.id}>{st.name || st.id.slice(0, 8)}</option>)}
            </select>
            <label className="flex items-center gap-2"><input type="checkbox" name="required" data-testid="required" /> Required (parents see a &ldquo;Required&rdquo; badge; overdue is flagged)</label>
            <input name="grade_levels" placeholder="Grade levels (school-wide only; recorded, not enforced in v1)" className="col-span-2 rounded border p-1" />
            <button className="col-span-2 rounded bg-slate-900 px-3 py-1.5 text-white">Create draft assignment</button>
          </form>
        </section>

          </div>
        </details>

        {/* 4. Tracking */}
        <section className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="font-medium">Tracking</h2>
          <AutoSubmitForm className="my-2 flex items-center gap-2 text-sm">
            <PreserveEmbedParams current={current} />
            <label>Show <select name="status" defaultValue={statusFilter} className="rounded border p-1">
              <option value="">all submissions</option><option value="attention">needs attention</option><option value="ok">synced</option></select></label>
            <a href={clearHref(current)} className="text-slate-500 underline">clear</a>
            <noscript><button>Apply</button></noscript>
          </AutoSubmitForm>
          {rows.length === 0 ? <p className="text-sm text-slate-500">No assignments yet.</p> : rows.map(({ a, mine, r, perFamily }) => (
            <details key={a.id} className="border-t py-2">
              <summary className="cursor-pointer text-sm">
                <strong>{a.name}</strong> v{a.version} · {a.academic_year}{a.due_date ? ` · due ${a.due_date}` : ''}{a.required ? ' · required' : ''} · <em>{a.status}</em>
                {' — '}{r.completed}/{r.eligible} completed · {r.pending} pending · <span className={r.needsAttention ? 'font-semibold text-rose-700' : ''}>{r.needsAttention} need attention</span>
              </summary>
              <div className="mt-2 flex gap-2 text-sm">
                {a.status !== 'published' && <form action={setAssignmentStatusAction.bind(null, locationId, a.id, 'published')}><button className="rounded bg-emerald-700 px-2 py-0.5 text-white">Publish</button></form>}
                {a.status === 'published' && <form action={setAssignmentStatusAction.bind(null, locationId, a.id, 'unpublished')}><button className="rounded border px-2 py-0.5">Unpublish</button></form>}
              </div>
              <table className="mt-2 w-full text-xs" data-testid="family-status"><thead><tr className="text-left text-slate-500"><th>Family</th><th>Status</th><th>Last update</th></tr></thead><tbody>
                {perFamily.map((p) => <tr key={p.fid} className="border-t"><td className="py-1">{p.name}</td><td><span data-state={p.state} className={STATE_CLS[p.state]}>{STATE_TEXT[p.state]}</span></td><td className="text-slate-500">{p.last ? p.last.createdAt.slice(0, 16) : '—'}</td></tr>)}
              </tbody></table>
              <p className="mt-3 text-xs font-medium text-slate-500">Submissions &amp; CRM sync</p>
              <table className="mt-1 w-full text-xs"><tbody>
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
