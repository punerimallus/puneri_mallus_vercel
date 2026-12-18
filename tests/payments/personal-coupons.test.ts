// Personal coupons: a code made out to ONE phone number.
//
// The whole security of the feature is in ONE question — which number does this request get to
// claim as its own? — so most of this file is about where that number may and may not come
// from. The answer has to be the login credential and nothing else, because every other place a
// phone number is written down on this site is written there by the user.
//
// The enforcement under the row lock lives in tests/sql/coupon-phone-binding.test.ts, against a
// real Postgres. This is the arithmetic, the validation and the wording around it.

import { describe, expect, it } from 'vitest';
import {
  applyCoupon,
  checkCouponInput,
  couponError,
  couponPhoneAllows,
  discountFor,
  isPersonal,
  type Coupon,
  type CouponCategory,
} from '@/lib/payments/coupons';
import { compPhone, credentialPhone, phoneGhostEmail } from '@/lib/payments/identity';
import { PaymentInputError } from '@/lib/payments/types';

const MINE = '9890122274';
const THEIRS = '8669865623';

const GHOST = `${MINE}@punerimallus.com`;

const CATS: CouponCategory[] = [
  { id: 'c1', name: 'REGULAR', prefix: 'REG-', price: 1000, capacity: 100, sold: 0 },
];

const personal = (over: Partial<Coupon> = {}): Coupon => ({
  id: 'k1',
  code: 'FORPRIYA',
  kind: 'DISCOUNT',
  discount_type: 'PERCENT',
  discount_value: 20,
  phone_number: MINE,
  max_uses: 1,
  per_account_uses: 1,
  active: true,
  ...over,
});

// ==========================================================================================
describe('telling a personal coupon from an ordinary one', () => {
  it('is personal when a real mobile is on it', () => {
    expect(isPersonal(personal())).toBe(true);
  });

  it('is NOT personal when the column is empty', () => {
    for (const blank of [null, undefined, '', '   ']) {
      expect(isPersonal({ phone_number: blank as string | null })).toBe(false);
    }
  });

  it('is NOT personal when the column holds something that is not a mobile', () => {
    // Fails OPEN rather than closed, and deliberately. The database constraint makes this row
    // impossible, so reaching here means something unforeseen — and a coupon that silently
    // matches nobody is worse than one that behaves like the ordinary code it resembles.
    for (const junk of ['123', 'priya', '0000000000', '5890122274']) {
      expect(isPersonal({ phone_number: junk })).toBe(false);
    }
  });
});

describe('who may spend one', () => {
  it('lets the account that signs in with that number through', () => {
    expect(couponPhoneAllows(personal(), GHOST)).toBe(true);
  });

  it('lets ANY account through an unbound coupon', () => {
    const open = personal({ phone_number: null });
    expect(couponPhoneAllows(open, GHOST)).toBe(true);
    expect(couponPhoneAllows(open, `${THEIRS}@punerimallus.com`)).toBe(true);
    expect(couponPhoneAllows(open, 'rohit@gmail.com')).toBe(true);
    expect(couponPhoneAllows(open, null)).toBe(true);
    expect(couponPhoneAllows(null, null)).toBe(true);
  });

  it('refuses a different number', () => {
    expect(couponPhoneAllows(personal(), `${THEIRS}@punerimallus.com`)).toBe(false);
  });

  it('refuses an account whose credential is a real address', () => {
    // An email credential proves nothing about which phone its owner holds. Admins and
    // pre-phone-login membership accounts land here, and that is the intended answer.
    expect(couponPhoneAllows(personal(), 'rohit@gmail.com')).toBe(false);
    expect(couponPhoneAllows(personal(), 'admin@punerimallus.com')).toBe(false);
  });

  it('refuses a session with no credential at all', () => {
    for (const nothing of [null, undefined, '', '   ']) {
      expect(couponPhoneAllows(personal(), nothing)).toBe(false);
    }
  });

  it('reads the ghost address whatever case it is stored in', () => {
    expect(couponPhoneAllows(personal(), GHOST.toUpperCase())).toBe(true);
    expect(couponPhoneAllows(personal(), `  ${GHOST}  `)).toBe(true);
  });

  it('matches however the ADMIN punctuated the number when issuing it', () => {
    // The admin form normalises, but a row written by any other route must still match the
    // person it was meant for.
    for (const written of [MINE, `+91${MINE}`, `91${MINE}`, `+91 98901 22274`, `98901-22274`]) {
      expect(couponPhoneAllows(personal({ phone_number: written }), GHOST)).toBe(true);
    }
  });

  it('cannot be satisfied by an address that merely CONTAINS the number', () => {
    // The regex behind this is anchored. Without that, "9890122274@evil.com" — an address
    // anybody can sign up with — would read as the phone account 9890122274.
    for (const impostor of [
      `${MINE}@gmail.com`,
      `${MINE}@punerimallus.com.evil.com`,
      `x${MINE}@punerimallus.com`,
      `${MINE}1@punerimallus.com`,
      `${MINE}@punerimallusXcom`,
    ]) {
      expect(couponPhoneAllows(personal(), impostor)).toBe(false);
    }
  });

  it('round-trips the address the entry gate actually creates', () => {
    // Keeps the binding and the sign-in in step: if GlobalEntryGate's address shape ever
    // changes, this is what fails rather than a guest at a checkout.
    expect(couponPhoneAllows(personal(), phoneGhostEmail(MINE))).toBe(true);
    expect(credentialPhone(phoneGhostEmail(MINE))).toBe(MINE);
  });
});

describe('what it is worth once it is allowed', () => {
  it('comes off the cart value directly, as a percentage', () => {
    expect(discountFor(personal({ discount_value: 20 }), 3000)).toBe(600);
  });

  it('is capped at the cart, so it can never become a refund', () => {
    expect(discountFor(personal({ discount_type: 'FLAT', discount_value: 5000 }), 1200)).toBe(1200);
  });

  it('is bound to no category: it applies whatever is in the cart', () => {
    const offer = applyCoupon(personal(), 2500, CATS, () => 100);
    expect(offer?.discount).toBe(500);
    // Nothing free, nothing category-specific — just money off the whole cart.
    expect(offer?.freeLines).toEqual([]);
    expect(offer?.freePasses).toBe(0);
    expect(offer?.summary).toBe('20% off');
  });

  it('is worth the same whatever the cart is made of', () => {
    const a = applyCoupon(personal(), 2000, CATS, () => 100);
    const b = applyCoupon(personal(), 2000, [], () => null);
    expect(a?.discount).toBe(b?.discount);
  });
});

describe('what an admin may type into the form', () => {
  const base = { code: 'FORPRIYA', kind: 'DISCOUNT', discountType: 'PERCENT', discountValue: 20 };

  it('stores a number as the bare ten digits, however it was typed', () => {
    for (const typed of [MINE, `+91${MINE}`, `91${MINE}`, ` +91 98901 22274 `, '98901-22274']) {
      expect(checkCouponInput({ ...base, phoneNumber: typed }, []).phoneNumber).toBe(MINE);
    }
  });

  it('leaves it null when the field is blank, which is the ordinary coupon', () => {
    for (const blank of [undefined, null, '', '   ']) {
      expect(checkCouponInput({ ...base, phoneNumber: blank }, []).phoneNumber).toBeNull();
    }
  });

  it('refuses a number that is not an Indian mobile, rather than storing null', () => {
    // Quietly dropping it would create a code the admin believes is personal and anybody can
    // spend — the one failure here that is invisible until it has been used.
    for (const bad of ['12345', '1234567890', '5890122274', '98901222749999', 'priya']) {
      expect(() => checkCouponInput({ ...base, phoneNumber: bad }, []))
        .toThrow(PaymentInputError);
    }
  });

  it('says what is wrong in words an admin can act on', () => {
    try {
      checkCouponInput({ ...base, phoneNumber: '12345' }, []);
      throw new Error('should have refused');
    } catch (e) {
      expect((e as PaymentInputError).message).toMatch(/10 digits|mobile/i);
      expect((e as PaymentInputError).message).toMatch(/blank/i);
    }
  });

  it('still accepts the one-time, any-category shape the box office actually uses', () => {
    const clean = checkCouponInput(
      { ...base, discountValue: 15, maxUses: 1, perAccountUses: 1, phoneNumber: MINE, note: 'Goodwill' },
      [],
    );
    expect(clean).toMatchObject({
      code: 'FORPRIYA',
      kind: 'DISCOUNT',
      discountType: 'PERCENT',
      discountValue: 15,
      maxUses: 1,
      perAccountUses: 1,
      phoneNumber: MINE,
      // Not bound to any category: a discount coupon gives no free passes.
      freeCategoryId: null,
      freeQty: null,
    });
  });

  it('refuses a percentage over a hundred, bound or not', () => {
    expect(() => checkCouponInput({ ...base, discountValue: 120, phoneNumber: MINE }, []))
      .toThrow(/cannot be more than 100/i);
  });
});

describe('what the buyer is told', () => {
  it('turns COUPON_NOT_YOURS into a sentence that names the fix', () => {
    const e = couponError('COUPON_NOT_YOURS');
    expect(e).toBeInstanceOf(PaymentInputError);
    expect(e!.message).toMatch(/different phone number/i);
    expect(e!.message).toMatch(/sign in/i);
    expect(e!.status).toBe(403);
  });

  it('does not pretend the code is unknown', () => {
    // The person reading it is almost always its rightful owner in the wrong account — they
    // were sent the code on the very number it is bound to. "Not recognised" would send them
    // hunting for a typo that is not there.
    expect(couponError('COUPON_NOT_YOURS')!.message).not.toMatch(/not recognised|spelling/i);
  });

  it('still maps every refusal it mapped before', () => {
    expect(couponError('COUPON_UNKNOWN')!.status).toBe(404);
    expect(couponError('COUPON_INACTIVE')!.message).toMatch(/no longer active/i);
    expect(couponError('COUPON_EXPIRED')!.message).toMatch(/expired/i);
    expect(couponError('COUPON_EXHAUSTED')!.message).toMatch(/fully used up/i);
    expect(couponError('COUPON_ALREADY_USED:1')!.message).toMatch(/already used/i);
    expect(couponError('something else entirely')).toBeNull();
  });
});

describe('the one shared definition of a phone number', () => {
  it('reduces every shape to the same ten digits', () => {
    for (const typed of [MINE, `+91${MINE}`, `91${MINE}`, `+91 98901 22274`, `0${MINE}`.slice(1)]) {
      expect(compPhone(typed)).toBe(MINE);
    }
  });

  it('keeps the coupon binding and the comp register reading one number the same way', () => {
    // comp.ts re-exports these from identity.ts rather than keeping a second copy. Two
    // implementations of "which account is 9890122274" that are meant to agree are two that
    // eventually do not — and the day they diverge, a guest's comp and their coupon stop
    // pointing at the same person.
    expect(compPhone(' +91 98901 22274 ')).toBe(compPhone('9890122274'));
    expect(credentialPhone(phoneGhostEmail(' +91 98901 22274 '))).toBe(MINE);
  });
});
