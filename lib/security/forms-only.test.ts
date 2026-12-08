import test from 'node:test';
import assert from 'node:assert/strict';
import { formsOnlyAllowed, formsOnlyAllowPattern } from './forms-only.ts';

const env = { FORMS_ONLY: 'true', FORMS_ONLY_LOCATIONS: 'LOC-MAPLE' };
test('forms-only allow-list: only launcher, session APIs, Maple Forms page and assets', () => {
  for (const ok of ['/auth/votel/launch', '/api/auth/votel/session', '/api/auth/votel/session/logout', '/school/LOC-MAPLE/votel-forms', '/school/LOC-MAPLE/votel-forms/', '/_next/static/x.js', '/favicon.ico'])
    assert.equal(formsOnlyAllowed(ok, env), true, ok);
  for (const no of ['/', '/admin', '/admin/x', '/login', '/staff', '/api/auth/staff/magic', '/api/login', '/api/v1/forms', '/api/cron/x', '/api/export/x', '/api/admin/schools/1/notifications',
    '/school/LOC-HARBOR/votel-forms', '/school/LOC-MAPLE', '/school/LOC-MAPLE/staff-directory', '/school/LOC-MAPLE/votel-forms/extra', '/school/LOC-MAPLE/votel-formsX', '/auth/votel/direct-test', '/auth/votel/connect',
    '/api/auth/votel/exchange', '/api/auth/votel/redeem', '/api/auth/votel/direct-verify', '/api/auth/ghl-exchange', '/school/%2e%2e/admin', '/school/LOC-MAPLE/../admin'])
    assert.equal(formsOnlyAllowed(no, env), false, no);
  assert.equal(formsOnlyAllowed('/school/LOC-MAPLE/votel-forms', { FORMS_ONLY: 'true' }), false, 'no locations configured => no school pages');
});
test('rewrite pattern matches exactly the allowed set', () => {
  const re = new RegExp(`^(?:${formsOnlyAllowPattern(env)})`);
  for (const ok of ['auth/votel/launch', 'api/auth/votel/session', 'api/auth/votel/session/logout', 'school/LOC-MAPLE/votel-forms', '_next/static/a', 'favicon.ico']) assert.ok(re.test(ok), ok);
  for (const no of ['admin', 'login', 'staff', 'school/LOC-HARBOR/votel-forms', 'school/LOC-MAPLE/staff-directory', 'api/v1/x', 'api/auth/votel/exchange', 'auth/votel/connect']) assert.ok(!re.test(no), no);
});
