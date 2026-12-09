// Referral QR codes: the arithmetic and the wording. No database, no Next, no network.
//
// Everything here is pure so the money questions are testable: what a business earns, what
// happens when the ticket is refunded, and what happens when it is only half refunded.
//
// The one rule that shapes the rest: a referral must never be able to break a ticket sale.
// Nothing in this file throws. The callers treat a missing or unreadable referral as "no
// referral" and carry on taking the money, because an unattributed sale costs us a commission
// payment we can reconstruct by hand, and a refused sale costs us the ticket.

/** How long a scan stays credited to the business that was scanned. */
export const ATTRIBUTION_DAYS = 30;
export const ATTRIBUTION_SECONDS = ATTRIBUTION_DAYS * 24 * 60 * 60;

/** The cookie /r/<code> sets and the order route reads. HttpOnly: the browser never needs it. */
export const REFERRAL_COOKIE = 'pm_ref';

export const MIN_CODE_LENGTH = 3;
export const MAX_CODE_LENGTH = 24;

/**
 * Most a business may earn per ticket, as a percentage.
 *
 * Capped well below 100 on purpose. Above half the ticket price this is not a referral deal,
 * and the realistic failure here is not fraud but a typo — a 90 entered for a 9 that nobody
 * notices until somebody tries to pay it.
 */
export const MAX_COMMISSION_PERCENT = 50;

export interface ReferralLink {
  id: string;
  code: string;
  partner_id: string;
  event_id: string;
  commission_percent: number;
  active?: boolean | null;
  scans?: number | null;
  label?: string | null;
}

export interface ReferralPartner {
  id: string;
  business_name: string;
  active?: boolean | null;
}

/** Tidies a code the way the database stores it: upper case, no spaces. */
export function normalizeCode(raw: unknown): string {
  return String(raw ?? '').toUpperCase().replace(/\s+/g, '').slice(0, MAX_CODE_LENGTH);
}

/** Could this be one of our codes at all? Checked before it reaches the database. */
export function isValidCode(raw: unknown): boolean {
  const code = normalizeCode(raw);
  return code.length >= MIN_CODE_LENGTH && /^[A-Z0-9][A-Z0-9_-]*$/.test(code);
}

/**
 * A code for a business at an event, derived from their names.
 *
 * Only a suggestion for the admin form — a human can overwrite it. Codes are printed on
 * posters and occasionally typed by hand, so this favours something pronounceable
 * ("JOBKUR-MOCHA") over something short and opaque.
 */
export function suggestCode(businessName: string, eventTitle?: string | null): string {
  const squash = (s: unknown, n: number) =>
    String(s ?? '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, n);

  const event = squash(eventTitle, 6);
  const business = squash(businessName, 8);
  const joined = event && business ? `${event}-${business}` : event || business;
  return normalizeCode(joined) || 'REF';
}

/** What an admin typed into the percentage box, or null when it is not a usable rate. */
export function cleanPercent(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  const rounded = Math.round(n * 100) / 100;
  if (rounded > MAX_COMMISSION_PERCENT) return null;
  return rounded;
}

/**
 * The amount a commission is a percentage of.
 *
 * Ticket value after the member discount and any coupon, BEFORE loyalty points, and excluding
 * the gateway fee.
 *
 * `quote.total` is already net of points, so the points are added back. That is the whole
 * subtlety: points are a liability we issued, not a discount the business caused, so a buyer
 * paying with points must not quietly cut what the business earns. The gateway fee is never
 * included — it is Razorpay's money, not ours and not theirs.
 */
export function commissionBase(quote: { total: number; pointsApplied?: number }): number {
  const total = Number(quote?.total) || 0;
  const points = Number(quote?.pointsApplied) || 0;
  return Math.max(0, Math.round((total + points) * 100) / 100);
}

/**
 * Every column a referral is allowed to write on an order. All four are bookkeeping.
 *
 * A referral MUST NOT change what the buyer pays. It is not a discount, not a coupon and not a
 * surcharge: the ticket costs exactly what it would have cost had nobody scanned anything, and
 * the commission is worked out afterwards from figures already recorded, then paid to the
 * business by hand.
 *
 * This list is the enforcement of that, not a description of it — stampFor checks its own
 * return against it, so an edit that tried to put `base_amount`, `unitPrice` or a discount on
 * the stamp fails at the point of sale instead of quietly repricing tickets.
 */
export const REFERRAL_STAMP_COLUMNS = [
  'referral_link_id',
  'referral_code',
  'referral_percent',
  'referral_base',
] as const;

/** Does this stamp confine itself to bookkeeping, or would it alter the sale? */
export function isPriceSafe(stamp: object | null | undefined): boolean {
  if (!stamp) return true;
  const allowed = new Set<string>(REFERRAL_STAMP_COLUMNS);
  return Object.keys(stamp).every((key) => allowed.has(key));
}

/** Rupees owed on a base at a rate. Rounded to paise, never negative. */
export function commissionOn(base: unknown, percent: unknown): number {
  const b = Number(base) || 0;
  const p = Number(percent) || 0;
  if (b <= 0 || p <= 0) return 0;
  return Math.max(0, Math.round(((b * Math.min(MAX_COMMISSION_PERCENT, p)) / 100) * 100) / 100);
}

/** Just the parts of an order this file needs. Mirrors payment_orders. */
export interface ReferredOrder {
  razorpay_order_id: string;
  status: string;
  payment_type?: string | null;
  event_id?: string | null;
  booking_id?: string | null;
  referral_link_id?: string | null;
  referral_code?: string | null;
  referral_percent?: number | null;
  referral_base?: number | null;
  amount_paise?: number | null;
  refunded_amount_paise?: number | null;
  created_at?: string | null;
  receipt_email?: string | null;
  cart?: { qty?: number; free?: boolean }[] | null;
}

/**
 * Whether a business has earned anything on this order, and how much.
 *
 *   EARNED     fulfilled, nothing refunded — pay it
 *   PARTIAL    some money went back, so the commission shrinks by the same proportion
 *   REVERSED   fully refunded — the ticket does not exist any more, so neither does the fee
 *   PENDING    paid but not yet fulfilled; real money, not yet a real ticket
 *   VOID       never completed (abandoned checkout, failed payment) — earns nothing
 *
 * PARTIAL is scaled on the GROSS amounts rather than the base, because a partial refund is
 * issued against what the buyer was charged — the only figure both sides can see. Scaling the
 * base against the gross is an approximation, and it is the right one: the alternative is
 * asking which specific pass of a multi-pass booking the refund belonged to, which Razorpay
 * does not tell us.
 */
export type ReferralState = 'EARNED' | 'PARTIAL' | 'REVERSED' | 'PENDING' | 'VOID';

export interface ReferralEarning {
  state: ReferralState;
  /** Rupees owed right now. Zero for everything except EARNED and PARTIAL. */
  commission: number;
  /** The base the commission was taken on, after any partial-refund scaling. */
  base: number;
  percent: number;
  /** Passes on the order, counting a group pass as the seats it holds. Free ones excluded. */
  tickets: number;
  /** True when this order should be shown but not paid yet. */
  provisional: boolean;
}

const PAID_NOT_YET_DELIVERED = new Set(['PAID', 'PROCESSING', 'NEEDS_ATTENTION']);

export function earningFor(order: ReferredOrder): ReferralEarning {
  const percent = Number(order?.referral_percent) || 0;
  const storedBase = Number(order?.referral_base) || 0;
  const tickets = (order?.cart || []).reduce(
    (n, l) => n + (l?.free === true ? 0 : Number(l?.qty) || 0),
    0,
  );

  const none = (state: ReferralState): ReferralEarning => ({
    state,
    commission: 0,
    base: 0,
    percent,
    tickets,
    provisional: state === 'PENDING',
  });

  // Only ticket sales can carry a referral at all. A membership or a Mart subscription that
  // somehow arrived with a cookie set earns nothing — the deal is per event.
  if (order?.payment_type && order.payment_type !== 'EVENT_TICKET') return none('VOID');
  if (!order?.referral_link_id && !order?.referral_code) return none('VOID');

  const status = String(order?.status ?? '');
  if (status === 'REFUNDED') return none('REVERSED');
  if (PAID_NOT_YET_DELIVERED.has(status)) {
    return { ...none('PENDING'), base: storedBase, commission: commissionOn(storedBase, percent) };
  }
  if (status === 'REFUND_INITIATED') return none('REVERSED');
  if (status !== 'FULFILLED' && status !== 'PARTIALLY_REFUNDED') return none('VOID');

  const gross = Number(order?.amount_paise) || 0;
  const back = Math.max(0, Number(order?.refunded_amount_paise) || 0);

  // A "partially refunded" order with nothing actually returned is just a fulfilled one; and a
  // refund at or above the gross is a full one however it was labelled.
  if (back <= 0) {
    return { state: 'EARNED', base: storedBase, commission: commissionOn(storedBase, percent), percent, tickets, provisional: false };
  }
  if (gross > 0 && back >= gross) return none('REVERSED');

  const kept = gross > 0 ? Math.max(0, (gross - back) / gross) : 0;
  const base = Math.round(storedBase * kept * 100) / 100;
  return { state: 'PARTIAL', base, commission: commissionOn(base, percent), percent, tickets, provisional: false };
}

/** One business's line on the payout report: one QR, so one business at one event. */
export interface PartnerTotals {
  /** The QR this line is for. The UI matches sales on this, never on the code. */
  linkId: string;
  partnerId: string;
  businessName: string;
  eventId: string | null;
  code: string | null;
  percent: number;
  scans: number;
  /**
   * People who scanned this QR and then signed in, so the credit no longer depends on one
   * browser. The middle of the funnel: scans -> signups -> sales.
   *
   * Always at least as informative as it looks. A QR with 400 scans and 2 signups says the
   * poster is being scanned by passers-by who never meant to buy; 400 scans and 200 signups
   * with 3 sales says something about the price or the show, not the shop.
   */
  signups: number;
  /** Orders that earned something, whole or partial. */
  sales: number;
  tickets: number;
  grossBase: number;
  /** Owed on delivered, unrefunded tickets. The number to pay. */
  earned: number;
  /** Paid but not yet fulfilled. Shown separately so it is never mistaken for money owed. */
  pending: number;
  /**
   * Money actually paid out against this QR's sales, as recorded at the time.
   *
   * Read from the frozen payout lines, NOT recomputed — and counted whatever state the sale is
   * in now. A ticket refunded after its commission was paid still cost us that commission.
   */
  settled: number;
  /** earned - settled, floored at zero. */
  outstanding: number;
  /**
   * Paid more than was ever earned, almost always because a ticket was refunded after payout.
   *
   * Surfaced rather than swallowed: `outstanding` floors at zero, so without this the money
   * would simply vanish from the screen and nobody would know to claw it back or net it off
   * the next payment.
   */
  overpaid: number;
  refundedSales: number;
}

/**
 * Totals per business, for the payout screen.
 *
 * `settledPerOrder` maps an order id to the commission a payout actually paid against it, as
 * frozen on the payout line. Settled sales stay in `earned` — the business did earn them — and
 * are subtracted in `outstanding`, which is the figure somebody actually pays against. Dropping
 * them from `earned` instead would make the report forget the sale ever happened, and a business
 * asking "what did my QR do for the show" would be told less than the truth because we paid them.
 *
 * The frozen figure is used rather than a fresh calculation, and is counted whatever state the
 * sale is in today. This is the difference that matters: pay ₹170, then watch the ticket get
 * refunded, and a recomputed `settled` returns zero — so the screen would claim we had paid
 * nothing for a ticket we really paid ₹170 on, and the overpayment would be invisible.
 *
 * `claimsPerLink` maps a link id to how many people scanned it and then signed in. Optional, and
 * an absent entry reads zero — the money columns never depend on it, so a failed count costs
 * one informational column and nothing else.
 */
export function rollUp(
  orders: ReferredOrder[],
  links: ReferralLink[],
  partners: ReferralPartner[],
  settledPerOrder: Map<string, number> = new Map(),
  claimsPerLink: Map<string, number> = new Map(),
): PartnerTotals[] {
  const byLink = new Map<string, ReferralLink>();
  for (const l of links) byLink.set(String(l.id), l);
  const byPartner = new Map<string, ReferralPartner>();
  for (const p of partners) byPartner.set(String(p.id), p);

  // Keyed by link, so a business with QRs on two events gets one line per event. The rate and
  // the scan count differ per event, and a single merged line could show neither honestly.
  const rows = new Map<string, PartnerTotals>();

  const blank = (link: ReferralLink): PartnerTotals => ({
    linkId: String(link.id),
    partnerId: String(link.partner_id),
    businessName: byPartner.get(String(link.partner_id))?.business_name ?? 'Unknown business',
    eventId: link.event_id ?? null,
    code: link.code ?? null,
    percent: Number(link.commission_percent) || 0,
    scans: Number(link.scans) || 0,
    signups: Number(claimsPerLink.get(String(link.id))) || 0,
    sales: 0, tickets: 0, grossBase: 0,
    earned: 0, pending: 0, settled: 0, outstanding: 0, overpaid: 0, refundedSales: 0,
  });

  // Seeded from the links, not the orders: a QR printed and scanned forty times with no sales
  // yet has to appear on the report reading zero. Building this from orders alone would hide
  // exactly the deal somebody needs to ask questions about.
  for (const link of links) rows.set(String(link.id), blank(link));

  for (const order of orders) {
    const linkId = String(order?.referral_link_id ?? '');
    if (!linkId) continue;
    const link = byLink.get(linkId);
    // A deleted link nulls referral_link_id on its orders (on delete set null), so anything
    // still carrying an id we cannot resolve is a genuine inconsistency, not a deleted deal.
    if (!link) continue;

    const row = rows.get(linkId) ?? blank(link);
    const e = earningFor(order);

    if (e.state === 'REVERSED') row.refundedSales += 1;
    if (e.state === 'PENDING') row.pending = round2(row.pending + e.commission);
    if (e.state === 'EARNED' || e.state === 'PARTIAL') {
      row.sales += 1;
      row.tickets += e.tickets;
      row.grossBase = round2(row.grossBase + e.base);
      row.earned = round2(row.earned + e.commission);
    }

    // Counted OUTSIDE the branch above, on purpose. Money we sent stays on the books whatever
    // happened to the ticket afterwards; a refund changes what was owed, never what was paid.
    const paid = settledPerOrder.get(String(order.razorpay_order_id));
    if (paid !== undefined) row.settled = round2(row.settled + paid);

    rows.set(linkId, row);
  }

  for (const row of rows.values()) {
    row.outstanding = Math.max(0, round2(row.earned - row.settled));
    row.overpaid = Math.max(0, round2(row.settled - row.earned));
  }

  return [...rows.values()].sort(
    (a, b) => b.outstanding - a.outstanding || b.earned - a.earned || a.businessName.localeCompare(b.businessName),
  );
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The link a QR encodes. Short on purpose: it gets printed, and sometimes typed off a poster. */
export function referralUrl(code: string, baseUrl: string): string {
  const root = String(baseUrl || '').replace(/\/+$/, '');
  return `${root}/r/${normalizeCode(code)}`;
}

/** Where /r/<code> sends the scanner once the cookie is set. */
export function bookingPathFor(eventId: string): string {
  return `/events/${encodeURIComponent(String(eventId))}/book`;
}

/**
 * What the cookie holds: the code, which event it was scanned for, and WHEN.
 *
 * The event id travels with it so the order route can refuse to credit a sale for a DIFFERENT
 * event than the QR was for. Without that check, a QR for a ₹300 show at 10% would quietly earn
 * on a ₹5,000 show the business never promoted.
 *
 * The timestamp earns its place twice over. It lets the thirty-day window be enforced HERE,
 * on the server, instead of trusting the browser to honour maxAge — a cookie's expiry is
 * advisory and an old value can simply be replayed. And it makes "last scan wins" decidable
 * when a cookie and an account claim disagree, which otherwise comes down to a coin toss
 * between two signals with no way to order them.
 *
 * Plain text, not signed. It needs no integrity of its own: the code is looked up against
 * referral_links on every use, and the worst a forged cookie achieves is crediting a real
 * business for a sale they did not make — which is why the admin report shows scans beside
 * sales, so a code with 2 scans and 50 sales is visible.
 */
export function packCookie(code: string, eventId: string, at: number = Date.now()): string {
  const id = String(eventId ?? '').replace(/[^A-Za-z0-9]/g, '');
  return `${normalizeCode(code)}.${id}.${Math.max(0, Math.floor(at))}`;
}

/**
 * Pulls one cookie out of a raw Cookie header.
 *
 * Hand-parsed rather than taken from next/headers so the order route can read it off the
 * Request it already has, and so this stays pure and testable. Values are not URL-decoded
 * beyond what a referral code can contain, because normalizeCode strips anything else anyway.
 */
export function cookieFromHeader(header: string | null | undefined, name: string): string | null {
  const text = String(header ?? '');
  if (!text) return null;
  for (const part of text.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    return value.length > 0 && value.length <= 256 ? value : null;
  }
  return null;
}

/**
 * Reads the cookie back, refusing anything past the attribution window.
 *
 * `now` is injectable so the expiry is testable without waiting a month. A cookie with no
 * readable timestamp is rejected outright rather than treated as fresh: the safe reading of
 * "I cannot tell when this scan happened" is to credit nobody, not to credit for ever.
 */
export function unpackCookie(
  raw: unknown,
  now: number = Date.now(),
): { code: string; eventId: string; at: number } | null {
  const text = String(raw ?? '').trim();
  if (!text || text.length > 128) return null;

  const parts = text.split('.');
  if (parts.length !== 3) return null;

  const code = normalizeCode(parts[0]);
  const eventId = parts[1].replace(/[^A-Za-z0-9]/g, '');
  const at = Number(parts[2]);

  if (!isValidCode(code) || !eventId) return null;
  if (!Number.isFinite(at) || at <= 0) return null;

  // Expired, or stamped in the future by a clock that cannot be trusted. Both mean "do not
  // use this"; a future timestamp would otherwise outrank every honest claim for ever.
  const age = now - at;
  if (age < 0 || age > ATTRIBUTION_SECONDS * 1000) return null;

  return { code, eventId, at };
}
