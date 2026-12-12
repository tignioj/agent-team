-- The source belongs to a space and may be bound to several knowledge bases.
-- NULL means no authentication. An empty blob requires a new credential.
CREATE TABLE IF NOT EXISTS space_sources (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  kind TEXT NOT NULL CHECK (kind IN ('api','mcp')),
  url TEXT NOT NULL,
  token BLOB,
  allow_share INTEGER NOT NULL CHECK (allow_share IN (0,1)),
  ttl_minutes INTEGER NOT NULL CHECK (ttl_minutes BETWEEN 1 AND 10080),
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, space_id, name),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)
) STRICT;

CREATE TABLE IF NOT EXISTS data_connections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  share INTEGER NOT NULL CHECK (share IN (0, 1)),
  required INTEGER NOT NULL DEFAULT 1 CHECK(required IN (0,1)),
  policy_version INTEGER NOT NULL DEFAULT 1,
  synced_at INTEGER,
  syncing_until INTEGER,
  sync_id TEXT,
  expires_at INTEGER,
  disconnected INTEGER NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, resource_id, id),
  FOREIGN KEY (tenant_id, resource_id) REFERENCES resources(tenant_id, id)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS active_source ON data_connections(resource_id, source_key)
  WHERE disconnected = 0;
CREATE INDEX IF NOT EXISTS source_bindings ON data_connections(tenant_id, source_key)
  WHERE disconnected = 0;

-- Retain tombstones so an upstream removal closes historical snapshots too.
CREATE TABLE IF NOT EXISTS imported_documents (
  document_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  retired INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (tenant_id, resource_id, connection_id) REFERENCES data_connections(tenant_id, resource_id, id)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS active_import ON imported_documents(connection_id, source_hash)
  WHERE retired = 0;
CREATE INDEX IF NOT EXISTS imports_by_binding ON imported_documents(connection_id, document_id);

CREATE TABLE IF NOT EXISTS mcp_endpoints (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  shared_id TEXT,
  name TEXT NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, resource_id) REFERENCES resources(tenant_id, id),
  FOREIGN KEY (tenant_id, shared_id) REFERENCES hubs(tenant_id, id)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS mcp_audience ON mcp_endpoints(resource_id, ifnull(shared_id, ''));

CREATE TABLE IF NOT EXISTS mcp_tokens (
  digest TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  grant_id TEXT,
  can_search INTEGER NOT NULL CHECK (can_search IN (0,1)),
  can_read INTEGER NOT NULL CHECK (can_read IN (0,1)),
  expires_at INTEGER NOT NULL,
  UNIQUE (endpoint_id, user_id, space_id),
  FOREIGN KEY (tenant_id, endpoint_id) REFERENCES mcp_endpoints(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, space_id, user_id) REFERENCES members(tenant_id, space_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, grant_id) REFERENCES grants(tenant_id, id)
) STRICT;
CREATE TRIGGER IF NOT EXISTS disable_user_mcp AFTER UPDATE OF active ON users WHEN new.active=0
BEGIN DELETE FROM mcp_tokens WHERE user_id=new.id; END;
CREATE TRIGGER IF NOT EXISTS leave_hub_mcp AFTER UPDATE OF status ON participation WHEN new.status<>'active'
BEGIN
  DELETE FROM mcp_tokens WHERE space_id=new.space_id AND endpoint_id IN (
    SELECT id FROM mcp_endpoints WHERE shared_id=new.hub_id
  );
  DELETE FROM mcp_endpoints WHERE shared_id=new.hub_id AND resource_id IN (
    SELECT id FROM resources WHERE space_id=new.space_id
  );
END;

-- Manual-only connections have no schedule row. Rotating the schedule ID
-- invalidates an in-flight worker even when a plan is stopped and recreated.
CREATE TABLE IF NOT EXISTS source_schedules (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  connection_id TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL,
  minutes INTEGER NOT NULL CHECK (minutes BETWEEN 5 AND 10080),
  next_at INTEGER NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (tenant_id, resource_id, connection_id) REFERENCES data_connections(tenant_id, resource_id, id),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES users(tenant_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS source_due ON source_schedules(next_at);
CREATE TRIGGER IF NOT EXISTS source_owner_transfer AFTER UPDATE OF owner_id ON spaces WHEN old.owner_id <> new.owner_id
BEGIN DELETE FROM source_schedules WHERE resource_id IN (SELECT id FROM resources WHERE space_id = new.id); END;
CREATE TRIGGER IF NOT EXISTS source_disabled_user AFTER UPDATE OF active ON users WHEN new.active = 0
BEGIN DELETE FROM source_schedules WHERE owner_id = new.id; END;
CREATE TRIGGER IF NOT EXISTS source_disconnected AFTER UPDATE OF disconnected ON data_connections WHEN new.disconnected = 1
BEGIN DELETE FROM source_schedules WHERE connection_id = new.id; END;
CREATE TRIGGER IF NOT EXISTS source_deleted AFTER UPDATE OF deleted_at ON resources WHEN new.deleted_at IS NOT NULL
BEGIN DELETE FROM source_schedules WHERE resource_id = new.id; END;
CREATE TRIGGER IF NOT EXISTS remove_kb_services AFTER UPDATE OF deleted_at ON resources WHEN new.deleted_at IS NOT NULL
BEGIN
  DELETE FROM mcp_endpoints WHERE resource_id = new.id;
  UPDATE data_connections SET disconnected = 1, expires_at = 0 WHERE resource_id = new.id;
END;
