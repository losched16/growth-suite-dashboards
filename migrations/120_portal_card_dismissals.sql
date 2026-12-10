-- A family dismissing a persistent portal home card (e.g. the FACTS tuition-setup card).
-- Family-wide (one parent dismissing hides it for the household); restoring deletes the row.
CREATE TABLE IF NOT EXISTS portal_card_dismissals (
  school_id    uuid NOT NULL,
  family_id    uuid NOT NULL,
  card_key     text NOT NULL,
  parent_id    uuid,
  dismissed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (family_id, card_key)
);
