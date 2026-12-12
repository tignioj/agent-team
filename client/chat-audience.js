import { useLayoutEffect, useState } from 'react';

// Polling advances room.version. A draft already bound to one audience
// must still pause for review, even after an observed change is reversed.
// Keep only IDs while comparing, never the old members' names or emails.
export function useChatAudience(room, drafting) {
  const audience = (room.members ?? []).map(member => member.id).sort().join(',');
  const [accepted, setAccepted] = useState(audience);
  const changed = drafting && audience !== accepted;
  useLayoutEffect(() => {
    if (!drafting) setAccepted(audience);
    else if (changed) setAccepted(null);
  }, [audience, changed, drafting]);
  return { audience, changed, accept: () => setAccepted(audience) };
}
