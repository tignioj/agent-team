-- Staged containers are unreachable until their health check and the final
-- authorization succeed. Retired containers still count toward the quota.
CREATE TABLE IF NOT EXISTS app_deployments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('staged', 'active', 'retired')),
  image TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id, space_id, resource_id) REFERENCES resources(tenant_id, space_id, id),
  FOREIGN KEY (tenant_id, resource_id, version) REFERENCES resource_versions(tenant_id, resource_id, version)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS app_active ON app_deployments(resource_id) WHERE state = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS app_stage ON app_deployments(space_id) WHERE state = 'staged';
