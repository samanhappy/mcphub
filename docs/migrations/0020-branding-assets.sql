-- Custom branding assets (logo and favicon) stored in PostgreSQL mode.
CREATE TABLE IF NOT EXISTS branding_assets (
  kind VARCHAR(32) PRIMARY KEY,
  mime_type VARCHAR(64) NOT NULL,
  sha256 VARCHAR(64) NOT NULL,
  size_bytes INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  data BYTEA NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
