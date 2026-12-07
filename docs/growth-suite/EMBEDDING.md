# Embedding the school dashboards in the Growth Suite (Votel) sidebar

## How to embed a feature
Add a Votel custom menu / sidebar link that opens an iframe at:

`https://<dashboards-host>/school/{locationId}/<feature>?chrome=embed`

e.g. `…/school/LOC-MAPLE/votel-forms?chrome=embed` (Parent Portal Forms), `…/staff-directory?chrome=embed`.
Every retained route in FEATURE-INVENTORY.md works the same way, so each feature has a direct link.
**Unverified:** how Votel substitutes the school/location value into a menu-link URL (see AUTH-FINDINGS.md).

## Embedded layout (`chrome=embed`)
- `components/EmbeddedFrame.tsx`, rendered by `app/school/[locationId]/layout.tsx`.
- No application sidebar (Growth Suite supplies navigation); slim Growth Suite–branded context bar with the school name; content uses the full viewport; `min-h-dvh`; tight padding on phones, wide on desktop; wide tables scroll inside their own box.
- The mode is remembered in a partitioned, httpOnly cookie (`gsd_chrome`, layout preference only — carries no identity) so server-action redirects and links that drop the query string stay embedded. `?chrome=full` clears it.
- Authorization is unchanged and runs before the frame renders: staff or operator session required, session school must match the URL school (a Maple session opening Harbor gets the sign-in page — verified hosted).

## Security controls (what changed)
| Control | Before | Now |
|---|---|---|
| `frame-ancestors` on `/school/*` | `https: 'self'` — **any** https site could embed | `'self'` + explicit allow-list from `GROWTH_SUITE_FRAME_ANCESTORS` (and legacy `FRAME_ANCESTORS_OVERRIDE`, same validator). Bare wildcards / non-https / paths are dropped (`lib/security/frame-ancestors.ts`, 4 tests) |
| Staff sign-in surface (`/staff`, `/api/auth/staff/*`) | no policy | same allow-list (signed-out embed must be able to show sign-in) |
| `/admin/*`, `/login` | no policy (frameable) | `frame-ancestors 'none'` |
| Location-id auto-mint, `embed_token` mint, `dev_token`, `/api/auth/ghl-exchange` | on for non-standalone schools | **off** when `STRICT_STAFF_AUTH=true` (staging: on) |
| Vercel Deployment Protection | on | **unchanged — still on**; not disabled globally |

## Browser / platform constraints (investigated)
- **Third-party cookies.** Inside a Votel iframe our cookies are third-party. Cookies must be `SameSite=None; Secure; Partitioned` (CHIPS) to survive Chrome's/Safari's blocking. The preference cookie already is. **The staff session cookie is `SameSite=Lax` because it is set by a top-level magic-link click — a Lax cookie is never sent in a cross-site iframe.** So today a signed-in tab does *not* sign the embedded view in. This is the central auth finding; see AUTH-FINDINGS.md.
- **Partitioning.** A cookie set top-level on the dashboards origin is partitioned to that top-level site and is not visible to the same app framed under Votel. The session must be created *inside* the iframe.
- **Vercel deployment protection.** Protection is for the staging/preview deployments only; its SSO cookie is Lax and cannot work inside a cross-site iframe, so a protected staging URL cannot be embedded by a browser that is not already signed in to Vercel *in that context*. Production custom domains are not behind Vercel SSO. For automated tests the `x-vercel-protection-bypass` **header** (not the set-cookie variant, which loops in an iframe) is used and revoked afterwards.
- **iframe restrictions.** Sandbox attributes on Votel's iframe must allow `allow-same-origin allow-scripts allow-forms allow-popups`; downloads/CSV exports need `allow-downloads`.

## Hosted verification (staging, fictional data)
See ACCEPTANCE.md → "Embedded mode results".
