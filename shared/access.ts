export type Role = 'owner' | 'admin' | 'editor' | 'viewer';
export interface Audience { target_space_id: string | null; role: Role | 'all' }
export interface Member { space_id: string; role: Role }
export function targets(grant: Audience | null, member: Member) {
  return !!grant && (!grant.target_space_id || grant.target_space_id === member.space_id) &&
    (grant.role === 'all' || grant.role === member.role);
}

export interface AccessSnapshot {
  visible: boolean;
  selected: boolean;
  runnable: boolean;
  agents: Set<string>;
  artifacts: Set<string>;
  downloads: Set<string>;
}

export function grantDelta(pairs: [AccessSnapshot, AccessSnapshot][]) {
  const changes = (field: 'agents' | 'artifacts' | 'downloads') => {
    const lost = new Set<string>(), gained = new Set<string>();
    for (const [from, to] of pairs) {
      for (const id of from[field]) if (!to[field].has(id)) lost.add(id);
      for (const id of to[field]) if (!from[field].has(id)) gained.add(id);
    }
    return { lost: lost.size, gained: gained.size };
  };
  return {
    checked: pairs.length,
    selected: pairs.filter(([, a]) => a.selected).length,
    visible: pairs.filter(([, a]) => a.visible).length,
    unavailable: pairs.filter(([b, a]) => b.visible && !a.visible).length,
    runnable: pairs.filter(([, a]) => a.selected && a.runnable).length,
    agents: changes('agents'), artifacts: changes('artifacts'), downloads: changes('downloads'),
  };
}
