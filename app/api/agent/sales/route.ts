import { NextResponse } from 'next/server';
import { checkAdminAccess } from '@/lib/admin';
import { supabaseAdmin } from '@/lib/payments/server';
import { resolveAgentActor, type StaffDb } from '@/lib/payments/staff';

export const dynamic = 'force-dynamic';

/** Enough to reconcile an evening's cash, not a reporting tool. */
const LIMIT = 50;

/**
 * What THIS agent has sold.
 *
 * A volunteer at a desk is holding other people's cash, so they need to be able to check what
 * they have taken and what has actually been issued. Without it, a payment that succeeded but
 * did not confirm in the browser leaves them with no way to tell whether to charge again — and
 * charging again is the mistake that costs a real person real money.
 *
 * Scoped to their own sales by their SESSION email, never by anything in the request. An agent
 * has no business reading another agent's takings, and the whole point of the role is that it
 * carries no admin rights.
 */
export async function GET() {
  const { isAdmin, user } = await checkAdminAccess();
  if (!user) return NextResponse.json({ error: 'Please log in.' }, { status: 401 });

  const db = supabaseAdmin();
  const actor = await resolveAgentActor(db as unknown as StaffDb, user, isAdmin);
  if (!actor) return NextResponse.json({ error: 'You are not on the agent list.' }, { status: 403 });

  // An admin at a desk sees the sales they made themselves. Everything else is in the admin area.
  const mine = actor.email;
  if (!mine) return NextResponse.json({ sales: [] });

  const { data, error } = await db
    .from('payment_orders')
    .select('razorpay_order_id, attendee_name, attendee_phone, receipt_email, cart, amount_paise, status, created_at')
    .eq('agent_email', mine)
    .order('created_at', { ascending: false })
    .limit(LIMIT);

  if (error) {
    // Almost always the migration not having been run. Named precisely, because the volunteer
    // cannot act on it but whoever they call can.
    if (/agent_email|attendee_name/.test(error.message)) {
      return NextResponse.json(
        { error: 'The agent-desk migration has not been run yet: supabase/migrations/20261209_volunteer_agents.sql' },
        { status: 503 },
      );
    }
    console.error('AGENT_SALES_ERROR:', error.message);
    return NextResponse.json({ error: 'Could not load your sales.' }, { status: 500 });
  }

  const sales = (data || []).map((o) => {
    const lines = Array.isArray(o.cart) ? (o.cart as { qty?: number }[]) : [];
    return {
      orderId: String(o.razorpay_order_id),
      attendeeName: o.attendee_name ?? null,
      attendeeEmail: o.receipt_email ?? null,
      passes: lines.reduce((n, l) => n + (Number(l?.qty) || 0), 0),
      amount: Math.round((Number(o.amount_paise) || 0)) / 100,
      status: String(o.status ?? ''),
      createdAt: o.created_at ?? null,
    };
  });

  return NextResponse.json({ sales });
}
