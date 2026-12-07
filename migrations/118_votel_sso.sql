-- 118_votel_sso.sql
-- Votel native-app SSO bridge (staging-only, feature-flagged, disabled by default).
-- Identifiers are NEVER interchangeable: a Votel Web App identity (issuer + sub) is mapped to a Web App
-- company, which is mapped to ONE Growth Suite school; membership is an explicit, revocable grant.
BEGIN;

-- Trusted company -> school mapping (admin/operator managed; never derived from token claims alone).
CREATE TABLE IF NOT EXISTS votel_sso_company_schools (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer              text NOT NULL,
  company_id          text NOT NULL,          -- Votel Web App company id (NOT a subaccount id)
  votel_subaccount_id text,                   -- informational / used only to pre-select, never to authorize
  school_id           uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer, company_id, school_id)
);

-- Explicit staff grant: this app identity may act as <role> at <school>. Email is stored for display only.
CREATE TABLE IF NOT EXISTS votel_sso_memberships (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer     text NOT NULL,
  sub        text NOT NULL,
  school_id  uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  role       text NOT NULL DEFAULT 'staff' CHECK (role IN ('staff','admin')),
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  display_email text,
  granted_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (issuer, sub, school_id)
);

-- Replay protection: one row per accepted identity token (jti). Insert conflict => replay.
CREATE TABLE IF NOT EXISTS votel_sso_seen_jti (
  issuer     text NOT NULL,
  jti        text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (issuer, jti)
);

-- Single-use, short-lived handoff codes (stored hashed). kind = session | selection.
CREATE TABLE IF NOT EXISTS votel_sso_codes (
  code_hash    text PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('session','selection')),
  issuer       text NOT NULL,
  sub          text NOT NULL,
  school_id    uuid REFERENCES schools(id) ON DELETE CASCADE,   -- null for 'selection'
  allowed_school_ids uuid[] NOT NULL DEFAULT '{}',
  binding_hash text,                                             -- optional client binding (sha256)
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Audit + rate-limit store (no raw tokens, subs are hashed).
CREATE TABLE IF NOT EXISTS votel_sso_events (
  id         bigserial PRIMARY KEY,
  event      text NOT NULL,
  outcome    text NOT NULL,
  sub_hash   text,
  ip         text,
  detail     text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS votel_sso_events_ip_idx  ON votel_sso_events (ip, created_at);
CREATE INDEX IF NOT EXISTS votel_sso_events_sub_idx ON votel_sso_events (sub_hash, created_at);

COMMIT;
