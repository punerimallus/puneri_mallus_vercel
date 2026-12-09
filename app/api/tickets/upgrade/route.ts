import { NextResponse, after } from 'next/server';
import { randomUUID } from 'crypto';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { checkAdminAccess } from '@/lib/admin';
import { asMarkerDb, checkSchema } from '@/lib/payments/schema-check';
import { deliveryDeps, razorpay, releaseReservation, reserveForCheckout, supabaseAdmin } from '@/lib/payments/server';
import { deliverOrderEmail } from '@/lib/payments/delivery';
import { HOLD_TTL_SECONDS } from '@/lib/payments/inventory';
import { MAX_BUNDLES_PER_ACCOUNT, MAX_TICKETS_PER_ACCOUNT, ticketNumberWidth } from '@/lib/payments/pricing';
import { reservationMessage } from '@/lib/payments/inventory';
import { salesStatus } from '@/lib/events/sales';
import {
  checkUpgrade,
  parseSurcharge,
  passUpgradeStop,
  upgradeStopReason,
  upgradeTargets,
  type UpgradeCategory,
  type UpgradablePass,
  type UpgradeRule,
} from '@/lib/payments/upgrade';
import { completeUpgrade } from '@/lib/payments/upgrade-server';
import { upgradeDeps } from '@/lib/payments/upgrade-db';
import type { CartLine, EventSnapshot, IssuedTicket, PaymentOrder } from '@/lib/payments/types';

export const dynamic = 'force-dynamic';

/** Razorpay will not create an order below one rupee. Anything under it is a free upgrade. */
const RAZORPAY_MIN_PAISE = 100;

/**
 * Upgrading a pass to a better category.
 *
 *   GET  ?bookingId=&ticketNumber=   what this pass could move to, and what each would cost
 *   POST { bookingId, ticketNumber, toCategoryId }   hold the new seat and start the payment
 *
 * The POST deliberately does the same two things, in the same order, that ordinary checkout
 * does: reserve the seat FIRST, then create the Razorpay order. Nothing about the buyer's
 * existing pass is touched here at all — it is still completely valid when this returns, and
 * stays valid until the money actually arrives (see lib/payments/upgrade-server.ts). A buyer
 * who abandons this page has simply not upgraded.
 */

interface Caller {
  userId: string;
  isAdmin: boolean;
  email: string | null;
}

async function caller(): Promise<Caller | null> {
  const cookieStore = await cookies();
  const auth = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { cookies: { get: (name: string) => cookieStore.get(name)?.value } },
  );
  const { data: { user } } = await auth.auth.getUser();
  if (!user) return null;
  const { isAdmin } = await checkAdminAccess();
  return { userId: user.id, isAdmin, email: user.email ?? null };
}

interface Context {
  booking: { id: string; user_id: string | null; event_id: string; source: string | null; tickets_data: IssuedTicket[] | null; status: string | null };
  pass: IssuedTicket;
  from: UpgradeCategory | null;
  categories: UpgradeCategory[];
  rules: UpgradeRule[];
  salesOpen: boolean;
  isComp: boolean;
}

/** Everything both verbs need: the booking, the pass, the categories and the rules. */
async function load(bookingId: string, ticketNumber: string, who: Caller): Promise<Context | NextResponse> {
  const db = supabaseAdmin();

  const { data: booking, error } = await db
    .from('ticket_bookings')
    .select('id, user_id, event_id, source, tickets_data, status')
    .eq('id', bookingId)
    .maybeSingle();
  if (error) {
    console.error('UPGRADE_BOOKING_READ:', error.message);
    return NextResponse.json({ error: 'Could not read the booking.' }, { status: 500 });
  }
  // The same "not found" as a missing booking, so ids cannot be probed.
  if (!booking || (booking.user_id !== who.userId && !who.isAdmin)) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
  }
  if (booking.status === 'REFUNDED') {
    return NextResponse.json({ error: 'This booking was refunded, so it cannot be upgraded.' }, { status: 409 });
  }

  const tickets = (booking.tickets_data || []) as IssuedTicket[];
  const pass = tickets.find((t) => t.ticketNumber === ticketNumber);
  if (!pass) return NextResponse.json({ error: 'That pass is not part of this booking.' }, { status: 404 });

  const { data: cats } = await db
    .from('event_ticket_categories')
    .select('id, name, prefix, price, capacity, sold, released, active, comp_only')
    .eq('event_id', booking.event_id);
  const categories = ((cats || []) as UpgradeCategory[]);

  const { data: ruleRows } = await db
    .from('ticket_upgrade_rules')
    .select('from_category_id, to_category_id, adjustment, active')
    .eq('event_id', booking.event_id);
  const rules: UpgradeRule[] = ((ruleRows || []) as Record<string, unknown>[]).map((r) => ({
    fromCategoryId: String(r.from_category_id),
    toCategoryId: String(r.to_category_id),
    adjustment: Number(r.adjustment) || 0,
    active: r.active !== false,
  }));

  // The event's own sale window, taken from the order that produced this booking.
  const { data: order } = await db
    .from('payment_orders')
    .select('event_snapshot')
    .eq('booking_id', bookingId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  const snapshot = (order as { event_snapshot?: EventSnapshot } | null)?.event_snapshot ?? null;
  const salesOpen = salesStatus(snapshot?.date, snapshot?.time) !== 'CLOSED';

  return {
    booking: booking as Context['booking'],
    pass,
    from: categories.find((c) => String(c.id) === String(pass.categoryId)) ?? null,
    categories,
    rules,
    salesOpen,
    isComp: booking.source === 'COMP',
  };
}

// ============================================================================================
export async function GET(req: Request) {
  const who = await caller();
  if (!who) return NextResponse.json({ error: 'Please log in.' }, { status: 401 });

  const q = new URL(req.url).searchParams;
  const bookingId = q.get('bookingId');
  const ticketNumber = q.get('ticketNumber');
  if (!bookingId || !ticketNumber) {
    return NextResponse.json({ error: 'bookingId and ticketNumber are required' }, { status: 400 });
  }

  const ctx = await load(bookingId, ticketNumber, who);
  if (ctx instanceof NextResponse) return ctx;

  const options = { salesOpen: ctx.salesOpen, isComp: ctx.isComp };
  const stop = passUpgradeStop(ctx.pass as UpgradablePass, options);

  return NextResponse.json({
    pass: {
      ticketNumber: ctx.pass.ticketNumber,
      categoryId: ctx.pass.categoryId,
      categoryName: ctx.pass.categoryName,
      status: ctx.pass.status,
    },
    from: ctx.from ? { id: ctx.from.id, name: ctx.from.name, price: ctx.from.price } : null,
    upgradable: stop === null,
    reason: stop ? upgradeStopReason(stop, null, ctx.pass as UpgradablePass) : null,
    // Still listed when the pass itself cannot move, so an admin can see what the prices WOULD
    // be and why the path is shut.
    targets: upgradeTargets(ctx.from, ctx.categories, ctx.rules).map((t) => ({
      categoryId: t.category.id,
      name: t.category.name,
      price: t.category.price,
      seatsLeft: t.seatsLeft,
      available: stop === null && t.available,
      reason: t.stop ? upgradeStopReason(null, t.stop, ctx.pass as UpgradablePass, t.category) : null,
      quote: t.quote,
    })),
  });
}

// ============================================================================================
export async function POST(req: Request) {
  const who = await caller();
  if (!who) return NextResponse.json({ error: 'Please log in.' }, { status: 401 });

  const db = supabaseAdmin();
  const schema = await checkSchema(asMarkerDb(db));
  if (!schema.ok) return NextResponse.json({ error: schema.error, schemaBehind: true }, { status: 503 });

  const body = await req.json().catch(() => ({}));
  const { bookingId, ticketNumber, toCategoryId } = body as Record<string, unknown>;
  if (typeof bookingId !== 'string' || typeof ticketNumber !== 'string' || typeof toCategoryId !== 'string') {
    return NextResponse.json({ error: 'bookingId, ticketNumber and toCategoryId are required' }, { status: 400 });
  }

  // An extra charge for this one upgrade, typed at the counter. The rule itself lives in
  // parseSurcharge, where it can be tested on its own: a guard on money that no test can
  // exercise is a guard nobody can check. See lib/payments/upgrade.ts.
  const asked = parseSurcharge((body as Record<string, unknown>).surcharge, who);
  if (!asked.ok) return NextResponse.json({ error: asked.error }, { status: asked.status });
  const surcharge = asked.value;

  const ctx = await load(bookingId, ticketNumber, who);
  if (ctx instanceof NextResponse) return ctx;

  const to = ctx.categories.find((c) => String(c.id) === String(toCategoryId)) ?? null;
  const check = checkUpgrade(ctx.pass as UpgradablePass, ctx.from, to, ctx.rules, {
    salesOpen: ctx.salesOpen,
    isComp: ctx.isComp,
    surcharge,
  });
  if (!check.ok || !check.quote || !to || !ctx.from) {
    return NextResponse.json({ error: check.reason || 'This pass cannot be upgraded.' }, { status: 409 });
  }

  // One upgrade at a time for one pass. Two tabs would otherwise each hold a seat and only one
  // could ever be used, silently taking a seat out of circulation for fifteen minutes.
  const { data: inFlight } = await db
    .from('payment_orders')
    .select('razorpay_order_id, status')
    .eq('booking_id', bookingId)
    .eq('payment_type', 'TICKET_UPGRADE')
    .in('status', ['CREATED', 'PROCESSING', 'PAID']);
  const pending = ((inFlight || []) as { razorpay_order_id: string }[]).length > 0;
  if (pending) {
    return NextResponse.json(
      { error: 'An upgrade for this booking is already being paid for. Finish or cancel it first, then try again.' },
      { status: 409 },
    );
  }

  const quote = check.quote;

  // A charge too small to take must not quietly turn into no charge.
  //
  // Razorpay will not accept an order below a rupee, and the free path further down treats
  // exactly that case as "nothing to pay": it marks the order PAID and swaps the pass. An
  // operator who had asked for an extra charge would be told the upgrade went through and
  // would never learn the money was not collected. Refused up front instead, before a seat is
  // held, because a silent shortfall is the one outcome nobody goes looking for.
  if (quote.surcharge > 0 && quote.amountPaise < RAZORPAY_MIN_PAISE) {
    return NextResponse.json(
      { error: 'An extra charge has to come to at least ₹1 before it can be taken. Raise it, or clear it.' },
      { status: 400 },
    );
  }

  const actor: 'CUSTOMER' | 'ADMIN' =
    who.isAdmin && ctx.booking.user_id !== who.userId ? 'ADMIN' : 'CUSTOMER';
  const reservationId = `upg_${randomUUID()}`;
  let held = false;

  try {
    // 1. Take the seat BEFORE anything else. If this fails nothing has happened at all.
    //
    //    maxSingle is one above the normal cap on purpose: for the length of the checkout the
    //    buyer holds both their old pass and the new seat, and an upgrade is net zero. Without
    //    the extra one, somebody holding their full allowance could never upgrade any of them.
    const allocations = await reserveForCheckout({
      reservationId,
      userId: ctx.booking.user_id,
      items: [{ categoryId: to.id, qty: 1 }],
      points: 0,
      maxSingle: MAX_TICKETS_PER_ACCOUNT + 1,
      maxBundles: MAX_BUNDLES_PER_ACCOUNT,
    });
    held = true;

    // 2. The cart line. It carries the TARGET category's prefix and width so the new pass is
    //    numbered by buildIssuedTickets exactly like any other, plus the two fields that say
    //    which pass it replaces.
    const line: CartLine = {
      categoryId: to.id,
      name: to.name,
      prefix: to.prefix || '',
      qty: 1,
      unitPrice: quote.base,
      numberWidth: ticketNumberWidth(to.capacity),
      upgradeFrom: ctx.pass.ticketNumber,
      upgradeFromCategoryId: String(ctx.pass.categoryId),
      upgradeDifference: quote.difference,
      upgradeAdjustment: quote.adjustment,
      ...(quote.surcharge > 0 ? { upgradeSurcharge: quote.surcharge } : {}),
      // An admin acting on somebody else's booking IS the box office; anyone acting on their
      // own is the buyer, admin or not. Derived here rather than trusted from the client, and
      // recorded because ticket_upgrades.actor exists to answer "who did this" in a dispute —
      // and every box-office upgrade was otherwise being signed with the customer's own name.
      upgradeActor: actor,
      ...(actor === 'ADMIN'
        ? { upgradeActorEmail: who.email ?? undefined, upgradeActorId: who.userId }
        : {}),
    };

    // Earliest first, so this is the original purchase. It matters for a SECOND upgrade: without
    // the ordering that read could pick the first upgrade's own row and inherit its details.
    const { data: originalOrder } = await db
      .from('payment_orders')
      .select('event_snapshot, receipt_email, is_member_at_order, whatsapp_opt_in, whatsapp_to, agent_email, attendee_name, attendee_phone')
      .eq('booking_id', bookingId)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    const prior = (originalOrder || {}) as {
      event_snapshot?: EventSnapshot;
      receipt_email?: string | null;
      is_member_at_order?: boolean;
      whatsapp_opt_in?: boolean | null;
      whatsapp_to?: string | null;
      agent_email?: string | null;
      attendee_name?: string | null;
      attendee_phone?: string | null;
    };

    /** The server's own record of what this upgrade is for. Fulfilment reads this, never the browser. */
    const orderRowFor = (orderId: string) => ({
      razorpay_order_id: orderId,
      user_id: ctx.booking.user_id,
      payment_type: 'TICKET_UPGRADE' as const,
      plan: null,
      event_id: ctx.booking.event_id,
      cart: [line],
      event_snapshot: prior.event_snapshot ?? null,
      points_to_redeem: 0,
      is_member_at_order: !!prior.is_member_at_order,
      receipt_email: prior.receipt_email ?? null,
      // An upgrade of an agent sale is still an agent sale, and has to be carried across for the
      // same reason everything else above is.
      //
      // Points are the part that bites. The booking belongs to the VOLUNTEER who paid, so
      // without this the upgraded order looks like an ordinary purchase by them and
      // earnedPoints() credits their balance for a pass somebody else is holding -- the exact
      // thing the agent_email check in fulfil.ts exists to prevent.
      agent_email: prior.agent_email ?? null,
      attendee_name: prior.attendee_name ?? null,
      attendee_phone: prior.attendee_phone ?? null,
      // The buyer asked for this booking's passes on WhatsApp; an upgrade reissues a pass for
      // that same booking, to that same number, under that same consent. What goes out is the
      // ordinary approved passes template with the booking's current passes attached — it makes
      // no mention of the upgrade, so Meta has nothing new to approve.
      whatsapp_opt_in: !!prior.whatsapp_opt_in && !!prior.whatsapp_to,
      whatsapp_to: prior.whatsapp_to ?? null,
      base_amount: quote.base,
      amount_paise: quote.amountPaise,
      currency: 'INR',
      reservation_id: reservationId,
      allocated_tickets: allocations,
      // Set NOW, not at fulfilment: this is how the completion knows which booking to change,
      // and how the duplicate-upgrade check above finds an attempt already in flight.
      booking_id: bookingId,
    });

    // An adjustment generous enough to cancel the difference makes the upgrade free. Razorpay
    // will not take an order below one rupee, so there is no gateway step at all: the order is
    // written as already paid and the swap runs immediately. Without this the organiser could
    // configure a free path that showed a button and then failed at checkout every time.
    if (quote.amountPaise < RAZORPAY_MIN_PAISE) {
      const freeOrderId = `free_upg_${randomUUID()}`;
      const { error: freeErr } = await db.from('payment_orders').insert({
        ...orderRowFor(freeOrderId),
        status: 'PAID',
        status_reason: 'Free upgrade: no payment required',
      });
      if (freeErr) {
        console.error('UPGRADE_FREE_ORDER_ERROR:', freeErr);
        throw new Error('Could not start the upgrade. Please try again.');
      }
      held = false;

      const { data: saved } = await db
        .from('payment_orders').select('*').eq('razorpay_order_id', freeOrderId).maybeSingle();
      const out = await completeUpgrade(saved as PaymentOrder, freeOrderId, upgradeDeps(db, console.log));
      await db
        .from('payment_orders')
        .update({ status: 'FULFILLED', fulfilled_via: 'CLIENT', fulfilled_at: new Date().toISOString() })
        .eq('razorpay_order_id', freeOrderId);

      // The new pass still has to REACH them.
      //
      // A free upgrade skips Razorpay, and with it the verify route and the webhook — the two
      // paths that normally end in delivery. Without this line the swap completed in silence:
      // the buyer's old QR stopped scanning and nothing arrived in their inbox, which is the
      // one outcome the whole ordering in upgrade-server.ts exists to prevent. Deferred so the
      // box office is not held up behind a PDF, and logged rather than thrown because the
      // upgrade itself has already succeeded.
      after(() =>
        deliverOrderEmail(freeOrderId, deliveryDeps).catch((e) =>
          console.error('UPGRADE_FREE_DELIVERY_FAILED:', freeOrderId, e)),
      );

      return NextResponse.json({
        free: true,
        upgraded: true,
        upgrade: {
          bookingId,
          from: { ticketNumber: out.from, categoryName: ctx.from.name },
          to: { categoryId: to.id, categoryName: to.name, ticketNumber: out.to },
          quote,
        },
      });
    }

    const razorpayOrder = await razorpay().orders.create({
      amount: quote.amountPaise,
      currency: 'INR',
      receipt: `upg_${Date.now()}`.slice(0, 40),
      notes: {
        paymentType: 'TICKET_UPGRADE',
        bookingId,
        fromPass: ctx.pass.ticketNumber,
        toCategory: to.name,
        userId: who.userId,
        eventId: ctx.booking.event_id,
      },
    });

    const { error: insertErr } = await db
      .from('payment_orders')
      .insert({ ...orderRowFor(razorpayOrder.id), status: 'CREATED' });
    if (insertErr) {
      console.error('UPGRADE_ORDER_RECORD_ERROR:', insertErr);
      throw new Error('Could not start the upgrade. Please try again.');
    }

    held = false; // handed over to the order

    return NextResponse.json({
      ...razorpayOrder,
      upgrade: {
        bookingId,
        from: { ticketNumber: ctx.pass.ticketNumber, categoryName: ctx.from.name },
        to: { categoryId: to.id, categoryName: to.name },
        quote,
      },
      holdExpiresAt: new Date(Date.now() + HOLD_TTL_SECONDS * 1000).toISOString(),
    });
  } catch (e) {
    // Anything that went wrong after taking the seat gives it straight back, so an abandoned
    // attempt does not hold a seat until the sweeper catches up.
    if (held) {
      await releaseReservation(reservationId).catch((err) => console.error('UPGRADE_ROLLBACK_FAILED:', err));
    }
    const friendly = reservationMessage(e);
    if (friendly) return NextResponse.json({ error: friendly.message }, { status: friendly.status });
    console.error('UPGRADE_START_FAILED:', e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Could not start the upgrade. Please try again.' },
      { status: 500 },
    );
  }
}
