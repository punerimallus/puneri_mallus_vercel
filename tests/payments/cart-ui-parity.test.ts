// The price on the screen and the price on the card.
//
// The booking page works the total out for itself — it has to, to show a figure before anyone
// commits — and the server works it out again from the cart it is sent. Two implementations of
// one calculation is a standing invitation for them to drift, and when they drift the buyer
// sees one number and is charged another. These pin them together.
//
// The page's formula is copied here deliberately rather than imported: if someone changes the
// page, this copy stops matching and the test fails, which is the whole point. Keep it in step
// with app/events/[id]/book/page.tsx.

import { describe, expect, it } from 'vitest';
import { quoteEventCart, grossUpToPaise, type TicketCategory, type TicketBundle } from '@/lib/payments/pricing';
import { applyCoupon, couponBase, type Coupon, type CouponCategory } from '@/lib/payments/coupons';
import { seatsLeft } from '@/lib/payments/seats';

const REG = 'reg';
const VIP = 'vip';

const categories: TicketCategory[] = [
  { id: REG, name: 'REGULAR', prefix: 'REGULAR-', price: 1049, capacity: 78, sold: 52, active: true },
  { id: VIP, name: 'VIP', prefix: 'VIP-', price: 2500, capacity: 20, sold: 0, active: true },
];

const groupOf8: TicketBundle = {
  id: 'b8', category_id: REG, name: 'Group of 8', size: 8, price: 7000,
  max_bundles: 3, sold: 0, active: true,
};

interface Scenario {
  cart: Record<string, number>;
  bundleCart: Record<string, number>;
  isMember?: boolean;
  memberDiscountPercent?: number;
  coupon?: Coupon | null;
  loyaltyBalance?: number;
  applyPoints?: boolean;
}

const MIN_REDEEM_THRESHOLD = 50;

/** Exactly what app/events/[id]/book/page.tsx computes, in the same order. */
function whatThePageShows(s: Scenario) {
  const discount = s.isMember && (s.memberDiscountPercent || 0) > 0 ? s.memberDiscountPercent! : 0;

  const baseDiscountedPrice = categories.reduce((sum, cat) => {
    const catPrice = discount > 0 ? cat.price - (cat.price * discount) / 100 : cat.price;
    return sum + catPrice * (s.cart[cat.id] || 0);
  }, 0);

  const bundleTotal = [groupOf8].reduce((sum, b) => sum + Number(b.price) * (s.bundleCart[b.id] || 0), 0);
  const cartSubtotal = baseDiscountedPrice + bundleTotal;

  // The page asks /api/coupons/preview, which prices the coupon with applyCoupon on the same
  // subtotal — so the figure it receives is this one.
  const bundleUnits = Object.values(s.bundleCart).reduce((a, b) => a + b, 0);
  const offer = s.coupon
    ? applyCoupon(s.coupon, cartSubtotal, categories as CouponCategory[], (c) => seatsLeft(c), bundleUnits)
    : null;

  const couponOff = Math.min(offer?.discount ?? 0, cartSubtotal);
  const afterCoupon = Math.max(0, Math.round((cartSubtotal - couponOff) * 100) / 100);

  const balance = s.loyaltyBalance ?? 0;
  const maxRedeemable = Math.max(0, Math.min(balance, Math.floor(afterCoupon - 1)));
  const pointsToRedeem =
    s.applyPoints && balance >= MIN_REDEEM_THRESHOLD && maxRedeemable >= 1 ? maxRedeemable : 0;

  const totalPrice = afterCoupon - pointsToRedeem;
  return { subtotal: cartSubtotal, couponOff, pointsToRedeem, totalPrice, chargePaise: grossUpToPaise(totalPrice) };
}

/** What the server will actually charge for the same cart. */
function whatTheServerCharges(s: Scenario) {
  const q = quoteEventCart({
    cart: s.cart,
    categories,
    isLoggedIn: true,
    isMember: !!s.isMember,
    memberDiscountPercent: s.memberDiscountPercent || 0,
    pointsToRedeem: whatThePageShows(s).pointsToRedeem,
    loyaltyBalance: s.loyaltyBalance ?? 0,
    previouslyBought: 0,
    coupon: s.coupon ?? null,
    bundles: [groupOf8],
    bundleCart: s.bundleCart,
  } as never);
  return { subtotal: q.subtotal, couponOff: q.couponDiscount, pointsToRedeem: q.pointsApplied, totalPrice: q.total, chargePaise: grossUpToPaise(q.total) };
}

const coupon = (over: Record<string, unknown> = {}): Coupon => ({
  id: 'c1', code: 'TEST', event_id: null, kind: 'DISCOUNT', scope: 'INDIVIDUAL',
  discount_type: 'PERCENT', discount_value: 20,
  free_category_id: null, free_qty: null,
  max_uses: null, uses: 0, per_account_uses: 1, active: true, expires_at: null,
  ...over,
} as unknown as Coupon);

const SCENARIOS: [string, Scenario][] = [
  ['one individual pass', { cart: { [REG]: 1 }, bundleCart: {} }],
  ['several individual passes', { cart: { [REG]: 3 }, bundleCart: {} }],
  ['a mix of categories', { cart: { [REG]: 2, [VIP]: 1 }, bundleCart: {} }],
  ['the full seven', { cart: { [REG]: 7 }, bundleCart: {} }],
  ['one group only', { cart: {}, bundleCart: { b8: 1 } }],
  ['two groups only', { cart: {}, bundleCart: { b8: 2 } }],
  ['a group and singles', { cart: { [REG]: 2 }, bundleCart: { b8: 1 } }],
  ['member rate on singles', { cart: { [REG]: 3 }, bundleCart: {}, isMember: true, memberDiscountPercent: 10 }],
  ['member rate with a group', { cart: { [REG]: 2 }, bundleCart: { b8: 1 }, isMember: true, memberDiscountPercent: 10 }],
  ['percent coupon on singles', { cart: { [REG]: 2 }, bundleCart: {}, coupon: coupon() }],
  ['percent coupon on a group', { cart: {}, bundleCart: { b8: 1 }, coupon: coupon() }],
  ['percent coupon on both', { cart: { [REG]: 2 }, bundleCart: { b8: 1 }, coupon: coupon() }],
  ['flat coupon', { cart: { [REG]: 2 }, bundleCart: {}, coupon: coupon({ discount_type: 'FLAT', discount_value: 250 }) }],
  ['free-ticket coupon', { cart: { [REG]: 2 }, bundleCart: {}, coupon: coupon({ kind: 'FREE_TICKET', discount_type: null, discount_value: null, free_category_id: REG, free_qty: 1 }) }],
  ['group-scoped free coupon', { cart: {}, bundleCart: { b8: 2 }, coupon: coupon({ kind: 'FREE_TICKET', discount_type: null, discount_value: null, free_category_id: REG, free_qty: 1, scope: 'BUNDLE' }) }],
  ['coupon that both discounts and gifts', { cart: { [REG]: 2 }, bundleCart: {}, coupon: coupon({ kind: 'BOTH', free_category_id: REG, free_qty: 1 }) }],
  ['points only', { cart: { [REG]: 2 }, bundleCart: {}, loyaltyBalance: 300, applyPoints: true }],
  ['points below the threshold are not offered', { cart: { [REG]: 2 }, bundleCart: {}, loyaltyBalance: 20, applyPoints: true }],
  ['points and a coupon', { cart: { [REG]: 2 }, bundleCart: {}, coupon: coupon(), loyaltyBalance: 300, applyPoints: true }],
  ['everything at once', {
    cart: { [REG]: 7 }, bundleCart: { b8: 2 }, isMember: true, memberDiscountPercent: 10,
    coupon: coupon({ kind: 'BOTH', free_category_id: REG, free_qty: 1, scope: 'BUNDLE' }),
    loyaltyBalance: 500, applyPoints: true,
  }],
];

/**
 * What /api/coupons/preview prices a coupon against — through the REAL function it calls.
 *
 * Imported rather than copied, unlike the page formula above, and the difference matters. The
 * page cannot be imported into a test, so its copy can only pin the intent. The preview's base
 * is a pure function, so this exercises the code that actually runs: change couponBase and this
 * fails, which is the only kind of guard worth having on a figure a buyer is shown.
 *
 * It got this wrong once. The member discount was not applied, so a member was quoted a
 * percentage of the FULL price and charged a percentage of the MEMBER price: on a ₹2,098 cart
 * at 10% member and a 20% code, ₹419.60 promised against ₹377.64 taken, and the buyer met the
 * difference at the gateway with nothing on screen to explain it. Both ends were individually
 * defensible, which is why it survived — the only way to catch it is to put them side by side.
 */
function whatThePreviewPrices(s: Scenario) {
  const { subtotal, bundleUnits } = couponBase({
    cart: s.cart,
    bundleCart: s.bundleCart,
    categories,
    bundles: [groupOf8],
    memberDiscountPercent: s.isMember ? (s.memberDiscountPercent || 0) : 0,
  });

  const offer = s.coupon
    ? applyCoupon(s.coupon, subtotal, categories as CouponCategory[], (c) => seatsLeft(c), bundleUnits)
    : null;
  return { subtotal, discount: offer?.discount ?? 0 };
}

describe('the saving the cart promises is the saving that is taken', () => {
  it.each(SCENARIOS)('%s', (_name, scenario) => {
    const previewed = whatThePreviewPrices(scenario);
    const charged = whatTheServerCharges(scenario);
    // The base the coupon is priced on has to be the base it is applied to.
    expect(previewed.subtotal).toBe(charged.subtotal);
    expect(previewed.discount).toBe(charged.couponOff);
  });

  it('does not quietly over-promise to a MEMBER using a percentage code', () => {
    // The exact shape of the bug, pinned on its own so a regression names itself rather than
    // showing up as one row of a parametrised table.
    const member: Scenario = {
      cart: { [REG]: 2 }, bundleCart: {},
      isMember: true, memberDiscountPercent: 10,
      coupon: coupon({ discount_type: 'PERCENT', discount_value: 20 }),
    };
    const previewed = whatThePreviewPrices(member);
    const charged = whatTheServerCharges(member);

    // 2 x 1049 = 2098, less 10% member = 1888.20, less 20% = 377.64 off.
    expect(previewed.subtotal).toBeCloseTo(1888.2, 2);
    expect(previewed.discount).toBeCloseTo(377.64, 2);
    expect(previewed.discount).toBe(charged.couponOff);
    // The number the old code produced — 20% of the undiscounted 2098 — must never come back.
    expect(previewed.discount).not.toBeCloseTo(419.6, 2);
  });

  it('prices a coupon on a bundle at the full bundle price, member or not', () => {
    // Bundles carry their saving in the price. Member-discounting them here would under-charge
    // in the other direction, so the two formulas are checked to agree on that too.
    const s: Scenario = {
      cart: {}, bundleCart: { b8: 1 },
      isMember: true, memberDiscountPercent: 10,
      coupon: coupon(),
    };
    expect(whatThePreviewPrices(s).subtotal).toBe(7000);
    expect(whatThePreviewPrices(s).subtotal).toBe(whatTheServerCharges(s).subtotal);
  });
});

describe('the cart shows what the card is charged', () => {
  it.each(SCENARIOS)('%s', (_name, scenario) => {
    const shown = whatThePageShows(scenario);
    const charged = whatTheServerCharges(scenario);
    expect(shown).toEqual(charged);
  });

  it('agrees to the paisa, including the gateway fee', () => {
    for (const [, scenario] of SCENARIOS) {
      const shown = whatThePageShows(scenario);
      const charged = whatTheServerCharges(scenario);
      expect(shown.chargePaise).toBe(charged.chargePaise);
      // And the buyer is never shown a figure that cannot be charged.
      expect(charged.chargePaise).toBeGreaterThanOrEqual(100);
    }
  });
});
