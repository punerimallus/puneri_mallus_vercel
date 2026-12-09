import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { ObjectId } from 'mongodb';
import clientPromise from '@/lib/mongodb';
import { checkAdminAccess } from '@/lib/admin';
import { goLiveAt, phaseAlert, phaseAlertStyle, saleHeadline } from '@/lib/events/sale-phase';

export const dynamic = 'force-dynamic';

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export async function GET(req: Request) {
  try {
    const { isAdmin } = await checkAdminAccess();
    if (!isAdmin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const { searchParams } = new URL(req.url);
    const eventId = searchParams.get('eventId');

    // Case 1: Fetch specific event dashboard data
    if (eventId) {
      const { data: categories } = await supabaseAdmin
        .from('event_ticket_categories')
        .select('*')
        .eq('event_id', eventId)
        .order('price', { ascending: false });

      // Seats a checkout is holding right now, per category.
      //
      // `sold` on a category counts every seat taken, held ones included — it has to, or two
      // buyers could be sold the same seat. But that makes the dashboard read high whenever
      // somebody is at the payment screen, and read WRONG for as long as a dead checkout's
      // hold lasts: on 17 Nov REGULAR showed 83 of 100 gone when 72 had actually been bought.
      //
      // So the held figure is reported separately and the card shows both. The number an
      // organiser is asked at the door — how many are really sold — stops depending on who
      // happens to have a checkout open.
      const heldByCategory = new Map<string, number>();
      const { data: heldSeats } = await supabaseAdmin
        .from('ticket_numbers')
        .select('category_id, inventory_reservations!inner(state)')
        .eq('inventory_reservations.state', 'HELD');
      for (const row of (heldSeats || []) as unknown as { category_id: string }[]) {
        const key = String(row.category_id);
        heldByCategory.set(key, (heldByCategory.get(key) ?? 0) + 1);
      }

      const { data: bookings } = await supabaseAdmin
        .from('ticket_bookings')
        .select('*')
        .eq('event_id', eventId)
        .order('created_at', { ascending: false });

      let enrichedBookings = bookings || [];

      // Enrich bookings with root profile names
      if (enrichedBookings.length > 0) {
        const userIds = enrichedBookings.map(b => b.user_id).filter(Boolean);
        if (userIds.length > 0) {
          const { data: profiles } = await supabaseAdmin
            .from('profiles')
            .select('id, full_name, phone_number')
            .in('id', userIds);

          enrichedBookings = enrichedBookings.map(b => {
            const profile = profiles?.find(p => p.id === b.user_id);
            return {
              ...b,
              full_name: profile?.full_name || 'Guest Checkout',
              phone: profile?.phone_number || 'N/A'
            };
          });
        }
      }

      // Who admitted whom. scan_log is the append-only record the gate writes on every
      // admission, so this is the only place that can answer "who let them in" — tickets_data
      // keeps the count but not the person. Newest first, and capped: a busy gate writes one
      // row per admission, and the dashboard only needs the recent history per booking.
      const { data: scans } = await supabaseAdmin
        .from('scan_log')
        .select('booking_id, ticket_number, admitted, action, actor_email, actor_role, at')
        .eq('event_id', eventId)
        .order('at', { ascending: false })
        .limit(5000);

      const scansByBooking: Record<string, unknown[]> = {};
      for (const s of scans || []) {
        const key = String(s.booking_id);
        (scansByBooking[key] ||= []).push(s);
      }

      // Complimentary passes. A database without the comp migration simply has none, which is
      // the honest answer and leaves the rest of the dashboard working.
      const { data: grants } = await supabaseAdmin
        .from('comp_ticket_grants')
        .select('*')
        .eq('event_id', eventId)
        .order('created_at', { ascending: false })
        .limit(500);

      const grantByBooking = new Map((grants || []).map((g) => [String(g.booking_id), g]));

      // Agent sales. The booking belongs to the VOLUNTEER who paid, so the profile name above is
      // theirs — which is why this screen read "RAVEENA" next to the attendee's email address,
      // naming the seller as the person holding the pass. The attendee the agent typed in is who
      // actually turns up at the gate.
      //
      // Same override comps already use for guest_name, and it fails the same way: a database
      // without the agent migration returns null here, the map is empty, and every booking keeps
      // the name it had.
      const { data: agentOrders } = await supabaseAdmin
        .from('payment_orders')
        .select('booking_id, agent_email, attendee_name, attendee_phone')
        .eq('event_id', eventId)
        .not('agent_email', 'is', null)
        .not('booking_id', 'is', null)
        .limit(5000);

      const agentByBooking = new Map(
        (agentOrders || []).map((o) => [String(o.booking_id), o as {
          agent_email: string | null; attendee_name: string | null; attendee_phone: string | null;
        }]),
      );

      return NextResponse.json({
        // `held` is how many of this type's taken seats belong to a checkout still in progress
        // rather than to a sale. See heldByCategory above.
        categories: (categories || []).map((c) => ({ ...c, held: heldByCategory.get(String(c.id)) ?? 0 })),
        bookings: enrichedBookings.map((b) => {
          const grant = grantByBooking.get(String(b.id));
          const agent = agentByBooking.get(String(b.id));
          return {
            ...b,
            scans: scansByBooking[String(b.id)] || [],
            // The attendee holds the pass; the volunteer who sold it is carried separately so the
            // screen can say who took the money without pretending they are the guest.
            ...(agent ? {
              full_name: agent.attendee_name || b.full_name,
              phone: agent.attendee_phone || b.phone,
              soldByAgent: agent.agent_email,
            } : {}),
            // Comps have no profile and no payment, so without this they read as "Guest
            // Checkout" with a blank reference — indistinguishable from a broken sale.
            // Last, because a comp is never an agent sale.
            ...(grant ? { full_name: grant.guest_name, comp: grant } : {}),
          };
        }),
        grants: grants || [],
      });
    }

    // Case 2: Fetch all events for the selector
    const client = await clientPromise;
    const db = client.db("punerimallus");
    const events = await db.collection("events")
      .find({ ticketUrl: 'INTERNAL' }) // Only fetch events using our Box Office
      .sort({ date: -1 })
      .toArray();

    return NextResponse.json({
      events: events.map((e) => ({
        ...e,
        goLiveAt: goLiveAt(e.goLiveAt),
        salesHeadline: saleHeadline(e.salesHeadline),
        phaseAlert: phaseAlert(e.phaseAlert),
        phaseAlertStyle: phaseAlertStyle(e.phaseAlertStyle),
      })),
    });

  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

/**
 * Two different switches, both of which an admin flips from the box office:
 *
 *   { categoryId, active }                  pause or resume one ticket category
 *   { eventId, salesHeadline?, phaseAlert?, phaseAlertStyle?, goLiveAt? }
 *                                           the phase banner, the next-phase warning, and
 *                                           when the event goes on sale
 *
 * The schedule lives on the MongoDB event document because that is what the public event list
 * reads; see lib/events/sale-phase.ts.
 */
export async function PATCH(req: Request) {
  try {
    const { isAdmin } = await checkAdminAccess();
    if (!isAdmin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const body = await req.json().catch(() => ({}));

    if (body?.eventId) {
      const eventId = String(body.eventId);
      if (!ObjectId.isValid(eventId)) return NextResponse.json({ error: 'Unknown event.' }, { status: 400 });

      // Only the keys that were actually sent are written, so setting a headline cannot wipe a
      // schedule and vice versa.
      const patch: Record<string, unknown> = {};
      if ('salesHeadline' in body) patch.salesHeadline = saleHeadline(body.salesHeadline);
      if ('phaseAlert' in body) patch.phaseAlert = phaseAlert(body.phaseAlert);
      if ('phaseAlertStyle' in body) patch.phaseAlertStyle = phaseAlertStyle(body.phaseAlertStyle);
      if ('goLiveAt' in body) patch.goLiveAt = goLiveAt(body.goLiveAt);
      if (Object.keys(patch).length === 0) return NextResponse.json({ error: 'Nothing to change.' }, { status: 400 });

      const client = await clientPromise;
      const result = await client.db('punerimallus').collection('events')
        .updateOne({ _id: new ObjectId(eventId) }, { $set: { ...patch, updated_at: new Date() } });
      if (result.matchedCount === 0) return NextResponse.json({ error: 'Unknown event.' }, { status: 404 });

      return NextResponse.json({ success: true, ...patch });
    }

    const { categoryId, active } = body;
    if (!categoryId) return NextResponse.json({ error: 'Nothing to change.' }, { status: 400 });

    const { error } = await supabaseAdmin
      .from('event_ticket_categories')
      .update({ active })
      .eq('id', categoryId);

    if (error) throw error;

    return NextResponse.json({ success: true });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
