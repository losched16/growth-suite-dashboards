# Direct Votel sidebar SSO — staging wiring, hosted test results, and how to test from the Votel sidebar

Staging only (`GS_ENVIRONMENT=staging`, flag `VOTEL_DIRECT_SSO_ENABLED=true` on `gs-dashboards-staging` previews). Fictional data. No production, DNS, GHL or merge changes. The isolated `gs-sso-diagnostic` deployment never touches school data (its `DIAGNOSTIC_ONLY` lockdown 404s every other path; its DB role sees only the two diagnostic tables).

## What is wired
`/auth/votel/launch` (asks the exact Votel parent window for its token) → `POST /api/auth/votel/session` → registry candidate selection (unverified `item_id`/`aud` only pick candidates) → signature verify per candidate secret → verified tenant/item/audience bind to ONE registry row → Phase 1 checks (issuer, expiry, lifetime, impersonation, exact binding, atomic `jti` replay, rate limits) → tenant→school mapping must be `active` → **live** Votel `GET /users` + `GET /roles` with the school's own API credential (status must be exactly `active`, role must equal the token role and be allowed) → feature capabilities (Votel permissions from the role, or an explicit local grant; owner has no role permission map so gets only local grants) → opaque server-side session (cookie `gsd_school_session` JWT carries only an opaque id; `HttpOnly; Secure; SameSite=None; Partitioned`).
Every `verifySchoolSession` (proxy, layout, API handlers) validates the server-side session: revoked / idle (30 min) / absolute (8 h) / cross-school, and re-checks Votel membership every 5 min; sensitive actions force a fresh live check. Parent Portal Forms: page needs `school.forms.view`; every mutating action needs `school.forms.publish` with a live check. Unauthenticated embedded requests are redirected to the launcher. Other session types (magic link, operator, Connect bridge) are unchanged.

## Staging data (dedicated staging DB `growth-suite-staging`)
Migrations 120–122 applied (121/122 = least-privilege grants for the app role `gs_app`, which can only read registry/mappings/grants and write sessions/cache/audit). Tables: `votel_integration`, `votel_integration_secret` (secret *references* only), `votel_tenant_school`, `votel_staff_identity`, `votel_local_feature_grant`, `votel_direct_session` (hash of the session id only), `votel_authz_audit` (fingerprints only).
The sandbox Votel tenant `30e29ef3…` (fingerprint `af96ea7b41c7`, same tenant as the API credential) is mapped to the fictional Maple school. The first test integration (`test-menu-item-maple-0001`, throwaway secret in `VOTEL_SSO_SECRET_MAPLE_TEST`) is now **disabled and its secret revoked**.

## Hosted automated tests (against the staging branch alias; temporary protection-bypass secret, now revoked)
Token/session (17/17): valid → 200 + correct cookie flags; replay rejected; wrong secret, unknown tenant, unknown item, wrong audience, viewer role, role not matching Votel, staff id absent from Votel, impersonation, expired, `alg:none`, forged parent origin, missing token, cross-origin POST all denied; response body leaks nothing.
Pages (7/7): own school Forms page served to the SSO session; cross-school (Harbor) not served; no cookie → redirect to the launcher; forged cookie rejected; `/admin` still operator-only; launcher renders with `frame-ancestors` containing `https://app.votel.ai`.
Lifecycle (all passed): tenant mapping suspended → session denied at next recheck and revoked (`recheck_denied`); local grant revoked → existing session denied and a new launch denied (`no_capabilities`); idle expiry; absolute expiry; logout revokes server-side; session cap (5) holds with repeated launches. Capabilities for the owner were exactly `school.forms.view` (owner is not unrestricted).
Unit/security suite: 79 passing; `lib/votel`: 19 passing.

## Not done / not verified
* Hosted form-version-change test and the final enrollment-tracker re-screenshot (need a session with `school.forms.publish` or the staff magic-link flow; not run here).
* Real Votel sidebar launch against staging (needs a menu item whose Web Address is the staging URL — see below).
* Browser-level third-party-cookie behaviour (Safari/Firefox), desktop vs mobile launch, multi-tab in real browsers.
* Server-action-level denial of publish for a view-only session is covered by unit tests and code review, not by a hosted call.
* Agency-level credentials, webhooks, reconcile jobs, automatic provisioning: not built (disabled by design).

## Path to testing the school dashboard from the Votel sidebar
1. In Votel create a new sidebar menu item (Custom Web Address, Single sign-on on) pointing to `https://<stable staging URL>/auth/votel/launch?next=/school/LOC-MAPLE/votel-forms%3Fchrome%3Dembed`. Note its **menu item UUID**, **signing secret**, and the exact origin of the URL (the `aud`).
2. Add the secret to the staging project as a sensitive env var named `VOTEL_SSO_SECRET_<NAME>` (I can do this if you share it through the environment, never in chat) and ask me to add a `votel_integration` row (tenant `30e29ef3…`, school Maple, that UUID/audience, `api_credential_ref=VOTEL_API_KEY`) and a `votel_integration_secret` row pointing at that variable.
3. Add the user's Votel staff id to `votel_local_feature_grant` for `school.forms.view` (owner needs this; an `admin`/custom role gets it from its Votel permissions) and set the integration's `allowed_roles` accordingly.
4. Launch from the sidebar. Expected: the Parent Portal Forms page in the embedded layout. Staff removed/deactivated in Votel lose access within 5 minutes (or immediately for sensitive actions).

## gs-forms-staging (isolated Votel-iframe host)

- Vercel project `gs-forms-staging` (protection off on this project only). Deployed as a **preview** of branch
  `claude/zen-archimedes-uy1uw4` because the staging guard refuses `VERCEL_ENV=production`.
- Stable menu URL: `https://gs-forms-staging-git-claude-zen-1fd0ff-clints-projects-2a091ff7.vercel.app/auth/votel/launch?next=/school/LOC-MAPLE/votel-forms%3Fchrome%3Dembed`
- Expected JWT `aud` = the origin above (scheme+host, no path).
- DB role `gs_forms_app` (migration 124, least privilege, password set out-of-band). Writes to Votel contacts disabled (`VOTEL_WRITES_ENABLED=false`).
- FORMS_ONLY mode: everything except launcher, session API, forms page for LOC-MAPLE and `/_next` returns 404.
- Integration rows are NOT created until the menu item UUID and `VOTEL_SSO_SECRET_MAPLE_FORMS` exist.
- Hosted unauthenticated probes (no session / forged cookie / forged or alg=none bearer / wrong origin / unrelated routes) all rejected.
