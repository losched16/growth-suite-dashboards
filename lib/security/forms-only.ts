// Minimal-exposure mode for the isolated Parent Portal Forms deployment (gs-forms-staging).
// FORMS_ONLY=true: every route except the SSO launcher, the session APIs, the Parent Portal Forms page for the
// explicitly listed locations, and Next.js assets answers 404 — operator admin, legacy auth, other school tools,
// GHL endpoints, cron/export/v1 APIs and dev utilities are unreachable even though the project has no Vercel protection.
type Env = Record<string, string | undefined>;

export const formsOnlyEnabled = (env: Env = process.env) => env.FORMS_ONLY === 'true';
export const formsOnlyLocations = (env: Env = process.env) =>
  (env.FORMS_ONLY_LOCATIONS ?? '').split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z0-9_-]{1,64}$/.test(s));

const FIXED = ['/auth/votel/launch', '/api/auth/votel/session', '/api/auth/votel/session/logout'];

export function formsOnlyAllowed(pathname: string, env: Env = process.env): boolean {
  if (pathname === '/favicon.ico' || pathname.startsWith('/_next/')) return true;
  const p = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  if (FIXED.includes(p)) return true;
  const m = /^\/school\/([^/]+)\/votel-forms$/.exec(p);
  return !!m && formsOnlyLocations(env).includes(decodeURIComponent(m[1]));
}

/** Regex source (for next.config rewrites) matching every path that is ALLOWED; the rewrite sends everything else to a 404. */
export function formsOnlyAllowPattern(env: Env = process.env): string {
  const locs = formsOnlyLocations(env).map((l) => l.replace(/[-]/g, '\\-'));
  const school = locs.length ? `|school/(?:${locs.join('|')})/votel-forms` : '';
  return `(?:auth/votel/launch|api/auth/votel/session(?:/logout)?${school})/?$|_next/|favicon\\.ico$`;
}
