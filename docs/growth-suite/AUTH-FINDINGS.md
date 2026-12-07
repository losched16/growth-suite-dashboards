# Update — Votel native-app SSO (documented by Votel; supersedes "signed identity UNVERIFIED")

Votel documents native Web App embedded SSO: `backend.auth.identityToken()` returns an ES256 JWT (15 min) with `sub`, `email`, `email_verified` (always false), `name`, `labels`, `company_access_level`, `company_ids`, `iss`, `aud`, `exp`, `iat`, `jti`, verifiable against the app JWKS. The Growth Suite Connect app now exists (preview); live JWKS confirmed (kid `cjqj4Xv6a_-qMraFGEWSnA-v1`, ES256).

**Chosen architecture:** Votel sidebar → Growth Suite Connect native app → signed identity token → `POST /api/auth/votel/exchange` → single-use handoff code → `POST /api/auth/votel/redeem` → HttpOnly school session. Standalone staff magic-link login is retained as the fallback; no persistent in-frame login was built.

**Trust rules:** identity = trusted issuer + `sub` (never email; `email_verified` is always false). Authorization = explicit local `votel_sso_memberships` row AND an explicit `votel_sso_company_schools` mapping that the token's `company_ids` includes. Company ids ≠ subaccount ids ≠ school ids. `labels`/`company_access_level` never grant access or role. Role comes only from our membership row (default `staff`). Sessions are 15 min, re-authorized against the database on every verification, and end immediately on revocation or when the bridge is disabled.

See `VOTEL-CONNECT-CONTRACT.md` (endpoint, handoff, postMessage, IDs needed, test script) and `votel-sso-seed.sql`. The earlier sections below are kept for history; Option A is now the implemented path, Option B was not built.

---

# Authentication and school context — findings and recommendation

## What was investigated
Is there an **officially supported Votel mechanism** that gives our embedded app a *signed user identity* (single sign-on)?

Evidence gathered (read-only; no undocumented endpoints were exercised, no sessions scraped):
- The only Votel interface verified in this project is the REST API at `https://app.votel.ai/api`, authenticated with a **tenant-level API key** (`X-API-Key`). That key identifies the *account/tenant*, not a person; it must never be sent to a browser, and it cannot prove who is looking at an iframe.
- No Votel developer documentation could be found for SSO, OIDC, signed menu-link tokens or iframe context (a web search surfaced only a marketplace listing). No such capability is documented in `docs/votel/api-capability-matrix.md`. Votel's own user-session endpoints require a logged-in browser session and are not an integration surface.
- GHL's equivalent (a signed menu-link JWT, verified in `lib/auth/school.ts`) is the pattern we know; **Votel is not verified to offer one.**

**Conclusion: Votel-signed user identity is UNVERIFIED. Do not build on it until Votel confirms in writing (questions below).**

## Rules adopted regardless
A subaccount id, location id, e-mail address or iframe origin never establishes identity.
- `STRICT_STAFF_AUTH=true` removes: automatic session minting from `/school/{locationId}`, `?embed_token=`, `?dev_token=`, and `/api/auth/ghl-exchange` (→ HTTP 410). Verified hosted: unauthenticated embedded request with a forged `embed_token` → 303 to `/staff`, no session cookie.
- The legacy location-id minting remains only for *non-strict* (legacy GHL) deployments and is not part of the Votel architecture. **Production action:** set `STRICT_STAFF_AUTH=true` for every Votel environment.

## Option A (only if Votel confirms support) — signed identity exchange
Server-side only: `POST /api/auth/votel-exchange` receives a Votel-issued token and the app validates, before minting a school session:
`iss` = Votel's pinned issuer · `aud` = our dashboards audience · `exp`/`nbf`/`iat` within 60 s skew and short TTL · signature against the issuer's published JWKS (cached, rotating) · `jti` single-use (replay table) · `sub` = Votel user id · **tenant membership:** user ∈ tenant mapped to the school and role ∈ {admin, staff}; school resolved **from our DB mapping of the verified tenant**, never from a URL parameter · session claims `via:'votel'` with role and school, 8 h, `SameSite=None; Secure; Partitioned; HttpOnly`. Not implemented: depends on facts Votel has not provided.

**Questions for Votel (blocking Option A):** (1) Can a custom menu link / embedded app receive a signed token for the current user and tenant? Format (JWT/JWS), claims, signing algorithm, JWKS URL, rotation, lifetime. (2) Is a user-role claim included? (3) How is the sub-account/tenant id passed and is it signed? (4) Is there an OAuth/OIDC authorization-code flow for first-party apps? (5) Does the iframe get Storage Access / which `sandbox` flags?

## Option B (works today; recommended build) — in-iframe sign-in with a persistent partitioned session
Because a top-level magic-link click cannot sign in the framed view (Lax + partitioned cookies, see EMBEDDING.md), keep our secure standalone staff authentication but complete it **inside the iframe**:
1. Staff opens the Growth Suite menu entry → iframe shows our sign-in prompt (allowed by the frame-ancestors allow-list).
2. Staff enters their work e-mail; we send a **one-time code** (not only a link) to an address already in `school_staff`.
3. Staff types the code in the iframe → server verifies (single-use, 10 min, per-address attempt limit) → sets the session cookie **from within the framed context** as `SameSite=None; Secure; HttpOnly; Partitioned`.
4. Session lasts 30 days sliding (re-issued on use), revocable by deleting the staff row or rotating the signing key. Staff signs in once per browser per Votel site.
If the browser blocks even partitioned cookies, use the Storage Access API prompt, or fall back to opening the dashboard in a new tab (first-party, magic link — works today).
**Status: designed, not built** (needs a code column + attempt counter on `staff_login_tokens`; a migration to be applied in staging first). Today's magic link works for first-party (non-embedded) use and was verified.

## Option C — one-time account linking
Staff link their Votel login to their `school_staff` record once (via Option B sign-in), after which Option A can map `sub` → staff row. Only meaningful if Votel provides a signed `sub`.

## Recommendation
1. Ask Votel the questions above (owner action). 2. Build Option B now (secure, no Votel dependence, one sign-in per browser). 3. Add Option A/C only if Votel confirms. 4. Production: `STRICT_STAFF_AUTH=true`, `GROWTH_SUITE_FRAME_ANCESTORS` set to the exact Growth Suite origin(s).

## What works today vs depends on unverified Votel behaviour
| Works today (verified hosted) | Depends on unverified Votel behaviour |
|---|---|
| Staff magic-link sign-in at top level; school isolation; strict mode; allow-listed framing; embedded layout when a session cookie is available to the iframe | Signed user identity / SSO; how Votel substitutes school id into menu links; Votel iframe `sandbox` flags; whether Votel users can reach one-time-code e-mail inside the iframe |
| Operator pages not frameable | "Log in to Growth Suite once, no second login" — **not achievable without Option A or B** |
