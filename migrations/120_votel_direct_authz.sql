-- Direct Votel sidebar SSO: multi-school registry, tenant-scoped staff cache, explicit local feature grants, sessions.
-- STAGING ONLY. Not applied by CI. Nothing here grants access by itself: the application denies by default and
-- the feature flag VOTEL_DIRECT_SSO_AUTHZ_ENABLED is off. NO plaintext secrets are stored anywhere in these tables.

create table if not exists votel_integration (
  id               uuid primary key default gen_random_uuid(),
  votel_tenant_id  text not null,
  school_id        text not null,
  menu_item_id     text not null check (length(menu_item_id) > 0),   -- exact trusted UUID; fingerprint pins are NOT allowed here
  issuer           text not null,
  audience         text not null check (audience ~ '^https://[^/]+$'),-- exact origin, no path / trailing slash
  api_credential_ref text,                                           -- reference into the secret store, never a key
  allowed_roles    text[] not null default '{}',
  allowed_features text[] not null default '{}',
  status           text not null default 'disabled' check (status in ('active','disabled')),
  environment      text not null default 'staging' check (environment in ('staging','production')),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (votel_tenant_id, menu_item_id)
);
create index if not exists votel_integration_item_idx on votel_integration (menu_item_id) where status = 'active';

create table if not exists votel_integration_secret (
  id              uuid primary key default gen_random_uuid(),
  integration_id  uuid not null references votel_integration(id) on delete cascade,
  version         int  not null,
  secret_ref      text not null,                                     -- secret-store reference (e.g. env var name / vault path)
  secret_fp       text not null,                                     -- sha256-12 fingerprint for rotation audit only
  encoding        text not null default 'utf8' check (encoding = 'utf8'),
  state           text not null check (state in ('next','active','retiring','revoked')),
  not_before      timestamptz,
  not_after       timestamptz,
  rotated_at      timestamptz,
  created_at      timestamptz not null default now(),
  unique (integration_id, version)
);

create table if not exists votel_tenant_school (
  votel_tenant_id text primary key,
  school_id       text not null,
  status          text not null default 'pending' check (status in ('pending','active','suspended')),
  mapped_by       text not null,
  mapped_at       timestamptz not null default now()
);

-- Cache of Votel-reported staff status (tenant-scoped identity). Written ONLY from Votel (live / webhook / reconcile).
-- Auto-provisioning is disabled: rows are never created from an email or from a token alone.
create table if not exists votel_staff_identity (
  votel_tenant_id text not null,
  votel_user_id   text not null,
  status          text not null,
  role_key        text,
  source          text not null check (source in ('live','webhook','reconcile')),
  checked_at      timestamptz not null default now(),
  primary key (votel_tenant_id, votel_user_id)
);

-- Explicit local grants for custom school-management features Votel cannot represent.
create table if not exists votel_local_feature_grant (
  votel_tenant_id text not null,
  votel_user_id   text not null,
  school_id       text not null,
  feature         text not null,
  granted_by      text not null,
  granted_at      timestamptz not null default now(),
  revoked_at      timestamptz,
  primary key (votel_tenant_id, votel_user_id, school_id, feature)
);

create table if not exists votel_direct_session (
  id_hash         text primary key,                                  -- sha256 of the opaque cookie value; the value itself is never stored
  votel_tenant_id text not null,
  votel_user_id   text not null,
  school_id       text not null,
  integration_id  uuid not null,
  capabilities    text[] not null,
  created_at      timestamptz not null default now(),
  last_seen_at    timestamptz not null default now(),
  last_recheck_at timestamptz not null default now(),
  absolute_expires_at timestamptz not null,
  revoked_at      timestamptz,
  revoke_reason   text
);
create index if not exists votel_direct_session_user_idx on votel_direct_session (votel_tenant_id, votel_user_id) where revoked_at is null;

create table if not exists votel_authz_audit (
  id              bigserial primary key,
  at              timestamptz not null default now(),
  tenant_fp       text, user_fp text, school_id text,
  decision        text not null, reason text not null, snapshot_age_s int, sensitive boolean not null default false
);

-- Applied to staging with RLS enabled; the application connects with the table-owner role, anon/authenticated roles get nothing.
alter table votel_integration enable row level security;
alter table votel_integration_secret enable row level security;
alter table votel_tenant_school enable row level security;
alter table votel_staff_identity enable row level security;
alter table votel_local_feature_grant enable row level security;
alter table votel_direct_session enable row level security;
alter table votel_authz_audit enable row level security;
