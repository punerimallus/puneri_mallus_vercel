import { checkAdminAccess } from '@/lib/admin';
import { supabaseAdmin } from '@/lib/payments/server';
import { agentScopeLabel, resolveAgentActor, StaffDb } from '@/lib/payments/staff';
import AgentDesk from './AgentDesk';

export const dynamic = 'force-dynamic';

/**
 * Resolved again here rather than handed down from the layout, because a layout cannot pass
 * props to a page. Two small reads instead of one, and each file is correct on its own.
 */
export default async function AgentPage() {
  const { isAdmin, user } = await checkAdminAccess();
  const actor = await resolveAgentActor(supabaseAdmin() as unknown as StaffDb, user, isAdmin);

  // The layout has already turned away anybody without an actor; this satisfies the type and
  // covers the impossible case rather than asserting it away.
  if (!actor) return null;

  return (
    <AgentDesk
      email={actor.email}
      scopeLabel={agentScopeLabel(actor)}
      lockedEventId={actor.eventId}
    />
  );
}
