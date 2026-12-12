-- Required before upgrading deployments with DB_SYNCHRONIZE=false.
-- Adds the OAuth resource audience column on oauth_tokens.
ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS resource text;
