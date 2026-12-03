-- Optional text a school wants printed on its own page after every printed submission of a
-- form (e.g. legal-requirement language for the back of a medication form). Null = none.
ALTER TABLE portal_form_definitions
  ADD COLUMN IF NOT EXISTS print_back_page text;
