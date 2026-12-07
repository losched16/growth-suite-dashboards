// Which origins may embed the school dashboards in an iframe (CSP `frame-ancestors`).
//
// Secure default: only this app itself. Growth Suite / Votel origins are added explicitly through
// GROWTH_SUITE_FRAME_ANCESTORS (or the legacy FRAME_ANCESTORS_OVERRIDE). Every entry must be an exact
// https origin or a single-label wildcard host (https://*.example.com). Bare wildcards (`*`, `https:`,
// `http:`, `data:`), paths, and non-https schemes are DROPPED, never passed through, so a typo cannot
// silently open the app to every site. Pure — unit tested.

const ORIGIN = /^https:\/\/(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+(:\d{1,5})?$/i;

export function parseFrameAncestors(...raw: Array<string | undefined>): { directive: string; accepted: string[]; rejected: string[] } {
  const accepted: string[] = []; const rejected: string[] = [];
  for (const r of raw) {
    for (const t of (r ?? '').split(/[\s,]+/).filter(Boolean)) {
      if (t === "'self'") continue;
      if (ORIGIN.test(t)) { if (!accepted.includes(t.toLowerCase())) accepted.push(t.toLowerCase()); } else rejected.push(t);
    }
  }
  return { directive: `frame-ancestors 'self'${accepted.length ? ' ' + accepted.join(' ') : ''};`, accepted, rejected };
}

/** Surfaces that must never be framed by anyone else (operator tools, operator login). */
export const NO_FRAMING = "frame-ancestors 'none';";
