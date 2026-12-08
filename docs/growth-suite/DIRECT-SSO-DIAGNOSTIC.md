# Direct Votel sidebar SSO — Phase 1 diagnostic (HS256 menu token)

**Status:** diagnostic deployed and proven with locally signed fictional tokens. **Not yet run against a real Votel token** — that needs the menu signing secret set in Vercel (below). Phase 1 creates **no session** and grants **no access** (`access_granted` is hard-coded `false`).

## 1. Diagnostic URL to add to the Votel sidebar (Custom Web Address, Single sign-on ON)
`https://gs-sso-diagnostic-clints-projects-2a091ff7.vercel.app/auth/votel/direct-test`

## 2. Isolation (why Vercel protection is off for this one project)
A Votel iframe can't load a Vercel-Authentication-protected URL, and a bypass secret must never reach a browser. So the diagnostic runs in its **own** Vercel project `gs-sso-diagnostic` (protection off for that project only; `gs-dashboards-staging` and the portal stay protected):
- `DIAGNOSTIC_ONLY=true`: every route except `/auth/votel/direct-test` and `/api/auth/votel/direct-verify` returns **404** (verified: `/`, `/school/*`, `/staff`, `/login`, `/admin`, `/api/auth/staff/request`, `/api/auth/votel/exchange`, `/forms-votel` all 404).
- Database access is a dedicated Postgres role `sso_diag` that can read/write **only** `votel_menu_sso_seen_jti` and `votel_menu_sso_events` (verified with `has_table_privilege` across every public table). No school/parent/staff data is reachable, even in principle.
- `Content-Security-Policy: frame-ancestors 'self' https://app.votel.ai` — other origins cannot frame it (tested: framing from an untrusted origin is blocked).
- Fails closed: missing secret/origin ⇒ `503 not_configured`; same-origin POST only; JSON only; `Cache-Control: no-store`.
- Production protections untouched; no production project involved.

## 3. Configure the menu signing secret (do this yourself; never paste it in chat or GitHub)
Vercel → project **gs-sso-diagnostic** → Settings → Environment Variables → edit **`VOTEL_MENU_SSO_SECRET`** (type **Sensitive**, both environments) → paste the secret from the Votel menu item → Save → **Redeploy** (env changes apply on the next deployment).
Currently set to a random, unused placeholder, so the diagnostic reports `invalid_signature` until you replace it.

## 4. Trusted configuration values (server env, never taken from a token)
| Env | Now | Purpose |
|---|---|---|
| `VOTEL_MENU_SSO_SECRET` | placeholder — **you set** | HS256 key |
| `VOTEL_MENU_SSO_SECRET_ENCODING` | `auto` | diagnostic tries utf8/base64/base64url/hex and reports **which one verifies**; then pin it (e.g. `utf8`) |
| `VOTEL_MENU_SSO_PARENT_ORIGIN` | `https://app.votel.ai` | exact parent origin (message origin + window source) |
| `VOTEL_MENU_SSO_ISSUER` | unset → defaults to the parent origin | expected `iss` (observed to equal the message origin) |
| `VOTEL_MENU_SSO_AUDIENCE` | empty (not configured) | expected `aud` — unknown yet |
| `VOTEL_MENU_SSO_ITEM_ID` | empty (not configured) | menu item binding (`item_id`) — semantics unproven |
| `VOTEL_MENU_SSO_ROLES` | empty (not configured) | supported `user_role` values; unknown ⇒ rejected |
| `VOTEL_MENU_SSO_MAX_LIFETIME_S` | 900 | max accepted `exp − iat` |
| `VOTEL_MENU_SSO_ALLOW_IMPERSONATION` | unset (false) | impersonated tokens rejected by default |

## 5. Safe method to establish audience and item binding (no trust-on-first-use)
1. Set the secret, redeploy, open the sidebar item. With audience/item/roles unconfigured the report shows `verified_signature: true`, `reason: bindings_not_configured`, and for `aud`, `item_id`, `tenant_id`, `user_id` only **shape, length and a 12-char SHA-256 fingerprint** (role/surface/locale are shown as plain enum values when they look like enums).
2. Obtain the expected values from Votel's own configuration/diagnostic (the menu item's id, the audience Votel documents) — not from our report. Check them against our fingerprints: `printf %s '<value>' | sha256sum | cut -c1-12`.
3. Set `VOTEL_MENU_SSO_AUDIENCE`, `VOTEL_MENU_SSO_ITEM_ID`, `VOTEL_MENU_SSO_ROLES` from those known values, redeploy; the report should now show `audience: pass`, `item_binding: pass`, `role: pass`, `verified_for_access: true`.
4. Negative proof: temporarily set a wrong item id → expect `binding_mismatch`; move the same menu link to a second item (or second sub-account) → expect `item_binding: fail` or a different `tenant_id` fingerprint. This tells us whether `item_id` is per-menu-item (good binding) and whether `tenant_id` tracks the currently selected sub-account.
5. Open the same item twice rapidly: each load must show a **fresh** `jti` (the page verifies one token per load; replaying one returns `replayed_token`).

## 6. Hosted results so far (fictional tokens signed locally; real diagnostic deployment; redacted)
| Case | Result |
|---|---|
| valid token, all bindings configured | 200, signature ✔, `verified_for_access: true`, `access_granted: false`, secret encoding `utf8` |
| same token again | 401 `replayed_token` (DB-atomic) |
| wrong signing secret | 401 `invalid_signature` |
| wrong menu item / wrong audience / unsupported role | 401 `binding_mismatch` (check shows which) |
| `impersonating: true` | 401 `claims_rejected` |
| expired token | 401 `claims_rejected` |
| framed from untrusted origin | blocked by CSP, no request made |
| page not framed | "open this page from the Votel sidebar" |
| report contents | no token, secret, signature, email, tenant name or raw ids (asserted) |
| POST without same-origin | 403 `forbidden_origin` |
Local unit tests (48 security tests total): also modified `tenant_id`/`user_role`/`user_id` with the original signature (rejected), `alg: none`/HS512 (rejected), missing/mistyped claims, over-long lifetime, future `iat`, untrusted/missing parent origin, rate limits, concurrent replay, secret-encoding discovery, and that unconfigured bindings never count as verified.

## 7. Remaining blockers / unknowns (need real-token run)
1. The real signing secret in Vercel (you) and its encoding.
2. Real `aud` value and whether it is per-app, per-menu-item or per-tenant.
3. Whether `item_id` is stable per menu item and distinguishes our menu entry.
4. Whether `tenant_id` is the **currently selected sub-account** (vs the agency) and changes when the user switches sub-accounts; what `parent_tenant_id` is (agency) — it must never confer access.
5. Complete set of `user_role` values and what they mean; token freshness (`exp − iat`) and whether Votel re-sends tokens on each load.
6. Third-party cookie behaviour of our session cookie inside `app.votel.ai` (Phase 3).

## 8. Phase 2 design — school authorization (not built, awaiting verified contract)
Identity is `(issuer, user_id)` from a **verified** token; `tenant_id` is a Votel sub-account id; neither is our school id, and email is display only (`email_verified` is not provided).
- `votel_tenant_schools(issuer, tenant_id → school_id, status)` — explicit, operator-managed; **unknown tenant ⇒ no data**. `parent_tenant_id` is never used for routing or authorization.
- `votel_menu_memberships(issuer, user_id, school_id, role, status)` — explicit per-school grant; `role ∈ {staff, admin}` assigned **by us**; Votel's `user_role` is only validated against a supported list (unknown ⇒ fail closed) and may *cap* but never raise our role.
- Token tenant must equal a mapped tenant **and** that user must hold a membership for that same school, on every exchange and on every protected request (live re-check inside `verifySchoolSession`, already built for the Connect bridge and reusable: key it by `(issuer, user_id, school_id)`).
- Routing: the school comes from the verified `tenant_id` → mapping, never from a URL or the iframe origin. A multi-school user whose tenant context is verified lands in that school; if the token cannot show a single selected tenant, show a selection list limited to authorized schools.
- Existing staff accounts are never linked by email. Linking = an authenticated admin approves a displayed `(user_id)` (or enters a one-time code) → writes a membership row.

## 9. Phase 3 design — embedded session (not built)
Page posts the token to a same-origin `POST /api/auth/votel/direct-exchange` (Authorization header; token never in a URL/storage) → server verifies (this module) + replay + mapping + membership → returns a single-use handoff code → `redeem` sets the HttpOnly session cookie (`SameSite=None; Secure; Partitioned`, 15 min) → iframe navigates to `/school/{loc}?chrome=embed`. Repeated sidebar requests: each load asks Votel for a new token (new `jti`); an expired/revoked session redirects to the same page, which re-requests silently. If third-party cookies are blocked in a browser, fall back to a same-site custom domain (e.g. `dashboards.<growth-suite-domain>`) — recommended for production anyway. `STRICT_STAFF_AUTH=true` stays on; no location-ID minting; the Connect bridge code remains as a fallback.

## 10. Recommended implementation once verification passes
Reuse the already-built pieces (replay store, rate limits, handoff-code/redeem, live membership re-check, embedded layout) with this module as the verifier and the two tables in §8 as the authority; add the sub-account-switch test from §5; ship behind `VOTEL_MENU_SSO_ENABLED` in staging first; production only after an owner-approved origin/domain and secret rotation procedure.

## Investigation: first live result `401 invalid_signature` (2026-12-08)

**Findings (no secret or token values recorded here)**
1. **Env scope** — `VOTEL_MENU_SSO_SECRET` is set for production + preview on `gs-sso-diagnostic` (correct). It was edited and redeployed ~52 s later.
2. **Stale alias (probable cause of the first failure)** — the URL originally handed out,
   `gs-sso-diagnostic-clints-projects-2a091ff7.vercel.app`, had been manually pointed at the *placeholder-secret* build.
   The redeploy with the real secret was served on `gs-sso-diagnostic.vercel.app` (+ branch alias), not on that manual alias.
   **Use the canonical URL `https://gs-sso-diagnostic.vercel.app/auth/votel/direct-test`.**
   `GET /api/auth/votel/direct-verify` now returns deployment id, commit, env and non-secret config booleans so the live build can be confirmed without a token.
3. **Error classification** — the old verifier reported every non-algorithm error as `invalid_signature`. Reasons are now distinct:
   `invalid_signature` (every key candidate produced a pure HMAC mismatch), `verification_error` (a non-mismatch jose error), `secret_unusable` (no key could be derived), plus the earlier claim/binding reasons.
4. **Encodings** — pinned modes `utf8|hex|base64|base64url`; `auto` tries as-is / trimmed / word-prefix-stripped (`whsec_…`) × utf8/base64/base64url/hex, de-duplicated by bytes. Covered by unit tests.
5. **Transport integrity** — the iframe sends length + SHA-256(12) of the token exactly as received; the server compares with what arrived (`transport.intact`).
6. **Verbose mode** (`VOTEL_MENU_SSO_VERBOSE=true`, temporary) adds the secret's *shape only* (length, whitespace, charset, prefix) and unverified token shape (alg, kid present, claim names, exp−iat). Remove the variable when finished.

**Needed from Votel**: exact secret format/encoding (raw text vs base64/hex, any prefix), confirmation the secret belongs to this menu item and was not rotated, the token length + first 12 hex of SHA-256 as Votel sends it, the `aud` value, `item_id`/`tenant_id` semantics, and the role value list.

## Phase 1 final status (2026-12-08)
Live result on `dpl_4RKouXJD…` (commit `bcf3b3a`): `200`, `verified_signature:true` (secret encoding **utf8**, HS256, no `kid`), issuer / audience / item_binding / expiry / issued_at / impersonation / role all `pass`, `lifetime_s 300`, fresh `jti`, `transport.intact:true`, `sub==user_id`, `user_role: owner`, `verified_for_access:true`, **`access_granted:false`**.
Contract: `aud` = exact origin of the embedded Web Address; `iss` = `https://app.votel.ai`; `item_binding_source` is still `provisional_fingerprint` until `VOTEL_MENU_SSO_ITEM_ID` (full UUID from the Votel menu configuration) is set. Fingerprint pins are refused outside `GS_ENVIRONMENT=staging` and registry rows require an exact item id.
