// Who gets the commission, decided from a cookie and a claim.
//
// This is the only part of the referral feature that touches the live money path, and until now
// it had no test at all: the SQL functions were covered, and the pure arithmetic was covered,
// but the DECISION between "the scan in this browser" and "the scan tied to this account" was
// not. That decision is subtle enough that one of its rules is here because reasoning about it
// found a bug, not because a test did.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { packCookie, REFERRAL_STAMP_COLUMNS } from '@/lib/referrals/core';

interface RpcCall { fn: string; args: Record<string, unknown> }

let calls: RpcCall[] = [];
let linkRows: unknown[] | null = null;
let claimRows: unknown[] | null = null;
let linkError: { message: string } | null = null;
let claimError: { message: string } | null = null;

vi.mock('@/lib/payments/server', () => ({
  supabaseAdmin: () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'resolve_referral_link') return { data: linkRows, error: linkError };
      if (fn === 'resolve_referral_claim') return { data: claimRows, error: claimError };
      return { data: null, error: null };
    },
  }),
}));

const { describeAttribution, resolveAttribution, stampFor } = await import('@/lib/referrals/server');

const EVENT = 'abc123def456abc123def456';
const QUOTE = { total: 1400, pointsApplied: 300 };

/** A row shaped like resolve_referral_link / resolve_referral_claim return. */
const row = (over: Record<string, unknown> = {}) => ({
  link_id: 'link_1',
  partner_id: 'p1',
  code: 'MOCHA1',
  commission_percent: 10,
  business_name: 'Mocha House',
  ...over,
});

beforeEach(() => {
  calls = [];
  linkRows = null;
  claimRows = null;
  linkError = null;
  claimError = null;
});

const called = (fn: string) => calls.filter((c) => c.fn === fn).length;

describe('deciding who referred a sale', () => {
  it('credits nobody, and asks the database nothing, when there is no cookie and nobody signed in', async () => {
    expect(await resolveAttribution(null, EVENT, null)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('ignores a cookie from a DIFFERENT event without a round trip', async () => {
    // The common case: scanned a QR for one show, browsed to another. A QR agreed for a ₹300
    // show must not earn on a ₹5,000 one, and it is not worth a query to say so.
    const cookie = packCookie('MOCHA1', 'ffffffffffffffffffffffff');
    expect(await resolveAttribution(cookie, EVENT, null)).toBeNull();
    expect(called('resolve_referral_link')).toBe(0);
  });

  it('credits the business whose cookie this browser carries', async () => {
    linkRows = [row()];
    const found = await resolveAttribution(packCookie('MOCHA1', EVENT), EVENT, null);
    expect(found).toMatchObject({ linkId: 'link_1', businessName: 'Mocha House', source: 'cookie' });
  });

  it('credits a claim when there is no cookie at all — the other-device case', async () => {
    // The laptop has never seen the QR, but the account has.
    claimRows = [row({ claimed_at: new Date().toISOString() })];
    const found = await resolveAttribution(null, EVENT, 'user_1');
    expect(found).toMatchObject({ linkId: 'link_1', source: 'claim' });
  });

  it('lets the NEWER scan win when the cookie and the account disagree', async () => {
    // Two businesses' QRs. The one in front of them when they decided to buy is the one that
    // sold the ticket.
    const lastWeek = new Date(Date.now() - 7 * 864e5).toISOString();
    linkRows = [row({ link_id: 'cookie_link', business_name: 'Cookie Cafe' })];
    claimRows = [row({ link_id: 'claim_link', business_name: 'Claim Cafe', claimed_at: lastWeek })];

    const fresh = await resolveAttribution(packCookie('MOCHA1', EVENT, Date.now()), EVENT, 'user_1');
    expect(fresh).toMatchObject({ linkId: 'cookie_link' });
  });

  it('does not let a stale cookie outrank a claim made this morning', async () => {
    const old = Date.now() - 20 * 864e5;
    linkRows = [row({ link_id: 'cookie_link' })];
    claimRows = [row({ link_id: 'claim_link', claimed_at: new Date().toISOString() })];

    const found = await resolveAttribution(packCookie('MOCHA1', EVENT, old), EVENT, 'user_1');
    expect(found).toMatchObject({ linkId: 'claim_link' });
  });

  it('reads "already greeted" off the CLAIM even when the cookie wins the tie', async () => {
    // The bug this test exists for. The cookie and the claim are written milliseconds apart by
    // the SAME scan, so which of them wins the recency comparison is a coin toss. Reading the
    // greeting flag from the winning row meant it was never set on the cookie branch — and the
    // buyer got greeted on every single page load.
    const now = Date.now();
    linkRows = [row()];
    claimRows = [row({ claimed_at: new Date(now).toISOString(), acknowledged_at: new Date(now).toISOString() })];

    const found = await resolveAttribution(packCookie('MOCHA1', EVENT, now), EVENT, 'user_1');
    expect(found!.source).toBe('cookie');
    expect(found!.acknowledged).toBe(true);
  });

  it('does not carry a greeting across from a DIFFERENT business', async () => {
    // Greeted about Claim Cafe, now being credited to Cookie Cafe. They have not been told.
    const now = Date.now();
    linkRows = [row({ link_id: 'cookie_link' })];
    claimRows = [row({
      link_id: 'claim_link',
      claimed_at: new Date(now - 1000).toISOString(),
      acknowledged_at: new Date(now).toISOString(),
    })];

    const found = await resolveAttribution(packCookie('MOCHA1', EVENT, now), EVENT, 'user_1');
    expect(found!.linkId).toBe('cookie_link');
    expect(found!.acknowledged).toBe(false);
  });

  it('promotes a winning cookie into a durable claim', async () => {
    // What frees the credit from this one browser.
    linkRows = [row()];
    await resolveAttribution(packCookie('MOCHA1', EVENT), EVENT, 'user_1');
    expect(called('claim_referral')).toBe(1);
  });

  it('writes nothing when it is only being asked for the badge', async () => {
    // describeAttribution runs on every booking-page load. A page view must not mint claims.
    linkRows = [row()];
    const seen = await describeAttribution(packCookie('MOCHA1', EVENT), EVENT, 'user_1');
    expect(seen).toMatchObject({ businessName: 'Mocha House' });
    expect(called('claim_referral')).toBe(0);
  });

  it('credits nobody when the database errors, rather than failing the sale', async () => {
    linkError = { message: 'boom' };
    claimError = { message: 'boom' };
    expect(await resolveAttribution(packCookie('MOCHA1', EVENT), EVENT, 'user_1')).toBeNull();
  });
});

describe('what gets stamped on the order', () => {
  it('stamps exactly the four bookkeeping columns, and nothing that could reprice the sale', async () => {
    linkRows = [row()];
    const stamp = await stampFor(packCookie('MOCHA1', EVENT), EVENT, QUOTE, 'user_1');
    expect(Object.keys(stamp!).sort()).toEqual([...REFERRAL_STAMP_COLUMNS].sort());
  });

  it('bills the commission on the ticket value including points spent', async () => {
    // Points are a liability we issued, not a discount the business caused: 1400 + 300 at 10%.
    linkRows = [row()];
    const stamp = await stampFor(packCookie('MOCHA1', EVENT), EVENT, QUOTE, 'user_1');
    expect(stamp).toMatchObject({
      referral_link_id: 'link_1',
      referral_code: 'MOCHA1',
      referral_percent: 10,
      referral_base: 1700,
    });
  });

  it('credits the scan but not the sale when the cart is worth nothing', async () => {
    // A fully comped or fully points-paid cart would otherwise put a ₹0 line on the report.
    linkRows = [row()];
    expect(await stampFor(packCookie('MOCHA1', EVENT), EVENT, { total: 0, pointsApplied: 0 }, 'user_1')).toBeNull();
  });

  it('stamps nothing for a deal at no commission', async () => {
    linkRows = [row({ commission_percent: 0 })];
    expect(await stampFor(packCookie('MOCHA1', EVENT), EVENT, QUOTE, 'user_1')).toBeNull();
  });

  it('never throws, whatever the database does', async () => {
    linkError = { message: 'down' };
    await expect(stampFor(packCookie('MOCHA1', EVENT), EVENT, QUOTE, 'user_1')).resolves.toBeNull();
  });
});
