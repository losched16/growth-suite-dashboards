// REAL-DATABASE tests for lib/votel/admin-queries.ts (the actual SQL), against a disposable PostgreSQL
// database with SYNTHETIC data. Skipped unless VOTEL_TEST_PG_ADMIN_URL is set. Creates and drops its own database.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';

const ADMIN = process.env.VOTEL_TEST_PG_ADMIN_URL; const skip = !ADMIN;
const G = path.join(process.cwd(), 'lib/votel/__tests__/db/generated');
const dbName = 'votel_adm_' + crypto.randomBytes(4).toString('hex');
const S1 = '11111111-1111-4111-8111-111111111111', S2 = '22222222-2222-4222-8222-222222222222';
const FA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', FB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', FC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PA = 'a0000000-0000-4000-8000-00000000000a', PB = 'b0000000-0000-4000-8000-00000000000b', PC = 'c0000000-0000-4000-8000-00000000000c';
const SA1 = 'd1000000-0000-4000-8000-0000000000a1', SC1 = 'd4000000-0000-4000-8000-0000000000c1';
const FORM = '3b45cea2-5cf7-4335-975e-266440f8995f';

let admin: pg.Client, q: pg.Client; let aq: typeof import('../../admin-queries.ts'); let dbmod: typeof import('@/lib/db');
const sql = async (t: string, p: unknown[] = []) => (await q.query(t, p)).rows;
const T = (n: string, f: () => Promise<void>) => test(n, { skip }, f);

const form = (version: number, extra: object[] = []) => ({ id: FORM, name: 'Synthetic Test Form', slug: 'UcQS', status: 'published' as const, version, nodes: [
  { id: 'n_first', type: 'first_name', label: 'First', contactField: 'first_name' },
  { id: 'n_s1a', type: 'textarea', label: 'Allergies', contactField: 'custom_student_1_allergies' },
  { id: 'n_btn', type: 'button', label: 'Submit', buttonOptions: { text: 'Submit', action: 'submit' } }, ...extra] });

before(async () => {
  if (skip) return;
  admin = new pg.Client({ connectionString: ADMIN, ssl: { rejectUnauthorized: false } }); await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN!); url.pathname = '/' + dbName; process.env.DATABASE_URL = url.toString();
  q = new pg.Client({ connectionString: url.toString(), ssl: { rejectUnauthorized: false } }); await q.connect();
  await q.query(fs.readFileSync(path.join(G, 'baseline-schema.sql'), 'utf8'));
  await q.query(`INSERT INTO schools (id,name) VALUES ($1,'S1'),($2,'S2')`, [S1, S2]);
  await q.query(`INSERT INTO families (id,school_id) VALUES ($1,$4),($2,$4),($3,$5)`, [FA, FB, FC, S1, S2]);
  await q.query(`INSERT INTO parents (id,family_id,school_id,is_primary,email) VALUES ($1,$4,$7,true,'a@x.invalid'),($2,$5,$7,true,'b@x.invalid'),($3,$6,$8,true,'c@x.invalid')`, [PA, PB, PC, FA, FB, FC, S1, S2]);
  await q.query(`INSERT INTO students (id,family_id) VALUES ($1,$3),($2,$4)`, [SA1, SC1, FA, FC]);
  await q.query(fs.readFileSync(path.join(G, 'votel_001_foundation.sql'), 'utf8'));
  aq = await import('../../admin-queries.ts'); dbmod = await import('@/lib/db');
});
after(async () => { if (skip) return; try { await dbmod?.getPool().end(); } catch { /* */ } await q?.end(); await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin?.end(); });

let importId: string;
T('discover/register: registers the form and records a pending_review import; re-registering the same version is idempotent', async () => {
  const r = await aq.registerAndImport(S1, form(1.1) as never);
  assert.ok(r.ok); assert.ok(r.importId); importId = r.importId!;
  const again = await aq.registerAndImport(S1, form(1.1) as never);
  assert.equal(again.importId, null, 'same version+hash is not duplicated');
  const list = await aq.listImports(S1);
  assert.equal(list.length, 1); assert.equal(list[0].status, 'pending_review'); assert.equal(list[0].name, 'Synthetic Test Form');
  assert.deepEqual(list[0].mappings, { n_first: 'first_name', n_s1a: 'custom_student_1_allergies' });
  assert.equal((await sql(`SELECT count(*)::int n FROM votel_forms`))[0].n, 1);
});
T('version drift: an edited form with the same version number becomes a NEW pending import, not a silent replacement', async () => {
  const r = await aq.registerAndImport(S1, form(1.1, [{ id: 'n_x', type: 'text', label: 'Extra' }]) as never);
  assert.ok(r.importId);
  assert.equal((await aq.listImports(S1)).length, 2);
  await q.query(`DELETE FROM votel_form_imports WHERE id=$1`, [r.importId]);
});
T('an incompatible form (payment) registers but its report is not ok', async () => {
  const bad = form(2.0, [{ id: 'n_pay', type: 'payment', label: 'Pay' }]);
  bad.id = '4b45cea2-5cf7-4335-975e-266440f8995f';
  const r = await aq.registerAndImport(S1, bad as never); assert.equal(r.ok, false);
  const rows = await aq.listImports(S1); const imp = rows.find((x) => x.votel_form_id === bad.id)!;
  assert.equal(imp.compat_report.ok, false);
  await q.query(`DELETE FROM votel_form_imports WHERE votel_form_id=$1`, [bad.id]); await q.query(`DELETE FROM votel_forms WHERE votel_form_id=$1`, [bad.id]);
});
T('approval is school-scoped, one-way from pending_review, and stores only the chosen writable fields', async () => {
  assert.equal(await aq.setImportDecision(S2, importId, 'approved', ['custom_student_1_allergies'], 'attacker@s2'), false, 'other school cannot approve');
  assert.equal((await sql(`SELECT status FROM votel_form_imports WHERE id=$1`, [importId]))[0].status, 'pending_review');
  assert.equal(await aq.setImportDecision(S1, importId, 'approved', ['custom_student_1_allergies'], 'admin@s1'), true);
  const [r] = await sql(`SELECT status,writable_contact_fields w,approved_by FROM votel_form_imports WHERE id=$1`, [importId]);
  assert.deepEqual([r.status, r.w, r.approved_by], ['approved', ['custom_student_1_allergies'], 'admin@s1']);
  assert.equal(await aq.setImportDecision(S1, importId, 'rejected', [], 'admin@s1'), false, 'cannot flip an already-decided import');
});
T('publish: requires an approved import for exactly that school+form+version', async () => {
  const base = { votelFormId: FORM, academicYear: '2026-27', dueDate: '2026-09-01', familyId: null, studentId: null, eligibility: { gradeLevels: ['3'] } };
  assert.deepEqual(await aq.createAssignment(S1, { ...base, version: '9.9' }), { ok: false, error: 'That form version has no approved import.' });
  assert.equal((await aq.createAssignment(S2, { ...base, version: '1.1' })).ok, false, 'school 2 has no approved import of its own');
  assert.deepEqual(await aq.createAssignment(S1, { ...base, version: '1.1' }), { ok: true });
  assert.equal((await aq.listAssignments(S1)).length, 1);
  assert.equal((await aq.listAssignments(S2)).length, 0, 'cross-school listing isolated');
});
T('assign to family/student: rejects other-school families and students outside the family', async () => {
  const base = { votelFormId: FORM, version: '1.1', academicYear: '2026-27', dueDate: null, eligibility: {} };
  assert.equal((await aq.createAssignment(S1, { ...base, familyId: FC, studentId: null })).ok, false, 'family from school 2');
  assert.equal((await aq.createAssignment(S1, { ...base, familyId: FB, studentId: SA1 })).ok, false, 'student not in that family');
  assert.equal((await aq.createAssignment(S1, { ...base, familyId: FA, studentId: SC1 })).ok, false, 'student of another school');
  assert.equal((await aq.createAssignment(S1, { ...base, familyId: FA, studentId: SA1 })).ok, true);
  assert.equal((await aq.createAssignment(S1, { ...base, familyId: FB, studentId: null })).ok, true);
});
T('publish/unpublish/close are school-scoped', async () => {
  const a = (await aq.listAssignments(S1))[0];
  assert.equal(await aq.setAssignmentStatus(S2, a.id, 'published'), false, 'other school cannot change it');
  assert.equal(await aq.setAssignmentStatus(S1, a.id, 'published'), true);
  assert.equal((await sql(`SELECT status FROM votel_form_assignments WHERE id=$1`, [a.id]))[0].status, 'published');
  assert.equal(await aq.setAssignmentStatus(S1, a.id, 'unpublished'), true);
  assert.equal(await aq.setAssignmentStatus(S1, a.id, 'closed'), true);
});
T('eligible families: explicit family wins; "all" lists only active parents\' families in THIS school', async () => {
  assert.deepEqual(await aq.eligibleFamilyIds(S1, { family_id: FA }), [FA]);
  assert.deepEqual((await aq.eligibleFamilyIds(S1, { family_id: null })).sort(), [FA, FB].sort());
  assert.deepEqual(await aq.eligibleFamilyIds(S2, { family_id: null }), [FC]);
  await q.query(`UPDATE parents SET status='inactive' WHERE id=$1`, [PB]);
  assert.deepEqual(await aq.eligibleFamilyIds(S1, { family_id: null }), [FA]); await q.query(`UPDATE parents SET status='active' WHERE id=$1`, [PB]);
});
T('tracking + retry: statuses roll up per school; retry only requeues failed/unverified, and only in the caller\'s school', async () => {
  const [asg] = await sql(`SELECT id FROM votel_form_assignments WHERE school_id=$1 LIMIT 1`, [S1]);
  const mk = (school: string, fam: string, parent: string, st: string) => q.query(`INSERT INTO votel_submissions (school_id,family_id,parent_id,assignment_id,votel_form_id,form_version,idempotency_key,answers,sync_status,attempts,last_error) VALUES ($1,$2,$3,$4,$5,'1.1',$6,'{}',$7,2,'write_http_500') RETURNING id`, [school, fam, parent, asg.id, FORM, crypto.randomBytes(8).toString('hex'), st]).then((r) => r.rows[0].id as string);
  const failed = await mk(S1, FA, PA, 'failed'), synced = await mk(S1, FB, PB, 'synced'), unver = await mk(S1, FA, PA, 'unverified'), other = await mk(S2, FC, PC, 'failed');
  const subs = await aq.listSubmissions(S1);
  assert.equal(subs.length, 3, 'school 2 submission not visible'); assert.ok(!subs.some((s) => s.id === other));
  assert.deepEqual(subs.map((s) => s.syncStatus).sort(), ['failed', 'synced', 'unverified']);
  assert.equal(await aq.queueRetry(S1, synced), false, 'synced rows are never requeued');
  assert.equal(await aq.queueRetry(S2, failed), false, 'other school cannot requeue');
  assert.equal(await aq.queueRetry(S1, failed), true); assert.equal(await aq.queueRetry(S1, unver), true);
  assert.deepEqual((await sql(`SELECT sync_status s FROM votel_submissions WHERE id=ANY($1) ORDER BY 1`, [[failed, unver]])).map((r) => r.s), ['pending', 'pending']);
  assert.equal((await sql(`SELECT sync_status s FROM votel_submissions WHERE id=$1`, [other]))[0].s, 'failed');
});
T('conflict resolution: only conflict rows, only own school; apply re-queues with baseline reset; keep drops the parent change', async () => {
  const [asg] = await sql(`SELECT id FROM votel_form_assignments WHERE school_id=$1 LIMIT 1`, [S1]);
  const patch = JSON.stringify({ contactId: 'c', fields: { custom_x: 'new' }, before: { custom_x: 'seen' } });
  const mk = (school: string, fam: string, parent: string, st: string) => q.query(`INSERT INTO votel_submissions (school_id,family_id,parent_id,assignment_id,votel_form_id,form_version,idempotency_key,answers,sync_status,attempts,patch) VALUES ($1,$2,$3,$4,$5,'1.1',$6,'{}',$7,3,$8) RETURNING id`, [school, fam, parent, asg.id, FORM, crypto.randomBytes(8).toString('hex'), st, patch]).then((r) => r.rows[0].id as string);
  const c1 = await mk(S1, FA, PA, 'conflict'), c2 = await mk(S1, FB, PB, 'conflict'), failed = await mk(S1, FA, PA, 'failed'), other = await mk(S2, FC, PC, 'conflict');
  assert.equal(await aq.resolveConflict(S1, failed, 'apply'), false, 'not a conflict');
  assert.equal(await aq.resolveConflict(S2, c1, 'apply'), false, 'other school cannot resolve');
  assert.equal(await aq.resolveConflict(S1, c1, 'apply'), true);
  const [r1] = await sql(`SELECT sync_status s, attempts a, patch p FROM votel_submissions WHERE id=$1`, [c1]);
  assert.equal(r1.s, 'pending'); assert.equal(r1.a, 0); assert.deepEqual(r1.p.before, {}); assert.deepEqual(r1.p.fields, { custom_x: 'new' });
  assert.equal(await aq.resolveConflict(S1, c2, 'keep'), true);
  const [r2] = await sql(`SELECT sync_status s, last_error e FROM votel_submissions WHERE id=$1`, [c2]);
  assert.equal(r2.s, 'no_changes'); assert.equal(r2.e, 'conflict_kept_votel_value');
  assert.equal((await sql(`SELECT sync_status s FROM votel_submissions WHERE id=$1`, [other]))[0].s, 'conflict');
  assert.equal(await aq.resolveConflict(S1, c1, 'keep'), false, 'already resolved');
});
T('submission files: school sees metadata for its own submissions only (never the bytes, never another school\'s)', async () => {
  const [asg] = await sql(`SELECT id FROM votel_form_assignments WHERE school_id=$1 LIMIT 1`, [S1]);
  const sub = async (school: string, fam: string, parent: string) => (await q.query(`INSERT INTO votel_submissions (school_id,family_id,parent_id,assignment_id,votel_form_id,form_version,idempotency_key,answers) VALUES ($1,$2,$3,$4,$5,'1.1',$6,'{}') RETURNING id`, [school, fam, parent, asg.id, FORM, crypto.randomBytes(8).toString('hex')])).rows[0].id as string;
  const s1 = await sub(S1, FA, PA), s2 = await sub(S2, FC, PC);
  const ins = (id: string, school: string, name: string) => q.query(`INSERT INTO votel_submission_files (submission_id,school_id,field_key,original_filename,mime_type,size_bytes,sha256,contents) VALUES ($1,$2,'n_up',$3,'application/pdf',4,'abc',$4)`, [id, school, name, Buffer.from('%PDF')]);
  await ins(s1, S1, 'one.pdf'); await ins(s2, S2, 'two.pdf');
  const mine = await aq.listSubmissionFiles(S1, s1);
  assert.deepEqual(mine.map((f) => f.originalFilename), ['one.pdf']); assert.ok(!('contents' in mine[0]));
  assert.deepEqual(await aq.listSubmissionFiles(S1, s2), [], 'other school\'s submission is invisible');
  assert.deepEqual(await aq.listSubmissionFiles(S2, s1), []);
});
