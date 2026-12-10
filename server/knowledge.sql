-- A document revision is part of every KB snapshot in [valid_from, valid_until).
-- Updating the description alone therefore does not duplicate documents or indexes.
CREATE TABLE IF NOT EXISTS document_versions (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  valid_from INTEGER NOT NULL,
  valid_until INTEGER CHECK (valid_until > valid_from),
  scope TEXT NOT NULL CHECK (scope IN ('shared', 'local')),
  name TEXT NOT NULL,
  content TEXT NOT NULL,
  size INTEGER NOT NULL,
  digest TEXT NOT NULL,
  author_id TEXT NOT NULL,
  index_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'ready', 'failed')),
  error TEXT,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, resource_id, document_id, revision),
  FOREIGN KEY (tenant_id, resource_id, valid_from) REFERENCES resource_versions(tenant_id, resource_id, version),
  FOREIGN KEY (tenant_id, resource_id, valid_until) REFERENCES resource_versions(tenant_id, resource_id, version),
  FOREIGN KEY (tenant_id, author_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, index_user_id) REFERENCES users(tenant_id, id)
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS active_document ON document_versions(tenant_id, resource_id, document_id)
  WHERE valid_until IS NULL;
CREATE INDEX IF NOT EXISTS document_snapshots ON document_versions(tenant_id, resource_id, valid_from, valid_until);
CREATE INDEX IF NOT EXISTS queued_documents ON document_versions(id) WHERE status = 'queued';

-- The existing draft owns the proposed text and the shared authorization path.
CREATE TABLE IF NOT EXISTS document_drafts (
  draft_id TEXT PRIMARY KEY REFERENCES drafts(id),
  operation TEXT NOT NULL CHECK (operation IN ('create', 'update', 'remove')),
  document_id TEXT NOT NULL,
  name TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS document_chunks (
  id INTEGER PRIMARY KEY,
  version_id INTEGER NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  offset INTEGER NOT NULL,
  body TEXT NOT NULL,
  UNIQUE (version_id, ordinal)
) STRICT;

CREATE VIRTUAL TABLE IF NOT EXISTS document_search USING fts5(
  body, content='document_chunks', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS document_chunk_insert AFTER INSERT ON document_chunks BEGIN
  INSERT INTO document_search(rowid, body) VALUES (new.id, new.body);
END;
CREATE TRIGGER IF NOT EXISTS document_chunk_delete AFTER DELETE ON document_chunks BEGIN
  INSERT INTO document_search(document_search, rowid, body) VALUES ('delete', old.id, old.body);
END;
