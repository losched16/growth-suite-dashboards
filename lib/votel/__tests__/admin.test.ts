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
    { familyId: 'f1', studentId: null, syncStatus: 'synced' },
    { familyId: 'f2', studentId: null, syncStatus: 'no_changes' },
    { familyId: 'f3', studentId: null, syncStatus: 'failed' },
    { familyId: 'f4', studentId: null, syncStatus: 'pending' },
    { familyId: 'f5', studentId: null, syncStatus: 'unverified' },
    { familyId: 'zz', studentId: null, syncStatus: 'synced' },          // not eligible: ignored
  ]);
  assert.deepEqual(r, { eligible: 6, completed: 2, needsAttention: 3, pending: 1 });
  // a family with one good and one failed submission needs attention, not "completed"
  assert.equal(rollup(['f'], [{ familyId: 'f', studentId: 'a', syncStatus: 'synced' }, { familyId: 'f', studentId: 'b', syncStatus: 'failed_permanent' }]).completed, 0);
  for (const s of Object.values(STATUS_LABEL)) assert.ok(s.length > 0);
});
