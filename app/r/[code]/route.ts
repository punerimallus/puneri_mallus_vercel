import { NextResponse } from 'next/server';
import { claimReferral, recordScan } from '@/lib/referrals/server';
import { getRequestUser } from '@/lib/admin';
import { ATTRIBUTION_SECONDS, REFERRAL_COOKIE, bookingPathFor, packCookie } from '@/lib/referrals/core';
import { RATE_RULES, rateKey, rateLimit } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

/**
 * Never let this response be cached or shared.
 *
 * It carries a Set-Cookie naming one specific business. A CDN or a corporate proxy that cached
 * it would hand the next person through the same door somebody else's referral cookie, quietly
 * crediting the wrong shop for their ticket. `force-dynamic` already stops Next caching it;
 * this says the same thing to every hop in between, which is the one that would do the damage.
 */
function noStore(res: NextResponse): NextResponse {
  res.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  return res;
}

/**
 * Where a business's QR code lands: /r/JOBKUR-MOCHA
 *
 * Counts the scan, remembers which business sent this person, and forwards them into the
 * booking page for the event the QR was printed for.
 *
 * Why the QR encodes this and not the booking URL directly:
 *
 *   1. It is short enough to print small and still scan, and to read off a poster by hand.
 *   2. The scan is counted SERVER-SIDE. A business will ask what their poster achieved, and
 *      "412 scans, 23 sales" is a different conversation from "23 sales".
 *   3. It sets an HttpOnly cookie, which is what lets the checkout read the referral from its
 *      own request instead of trusting the browser to report it. That is the difference between
 *      a commission that cannot be forged and one that can.
 *   4. The event lives in one database row rather than on a printed sticker, so a QR already on
 *      a shop counter can be re-pointed at next month's show.
 *
 * Always redirects, never errors. A QR outlives the deal that paid for it; somebody scanning
 * last season's sticker should land on the events page, not on a stack trace.
 */
export async function GET(req: Request, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const origin = new URL(req.url).origin;

  // Open to the internet and it writes on every hit, so it gets a ceiling. A visitor over the
  // limit is still sent somewhere useful — they are far more likely to be a shop's WiFi than an
  // attacker — but their scan is not counted and no cookie is set.
  const limit = rateLimit(rateKey('referralScan', null, req), RATE_RULES.referralScan);
  if (!limit.ok) {
    return noStore(NextResponse.redirect(new URL('/events', origin), { status: 307 }));
  }

  const link = await recordScan(code);

  // Unknown, expired or switched off: send them to the events list rather than nowhere. No
  // cookie is set, so nothing is credited — which is the correct outcome for a dead code.
  if (!link) {
    return noStore(NextResponse.redirect(new URL('/events', origin), { status: 307 }));
  }

  // Already signed in when they scanned? Then bind it to the account now, and the credit no
  // longer depends on this browser keeping a cookie. Most returning visitors are signed in on
  // their phone, so this is the common path, not the clever one.
  //
  // Awaited, but cheap and never fatal: getRequestUser verifies the session token (locally when
  // the project uses signing keys) and claimReferral swallows its own errors. A failure here
  // costs nothing — the cookie below still carries this sale, and checkout will promote it to a
  // claim at the point of purchase.
  try {
    const user = await getRequestUser();
    if (user?.id) await claimReferral(user.id, link.code, link.event_id);
  } catch (e) {
    console.error('REFERRAL_CLAIM_ON_SCAN_SKIPPED:', e);
  }

  const target = new URL(bookingPathFor(link.event_id), origin);
  const res = noStore(NextResponse.redirect(target, { status: 307 }));

  res.cookies.set({
    name: REFERRAL_COOKIE,
    value: packCookie(link.code, link.event_id),
    maxAge: ATTRIBUTION_SECONDS,
    path: '/',
    // The browser has no reason to read this, and script that cannot read it cannot rewrite it
    // to point at a different business.
    httpOnly: true,
    // Lax, not Strict: the scanner arrives from a camera app as a top-level navigation, and
    // Strict would withhold the cookie on exactly that first cross-site hop — which is every
    // single scan.
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
  });

  // Last scan wins. Somebody who scans two businesses' QRs is credited to the second, because
  // that is the one that was in front of them when they decided to buy.
  return res;
}
