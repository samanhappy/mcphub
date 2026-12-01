ALTER TABLE users
  ADD COLUMN IF NOT EXISTS allow_stdio_install boolean NOT NULL DEFAULT false;
