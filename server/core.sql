CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0,1)),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS sessions (
  digest TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS admin_handoffs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL UNIQUE REFERENCES tenants(id),
  from_user_id TEXT NOT NULL,
  to_user_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK(from_user_id<>to_user_id),
  FOREIGN KEY (tenant_id,from_user_id) REFERENCES users(tenant_id,id),
  FOREIGN KEY (tenant_id,to_user_id) REFERENCES users(tenant_id,id)
) STRICT;

CREATE TRIGGER IF NOT EXISTS invalidate_admin_handoff AFTER UPDATE OF active,is_admin,version ON users
WHEN old.active<>new.active OR old.is_admin<>new.is_admin OR old.version<>new.version
BEGIN
  DELETE FROM admin_handoffs WHERE tenant_id=new.tenant_id AND (from_user_id=new.id OR to_user_id=new.id);
END;

CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  email TEXT NOT NULL COLLATE NOCASE,
  digest TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  UNIQUE (tenant_id, email),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  user_id TEXT,
  executor TEXT NOT NULL CHECK (executor IN ('member', 'worker', 'anonymous')),
  action TEXT NOT NULL,
  result TEXT NOT NULL,
  space_id TEXT,
  shared_id TEXT,
  resource_id TEXT,
  version INTEGER,
  target_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS audit_by_tenant ON audit_events(tenant_id, id DESC);
CREATE INDEX IF NOT EXISTS audit_by_space ON audit_events(tenant_id, space_id, id DESC);
CREATE TRIGGER IF NOT EXISTS audit_immutable_update BEFORE UPDATE ON audit_events
BEGIN SELECT RAISE(ABORT, 'immutable audit event'); END;
CREATE TRIGGER IF NOT EXISTS audit_immutable_delete BEFORE DELETE ON audit_events
BEGIN SELECT RAISE(ABORT, 'immutable audit event'); END;
