ALTER TABLE users
  ADD COLUMN IF NOT EXISTS allow_stdio_install boolean NOT NULL DEFAULT false;

ALTER TABLE servers
  ADD COLUMN IF NOT EXISTS requires_stdio_owner_grant boolean NOT NULL DEFAULT false;
