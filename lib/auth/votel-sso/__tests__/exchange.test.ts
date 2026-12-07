import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, SignJWT, createLocalJWKSet, exportJWK } from 'jose';
import { loadVotelSsoConfig, votelSsoEnabled } from '../config.ts';
import { handleExchange, handleRedeem, hashSub, LIMITS, type HttpResult, type RedeemOk } from '../exchange.ts';
import { verifyVotelIdentity } from '../verify.ts';
import { MemoryStore } from './memory-store.ts';

const APP = 'abc123';
const ISS = `https://platform.example.invalid/api/app-backend/${APP}`;
const AUD = `app:${APP}`;
const ORIGIN = 'https://connect.example.invalid';
const ENV = { VOTEL_SSO_ENABLED: 'true', VOTEL_SSO_ISSUER: ISS, VOTEL_SSO_AUDIENCE: AUD, VOTEL_SSO_JWKS_URL: `${ISS}/.well-known/jwks.json`, VOTEL_SSO_APP_ID: APP, VOTEL_SSO_ALLOWED_ORIGINS: ORIGIN };
const cfgR = loadVotelSsoConfig(ENV); assert.ok(cfgR.ok); const config = cfgR.config;
const NOW = 1_800_000_000;

const good = await generateKeyPair('ES256', { extractable: true });
const evil = await generateKeyPair('ES256', { extractable: true });
const jwk = { ...(await exportJWK(good.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
const keys = createLocalJWKSet({ keys: [jwk] });

let n = 0;
async function token(over: Record<string, unknown> = {}, o: { key?: CryptoKey; iss?: string; aud?: string; exp?: number; iat?: number; alg?: string; kid?: string } = {}) {
  const claims = { email: 'staff@example.invalid', email_verified: false, name: 'Fictional Staff', labels: [], company_access_level: 'admin', company_ids: ['co-A'], ...over };
  return new SignJWT(claims).setProtectedHeader({ alg: o.alg ?? 'ES256', kid: o.kid ?? 'k1' })
    .setSubject((over.sub as string) ?? 'user-1').setIssuer(o.iss ?? ISS).setAudience(o.aud ?? AUD)
    .setIssuedAt(o.iat ?? NOW).setExpirationTime(o.exp ?? NOW + 900).setJti(`jti-${++n}`).sign((o.key ?? good.privateKey) as CryptoKey);
}
function world() {
  const s = new MemoryStore();
  s.schools.set('school-A', { name: 'Maple Grove', loc: 'LOC-MAPLE' }); s.schools.set('school-B', { name: 'Harbor Light', loc: 'LOC-HARBOR' });
  s.companies.push({ issuer: ISS, companyId: 'co-A', schoolId: 'school-A', status: 'active', subaccount: 'sub-A' }, { issuer: ISS, companyId: 'co-B', schoolId: 'school-B', status: 'active', subaccount: 'sub-B' });
  s.members.push({ issuer: ISS, sub: 'user-1', schoolId: 'school-A', role: 'staff', status: 'active' });
  return s;
}
const call = (s: MemoryStore, tok: unknown, extra: Record<string, unknown> = {}, o: { origin?: string | null; ct?: string | null; ip?: string; k?: typeof keys } = {}) =>
  handleExchange({ config, keys: o.k ?? keys, store: s, contentType: o.ct === undefined ? 'application/json' : o.ct, origin: o.origin === undefined ? ORIGIN : o.origin, ip: o.ip ?? '1.1.1.1', body: { token: tok, ...extra }, nowS: NOW });
const redeem = (s: MemoryStore, body: Record<string, unknown>, origin: string | null = 'https://dash.example.invalid') =>
  handleRedeem({ config, store: s, contentType: 'application/json', origin, ownOrigin: 'https://dash.example.invalid', ip: '2.2.2.2', body }) as Promise<HttpResult | RedeemOk>;

// ---- configuration: fail closed -------------------------------------------------------------------------------
test('bridge is disabled by default and never in production', () => {
  assert.equal(votelSsoEnabled({}), false);
  assert.equal(votelSsoEnabled({ ...ENV, VERCEL_ENV: 'production' }), false);
  assert.deepEqual(loadVotelSsoConfig({}), { ok: false, reason: 'disabled' });
});
test('missing or unsafe configuration fails closed', () => {
  for (const k of ['VOTEL_SSO_ISSUER', 'VOTEL_SSO_AUDIENCE', 'VOTEL_SSO_JWKS_URL', 'VOTEL_SSO_APP_ID', 'VOTEL_SSO_ALLOWED_ORIGINS']) {
    const e: Record<string, string | undefined> = { ...ENV }; delete e[k]; assert.equal(loadVotelSsoConfig(e).ok, false, k);
  }
  assert.equal(loadVotelSsoConfig({ ...ENV, VOTEL_SSO_ALLOWED_ORIGINS: '*' }).ok, false);
  assert.equal(loadVotelSsoConfig({ ...ENV, VOTEL_SSO_ALLOWED_ORIGINS: 'http://connect.example.invalid' }).ok, false);
  assert.equal(loadVotelSsoConfig({ ...ENV, VOTEL_SSO_AUDIENCE: 'app:other' }).ok, false);
  assert.equal(loadVotelSsoConfig({ ...ENV, VOTEL_SSO_JWKS_URL: 'https://attacker.example.invalid/jwks.json' }).ok, false, 'JWKS must live under the issuer');
  assert.equal(loadVotelSsoConfig({ ...ENV, VOTEL_SSO_JWKS_URL: `http://platform.example.invalid/api/app-backend/${APP}/.well-known/jwks.json` }).ok, false);
});

// ---- token verification -----------------------------------------------------------------------------------------
test('valid signed identity is accepted', async () => {
  const v = await verifyVotelIdentity(await token(), config, keys, NOW);
  assert.ok(v.ok); assert.equal(v.identity.sub, 'user-1'); assert.deepEqual(v.identity.companyIds, ['co-A']);
});
test('invalid signature (different key, same kid) is rejected', async () => {
  const v = await verifyVotelIdentity(await token({}, { key: evil.privateKey }), config, keys, NOW);
  assert.deepEqual(v, { ok: false, reason: 'invalid_signature' });
});
test('wrong issuer / wrong audience / expired are rejected', async () => {
  assert.deepEqual(await verifyVotelIdentity(await token({}, { iss: 'https://evil.example.invalid/x' }), config, keys, NOW), { ok: false, reason: 'bad_issuer' });
  assert.deepEqual(await verifyVotelIdentity(await token({}, { aud: 'app:other' }), config, keys, NOW), { ok: false, reason: 'bad_audience' });
  assert.deepEqual(await verifyVotelIdentity(await token({}, { iat: NOW - 2000, exp: NOW - 1000 }), config, keys, NOW), { ok: false, reason: 'expired' });
});
test('algorithm confusion is rejected (HS256 / none)', async () => {
  const hs = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject('user-1').setIssuer(ISS).setAudience(AUD).setIssuedAt(NOW).setExpirationTime(NOW + 900).setJti('x').sign(new TextEncoder().encode('0123456789abcdef0123456789abcdef'));
  assert.equal((await verifyVotelIdentity(hs, config, keys, NOW)).ok, false);
  const none = Buffer.from('{"alg":"none"}').toString('base64url') + '.' + Buffer.from(JSON.stringify({ sub: 'user-1', iss: ISS, aud: AUD, exp: NOW + 900, iat: NOW, jti: 'j' })).toString('base64url') + '.';
  assert.equal((await verifyVotelIdentity(none, config, keys, NOW)).ok, false);
});
test('missing required claims and over-long lifetime are rejected', async () => {
  const noJti = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setSubject('user-1').setIssuer(ISS).setAudience(AUD).setIssuedAt(NOW).setExpirationTime(NOW + 900).sign(good.privateKey);
  assert.deepEqual(await verifyVotelIdentity(noJti, config, keys, NOW), { ok: false, reason: 'missing_claims' });
  assert.deepEqual(await verifyVotelIdentity(await token({}, { exp: NOW + 86400 }), config, keys, NOW), { ok: false, reason: 'too_long_lived' });
  assert.equal((await verifyVotelIdentity(12345, config, keys, NOW)).ok, false);
});
test('JWKS unavailable => 503, no session, no verdict leak', async () => {
  const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof keys;
  const s = world(); const r = await call(s, await token(), {}, { k: down });
  assert.equal(r.status, 503); assert.equal(r.headers?.['Retry-After'], '5'); assert.equal(s.codes.size, 0);
});

// ---- exchange: authorization -------------------------------------------------------------------------------------
test('member of one school gets a single-use session code; raw token never echoed', async () => {
  const s = world(); const tok = await token(); const r = await call(s, tok);
  assert.equal(r.status, 200); assert.equal(r.body.status, 'ok');
  assert.ok(!JSON.stringify(r.body).includes(tok));
  assert.ok(!JSON.stringify(s.events).includes(tok));
  const red = await redeem(s, { code: r.body.code });
  assert.ok('school' in red); assert.equal((red as RedeemOk).school.id, 'school-A'); assert.equal((red as RedeemOk).school.role, 'staff');
  const again = await redeem(s, { code: r.body.code });
  assert.equal((again as HttpResult).status, 401, 'handoff code is single use');
});
test('replayed token is rejected (even concurrently)', async () => {
  const s = world(); const tok = await token();
  const rs = await Promise.all([call(s, tok), call(s, tok), call(s, tok)]);
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
  assert.equal(rs.filter((r) => r.status === 401).length, 2);
});
test('replayed handoff code is rejected', async () => {
  const s = world(); const r = await call(s, await token());
  assert.ok('school' in (await redeem(s, { code: r.body.code })));
  assert.equal(((await redeem(s, { code: r.body.code })) as HttpResult).status, 401);
});
test('expired handoff code is rejected', async () => {
  const s = world(); const r = await call(s, await token());
  s.now = () => Date.now() + 5 * 60_000;
  assert.equal(((await redeem(s, { code: r.body.code })) as HttpResult).status, 401);
});
test('binding: code redeemed without the matching binding is rejected', async () => {
  const s = world(); const b = 'b'.repeat(32);
  const r = await call(s, await token(), { binding: b });
  assert.equal(((await redeem(s, { code: r.body.code })) as HttpResult).status, 401);
  const r2 = await call(s, await token(), { binding: b });
  assert.ok('school' in (await redeem(s, { code: r2.body.code, binding: b })));
});
test('no school membership => no data at all (no names, no codes)', async () => {
  const s = world(); const r = await call(s, await token({ sub: 'new-user' }));
  assert.equal(r.status, 403); assert.deepEqual(r.body, { error: 'no_school_access' }); assert.equal(s.codes.size, 0);
});
test('unverified email takeover: matching an existing staff email grants nothing', async () => {
  const s = world(); // user-1 is the member; attacker presents a different sub with the SAME email (email_verified is always false)
  const r = await call(s, await token({ sub: 'attacker', email: 'staff@example.invalid' }));
  assert.equal(r.status, 403); assert.equal(s.codes.size, 0);
});
test('claimed company/labels/admin level never elevate role or add schools', async () => {
  const s = world(); // membership role is staff; token claims company_access_level=admin and company co-B (school B) but no membership in B
  const r = await call(s, await token({ company_ids: ['co-A', 'co-B'], labels: ['admin', 'owner'], company_access_level: 'admin' }));
  assert.equal(r.status, 200); assert.equal(r.body.status, 'ok'); // only school A
  const red = await redeem(s, { code: r.body.code }) as RedeemOk;
  assert.equal(red.school.id, 'school-A'); assert.equal(red.school.role, 'staff');
});
test('cross-school: company of another school without a membership there is useless', async () => {
  const s = world(); const r = await call(s, await token({ company_ids: ['co-B'] })); // member of A, token only carries B's company
  assert.equal(r.status, 403);
});
test('cross-school: a selection code cannot be redeemed for a school outside the allowed set', async () => {
  const s = world(); s.members.push({ issuer: ISS, sub: 'user-1', schoolId: 'school-B', role: 'staff', status: 'active' });
  const r = await call(s, await token({ company_ids: ['co-A', 'co-B'] }));
  assert.equal(r.body.status, 'select_school');
  const bad = await redeem(s, { code: r.body.code, school_id: 'school-C' }) as HttpResult;
  assert.equal(bad.status, 403);
});
test('multiple authorized schools => selection flow; unverified hint only pre-selects', async () => {
  const s = world(); s.members.push({ issuer: ISS, sub: 'user-1', schoolId: 'school-B', role: 'staff', status: 'active' });
  const r = await call(s, await token({ company_ids: ['co-A', 'co-B'] }), { school_hint: 'sub-B' });
  assert.equal(r.body.status, 'select_school'); assert.equal((r.body.schools as unknown[]).length, 2); assert.equal(r.body.preselected, 'school-B');
  const red = await redeem(s, { code: r.body.code, school_id: 'school-B' }) as RedeemOk;
  assert.equal(red.school.id, 'school-B');
  assert.equal(((await redeem(s, { code: r.body.code, school_id: 'school-A' })) as HttpResult).status, 401, 'selection code is single use');
});
test('only the company-mapped schools are offered when a membership exists without a token company', async () => {
  const s = world(); s.members.push({ issuer: ISS, sub: 'user-1', schoolId: 'school-B', role: 'staff', status: 'active' });
  const r = await call(s, await token({ company_ids: ['co-A'] })); // B's company absent from this token
  assert.equal(r.body.status, 'ok');
});
test('revoked local membership: blocked at exchange, at redemption, and by live re-check', async () => {
  const s = world(); const r = await call(s, await token());
  s.members[0].status = 'revoked';
  assert.equal(((await redeem(s, { code: r.body.code })) as HttpResult).status, 403);
  assert.equal(await s.stillAuthorized(ISS, 'user-1', 'school-A'), null);
  assert.equal((await call(s, await token())).status, 403);
});
test('revoked company mapping also removes access', async () => {
  const s = world(); s.companies[0].status = 'revoked';
  assert.equal((await call(s, await token())).status, 403);
  assert.equal(await s.stillAuthorized(ISS, 'user-1', 'school-A'), null);
});
test('same sub from a different issuer is a different identity', async () => {
  const s = world(); s.members[0].issuer = 'https://other.example.invalid/api/app-backend/zzz';
  assert.equal((await call(s, await token())).status, 403);
});

// ---- transport hardening --------------------------------------------------------------------------------------------
test('untrusted browser origin / missing origin / wrong content type are refused', async () => {
  const s = world();
  assert.equal((await call(s, await token(), {}, { origin: 'https://evil.example.invalid' })).status, 403);
  assert.equal((await call(s, await token(), {}, { origin: null })).status, 403, 'no Origin refused unless server-to-server is explicitly enabled');
  assert.equal((await call(s, await token(), {}, { ct: 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal(s.codes.size, 0);
  const cfg2 = loadVotelSsoConfig({ ...ENV, VOTEL_SSO_ALLOW_SERVER_TO_SERVER: 'true' }); assert.ok(cfg2.ok);
  const r = await handleExchange({ config: cfg2.config, keys, store: s, contentType: 'application/json', origin: null, ip: '3.3.3.3', body: { token: await token() }, nowS: NOW });
  assert.equal(r.status, 200);
});
test('redeem refuses foreign origins (CSRF / injection)', async () => {
  const s = world(); const r = await call(s, await token());
  assert.equal(((await redeem(s, { code: r.body.code }, 'https://evil.example.invalid')) as HttpResult).status, 403);
  assert.equal(((await redeem(s, { code: r.body.code }, null)) as HttpResult).status, 403);
  assert.ok('school' in (await redeem(s, { code: r.body.code }))); // code was not burned by the refused attempts
});
test('rate limiting per IP and per identity', async () => {
  const s = world();
  for (let i = 0; i < LIMITS.ipPer10Min; i++) await call(s, 'garbage', {}, { ip: '9.9.9.9' });
  assert.equal((await call(s, await token(), {}, { ip: '9.9.9.9' })).status, 429);
  const s2 = world();
  for (let i = 0; i < LIMITS.subPer10Min; i++) s2.events.push({ event: 'exchange', outcome: 'ok', subHash: hashSub(ISS, 'user-1'), ip: `10.0.0.${i}` });
  assert.equal((await call(s2, await token(), {}, { ip: '8.8.8.8' })).status, 429);
});
test('malformed bodies never reach membership logic', async () => {
  const s = world();
  assert.equal((await call(s, undefined)).status, 401);
  assert.equal((await handleExchange({ config, keys, store: s, contentType: 'application/json', origin: ORIGIN, ip: '4.4.4.4', body: null, nowS: NOW })).status, 401);
});

// ---- Authorization: Bearer + post-login navigation ---------------------------------------------------------------
import { safeNextPath } from '../exchange.ts';
test('Authorization: Bearer token is accepted and takes precedence over body', async () => {
  const s = world(); const tok = await token();
  const r = await handleExchange({ config, keys, store: s, contentType: 'application/json', origin: ORIGIN, ip: '5.5.5.5', body: { binding: 'x'.repeat(24) }, bearer: tok, nowS: NOW });
  assert.equal(r.status, 200);
  const r2 = await handleExchange({ config, keys, store: s, contentType: 'application/json', origin: ORIGIN, ip: '5.5.5.5', body: { token: await token() }, bearer: 'not.a.jwt', nowS: NOW });
  assert.equal(r2.status, 401, 'a bad bearer is not rescued by a body token');
});
test('post-login navigation is confined to the authorized school', () => {
  assert.equal(safeNextPath('/school/LOC-MAPLE/staff-directory', 'LOC-MAPLE'), '/school/LOC-MAPLE/staff-directory?chrome=embed');
  assert.equal(safeNextPath('/school/LOC-MAPLE?x=1', 'LOC-MAPLE'), '/school/LOC-MAPLE?x=1&chrome=embed');
  for (const bad of ['/school/LOC-HARBOR/x', '//evil.example.invalid', 'https://evil.example.invalid', '/school/LOC-MAPLEX', '/school/LOC-MAPLE/../x\\y', '/admin', undefined, 42]) {
    assert.equal(safeNextPath(bad, 'LOC-MAPLE'), '/school/LOC-MAPLE?chrome=embed', String(bad));
  }
});
