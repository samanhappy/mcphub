-- Apply before upgrading with DB_SYNCHRONIZE=false. NULL retains legacy publication.
ALTER TABLE builtin_prompts ADD COLUMN IF NOT EXISTS "groupIds" jsonb;
ALTER TABLE builtin_resources ADD COLUMN IF NOT EXISTS "groupIds" jsonb;
