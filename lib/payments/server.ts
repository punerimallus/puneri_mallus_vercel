// Production wiring for the payment engine: Supabase, Razorpay, MongoDB and Resend.
// Route handlers import from here; the logic itself lives in fulfil.ts / delivery.ts.

import Razorpay from 'razorpay';
import { insertBookingWithAmountFallback, insertWithWholeRupeeFallback } from './booking-amount';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { ObjectId } from 'mongodb';
import clientPromise from '@/lib/mongodb';
import {
  sendAdminPaymentAlert,
  sendEventTicketEmail,
  sendMartSubscriptionEmail,
  sendPremiumMembershipEmail,
  sendTicketUpgradeEmail,
  siteUrl,
} from '@/lib/mail';
import { BookingInsert, FulfilmentDeps, fulfilOrder } from './fulfil';
import { DeliveryDeps, DeliveryOptions, deliverOrderEmail } from './delivery';
import { nextMartExpiry, needsCategoryPrices, passPriceLookup, sumPaid, sumExtraCharges, type CategoryPrice, type PricedPass } from './pricing';
import { whatsappConfig, whatsappEnabled, sendTicketOnWhatsApp, maskNumber, greetingFirstName } from '@/lib/whatsapp';
import { formatEventDate } from './format';
import { groupSizeOf, progressOf } from './scan';
import { fetchLogoBase64, generateTicketPdf, pdfPasses } from './ticket-pdf';
import { isComp } from './comp';
import { EventSnapshot, FulfilmentSource, GatewayPayment, IssuedTicket, OrderStatus, PaymentInputError, PaymentOrder } from './types';
import { couponError, type Coupon } from './coupons';
import { confirmInventory, expireStaleHolds, releaseInventory, reserveInventory, ReserveRequest } from './inventory';
import { completeUpgrade } from './upgrade-server';
import { upgradeDeps } from './upgrade-db';
import { signTicket } from './ticket-signature';
import { buildScanUrl } from './format';

let _supabase: SupabaseClient | null = null;
export function supabaseAdmin(): SupabaseClient {
  if (!_supabase) {
    _supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  }
  return _supabase;
}

let _razorpay: Razorpay | null = null;
export function razorpay(): Razorpay {
  if (!_razorpay) {
    _razorpay = new Razorpay({
      key_id: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID!,
      key_secret: process.env.RAZORPAY_KEY_SECRET!,
    });
  }
  return _razorpay;
}

export function baseUrl(): string {
  return process.env.NEXT_PUBLIC_BASE_URL || 'https://punerimallus.com';
}

function toGatewayPayment(p: Record<string, unknown>): GatewayPayment {
  return {
    id: String(p.id),
    order_id: String(p.order_id ?? ''),
    status: String(p.status),
    amount: Number(p.amount),
    currency: String(p.currency),
    amount_refunded: p.amount_refunded != null ? Number(p.amount_refunded) : undefined,
    error_description: (p.error_description as string | null) ?? null,
  };
}

async function must<T>(p: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw new Error(error.message);
  return data;
}

export async function getOrder(orderId: string): Promise<PaymentOrder | null> {
  return must(supabaseAdmin().from('payment_orders').select('*').eq('razorpay_order_id', orderId).maybeSingle());
}

export async function updateOrder(orderId: string, patch: Partial<PaymentOrder>): Promise<void> {
  await must(
    supabaseAdmin()
      .from('payment_orders')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('razorpay_order_id', orderId),
  );
}

/**
 * A conditional write: it only lands while the order is still in one of `expected`, and reports
 * whether it did. Every status transition that matters goes through this, so a refund arriving
 * mid-fulfilment can no longer be overwritten by a blind "set FULFILLED".
 */
export async function updateOrderIfStatus(
  orderId: string,
  expected: OrderStatus[],
  patch: Partial<PaymentOrder>,
): Promise<boolean> {
  const rows = await must(
    supabaseAdmin()
      .from('payment_orders')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('razorpay_order_id', orderId)
      .in('status', expected)
      .select('razorpay_order_id'),
  );
  return !!rows && (rows as unknown[]).length > 0;
}

export async function getEventSnapshot(eventId: string): Promise<EventSnapshot | null> {
  if (!ObjectId.isValid(eventId)) return null;
  const client = await clientPromise;
  const doc = await client.db('punerimallus').collection('events').findOne({ _id: new ObjectId(eventId) });
  if (!doc) return null;
  return {
    title: doc.title,
    date: doc.date,
    time: doc.time,
    location: doc.location,
    description: doc.description,
    memberPoints: Number(doc.memberPoints) || 0,
    nonMemberPoints: Number(doc.nonMemberPoints) || 0,
    memberDiscount: Number(doc.memberDiscount) || 0,
  };
}

const log = (message: string, extra?: unknown) => console.error(`[payments] ${message}`, extra ?? '');

/**
 * Claim a coupon for this checkout.
 *
 * The usage cap lives in the database and is checked and incremented under a row lock, so a
 * ten-use code typed by forty people in the same minute is granted exactly ten times. Anything
 * the function raises is turned into a sentence the buyer can act on; a raise this layer does
 * not recognise is a real fault and is left alone rather than dressed up as a bad code.
 */
export async function claimCoupon(req: {
  code: string;
  reservationId: string;
  userId: string | null;
  eventId: string;
  email?: string | null;
  /**
   * The ten digits of the buyer's LOGIN credential, for a personal coupon.
   *
   * Derived by the caller with credentialPhone() from the verified session — never from the
   * request body, and never from `profiles.phone_number`, which the profile form lets anyone
   * set to anyone's number. Null means the account signed in with a real address, which no
   * personal coupon accepts.
   */
  phone?: string | null;
}): Promise<Coupon> {
  const db = supabaseAdmin();
  const args = {
    p_code: req.code,
    p_reservation_id: req.reservationId,
    p_user_id: req.userId,
    p_event_id: req.eventId,
    p_email: req.email ?? null,
  };

  let { data, error } = await db.rpc('claim_coupon', { ...args, p_phone: req.phone ?? null });

  // The six-argument form is 20261218_coupon_phone_binding.sql. Until that is applied, PostgREST
  // cannot find a claim_coupon taking p_phone and answers PGRST202 — so retry without it rather
  // than fail every checkout that uses any coupon at all.
  //
  // This narrows the binding to the application check for exactly as long as the migration is
  // outstanding, which is the right trade: the order route has already refused a coupon that is
  // not this buyer's before it gets here. It is NOT a fallback for a refusal — only for the one
  // error that means "that function does not exist yet".
  if (error && (error.code === 'PGRST202' || /could not find the function|does not exist/i.test(error.message))) {
    console.warn('[coupon] claim_coupon has no p_phone yet — run supabase/migrations/20261218_coupon_phone_binding.sql');
    ({ data, error } = await db.rpc('claim_coupon', args));
  }

  if (error) {
    const friendly = couponError(error.message);
    if (friendly) throw friendly;
    throw new Error(error.message);
  }
  if (!data) throw new PaymentInputError('That coupon code is not recognised.', 404);
  return data as Coupon;
}

/** Hand a claimed coupon back. Safe from any state and safe to call more than once. */
export async function releaseCoupon(reservationId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin().rpc('release_coupon', { p_reservation_id: reservationId });
  if (error) throw new Error(error.message);
  return data === true;
}

/** The payment landed: tie the claim to the booking and record what it actually gave away. */
export async function confirmCoupon(
  reservationId: string,
  bookingId: string,
  discountAmount: number,
  freeNumbers: string[],
): Promise<boolean> {
  const { data, error } = await supabaseAdmin().rpc('confirm_coupon', {
    p_reservation_id: reservationId,
    p_booking_id: bookingId,
    p_discount_amount: discountAmount,
    p_free_numbers: freeNumbers,
  });
  if (error) throw new Error(error.message);
  return data === true;
}

/** Reserve seats, numbers and points for a checkout. Sweeps expired holds first, in its own transaction. */
export async function reserveForCheckout(req: ReserveRequest) {
  const rpc = { rpc: (fn: string, args: Record<string, unknown>) => supabaseAdmin().rpc(fn, args) };
  // Deliberately a separate call: sweeping inside the reservation could deadlock against a
  // concurrent one holding the same category.
  await expireStaleHolds(rpc).catch((e) => log('HOLD_SWEEP_FAILED', e));
  return reserveInventory(rpc, req);
}

/** Give a checkout's seats and points back (abandoned, failed, or the order never got created). */
export async function releaseReservation(reservationId: string) {
  return releaseInventory({ rpc: (fn, args) => supabaseAdmin().rpc(fn, args) }, reservationId);
}

/**
 * Send a booking's passes on WhatsApp.
 *
 * ONE function for every kind of pass — bought, upgraded, sold at a volunteer's desk, or given
 * away as a comp. What goes out is a single Meta-APPROVED template with a fixed set of
 * parameters, and the surest way to break an approved template is to have a second place that
 * builds the same message slightly differently. So there is one builder, and callers differ
 * only in where the number and the name came from.
 *
 * `to` must ALREADY be a digits-only international number. It is not re-normalised here on
 * purpose: a stored number has been through normalizeWhatsAppNumber once, and running a
 * non-Indian one through it a second time (with its leading "+" long gone) would turn a valid
 * destination into null.
 *
 * Never throws. A WhatsApp failure must not be able to undo a pass that has already been
 * issued — the caller records the outcome and the guest still has the email.
 */
export async function sendPassesOnWhatsApp(input: {
  /** Digits-only international number, e.g. "919876543210". */
  to: string | null | undefined;
  bookingId: string | null | undefined;
  /** Whose name to greet: the attendee at a desk, the guest on a comp, else the buyer. */
  name: string | null | undefined;
  event: EventSnapshot | null | undefined;
  /** Identifies this send in the log only; never sent to Meta. */
  ref: string;
}): Promise<{ status: 'SENT' | 'FAILED' | 'SKIPPED'; messageId?: string; error?: string }> {
  const cfg = whatsappEnabled() ? whatsappConfig() : null;
  if (!cfg) return { status: 'SKIPPED', error: 'WhatsApp is not configured' };
  if (!input.to || !input.bookingId) return { status: 'SKIPPED', error: 'No WhatsApp number' };

  const pdf = await renderBookingPdf(input.bookingId);
  if (!pdf) return { status: 'FAILED', error: 'Booking not found' };

  const ev = input.event;
  const res = await sendTicketOnWhatsApp(cfg, {
    to: input.to,
    buyerName: greetingFirstName(input.name, null),
    eventTitle: ev?.title || 'your event',
    eventWhen: [formatEventDate(ev?.date), ev?.time].filter(Boolean).join(', '),
    eventVenue: ev?.location || 'Pune',
    ticketsLink: siteUrl(`/tickets/${input.bookingId}`),
    bookingRef: input.bookingId.split('-')[0].toUpperCase(),
    pdf: Buffer.from(pdf.base64, 'base64'),
    filename: pdf.filename,
  });
  if (res.ok) return { status: 'SENT', messageId: res.messageId };
  log('WHATSAPP_SEND_FAILED', { ref: input.ref, code: res.code, error: res.error });
  return { status: 'FAILED', error: `${res.code ?? ''} ${res.error}`.trim() };
}

export const fulfilmentDeps: FulfilmentDeps = {
  getOrder,
  updateOrder,
  updateOrderIfStatus,

  async getOrderByPaymentId(paymentId) {
    return must(
      supabaseAdmin().from('payment_orders').select('*').eq('razorpay_payment_id', paymentId).limit(1).maybeSingle(),
    );
  },

  async claimOrder(orderId, staleBefore) {
    const now = new Date().toISOString();
    const rows = await must(
      supabaseAdmin()
        .from('payment_orders')
        .update({ status: 'PROCESSING', processing_started_at: now, updated_at: now })
        .eq('razorpay_order_id', orderId)
        .or(`status.in.(CREATED,FAILED,PAID),and(status.eq.PROCESSING,processing_started_at.lt."${staleBefore.toISOString()}")`)
        .select('*'),
    );
    return (rows as PaymentOrder[] | null)?.[0] ?? null;
  },

  async fetchPayment(paymentId) {
    return toGatewayPayment((await razorpay().payments.fetch(paymentId)) as unknown as Record<string, unknown>);
  },

  async fetchOrderPayments(orderId) {
    const res = await razorpay().orders.fetchPayments(orderId);
    return (res.items as unknown as Record<string, unknown>[]).map(toGatewayPayment);
  },

  async capturePayment(paymentId, amount, currency) {
    try {
      return toGatewayPayment(
        (await razorpay().payments.capture(paymentId, amount, currency)) as unknown as Record<string, unknown>,
      );
    } catch (e) {
      // Someone (Razorpay auto-capture, a parallel call) captured it first. Re-read and carry on.
      const latest = await fulfilmentDeps.fetchPayment(paymentId);
      if (latest.status === 'captured') return latest;
      throw e;
    }
  },

  async refundPayment(paymentId, amountPaise, reason) {
    // `speed: 'optimum'` lets Razorpay use the instant rail where the bank supports it.
    // The receipt makes the call idempotent: asking twice for the same order's refund returns
    // the existing one instead of refunding the buyer a second time.
    const res = (await razorpay().payments.refund(paymentId, {
      amount: amountPaise,
      speed: 'optimum',
      receipt: `auto_${paymentId}`.slice(0, 40),
      notes: { reason: reason.slice(0, 200), source: 'auto-undeliverable' },
    } as never)) as unknown as { id?: string };
    return res?.id ? { id: String(res.id) } : null;
  },

  async confirmReservation(reservationId) {
    return confirmInventory({ rpc: (fn, args) => supabaseAdmin().rpc(fn, args) }, reservationId);
  },

  async releaseReservation(reservationId) {
    return releaseInventory({ rpc: (fn, args) => supabaseAdmin().rpc(fn, args) }, reservationId);
  },

  async upsertBooking(row: BookingInsert) {
    const db = supabaseAdmin();
    const existing = await must(
      db.from('ticket_bookings').select('id').eq('razorpay_order_id', row.razorpay_order_id).limit(1).maybeSingle(),
    );
    if (existing) return (existing as { id: string }).id;
    const { data, error } = await insertBookingWithAmountFallback<BookingInsert, { id: string }>(row, (r) =>
      db.from('ticket_bookings').insert(r).select('id').single(),
    );
    if (error) {
      if (error.code === '23505') {
        const again = await must(
          db.from('ticket_bookings').select('id').eq('razorpay_order_id', row.razorpay_order_id).limit(1).single(),
        );
        return (again as { id: string }).id;
      }
      throw new Error(error.message);
    }
    return data!.id;
  },

  async setBookingStatus(bookingId, status) {
    const db = supabaseAdmin();
    // An admin may have deleted the booking row by hand. Nothing is left to void, and failing here would make Razorpay
    // retry the refund webhook for days.
    const booking = await must(db.from('ticket_bookings').select('tickets_data').eq('id', bookingId).maybeSingle());
    if (!booking) return;
    const tickets = ((booking as { tickets_data: { status: string }[] | null }).tickets_data || []).map((t) => ({
      ...t,
      status: status === 'REFUNDED' ? 'REFUNDED' : t.status,
    }));
    await must(db.from('ticket_bookings').update({ status, tickets_data: tickets }).eq('id', bookingId));
  },

  async claimLoyaltyReversal(orderId) {
    const { data, error } = await supabaseAdmin()
      .from('payment_orders')
      .update({ loyalty_reversed: true })
      .eq('razorpay_order_id', orderId)
      .eq('loyalty_applied', true)
      .eq('loyalty_reversed', false)
      .select('razorpay_order_id');
    if (error) throw new Error(error.message);
    return !!data && data.length > 0;
  },

  async adjustLoyalty(userId, delta) {
    await must(supabaseAdmin().rpc('adjust_loyalty_points', { p_user_id: userId, p_delta: Math.round(delta) }));
  },

  async hasOtherFulfilledMembership(userId, excludingOrderId) {
    const { count, error } = await supabaseAdmin()
      .from('payment_orders')
      .select('razorpay_order_id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('payment_type', 'LIFETIME')
      .eq('status', 'FULFILLED')
      .neq('razorpay_order_id', excludingOrderId);
    if (error) throw new Error(error.message);
    return (count || 0) > 0;
  },

  async activateMembership(order, paymentId) {
    const db = supabaseAdmin();
    await must(db.from('profiles').update({ is_member: true, mart_unlocked: true }).eq('id', order.user_id));
    const updated = await must(
      db.from('memberships').update({ status: 'ACTIVE', payment_id: paymentId }).eq('user_id', order.user_id).select('user_id'),
    );
    if (!updated || (updated as unknown[]).length === 0) {
      await must(
        db.from('memberships').insert({ user_id: order.user_id, email: order.receipt_email, status: 'ACTIVE', payment_id: paymentId }),
      );
    }
  },

  async activateMart(order, paymentId) {
    const db = supabaseAdmin();
    const current = (await must(
      db.from('mart_subscriptions').select('expires_at, last_payment_id, plan').eq('user_id', order.user_id).maybeSingle(),
    )) as { expires_at: string | null; last_payment_id: string | null; plan: string | null } | null;

    // Already applied by an earlier attempt that crashed before marking the order fulfilled.
    if (current?.last_payment_id === paymentId) return;

    const expiresAt = nextMartExpiry(order.plan, current?.expires_at ?? null, new Date());
    await must(
      db.from('mart_subscriptions').upsert(
        {
          user_id: order.user_id,
          plan: order.plan,
          status: 'ACTIVE',
          expires_at: expiresAt ? expiresAt.toISOString() : null,
          last_payment_id: paymentId,
        },
        { onConflict: 'user_id' },
      ),
    );
    await must(db.from('profiles').update({ mart_unlocked: true }).eq('id', order.user_id));
  },

  async recordLedger(order, paymentId, status) {
    const db = supabaseAdmin();
    if (status === 'REFUNDED') {
      await must(db.from('payments').update({ status: 'REFUNDED' }).eq('razorpay_payment_id', paymentId));
      return;
    }
    const existing = await must(
      db.from('payments').select('razorpay_payment_id').eq('razorpay_payment_id', paymentId).limit(1).maybeSingle(),
    );
    if (existing) return;
    const profile = (await must(
      db.from('profiles').select('email, phone_number').eq('id', order.user_id).maybeSingle(),
    )) as { email: string | null; phone_number: string | null } | null;

    // payments.user_id is a NOT NULL foreign key to profiles(id), so with no profile row this
    // insert raises and takes the whole fulfilment down with it - after the card was charged,
    // and before the passes are emailed. The checkout refuses this case up front, so reaching
    // here means the profile was deleted between paying and fulfilling.
    //
    // Delivering the tickets matters more than the ledger row. payment_orders already holds
    // the payment id, the amount and the status, so nothing about the money is lost; what is
    // missing is one row in the admin's reporting view. It is skipped loudly rather than
    // silently: an alert goes out, and ledger_recorded stays false so it can be added by hand.
    if (!profile) {
      console.error('LEDGER_SKIPPED_NO_PROFILE:', {
        orderId: order.razorpay_order_id, paymentId, userId: order.user_id, amount: order.base_amount,
      });
      await sendAdminPaymentAlert(
        'Payment not recorded in the ledger',
        `Order ${order.razorpay_order_id} (payment ${paymentId}, Rs.${order.base_amount}) was delivered, but the buyer `
        + `has no profile row so it could not be written to the payments ledger. Add it by hand if you need the figure to `
        + `reconcile. User id: ${order.user_id}.`,
      ).catch(() => undefined);
      return;
    }

    const ledgerRow = {
      user_id: order.user_id,
      email: order.receipt_email || profile?.email,
      phone_number: profile?.phone_number || '',
      razorpay_order_id: order.razorpay_order_id,
      razorpay_payment_id: paymentId,
      payment_type: order.payment_type,
      plan: order.plan || 'NONE',
      amount: order.base_amount,
      status: 'SUCCESS',
    };
    const { error: ledgerErr } = await insertWithWholeRupeeFallback(ledgerRow, 'amount', (r) =>
      db.from('payments').insert(r).select('razorpay_payment_id').maybeSingle(),
    );
    if (ledgerErr) throw new Error(ledgerErr.message);
  },

  async confirmCoupon(reservationId, bookingId, discount, freeNumbers) {
    return confirmCoupon(reservationId, bookingId, discount, freeNumbers);
  },

  /**
   * Finish a paid upgrade. All the ordering and idempotency rules live in upgrade-server.ts;
   * this only supplies the database.
   */
  async completeUpgrade(order, paymentId) {
    const out = await completeUpgrade(order, paymentId, upgradeDeps(supabaseAdmin(), log));
    log('UPGRADE_COMPLETED', {
      orderId: order.razorpay_order_id,
      bookingId: out.bookingId,
      from: out.from,
      to: out.to,
      changed: out.changed,
      seatFreed: out.seatFreed,
    });
    return out.bookingId;
  },

  async alertAdmin(subject, body) {
    await sendAdminPaymentAlert(subject, body);
  },

  log,
  now: () => new Date(),
};

async function buildAndSendTickets(
  bookingId: string,
  to: string,
  tickets: { categoryName: string; ticketNumber: string; unitPrice: number; groupSize?: number; groupSeats?: string[]; free?: boolean; couponCode?: string }[],
  event: EventSnapshot | null,
  pointsApplied: number,
  totalAmount: number,
  payment?: { orderId?: string | null; paymentId?: string | null; totalPaidPaise?: number | null; extraCharge?: number | null; paidAt?: Date | string | null },
  /** Given, not sold: the PDF then prints no receipt page. Only the comp path passes this. */
  complimentary?: boolean,
) {
  const logo = await fetchLogoBase64(baseUrl());
  const pdf = await generateTicketPdf({
    bookingId,
    purchaserEmail: to,
    event,
    tickets,
    pointsApplied,
    logoBase64: logo,
    baseUrl: baseUrl(),
    payment,
    complimentary,
    signTicket,
  });
  // The email states what was actually charged (including the gateway fee) when we know it.
  const paid = payment?.totalPaidPaise ? payment.totalPaidPaise / 100 : totalAmount;
  // The same flag the PDF reads: a given pass has no receipt page and no "Total paid" line.
  await sendEventTicketEmail(to, bookingId, tickets, paid, pdf, event, complimentary);
}

/**
 * Per-pass prices for a booking, reading the categories only when the cart cannot price
 * everything. All the actual rules live in pricing.ts; this is the query around them.
 */
async function passPrices(
  db: ReturnType<typeof supabaseAdmin>,
  eventId: string | null,
  cart: readonly { categoryId: string; name: string; unitPrice: number }[] | null | undefined,
  tickets: readonly PricedPass[],
): Promise<(pass: PricedPass) => number> {
  if (!eventId || !needsCategoryPrices(cart, tickets)) return passPriceLookup(cart);
  const categories = ((await must(
    db.from('event_ticket_categories').select('id, name, price').eq('event_id', eventId),
  )) || []) as CategoryPrice[];
  return passPriceLookup(cart, categories);
}

export const deliveryDeps: DeliveryDeps = {
  getOrder,
  updateOrder,

  async sendTicketEmail(order, to) {
    const booking = (await must(
      supabaseAdmin().from('ticket_bookings').select('id, tickets_data').eq('id', order.booking_id).single(),
    )) as { id: string; tickets_data: { categoryId?: string; categoryName: string; ticketNumber: string; groupSize?: number; groupSeats?: string[]; free?: boolean; couponCode?: string }[] };
    const priceOf = await passPrices(supabaseAdmin(), order.event_id, order.cart, booking.tickets_data || []);
    const tickets = (booking.tickets_data || []).map((t) => ({ ...t, unitPrice: priceOf(t) }));
    // Every order on the booking, not just this one: a surcharge was added by whichever
    // upgrade carried it, and this delivery may well be for a different order entirely.
    //
    // Deliberately not fatal. This is the live delivery path for ORDINARY sales, where the
    // answer is almost always no extra charge and an unchanged total. Letting a failed read
    // here throw would mark a perfectly good ticket email FAILED over a receipt line that is
    // zero on every booking except an upgraded one. This is not papering over a missing
    // column: the fallback is exactly how this function behaved before the line existed.
    let allOrders: {
      status?: string | null;
      cart?: { upgradeSurcharge?: number; upgradeAdjustment?: number }[] | null;
      amount_paise?: number | null;
    }[] = [];
    try {
      const { data, error } = await supabaseAdmin()
        .from('payment_orders').select('status, cart, amount_paise').eq('booking_id', booking.id);
      if (error) throw new Error(error.message);
      allOrders = (data || []) as typeof allOrders;
    } catch (e) {
      console.error('RECEIPT_ORDERS_READ_FAILED:', booking.id, e);
    }
    await buildAndSendTickets(booking.id, to, tickets, order.event_snapshot, order.points_to_redeem, order.base_amount, {
      orderId: order.razorpay_order_id,
      paymentId: order.razorpay_payment_id,
      totalPaidPaise: sumPaid(allOrders) || order.amount_paise,
      extraCharge: sumExtraCharges(allOrders),
      paidAt: order.fulfilled_at,
    });
  },

  /**
   * "Congratulations, your ticket has been upgraded."
   *
   * Prices the passes from the CATEGORIES rather than from the order's cart, unlike the passes
   * email above. An upgrade order's cart holds one line for the difference paid, not the value
   * of everything the buyer holds, so pricing from it would print the whole booking at the
   * upgrade price. The categories are the only source that knows what each pass is worth.
   *
   * Sends the whole booking as it now stands. The retired pass is already REFUNDED, so it is
   * filtered out here and simply absent from the PDF they keep.
   */
  async sendUpgradeEmail(order, to) {
    const db = supabaseAdmin();
    const booking = (await must(
      db.from('ticket_bookings').select('id, tickets_data').eq('id', order.booking_id).single(),
    )) as { id: string; tickets_data: IssuedTicket[] | null };

    const swap = (await must(
      db.from('ticket_upgrades')
        .select('from_ticket_number, to_ticket_number')
        .eq('razorpay_order_id', order.razorpay_order_id)
        .limit(1)
        .maybeSingle(),
    )) as { from_ticket_number: string; to_ticket_number: string } | null;
    if (!swap) throw new Error(`No upgrade was recorded for ${order.razorpay_order_id}`);

    const categories = ((await must(
      db.from('event_ticket_categories').select('id, name, price').eq('event_id', order.event_id),
    )) || []) as { id: string; name: string; price: number }[];
    const byId = new Map(categories.map((c) => [String(c.id), Number(c.price) || 0]));
    const byName = new Map(categories.map((c) => [c.name, Number(c.price) || 0]));

    const live = (booking.tickets_data || []).filter((t) => t.status !== 'REFUNDED');
    const tickets = live.map((t) => ({
      ...t,
      unitPrice: t.free ? 0 : (t.categoryId !== undefined ? byId.get(String(t.categoryId)) : undefined) ?? byName.get(t.categoryName) ?? 0,
    }));

    // The receipt in this PDF lists every pass they now hold, so its total has to be
    // everything they have paid for the booking — not just this upgrade's top-up, which would
    // print a total below its own subtotal.
    const bookingOrders = ((await must(
      db.from('payment_orders').select('status, amount_paise, cart').eq('booking_id', order.booking_id),
    )) || []) as {
      status?: string | null;
      amount_paise?: number | null;
      cart?: { upgradeSurcharge?: number; upgradeAdjustment?: number }[] | null;
    }[];
    const paidPaise = sumPaid(bookingOrders);

    const fresh = live.find((t) => t.ticketNumber === swap.to_ticket_number);
    const retired = (booking.tickets_data || []).find((t) => t.ticketNumber === swap.from_ticket_number);

    const logo = await fetchLogoBase64(baseUrl());
    const pdf = await generateTicketPdf({
      bookingId: booking.id,
      purchaserEmail: to,
      event: order.event_snapshot,
      tickets,
      pointsApplied: 0,
      logoBase64: logo,
      baseUrl: baseUrl(),
      payment: {
        orderId: order.razorpay_order_id,
        paymentId: order.razorpay_payment_id,
        totalPaidPaise: paidPaise || order.amount_paise,
        extraCharge: sumExtraCharges(bookingOrders),
        paidAt: order.fulfilled_at,
      },
      signTicket,
    });

    await sendTicketUpgradeEmail(
      to,
      booking.id,
      {
        from: swap.from_ticket_number,
        fromCategory: retired?.categoryName || 'your previous category',
        to: swap.to_ticket_number,
        toCategory: fresh?.categoryName || 'your new category',
        amountPaid: order.amount_paise / 100,
      },
      tickets,
      pdf,
      order.event_snapshot,
    );
  },

  async sendTicketWhatsApp(order) {
    // Checked before the profile read below, not after: an order with nothing to send to must
    // not cost a query.
    if (!order.whatsapp_to || !order.booking_id) return { status: 'SKIPPED', error: 'No WhatsApp number on the order' };
    // Never read on an agent sale. The order belongs to the VOLUNTEER who paid, so this profile
    // is theirs — and the attendee's name is OPTIONAL at the desk, so keying this on
    // `attendee_name` instead would quietly bring the bug back: a blank name would fall through
    // to the seller and greet Anjali as Ravi. Keyed on agent_email, a nameless agent sale gets
    // "Hi there", which is right. It also saves a query on every sale a desk makes.
    const profile = !order.agent_email && order.user_id
      ? ((await supabaseAdmin().from('profiles').select('full_name').eq('id', order.user_id).maybeSingle()).data as { full_name: string | null } | null)
      : null;
    return sendPassesOnWhatsApp({
      to: order.whatsapp_to,
      bookingId: order.booking_id,
      // The attendee the agent typed in, when there is one; otherwise the buyer's own profile.
      name: order.attendee_name || profile?.full_name,
      event: order.event_snapshot,
      ref: order.razorpay_order_id,
    });
  },

  async sendMembershipEmail(to, orderId, paymentId) {
    await sendPremiumMembershipEmail(to, orderId, paymentId);
  },

  async sendMartEmail(to, plan, orderId, paymentId) {
    await sendMartSubscriptionEmail(to, plan, orderId, paymentId);
  },

  async markBookingEmail(bookingId, status, attempts, at) {
    await must(
      supabaseAdmin()
        .from('ticket_bookings')
        .update({ email_status: status, email_attempts: attempts, last_emailed_at: at })
        .eq('id', bookingId),
    );
  },

  log,
  now: () => new Date(),
};

/**
 * Fulfil, then send the email. Used by every entry point. Pass `defer` (Next's
 * `after`) from request handlers so the PDF + email run after the response is
 * sent: the browser isn't kept waiting and Razorpay's 5s webhook timeout isn't hit.
 */
export async function fulfilAndDeliver(
  orderId: string,
  paymentId: string | null,
  source: FulfilmentSource,
  opts: { defer?: (task: () => Promise<unknown>) => void } = {},
) {
  const result = await fulfilOrder(orderId, { paymentId, source }, fulfilmentDeps);
  let email: Awaited<ReturnType<typeof deliverOrderEmail>> | null = null;
  if (result.outcome === 'FULFILLED' || result.outcome === 'ALREADY_FULFILLED') {
    const send = () =>
      deliverOrderEmail(orderId, deliveryDeps).catch((e) => {
        log('EMAIL_DELIVERY_CRASH', e);
        return { status: 'FAILED' as const, error: String(e) };
      });
    if (opts.defer) opts.defer(send);
    else email = await send();
  }
  return { ...result, email };
}

export async function resendOrderEmail(orderId: string, opts: DeliveryOptions) {
  return deliverOrderEmail(orderId, deliveryDeps, { force: true, ...opts });
}

/**
 * Resend passes for a booking. Bookings made through the new flow go through
 * their payment_orders row; older bookings are rebuilt from the booking itself.
 */
export async function resendBooking(bookingId: string, opts: { overrideEmail?: string; minIntervalMs?: number } = {}) {
  const db = supabaseAdmin();
  const order = (await must(
    // The original purchase, not a later upgrade: a resend is a request for the passes, whereas
    // the upgrade order's email is the congratulations note about one of them.
    db.from('payment_orders').select('razorpay_order_id').eq('booking_id', bookingId).order('created_at', { ascending: true }).limit(1).maybeSingle(),
  )) as { razorpay_order_id: string } | null;
  if (order) {
    const res = await resendOrderEmail(order.razorpay_order_id, opts);
    if (res.status === 'SENT' && opts.overrideEmail) {
      await must(db.from('ticket_bookings').update({ email: opts.overrideEmail }).eq('id', bookingId));
    }
    return res;
  }

  const booking = (await must(db.from('ticket_bookings').select('*').eq('id', bookingId).maybeSingle())) as {
    id: string;
    email: string | null;
    event_id: string;
    amount_paid: number;
    status?: string;
    source?: string | null;
    last_emailed_at?: string | null;
    email_attempts?: number;
    tickets_data: { categoryId?: string; categoryName: string; ticketNumber: string }[];
  } | null;
  if (!booking) return { status: 'NOT_READY' as const };
  if (booking.status === 'REFUNDED') return { status: 'NOT_READY' as const, error: 'Booking was refunded' };
  if (opts.minIntervalMs && booking.last_emailed_at && Date.now() - new Date(booking.last_emailed_at).getTime() < opts.minIntervalMs) {
    return { status: 'RATE_LIMITED' as const };
  }
  const to = (opts.overrideEmail || booking.email || '').trim();
  if (!to) return { status: 'SKIPPED' as const };

  const categories = ((await must(db.from('event_ticket_categories').select('id, name, price').eq('event_id', booking.event_id))) ||
    []) as { id: string; name: string; price: number }[];
  const byId = new Map(categories.map((c) => [c.id, c.price]));
  const byName = new Map(categories.map((c) => [c.name, c.price]));
  const tickets = (booking.tickets_data || []).map((t) => ({
    ...t,
    // See above: a pass a coupon gave away is worth nothing whatever its category costs.
    unitPrice: (t as { free?: boolean }).free
      ? 0
      : (t.categoryId !== undefined ? byId.get(t.categoryId) : undefined) ?? byName.get(t.categoryName) ?? 0,
  }));
  const attempts = (booking.email_attempts || 0) + 1;
  const at = new Date().toISOString();
  try {
    // This branch IS the comp path: a complimentary booking has no payment_orders row, which is
    // why the branch above returned early for every sale. Reading the source anyway rather than
    // assuming it - a sale whose order row was lost would land here too, and it keeps its receipt.
    await buildAndSendTickets(booking.id, to, tickets, await getEventSnapshot(booking.event_id), 0, booking.amount_paid, undefined, isComp(booking.source));
    await deliveryDeps.markBookingEmail(booking.id, 'SENT', attempts, at);
    if (opts.overrideEmail) await must(db.from('ticket_bookings').update({ email: to }).eq('id', booking.id));
    return { status: 'SENT' as const };
  } catch (e) {
    await deliveryDeps.markBookingEmail(booking.id, 'FAILED', attempts, at).catch(() => undefined);
    return { status: 'FAILED' as const, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface BookingView {
  id: string;
  email: string | null;
  status: string;
  createdAt: string | null;
  eventId: string;
  tickets: {
    categoryId?: string;
    categoryName: string;
    ticketNumber: string;
    unitPrice: number;
    status: 'ISSUED' | 'CHECKED_IN' | 'REFUNDED';
    /** People this one pass admits at the gate. */
    groupSize: number;
    admitted: number;
    /** Given by a coupon rather than bought, and the code that gave it. */
    free: boolean;
    couponCode?: string;
    /** Bought as part of a group ticket, and which one. */
    group?: boolean;
    groupName?: string;
    /** The seats one group pass stands for, so the buyer can see all of what they paid for. */
    groupSeats?: string[];
    /**
     * Set only on a pass that was upgraded away, naming the pass that replaced it. An upgraded
     * pass and a refunded one both read REFUNDED, and only this tells them apart — which matters,
     * because calling an upgrade a refund tells the buyer they got money back when they paid more.
     */
    upgradedTo?: string;
    /** The signed link this pass's QR encodes. Built here because signing needs a server secret. */
    scanUrl: string;
  }[];
  event: EventSnapshot | null;
  pointsApplied: number;
  /** Rupees actually charged including the gateway fee, when known (otherwise derived from the passes). */
  totalPaidPaise: number | null;
  /** Rupees the box office added on top of the passes' list prices. Zero on an ordinary booking. */
  extraCharge: number;
  payment: { orderId: string | null; paymentId: string | null; paidAt: string | null };
  /** Only reports what really happened: nothing is claimed unless the message was accepted by WhatsApp. */
  whatsapp: { optedIn: boolean; status: 'SENT' | 'FAILED' | 'SKIPPED' | null; to: string };
  /**
   * Given, not sold - `ticket_bookings.source` is COMP. The PDF prints no receipt page for one;
   * see `complimentary` on TicketPdfInput for why that is read from the source and not the price.
   */
  complimentary: boolean;
}

/** Everything the ticket page and the PDF download need for one booking, in one shape. */
export async function loadBookingView(bookingId: string): Promise<(BookingView & { userId: string | null }) | null> {
  const db = supabaseAdmin();
  const booking = (await must(db.from('ticket_bookings').select('*').eq('id', bookingId).maybeSingle())) as {
    id: string;
    user_id: string | null;
    email: string | null;
    event_id: string;
    status?: string;
    created_at?: string | null;
    source?: string | null;
    tickets_data: { categoryId?: string; categoryName: string; ticketNumber: string; status?: 'ISSUED' | 'CHECKED_IN' | 'REFUNDED'; groupSize?: number; admitted?: number; free?: boolean; couponCode?: string; group?: boolean; groupName?: string; groupSeats?: string[]; upgradedTo?: string }[] | null;
  } | null;
  if (!booking) return null;

  // EVERY order for this booking, oldest first.
  //
  // The FIRST one is the original purchase, and it alone decides the per-pass prices, the
  // points, the WhatsApp opt-in and the payment reference. The TOTAL is a different question:
  // an upgrade is a second charge against the same booking, so the amount paid is all of them
  // added up. Reporting only the first told a buyer who had paid 1049 and then 972.96 that
  // they paid 1049 — printed on a receipt that listed the dearer pass they had upgraded to, so
  // the subtotal came out ABOVE the total with nothing in between to explain it.
  const orders = ((await must(
    db.from('payment_orders').select('*').eq('booking_id', bookingId).order('created_at', { ascending: true }),
  )) || []) as PaymentOrder[];
  const order = orders[0] ?? null;
  const paidPaise = sumPaid(orders);

  const priceOf = await passPrices(db, booking.event_id, order?.cart, booking.tickets_data || []);

  return {
    id: booking.id,
    userId: booking.user_id,
    email: booking.email,
    status: booking.status || 'CONFIRMED',
    createdAt: booking.created_at ?? null,
    eventId: booking.event_id,
    tickets: (booking.tickets_data || []).map((t) => ({
      categoryId: t.categoryId,
      categoryName: t.categoryName,
      ticketNumber: t.ticketNumber,
      unitPrice: priceOf(t),
      free: t.free === true,
      couponCode: t.couponCode,
      group: t.group === true ? true : undefined,
      groupName: t.groupName,
      groupSeats: t.groupSeats,
      // Carried through so a caller can tell an upgraded pass from a genuinely refunded one.
      // Both read REFUNDED, but only one of them means the buyer got money back.
      upgradedTo: t.upgradedTo,
      status: t.status || 'ISSUED',
      groupSize: groupSizeOf(t.groupSize),
      admitted: progressOf({ status: t.status || 'ISSUED', groupSize: t.groupSize, admitted: t.admitted }).admitted,
      scanUrl: buildScanUrl(baseUrl(), booking.id, t.ticketNumber, signTicket(booking.id, t.ticketNumber)),
    })),
    event: order?.event_snapshot ?? (await getEventSnapshot(booking.event_id)),
    pointsApplied: order?.points_to_redeem ?? 0,
    totalPaidPaise: paidPaise || order?.amount_paise || null,
    // What the box office added on top across the whole booking. Separate from the total so
    // the receipt can name it instead of hiding it inside the gateway fee.
    extraCharge: sumExtraCharges(orders),
    whatsapp: { optedIn: !!order?.whatsapp_opt_in, status: order?.whatsapp_status ?? null, to: maskNumber(order?.whatsapp_to) },
    // Same test checkCompDeletable makes, and the same default: the column is NOT NULL DEFAULT
    // 'SALE', but a row read through an older client can still arrive without it.
    complimentary: isComp(booking.source),
    payment: {
      orderId: order?.razorpay_order_id ?? null,
      paymentId: order?.razorpay_payment_id ?? null,
      paidAt: (order?.fulfilled_at as string | null | undefined) ?? booking.created_at ?? null,
    },
  };
}

/** Builds the ticket PDF for a booking, exactly as it is emailed. Returns null if the booking doesn't exist. */
export async function renderBookingPdf(bookingId: string): Promise<{ base64: string; filename: string } | null> {
  const view = await loadBookingView(bookingId);
  if (!view) return null;
  const base64 = await generateTicketPdf({
    bookingId: view.id,
    purchaserEmail: view.email || '',
    event: view.event,
    tickets: pdfPasses(view.tickets).map((t) => ({ categoryName: t.categoryName, ticketNumber: t.ticketNumber, unitPrice: t.unitPrice, status: t.status, groupSize: t.groupSize, groupSeats: t.groupSeats, admitted: t.admitted, free: t.free, couponCode: t.couponCode })),
    pointsApplied: view.pointsApplied,
    logoBase64: await fetchLogoBase64(baseUrl()),
    baseUrl: baseUrl(),
    payment: { ...view.payment, totalPaidPaise: view.totalPaidPaise, extraCharge: view.extraCharge },
    complimentary: view.complimentary,
    signTicket,
  });
  return { base64, filename: `puneri-mallus-tickets-${view.id.split('-')[0]}.pdf` };
}

export interface BookingSummary {
  id: string;
  eventId: string;
  eventTitle: string;
  eventDate: string | null;
  eventTime: string | null;
  eventLocation: string | null;
  status: string;
  passes: number;
  /** Rupees charged including the gateway fee when known. */
  totalPaid: number;
  createdAt: string | null;
}

/** A customer's own bookings, newest first, for the "My Tickets" lists. Only confirmed or refunded bookings appear. */
export async function listUserBookings(userId: string, limit = 50): Promise<BookingSummary[]> {
  const db = supabaseAdmin();
  const bookings = ((await must(
    db.from('ticket_bookings').select('id, event_id, status, created_at, amount_paid, tickets_data').eq('user_id', userId).order('created_at', { ascending: false }).limit(limit),
  )) || []) as { id: string; event_id: string; status: string | null; created_at: string | null; amount_paid: number | null; tickets_data: unknown[] | null }[];
  if (!bookings.length) return [];

  const orders = ((await must(
    db.from('payment_orders')
      .select('booking_id, amount_paise, event_snapshot, created_at, status')
      .in('booking_id', bookings.map((b) => b.id))
      .order('created_at', { ascending: true }),
  )) || []) as { booking_id: string; amount_paise: number | null; event_snapshot: EventSnapshot | null; status?: string | null }[];
  // Every order a booking has, so its total can be the sum of them.
  const ordersByBooking = new Map<string, typeof orders>();
  for (const o of orders) {
    const list = ordersByBooking.get(o.booking_id);
    if (list) list.push(o);
    else ordersByBooking.set(o.booking_id, [o]);
  }
  // The FIRST order for each booking, not whichever one the query happened to return last. A
  // booking that has been upgraded has more than one, and an upgrade's amount is the price
  // DIFFERENCE alone — letting it win showed a twenty-rupee top-up where the booking total goes.
  const orderByBooking = new Map<string, (typeof orders)[number]>();
  for (const o of orders) if (!orderByBooking.has(o.booking_id)) orderByBooking.set(o.booking_id, o);

  // Older bookings have no saved snapshot; read their events once each.
  const snapshots = new Map<string, EventSnapshot | null>();
  for (const b of bookings) {
    const fromOrder = orderByBooking.get(b.id)?.event_snapshot;
    if (fromOrder) snapshots.set(b.event_id, fromOrder);
  }
  for (const eventId of new Set(bookings.map((b) => b.event_id))) {
    if (!snapshots.has(eventId)) snapshots.set(eventId, await getEventSnapshot(eventId).catch(() => null));
  }

  return bookings.map((b) => {
    const order = orderByBooking.get(b.id);
    const ev = snapshots.get(b.event_id);
    return {
      id: b.id,
      eventId: b.event_id,
      eventTitle: ev?.title || 'Event',
      eventDate: ev?.date ?? null,
      eventTime: ev?.time ?? null,
      eventLocation: ev?.location ?? null,
      status: b.status || 'CONFIRMED',
      // Live passes only. One that was upgraded away stays on the booking so the gate can still
      // recognise its old QR, but counting it here would tell the buyer they hold two passes
      // when the first stopped working the moment they upgraded it.
      passes: Array.isArray(b.tickets_data)
        ? (b.tickets_data as { status?: string }[]).filter((t) => t?.status !== 'REFUNDED').length
        : 0,
      // Everything charged against this booking, upgrades included. The first order alone
      // under-reported it the moment anybody upgraded.
      totalPaid: sumPaid(ordersByBooking.get(b.id) || []) / 100 || (order?.amount_paise ? order.amount_paise / 100 : Number(b.amount_paid) || 0),
      createdAt: b.created_at,
    };
  });
}
