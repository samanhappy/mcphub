-- Apply before upgrading PostgreSQL deployments with DB_SYNCHRONIZE=false.
ALTER TABLE activities ADD COLUMN IF NOT EXISTS owner_id uuid;
CREATE INDEX IF NOT EXISTS idx_activities_owner_timestamp ON activities (owner_id, timestamp);
