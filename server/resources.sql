CREATE TABLE IF NOT EXISTS resources (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('kb', 'agent', 'file', 'app')),
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, space_id, id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)
) STRICT;

CREATE TABLE IF NOT EXISTS resource_versions (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  content TEXT NOT NULL,
  digest TEXT NOT NULL,
  author_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, resource_id, version),
  FOREIGN KEY (tenant_id, resource_id) REFERENCES resources(tenant_id, id),
  FOREIGN KEY (tenant_id, author_id) REFERENCES users(tenant_id, id)
) STRICT;

CREATE TABLE IF NOT EXISTS resource_acl (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  access TEXT NOT NULL CHECK (access IN ('inherit', 'none', 'read', 'write')),
  can_download INTEGER NOT NULL CHECK (can_download IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, resource_id, user_id),
  FOREIGN KEY (tenant_id, space_id, resource_id) REFERENCES resources(tenant_id, space_id, id),
  FOREIGN KEY (tenant_id, space_id, user_id) REFERENCES members(tenant_id, space_id, user_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  shared_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  resource_version INTEGER NOT NULL,
  target_space_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('all', 'owner', 'admin', 'editor', 'viewer')),
  access TEXT NOT NULL CHECK (access IN ('read', 'write')),
  can_download INTEGER NOT NULL CHECK (can_download IN (0, 1)),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, shared_id) REFERENCES hubs(tenant_id, id),
  FOREIGN KEY (tenant_id, shared_id, target_space_id) REFERENCES participation(tenant_id, hub_id, space_id),
  FOREIGN KEY (tenant_id, resource_id, resource_version) REFERENCES resource_versions(tenant_id, resource_id, version)
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS grant_audience
  ON grants(tenant_id, resource_id, shared_id, ifnull(target_space_id, ''), role) WHERE active = 1;

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  base_version INTEGER NOT NULL,
  content TEXT NOT NULL,
  author_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  shared_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id, author_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, shared_id, space_id) REFERENCES participation(tenant_id, hub_id, space_id),
  FOREIGN KEY (tenant_id, resource_id, base_version) REFERENCES resource_versions(tenant_id, resource_id, version),
  FOREIGN KEY (tenant_id, grant_id) REFERENCES grants(tenant_id, id)
) STRICT;

CREATE INDEX IF NOT EXISTS pending_drafts ON drafts(tenant_id, resource_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS exports (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  resource_version INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  shared_id TEXT,
  grant_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'ready', 'cancelled')),
  content TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id),
  FOREIGN KEY (tenant_id, shared_id, space_id) REFERENCES participation(tenant_id, hub_id, space_id),
  FOREIGN KEY (tenant_id, resource_id, resource_version) REFERENCES resource_versions(tenant_id, resource_id, version),
  FOREIGN KEY (tenant_id, grant_id) REFERENCES grants(tenant_id, id)
) STRICT;

CREATE INDEX IF NOT EXISTS queued_exports ON exports(created_at) WHERE status = 'queued';
