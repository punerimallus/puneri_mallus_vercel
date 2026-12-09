// Referrals, database side.
//
// Every function here answers a question the TICKET SALE does not depend on, so every one of
// them swallows its own errors and returns a null-ish answer instead of throwing. A referral
// table that is missing, locked, or not yet migrated must cost us one unattributed sale and
// nothing else.
//
// That is not a general style — the payment code in lib/payments deliberately does the
// opposite and refuses to take money when it cannot verify what it is selling. The difference
// is what the failure costs: there, taking money we cannot fulfil; here, forgetting to credit a
// cafe with ₹90, which the admin screen lets somebody fix by hand.

import { supabaseAdmin } from '@/lib/payments/server';
import {
  ATTRIBUTION_SECONDS,
  commissionBase,
  isPriceSafe,
  isValidCode,
  normalizeCode,
  unpackCookie,
  type ReferralLink,
} from './core';

/** What resolve_referral_link and resolve_referral_claim both return. */
interface ResolvedLink {
  link_id: string;
  partner_id: string;
  code: string;
  commission_percent: number;
  business_name?: string | null;
  /** resolve_referral_claim only. */
  claimed_at?: string | null;
  /** resolve_referral_claim only. Null until the buyer has been told who referred them. */
  acknowledged_at?: string | null;
}

/**
 * Who referred this request, decided once.
 *
 * Both the money (what we stamp on the order) and the cosmetics (the "Referred by Mocha House"
 * line on the booking page) read this. That is the point of it being one function: resolved
 * twice, the page could credit the buyer's goodwill to one shop while the payout report credited
 * another, and the first anybody would hear of it is a business asking why their number is wrong.
 */
export interface ResolvedAttribution {
  linkId: string;
  code: string;
  percent: number;
  businessName: string;
  /** True once this person has been shown who referred them, for THIS business. */
  acknowledged: boolean;
  /** Which signal won. Diagnostic only; nothing branches on it. */
  source: 'cookie' | 'claim';
}

const log = (message: string, extra?: unknown) => console.error(`[referrals] ${message}`, extra ?? '');

/** What record_referral_scan hands back: enough to set the cookie and redirect. */
export interface ScannedLink {
  link_id: string;
  partner_id: string;
  business_name: string;
  event_id: string;
  commission_percent: number;
  code: string;
}

/**
 * Count a scan and fetch what the QR points at, in one round trip.
 *
 * Returns null for an unknown code, a switched-off deal, a switched-off business, or any
 * database trouble at all. The caller sends the scanner to the events page in that case: a
 * poster outlives the deal that paid for it, and somebody scanning last month's sticker should
 * land somewhere useful rather than on an error.
 */
export async function recordScan(rawCode: unknown): Promise<ScannedLink | null> {
  const code = normalizeCode(rawCode);
  if (!isValidCode(code)) return null;

  try {
    const { data, error } = await supabaseAdmin().rpc('record_referral_scan', { p_code: code });
    if (error) {
      log('SCAN_RPC_FAILED', { code, message: error.message });
      return null;
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row?.link_id || !row?.event_id) return null;
    return {
      link_id: String(row.link_id),
      partner_id: String(row.partner_id),
      business_name: String(row.business_name ?? ''),
      event_id: String(row.event_id),
      commission_percent: Number(row.commission_percent) || 0,
      code: String(row.code ?? code),
    };
  } catch (e) {
    log('SCAN_FAILED', { code, e });
    return null;
  }
}

/** The four columns a referred sale stamps onto its order row. */
export interface ReferralStamp {
  referral_link_id: string;
  referral_code: string;
  referral_percent: number;
  referral_base: number;
}

/**
 * Decide which business, if any, referred this request.
 *
 * `cookie` is the raw pm_ref value off the request — NOT anything from the request body. That
 * is the single most important line in this feature: a referral code that arrives in a JSON
 * payload is a number anyone can type, attached to money we later pay out.
 *
 * Returns null — "credit nobody" — for all of:
 *   - no cookie, and no signed-in account with a claim
 *   - a cookie that does not parse, or is older than the attribution window
 *   - a code that no longer resolves to a live deal
 *   - a deal for a DIFFERENT event than the one being looked at
 *   - any database error whatsoever
 *
 * The event check is not a formality. Without it a QR agreed for a ₹300 show at 10% would earn
 * on a ₹5,000 show the business never promoted, because the cookie outlives the visit.
 */
export async function resolveAttribution(
  cookie: unknown,
  eventId: string,
  userId?: string | null,
  { promote = true }: { promote?: boolean } = {},
): Promise<ResolvedAttribution | null> {
  const sameEvent = String(eventId).replace(/[^A-Za-z0-9]/g, '');
  const parsed = unpackCookie(cookie);

  // A cookie from a DIFFERENT event is the common case — somebody scanned a QR, then browsed to
  // another show — and is not an error worth a round trip. Dropped here rather than queried.
  const fromCookie = parsed && parsed.eventId === sameEvent ? parsed : null;

  // Nothing to go on at all: no usable cookie and nobody signed in to have a claim.
  if (!fromCookie && !userId) return null;

  try {
    const db = supabaseAdmin();

    // Two independent signals, and they can disagree.
    //
    //   the COOKIE  the last scan made in THIS browser
    //   the CLAIM   the last scan we ever managed to tie to this ACCOUNT, from any device
    //
    // The claim is what makes "scan on the phone, pay on the laptop" work. The cookie is what
    // covers somebody who has not signed in yet. Both are asked for, and the MORE RECENT scan
    // wins — which is only decidable because the cookie carries its timestamp.
    const [linkRes, claimRes] = await Promise.all([
      fromCookie
        ? db.rpc('resolve_referral_link', { p_code: fromCookie.code, p_event_id: eventId })
        : Promise.resolve({ data: null, error: null }),
      userId
        ? db.rpc('resolve_referral_claim', {
            p_user_id: userId,
            p_event_id: eventId,
            p_max_age_seconds: ATTRIBUTION_SECONDS,
          })
        : Promise.resolve({ data: null, error: null }),
    ]);

    if (linkRes.error) log('LINK_READ_FAILED', { code: fromCookie?.code, message: linkRes.error.message });
    if (claimRes.error) log('CLAIM_READ_FAILED', { userId, message: claimRes.error.message });

    const first = <T,>(d: unknown): T | null => (Array.isArray(d) ? (d[0] ?? null) : ((d as T) ?? null));
    const viaCookie = first<ResolvedLink>(linkRes.data);
    const viaClaim = first<ResolvedLink & { claimed_at?: string }>(claimRes.data);

    // Pick the winner. A cookie scan beats a claim only when it is genuinely newer; otherwise
    // the account's own history stands. Without the comparison a month-old cookie on a laptop
    // would outrank a claim made this morning on the phone.
    let chosen: ResolvedLink | null = null;
    if (viaCookie && viaClaim) {
      const claimAt = Date.parse(String(viaClaim.claimed_at ?? '')) || 0;
      chosen = (fromCookie?.at ?? 0) >= claimAt ? viaCookie : viaClaim;
    } else {
      chosen = viaCookie ?? viaClaim;
    }
    if (!chosen?.link_id) return null;

    // Promote the cookie into a durable claim. THIS is what frees the credit from the device:
    // once written, the same person buying later from a laptop, a cleared browser or a new
    // phone is still credited to this business, with no cookie involved.
    //
    // Non-fatal — a claim that fails to write costs nothing today, because the cookie in hand
    // has already decided this sale. Skipped entirely when the caller only wants to LOOK
    // (the badge on the booking page), so that reading the page never writes.
    if (promote && userId && viaCookie && chosen === viaCookie) {
      await db
        .rpc('claim_referral', { p_user_id: userId, p_code: String(viaCookie.code), p_event_id: eventId })
        .then(({ error }) => { if (error) log('CLAIM_WRITE_FAILED', error.message); });
    }

    const percent = Number(chosen.commission_percent) || 0;
    if (percent <= 0) return null;

    // Have we already told this person who referred them?
    //
    // Deliberately NOT read off `chosen`. The cookie and the claim are written milliseconds
    // apart by the same scan, so which of them wins the recency comparison above is a coin
    // toss — and reading the flag from the cookie branch would mean it was never set, and the
    // buyer got greeted on every single page load. The question is about the BUSINESS, so it is
    // answered from the claim whenever the claim names the same one.
    const acknowledged = Boolean(
      viaClaim && String(viaClaim.link_id) === String(chosen.link_id) && viaClaim.acknowledged_at,
    );

    return {
      linkId: String(chosen.link_id),
      code: String(chosen.code),
      percent,
      businessName: String(chosen.business_name ?? '').trim(),
      acknowledged,
      source: chosen === viaCookie ? 'cookie' : 'claim',
    };
  } catch (e) {
    log('RESOLVE_FAILED', { e });
    return null;
  }
}

/**
 * Work out what, if anything, to stamp on an order being created.
 *
 * `cookie` is the raw pm_ref value off the request — NOT anything from the request body. That
 * is the single most important line in this feature: a referral code that arrives in a JSON
 * payload is a number anyone can type, attached to money we later pay out.
 *
 * Returns null — meaning "sell the ticket, credit nobody" — whenever resolveAttribution finds
 * nothing live for this event, and also when the cart itself earns nothing.
 */
export async function stampFor(
  cookie: unknown,
  eventId: string,
  quote: { total: number; pointsApplied?: number },
  userId?: string | null,
): Promise<ReferralStamp | null> {
  try {
    const chosen = await resolveAttribution(cookie, eventId, userId);
    if (!chosen) return null;

    const percent = chosen.percent;
    if (percent <= 0) return null;

    const base = commissionBase(quote);
    // A fully-comped or fully-points-paid cart earns nothing, and stamping a zero base would put
    // a line on the payout report worth ₹0. Credit the scan, not the sale.
    if (base <= 0) return null;

    const stamp: ReferralStamp = {
      referral_link_id: chosen.linkId,
      referral_code: chosen.code,
      referral_percent: percent,
      referral_base: base,
    };

    // A referral records what is owed; it never changes what is charged. This spread goes
    // straight into the order insert, so anything that crept onto it beyond the four
    // bookkeeping columns would be repricing a live ticket. Credit nobody rather than let that
    // happen — and say so loudly, because it could only arrive through a code change.
    if (!isPriceSafe(stamp)) {
      log('STAMP_WOULD_ALTER_SALE', Object.keys(stamp));
      return null;
    }

    return stamp;
  } catch (e) {
    log('STAMP_FAILED', { e });
    return null;
  }
}

/**
 * Bind a scan to an account, so the credit survives a change of device.
 *
 * Called at the two moments we first know who the scanner is: from /r/<code> when they were
 * already signed in, and from /api/referrals/claim once they sign in on the booking page. Both
 * pass the user id from the SESSION, never from a request body — the function takes a user id
 * as an argument, so a caller that trusted the browser would let anyone bind anybody's account
 * to the most generous deal on the site.
 *
 * Returns true when a claim was written. False means the code resolved to nothing live, which
 * is not an error: a sticker outlives the deal that paid for it.
 */
export async function claimReferral(
  userId: string | null | undefined,
  code: unknown,
  eventId: string,
): Promise<boolean> {
  if (!userId) return false;
  const clean = normalizeCode(code);
  if (!isValidCode(clean) || !eventId) return false;

  try {
    const { data, error } = await supabaseAdmin().rpc('claim_referral', {
      p_user_id: userId,
      p_code: clean,
      p_event_id: eventId,
    });
    if (error) {
      log('CLAIM_FAILED', { userId, code: clean, message: error.message });
      return false;
    }
    return Boolean(data);
  } catch (e) {
    log('CLAIM_FAILED', { userId, code: clean, e });
    return false;
  }
}

/**
 * Who to tell the buyer referred them, and whether we have told them already.
 *
 * Reads the SAME resolver the order route stamps from, which is the whole reason it exists as a
 * wrapper rather than its own query: the shop named on the booking page is by construction the
 * shop that appears on the payout report.
 *
 * Takes no code and no business id — only the caller's own HttpOnly cookie and session. That is
 * not fussiness: an endpoint that answered "who owns code X?" would let anybody walk the code
 * space and print our entire partner list, which businesses we have signed and for which shows.
 *
 * Does not write. The booking page calls this on every load, and a page view should not be
 * quietly minting claims — /api/referrals/claim does that, deliberately and on POST.
 */
export async function describeAttribution(
  cookie: unknown,
  eventId: string,
  userId?: string | null,
): Promise<{ businessName: string; acknowledged: boolean } | null> {
  const chosen = await resolveAttribution(cookie, eventId, userId, { promote: false });
  // A live deal with no readable business name is nothing worth putting on screen. The sale is
  // still attributed — that runs off linkId and never off this string.
  if (!chosen?.businessName) return null;
  return { businessName: chosen.businessName, acknowledged: chosen.acknowledged };
}

/**
 * Remember that this person has been greeted, so the welcome does not reappear on every visit.
 *
 * Only ever touches the caller's own row, and only this one nullable column — a greeting is
 * cosmetic, and nothing here may alter which business is credited or at what rate.
 *
 * Anonymous scanners have no row to write to; the browser remembers locally for them. That is
 * the right split: a signed-in person should not be re-greeted on a second device, and a
 * stranger's "seen it" is not worth a database row.
 *
 * Updating nothing is a success. Somebody who dismisses the greeting in the same instant the
 * page loads can beat their own claim being written, and the update then matches no row. The
 * cost is one repeated greeting on some other device, so it is not worth a round trip to find
 * out — and certainly not worth reporting as an error.
 */
export async function acknowledgeAttribution(
  userId: string | null | undefined,
  eventId: string,
): Promise<boolean> {
  if (!userId || !eventId) return false;
  try {
    const { error } = await supabaseAdmin()
      .from('referral_claims')
      .update({ acknowledged_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('event_id', eventId);
    if (error) {
      log('ACK_FAILED', { userId, message: error.message });
      return false;
    }
    return true;
  } catch (e) {
    log('ACK_FAILED', { userId, e });
    return false;
  }
}

/**
 * Link id -> how many people scanned that QR and then signed in.
 *
 * The middle of the funnel, and the number that makes a payout conversation reasonable: a shop
 * can see 412 scans became 23 accounts became 9 sales, instead of being handed 9 and left to
 * wonder whether we are counting properly.
 *
 * Empty map on any failure. The report is still correct without it — one column reads zero.
 */
export async function claimCounts(): Promise<Map<string, number>> {
  try {
    const { data, error } = await supabaseAdmin().rpc('referral_claim_counts');
    if (error) {
      log('CLAIM_COUNTS_FAILED', error.message);
      return new Map();
    }
    const rows = (Array.isArray(data) ? data : []) as { link_id?: string; claims?: number }[];
    return new Map(rows.map((r) => [String(r.link_id), Number(r.claims) || 0]));
  } catch (e) {
    log('CLAIM_COUNTS_FAILED', e);
    return new Map();
  }
}

/** Every QR, newest first. Admin screen only. */
export async function listLinks(eventId?: string | null): Promise<ReferralLink[]> {
  try {
    let q = supabaseAdmin()
      .from('referral_links')
      .select('id, code, partner_id, event_id, commission_percent, active, scans, last_scan_at, label, created_at')
      .order('created_at', { ascending: false })
      .limit(500);
    if (eventId) q = q.eq('event_id', eventId);
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return (data || []) as ReferralLink[];
  } catch (e) {
    log('LIST_LINKS_FAILED', e);
    return [];
  }
}
