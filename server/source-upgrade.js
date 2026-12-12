import { db, digest, id } from './core.js';
import { parseSourceUrl } from './source-transport.js';

// Run only when creating the space catalog over an existing connections table.
// Old schedules and snapshots must stay inactive even if the catalog is missing.
export function upgradeSources() {
  db.exec(`DELETE FROM source_schedules;
    UPDATE data_connections SET expires_at = 0, sync_id = NULL, syncing_until = NULL;`);
  let entries;
  try { entries = JSON.parse(process.env.CONNECTOR_SOURCES || '[]'); } catch { return; }
  if (!Array.isArray(entries)) return;

  const bindings = db.prepare(`SELECT c.id, c.tenant_id FROM data_connections c
    JOIN resources r ON r.id = c.resource_id AND r.tenant_id = c.tenant_id
    WHERE r.space_id = ? AND r.deleted_at IS NULL AND c.disconnected = 0 AND c.source_key = ? AND c.source_ref = ?`);
  const insert = db.prepare(`INSERT INTO space_sources
    (id, tenant_id, space_id, name, kind, url, token, allow_share, ttl_minutes)
    VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? THEN X'' END, ?, ?)
    ON CONFLICT (tenant_id, space_id, name) DO NOTHING`);
  const bind = db.prepare("UPDATE data_connections SET source_key = ?, source_ref = '1' WHERE id = ?");
  for (const entry of entries) {
    if (typeof entry?.space_id !== 'string' || typeof entry.id !== 'string' || !/^[\w.-]{1,64}$/.test(entry.id)
      || !['api', 'mcp'].includes(entry.kind)) continue;
    if (entries.some(other => other !== entry && other?.space_id === entry.space_id && other.id === entry.id)) continue;
    const ttl = entry.ttl_minutes ?? 1440;
    const share = entry.allow_share === true;
    const refName = entry.token_env;
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 10080) continue;
    if (refName !== undefined && (typeof refName !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(refName))) continue;
    let url;
    try { url = parseSourceUrl(entry.url).href; } catch (error) {
      if (error.status !== 400) throw error;
      continue;
    }
    // The deployment credential reference participates only in the old fingerprint.
    const ref = digest(JSON.stringify([entry.kind, url, refName, share, ttl]));
    const matches = bindings.all(entry.space_id, entry.id, ref);
    if (!matches.length) continue;
    const key = id();
    const name = (typeof entry.name === 'string' && !entry.name.includes('\0') && entry.name.trim()) || entry.id;
    let label = name.slice(0, 80);
    let index = 2;
    while (!insert.run(key, matches[0].tenant_id, entry.space_id, label, entry.kind, url,
      Number(!!refName), Number(share), ttl).changes) label = name.slice(0, 68) + ' (' + index++ + ')';
    for (const binding of matches) bind.run(key, binding.id);
  }
}
