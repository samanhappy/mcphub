-- Required before upgrading deployments with DB_SYNCHRONIZE=false.
ALTER TABLE servers ADD COLUMN IF NOT EXISTS "visibleValues" text;
