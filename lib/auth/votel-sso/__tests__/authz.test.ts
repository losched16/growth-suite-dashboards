import test from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import { candidateIntegrations, selectByRegistry, bindVerified, validateIntegration, authorizeStaff, votelStaffDirectory, FEATURE_RULES,
  type Integration, type AuthzStore, type StaffDirectory, type StaffSnapshot } from '../authz.ts';
import { issueSession, validateSession, buildSessionCookie, can, SESSION_LIMITS, hashId, type SessionStore, type SessionRecord } from '../direct-session.ts';

const NOW = 1_800_000_000;
const AUD = 'https://staging.example.invalid';
const mk = (o: Partial<Integration> = {}): Integration => ({ id: 'int-A', tenantId: 't-A', schoolId: 'LOC-MAPLE', itemId: 'item-1', issuer: 'https://app.votel.ai', audience: AUD, apiCredentialRef: 'ref-A',
  allowedRoles: ['owner', 'admin'], allowedFeatures: FEATURE_RULES.map((r) => r.feature), status: 'active', environment: 'staging',
  secrets: [{ version: 1, secretRef: 'S_A', state: 'active' }], ...o });
const SECRETS: Record<string, string> = { S_A: 'fictional-secret-A-aaaaaaaaaaaaaaaaaaaa', S_A2: 'fictional-secret-A2-bbbbbbbbbbbbbbbbbbb', S_B: 'fictional-secret-B-cccccccccccccccccccc' };
const resolve = (r: string) => SECRETS[r] ?? null;
const jwt = (claims: Record<string, unknown>, secret: string) => new SignJWT({ iss: 'https://app.votel.ai', aud: AUD, item_id: 'item-1', tenant_id: 't-A', user_id: 'u-1', sub: 'u-1', user_role: 'admin', iat: NOW, exp: NOW + 300, jti: 'j', ...claims }).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode(secret));

const perms = (...on: string[]) => Object.fromEntries(on.map((k) => [k, true]));
const snap = (o: Partial<StaffSnapshot> = {}): StaffSnapshot => ({ status: 'active', role: 'admin', permissions: perms('dashboard:view', 'contacts:view', 'forms:view'), checkedAtS: NOW, source: 'live', ...o });
const dir = (s: StaffSnapshot | { fail: string }): StaffDirectory => ({ async lookup() { return 'fail' in s ? { ok: false, reason: s.fail } : { ok: true, snapshot: s }; } });
const store = (o: { map?: { schoolId: string; status: 'pending' | 'active' | 'suspended' } | null; grants?: string[] } = {}): AuthzStore => ({
  async schoolForTenant() { return o.map === undefined ? { schoolId: 'LOC-MAPLE', status: 'active' } : o.map; },
  async localGrants() { return new Set(o.grants ?? []); } });
const claims = { tenant_id: 't-A', user_id: 'u-1', user_role: 'admin' };
const authz = (over: Record<string, unknown> = {}) => authorizeStaff({ integration: mk(), claims, directory: dir(snap()), store: store(), nowS: NOW, ...over } as never);

// ---------- registry ----------
test('registry: unverified claims only select candidates; wrong item/aud selects none', () => {
  assert.equal(candidateIntegrations([mk()], { item_id: 'item-1', aud: AUD }).length, 1);
  assert.equal(candidateIntegrations([mk()], { item_id: 'item-2', aud: AUD }).length, 0);
  assert.equal(candidateIntegrations([mk()], { item_id: 'item-1', aud: AUD + '/' }).length, 0);
  assert.equal(candidateIntegrations([mk({ status: 'disabled' })], { item_id: 'item-1', aud: AUD }).length, 0);
  assert.equal(candidateIntegrations([mk()], { item_id: 5, aud: null }).length, 0);
});
test('registry rows must have an exact item id and an origin audience (no provisional pins in the registry)', () => {
  assert.deepEqual(validateIntegration(mk(), false), []);
  assert.ok(validateIntegration(mk({ itemId: '' }), false).includes('item_id_missing'));
  assert.ok(validateIntegration(mk({ audience: AUD + '/x' }), false).includes('audience_not_origin'));
  assert.ok(validateIntegration(mk(), true).includes('environment_mismatch'));
});
test('secret selection: distinct per-tenant secrets, rotation overlap, revoked/expired/unresolvable secrets never used', async () => {
  const A = mk(); const B = mk({ id: 'int-B', tenantId: 't-B', schoolId: 'LOC-OAK', secrets: [{ version: 1, secretRef: 'S_B', state: 'active' }] });
  const tokB = await jwt({ tenant_id: 't-B' }, SECRETS.S_B);
  const sel = await selectByRegistry(tokB, [A, B], NOW, resolve); assert.ok(sel.ok);
  assert.equal(bindVerified((sel as { integrationsMatched: Integration[] }).integrationsMatched, { tenant_id: 't-B', item_id: 'item-1', aud: AUD }), B);
  // rotation: next + active both accepted
  const rot = mk({ secrets: [{ version: 1, secretRef: 'S_A', state: 'retiring' }, { version: 2, secretRef: 'S_A2', state: 'next' }] });
  assert.ok((await selectByRegistry(await jwt({}, SECRETS.S_A2), [rot], NOW, resolve)).ok);
  assert.ok((await selectByRegistry(await jwt({}, SECRETS.S_A), [rot], NOW, resolve)).ok);
  const revoked = mk({ secrets: [{ version: 1, secretRef: 'S_A', state: 'revoked' }, { version: 2, secretRef: 'S_A2', state: 'active' }] });
  assert.equal((await selectByRegistry(await jwt({}, SECRETS.S_A), [revoked], NOW, resolve)).ok, false);
  const expired = mk({ secrets: [{ version: 1, secretRef: 'S_A', state: 'retiring', notAfter: NOW - 1 }] });
  assert.equal((await selectByRegistry(await jwt({}, SECRETS.S_A), [expired], NOW, resolve)).ok, false);
  assert.equal((await selectByRegistry(await jwt({}, SECRETS.S_A), [mk({ secrets: [{ version: 1, secretRef: 'MISSING', state: 'active' }] })], NOW, resolve)).ok, false);
});
test('shared secret across tenants: a validly signed token still binds ONLY to its own verified tenant', async () => {
  const A = mk(); const B = mk({ id: 'int-B', tenantId: 't-B', schoolId: 'LOC-OAK' }); // same secret ref (shared-secret scenario)
  const sel = await selectByRegistry(await jwt({ tenant_id: 't-B' }, SECRETS.S_A), [A, B], NOW, resolve);
  assert.ok(sel.ok); const m = (sel as { integrationsMatched: Integration[] }).integrationsMatched;
  assert.equal(bindVerified(m, { tenant_id: 't-B', item_id: 'item-1', aud: AUD })?.schoolId, 'LOC-OAK');
  assert.equal(bindVerified(m, { tenant_id: 't-X', item_id: 'item-1', aud: AUD }), null, 'unknown tenant denied');
});
test('wrong secret / unknown item => no selection', async () => {
  assert.equal((await selectByRegistry(await jwt({}, 'not-the-secret-xxxxxxxxxxxxxxxxxxxxxxxxxx'), [mk()], NOW, resolve)).ok, false);
  assert.equal((await selectByRegistry(await jwt({ item_id: 'other' }, SECRETS.S_A), [mk()], NOW, resolve)).ok, false);
});

// ---------- authorization ----------
test('active admin with Votel permissions gets only the features those permissions support', async () => {
  const r = await authz(); assert.ok(r.allow);
  if (r.allow) { assert.deepEqual(r.capabilities.sort(), ['school.contacts.view', 'school.dashboard.view', 'school.enrollment.view', 'school.forms.view']); assert.equal(r.schoolId, 'LOC-MAPLE'); }
});
test('owner role is NOT unrestricted: no role definition => no Votel-sourced features; only explicit local grants count', async () => {
  const owner = snap({ role: 'owner', permissions: null });
  const none = await authz({ claims: { ...claims, user_role: 'owner' }, directory: dir(owner) }); assert.equal(none.allow, false);
  const some = await authz({ claims: { ...claims, user_role: 'owner' }, directory: dir(owner), store: store({ grants: ['school.staff_directory.view'] }) });
  assert.ok(some.allow); if (some.allow) assert.deepEqual(some.capabilities, ['school.staff_directory.view']);
});
test('custom school features need an explicit local grant (Votel permissions never imply them)', async () => {
  const r = await authz({ directory: dir(snap({ permissions: perms('dashboard:view', 'forms:update', 'contacts:update', 'forms:view', 'contacts:view') })) });
  assert.ok(r.allow && !r.capabilities.includes('school.parent_portal.publish'));
  const g = await authz({ store: store({ grants: ['school.parent_portal.publish'] }) }); assert.ok(g.allow && g.capabilities.includes('school.parent_portal.publish'));
});
test('fail closed: unknown tenant, pending/suspended mapping, mapping conflict, tenant mismatch', async () => {
  assert.deepEqual(await authz({ store: store({ map: null }) }), { allow: false, reason: 'unknown_tenant' });
  assert.deepEqual(await authz({ store: store({ map: { schoolId: 'LOC-MAPLE', status: 'pending' } }) }), { allow: false, reason: 'tenant_not_active' });
  assert.deepEqual(await authz({ store: store({ map: { schoolId: 'LOC-MAPLE', status: 'suspended' } }) }), { allow: false, reason: 'tenant_not_active' });
  assert.deepEqual(await authz({ store: store({ map: { schoolId: 'LOC-OAK', status: 'active' } }) }), { allow: false, reason: 'school_mapping_conflict' });
  assert.deepEqual(await authz({ claims: { ...claims, tenant_id: 't-other' } }), { allow: false, reason: 'tenant_mismatch' });
});
test('fail closed: inactive/invited/removed staff, API failure, stale snapshot, role mismatch, role not allowed, unknown permissions', async () => {
  for (const st of ['invited', 'deactivated', 'removed', 'unknown'] as const) assert.deepEqual(await authz({ directory: dir(snap({ status: st })) }), { allow: false, reason: 'staff_not_active' });
  for (const f of ['api_unreachable', 'api_error', 'schema_unexpected', 'not_found', 'no_api_credential']) assert.deepEqual(await authz({ directory: dir({ fail: f }) }), { allow: false, reason: `directory_${f}` });
  assert.deepEqual(await authz({ directory: dir(snap({ checkedAtS: NOW - 5000 })) }), { allow: false, reason: 'snapshot_stale' });
  assert.deepEqual(await authz({ directory: dir(snap({ role: 'viewer' })) }), { allow: false, reason: 'role_mismatch' });
  assert.deepEqual(await authz({ claims: { ...claims, user_role: 'viewer' }, directory: dir(snap({ role: 'viewer' })) }), { allow: false, reason: 'role_not_allowed' });
  assert.deepEqual(await authz({ directory: dir(snap({ permissions: { 'something:unknown': true } })) }), { allow: false, reason: 'no_capabilities' });
});
test('parent_tenant_id / email in claims are ignored: they are not even inputs', async () => {
  const r = await authorizeStaff({ integration: mk(), claims: { ...claims, parent_tenant_id: 'agency', user_email: 'a@b.invalid' } as never, directory: dir(snap()), store: store(), nowS: NOW });
  assert.ok(r.allow); assert.equal(authorizeStaff.length, 1);
});
test('sensitive features require a live snapshot; webhook/reconcile snapshots do not unlock them', async () => {
  const p = perms('dashboard:view', 'forms:update', 'contacts:update', 'forms:view', 'contacts:view');
  const live = await authz({ directory: dir(snap({ permissions: p })), requireSensitiveLive: true }); assert.ok(live.allow && live.capabilities.includes('school.forms.publish'));
  const cached = await authz({ directory: dir(snap({ permissions: p, source: 'reconcile' })), requireSensitiveLive: true }); assert.ok(cached.allow && !cached.capabilities.includes('school.forms.publish'));
});
test('integration allowedFeatures is a ceiling', async () => {
  const r = await authz({ integration: mk({ allowedFeatures: ['school.dashboard.view'] }) }); assert.ok(r.allow && r.capabilities.length === 1);
});

// ---------- Votel staff directory (real response shapes, fictional values) ----------
const usersBody = (u: Record<string, unknown>[], total = u.length) => ({ users: u, total_count: total, can_add_users: true, available_roles: ['admin', 'viewer'], current_role: 'admin' });
const rolesBody = { roles: [{ id: 'r1', name: 'admin', is_system: true, permissions: { 'dashboard:view': true, 'contacts:view': true, 'forms:view': true, 'forms:update': false } }] };
const fj = (u: unknown, r: unknown = rolesBody, st = 200) => async (p: string) => ({ status: st, body: p === '/users' ? u : r });
const user = (o: Record<string, unknown> = {}) => ({ id: 'u-1', name: 'Fictional', email: 'x@example.invalid', role: 'admin', status: 'active', sign_in_locked_reason: null, invitation_status: null, ...o });
test('directory: maps real shapes; permissions come from the role definition; owner has none', async () => {
  const d = votelStaffDirectory(fj(usersBody([user()]))); const r = await d.lookup(mk(), 'u-1', NOW);
  assert.ok(r.ok && r.snapshot.status === 'active' && r.snapshot.permissions?.['forms:view'] === true && r.snapshot.permissions?.['forms:update'] === false);
  const o = await votelStaffDirectory(fj(usersBody([user({ role: 'owner' })]))).lookup(mk(), 'u-1', NOW); assert.ok(o.ok && o.snapshot.permissions === null);
});
test('directory: deactivated / locked / invited / missing / paginated-unverified / schema drift / HTTP error all fail closed', async () => {
  const L = (b: unknown, r?: unknown, st?: number) => votelStaffDirectory(fj(b, r, st)).lookup(mk(), 'u-1', NOW);
  assert.equal((await L(usersBody([user({ status: 'deactivated' })])) as { snapshot: StaffSnapshot }).snapshot.status, 'deactivated');
  assert.equal((await L(usersBody([user({ sign_in_locked_reason: 'admin' })])) as { snapshot: StaffSnapshot }).snapshot.status, 'unknown');
  assert.equal((await L(usersBody([user({ status: 'invited', invitation_status: 'pending' })])) as { snapshot: StaffSnapshot }).snapshot.status, 'invited');
  assert.deepEqual(await L(usersBody([])), { ok: false, reason: 'not_found' });
  assert.deepEqual(await L(usersBody([user({ id: 'other' })], 500)), { ok: false, reason: 'not_found_paginated_unverified' });
  assert.deepEqual(await L({ nope: 1 }), { ok: false, reason: 'schema_unexpected' });
  assert.deepEqual(await L(usersBody([user()]), rolesBody, 503), { ok: false, reason: 'api_error' });
  assert.deepEqual(await votelStaffDirectory(async () => { throw new Error('boom'); }).lookup(mk(), 'u-1', NOW), { ok: false, reason: 'api_unreachable' });
  assert.deepEqual(await votelStaffDirectory(fj(usersBody([user()]))).lookup(mk({ apiCredentialRef: null }), 'u-1', NOW), { ok: false, reason: 'no_api_credential' });
});

// ---------- sessions ----------
class MemStore implements SessionStore {
  m = new Map<string, SessionRecord>();
  async insert(r: SessionRecord) { this.m.set(r.idHash, r); }
  async get(h: string) { return this.m.get(h) ?? null; }
  async update(h: string, p: Partial<SessionRecord>) { const r = this.m.get(h); if (r) this.m.set(h, { ...r, ...p }); }
  async activeFor(t: string, u: string) { return [...this.m.values()].filter((r) => r.tenantId === t && r.userId === u && r.revokedAtS === null); }
  async revokeWhere(f: { tenantId?: string; userId?: string; schoolId?: string; integrationId?: string }, reason: string, nowS: number) {
    let n = 0; for (const [h, r] of this.m) if (r.revokedAtS === null && (!f.tenantId || r.tenantId === f.tenantId) && (!f.userId || r.userId === f.userId) && (!f.schoolId || r.schoolId === f.schoolId) && (!f.integrationId || r.integrationId === f.integrationId)) { this.m.set(h, { ...r, revokedAtS: nowS, revokeReason: reason }); n++; } return n; }
}
const okRecheck = async (): Promise<import('../authz.ts').AuthzResult> => ({ allow: true, schoolId: 'LOC-MAPLE', capabilities: ['school.dashboard.view'], snapshotAgeS: 0 });
const mkSession = (s: MemStore, o: { tenantId?: string; userId?: string; schoolId?: string; nowS?: number } = {}) => issueSession(s, { tenantId: 't-A', userId: 'u-1', schoolId: 'LOC-MAPLE', integrationId: 'int-A', capabilities: ['school.dashboard.view'], nowS: NOW, ...o });
test('session: cookie is opaque, HttpOnly, Secure, partitioned; only a hash is stored', async () => {
  const s = new MemStore(); const { id } = await mkSession(s);
  const c = buildSessionCookie(id); for (const part of ['HttpOnly', 'Secure', 'SameSite=None', 'Partitioned', 'Path=/', '__Host-']) assert.ok(c.includes(part), part);
  assert.ok(!JSON.stringify([...s.m.values()]).includes(id)); assert.ok(s.m.has(hashId(id))); assert.ok(buildSessionCookie(null).includes('Max-Age=0'));
});
test('session: idle and absolute expiry', async () => {
  const s = new MemStore(); const { id } = await mkSession(s);
  assert.ok((await validateSession({ store: s, cookieValue: id, nowS: NOW + 60, recheck: okRecheck })).ok);
  assert.equal((await validateSession({ store: s, cookieValue: id, nowS: NOW + 60 + SESSION_LIMITS.idleS + 1, recheck: okRecheck })).ok, false);
  const s2 = new MemStore(); const b = await mkSession(s2); let t = NOW;
  while (t < NOW + SESSION_LIMITS.absoluteS - 600) { t += 1500; assert.ok((await validateSession({ store: s2, cookieValue: b.id, nowS: t, recheck: okRecheck })).ok); } // active use stays alive until absolute
  const v = await validateSession({ store: s2, cookieValue: b.id, nowS: NOW + SESSION_LIMITS.absoluteS + 1, recheck: okRecheck }); assert.deepEqual(v, { ok: false, reason: 'expired_absolute' });
});
test('session: membership revocation is enforced at the next recheck and kills the session', async () => {
  const s = new MemStore(); const { id } = await mkSession(s); let calls = 0;
  const denied = async (): Promise<import('../authz.ts').AuthzResult> => { calls++; return { allow: false, reason: 'staff_not_active' }; };
  assert.ok((await validateSession({ store: s, cookieValue: id, nowS: NOW + 100, recheck: denied })).ok, 'no recheck inside the interval'); assert.equal(calls, 0);
  assert.deepEqual(await validateSession({ store: s, cookieValue: id, nowS: NOW + SESSION_LIMITS.recheckS + 10, recheck: denied }), { ok: false, reason: 'recheck_denied' });
  assert.deepEqual(await validateSession({ store: s, cookieValue: id, nowS: NOW + SESSION_LIMITS.recheckS + 11, recheck: okRecheck }), { ok: false, reason: 'revoked' }, 'stays dead');
  const s2 = new MemStore(); const b = await mkSession(s2); // sensitive op forces a live recheck regardless of interval
  assert.equal((await validateSession({ store: s2, cookieValue: b.id, nowS: NOW + 5, recheck: denied, forceRecheck: true })).ok, false);
});
test('session: explicit revocation by user / school / integration; capabilities refresh on recheck', async () => {
  const s = new MemStore(); const a = await mkSession(s); const b = await mkSession(s, { userId: 'u-2' }); const c = await mkSession(s, { schoolId: 'LOC-OAK', tenantId: 't-B' });
  assert.equal(await s.revokeWhere({ tenantId: 't-A', userId: 'u-1' }, 'admin_revoke', NOW + 1), 1);
  assert.equal((await validateSession({ store: s, cookieValue: a.id, nowS: NOW + 2, recheck: okRecheck })).ok, false);
  assert.ok((await validateSession({ store: s, cookieValue: b.id, nowS: NOW + 2, recheck: okRecheck })).ok);
  assert.equal(await s.revokeWhere({ schoolId: 'LOC-OAK' }, 'school_suspended', NOW + 3), 1);
  assert.equal((await validateSession({ store: s, cookieValue: c.id, nowS: NOW + 4, recheck: okRecheck })).ok, false);
  const s2 = new MemStore(); const d = await mkSession(s2);
  const shrunk = async (): Promise<import('../authz.ts').AuthzResult> => ({ allow: true, schoolId: 'LOC-MAPLE', capabilities: [], snapshotAgeS: 0 });
  const v = await validateSession({ store: s2, cookieValue: d.id, nowS: NOW + 400, recheck: shrunk }); assert.ok(v.ok && !can(v, 'school.dashboard.view'), 'permission removal takes effect');
});
test('session: cross-school isolation (cookie for school A cannot open school B, even by a forged parameter)', async () => {
  const s = new MemStore(); const { id } = await mkSession(s);
  assert.deepEqual(await validateSession({ store: s, cookieValue: id, nowS: NOW + 1, requestedSchoolId: 'LOC-OAK', recheck: okRecheck }), { ok: false, reason: 'cross_school' });
  assert.ok((await validateSession({ store: s, cookieValue: id, nowS: NOW + 1, requestedSchoolId: 'LOC-MAPLE', recheck: okRecheck })).ok);
  const recheckOtherSchool = async (): Promise<import('../authz.ts').AuthzResult> => ({ allow: true, schoolId: 'LOC-OAK', capabilities: ['school.dashboard.view'], snapshotAgeS: 0 });
  assert.equal((await validateSession({ store: s, cookieValue: id, nowS: NOW + 400, recheck: recheckOtherSchool })).ok, false, 'tenant remapped to another school => revoked');
});
test('session: repeated launches and many tabs — sessions are capped, tabs sharing a cookie stay valid, unknown cookie denied', async () => {
  const s = new MemStore(); const ids: string[] = [];
  for (let k = 0; k < SESSION_LIMITS.maxPerUser + 3; k++) ids.push((await mkSession(s, { nowS: NOW + k })).id);
  assert.equal((await s.activeFor('t-A', 'u-1')).length, SESSION_LIMITS.maxPerUser);
  assert.equal((await validateSession({ store: s, cookieValue: ids[0], nowS: NOW + 20, recheck: okRecheck })).ok, false, 'oldest evicted');
  const last = ids[ids.length - 1]; for (let tab = 0; tab < 3; tab++) assert.ok((await validateSession({ store: s, cookieValue: last, nowS: NOW + 20 + tab, recheck: okRecheck })).ok);
  assert.equal((await validateSession({ store: s, cookieValue: 'forged', nowS: NOW, recheck: okRecheck })).ok, false);
  assert.equal((await validateSession({ store: s, cookieValue: null, nowS: NOW, recheck: okRecheck })).ok, false);
});

test('integration user allow-list: only listed Votel user ids pass; empty list means no restriction', async () => {
  assert.ok((await authz({ integration: mk({ allowedUserIds: ['u-1'] }) })).allow);
  assert.deepEqual(await authz({ integration: mk({ allowedUserIds: ['someone-else'] }) }), { allow: false, reason: 'user_not_allowlisted' });
  assert.ok((await authz({ integration: mk({ allowedUserIds: [] }) })).allow);
});
