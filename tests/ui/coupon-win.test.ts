// What the coupon celebration says.
//
// The burst itself is decoration, but the words in it are a claim about money, shown at the one
// moment a buyer is paying attention. The case worth guarding is a coupon whose entire value is
// FREE PASSES: it discounts nothing, so leading with the rupees would announce "₹0 off" inside a
// box covered in confetti.

import { describe, expect, it } from 'vitest';
import { couponWinText } from '@/components/CouponWin';

describe('what the burst says', () => {
  it('leads with the money when there is money off', () => {
    expect(couponWinText(340, 0)).toEqual({ headline: '₹340 off', sub: 'Coupon applied' });
  });

  it('formats thousands the Indian way', () => {
    // ₹1,40,000 — not ₹140,000. The rest of the site reads in lakhs and so should this.
    expect(couponWinText(140000, 0).headline).toBe('₹1,40,000 off');
  });

  it('rounds to whole rupees rather than showing paise in a celebration', () => {
    expect(couponWinText(339.6, 0).headline).toBe('₹340 off');
  });

  it('NEVER says "₹0 off" for a free-pass coupon', () => {
    // The case this function exists for.
    expect(couponWinText(0, 2)).toEqual({ headline: '2 free passes', sub: 'Coupon applied' });
  });

  it('gets the singular right for one free pass', () => {
    expect(couponWinText(0, 1).headline).toBe('1 free pass');
  });

  it('mentions both when a coupon does both', () => {
    expect(couponWinText(200, 1)).toEqual({ headline: '₹200 off', sub: 'plus 1 free pass' });
    expect(couponWinText(200, 3).sub).toBe('plus 3 free passes');
  });

  it('still says something true if it is somehow fired on nothing', () => {
    expect(couponWinText(0, 0).headline).toBe('Coupon applied');
  });

  it('is not fooled by junk from the server', () => {
    // discount and freePasses are Number()'d from a JSON response.
    expect(couponWinText(NaN, NaN).headline).toBe('Coupon applied');
    expect(couponWinText(-50, 0).headline).toBe('Coupon applied');
    expect(couponWinText(0, -2).headline).toBe('Coupon applied');
  });
});
