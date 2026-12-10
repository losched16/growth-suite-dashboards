import type { NextConfig } from "next";
import { buildFrameAncestors, NO_FRAMING } from "./lib/security/frame-ancestors";
import { formsOnlyEnabled, formsOnlyAllowPattern } from "./lib/security/forms-only";

// Embedding policy (CSP frame-ancestors).
//
// SECURE DEFAULT: only this app may frame its own pages. Growth Suite / Votel origins that may embed the
// school dashboards are listed explicitly in GROWTH_SUITE_FRAME_ANCESTORS (space/comma separated exact
// https origins or https://*.host wildcards). The legacy FRAME_ANCESTORS_OVERRIDE is still read so existing
// deployments keep working, but it passes through the same validator: bare wildcards (`*`, `https:`) are
// dropped. The previous behaviour — allow ANY https origin — is gone.
//
// Surfaces that are never embeddable: operator tools (/admin), operator login (/login).
// Embeddable (allow-list only): /school/* and the staff sign-in surface (/staff, /api/auth/staff/*), because
// a signed-out embedded view must be able to show the sign-in prompt.
// FRAME_ANCESTORS_OMIT_SELF=true (opt-in, set only on the isolated forms deployment) emits `frame-ancestors <origins>;`
// without `'self'` because Votel's embed checker mis-handles that token. It only narrows; empty list => 'none'.
const embedDirective = buildFrameAncestors(process.env.FRAME_ANCESTORS_OMIT_SELF === 'true', process.env.GROWTH_SUITE_FRAME_ANCESTORS, process.env.FRAME_ANCESTORS_OVERRIDE);
if (embedDirective.rejected.length) {
  // eslint-disable-next-line no-console
  console.warn('[security] ignored invalid frame-ancestors entries:', embedDirective.rejected.join(' '));
}

const noStore = { key: 'Cache-Control', value: 'no-store, no-cache, must-revalidate, max-age=0' };
const csp = (value: string) => ({ key: 'Content-Security-Policy', value });

// Isolated SSO-diagnostic deployment (DIAGNOSTIC_ONLY=true): every route except the diagnostic page and its verify
// API is rewritten to a 404, so the deployment exposes no school surface even if it were reachable.
const diagnosticOnly = process.env.DIAGNOSTIC_ONLY === 'true';
const ALLOW = 'auth/votel/direct-test|api/auth/votel/direct-verify|_next/|favicon.ico';

const nextConfig: NextConfig = {
  async rewrites() {
    // Isolated Parent Portal Forms deployment: allow-list only (see lib/security/forms-only.ts); everything else is a 404.
    if (formsOnlyEnabled()) {
      return { beforeFiles: [
        { source: '/', destination: '/__forms_only_404' },
        { source: `/:path((?!${formsOnlyAllowPattern()}).*)`, destination: '/__forms_only_404' },
      ], afterFiles: [], fallback: [] };
    }
    if (!diagnosticOnly) return [];
    return { beforeFiles: [
      { source: '/', destination: '/__diagnostic_only_404' },
      { source: `/:path((?!${ALLOW}).*)`, destination: '/__diagnostic_only_404' },
    ], afterFiles: [], fallback: [] };
  },
  async headers() {
    return [
      // School dashboards: operator data, changes as soon as operators act — never cached.
      { source: '/school/:path*', headers: [csp(embedDirective.directive), noStore] },
      { source: '/staff', headers: [csp(embedDirective.directive)] },
      { source: '/api/auth/staff/:path*', headers: [csp(embedDirective.directive)] },
      // Votel SSO handoff page: framed only by the configured Growth Suite origins; never cached.
      { source: '/auth/votel/:path*', headers: [csp(embedDirective.directive), noStore] },
      // Never embeddable.
      { source: '/admin', headers: [csp(NO_FRAMING)] },
      { source: '/admin/:path*', headers: [csp(NO_FRAMING)] },
      { source: '/login', headers: [csp(NO_FRAMING)] },
    ];
  },
};

export default nextConfig;
