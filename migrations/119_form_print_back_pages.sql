-- Pre-made pages (images under /public) printed after every printed submission of a form —
-- e.g. a state-required form that must go behind a medication form. Null/empty = none.
ALTER TABLE portal_form_definitions
  ADD COLUMN IF NOT EXISTS print_back_pages text[];
