// POST /api/auth/votel/session — direct Votel sidebar SSO: verify the menu token (registry + bindings), verify the staff member LIVE
// against Votel with the school's API credential, then set the opaque HttpOnly school session cookie. Staging only, flag-gated.
// The token is read from the Authorization header only; it is never logged, stored or echoed.
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { directSsoEnabled, establishDirectSession, SESSION_JWT_VIA } from '@/lib/auth/votel-sso/direct-runtime';
import { mintSchoolSession, SCHOOL_SESSION_COOKIE } from '@/lib/auth/school';
import { SESSION_LIMITS } from '@/lib/auth/votel-sso/direct-session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const json = (status: number, body: unknown) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: NextRequest) {
  if (!directSsoEnabled()) return new NextResponse(null, { status: 404 });
  if (request.headers.get('origin') !== request.nextUrl.origin) return json(403, { error: 'forbidden' });        // same-origin fetch from our own launch page only
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return json(415, { error: 'bad_request' });
  const token = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token || token.length > 8192) return json(401, { error: 'unauthorized' });
  let body: { message_origin?: unknown } = {}; try { body = await request.json(); } catch { /* */ }
  const ip = (request.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || null;
  const r = await establishDirectSession({ token, messageOrigin: typeof body.message_origin === 'string' ? body.message_origin : null, ip });
  if (!r.session) return json(r.status, r.body);
  const jwt = await mintSchoolSession({ school_id: r.session.record.schoolId, ghl_location_id: r.session.locationId, user_email: '', user_name: 'Growth Suite staff', via: SESSION_JWT_VIA, role: 'staff', dsid: r.session.id }, SESSION_LIMITS.absoluteS);
  const res = json(200, { status: 'ok', location_id: r.session.locationId });
  res.cookies.set({ name: SCHOOL_SESSION_COOKIE, value: jwt, httpOnly: true, secure: true, path: '/', maxAge: SESSION_LIMITS.absoluteS, sameSite: 'none', partitioned: true });
  return res;
}
