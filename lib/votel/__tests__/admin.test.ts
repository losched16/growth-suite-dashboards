import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptVotelForm } from '../form-adapter.ts';
import { checkApproval, parseAssignment, rollup, votelAdminEnabled, writableCandidates, STATUS_LABEL } from '../admin.ts';

const F = '3b45cea2-5cf7-4335-975e-266440f8995f';
const form = (nodes: unknown[]) => adaptVotelForm({ id: F, name: 'x', slug: 's', status: 'published', version: 1.1, nodes: nodes as never });
const good = form([
  { id: 'a', type: 'first_name', contactField: 'first_name' },
  { id: 'b', type: 'textarea', contactField: 'custom_student_1_allergies' },
  { id: 'c', type: 'text', contactField: 'custom_emergency_contact_name' },
  { id: 'd', type: 'button', buttonOptions: { action: 'submit' } },
]);

test('staging gate: off by default, off in production even when flagged', () => {
  assert.equal(votelAdminEnabled({}), false);
  assert.equal(votelAdminEnabled({ VOTEL_FORMS_ADMIN_ENABLED: 'true' }), true);
  assert.equal(votelAdminEnabled({ VOTEL_FORMS_ADMIN_ENABLED: 'true', VERCEL_ENV: 'production' }), false);
  assert.equal(votelAdminEnabled({ VOTEL_FORMS_ADMIN_ENABLED: 'yes' }), false);
});

test('approval: only mapped custom_* fields can be writable; identity fields never', () => {
  assert.deepEqual(writableCandidates(good.mappings), ['custom_emergency_contact_name', 'custom_student_1_allergies']);
  assert.equal(checkApproval(good.report, good.mappings, ['custom_student_1_allergies']).ok, true);
  assert.match(checkApproval(good.report, good.mappings, ['first_name']).errors[0], /identity fields are never writable/);
  assert.match(checkApproval(good.report, good.mappings, ['custom_grade']).errors[0], /not mapped by this form version/);
  assert.match(checkApproval(good.report, good.mappings, ['nope!']).errors[0], /not a valid contact field/);
  assert.match(checkApproval(good.report, good.mappings, ['custom_student_1_allergies', 'custom_student_1_allergies']).errors[0], /duplicate/);
});

test('approval is refused for a form with unsupported elements', () => {
  const bad = form([{ id: 'p', type: 'payment' }, { id: 'a', type: 'text', contactField: 'custom_x' }]);
  const r = checkApproval(bad.report, bad.mappings, []);
  assert.equal(r.ok, false); assert.match(r.errors[0], /error/);
});

test('assignment parsing and eligibility rules', () => {
  const mk = (o: Record<string, string>) => parseAssignment((k) => o[k] ?? null);
  const base = { votel_form_id: F, version: '1.1', academic_year: '2026-27' };
  assert.equal(mk(base).ok, true);
  assert.equal(mk({ ...base, academic_year: '26' }).ok, false);
  assert.equal(mk({ ...base, due_date: '2026-13-45' }).ok, false);
  assert.equal(mk({ ...base, due_date: '2026-02-30' }).ok, false, 'impossible calendar date');
  assert.equal(mk({ ...base, student_id: F }).ok, false, 'student needs a family');
  assert.equal(mk({ ...base, family_id: F, grade_levels: 'K' }).ok, false, 'grades are school-wide only');
  const r = mk({ ...base, grade_levels: 'K, 1st ,' });
  assert.ok(r.ok && JSON.stringify(r.value.eligibility) === '{"gradeLevels":["K","1st"]}');
  assert.equal(mk({ ...base, votel_form_id: "x'; DROP TABLE" }).ok, false);
});

test('tracking rollup never counts an unconfirmed CRM sync as completed', () => {
  const fams = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'];
  const r = rollup(fams, [
    { familyId: 'f1', studentId: null, syncStatus: 'synced', createdAt: '2026-01-01' },
    { familyId: 'f2', studentId: null, syncStatus: 'no_changes', createdAt: '2026-01-01' },
    { familyId: 'f3', studentId: null, syncStatus: 'failed', createdAt: '2026-01-01' },
    { familyId: 'f4', studentId: null, syncStatus: 'pending', createdAt: '2026-01-01' },
    { familyId: 'f5', studentId: null, syncStatus: 'unverified', createdAt: '2026-01-01' },
    { familyId: 'zz', studentId: null, syncStatus: 'synced', createdAt: '2026-01-01' },          // not eligible: ignored
  ]);
  assert.deepEqual(r, { eligible: 6, completed: 2, needsAttention: 3, pending: 1 });
  // a family with one good and one failed submission needs attention, not "completed"
  assert.equal(rollup(['f'], [{ familyId: 'f', studentId: 'a', syncStatus: 'synced', createdAt: '2026-01-01' }, { familyId: 'f', studentId: 'b', syncStatus: 'failed_permanent', createdAt: '2026-01-01' }]).completed, 0);
  for (const s of Object.values(STATUS_LABEL)) assert.ok(s.length > 0);
});

import { explainIssue, familyState } from '../admin.ts';
test('explainIssue: plain-language reason + action for every unsupported class; payment forms are named as deferred', () => {
  assert.match(explainIssue('type_unsupported', 'payment: billing is out of scope').title, /Payment fields are not supported/);
  assert.match(explainIssue('type_unsupported', 'node type "rating" is not supported').action, /supported type/);
  assert.match(explainIssue('node_behaviour_unsupported', 'x').title, /conditional logic/);
  for (const c of ['node_property_unknown', 'full_name_mapping_ambiguous', 'contact_field_unsupported', 'contact_field_duplicate', 'mapping_on_signature', 'button_action_unsupported', 'select_no_options']) {
    const e = explainIssue(c, 'm'); assert.ok(e.title.length > 5 && e.action.length > 5, c);
  }
  assert.equal(explainIssue('something_new', 'raw message').title, 'raw message', 'unknown codes still surface the raw message, never silence');
});
test('familyState: completion view states', () => {
  assert.equal(familyState([]), 'pending');
  assert.equal(familyState([{ syncStatus: 'synced' }]), 'completed');
  assert.equal(familyState([{ syncStatus: 'pending' }]), 'syncing');
  assert.equal(familyState([{ syncStatus: 'failed' }]), 'needs_attention');
  assert.equal(familyState([{ syncStatus: 'synced', studentId: 'a' }, { syncStatus: 'conflict', studentId: 'b' }]), 'conflict');
});
test('parseAssignment: required flag', () => {
  const g = (o: Record<string, string>) => (k: string) => o[k] ?? null;
  const base = { votel_form_id: '3b45cea2-5cf7-4335-975e-266440f8995f', version: '1.1', academic_year: '2026-27' };
  const r = parseAssignment(g({ ...base, required: 'on' })); assert.ok(r.ok && r.value.required === true);
  const r2 = parseAssignment(g(base)); assert.ok(r2.ok && r2.value.required === false);
});

// ---- tracker: latest submission decides (superseded failures, retries, repeats) --------------------
import { currentSubmissions, type SubLite } from '../admin.ts';
const sub = (id: string, createdAt: string, syncStatus: SubLite['syncStatus'], o: Partial<SubLite> = {}): SubLite => ({ id, createdAt, syncStatus, familyId: 'f', studentId: null, assignmentId: 'a1', ...o });

test('tracker: a later successful submission supersedes an earlier failure (history kept, status completed)', () => {
  const subs = [sub('1', '2026-12-07T20:36', 'failed_permanent'), sub('2', '2026-12-07T20:50', 'synced')];
  assert.equal(familyState(subs), 'completed');
  assert.deepEqual(rollup(['f'], subs), { eligible: 1, completed: 1, pending: 0, needsAttention: 0 });
  assert.equal(subs.length, 2, 'input (the audit trail) is not mutated');
  assert.deepEqual(currentSubmissions(subs).map((s) => s.id), ['2']);
});
test('tracker: order of the input does not matter', () => {
  const subs = [sub('2', '2026-12-07T20:50', 'synced'), sub('1', '2026-12-07T20:36', 'failed_permanent')];
  assert.equal(familyState(subs), 'completed');
});
test('tracker: a LATER failure after an earlier success needs attention', () => {
  assert.equal(familyState([sub('1', '2026-01-01', 'synced'), sub('2', '2026-01-02', 'failed')]), 'needs_attention');
});
test('tracker: a newer pending submission is "syncing" (never completed) even if an older one synced', () => {
  const subs = [sub('1', '2026-01-01', 'synced'), sub('2', '2026-01-02', 'pending')];
  assert.equal(familyState(subs), 'syncing');
  assert.equal(rollup(['f'], subs).completed, 0);
  assert.equal(rollup(['f'], subs).needsAttention, 1, 'pending is counted for the school to watch, not as complete');
});
test('tracker: failed -> retry -> synced ends completed; failed -> retry pending is still attention/syncing', () => {
  assert.equal(familyState([sub('1', '2026-01-01', 'failed'), sub('2', '2026-01-02', 'in_flight')]), 'syncing');
  assert.equal(familyState([sub('1', '2026-01-01', 'failed'), sub('2', '2026-01-02', 'in_flight'), sub('3', '2026-01-03', 'synced')]), 'completed');
});
test('tracker: repeated identical submissions (synced, no_changes, synced) are completed', () => {
  assert.equal(familyState([sub('1', '2026-01-01', 'synced'), sub('2', '2026-01-02', 'no_changes'), sub('3', '2026-01-03', 'synced')]), 'completed');
});
test('tracker: per-student and per-assignment keys are independent', () => {
  // student A synced after a failure; student B still failing -> family needs attention
  const subs = [sub('1', '2026-01-01', 'failed', { studentId: 'A' }), sub('2', '2026-01-02', 'synced', { studentId: 'A' }), sub('3', '2026-01-02', 'failed', { studentId: 'B' })];
  assert.equal(familyState(subs), 'needs_attention');
  // a failure on assignment a1 is not superseded by success on assignment a2
  assert.equal(rollup(['f'], [sub('1', '2026-01-01', 'failed'), sub('2', '2026-01-02', 'synced', { assignmentId: 'a2' })]).needsAttention, 1);
});
test('tracker: conflict is superseded only by a later submission; same-timestamp ties are deterministic', () => {
  assert.equal(familyState([sub('1', '2026-01-01', 'conflict')]), 'conflict');
  assert.equal(familyState([sub('1', '2026-01-01', 'conflict'), sub('2', '2026-01-02', 'synced')]), 'completed');
  assert.equal(familyState([sub('a', '2026-01-01', 'failed'), sub('b', '2026-01-01', 'synced')]), familyState([sub('b', '2026-01-01', 'synced'), sub('a', '2026-01-01', 'failed')]));
});

// ---- safe defaults, version review, one-click publish input ---------------------------------------
import { defaultWritableFields, diffFormVersions, parsePublish } from '../admin.ts';
test('safe defaults: parent-supplied info is auto-authorized; identity/finance/status/unmapped are not', () => {
  const m = { a: 'custom_student_1_allergies', b: 'custom_emergency_contact_name', c: 'custom_tuition_balance', d: 'custom_lead_status', e: 'email', f: 'first_name', g: 'custom_assigned_owner', h: 'custom_parent_phone' };
  const d = defaultWritableFields(m);
  assert.deepEqual(d.safe, ['custom_emergency_contact_name', 'custom_student_1_allergies']);
  assert.deepEqual(d.needsAuthorization.map((x) => x.field).sort(), ['custom_assigned_owner', 'custom_lead_status', 'custom_parent_phone', 'custom_tuition_balance']);
  assert.ok(!d.safe.includes('email') && !d.safe.includes('first_name'), 'standard identity fields never appear');
  assert.deepEqual(defaultWritableFields({}).safe, [], 'a form with no mapped fields authorizes nothing');
});
test('version review: cosmetic edits are not material; writable/validation/completion changes are', () => {
  const base = [{ id: 'a', type: 'text', label: 'Allergies', required: false, contactField: 'custom_x' }, { id: 'b', type: 'dropdown', label: 'Grade', selectOptions: { options: [{ value: '1' }, { value: '2' }] } }, { id: 'btn', type: 'button' }];
  assert.equal(diffFormVersions(base, [{ ...base[0], label: 'Any allergies?', placeholder: 'x' }, base[1], base[2]]).material, false);
  assert.equal(diffFormVersions(base, [base[1], base[0], base[2]]).material, false, 'reordering is cosmetic');
  assert.ok(diffFormVersions(base, [{ ...base[0], contactField: 'custom_y' }, base[1], base[2]]).reasons[0].match(/now maps to custom_y/));
  assert.ok(diffFormVersions(base, [{ ...base[0], required: true }, base[1], base[2]]).reasons[0].match(/now required/));
  assert.ok(diffFormVersions(base, [base[0], { ...base[1], selectOptions: { options: [{ value: '1' }] } }, base[2]]).reasons[0].match(/options changed/));
  assert.ok(diffFormVersions(base, [base[0], base[1], base[2], { id: 'n', type: 'text', label: 'New', required: true }]).reasons.join().match(/New required question/));
  assert.ok(diffFormVersions(base, [base[1], base[2]], ['custom_x']).reasons[0].match(/approved to write custom_x/));
  assert.ok(diffFormVersions(base, [{ ...base[0], type: 'textarea' }, base[1], base[2]]).material);
  assert.ok(diffFormVersions(base, [{ ...base[0], validation: { min: 3 } }, base[1], base[2]]).material);
});
test('parsePublish: everyone vs one family, per family vs per student, deadline and required', () => {
  const F = '3b45cea2-5cf7-4335-975e-266440f8995f'; const FAM = '8369e2c4-4f66-41c4-8f0f-98684d69815f';
  const g = (o: Record<string, string>) => (k: string) => o[k] ?? null; const none = () => [] as string[];
  const ok = parsePublish(g({ votel_form_id: F, academic_year: '2026-27', due_date: '2026-09-01', required: 'on', family_id: FAM, scope: 'student' }), none);
  assert.ok(ok.ok && ok.value.familyId === FAM && ok.value.scope === 'student' && ok.value.required && ok.value.dueDate === '2026-09-01');
  const all = parsePublish(g({ votel_form_id: F, academic_year: '2026-27', family_id: '' }), none);
  assert.ok(all.ok && all.value.familyId === null && all.value.audience === 'all' && all.value.scope === 'family' && !all.value.required, 'empty family picker = all families');
  assert.ok(ok.ok && ok.value.audience === 'family', 'a chosen family means just that family (regression: the UI posts family_id only)');
  assert.ok(!parsePublish(g({ votel_form_id: F, academic_year: '2026-27', family_id: 'not-a-uuid' }), none).ok, 'a malformed family id is rejected, never widened to all families');
  assert.ok(!parsePublish(g({ votel_form_id: 'x', academic_year: '26', due_date: '2026-02-31' }), none).ok);
  const adv = parsePublish(g({ votel_form_id: F, academic_year: '2026-27' }), () => ['custom_ok', 'first_name', 'x; drop']);
  assert.ok(adv.ok && JSON.stringify(adv.value.advancedWritable) === '["custom_ok"]', 'advanced list only accepts custom_* keys');
});
