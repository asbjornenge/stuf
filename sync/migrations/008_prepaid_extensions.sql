-- A prepaid token can extend an existing prepaid space instead of opening its
-- own. The token's row is then used up and points to the space it extended.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS extended_space_id UUID REFERENCES spaces(id);
