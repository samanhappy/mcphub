-- Required before upgrading deployments with DB_SYNCHRONIZE=false.
-- Adds the GraphQL server configuration column on servers (#1663).
ALTER TABLE servers ADD COLUMN IF NOT EXISTS graphql text;
