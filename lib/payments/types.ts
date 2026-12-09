// Shared payment types. Kept free of Next/Supabase imports so the fulfilment
// logic can be unit tested with in-memory fakes.

/**
 * TICKET_UPGRADE is a sale of the DIFFERENCE between two categories, not of a ticket. It
 * reserves one seat in the target category the ordinary way and, once paid, swaps the buyer's
 * pass over and gives the old seat back. It is a payment type of its own so that the webhook,
 * the status poll and the five-minute reconcile all treat it like any other payment — which is
 * what makes "paid, then closed the tab" complete correctly here too.
 */
export type PaymentType = 'EVENT_TICKET' | 'LIFETIME' | 'MART' | 'TICKET_UPGRADE';
export type MartPlan = 'MONTHLY' | 'YEARLY' | 'LIFETIME';

export type OrderStatus =
  | 'CREATED'            // Razorpay order exists, no confirmed payment yet
  | 'FAILED'             // last attempt failed; the user may still retry and pay
  | 'PROCESSING'         // one worker is fulfilling it right now
  | 'PAID'               // payment confirmed but a fulfilment step errored; retried automatically
  | 'FULFILLED'          // tickets / membership / mart access delivered
  | 'NEEDS_ATTENTION'    // money taken but we could not deliver (sold out, amount mismatch, duplicate)
  | 'REFUND_INITIATED'   // undeliverable, so we asked Razorpay to refund it automatically
  | 'REFUNDED'
  | 'PARTIALLY_REFUNDED';

export type FulfilmentSource = 'CLIENT' | 'WEBHOOK' | 'RECONCILE' | 'STATUS_POLL';

export interface CartLine {
  categoryId: string;
  name: string;
  prefix: string;
  qty: number;
  unitPrice: number; // rupees, after member discount, before gateway fee
  /**
   * How many digits a pass number is padded to, fixed at checkout from the category's capacity
   * so every pass in a category is the same width: GEN-001 at capacity 100, GEN-0001 at 1000.
   * Absent means three.
   */
  numberWidth?: number;
  /** A line added by a coupon, priced at zero. See lib/payments/coupons.ts. */
  free?: boolean;
  /** One unit of this bundle offer. Set only on bundle lines. */
  bundleId?: string;
  bundleName?: string;
  /** Stamped on the seats this unit takes, so the two account allowances stay apart. */
  bundleRef?: string;
  /** The coupon that added it. */
  couponCode?: string;
  /**
   * On a TICKET_UPGRADE order only: the pass being replaced and the category it is leaving.
   *
   * Carried on the cart line because the line already holds the TARGET category's prefix and
   * number width, so buildIssuedTickets formats the new pass number correctly with no special
   * case. These two fields are the only thing it does not already know.
   */
  upgradeFrom?: string;
  upgradeFromCategoryId?: string;
  /**
   * The two numbers that produced this upgrade's price, carried so the audit row can keep
   * them. unitPrice is only their RESULT; once the category prices move, a result on its own
   * can no longer be explained. Recording the parts is what makes a quote answerable months
   * later, which is the whole reason ticket_upgrades has columns for them.
   */
  upgradeDifference?: number;
  upgradeAdjustment?: number;
  /**
   * An extra charge the box office added to this one upgrade, in rupees.
   *
   * Separate from upgradeAdjustment, which is the organiser's standing rule for the pair of
   * categories. The audit row stores the two added together, because what priced the upgrade
   * is their sum; keeping them apart here is what makes that sum explainable afterwards.
   */
  upgradeSurcharge?: number;
  /**
   * Who operated the tool, for the audit row.
   *
   * Set by the server from the session, never from the request body: the browser does not get
   * to choose what the audit says about it. Absent means the buyer acted on their own booking.
   */
  upgradeActor?: 'CUSTOMER' | 'ADMIN';
  upgradeActorEmail?: string;
  upgradeActorId?: string;
}

export interface EventSnapshot {
  title?: string;
  date?: string;
  time?: string;
  location?: string;
  /** The admin's own points about the event. Printed on the pass; see ticketNotes(). */
  description?: string;
  memberPoints?: number;
  nonMemberPoints?: number;
  memberDiscount?: number;
}

export interface IssuedTicket {
  /** Which category this pass came from. Prices and voiding key off this rather than the name,
   *  so renaming a category can no longer orphan a pass. Absent on older passes. */
  categoryId?: string;
  categoryName: string;
  ticketNumber: string;
  status: 'ISSUED' | 'CHECKED_IN' | 'REFUNDED';
  /**
   * Given away by a coupon rather than paid for.
   *
   * Carried on the pass itself, not inferred from the price, because the price is looked up by
   * category and a coupon puts a free pass in the SAME category as the paid ones — one lookup,
   * two answers. The flag is the only thing that can tell them apart afterwards, on the
   * receipt, on the PDF and in the box office.
   */
  free?: boolean;
  /** Bought as part of a group ticket, and which one. Counted on the group allowance, not the individual one. */
  group?: boolean;
  groupName?: string;
  /** People this one pass admits at the gate. Absent means one. */
  groupSize?: number;
  /**
   * Every seat this group pass holds, by pass number.
   *
   * A group of five takes REGULAR-055 to REGULAR-059 but prints ONE pass, numbered after the
   * first of them. Without this the buyer's PDF shows a single number for five seats they paid
   * for, and nothing anywhere tells them which five — so the pass reads as one ticket. The
   * numbers are recorded rather than derived because the allocator takes the lowest FREE seats,
   * which after a void or a refund are not always consecutive.
   */
  groupSeats?: string[];
  /** The coupon that gave it, for the box office. Only set on a free pass. */
  couponCode?: string;
  /**
   * Upgrades, carried on both halves of the swap.
   *
   * An upgraded pass keeps `status: 'REFUNDED'` so that every guard which already refuses a
   * voided pass refuses this one too, unchanged — the gate, the PDF, the resend, the box
   * office. These fields change only what is SAID about it: "upgraded to FANPIT-012", not
   * "refunded", which would be alarming and wrong since the holder paid more rather than
   * getting money back. See lib/payments/upgrade.ts.
   */
  upgradedTo?: string;
  upgradedFrom?: string;
  upgradedAt?: string;
  /**
   * Gate state, written back onto the booking by applyScan (see scan.ts, ScanTicket).
   *
   * These have always been stored here — a part-admitted group pass carries its count between
   * scans — but were never declared, so anything reading tickets_data as IssuedTicket could
   * not see them without a cast. Optional: a pass nobody has scanned has none of them.
   */
  admitted?: number;
  lastScanAt?: string;
  entries?: { at: string; count: number }[];
}

export interface Allocation {
  categoryId: string;
  qty: number;
  /** Seats in use in this category after the reservation took its share. Reporting only. */
  endSold: number;
  /** The exact numbers reserved: the lowest ones nobody holds. Always written by the reservation. */
  numbers: number[];
}

export interface PaymentOrder {
  razorpay_order_id: string;
  razorpay_payment_id: string | null;
  user_id: string | null;
  payment_type: PaymentType;
  plan: string | null;
  event_id: string | null;
  cart: CartLine[] | null;
  event_snapshot: EventSnapshot | null;
  points_to_redeem: number;
  is_member_at_order: boolean;
  receipt_email: string | null;
  base_amount: number;
  amount_paise: number;
  currency: string;
  status: OrderStatus;
  status_reason: string | null;
  processing_started_at: string | null;
  allocated_tickets: Allocation[] | null;
  booking_id: string | null;
  loyalty_applied: boolean;
  /** Set once a full refund has taken the earned points back and returned the redeemed ones. */
  loyalty_reversed?: boolean;
  /** Set once a full refund has given the order's seats back to the categories. */
  seats_released?: boolean;
  /** The inventory reservation owning this order's seats, numbers and redeemed points. */
  reservation_id?: string | null;
  /**
   * Set when a volunteer agent sold this to somebody else, to that volunteer's own sign-in
   * address. Null on every ordinary sale.
   *
   * Fulfilment reads it to decide that NOBODY earns loyalty points on this order: the passes
   * are for a person at a desk with no account here, and the volunteer who paid did not buy a
   * ticket for themselves.
   */
  agent_email?: string | null;
  /** Who the passes are for, when an agent sold them. The passes go to receipt_email. */
  attendee_name?: string | null;
  attendee_phone?: string | null;
  /** Razorpay refund id, set when we refunded automatically because we could not deliver. */
  auto_refund_id?: string | null;
  auto_refund_at?: string | null;
  ledger_recorded: boolean;
  email_status: 'PENDING' | 'SENT' | 'FAILED' | 'SKIPPED';
  email_attempts: number;
  email_error: string | null;
  last_emailed_at: string | null;
  fulfilled_via: FulfilmentSource | null;
  fulfilled_at: string | null;
  refunded_amount_paise: number;
  created_at: string;
  /** Buyer ticked "send my tickets on WhatsApp" at checkout. Optional: older rows and old databases don't have these. */
  whatsapp_opt_in?: boolean;
  /** Digits-only number to send to, taken from the buyer's verified profile phone when the order was created. */
  whatsapp_to?: string | null;
  whatsapp_status?: 'SENT' | 'FAILED' | 'SKIPPED' | null;
  whatsapp_message_id?: string | null;
  whatsapp_error?: string | null;
}

// The subset of a Razorpay payment entity we rely on.
export interface GatewayPayment {
  id: string;
  order_id: string;
  status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed' | string;
  amount: number;
  currency: string;
  amount_refunded?: number;
  error_description?: string | null;
}

export class SoldOutError extends Error {
  constructor(public categoryName: string) {
    super(`SOLD_OUT:${categoryName}`);
    this.name = 'SoldOutError';
  }
}

/** A reservation that should have been ours has gone (expired, swept or released). */
export class ReservationLostError extends Error {
  constructor(public reservationId: string) {
    super(`RESERVATION_LOST:${reservationId}`);
    this.name = 'ReservationLostError';
  }
}

/** The buyer already holds as many passes for this event as the rules allow. */
export class TicketLimitError extends Error {
  constructor(public kind: 'SINGLE' | 'BUNDLES', public max: number) {
    super(`LIMIT_${kind}:${max}`);
    this.name = 'TicketLimitError';
  }
}

/** Fewer loyalty points are available than the buyer asked to redeem. */
export class PointsUnavailableError extends Error {
  constructor(public available: number) {
    super(`POINTS_UNAVAILABLE:${available}`);
    this.name = 'PointsUnavailableError';
  }
}

export class PaymentInputError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
    this.name = 'PaymentInputError';
  }
}
