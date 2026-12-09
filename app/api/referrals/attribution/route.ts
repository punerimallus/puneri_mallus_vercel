import { NextResponse } from 'next/server';
import { getRequestUser } from '@/lib/admin';
import { acknowledgeAttribution, describeAttribution } from '@/lib/referrals/server';
import { cookieFromHeader, REFERRAL_COOKIE } from '@/lib/referrals/core';
import { RATE_RULES, rateKey, rateLimit } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

/**
 * "Who referred me?" — the one question this feature lets a visitor ask.
 *
 *   GET  ?event=<id>   { business: "Mocha House" | null, acknowledged: boolean }
 *   POST ?event=<id>   remember that they have been told, so the welcome shows once
 *
 * It answers only about the CALLER, resolved from our own HttpOnly cookie and their session.
 * There is deliberately no way to ask about a code: an endpoint that answered "who owns
 * JOBKUR-MOCHA?" would let anybody walk the code space and print the whole partner list — which
 * businesses we have signed, for which shows, and that we are paying them at all. That list is
 * the commercially sensitive part of this feature, not the ticket prices.
 *
 * Reachable without signing in, because the common scan is somebody who has never logged in: they
 * point a camera at a poster, land on the booking page, and should see whose poster it was.
 *
 * Never fails loudly. A null business just means no badge — the sale still attributes off the
 * cookie at checkout, which does not depend on this route having worked.
 */
function eventIdFrom(req: Request): string {
  const raw = new URL(req.url).searchParams.get('event') ?? '';
  // Mirrors the scrubbing the resolver applies to the cookie's copy, so the two can be compared
  // at all. An id that survives this and is not the caller's own simply resolves to nothing.
  return raw.replace(/[^A-Za-z0-9]/g, '').slice(0, 64);
}

/** Nobody may cache a reply that names one specific person's referring business. */
function noStore(res: NextResponse): NextResponse {
  res.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  return res;
}

export async function GET(req: Request) {
  const eventId = eventIdFrom(req);
  const nothing = () => noStore(NextResponse.json({ business: null, acknowledged: false }));
  if (!eventId) return nothing();

  const limit = rateLimit(rateKey('referralLookup', null, req), RATE_RULES.referralLookup);
  if (!limit.ok) return nothing();

  const cookie = cookieFromHeader(req.headers.get('cookie'), REFERRAL_COOKIE);

  // Signed in or not, both are ordinary. The cookie alone answers for a first-time scanner; the
  // account answers on a second device where no cookie was ever set.
  let userId: string | null = null;
  try {
    const user = await getRequestUser();
    userId = user?.id ?? null;
  } catch {
    // An unreadable session is not an error here: carry on with the cookie alone.
  }

  // No cookie AND nobody signed in means there is nothing this could possibly resolve, and no
  // reason to touch the database.
  if (!cookie && !userId) return nothing();

  const found = await describeAttribution(cookie, eventId, userId);
  if (!found) return nothing();

  return noStore(NextResponse.json({ business: found.businessName, acknowledged: found.acknowledged }));
}

/**
 * Mark the welcome as seen.
 *
 * Only meaningful for a signed-in person, whose claim row can hold it and who should therefore
 * not be greeted again on a different device. An anonymous scanner is turned away by the API
 * bouncer and their browser remembers locally instead, which is the right amount of effort for
 * a greeting.
 */
export async function POST(req: Request) {
  const eventId = eventIdFrom(req);
  if (!eventId) return NextResponse.json({ ok: false });

  let userId: string | null = null;
  try {
    const user = await getRequestUser();
    userId = user?.id ?? null;
  } catch {
    userId = null;
  }
  if (!userId) return NextResponse.json({ ok: false }, { status: 401 });

  const ok = await acknowledgeAttribution(userId, eventId);
  return NextResponse.json({ ok });
}
