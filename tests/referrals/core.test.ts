import { describe, expect, it } from 'vitest';
import {
  ATTRIBUTION_DAYS,
  MAX_COMMISSION_PERCENT,
  cleanPercent,
  commissionBase,
  commissionOn,
  cookieFromHeader,
  earningFor,
  isPriceSafe,
  isValidCode,
  REFERRAL_STAMP_COLUMNS,
  normalizeCode,
  packCookie,
  referralUrl,
  rollUp,
  suggestCode,
  unpackCookie,
  type ReferralLink,
  type ReferralPartner,
  type ReferredOrder,
} from '@/lib/referrals/core';

const order = (over: Partial<ReferredOrder> = {}): ReferredOrder => ({
  razorpay_order_id: 'order_1',
  status: 'FULFILLED',
  payment_type: 'EVENT_TICKET',
  referral_link_id: 'link_1',
  referral_code: 'JOBKUR-MOCHA',
  referral_percent: 10,
  referral_base: 1700,
  amount_paise: 143384,
  refunded_amount_paise: 0,
  cart: [{ qty: 2 }],
  ...over,
});

describe('the commission base', () => {
  // The worked example the rate was agreed against: 2 x REGULAR at 1000, member discount 10%,
  // a 100 coupon, 300 paid with points. The business earns on 1700, not on the 1400 that
  // reached the bank and not on the 2000 face value.
  it('adds loyalty points back, because points are our liability and not the business discount', () => {
    expect(commissionBase({ total: 1400, pointsApplied: 300 })).toBe(1700);
    expect(commissionOn(1700, 10)).toBe(170);
  });

  it('is computed from the quote alone, so the gateway fee can never leak into it', () => {
    // The buyer was charged 1433.84 for that same cart — 1400 net plus the 2.36% gross-up. The
    // fee is Razorpay's money, not ours and not theirs, so the base must be blind to it.
    // Shaped like the real quote object the order route passes, which carries plenty of other
    // fields besides these two.
    const real = { total: 1400, pointsApplied: 300, amount_paise: 143384, subtotal: 1800 };
    const nonsenseGross = { total: 1400, pointsApplied: 300, amount_paise: 999999, subtotal: 1800 };
    expect(commissionBase(real)).toBe(1700);
    // Same quote, an absurd gross: the answer must not move, which is only true if the charged
    // amount is read nowhere in here.
    expect(commissionBase(nonsenseGross)).toBe(1700);
  });

  it('treats a missing points field as zero rather than NaN', () => {
    expect(commissionBase({ total: 500 })).toBe(500);
    expect(commissionBase({ total: 0, pointsApplied: 0 })).toBe(0);
  });

  it('never goes negative', () => {
    expect(commissionBase({ total: -50, pointsApplied: 0 })).toBe(0);
  });

  it('rounds to paise', () => {
    expect(commissionBase({ total: 333.333, pointsApplied: 0 })).toBe(333.33);
    expect(commissionOn(333.33, 7.5)).toBe(25);
  });
});

describe('a referral never changes what the buyer pays', () => {
  // The ticket costs what it would have cost had nobody scanned anything. The commission is
  // worked out afterwards and paid to the business by hand, so nothing a referral writes may
  // touch the sale.
  it('writes only the four bookkeeping columns', () => {
    expect([...REFERRAL_STAMP_COLUMNS]).toEqual([
      'referral_link_id', 'referral_code', 'referral_percent', 'referral_base',
    ]);
  });

  it('allows a stamp made only of those columns', () => {
    expect(isPriceSafe({
      referral_link_id: 'l1', referral_code: 'MOCHA1', referral_percent: 5, referral_base: 1000,
    })).toBe(true);
    expect(isPriceSafe(null)).toBe(true);
    expect(isPriceSafe({})).toBe(true);
  });

  it('rejects a stamp that would reprice the ticket', () => {
    // Each of these would alter the sale if it reached the order insert. The guard is what makes
    // "referrals are not discounts" enforced rather than merely intended.
    for (const bad of ['base_amount', 'amount_paise', 'unitPrice', 'cart', 'discount', 'points_to_redeem']) {
      expect(isPriceSafe({ referral_code: 'MOCHA1', [bad]: 1 }), bad).toBe(false);
    }
  });

  it('charges a 5% deal nothing against the ticket: the business gets 5%, the buyer pays full', () => {
    // A plain ₹1000 ticket, nobody using a coupon or points — which is every real sale so far.
    const quote = { total: 1000, pointsApplied: 0 };
    expect(commissionBase(quote)).toBe(1000);  // base is the ticket price, unchanged
    expect(commissionOn(1000, 5)).toBe(50);    // the business is owed ₹50
    // And the figure the buyer is charged is not derived from any of this.
  });
});

describe('commissionOn', () => {
  it('refuses to pay more than the cap however high the rate claims to be', () => {
    expect(commissionOn(1000, 90)).toBe(commissionOn(1000, MAX_COMMISSION_PERCENT));
    expect(commissionOn(1000, 90)).toBe(500);
  });

  it('is zero for junk', () => {
    expect(commissionOn(0, 10)).toBe(0);
    expect(commissionOn(1000, 0)).toBe(0);
    expect(commissionOn(1000, -5)).toBe(0);
    expect(commissionOn('abc', 10)).toBe(0);
  });
});

describe('what a sale has earned', () => {
  it('pays a delivered, unrefunded ticket', () => {
    const e = earningFor(order());
    expect(e.state).toBe('EARNED');
    expect(e.commission).toBe(170);
    expect(e.tickets).toBe(2);
    expect(e.provisional).toBe(false);
  });

  it('pays nothing on a full refund: the ticket does not exist any more', () => {
    expect(earningFor(order({ status: 'REFUNDED', refunded_amount_paise: 143384 })).state).toBe('REVERSED');
    expect(earningFor(order({ status: 'REFUNDED', refunded_amount_paise: 143384 })).commission).toBe(0);
  });

  it('treats a refund at or above the gross as a full one however the status is labelled', () => {
    const e = earningFor(order({ status: 'PARTIALLY_REFUNDED', refunded_amount_paise: 143384 }));
    expect(e.state).toBe('REVERSED');
    expect(e.commission).toBe(0);
  });

  it('shrinks the commission in proportion to a partial refund', () => {
    // Half the money went back, so half the commission is owed.
    const e = earningFor(order({ status: 'PARTIALLY_REFUNDED', refunded_amount_paise: 71692 }));
    expect(e.state).toBe('PARTIAL');
    expect(e.base).toBe(850);
    expect(e.commission).toBe(85);
  });

  it('treats a partially-refunded order with nothing actually returned as fully earned', () => {
    const e = earningFor(order({ status: 'PARTIALLY_REFUNDED', refunded_amount_paise: 0 }));
    expect(e.state).toBe('EARNED');
    expect(e.commission).toBe(170);
  });

  it('shows money taken but not yet delivered as pending, never as owed', () => {
    for (const status of ['PAID', 'PROCESSING', 'NEEDS_ATTENTION']) {
      const e = earningFor(order({ status }));
      expect(e.state, status).toBe('PENDING');
      expect(e.provisional, status).toBe(true);
      // The figure is shown so somebody can see it coming, but rollUp keeps it out of `earned`.
      expect(e.commission, status).toBe(170);
    }
  });

  it('earns nothing on an abandoned or failed checkout', () => {
    expect(earningFor(order({ status: 'CREATED' })).state).toBe('VOID');
    expect(earningFor(order({ status: 'FAILED' })).state).toBe('VOID');
    expect(earningFor(order({ status: 'REFUND_INITIATED' })).state).toBe('REVERSED');
  });

  it('earns nothing on a membership or mart sale even if a cookie was somehow set', () => {
    // The deal is per event. A lifetime membership is not a ticket.
    expect(earningFor(order({ payment_type: 'LIFETIME' })).state).toBe('VOID');
    expect(earningFor(order({ payment_type: 'MART' })).state).toBe('VOID');
  });

  it('earns nothing when there is no referral on the order at all', () => {
    expect(earningFor(order({ referral_link_id: null, referral_code: null })).state).toBe('VOID');
  });

  it('does not count coupon freebies as sold passes', () => {
    const e = earningFor(order({ cart: [{ qty: 2 }, { qty: 1, free: true }] }));
    expect(e.tickets).toBe(2);
  });
});

describe('the payout report', () => {
  const links: ReferralLink[] = [
    { id: 'link_1', code: 'JOBKUR-MOCHA', partner_id: 'p1', event_id: 'ev1', commission_percent: 10, scans: 412 },
    { id: 'link_2', code: 'JOBKUR-SALON', partner_id: 'p2', event_id: 'ev1', commission_percent: 5, scans: 40 },
  ];
  const partners: ReferralPartner[] = [
    { id: 'p1', business_name: 'Cafe Mocha' },
    { id: 'p2', business_name: 'Salon Nine' },
  ];

  it('lists a QR that has been scanned but never sold anything', () => {
    // The whole point: a business with 40 scans and no sales must appear, reading zero. Built
    // from the orders alone it would be invisible, which is exactly the deal worth asking about.
    const rows = rollUp([], links, partners);
    expect(rows).toHaveLength(2);
    const salon = rows.find((r) => r.code === 'JOBKUR-SALON')!;
    expect(salon.scans).toBe(40);
    expect(salon.sales).toBe(0);
    expect(salon.outstanding).toBe(0);
    expect(salon.businessName).toBe('Salon Nine');
  });

  it('reports the middle of the funnel, so a shop can see where it loses people', () => {
    // 412 scans, 23 signed in, 1 sale. Handed only "412 and 1" a shop owner reasonably suspects
    // our tracking; the middle figure turns it into a conversation about the poster.
    const rows = rollUp([order()], links, partners, new Map(), new Map([['link_1', 23]]));
    const mocha = rows.find((r) => r.code === 'JOBKUR-MOCHA')!;
    expect(mocha.scans).toBe(412);
    expect(mocha.signups).toBe(23);
    expect(mocha.sales).toBe(1);
  });

  it('reads zero signups for a QR nobody has signed in through', () => {
    // referral_claim_counts() returns no row at all for such a link, so the report has to
    // supply the zero itself rather than leaving the column undefined.
    const rows = rollUp([], links, partners, new Map(), new Map([['link_1', 5]]));
    expect(rows.find((r) => r.code === 'JOBKUR-SALON')!.signups).toBe(0);
  });

  it('reads zero signups when the count could not be fetched at all', () => {
    // claimCounts() returns an empty map on any failure. The money columns must not notice.
    const rows = rollUp([order()], links, partners);
    const mocha = rows.find((r) => r.code === 'JOBKUR-MOCHA')!;
    expect(mocha.signups).toBe(0);
    expect(mocha.earned).toBe(170);
  });

  it('totals a business across several sales', () => {
    const rows = rollUp(
      [order({ razorpay_order_id: 'o1' }), order({ razorpay_order_id: 'o2' })],
      links, partners,
    );
    const mocha = rows.find((r) => r.code === 'JOBKUR-MOCHA')!;
    expect(mocha.sales).toBe(2);
    expect(mocha.tickets).toBe(4);
    expect(mocha.earned).toBe(340);
    expect(mocha.outstanding).toBe(340);
  });

  it('keeps settled sales in `earned` but takes them out of `outstanding`', () => {
    // A business asking "what did my QR do for the show" must be told the truth, not told less
    // because we have already paid them.
    const rows = rollUp(
      [order({ razorpay_order_id: 'o1' }), order({ razorpay_order_id: 'o2' })],
      links, partners, new Map([['o1', 170]]),
    );
    const mocha = rows.find((r) => r.code === 'JOBKUR-MOCHA')!;
    expect(mocha.earned).toBe(340);
    expect(mocha.settled).toBe(170);
    expect(mocha.outstanding).toBe(170);
    expect(mocha.overpaid).toBe(0);
  });

  it('still remembers money paid on a ticket that was refunded afterwards', () => {
    // The bug this test exists for: `settled` used to be recomputed from the order's CURRENT
    // state, so a refund after payout made the commission evaluate to zero and the ₹170 we had
    // really sent vanished off the screen. Nobody would know to claw it back.
    const rows = rollUp(
      [order({ razorpay_order_id: 'o1', status: 'REFUNDED', refunded_amount_paise: 143384 })],
      links, partners, new Map([['o1', 170]]),
    );
    const mocha = rows.find((r) => r.code === 'JOBKUR-MOCHA')!;
    expect(mocha.earned).toBe(0);         // nothing was owed in the end
    expect(mocha.settled).toBe(170);      // but ₹170 did go out
    expect(mocha.outstanding).toBe(0);    // so we owe nothing more
    expect(mocha.overpaid).toBe(170);     // and we are 170 down, visibly
    expect(mocha.refundedSales).toBe(1);
  });

  it('uses the frozen payout figure, not a fresh calculation', () => {
    // Paid ₹170, then half the ticket was refunded so only ₹85 was ever really earned. What we
    // PAID must not be quietly restated as ₹85 — the gap is the point.
    const rows = rollUp(
      [order({ razorpay_order_id: 'o1', status: 'PARTIALLY_REFUNDED', refunded_amount_paise: 71692 })],
      links, partners, new Map([['o1', 170]]),
    );
    const mocha = rows.find((r) => r.code === 'JOBKUR-MOCHA')!;
    expect(mocha.earned).toBe(85);
    expect(mocha.settled).toBe(170);
    expect(mocha.overpaid).toBe(85);
  });

  it('reports one line per QR, identified by link rather than by code', () => {
    const rows = rollUp([order({ razorpay_order_id: 'o1' })], links, partners);
    expect(rows.find((r) => r.code === 'JOBKUR-MOCHA')!.linkId).toBe('link_1');
    expect(rows.find((r) => r.code === 'JOBKUR-SALON')!.linkId).toBe('link_2');
  });

  it('counts refunded sales separately and owes nothing on them', () => {
    const rows = rollUp(
      [order({ razorpay_order_id: 'o1' }), order({ razorpay_order_id: 'o2', status: 'REFUNDED', refunded_amount_paise: 143384 })],
      links, partners,
    );
    const mocha = rows.find((r) => r.code === 'JOBKUR-MOCHA')!;
    expect(mocha.sales).toBe(1);
    expect(mocha.refundedSales).toBe(1);
    expect(mocha.earned).toBe(170);
  });

  it('keeps pending money out of what is owed', () => {
    const rows = rollUp([order({ razorpay_order_id: 'o1', status: 'PAID' })], links, partners);
    const mocha = rows.find((r) => r.code === 'JOBKUR-MOCHA')!;
    expect(mocha.earned).toBe(0);
    expect(mocha.outstanding).toBe(0);
    expect(mocha.pending).toBe(170);
  });

  it('puts the biggest debt first', () => {
    const rows = rollUp(
      [order({ razorpay_order_id: 'o1', referral_link_id: 'link_2', referral_percent: 5, referral_base: 10000 })],
      links, partners,
    );
    expect(rows[0].code).toBe('JOBKUR-SALON');
    expect(rows[0].outstanding).toBe(500);
  });

  it('ignores an order pointing at a link that is not in the list', () => {
    const rows = rollUp([order({ referral_link_id: 'gone' })], links, partners);
    expect(rows.every((r) => r.sales === 0)).toBe(true);
  });

  it('gives a business one line per event, not one line in total', () => {
    const twoEvents: ReferralLink[] = [
      links[0],
      { id: 'link_3', code: 'OTHER-MOCHA', partner_id: 'p1', event_id: 'ev2', commission_percent: 20, scans: 5 },
    ];
    const rows = rollUp([], twoEvents, partners);
    expect(rows.filter((r) => r.partnerId === 'p1')).toHaveLength(2);
    // The rate and the scan count differ per event; one merged line could show neither honestly.
    expect(rows.map((r) => r.percent).sort()).toEqual([10, 20]);
  });
});

describe('the cookie', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = 1_800_000_000_000;

  it('round-trips a code, its event and when it was scanned', () => {
    const packed = packCookie('JOBKUR-MOCHA', '68f1a2b3c4d5e6f7a8b9c0d1', NOW);
    expect(unpackCookie(packed, NOW)).toEqual({
      code: 'JOBKUR-MOCHA', eventId: '68f1a2b3c4d5e6f7a8b9c0d1', at: NOW,
    });
  });

  it('survives a hyphenated code, which contains no dot to confuse the split', () => {
    expect(unpackCookie(packCookie('A-B_C', 'ev1', NOW), NOW)?.code).toBe('A-B_C');
  });

  it('honours the window on the SERVER, not on the browser keeping its word', () => {
    // A cookie's maxAge is advisory and an old value can simply be replayed, so the age is
    // re-tested here on every use.
    const fresh = packCookie('MOCHA1', 'ev1', NOW - 29 * DAY);
    const stale = packCookie('MOCHA1', 'ev1', NOW - 31 * DAY);
    expect(unpackCookie(fresh, NOW)).not.toBeNull();
    expect(unpackCookie(stale, NOW)).toBeNull();
  });

  it('refuses a timestamp from the future', () => {
    // Otherwise a cookie stamped next year would outrank every honest claim for ever.
    expect(unpackCookie(packCookie('MOCHA1', 'ev1', NOW + DAY), NOW)).toBeNull();
  });

  it('refuses a cookie with no readable scan time rather than assuming it is fresh', () => {
    // "I cannot tell when this happened" has to mean credit nobody, not credit for ever.
    expect(unpackCookie('MOCHA1.ev1', NOW)).toBeNull();
    expect(unpackCookie('MOCHA1.ev1.notanumber', NOW)).toBeNull();
    expect(unpackCookie('MOCHA1.ev1.0', NOW)).toBeNull();
  });

  it('rejects junk rather than guessing', () => {
    expect(unpackCookie('')).toBeNull();
    expect(unpackCookie('nodot')).toBeNull();
    expect(unpackCookie(`.ev1.${NOW}`, NOW)).toBeNull();
    expect(unpackCookie(`CODE..${NOW}`, NOW)).toBeNull();
    expect(unpackCookie(`AB.ev1.${NOW}`, NOW)).toBeNull(); // code too short
    expect(unpackCookie('x'.repeat(200))).toBeNull();
    expect(unpackCookie(null)).toBeNull();
    expect(unpackCookie(`A.b.${NOW}.extra`, NOW)).toBeNull();
  });

  it('reads one cookie out of a crowded header', () => {
    const header = 'sb-access-token=abc; pm_ref=JOBKUR-MOCHA.ev1; other=1';
    expect(cookieFromHeader(header, 'pm_ref')).toBe('JOBKUR-MOCHA.ev1');
    expect(cookieFromHeader(header, 'missing')).toBeNull();
    expect(cookieFromHeader(null, 'pm_ref')).toBeNull();
  });

  it('does not match a cookie whose name merely ends with the one asked for', () => {
    expect(cookieFromHeader('not_pm_ref=hack; pm_ref=REAL.ev1', 'pm_ref')).toBe('REAL.ev1');
  });

  it('credits the scan for 30 days', () => {
    expect(ATTRIBUTION_DAYS).toBe(30);
  });
});

describe('codes and rates', () => {
  it('upper-cases and strips spaces, because these get typed off posters', () => {
    expect(normalizeCode(' jobkur-mocha ')).toBe('JOBKUR-MOCHA');
  });

  it('accepts only what the database constraint accepts', () => {
    expect(isValidCode('ABC')).toBe(true);
    expect(isValidCode('A-B_C9')).toBe(true);
    expect(isValidCode('AB')).toBe(false);
    expect(isValidCode('-ABC')).toBe(false);
    expect(isValidCode('AB@C')).toBe(false);
    // A stray space is forgiven, not rejected: normalizeCode strips whitespace first, so
    // someone reading "AB C" off a poster gets ABC rather than an error. Only the normalised
    // form ever reaches the database, so this stays in step with the check constraint.
    expect(isValidCode('AB C')).toBe(true);
    expect(normalizeCode('AB C')).toBe('ABC');
  });

  it('suggests something a human can read', () => {
    expect(suggestCode('Cafe Mocha, Baner', 'Job Kurian Live')).toBe('JOBKUR-CAFEMOCH');
    expect(suggestCode('Cafe Mocha')).toBe('CAFEMOCH');
    expect(suggestCode('')).toBe('REF');
  });

  it('refuses a rate above the cap, so a typed 90 cannot reach the database', () => {
    expect(cleanPercent(10)).toBe(10);
    expect(cleanPercent('7.5')).toBe(7.5);
    expect(cleanPercent(90)).toBeNull();
    expect(cleanPercent(0)).toBeNull();
    expect(cleanPercent(-5)).toBeNull();
    expect(cleanPercent('abc')).toBeNull();
  });

  it('builds a short link that will print small and still scan', () => {
    expect(referralUrl('JOBKUR-MOCHA', 'https://punerimallus.com/')).toBe('https://punerimallus.com/r/JOBKUR-MOCHA');
  });
});
