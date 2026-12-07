-- 119: tables for the direct Votel menu-SSO diagnostic (replay + rate-limit only; no school data).
BEGIN;
CREATE TABLE IF NOT EXISTS votel_menu_sso_seen_jti (issuer text NOT NULL, jti text NOT NULL, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (issuer, jti));
CREATE TABLE IF NOT EXISTS votel_menu_sso_events (id bigserial PRIMARY KEY, outcome text NOT NULL, sub_hash text, ip text, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS votel_menu_sso_events_ip_idx ON votel_menu_sso_events (ip, created_at);
CREATE INDEX IF NOT EXISTS votel_menu_sso_events_sub_idx ON votel_menu_sso_events (sub_hash, created_at);
-- Isolated diagnostic role (create separately with a generated password; grants limited to these two tables):
--   CREATE ROLE sso_diag LOGIN PASSWORD '<generated>'; GRANT SELECT, INSERT ON votel_menu_sso_seen_jti, votel_menu_sso_events TO sso_diag;
--   GRANT USAGE ON SEQUENCE votel_menu_sso_events_id_seq TO sso_diag;
COMMIT;
