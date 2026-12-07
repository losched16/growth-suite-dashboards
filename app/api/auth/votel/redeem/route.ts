// POST /api/auth/votel/redeem — exchange a single-use handoff code for the HttpOnly school session cookie.
// The cookie attributes are deliberately conservative (SameSite=Lax) until the real Growth Suite Connect iframe
// behaviour is tested; VOTEL_SSO_COOKIE_MODE=none-partitioned (SameSite=None; Partitioned) is available for that test.
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { loadVotelSsoConfig, votelSsoEnabled } from '@/lib/auth/votel-sso/config';
import { handleRedeem, safeNextPath } from '@/lib/auth/votel-sso/exchange';
import { pgSsoStore } from '@/lib/auth/votel-sso/pg-store';
import { mintSchoolSession, SCHOOL_SESSION_COOKIE } from '@/lib/auth/school';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

export async function POST(request: NextRequest) {
  if (!votelSsoEnabled()) return new NextResponse(null, { status: 404 });
  const cfg = loadVotelSsoConfig();
  if (!cfg.ok) { console.error('[votel-sso] misconfigured:', cfg.reason); return json(503, { error: 'sso_unavailable' }); }
  let body: unknown = null;
  try { body = await request.json(); } catch { body = null; }
  const ip = (request.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || null;
  const r = await handleRedeem({
    config: cfg.config, store: pgSsoStore, contentType: request.headers.get('content-type'),
    origin: request.headers.get('origin'), ownOrigin: request.nextUrl.origin, ip, body,
  });
  if (!('school' in r)) return json(r.status, r.body, r.headers);

  const ttl = cfg.config.sessionTtlS;
  const jwt = await mintSchoolSession({
    school_id: r.school.id, ghl_location_id: r.school.ghlLocationId,
    user_email: '', user_name: 'Growth Suite staff', // display values are never taken from unverified claims
    via: 'votel', sso_iss: r.issuer, sso_sub: r.sub, role: r.school.role,
  }, ttl);
  const partitioned = process.env.VOTEL_SSO_COOKIE_MODE === 'none-partitioned';
  const res = json(200, { status: 'ok', redirect: safeNextPath((body as Record<string, unknown> | null)?.next, r.school.ghlLocationId), school_name: r.school.name, expires_in: ttl });
  res.cookies.set({ name: SCHOOL_SESSION_COOKIE, value: jwt, httpOnly: true, secure: true, path: '/', maxAge: ttl,
    sameSite: partitioned ? 'none' : 'lax', ...(partitioned ? { partitioned: true } : {}) });
  return res;
}
