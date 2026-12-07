// POST /api/auth/votel/exchange — verify a Growth Suite Connect identity token and issue a short-lived, single-use
// handoff code (or a school-selection code). Staging-only, feature-flagged (VOTEL_SSO_ENABLED), disabled by default.
// The token is read from the JSON body only; it is never placed in a URL and never logged.
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { loadVotelSsoConfig, votelSsoEnabled } from '@/lib/auth/votel-sso/config';
import { handleExchange } from '@/lib/auth/votel-sso/exchange';
import { remoteKeySource } from '@/lib/auth/votel-sso/verify';
import { pgSsoStore } from '@/lib/auth/votel-sso/pg-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

// CORS: only the exact configured app origins, never credentials, never a wildcard. (A server-to-server call
// from the native app's backend has no Origin and needs no CORS.)
function cors(origin: string | null, allowed: string[]): Record<string, string> {
  if (!origin || !allowed.includes(origin)) return {};
  return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '600' };
}

export async function OPTIONS(request: NextRequest) {
  if (!votelSsoEnabled()) return new NextResponse(null, { status: 404 });
  const cfg = loadVotelSsoConfig();
  if (!cfg.ok) return new NextResponse(null, { status: 503 });
  return new NextResponse(null, { status: 204, headers: cors(request.headers.get('origin'), cfg.config.allowedOrigins) });
}

export async function POST(request: NextRequest) {
  if (!votelSsoEnabled()) return new NextResponse(null, { status: 404 }); // indistinguishable from a missing route
  const cfg = loadVotelSsoConfig();
  if (!cfg.ok) { console.error('[votel-sso] misconfigured:', cfg.reason); return json(503, { error: 'sso_unavailable' }); } // fail closed
  let body: unknown = null;
  try { body = await request.json(); } catch { body = null; }
  const ip = (request.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || null;
  const r = await handleExchange({
    config: cfg.config, keys: remoteKeySource(cfg.config), store: pgSsoStore,
    contentType: request.headers.get('content-type'), origin: request.headers.get('origin'), ip, body,
    bearer: /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? null,
  });
  return json(r.status, r.body, { ...cors(request.headers.get('origin'), cfg.config.allowedOrigins), ...r.headers });
}
