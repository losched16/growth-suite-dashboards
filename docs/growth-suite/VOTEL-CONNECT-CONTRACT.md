# Growth Suite Connect ⇄ Growth Suite Dashboards — integration contract (staging)

Status: **implemented, disabled by default** (`VOTEL_SSO_ENABLED` unset on staging). Staging only; the bridge refuses to run when `VERCEL_ENV=production`.
Nothing here has been exercised with a real Votel-issued token yet; the live JWKS was fetched and a forged ES256 token was rejected against it (see "What is verified").

## Trusted configuration (server env on the staging dashboards project — never client-supplied)

| Env | Value |
|---|---|
| `VOTEL_SSO_ISSUER` | `https://app.votel.ai/api/app-backend/cjqj4Xv6a_-qMraFGEWSnA` (set) |
| `VOTEL_SSO_AUDIENCE` | `app:cjqj4Xv6a_-qMraFGEWSnA` (set) |
| `VOTEL_SSO_JWKS_URL` | `…/cjqj4Xv6a_-qMraFGEWSnA/.well-known/jwks.json` (set; must be https and under the issuer) |
| `VOTEL_SSO_APP_ID` | `cjqj4Xv6a_-qMraFGEWSnA` (set) |
| `VOTEL_SSO_ALLOWED_ORIGINS` | `https://app-growth-suite-connect-12072159-b4f707a6.b-cdn.net` (set on staging; the published Connect origin. Exact origin, no wildcards. Treat as a **staging test origin only** — production needs the final stable origin, ideally a Growth Suite domain) |
| `GROWTH_SUITE_FRAME_ANCESTORS` | same origin (+ the earlier fictional test host) (set) |
| `VOTEL_SSO_ALLOW_SERVER_TO_SERVER` | `true` only if the exchange is called from the app's backend (no `Origin` header) |
| `VOTEL_SSO_COOKIE_MODE` | `none-partitioned` (set on staging for the cross-site iframe test; default `lax`) |
| `VOTEL_SSO_ENABLED` | `true` to switch the bridge on — **intentionally NOT set.** Enable only after (a) Votel resolves the `company_members` backend-client configuration warning and (b) the company/sub mappings below are seeded and verified |

Any missing/invalid value ⇒ the endpoint answers `503 {"error":"sso_unavailable"}` (fail closed); disabled ⇒ `404`.

## 1. Exchange endpoint

`POST https://gs-dashboards-staging-git-claud-9a3e26-clints-projects-2a091ff7.vercel.app/api/auth/votel/exchange`

```
Authorization: Bearer <identity token from backend.auth.identityToken()>
Content-Type: application/json
(server-to-server only, while the staging URL is Vercel-protected) x-vercel-protection-bypass: <secret held server-side by the app; never sent to a browser>

{ "binding": "<value received in gsd:ready>", "school_hint": "<optional Votel subaccount id; unverified, only pre-selects>" }
```
The token is read from the `Authorization` header (body `token` accepted as fallback). Never put it in a URL.

Success, one authorized school (HTTP 200): `{ "status":"ok", "code":"<single-use, 60 s>", "expires_in":60 }`
Success, several authorized schools (200): `{ "status":"select_school", "code":"…", "expires_in":60, "schools":[{"id":"<uuid>","name":"Maple Test School"}], "preselected":"<uuid|null>" }`

Errors (`{ "error": "<code>" }`, always `Cache-Control: no-store`):

| HTTP | error | meaning |
|---|---|---|
| 401 | `invalid_token` | bad signature/issuer/audience/expiry/claims, replayed `jti` (deliberately indistinguishable) |
| 403 | `forbidden_origin` | `Origin` not in `VOTEL_SSO_ALLOWED_ORIGINS` (or absent and server-to-server not enabled) |
| 403 | `no_school_access` | valid identity, no explicit local membership (no school data returned) |
| 415 | `unsupported_media_type` | not `application/json` |
| 429 | `rate_limited` | per-IP 30 / per-identity 20 per 10 min; `Retry-After` set |
| 503 | `sso_unavailable` | misconfigured or JWKS unreachable (`Retry-After: 5`); no session is created |
| 404 | – | bridge disabled |

CORS: preflight and responses echo only an exact allowed origin; no credentials, no wildcard.

## 2. Secure session handoff sequence

1. Parent (Growth Suite Connect page) embeds `https://<dashboards-staging-host>/auth/votel/connect` in an iframe (see §4).
2. Iframe → parent `postMessage` **`gsd:ready`**.
3. Parent obtains a fresh identity token and calls the exchange (Bearer header, `binding` from step 2). Token is never placed in the iframe URL or passed to the iframe.
4. Parent → iframe `postMessage` **`gsd:handoff`** with the exchange response (`status`, `code`, optional `schools`).
5. Iframe validates `event.source === window.parent` and `event.origin ∈ allowed origins`, then (if `select_school`) shows the school picker, then `POST /api/auth/votel/redeem` (same-origin) `{code, binding, school_id?, next?}`.
6. Server: single-use code + binding check, **membership re-checked**, sets the HttpOnly `gsd_school_session` cookie (15 min), returns `{status:"ok", redirect:"/school/<loc>…?chrome=embed", school_name, expires_in}`.
7. Iframe → parent **`gsd:authenticated`**, then navigates to `redirect`.
8. Expiry/revocation: every request re-checks the local membership. When the cookie expires or is revoked the embedded layout redirects to `/auth/votel/connect?reason=reauth`; the iframe sends **`gsd:ready` `{reason:"reauth"}`** and the parent repeats steps 3–4 with a **new** identity token.

### postMessage events (v1)
| Direction | `type` | payload |
|---|---|---|
| iframe → parent | `gsd:ready` | `{version:1, binding:string, reason:"initial"\|"reauth"}` (re-sent every 2 s up to 15×) |
| parent → iframe | `gsd:handoff` | `{status:"ok"\|"select_school", code:string, schools?:[{id,name}], preselected?:string\|null}` |
| iframe → parent | `gsd:authenticated` | `{schoolName:string\|null, expiresIn:number\|null}` |
| iframe → parent | `gsd:error` | `{error:string}` |
The iframe posts only to the configured exact origins and accepts messages only from `window.parent` with an exact allowed origin. The parent must likewise check `event.origin === "https://<dashboards-staging-host origin>"` and `event.source === iframe.contentWindow`.

## 3. Authorization data we need from the native app (not invented)

Seeding is via `docs/growth-suite/votel-sso-seed.sql` (operator-run, staging). Required values:
- `company_id` for **Maple Test School** and **Oak Test School** (the exact strings that appear in the token's `company_ids`).
- `sub` for each of the three fictional users (single-school, multi-school, no-school), exactly as in the token.
- Optionally the Votel **subaccount id** for each school (used only to pre-select; never to authorize).
- (Received) Growth Suite Connect origin: `https://app-growth-suite-connect-12072159-b4f707a6.b-cdn.net`.
Each Votel company maps to our existing fictional schools (`LOC-MAPLE` Maple Grove, `LOC-HARBOR` Harbor Light) by explicit rows: `votel_sso_company_schools` (company→school) and `votel_sso_memberships` (sub→school, role `staff` unless an administrator is deliberately granted `admin`). The `no-school` user gets no rows and must receive `403 no_school_access`.

## 4. Embedded iframe URL
`https://gs-dashboards-staging-git-claud-9a3e26-clints-projects-2a091ff7.vercel.app/auth/votel/connect?next=/school/LOC-MAPLE/staff-directory`
`next` is optional, must be a path under the authorized school, and is validated server-side; after sign-in the iframe lands on `/school/<loc>/…?chrome=embed`.

### Vercel Deployment Protection (important)
The staging alias is protected with Vercel Authentication. A browser iframe without a Vercel session is blocked before our code runs, and the browser cannot use a bypass secret safely. Options (none applied; needs a decision):
1. **Server-to-server exchange** works today with the automation bypass header held only in Votel's backend (never shipped to a browser).
2. For the **iframe page**, use an *unprotected* staging host: a dedicated staging custom domain in Deployment Protection Exceptions, or the staging project's production domain under Standard Protection. Do **not** disable protection project-wide; the sensitive surfaces stay behind SSO (strict staff auth + membership).
3. Same-site custom domain (e.g. `dashboards.<growth-suite-domain>`): avoids third-party-cookie blocking; recommended for production.

## 5. Test script (single-school, multi-school, unauthorized)
1. Seed mappings (§3), set `VOTEL_SSO_ALLOWED_ORIGINS` + `GROWTH_SUITE_FRAME_ANCESTORS` + `VOTEL_SSO_COOKIE_MODE=none-partitioned`, set `VOTEL_SSO_ENABLED=true`.
2. Single-school user: embed iframe → expect `gsd:ready` → handoff `ok` → `gsd:authenticated {schoolName:"Maple…"}` → Maple dashboard renders, no sign-in screen.
3. Multi-school user: handoff returns `select_school` with only mapped schools → pick → correct school only; attempt to open the other school's URL without selecting → sign-in/denied.
4. No-school user: exchange `403 no_school_access`, iframe shows "not set up for a school", no school data, no codes issued.
5. Replay: send the same token twice → second `401`. Reuse a handoff code → `401`.
6. Revoke a membership (`status='revoked'`) → next dashboard request in the iframe re-auths and is denied within one request.
7. Expiry: wait for the 15-min session → iframe re-handshakes (`gsd:ready reason=reauth`) with a new token.

## 6. Example for Votel's AI assistant (parent page, abbreviated)
```js
// Parent page origin must be https://app-growth-suite-connect-12072159-b4f707a6.b-cdn.net (configured on our side)
const DASH = 'https://gs-dashboards-staging-git-claud-9a3e26-clints-projects-2a091ff7.vercel.app';
const frame = document.getElementById('gs-dash');            // <iframe src=`${DASH}/auth/votel/connect?next=/school/LOC-MAPLE`>
window.addEventListener('message', async (ev) => {
  if (ev.origin !== DASH || ev.source !== frame.contentWindow) return;   // exact origin + exact window
  if (ev.data?.type !== 'gsd:ready') return;                              // also fired with reason:'reauth'
  const token = await backend.auth.identityToken();                       // fresh every time; never put in a URL / storage
  const r = await fetch(`${DASH}/api/auth/votel/exchange`, {              // or call from a server function
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ binding: ev.data.binding }),
  });
  const body = await r.json();
  frame.contentWindow.postMessage({ type: 'gsd:handoff', ...body }, DASH);
});
```
Server-function variant: call the same endpoint from the backend and add `x-vercel-protection-bypass` there only.

## What is verified vs not
Verified: live JWKS responds 200 with `kid cjqj4Xv6a_-qMraFGEWSnA-v1`, ES256/P-256; our verifier fetched it and rejected a forged token and an unknown `kid`. 33 security tests (local keys): valid, bad signature, wrong issuer/audience, expired, alg confusion, replay (incl. concurrent), missing/cross-school/revoked/multiple memberships, email-takeover attempt, no privilege elevation from claims, JWKS outage, untrusted origin, CSRF, rate limits, code single-use/binding/expiry, next-path confinement.
Not verified (needs the native app): a real Votel-issued token end-to-end; iframe/third-party-cookie behaviour; sidebar-launched SSO.
