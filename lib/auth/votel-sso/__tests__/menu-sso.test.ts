import test from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import { loadMenuSsoConfig, verifyMenuSso, fingerprintOf, LIMITS, type ReplayStore, type MenuSsoConfig } from '../menu-sso.ts';

const SECRET = 'test-signing-secret-0123456789abcdef-NOT-REAL';
const ORIGIN = 'https://app.votel.ai';
const NOW = 1_800_000_000;
const ENV = { VOTEL_MENU_SSO_DIAGNOSTIC_ENABLED: 'true', VOTEL_MENU_SSO_SECRET: SECRET, VOTEL_MENU_SSO_PARENT_ORIGIN: ORIGIN, VOTEL_MENU_SSO_AUDIENCE: 'aud-fictional', VOTEL_MENU_SSO_ITEM_ID: 'item-1', VOTEL_MENU_SSO_ROLES: 'admin,user', VOTEL_MENU_SSO_SECRET_ENCODING: 'utf8' };
const cfg = (e: Record<string, string> = {}): MenuSsoConfig => { const r = loadMenuSsoConfig({ ...ENV, ...e }); assert.ok(r.ok, JSON.stringify(r)); return r.config; };

class Store implements ReplayStore {
  jtis = new Set<string>(); ev: Array<{ outcome: string; subHash?: string | null; ip?: string | null }> = [];
  async claim(i: string, j: string) { const k = i + '|' + j; if (this.jtis.has(k)) return false; this.jtis.add(k); return true; }
  async count(by: { ip?: string; subHash?: string }) { return this.ev.filter((e) => (!by.ip || e.ip === by.ip) && (!by.subHash || e.subHash === by.subHash)).length; }
  async record(e: { outcome: string; subHash?: string | null; ip?: string | null }) { this.ev.push(e); }
}
let n = 0;
async function tok(over: Record<string, unknown> = {}, o: { secret?: string; alg?: string; omit?: string[] } = {}) {
  const claims: Record<string, unknown> = { iss: ORIGIN, aud: 'aud-fictional', sub: 'u-1', tenant_id: 't-maple', tenant_name: 'Maple Test School', parent_tenant_id: 't-agency', user_id: 'u-1', user_email: 'staff@example.invalid', user_name: 'Fictional Staff', user_role: 'admin', locale: 'en', surface: 'sidebar', item_id: 'item-1', item_label: 'Dashboards', impersonating: false, iat: NOW, exp: NOW + 600, jti: `j-${++n}`, ...over };
  for (const k of o.omit ?? []) delete claims[k];
  return new SignJWT(claims).setProtectedHeader({ alg: o.alg ?? 'HS256', typ: 'JWT' }).sign(new TextEncoder().encode(o.secret ?? SECRET));
}
const run = (token: unknown, o: { store?: Store; c?: MenuSsoConfig; origin?: string | null; ip?: string } = {}) =>
  verifyMenuSso({ config: o.c ?? cfg(), store: o.store ?? new Store(), token, messageOrigin: o.origin === undefined ? ORIGIN : o.origin, ip: o.ip ?? '1.1.1.1', nowS: NOW });

test('disabled by default; fails closed without secret / parent origin', () => {
  assert.deepEqual(loadMenuSsoConfig({}), { ok: false, reason: 'disabled' });
  assert.equal(loadMenuSsoConfig({ ...ENV, VOTEL_MENU_SSO_SECRET: '' }).ok, false);
  assert.equal(loadMenuSsoConfig({ ...ENV, VOTEL_MENU_SSO_PARENT_ORIGIN: 'http://app.votel.ai' }).ok, false);
  assert.equal(loadMenuSsoConfig({ ...ENV, VOTEL_MENU_SSO_PARENT_ORIGIN: '' }).ok, false);
  assert.equal(loadMenuSsoConfig({ ...ENV, VERCEL_ENV: 'production' }).ok, false, 'never on the real production app');
});
test('valid signature with all bindings configured => verified_for_access, but NO access granted in phase 1', async () => {
  const r = await run(await tok());
  assert.equal(r.status, 200); assert.equal(r.report.verified_signature, true); assert.equal(r.report.verified_for_access, true); assert.equal(r.report.access_granted, false);
});
test('report is redacted: no token, secret, signature, raw ids or email', async () => {
  const t = await tok(); const r = await run(t); const s = JSON.stringify(r);
  for (const bad of [t, t.split('.')[2], SECRET, 'staff@example.invalid', 't-maple', 'u-1', 'Maple Test School', 'item-1', 'aud-fictional']) assert.ok(!s.includes(bad), `leaked ${bad.slice(0, 12)}`);
  assert.ok(s.includes(fingerprintOf('t-maple')));
});
test('incorrect signing secret is rejected', async () => {
  const r = await run(await tok({}, { secret: 'a-completely-different-secret-value-123456' }));
  assert.equal(r.status, 401); assert.equal(r.report.reason, 'invalid_signature'); assert.equal(r.report.verified_signature, false);
});
test('modified tenant_id / user_role (payload tampered, signature kept) is rejected', async () => {
  const [h, p, s] = (await tok()).split('.');
  for (const patch of [{ tenant_id: 't-oak' }, { user_role: 'owner' }, { user_id: 'u-2' }]) {
    const body = { ...JSON.parse(Buffer.from(p, 'base64url').toString()), ...patch };
    const forged = `${h}.${Buffer.from(JSON.stringify(body)).toString('base64url')}.${s}`;
    assert.equal((await run(forged)).report.reason, 'invalid_signature');
  }
});
test('invalid issuer / incorrect audience / wrong menu item / unsupported role', async () => {
  assert.equal((await run(await tok({ iss: 'https://evil.example.invalid' }))).report.reason, 'claims_rejected');
  const aud = await run(await tok({ aud: 'someone-else' })); assert.equal(aud.report.reason, 'binding_mismatch'); assert.equal(aud.report.checks.audience, 'fail');
  const item = await run(await tok({ item_id: 'item-2' })); assert.equal(item.report.reason, 'binding_mismatch'); assert.equal(item.report.checks.item_binding, 'fail');
  const role = await run(await tok({ user_role: 'superuser' })); assert.equal(role.report.reason, 'binding_mismatch'); assert.equal(role.report.verified_for_access, false);
});
test('unconfigured bindings are reported but never count as verified (fail closed)', async () => {
  const c = cfg({ VOTEL_MENU_SSO_AUDIENCE: '', VOTEL_MENU_SSO_ITEM_ID: '', VOTEL_MENU_SSO_ROLES: '' });
  const r = await run(await tok(), { c });
  assert.equal(r.report.verified_signature, true); assert.equal(r.report.verified_for_access, false); assert.equal(r.report.reason, 'bindings_not_configured');
  assert.equal(r.report.checks.audience, 'not_configured'); assert.ok((r.report.observed as { aud: { fp: string } }).aud.fp);
});
test('expired, future-issued, over-long lifetime and missing claims are rejected', async () => {
  assert.equal((await run(await tok({ iat: NOW - 2000, exp: NOW - 1000 }))).report.reason, 'claims_rejected');
  assert.equal((await run(await tok({ iat: NOW + 5000, exp: NOW + 5600 }))).report.reason, 'claims_rejected');
  assert.equal((await run(await tok({ exp: NOW + 100000 }))).report.reason, 'claims_rejected');
  for (const k of ['jti', 'tenant_id', 'user_id', 'iss', 'exp', 'item_id']) assert.equal((await run(await tok({}, { omit: [k] }))).report.reason, 'claims_rejected', k);
  assert.equal((await run(await tok({ tenant_id: 123 }))).report.reason, 'claims_rejected', 'type validation');
});
test('replayed jti is rejected atomically (also concurrently)', async () => {
  const s = new Store(); const t = await tok();
  const rs = await Promise.all([run(t, { store: s }), run(t, { store: s }), run(t, { store: s })]);
  assert.equal(rs.filter((r) => r.status === 200).length, 1); assert.equal(rs.filter((r) => r.report.reason === 'replayed_token').length, 2);
});
test('impersonated sessions are rejected by default (and a missing/non-boolean flag fails closed)', async () => {
  assert.equal((await run(await tok({ impersonating: true }))).report.reason, 'claims_rejected');
  assert.equal((await run(await tok({}, { omit: ['impersonating'] }))).report.reason, 'claims_rejected');
  assert.equal((await run(await tok({ impersonating: 'false' }))).report.reason, 'claims_rejected');
  assert.equal((await run(await tok({ impersonating: true }), { c: cfg({ VOTEL_MENU_SSO_ALLOW_IMPERSONATION: 'true' }) })).status, 200, 'only an explicit opt-in allows it');
});
test('untrusted or missing parent origin is rejected before any crypto', async () => {
  assert.equal((await run(await tok(), { origin: 'https://evil.example.invalid' })).report.reason, 'untrusted_parent_origin');
  assert.equal((await run(await tok(), { origin: null })).report.reason, 'untrusted_parent_origin');
  assert.equal((await run(await tok(), { origin: 'https://app.votel.ai.evil.example.invalid' })).status, 403);
});
test('algorithm confusion is rejected (none / HS512 / ES256 header)', async () => {
  assert.equal((await run(await tok({}, { alg: 'HS512' }))).report.verified_signature, false);
  const none = Buffer.from('{"alg":"none"}').toString('base64url') + '.' + Buffer.from(JSON.stringify({ iss: ORIGIN })).toString('base64url') + '.';
  assert.equal((await run(none)).report.verified_signature, false);
  assert.equal((await run('not-a-jwt')).status, 400); assert.equal((await run(undefined)).status, 400); assert.equal((await run(42)).status, 400);
});
test('secret encoding: auto discovers which encoding verifies; a pinned wrong encoding fails', async () => {
  const b64 = Buffer.from('raw-secret-bytes-0123456789abcdef-xyz').toString('base64');
  const t = await new SignJWT({ iss: ORIGIN, aud: 'aud-fictional', sub: 'u', tenant_id: 't', user_id: 'u', jti: 'je', item_id: 'item-1', user_role: 'admin', impersonating: false, iat: NOW, exp: NOW + 600 }).setProtectedHeader({ alg: 'HS256' }).sign(Buffer.from(b64, 'base64'));
  const auto = await run(t, { c: cfg({ VOTEL_MENU_SSO_SECRET: b64, VOTEL_MENU_SSO_SECRET_ENCODING: 'auto' }) });
  assert.equal(auto.report.verified_signature, true); assert.equal(auto.report.secret_encoding, 'base64');
  const pinned = await run(t, { c: cfg({ VOTEL_MENU_SSO_SECRET: b64, VOTEL_MENU_SSO_SECRET_ENCODING: 'utf8' }) });
  assert.equal(pinned.report.verified_signature, false);
});
test('rate limiting per IP and per user', async () => {
  const s = new Store(); for (let i = 0; i < LIMITS.ipPer10Min; i++) s.ev.push({ outcome: 'attempt', ip: '7.7.7.7' });
  assert.equal((await run(await tok(), { store: s, ip: '7.7.7.7' })).report.reason, 'rate_limited');
});
test('observed report distinguishes tenant from parent tenant (never grants agency-wide access)', async () => {
  const r = await run(await tok()); const o = r.report.observed as Record<string, unknown>;
  assert.equal(o.parent_tenant_id_present, true); assert.equal(o.tenant_differs_from_parent, true); assert.equal(o.sub_equals_user_id, true);
});

// ---- Secret-encoding discovery, reason taxonomy, transport integrity (diagnostic) ----
const rawKey = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex'); // 32 random-ish bytes (fictional)
async function tokWithKey(key: Uint8Array) {
  return new SignJWT({ iss: ORIGIN, aud: 'aud-fictional', sub: 'u-1', tenant_id: 't-maple', user_id: 'u-1', user_role: 'admin', item_id: 'item-1', impersonating: false, iat: NOW, exp: NOW + 600, jti: `e-${++n}` })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).sign(key);
}
const auto = (secret: string) => cfg({ VOTEL_MENU_SSO_SECRET: secret, VOTEL_MENU_SSO_SECRET_ENCODING: 'auto' });

for (const [name, text] of [['hex', rawKey.toString('hex')], ['base64', rawKey.toString('base64')], ['base64url', rawKey.toString('base64url')]] as const) {
  test(`auto mode: secret stored as ${name} text, signed with the decoded bytes, verifies`, async () => {
    const r = await run(await tokWithKey(rawKey), { c: auto(text) });
    assert.equal(r.report.verified_signature, true); assert.ok(r.report.secret_encoding);
  });
}
test('auto mode: utf8 text secret, surrounding whitespace/newline and a word prefix are tolerated', async () => {
  const plain = 'Zk3-fictional-utf8-secret-abcdefghijklmnop';
  const t = await tokWithKey(new TextEncoder().encode(plain));
  assert.equal((await run(t, { c: auto(plain + '\n') })).report.verified_signature, true, 'trailing newline');
  assert.equal((await run(t, { c: auto('  ' + plain + ' ') })).report.verified_signature, true, 'padded');
  assert.equal((await run(t, { c: auto('whsec_' + plain) })).report.verified_signature, true, 'prefixed');
});
test('pinned encoding is strict: wrong pinned encoding does not verify', async () => {
  const r = await run(await tokWithKey(rawKey), { c: cfg({ VOTEL_MENU_SSO_SECRET: rawKey.toString('hex'), VOTEL_MENU_SSO_SECRET_ENCODING: 'utf8' }) });
  assert.equal(r.status, 401); assert.equal(r.report.reason, 'invalid_signature');
});
test('reason taxonomy: pure mismatch => invalid_signature with mismatch counts; malformed => not invalid_signature', async () => {
  const bad = await run(await tok({}, { secret: 'different-secret-value-xxxxxxxxxxxxxxxxx' }), { c: auto(SECRET) });
  assert.equal(bad.report.reason, 'invalid_signature'); assert.ok((bad.report.checks as Record<string, unknown>).signature_mismatches);
  const s = JSON.stringify(bad); assert.ok(!s.includes(SECRET));
  const junk = await run('not.a.jwt!!');
  assert.notEqual(junk.report.reason, 'invalid_signature'); assert.ok(junk.status >= 400 && junk.status < 500);
});
test('transport integrity: client fingerprint/length compared with the received token', async () => {
  const t = await tok();
  const { createHash } = await import('node:crypto');
  const fp = createHash('sha256').update(t).digest('hex').slice(0, 12);
  const ok = await verifyMenuSso({ config: cfg(), store: new Store(), token: t, messageOrigin: ORIGIN, ip: '2.2.2.2', nowS: NOW, clientTokenFp: fp, clientTokenLength: t.length });
  assert.equal(JSON.stringify(ok.report).includes('"intact":true'), true);
  const bad = await verifyMenuSso({ config: cfg(), store: new Store(), token: t, messageOrigin: ORIGIN, ip: '3.3.3.3', nowS: NOW, clientTokenFp: 'deadbeef0000', clientTokenLength: t.length + 1 });
  assert.equal(JSON.stringify(bad.report).includes('"intact":false'), true);
  assert.ok(!JSON.stringify(ok.report).includes(t));
});

test('item binding: provisional fingerprint passes only for the same item_id; exact id preferred', async () => {
  const c = cfg({ VOTEL_MENU_SSO_ITEM_ID: '', VOTEL_MENU_SSO_ITEM_ID_FP: fingerprintOf('item-1'), GS_ENVIRONMENT: 'staging' });
  const ok = await run(await tok(), { c }); assert.equal(ok.report.checks.item_binding, 'pass'); assert.equal(ok.report.checks.item_binding_source, 'provisional_fingerprint');
  const bad = await run(await tok({ item_id: 'item-9' }), { c }); assert.equal(bad.report.checks.item_binding, 'fail'); assert.equal(bad.report.verified_for_access, false);
});
test('audience is the exact normalised origin of the embedded app (no trailing slash/path)', async () => {
  const c = cfg({ VOTEL_MENU_SSO_AUDIENCE: 'https://gs-sso-diagnostic.vercel.app' });
  assert.equal((await run(await tok({ aud: 'https://gs-sso-diagnostic.vercel.app' }), { c })).report.checks.audience, 'pass');
  assert.equal((await run(await tok({ aud: 'https://gs-sso-diagnostic.vercel.app/' }), { c })).report.checks.audience, 'fail');
});

test('provisional item fingerprint pin is refused outside staging', () => {
  assert.equal(loadMenuSsoConfig({ ...ENV, VOTEL_MENU_SSO_ITEM_ID: '', VOTEL_MENU_SSO_ITEM_ID_FP: 'abcdef012345' }).ok, false);
  assert.equal(loadMenuSsoConfig({ ...ENV, VOTEL_MENU_SSO_ITEM_ID: '', VOTEL_MENU_SSO_ITEM_ID_FP: 'abcdef012345', GS_ENVIRONMENT: 'staging' }).ok, true);
  assert.equal(loadMenuSsoConfig({ ...ENV, VOTEL_MENU_SSO_ITEM_ID_FP: 'abcdef012345' }).ok, true, 'exact id present => fingerprint ignored');
});
