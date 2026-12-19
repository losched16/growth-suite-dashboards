-- 125: Milestone 1 (STAGING). Additive only; nothing reads these tables unless a school opts in
-- (schools.settings.guardian_access_mode='strict') or the event endpoint flag is on.
--  * guardian_student_access  : explicit, default-deny guardian->student grants (strict mode)
--  * votel_event_endpoint / votel_event_inbox / votel_object_state : signed event intake read-model
--  * guardian_access_conversion_preview : DRY-RUN view turning today's implicit "no rows = all"
--    into the explicit rows a school would need. It inserts nothing.

create table if not exists guardian_student_access (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schools(id) on delete cascade,
  parent_id uuid not null references parents(id) on delete cascade,
  student_id uuid not null references students(id) on delete cascade,
  relationship text,
  status text not null default 'active' check (status in ('active','pending','revoked')),
  permissions text[] not null default array['view_student']
    check (permissions <@ array['view_student','submit_forms','view_medical','view_financial','pickup']),
  effective_from timestamptz,
  effective_to timestamptz,
  source text not null default 'manual',
  granted_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (parent_id, student_id)
);
create index if not exists guardian_student_access_school_parent_idx on guardian_student_access (school_id, parent_id);

create table if not exists votel_event_endpoint (
  school_id uuid primary key references schools(id) on delete cascade,
  secret_ref text not null check (secret_ref ~ '^VOTEL_EVENT_SECRET_[A-Z0-9_]{1,60}$'),
  previous_secret_ref text check (previous_secret_ref is null or previous_secret_ref ~ '^VOTEL_EVENT_SECRET_[A-Z0-9_]{1,60}$'),
  status text not null default 'disabled' check (status in ('active','disabled')),
  created_at timestamptz not null default now()
);

create table if not exists votel_event_inbox (
  school_id uuid not null references schools(id) on delete cascade,
  event_id text not null,
  object_type text, object_id text, op text, version_text text,
  status text not null default 'received' check (status in ('received','applied','stale','rejected')),
  attempts int not null default 0,
  last_error text,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  primary key (school_id, event_id)
);
create index if not exists votel_event_inbox_status_idx on votel_event_inbox (school_id, status, received_at);

create table if not exists votel_object_state (
  school_id uuid not null references schools(id) on delete cascade,
  object_type text not null check (object_type in ('student','application','enrollment','guardian_link')),
  object_id text not null,
  version_kind text not null check (version_kind in ('seq','ts')),
  version_num numeric not null,
  version_text text not null,
  status text not null default 'active' check (status in ('active','deactivated','missing')),
  data jsonb not null default '{}'::jsonb,
  last_event_id text,
  updated_at timestamptz not null default now(),
  primary key (school_id, object_type, object_id)
);

alter table guardian_student_access enable row level security;
alter table votel_event_endpoint enable row level security;
alter table votel_event_inbox enable row level security;
alter table votel_object_state enable row level security;

-- Dry-run: explicit rows equivalent to today's effective access in legacy mode.
-- (assigned rows => those students; a parent with no assignments => every student in the family)
create or replace view guardian_access_conversion_preview as
select p.school_id, p.id as parent_id, s.id as student_id, 'conversion_preview'::text as source
from parents p
join students s on s.family_id = p.family_id
where exists (select 1 from parent_student_assignments a where a.parent_id = p.id and a.student_id = s.id)
   or not exists (select 1 from parent_student_assignments a2 where a2.parent_id = p.id);
