import { NextResponse } from 'next/server';
import { getRequestUser } from '@/lib/admin';
import { getEventSnapshot, supabaseAdmin } from '@/lib/payments/server';
import { applyCoupon, couponBase, couponError, couponPhoneAllows, normalizeCode, type Coupon, type CouponCategory } from '@/lib/payments/coupons';
import { seatsLeft } from '@/lib/payments/seats';
import { PaymentInputError } from '@/lib/payments/types';
import { RATE_RULES, rateKey, rateLimit } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

/**
 * What a coupon would be worth on this cart — WITHOUT claiming it.
 *
 * The cart needs to show the offer before the buyer commits, but a preview must never spend a
 * use: somebody typing codes to see what sticks would otherwise burn a limited coupon without
 * buying anything. So this reads, checks and prices, and the real claim happens inside the
 * order route under a row lock.
 *
 * The consequence is a small race — a coupon can be exhausted between the preview and the
 * payment — and that is the right way round. The buyer sees "fully used up" at Pay instead of
 * being quietly charged full price.
 */
export async function POST(req: Request) {
  try {
    // Logged in only. The checkout is, and an open endpoint here is a way to test codes in
    // bulk against the database for free.
    const user = await getRequestUser();
    if (!user) return NextResponse.json({ error: 'Please log in to use a coupon.' }, { status: 401 });

    // Guessing codes is the obvious attack on a coupon system, so it is rate limited like the
    // checkout it belongs to.
    const limit = rateLimit(rateKey('couponPreview', user.id, req), RATE_RULES.createOrder);
    if (!limit.ok) {
      return NextResponse.json(
        { error: 'Too many tries. Please wait a moment.' },
        { status: 429, headers: { 'Retry-After': String(limit.retryAfter) } },
      );
    }

    const body = await req.json().catch(() => ({}));
    const code = normalizeCode(body?.code);
    const eventId = String(body?.eventId || '').trim();
    if (!code) throw new PaymentInputError('Enter a coupon code.');
    if (!eventId) throw new PaymentInputError('Event is missing.');

    const db = supabaseAdmin();
    const { data: coupon, error } = await db
      .from('coupons').select('*').eq('code', code).maybeSingle();
    if (error) {
      if (/coupons|does not exist/i.test(error.message)) {
        throw new PaymentInputError('Coupons are not set up yet.', 409);
      }
      throw new Error(error.message);
    }

    // Everything claim_coupon would refuse, checked here too so the buyer hears it now rather
    // than at Pay. The authoritative check is still the one under the lock.
    const refuse = (raised: string) => {
      const friendly = couponError(raised);
      throw friendly ?? new PaymentInputError('That coupon cannot be used.', 409);
    };
    if (!coupon) refuse('COUPON_UNKNOWN');
    if (!coupon!.active) refuse('COUPON_INACTIVE');
    if (coupon!.expires_at && new Date(coupon!.expires_at) <= new Date()) refuse('COUPON_EXPIRED');
    if (coupon!.event_id && coupon!.event_id !== eventId) refuse('COUPON_WRONG_EVENT');
    // Whose it is, before whether any is left — the same order claim_coupon uses, and for the
    // same reason: telling a stranger who guessed a personal code "fully used up" confirms the
    // code is real, while "issued to a different number" is both true and the sentence its
    // rightful owner needs when they hit it from the wrong account.
    //
    // `user.email` is the address the session was signed in with, straight from the verified
    // token. Not the profile's email, and not its phone_number: the profile form writes both
    // and RLS lets a user set them to anything, so a coupon checked against either could be
    // taken by typing somebody else's number into one's own profile.
    if (!couponPhoneAllows(coupon as Coupon, user.email)) refuse('COUPON_NOT_YOURS');
    if (coupon!.max_uses != null && (coupon!.uses || 0) >= coupon!.max_uses) refuse('COUPON_EXHAUSTED');

    const { count: mine } = await db
      .from('coupon_redemptions')
      .select('id', { count: 'exact', head: true })
      .eq('coupon_id', coupon!.id)
      .eq('user_id', user.id);
    if ((mine ?? 0) >= (coupon!.per_account_uses || 1)) {
      refuse(`COUPON_ALREADY_USED:${coupon!.per_account_uses || 1}`);
    }

    // Priced against the cart as it stands, so the buyer sees the real figure rather than a
    // percentage they have to apply themselves.
    const { data: categories } = await db
      .from('event_ticket_categories').select('*').eq('event_id', eventId);
    const { data: bundleOffers } = await db
      .from('ticket_bundles').select('id, category_id, size, price, active').eq('event_id', eventId);

    const cart = (body?.cart && typeof body.cart === 'object') ? body.cart as Record<string, number> : {};
    const bundleCart = (body?.bundles && typeof body.bundles === 'object') ? body.bundles as Record<string, number> : {};

    // The MEMBER DISCOUNT comes off before the coupon is priced, because that is the order
    // quoteEventCart uses at checkout and this number is shown to a buyer as what they will
    // save.
    //
    // Without it a member was quoted a percentage of the full price and charged a percentage of
    // the member price: 20% of a ₹1,000 cart previewed as ₹200 off, while the order route took
    // 20% of the ₹900 a member actually pays and charged ₹20 more than the cart promised. Both
    // ends were individually right and the buyer saw the difference at the gateway.
    //
    // Read from the account and the event, never from the request: a browser that could assert
    // `isMember` could assert its way to member pricing.
    //
    // The event is only fetched for an ACTUAL member, and that ordering is the point. The
    // snapshot lives in MongoDB, which this endpoint otherwise never touches, so reading it
    // unconditionally would put a second database between every buyer and their coupon — and
    // the great majority of buyers are not members and need nothing from it. A non-member's
    // preview is now exactly as dependent on Mongo as it was before this change: not at all.
    const { data: profile } = await db
      .from('profiles').select('is_member').eq('id', user.id).maybeSingle();

    let memberOff = 0;
    if (profile?.is_member) {
      // Refused rather than guessed. Falling back to zero here would quote a member the full
      // percentage and charge them the member one — reintroducing the exact mismatch this
      // ordering exists to remove, silently, and only for the people who are owed a discount.
      // Asking them to try again costs a tap; quoting a figure we cannot stand behind costs
      // their trust at the gateway.
      const snapshot = await getEventSnapshot(eventId).catch(() => {
        throw new PaymentInputError('Could not check that coupon just now. Please try again in a moment.', 503);
      });
      memberOff = Math.max(0, Math.min(100, Number(snapshot?.memberDiscount) || 0));
    }

    // One shared sum, so this endpoint and quoteEventCart cannot drift again. See couponBase.
    const { subtotal, bundleUnits } = couponBase({
      cart,
      bundleCart,
      categories: (categories || []) as { id: string; price: number }[],
      bundles: (bundleOffers || []) as { id: string; price: number }[],
      memberDiscountPercent: memberOff,
    });

    if (subtotal <= 0) throw new PaymentInputError('Add a ticket to your cart before applying a coupon.');

    const offer = applyCoupon(
      coupon as Coupon,
      subtotal,
      (categories || []) as CouponCategory[],
      (c) => seatsLeft(c),
      bundleUnits,
    );

    return NextResponse.json({
      ok: true,
      code,
      summary: offer?.summary ?? '',
      discount: offer?.discount ?? 0,
      freePasses: offer?.freePasses ?? 0,
      freeName: offer?.freeLines[0]?.name ?? null,
    });
  } catch (e) {
    if (e instanceof PaymentInputError) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error('[coupon preview]', e);
    return NextResponse.json({ error: 'Could not check that coupon.' }, { status: 500 });
  }
}
