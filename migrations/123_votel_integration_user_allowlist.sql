-- Optional per-integration allow-list of Votel user ids (non-empty => only these staff may use the integration).
alter table votel_integration add column if not exists allowed_user_ids text[] not null default '{}';
