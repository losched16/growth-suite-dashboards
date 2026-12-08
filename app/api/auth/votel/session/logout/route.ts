import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { jwtVerify } from 'jose';
import { directSsoEnabled, revokeDirectSession } from '@/lib/auth/votel-sso/direct-runtime';
import { SCHOOL_SESSION_COOKIE } from '@/lib/auth/school';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// POST /api/auth/votel/session/logout — revoke the server-side session and clear the cookie.
export async function POST(request: NextRequest) {
  if (!directSsoEnabled()) return new NextResponse(null, { status: 404 });
  if (request.headers.get('origin') !== request.nextUrl.origin) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const raw = request.cookies.get(SCHOOL_SESSION_COOKIE)?.value;
  try {
    if (raw && process.env.SCHOOL_SESSION_SECRET) {
      const { payload } = await jwtVerify(raw, Buffer.from(process.env.SCHOOL_SESSION_SECRET, 'base64'), { algorithms: ['HS256'] });
      if (payload.via === 'votel-direct' && typeof payload.dsid === 'string') await revokeDirectSession(payload.dsid);
    }
  } catch { /* nothing to revoke */ }
  const res = NextResponse.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } });
  res.cookies.set({ name: SCHOOL_SESSION_COOKIE, value: '', httpOnly: true, secure: true, path: '/', maxAge: 0, sameSite: 'none', partitioned: true });
  return res;
}
