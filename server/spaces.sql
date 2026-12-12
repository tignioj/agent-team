CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL COLLATE NOCASE,
  owner_id TEXT NOT NULL,
  pending_owner_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, pending_owner_id) REFERENCES users(tenant_id, id),
  CHECK (pending_owner_id IS NULL OR pending_owner_id <> owner_id)
) STRICT;

CREATE TABLE IF NOT EXISTS members (
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'editor', 'viewer')),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (space_id, user_id),
  UNIQUE (tenant_id, space_id, user_id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS one_owner ON members(space_id) WHERE role = 'owner';
CREATE INDEX IF NOT EXISTS memberships_by_user ON members(tenant_id, user_id);

-- Membership and its ACLs are deleted on exit. Keep the owner-only decision
-- separate so an administrator cannot erase restrictions by re-adding a user.
CREATE TABLE IF NOT EXISTS owner_rejoins (
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  agent_denied INTEGER NOT NULL CHECK (agent_denied IN (0, 1)),
  PRIMARY KEY (tenant_id, space_id, user_id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
) STRICT;

CREATE TABLE IF NOT EXISTS hubs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL COLLATE NOCASE,
  host_space_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  dissolved_at TEXT,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, host_space_id) REFERENCES spaces(tenant_id, id)
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS active_hub_name ON hubs(tenant_id, name) WHERE dissolved_at IS NULL;

CREATE TABLE IF NOT EXISTS participation (
  tenant_id TEXT NOT NULL,
  hub_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'invited', 'active', 'rejected', 'left')),
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (hub_id, space_id),
  UNIQUE (tenant_id, hub_id, space_id),
  FOREIGN KEY (tenant_id, hub_id) REFERENCES hubs(tenant_id, id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)
) STRICT;

CREATE INDEX IF NOT EXISTS participation_by_space ON participation(tenant_id, space_id, status);
