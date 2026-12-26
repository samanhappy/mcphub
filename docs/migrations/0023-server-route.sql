-- Required before upgrading deployments with DB_SYNCHRONIZE=false.
-- Adds the route server configuration column on servers (#1961).
ALTER TABLE servers ADD COLUMN IF NOT EXISTS route text;
