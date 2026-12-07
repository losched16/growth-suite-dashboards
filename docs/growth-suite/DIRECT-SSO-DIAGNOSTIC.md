# Direct Votel sidebar SSO — Phase 1 diagnostic

Isolated diagnostic project `gs-sso-diagnostic` (Vercel). It runs the same repo/branch with `DIAGNOSTIC_ONLY=true`: every route except `/auth/votel/direct-test` and `/api/auth/votel/direct-verify` is a 404, and its database role can read/write only two tables (`votel_menu_sso_seen_jti`, `votel_menu_sso_events`) — verified with `has_table_privilege` over every public table. It holds no school data, creates no session, grants no access. Vercel Authentication is off for THIS project only so the Votel iframe can load it; `gs-dashboards-staging` stays protected.

(Phase 1 doc placeholder — see the final report for URL, configuration and results.)
