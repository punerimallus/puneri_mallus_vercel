import { checkAdminAccess, getRequestUser } from '@/lib/admin';
import { canSellEvent, resolveAgentActor, type AgentActor, type StaffDb } from '@/lib/payments/staff';
import { NextResponse } from 'next/server';
import { razorpay, supabaseAdmin, getEventSnapshot, reserveForCheckout, releaseReservation, claimCoupon, releaseCoupon } from '@/lib/payments/server';
import {
  grossUpToPaise,
  martPlanPrice,
  membershipPrice,
  quoteEventCart,
  MAX_BUNDLES_PER_ACCOUNT,
  MAX_TICKETS_PER_ACCOUNT,
  TicketCategory,
} from '@/lib/payments/pricing';
import { CartLine, EventSnapshot, PaymentInputError, PaymentType } from '@/lib/payments/types';
import { couponError, couponPhoneAllows, normalizeCode, type Coupon } from '@/lib/payments/coupons';
import { credentialPhone } from '@/lib/payments/identity';
import type { TicketBundle } from '@/lib/payments/pricing';
import { HOLD_TTL_SECONDS, reservationMessage } from '@/lib/payments/inventory';
import { asMarkerDb, checkSchema, SCHEMA_BEHIND_MESSAGE } from '@/lib/payments/schema-check';
import { RATE_RULES, rateKey, rateLimit } from '@/lib/rate-limit';
import { salesStatus } from '@/lib/events/sales';
import { isOldEnough } from '@/lib/dob';
import { whatsappDestination, whatsappEnabled } from '@/lib/whatsapp';
import { cookieFromHeader, REFERRAL_COOKIE } from '@/lib/referrals/core';
import { stampFor, type ReferralStamp } from '@/lib/referrals/server';
import { randomUUID } from 'crypto';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cleanEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  return EMAIL_RE.test(v) ? v : null;
}

/** Whitespace-collapsed, length-capped free text, or null. For the attendee's name and phone. */
function text(value: unknown, max: number): string | null {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  return s.length > 0 ? s : null;
}

/**
 * The per-account pass limit used for an agent sale: high enough that it is never the thing
 * that stops a sale.
 *
 * It is a large number rather than "no limit" on purpose. The cap is one argument to
 * reserve_order_inventory, and passing a figure keeps that argument doing what it always did
 * instead of teaching the reservation function a new idea of "unlimited" — which is the kind of
 * change that has to be got right in SQL, under a row lock, on a live box office.
 *
 * It is not what protects the event. Seats are counted against each category's capacity inside
 * the reservation, so the real ceiling on an agent sale is the show selling out.
 */
const AGENT_PASS_LIMIT = 100_000;

export async function POST(req: Request) {
  // Tracked outside the try so a failure anywhere after reserving can hand the seats back.
  let reservationId: string | null = null;

  try {
    const body = await req.json();
    const { paymentType, plan, cart, eventId, pointsToRedeem = 0 } = body;

    /**
     * A volunteer agent selling a pass to somebody standing in front of them.
     *
     * Its PRESENCE is a request, never a permission. The role is checked against event_staff on
     * the server below, and a caller who is not on the agent list gets a 403 — so adding this
     * object to a request buys an ordinary buyer nothing except an exemption check they fail.
     */
    const agentRequest = body.agentSale && typeof body.agentSale === 'object'
      ? (body.agentSale as { name?: unknown; email?: unknown; phone?: unknown })
      : null;

    // Agents sell event passes. A membership or a Mart plan belongs to the person who holds it,
    // so there is nothing for an agent to sell on somebody else's behalf.
    if (agentRequest && paymentType !== 'EVENT_TICKET') {
      throw new PaymentInputError('An agent can only sell event passes.');
    }

    const user = await getRequestUser();
    if (!user) return NextResponse.json({ error: 'Please log in to continue.' }, { status: 401 });

    // Stops a script minting Razorpay orders (and reservation rows) in a loop.
    const limit = rateLimit(rateKey('createOrder', user.id, req), RATE_RULES.createOrder);
    if (!limit.ok) {
      return NextResponse.json(
        { error: 'Too many checkout attempts. Please wait a moment and try again.' },
        { status: 429, headers: { 'Retry-After': String(limit.retryAfter) } },
      );
    }

    const db = supabaseAdmin();

    // Refuse to take money at all if the database is behind the code, rather than running in a
    // half-working mode where seats are not really reserved.
    const schema = await checkSchema(asMarkerDb(db));
    if (!schema.ok) {
      console.error('SCHEMA_BEHIND:', schema.error);
      return NextResponse.json({ error: SCHEMA_BEHIND_MESSAGE }, { status: 503 });
    }

    const { data: profile, error: profileErr } = await db
      .from('profiles')
      .select('email, is_member, loyalty_points, loyalty_points_held, mart_unlocked, phone_number, dob')
      .eq('id', user.id)
      .maybeSingle();

    // A signed-in account is not the same thing as a profile row, and every product's ledger
    // entry points at profiles(id). Without one, `payments` rejects the insert on its foreign
    // key - but only during fulfilment, which happens AFTER Razorpay has taken the money. The
    // buyer ends up charged, with passes sitting in the database they never receive, and an
    // order that never reaches FULFILLED.
    //
    // So it is checked here, before the order exists. Refusing costs someone one trip through
    // onboarding; the alternative costs them a refund.
    if (profileErr) {
      console.error('PROFILE_UNREADABLE:', profileErr.message);
      throw new PaymentInputError('We could not read your account just now. Please try again in a moment.', 503);
    }
    if (!profile) {
      console.error('CHECKOUT_WITHOUT_PROFILE:', { userId: user.id, email: user.email });
      throw new PaymentInputError(
        'Please finish setting up your profile before booking - it only takes a moment. Nothing has been charged.',
        409,
      );
    }

    // Pricing comes from app_settings. If we cannot read it we must NOT fall back to the
    // hardcoded defaults: that would quietly sell at the wrong price and bypass the admin's
    // "membership closed" switch. Refuse instead.
    const { data: settings, error: settingsErr } = await db.from('app_settings').select('*').limit(1).single();
    if (settingsErr || !settings) {
      console.error('APP_SETTINGS_UNREADABLE:', settingsErr?.message);
      return NextResponse.json(
        { error: 'Checkout is briefly unavailable (could not read current pricing). Nothing has been charged.' },
        { status: 503 },
      );
    }

    let type: PaymentType;
    let basePrice: number;
    let martPlan: string | null = null;
    let lines: CartLine[] | null = null;
    let eventSnapshot: EventSnapshot | null = null;
    let pointsApplied = 0;
    let allocations: unknown = null;
    /** Set once a coupon has been claimed, so the catch below knows to give it back. */
    let claimedCoupon: Coupon | null = null;
    let couponDiscount = 0;
    /**
     * The business whose QR brought this buyer, if any.
     *
     * Resolved from the pm_ref COOKIE, never from the request body. A referral code that
     * arrives in a JSON payload is a number anyone can type, and it is attached to money we
     * later pay out to a third party. See lib/referrals/server.ts.
     */
    let referralStamp: ReferralStamp | null = null;
    /**
     * Who sold this, and who it is for. Null for every ordinary sale.
     *
     * The agent's email comes from their SESSION, not from `agentRequest` — this is the audit
     * trail for cash a volunteer handled, so the browser must not get to choose whose name is
     * on it.
     */
    let agentFields: { agent_email: string; attendee_name: string | null; attendee_phone: string | null } | null = null;
    // WhatsApp copy of the tickets: only when the buyer opted in, the feature is configured, and the profile has a valid mobile.
    // The number always comes from the verified profile phone, never from the request.
    // Where a WhatsApp copy of the passes goes, if anywhere. The rule itself lives in
    // lib/whatsapp.ts, pure and tested — it decides which number receives our approved
    // template, which is not a decision that belongs in a ternary halfway down a 400-line route.
    const whatsappTo = whatsappDestination({
      enabled: whatsappEnabled(),
      agentSale: !!agentRequest,
      typedPhone: text(agentRequest?.phone, 20),
      optIn: body.whatsappOptIn === true,
      profilePhone: profile?.phone_number,
    });
    const whatsappFields = paymentType === 'EVENT_TICKET' && whatsappTo ? { whatsapp_opt_in: true, whatsapp_to: whatsappTo } : {};
    let receiptEmail = cleanEmail(body.email) || cleanEmail(body.invoiceEmail) || cleanEmail(profile?.email) || cleanEmail(user.email);

    if (paymentType === 'LIFETIME') {
      if (profile?.is_member) throw new PaymentInputError('You are already a lifetime member.', 409);
      // Admin switch (Admin → Payments). Hiding the button is not enough: the server refuses new orders too.
      if (settings?.membership_enabled === false) {
        throw new PaymentInputError('Membership sign-ups are closed right now. Please check back soon.', 403);
      }
      // Membership is for ages 16 and over. The sign-up and membership forms already ask for a birth date; this makes the
      // rule hold even if someone skips the form and calls the API directly.
      if (!isOldEnough(profile?.dob)) {
        throw new PaymentInputError('Membership is open from age 16. Please add a valid birth date in your profile first.', 403);
      }
      type = 'LIFETIME';
      basePrice = membershipPrice(settings);
    } else if (paymentType === 'MART') {
      if (profile?.is_member) throw new PaymentInputError('Your lifetime membership already includes Mallu Mart.', 409);
      const { data: sub } = await db
        .from('mart_subscriptions')
        .select('plan, status')
        .eq('user_id', user.id)
        .maybeSingle();
      if (sub?.plan === 'LIFETIME' && sub?.status === 'ACTIVE') {
        throw new PaymentInputError('You already have lifetime Mallu Mart access.', 409);
      }
      const quote = martPlanPrice(settings, plan);
      type = 'MART';
      martPlan = quote.plan;
      basePrice = quote.price;
    } else if (paymentType === 'EVENT_TICKET') {
      if (!cart || !eventId || typeof eventId !== 'string') throw new PaymentInputError('Missing ticket data');
      type = 'EVENT_TICKET';

      eventSnapshot = await getEventSnapshot(eventId);
      if (!eventSnapshot) throw new PaymentInputError('Event not found', 404);

      const sales = salesStatus(eventSnapshot.date, eventSnapshot.time);
      if (sales === 'CLOSED') {
        throw new PaymentInputError('Ticket sales for this event have closed.', 409);
      }
      // An unreadable date used to leave sales open forever. Fail closed and make it visible.
      if (sales === 'UNKNOWN') {
        console.error('EVENT_DATE_UNPARSEABLE:', { eventId, date: eventSnapshot.date, time: eventSnapshot.time });
        throw new PaymentInputError('This event is not open for booking yet. Please contact us if you think this is wrong.', 409);
      }

      const { data: categories } = await db.from('event_ticket_categories').select('*').eq('event_id', eventId);
      if (!categories || categories.length === 0) throw new PaymentInputError('Categories not found', 404);

      // Bundle offers, read whether or not the cart uses one: the quote needs them to price
      // what was asked for and to refuse an id that is not on this event.
      const { data: bundleOffers } = await db
        .from('ticket_bundles')
        .select('id, category_id, name, size, price, max_bundles, sold, active')
        .eq('event_id', eventId);

      // A fast, friendly pre-check against what this account already has. The real limit is
      // enforced inside the reservation, which also counts passes being held by another open
      // checkout — two tabs can no longer both slip past it.
      const { data: existingBookings } = await db
        .from('ticket_bookings')
        .select('tickets_data, status')
        .eq('event_id', eventId)
        .eq('user_id', user.id);
      const heldTickets = (existingBookings || [])
        .filter((b) => b.status !== 'REFUNDED')
        .flatMap((b) => (b.tickets_data || []) as { status?: string; free?: boolean; group?: boolean }[])
        .filter((t) => t.status !== 'REFUNDED');
      // Counted exactly the way reserve_order_inventory counts it, and for the same reason:
      // the cap is on what a buyer may BUY INDIVIDUALLY. A gift is not a purchase, and a group
      // of eight is one decision on its own allowance, not eight personal passes. Counting
      // either here would refuse a sale the database would happily have taken.
      const previouslyBought = heldTickets.filter((t) => t.free !== true && t.group !== true).length;

      // Points already promised to another open checkout of theirs are not available here.
      const availablePoints = Math.max(0, (profile?.loyalty_points || 0) - (profile?.loyalty_points_held || 0));

      // --- the agent desk -----------------------------------------------------------------
      // Checked HERE, against event_staff, with the event id this order is actually for. The
      // screen at /agent already refuses to draw for anybody else, but a screen is not an
      // access control: this is the check that matters, and an event-scoped agent who edits the
      // event id in the request fails it.
      let agent: AgentActor | null = null;
      if (agentRequest) {
        const { isAdmin } = await checkAdminAccess();
        agent = await resolveAgentActor(
          db as unknown as StaffDb,
          { id: user.id, email: user.email ?? undefined },
          isAdmin,
        );
        if (!agent) {
          throw new PaymentInputError('You are not on the agent list, so you cannot sell passes for someone else.', 403);
        }
        if (!canSellEvent(agent, eventId)) {
          throw new PaymentInputError('You are not allowed to sell passes for this event.', 403);
        }
      }
      const isAgentSale = !!agent;

      // --- the coupon ---------------------------------------------------------------------
      // Claimed BEFORE the quote, because the quote prices an offer and must only ever price
      // one this buyer is actually entitled to. claim_coupon checks and increments the use
      // under a row lock, so a ten-use code typed by forty people in the same minute is
      // granted exactly ten times. The reservation id is generated here so the claim can be
      // tied to it and handed back by the same paths that hand back seats.
      reservationId = randomUUID();
      // Never on an agent sale. A coupon belongs to the person it was issued to; an agent typing
      // one would be spending somebody else's offer, or their own over and over on strangers'
      // tickets. An agent sells at the posted price.
      const typedCode = isAgentSale ? null : normalizeCode(body.couponCode);
      if (typedCode) {
        claimedCoupon = await claimCoupon({
          code: typedCode,
          reservationId,
          userId: user.id,
          eventId,
          email: receiptEmail,
          // A PERSONAL coupon is checked against this and nothing else: the ten digits of the
          // address the session was signed in with. Not profile.phone_number — that is written
          // from the profile form, RLS on `profiles` has no WITH CHECK, and a coupon guarded by
          // it could be taken by anyone willing to type the owner's number into their own
          // profile. Null here (an account that signed in with a real address) is refused by
          // any bound coupon, which is the intended answer rather than an oversight.
          phone: credentialPhone(user.email),
        });

        // Checked AGAIN, here, against the row that came back.
        //
        // Not belt-and-braces. claim_coupon only learned about p_phone in
        // 20261218_coupon_phone_binding.sql, and claimCoupon falls back to the old
        // five-argument form when that migration has not been applied yet — so during a deploy
        // window the database check is simply not there. The preview endpoint refuses a coupon
        // that is not yours, but the preview is a courtesy: nothing stops a crafted request
        // POSTing a code straight to this route and skipping it.
        //
        // Throwing rather than returning, so the catch below hands back the seats AND the
        // coupon use. Returning here would leave the code marked spent by somebody who was
        // never allowed it, and its rightful owner told it was already used.
        if (!couponPhoneAllows(claimedCoupon, user.email)) {
          throw couponError('COUPON_NOT_YOURS')!;
        }
      }

      // An agent sale is priced as a STRANGER's purchase, not as the volunteer's own.
      //
      // Every exemption below is there because the alternative is wrong in a way somebody would
      // have to unpick by hand later:
      //
      //   isMember / memberDiscount   a volunteer who happens to be a lifetime member would
      //                               otherwise hand member pricing to every walk-up all day
      //   loyalty points              would quietly spend the volunteer's own points balance on
      //                               tickets for people they have never met
      //   previouslyBought / maxSingle the cap counts passes held by the BUYER's account, and on
      //                               an agent sale that is the volunteer -- so the eighth pass
      //                               of the afternoon would be refused
      //
      // What is NOT exempted: seat availability. reserve_order_inventory still counts every seat
      // against the category's capacity, so no agent can oversell a show.
      const quote = quoteEventCart({
        cart,
        categories: categories as TicketCategory[],
        isLoggedIn: true,
        isMember: isAgentSale ? false : !!profile?.is_member,
        memberDiscountPercent: isAgentSale ? 0 : (eventSnapshot.memberDiscount || 0),
        pointsToRedeem: isAgentSale ? 0 : pointsToRedeem,
        loyaltyBalance: isAgentSale ? 0 : availablePoints,
        previouslyBought: isAgentSale ? 0 : previouslyBought,
        coupon: claimedCoupon,
        bundles: (bundleOffers || []) as TicketBundle[],
        bundleCart: body.bundles,
        ...(isAgentSale ? { maxSingle: AGENT_PASS_LIMIT } : {}),
      });
      lines = quote.lines;
      pointsApplied = quote.pointsApplied;
      couponDiscount = quote.couponDiscount;
      basePrice = quote.total;
      if (isAgentSale) {
        // ONLY the attendee's address, with no fallback. The chain that computes receiptEmail
        // further up ends at the signed-in account, which on an agent sale is the volunteer --
        // so a blank field would quietly post somebody else's passes to the person who sold
        // them, and the attendee would walk away with nothing.
        receiptEmail = cleanEmail(agentRequest?.email);
        if (!receiptEmail) {
          throw new PaymentInputError("Enter the attendee's email address — their passes are sent there.");
        }
        // Required, not optional. The name is the only thing that tells one walk-up from
        // another on the agent's own sales list, and it is what the WhatsApp message greets —
        // without it the attendee is messaged as "Hi there" while the volunteer has no way to
        // answer "which Anjali was that" at a desk with a queue.
        const attendeeName = text(agentRequest?.name, 120);
        if (!attendeeName) {
          throw new PaymentInputError("Enter the attendee's name — it goes on your sales list and in their message.");
        }

        agentFields = {
          agent_email: agent?.email || (user.email ?? ''),
          attendee_name: attendeeName,
          attendee_phone: text(agentRequest?.phone, 20),
        };
      } else {
        receiptEmail = cleanEmail(body.email) || receiptEmail;
        if (!receiptEmail) throw new PaymentInputError('A valid email is required to deliver your passes.');
      }

      // Did a business's QR code bring this sale? Read off our own cookie, checked against this
      // event, and priced from the quote we just computed rather than anything the browser said.
      //
      // Resolved here, before the seats are taken, only because this is where the quote is. It
      // cannot fail the checkout: stampFor swallows every error and returns null, and the catch
      // is belt-and-braces for anything it somehow lets through. A missing referrals migration,
      // a dead code or a deleted business all mean the same thing — sell the ticket, credit
      // nobody. Losing a ₹90 commission row an admin can reconstruct is not worth risking a sale.
      //
      // Skipped entirely on an agent sale, and that is not a nicety. The volunteer's own browser
      // may be carrying a pm_ref cookie from a QR they scanned themselves weeks ago — and their
      // account may hold a claim besides. Either one would credit that business for every pass
      // the volunteer sold all afternoon: real money out of the door for sales no shop's poster
      // had anything to do with, and nothing on the payout report would look wrong.
      if (!isAgentSale) {
        try {
          referralStamp = await stampFor(
            cookieFromHeader(req.headers.get('cookie'), REFERRAL_COOKIE),
            eventId,
            quote,
            // Lets a claim made on another device decide this sale, and lets the cookie in this
            // browser be promoted into one. From the session, never the request body.
            user.id,
          );
        } catch (e) {
          console.error('REFERRAL_STAMP_SKIPPED:', e);
        }
      }

      // THE important change: take the seats, the ticket numbers and the points now, before the
      // buyer is sent to Razorpay. If this throws, nobody has been charged a paisa.
      //
      // Merged by category first. A coupon can add a free line in a category the buyer is
      // already paying for, and the reservation expects one entry per category — two would be
      // allocated correctly but reported as two allocations, which its own completeness check
      // then reads as a short delivery and refuses.
      // Individual seats merge per category; bundle units deliberately do not. Each unit
      // carries its own reference so the seats it takes can be told apart afterwards, which is
      // what keeps "seven singles" and "two bundles" as two separate allowances rather than
      // one pool of fifteen.
      //
      // The reference is unique across reservations, not just within one: two checkouts each
      // holding "unit 1" of the same offer would otherwise count as a single unit sold.
      const wanted = new Map<string, number>();
      const bundleItems: { categoryId: string; qty: number; bundleRef: string }[] = [];
      const freeItems: { categoryId: string; qty: number; free: true }[] = [];
      let unitSeq = 0;
      for (const l of lines) {
        if (l.bundleId) {
          unitSeq += 1;
          l.bundleRef = `${l.bundleId}:${reservationId}:${unitSeq}`;
          bundleItems.push({ categoryId: l.categoryId, qty: l.qty, bundleRef: l.bundleRef });
        } else if (l.free) {
          // Kept out of the merge as well: a gift must reach the reservation flagged, or the
          // seats it takes would be counted against the allowance it is meant to be exempt from.
          freeItems.push({ categoryId: l.categoryId, qty: l.qty, free: true });
        } else {
          wanted.set(l.categoryId, (wanted.get(l.categoryId) ?? 0) + l.qty);
        }
      }

      allocations = await reserveForCheckout({
        reservationId,
        userId: user.id,
        items: [
          ...[...wanted.entries()].map(([categoryId, qty]) => ({ categoryId, qty })),
          ...bundleItems,
          ...freeItems,
        ],
        points: pointsApplied,
        ttlSeconds: HOLD_TTL_SECONDS,
        // The quote above has already refused anything over the limit; these are the database's
        // own copy of the same rule, enforced under a row lock so two tabs cannot both slip past
        // it. Raised together for an agent, or the reservation would reject the sale the quote
        // just allowed.
        maxSingle: isAgentSale ? AGENT_PASS_LIMIT : MAX_TICKETS_PER_ACCOUNT,
        maxBundles: isAgentSale ? AGENT_PASS_LIMIT : MAX_BUNDLES_PER_ACCOUNT,
      });
    } else {
      // FOOTBALL registration no longer takes payment; anything else is not a product we sell.
      throw new PaymentInputError('Unsupported payment type');
    }

    const amountInPaise = grossUpToPaise(basePrice);
    if (amountInPaise < 100) throw new PaymentInputError('Amount too low (Min ₹1)');

    const order = await razorpay().orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt: `rcpt_${type}_${Date.now()}`.slice(0, 40),
      // Notes travel with every webhook, which helps when tracing a payment in the Razorpay dashboard.
      notes: {
        paymentType: type,
        plan: martPlan || plan || 'NONE',
        userId: user.id,
        eventId: eventId || '',
        ...(claimedCoupon ? { coupon: claimedCoupon.code } : {}),
      },
    });

    // The server's own record of what this order is for. Fulfilment reads this, never the browser.
    const orderRow = {
      razorpay_order_id: order.id,
      user_id: user.id,
      payment_type: type,
      plan: type === 'LIFETIME' ? 'LIFETIME' : martPlan,
      event_id: type === 'EVENT_TICKET' ? eventId : null,
      cart: lines,
      event_snapshot: eventSnapshot,
      points_to_redeem: pointsApplied,
      is_member_at_order: !!profile?.is_member,
      receipt_email: receiptEmail,
      base_amount: basePrice,
      amount_paise: amountInPaise,
      currency: 'INR',
      status: 'CREATED',
      reservation_id: reservationId,
      allocated_tickets: allocations,
      ...whatsappFields,
      // Written in the SAME insert as the order, never as a follow-up update: a second write
      // could fail after the order exists, and a referred sale that lost its referral is
      // indistinguishable from an ordinary one. Null when nobody is being credited.
      ...(referralStamp ?? {}),
      // Same insert, same reasoning: an agent sale that lost track of its agent is
      // indistinguishable from a volunteer buying eight passes for themselves, and this is the
      // record of cash somebody handled on our behalf.
      ...(agentFields ?? {}),
    };
    const { error: insertErr } = await db.from('payment_orders').insert(orderRow);
    if (insertErr) {
      // Without this row we could not fulfil the payment, so don't let the user pay.
      //
      // THROWN, not returned. A return here leaves the try block without unwinding anything:
      // the seats stay held and — worse — the coupon stays claimed, so the buyer retrying
      // immediately is told their own code is already used, until the sweeper catches up a
      // quarter of an hour later. Throwing hands it to the catch below, which gives back the
      // seats and the coupon at once and still says this to the buyer.
      console.error('PAYMENT_ORDER_RECORD_ERROR:', insertErr);
      throw new PaymentInputError('Could not start checkout. Please try again.', 500);
    }

    reservationId = null; // Handed over to the order; no longer ours to roll back.

    return NextResponse.json({
      ...order,
      pointsApplied,
      baseAmount: basePrice,
      /** When the held seats are given back if the payment never completes. */
      holdExpiresAt: type === 'EVENT_TICKET' ? new Date(Date.now() + HOLD_TTL_SECONDS * 1000).toISOString() : undefined,
    });
  } catch (error: unknown) {
    // Anything that went wrong after reserving must give the seats and points straight back,
    // or an abandoned attempt would hold inventory until the sweeper caught up.
    if (reservationId) {
      await releaseReservation(reservationId).catch((e) => console.error('RESERVATION_ROLLBACK_FAILED:', e));
      // Separately, and deliberately. release_order_inventory returns early when there is no
      // reservation row to release — which is exactly the window between claiming the coupon
      // and creating the reservation, so relying on it alone would leak a use on every failed
      // quote. Calling both is harmless: releasing a coupon twice is a no-op.
      await releaseCoupon(reservationId).catch((e) => console.error('COUPON_ROLLBACK_FAILED:', e));
    }

    // Sold out / per-account limit / points held elsewhere: all expected, all before payment.
    const expected = reservationMessage(error);
    if (expected) return NextResponse.json({ error: expected.message }, { status: expected.status });

    if (error instanceof PaymentInputError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('RAZORPAY_ORDER_ERROR:', error);
    return NextResponse.json({ error: 'Failed to create order' }, { status: 500 });
  }
}
