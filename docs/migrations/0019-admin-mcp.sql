-- Required before upgrading deployments with DB_SYNCHRONIZE=false.
-- Adds the admin MCP endpoint settings column on system_config (#1748, ADR 0007).
ALTER TABLE system_config ADD COLUMN IF NOT EXISTS "adminMcp" text;
