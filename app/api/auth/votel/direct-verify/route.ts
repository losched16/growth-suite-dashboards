// POST /api/auth/votel/direct-verify — Phase 1 diagnostic. Verifies a Votel sidebar SSO JWT and returns a REDACTED
// report. Creates NO session, reads NO school data. Token comes only from Authorization: Bearer; never logged.
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { loadMenuSsoConfig, menuSsoDiagnosticEnabled, verifyMenuSso } from '@/lib/auth/votel-sso/menu-sso';
import { pgMenuStore } from '@/lib/auth/votel-sso/menu-sso-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const out = (status: number, body: unknown) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

// GET: build/config status for diagnosing deployment, scope and alias questions WITHOUT a token. Public-safe booleans only.
export async function GET() {
  if (!menuSsoDiagnosticEnabled()) return new NextResponse(null, { status: 404 });
  const cfg = loadMenuSsoConfig();
  return out(200, {
    build: { deployment: process.env.VERCEL_DEPLOYMENT_ID ?? null, commit: (process.env.VERCEL_GIT_COMMIT_SHA ?? '').slice(0, 7) || null, env: process.env.VERCEL_ENV ?? null },
    configured: cfg.ok ? { secret: true, encoding_mode: cfg.config.encoding, parent_origin: cfg.config.parentOrigin, issuer_expected: cfg.config.issuer, audience: !!cfg.config.audience, item_id: !!cfg.config.itemId, item_fingerprint_pinned: !!cfg.config.itemIdFp, roles: cfg.config.roles.length } : { error: cfg.reason },
    verbose: process.env.VOTEL_MENU_SSO_VERBOSE === 'true',
  });
}

export async function POST(request: NextRequest) {
  if (!menuSsoDiagnosticEnabled()) return new NextResponse(null, { status: 404 });
  const cfg = loadMenuSsoConfig();
  if (!cfg.ok) return out(503, { access_granted: false, verified_signature: false, reason: `not_configured:${cfg.reason}` }); // fail closed
  // Same-origin only (the diagnostic page). The PARENT origin is checked from the browser's message event and echoed here.
  if (request.headers.get('origin') !== request.nextUrl.origin) return out(403, { access_granted: false, reason: 'forbidden_origin' });
  if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return out(415, { access_granted: false, reason: 'unsupported_media_type' });
  let body: Record<string, unknown> = {}; try { body = await request.json(); } catch { /* empty */ }
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? null;
  const ip = (request.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || null;
  const r = await verifyMenuSso({
    config: cfg.config, store: pgMenuStore, token, messageOrigin: typeof body.message_origin === 'string' ? body.message_origin : null, ip,
    clientTokenFp: typeof body.client_token_fp === 'string' ? body.client_token_fp.slice(0, 16) : null,
    clientTokenLength: typeof body.client_token_length === 'number' ? body.client_token_length : null,
    verbose: process.env.VOTEL_MENU_SSO_VERBOSE === 'true',
    build: { deployment: process.env.VERCEL_DEPLOYMENT_ID ?? null, commit: (process.env.VERCEL_GIT_COMMIT_SHA ?? '').slice(0, 7) || null, env: process.env.VERCEL_ENV ?? null },
  });
  return out(r.status, r.report);
}
