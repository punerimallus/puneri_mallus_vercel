import { NextResponse } from 'next/server';
import { getRequestUser } from '@/lib/admin';
import { claimReferral } from '@/lib/referrals/server';
import { cookieFromHeader, REFERRAL_COOKIE, unpackCookie } from '@/lib/referrals/core';

export const dynamic = 'force-dynamic';

/**
 * Bind the referral cookie in this browser to the signed-in account.
 *
 * THIS is the call that makes a business's QR survive a change of device, and it is the reason
 * the whole claim mechanism exists rather than relying on the cookie alone:
 *
 *   scan at the counter on a phone  →  sign in on that phone  →  THIS RUNS
 *   →  go home, open a laptop, buy  →  the business is still credited
 *
 * Without it the claim would only ever be written by checkout itself, which means it would only
 * exist for people who were already going to be credited anyway — the cookie would have carried
 * them. The whole point is to record the binding BEFORE they wander off to another device.
 *
 * Called by the booking page the moment it has both a session and a cookie. Takes no body: the
 * code comes from our own HttpOnly cookie and the user from the session, so there is nothing
 * here a caller can choose. The most a determined signed-in visitor achieves is binding their
 * own account to a business that really does have a live QR for that event.
 */
export async function POST(req: Request) {
  // The middleware bouncer already turns away anonymous callers to /api/*, so reaching here
  // without a session should be impossible. Checked anyway, because "should be impossible" is
  // not an access control.
  const user = await getRequestUser();
  if (!user?.id) {
    return NextResponse.json({ claimed: false }, { status: 401 });
  }

  const parsed = unpackCookie(cookieFromHeader(req.headers.get('cookie'), REFERRAL_COOKIE));
  // No cookie, or one too old to honour. Not an error — most visitors arrive without ever
  // having scanned anything, and this endpoint is called on every booking page load.
  if (!parsed) {
    return NextResponse.json({ claimed: false });
  }

  const claimed = await claimReferral(user.id, parsed.code, parsed.eventId);
  // Deliberately says nothing about WHICH business, or what they earn. The buyer has no need
  // for it and it is not their information.
  return NextResponse.json({ claimed });
}
