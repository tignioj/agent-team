import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const digest = text => createHash('sha256').update(text).digest('hex');

export function legacyDatabase(db, indexed = false) {
  for (const schema of ['core', 'spaces', 'resources', ...(indexed ? ['knowledge'] : [])]) {
    db.exec(readFileSync(new URL('../../server/' + schema + '.sql', import.meta.url), 'utf8'));
  }
  db.exec(`
    DROP TRIGGER invalidate_admin_handoff;
    DROP TABLE admin_handoffs;
    DROP TABLE owner_rejoins;
    INSERT INTO tenants VALUES ('t','企业');
    INSERT INTO users (id, tenant_id, email, name, password_hash) VALUES ('u','t','a@example.org','所有者','fixture');
    INSERT INTO sessions VALUES ('old-session', 'u', 4000000000000);
    INSERT INTO spaces (id, tenant_id, name, owner_id) VALUES ('s','t','空间','u');
    INSERT INTO members (tenant_id,space_id,user_id,role) VALUES ('t','s','u','owner');
    INSERT INTO hubs (id,tenant_id,name,host_space_id) VALUES ('h','t','共享空间','s');
    INSERT INTO participation (tenant_id,hub_id,space_id,status) VALUES ('t','h','s','active');
    INSERT INTO resources (id,tenant_id,space_id,name,kind) VALUES ('r','t','s','产品知识库','kb');
    INSERT INTO resource_versions (tenant_id,resource_id,version,content,digest,author_id)
      VALUES ('t','r',1,'原有资料','${digest('原有资料')}','u');
    INSERT INTO grants (id,tenant_id,shared_id,resource_id,resource_version,role,access,can_download)
      VALUES ('g','t','h','r',1,'all','read',0);
  `);
  if (indexed) db.exec(`
    ALTER TABLE resources ADD COLUMN deleted_at TEXT;
    ALTER TABLE resource_versions ADD COLUMN name TEXT;
    UPDATE resource_versions SET name='旧产品手册';
    INSERT INTO document_versions(id,tenant_id,resource_id,document_id,revision,valid_from,scope,name,content,
      size,digest,author_id,index_user_id,status,chunk_count)
      VALUES(1,'t','r','doc',1,1,'shared','政策.md','三年保修',12,'${digest('三年保修')}','u','u','ready',1);
    INSERT INTO document_chunks(version_id,ordinal,offset,body) VALUES(1,1,0,'三年保修');
  `);
}
