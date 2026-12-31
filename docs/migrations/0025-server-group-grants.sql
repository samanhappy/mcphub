ALTER TABLE servers
  ADD COLUMN IF NOT EXISTS "allowGroupGrants" boolean NOT NULL DEFAULT false;
