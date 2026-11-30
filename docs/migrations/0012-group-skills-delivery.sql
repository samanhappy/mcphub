-- Apply before upgrading a deployment with DB_SYNCHRONIZE=false.
-- A missing value retains the native Skills delivery mode.
ALTER TABLE groups ADD COLUMN IF NOT EXISTS "skillsDelivery" varchar(20);
