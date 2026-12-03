// REAL-DATABASE tests: legacy GHL synchronisation must never run for (or damage) a school configured for Votel.
// Disposable PostgreSQL + SYNTHETIC data only. Skipped unless VOTEL_TEST_PG_ADMIN_URL is set.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';

const ADMIN = process.env.VOTEL_TEST_PG_ADMIN_URL; const skip = !ADMIN;
const G = path.join(process.cwd(), 'lib/votel/__tests__/db/generated');
const dbName = 'votel_guard_' + crypto.randomBytes(4).toString('hex'); const bareName = dbName + '_bare';
const SV = '11111111-1111-4111-8111-111111111111', SL = '22222222-2222-4222-8222-222222222222', SN = '33333333-3333-4333-8333-333333333333';
const FV = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', FL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PV = 'a0000000-0000-4000-8000-00000000000a', PL = 'c0000000-0000-4000-8000-00000000000c';
const STV = 'd1000000-0000-4000-8000-0000000000a1';
const HASH = 'scrypt$synthetic$hash-must-survive';

let admin: pg.Client, q: pg.Client, bare: pg.Client;
let G_: typeof import('../../school-guard.ts'); let dbmod: typeof import('@/lib/db');
const sql = async (t: string, p: unknown[] = []) => (await q.query(t, p)).rows;
const T = (n: string, f: () => Promise<void>) => test(n, { skip }, f);
const snap = async () => (await sql(`SELECT 'f' k, md5(coalesce(string_agg(x::text,'|' ORDER BY x::text),'')) m FROM families x WHERE school_id=$1
  UNION ALL SELECT 'p', md5(coalesce(string_agg(x::text,'|' ORDER BY x::text),'')) FROM parents x WHERE school_id=$1
  UNION ALL SELECT 's', md5(coalesce(string_agg(x::text,'|' ORDER BY x::text),'')) FROM students x WHERE family_id=$2
  UNION ALL SELECT 'v', md5(coalesce(string_agg(x::text,'|' ORDER BY x::text),'')) FROM votel_parent_contacts x`, [SV, FV])).map((r) => `${r.k}:${r.m}`).join(',');
const qf = (c: pg.Client) => async (t: string, p: unknown[]) => c.query(t, p) as unknown as { rows: Array<Record<string, unknown>> };

before(async () => {
  if (skip) return;
  admin = new pg.Client({ connectionString: ADMIN, ssl: { rejectUnauthorized: false } }); await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`); await admin.query(`CREATE DATABASE ${bareName}`);
  const mkUrl = (n: string) => { const u = new URL(ADMIN!); u.pathname = '/' + n; return u.toString(); };
  process.env.DATABASE_URL = mkUrl(dbName);
  q = new pg.Client({ connectionString: mkUrl(dbName), ssl: { rejectUnauthorized: false } }); await q.connect();
  bare = new pg.Client({ connectionString: mkUrl(bareName), ssl: { rejectUnauthorized: false } }); await bare.connect();
  const baseline = fs.readFileSync(path.join(G, 'baseline-schema.sql'), 'utf8');
  await q.query(baseline); await bare.query(baseline);
  // minimal extras the cron route reads
  await q.query(`ALTER TABLE schools ADD COLUMN ghl_pit_encrypted text;
    CREATE TABLE ghl_contact_field_values (school_id uuid, synced_at timestamptz);
    CREATE TABLE widget_fetch_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid, dashboard_slug text, widget_id text, duration_ms int, error text, created_at timestamptz DEFAULT now());`);
  await q.query(`INSERT INTO schools (id,name,ghl_location_id,sync_mode,ghl_pit_encrypted) VALUES ($1,'Votel school','locV','snapshot','x'),($2,'Legacy school','locL','snapshot','x'),($3,'New school','locN','snapshot','x')`, [SV, SL, SN]);
  await q.query(`INSERT INTO families (id,school_id) VALUES ($1,$3),($2,$4)`, [FV, FL, SV, SL]);
  await q.query(`INSERT INTO parents (id,family_id,school_id,is_primary,email,password_hash,ghl_contact_id) VALUES ($1,$3,$5,true,'v@x.invalid',$7,'ghl-v'),($2,$4,$6,true,'l@x.invalid',$7,'ghl-l')`, [PV, PL, FV, FL, SV, SL, HASH]);
  await q.query(`INSERT INTO students (id,family_id) VALUES ($1,$2)`, [STV, FV]);
  await q.query(fs.readFileSync(path.join(G, 'votel_001_foundation.sql'), 'utf8'));
  await q.query(`INSERT INTO votel_school_accounts (school_id, votel_account_id) VALUES ($1,'30e29ef3-ec18-4f86-a520-1658744681bb')`, [SV]);
  await q.query(`INSERT INTO votel_parent_contacts (parent_id, votel_contact_id) VALUES ($1,'8369e2c4-4f66-41c4-8f0f-98684d69815f')`, [PV]);
  G_ = await import('../../school-guard.ts'); dbmod = await import('@/lib/db');
});
after(async () => { if (skip) return; try { await dbmod?.getPool().end(); } catch { /* */ } await q?.end(); await bare?.end(); await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin?.query(`DROP DATABASE IF EXISTS ${bareName} WITH (FORCE)`); await admin?.end(); });

T('isVotelSchool: true only for a school with a votel_school_accounts row; false when the Votel tables do not exist', async () => {
  assert.equal(await G_.isVotelSchool(SV), true);
  assert.equal(await G_.isVotelSchool(SL), false);
  assert.equal(await G_.isVotelSchool(SV, qf(bare)), false, 'migration not applied => legacy behaviour, no error');
  await assert.rejects(() => G_.assertNotVotelSchool(SV, 'x'), G_.VotelSchoolSyncBlockedError);
  await G_.assertNotVotelSchool(SL, 'x');
});

T('fail closed: a database error in the guard propagates (the guarded operation must not run)', async () => {
  await assert.rejects(() => G_.isVotelSchool(SV, async () => { throw new Error('db down'); }), /db down/);
});

T('EVERY legacy GHL entry point refuses a Votel school and leaves its family graph, password hashes and mappings byte-identical', async () => {
  const before = await snap();
  const [sync, fam, app, enr, p2, pre, bf, mir, doc, attr] = await Promise.all([
    import('@/lib/sync/run-ghl-sync'), import('@/lib/sync/create-family-from-contact'), import('@/lib/sync/create-applicant-family'),
    import('@/lib/sync/enrolled-family-sync'), import('@/lib/sync/promote-parent2'), import('@/lib/sync/pre-enroll-prospects'),
    import('@/lib/sync/student-id-backfill'), import('@/lib/sync/mirror-p2-tags'), import('@/lib/sync/import-ghl-documents'), import('@/lib/sync/ghl-attributes'),
  ]);
  const calls: Array<[string, () => Promise<unknown>]> = [
    ['runGhlSync', () => sync.runGhlSync(SV)], ['runGhlSync(dryRun)', () => sync.runGhlSync(SV, { dryRun: true })],
    ['createFamilyFromContact', () => fam.createFamilyFromContact(SV, 'ghl-new')], ['createMissingEnrolledFamilies', () => fam.createMissingEnrolledFamilies(SV)],
    ['createApplicantFamily', () => app.createApplicantFamily(SV, 'ghl-new')], ['syncEnrolledFamilies', () => enr.syncEnrolledFamilies(SV)],
    ['promoteParent2sForSchool', () => p2.promoteParent2sForSchool(SV)], ['preEnrollProspects', () => pre.preEnrollProspects(SV)],
    ['backfillStudentIds', () => bf.backfillStudentIds(SV)], ['mirrorP2Tags', () => mir.mirrorP2Tags(SV)],
    ['importGhlDocuments', () => doc.importGhlDocuments(SV)], ['syncGhlAttributes', () => attr.syncGhlAttributes(SV)],
  ];
  for (const [name, fn] of calls) await assert.rejects(fn, (e: Error) => e instanceof G_.VotelSchoolSyncBlockedError, `${name} must be blocked`);
  assert.equal(await snap(), before, 'nothing changed');
  assert.equal((await sql(`SELECT password_hash FROM parents WHERE id=$1`, [PV]))[0].password_hash, HASH);
});

T('the guard does not over-block: a legacy school passes the guard (it then fails later for lack of GHL credentials, NOT with the Votel error)', async () => {
  const { runGhlSync } = await import('@/lib/sync/run-ghl-sync');
  await assert.rejects(() => runGhlSync(SL), (e: Error) => !(e instanceof G_.VotelSchoolSyncBlockedError));
  assert.equal((await sql(`SELECT count(*)::int n FROM parents WHERE school_id=$1`, [SL]))[0].n, 1);
});

T('scheduled cron: a Votel school with sync_mode=snapshot (misconfigured) is SKIPPED, logged, and untouched', async () => {
  process.env.CRON_SECRET = 'e2e-cron';
  const route = await import('@/app/api/cron/sync-all/route');
  const before = await snap();
  const res = await route.GET(new Request('http://x/api/cron/sync-all', { headers: { authorization: 'Bearer e2e-cron' } }) as never);
  assert.ok(res.status < 500, `cron responded ${res.status}`);
  const log = await sql(`SELECT school_id, error FROM widget_fetch_log WHERE widget_id='cron'`);
  assert.ok(log.some((r) => r.school_id === SV && /Skipped: Votel school/.test(String(r.error))), 'skip recorded for the Votel school');
  assert.ok(!log.some((r) => r.school_id === SV && /FAILED|Synced/.test(String(r.error))), 'no sync attempt for the Votel school');
  assert.equal(await snap(), before);
});

T('backstop (votel_002): cannot configure a school for Votel while its GHL sync is on; cannot re-enable sync afterwards', async () => {
  await q.query(fs.readFileSync(path.join(G, 'votel_002_ghl_sync_backstop.sql'), 'utf8'));
  await assert.rejects(() => q.query(`INSERT INTO votel_school_accounts (school_id, votel_account_id) VALUES ($1,'99999999-9999-4999-8999-999999999999')`, [SN]), /sync_mode = off/);
  await q.query(`UPDATE schools SET sync_mode='off' WHERE id=$1`, [SN]);
  await q.query(`INSERT INTO votel_school_accounts (school_id, votel_account_id) VALUES ($1,'99999999-9999-4999-8999-999999999999')`, [SN]);
  await assert.rejects(() => q.query(`UPDATE schools SET sync_mode='snapshot' WHERE id=$1`, [SN]), /must stay off/);
  await assert.rejects(() => q.query(`UPDATE schools SET sync_mode='attributes_only' WHERE id=$1`, [SN]), /must stay off/);
  await q.query(`UPDATE schools SET sync_mode='off' WHERE id=$1`, [SN]);          // off -> off is fine
  await q.query(`UPDATE schools SET name='renamed' WHERE id=$1`, [SN]);            // unrelated update is fine
  await q.query(`UPDATE schools SET sync_mode='attributes_only' WHERE id=$1`, [SL]); // legacy schools unaffected
  assert.equal((await sql(`SELECT sync_mode FROM schools WHERE id=$1`, [SN]))[0].sync_mode, 'off');
});

T('votel_002 is reversible and touches no data', async () => {
  const before = await snap();
  await q.query(fs.readFileSync(path.join(G, 'votel_002_rollback.sql'), 'utf8'));
  assert.equal((await sql(`SELECT count(*)::int n FROM pg_trigger WHERE tgname LIKE 'votel_%'`))[0].n, 0);
  await q.query(`UPDATE schools SET sync_mode='snapshot' WHERE id=$1`, [SN]);   // allowed again once rolled back
  assert.equal(await snap(), before);
});

test('static: every GHL entry point is wired to the guard (regression net for new call sites)', () => {
  const root = process.cwd();
  const must = ['lib/sync/run-ghl-sync.ts', 'lib/sync/create-family-from-contact.ts', 'lib/sync/create-applicant-family.ts', 'lib/sync/enrolled-family-sync.ts', 'lib/sync/promote-parent2.ts',
    'lib/sync/pre-enroll-prospects.ts', 'lib/sync/student-id-backfill.ts', 'lib/sync/mirror-p2-tags.ts', 'lib/sync/import-ghl-documents.ts', 'lib/sync/ghl-attributes.ts',
    'app/api/cron/sync-all/route.ts', 'app/api/webhooks/ghl/contact/route.ts', 'app/api/webhooks/ghl/applicant-invite/route.ts', 'app/api/webhooks/ghl/deposit/route.ts', 'app/api/webhooks/ghl/enroll/route.ts'];
  for (const f of must) assert.match(fs.readFileSync(path.join(root, f), 'utf8'), /votel\/school-guard/, `${f} must use the Votel school guard`);
});
