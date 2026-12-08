# Direct Votel sidebar SSO — contract, Phase 2 authorization, Phase 3 sessions, tenant test plan

Staging only. Fictional data only. No access is granted by any of this; `access_granted` stays `false` until Phase 2 is proven.

## 1. Phase 1 contract (established by a real launch, 2026-12-08)
| Item | Value / rule | Source of trust |
|---|---|---|
| Secret encoding | raw UTF-8 (pinned) | live verification + Votel implementation |
| Algorithm | HS256, no `kid` | observed; `alg` allowlist enforced |
| `iss` | exact `https://app.votel.ai` | config, matches parent origin |
| `aud` | exact **origin of the embedded Web Address** (scheme+host, no path, no trailing slash) → `https://gs-sso-diagnostic.vercel.app` | derived from OUR deployment origin; its SHA-256-12 (`ad0d21db126e`) equals the observed token value. Not copied from the token. Each embedded app (staging, production dashboards) has its own audience. |
| `item_id` | per menu item UUID | **provisional** fingerprint pin (`0e1804b9d8fb`) until the UUID is copied from the Votel menu-item configuration (`VOTEL_MENU_SSO_ITEM_ID`, which then takes precedence) |
| `user_role` | allowlist `owner` only | initial test; other values/semantics unverified. `owner` ≠ access to any school |
| lifetime | 300 s, `jti` unique | enforced; replay store (atomic) |
Verbose diagnostics are off. The item-id UUID cannot be recovered from a hash; it must come from Votel's menu configuration.

## 2. Phase 2 — authorization model (design; not enabled)
A valid signature proves only: *Votel says user U (role R) launched menu item I for tenant T.* Access is derived from local, server-side data:

```
verified: tenant_id, user_id, user_role, item_id, aud   (never email, tenant_name, parent_tenant_id)
        |
votel_tenant_school   (tenant_id PK -> school_id, status, mapped_by, verified_at)      explicit, admin-created
votel_staff_identity  (user_id -> staff_member_id, status, linked_by, linked_at)        explicit link, not email match
school_staff          (school_id, staff_member_id, local_role, permissions[], status)  existing local membership
```
Decision (all must hold, else deny with a generic error + audit row):
1. Token passes every Phase 1 binding and replay checks.
2. `tenant_id` maps to exactly one **active** school.
3. `user_id` is linked to an active local staff member.
4. That staff member has an **active** `school_staff` row for **that** school; permissions come from the local row. Votel `user_role` is only an additional ceiling (e.g. role must be in the supported set), never a grant. `owner` does not mean all schools or all permissions.
5. `parent_tenant_id` is informational (agency context) and never selects a school.
6. The school is always taken from the verified `tenant_id`, never from a URL/query parameter.

**Provisioning at scale (hundreds of schools):** (a) agency-level group: a `staff_group` (e.g. "Agency support") granted a permission set on a *school set* (explicit list or tag), resolved at request time so adding a school adds access for the group without per-school edits; (b) tenant→school mapping imported once from the Votel sub-account list (reviewed, then activated); (c) just-in-time *link request*: first launch by an unlinked `user_id` creates a pending link visible to an admin — it grants nothing until approved; (d) school-local roles remain per school for school staff.
**Revocation:** deactivating a link/membership/mapping takes effect on the next request because the session re-checks membership live (existing `via==='votel'` live-revocation hook in `lib/auth/school.ts`); no waiting for token expiry. Bulk revoke: deactivate the group or the `votel_staff_identity` row. All changes audited.

## 3. Phase 3 — embedded session design (not enabled)
Exchange: iframe posts the Votel token to `POST /api/auth/votel/session` (Bearer, same-origin, exact parent-origin/window checks already proven) → server verifies (Phase 1), authorizes (Phase 2) → sets a **partitioned** (`CHIPS`), `HttpOnly`, `Secure`, `SameSite=None` cookie holding an opaque session id (not the Votel token). Session row binds `{school_id, staff_member_id, tenant_id, user_id, item_id}`, absolute TTL ≤ 8 h, idle TTL 30 min; every request re-validates membership + tenant mapping live. A new launch (fresh `jti`) refreshes/replaces the session; the token is never stored. If cookies are blocked, fall back to the standalone staff login (existing magic link), never to an unauthenticated mode.

Test plan (to run with fictional schools once Phase 2 is built; each asserted in automated tests where server-side, manual where browser-specific):
| Area | Check |
|---|---|
| Expiry | idle/absolute expiry returns 401 and the iframe re-requests a fresh token (`request` postMessage) |
| Revocation | deactivate membership/link/mapping → next request denied without relaunch |
| Cross-school | session for school A denied on school B routes/APIs and on a forged `school` parameter |
| Relaunch | repeated launches create no duplicate sessions; replayed `jti` rejected |
| Tabs | two tabs, same school: both valid; launch for another tenant in tab 2 does not change tab 1's school |
| 3rd-party cookies | Chrome/Edge partitioned cookie works; Safari/Firefox ITP cases verified; failure falls back to staff login |
| Desktop/mobile | Votel desktop sidebar and mobile app webview launch + keyboard/viewport (embed layout) |
Gate: nothing here is enabled until Phase 1 bindings (item UUID) and Phase 2 data model + tests pass.

## 4. Tenant-context test (needs a human in Votel; no paid resources)
Using two fictional sub-accounts (A, B) and one staff user with access to both, if available. If no second sub-account exists, **ask for authorization** before creating one (it may carry cost).
1. Launch the SSO Direct Test item from A, then B. Record the report from each (the diagnostic shows fingerprints only). Expect `tenant_id` fingerprint to differ; `user_id` to be identical.
2. Compare `item_id` fingerprint in A vs B: identical ⇒ inherited template shares an item id (then the item id can't identify the school; `tenant_id` must). Different ⇒ per-tenant items; the allowlist needs a set.
3. Signing secret: if B's launch verifies with the same secret, secrets are shared across inherited menus; if `invalid_signature` (with `transport.intact:true`), secrets are distinct per tenant/item ⇒ production needs a per-tenant secret store keyed by verified-unverified `item_id` (look up by unverified `item_id`, then verify).
4. Click the item repeatedly: every launch must show a fresh `jti` (`jti: fresh`; a replay is rejected).
5. `owner` vs other roles: record each `user_role` value seen before adding it to the allowlist.
