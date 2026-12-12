import type { Role } from '../shared/access.ts';

interface Member {
  role: Role;
  agent_access: 'allow' | 'deny' | 'inherit';
}
interface Flags {
  kind: 'agent' | 'file' | 'app' | 'kb';
  local_access: 'inherit' | 'write' | 'read' | null;
  grant_access: 'write' | 'read' | null;
  local_run: number | null;
  local_download: number | null;
  local_search: number | null;
  local_read: number | null;
  grant_run: number | null;
  grant_download: number | null;
  grant_search: number | null;
  grant_read: number | null;
  agent_enabled: number;
  agent_locked: number;
}

// SQL has already excluded denied resources and selected one effective
// publication. A shared privilege must be present on that same publication.
export function permissions(member: Member, row: Flags, shared: boolean, inputsDownloadable: boolean) {
  const owner = member.role === 'owner';
  const viewer = member.role === 'viewer';
  const custom = !owner && !!row.local_access && row.local_access !== 'inherit';
  const write = custom ? row.local_access === 'write' : !viewer;
  const download = custom ? !!row.local_download : !viewer;
  const can_write = shared ? !viewer && write && row.grant_access === 'write' : write;
  const can_read = (!custom || !!row.local_read) && (!shared || !!row.grant_read);
  const manager = !shared && (owner || member.role === 'admin');
  const run = custom ? !!row.local_run : !viewer || member.agent_access === 'allow';
  return {
    can_write,
    can_review: manager && can_write,
    can_manage_connectors: row.kind === 'kb' && manager && can_write && can_read,
    can_search: (!custom || !!row.local_search) && (!shared || !!row.grant_search),
    can_read,
    can_download: inputsDownloadable && (shared ? (!custom || download) && !!row.grant_download : download),
    can_configure: row.kind === 'agent' && !shared && can_write && !viewer && (owner || !row.agent_locked),
    can_run: row.kind === 'agent' && !!row.agent_enabled && (owner || member.agent_access !== 'deny')
      && run && (!shared || !!row.grant_run),
    can_manage: !shared && owner,
  };
}
