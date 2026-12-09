import React from 'react';
import { checkAdminAccess } from '@/lib/admin';
import { supabaseAdmin } from '@/lib/payments/server';
import { resolveAgentActor, StaffDb } from '@/lib/payments/staff';
import GateSignIn from '../gate/GateSignIn';
import NotOnGateList from '../gate/NotOnGateList';

/**
 * The agent desk: a volunteer sells a pass to somebody in front of them and pays for it
 * themselves, collecting the cash by hand.
 *
 * Outside /admin for the same reason the gate is. Selling a pass should not require handing
 * somebody pricing, payments and every member's details — an agent can do exactly one thing,
 * and every sale they make is recorded against their email.
 *
 * It does NOT redirect a signed-out visitor to /auth/login: that page is the ADMIN login, which
 * signs you in, checks authorized_admins and signs you straight back out again, so a volunteer
 * sent there could never arrive. The site-wide entry gate renders here instead, which is where
 * every member signs in.
 *
 * This layout is a convenience, not the security boundary. The real check runs inside
 * /api/razorpay/order against event_staff, with the event id of the order being created — so a
 * volunteer who got this screen to draw still cannot sell for an event they are not listed for.
 */
export default async function AgentLayout({ children }: { children: React.ReactNode }) {
  const { isAdmin, user } = await checkAdminAccess();

  if (!user) {
    return (
      <section className="bg-[#030303] min-h-screen text-white">
        <GateSignIn variant="agent" />
      </section>
    );
  }

  const actor = await resolveAgentActor(supabaseAdmin() as unknown as StaffDb, user, isAdmin);
  if (!actor) {
    return (
      <section className="bg-[#030303] min-h-screen text-white">
        <NotOnGateList email={user.email ?? ''} variant="agent" />
      </section>
    );
  }

  return <section className="bg-[#030303] min-h-screen text-white">{children}</section>;
}
