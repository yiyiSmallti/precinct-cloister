-- A delegated invite gets a usable code only when its creator claims it in the board browser.
ALTER TABLE org_invites
  ADD COLUMN directory_managed boolean NOT NULL DEFAULT false,
  ADD COLUMN directory_claimed_at timestamptz,
  ADD CHECK (directory_claimed_at IS NULL OR directory_managed);

CREATE INDEX org_invites_directory_creator ON org_invites(created_by, created_at DESC, invite_id DESC)
  WHERE directory_managed;
