"use client";
import { useCallback, useEffect, useState } from 'react';
import { Store, X } from 'lucide-react';

/**
 * Tells the buyer which business's QR brought them here.
 *
 * Two pieces of UI from one answer:
 *
 *   a welcome card, once   "Referred by Mocha House — welcome to Puneri Mallus"
 *   a quiet pill, always   "Referred by Mocha House", next to what they are buying
 *
 * The pill is the one that earns its place. It sits in front of the buyer at the moment of
 * purchase, which does three things worth having:
 *
 *   1. Somebody who scanned a shop's poster BECAUSE they like the shop can see the shop will be
 *      credited, so they have no reason to wander off and buy in another browser.
 *   2. It makes a business's claim checkable. "I sent you forty people" reads differently when
 *      those forty all saw the shop's name on the checkout page.
 *   3. It is free QA. No pill means attribution did not take, and we hear about it from a buyer
 *      that week rather than from a reconciliation two months later.
 *
 * Deliberately NOT a modal, and deliberately not fired on sign-in from anywhere on the site. A
 * person signing in on a laptop a week after scanning, for unrelated reasons, does not want a
 * dialog about a cafe. Shown here, where it is in context.
 *
 * Shows nothing at all when there is no referral, which is most visitors.
 */
export default function ReferralBadge({ eventId }: { eventId: string }) {
  const [business, setBusiness] = useState<string | null>(null);
  const [welcome, setWelcome] = useState(false);

  // Per event, and per browser. The server remembers for signed-in people (on their claim row,
  // so a second device does not re-greet them); this covers the scanner who has not logged in
  // yet, for whom there is no row to write to and no point making one.
  const seenKey = `pm_ref_seen_${eventId}`;
  const seenLocally = useCallback(() => {
    try { return localStorage.getItem(seenKey) === '1'; } catch { return false; }
  }, [seenKey]);

  const markSeen = useCallback(() => {
    setWelcome(false);
    try { localStorage.setItem(seenKey, '1'); } catch { /* private window, blocked storage */ }
    // Non-blocking, and a 401 is the expected answer for a guest. Their browser has it.
    fetch(`/api/referrals/attribution?event=${encodeURIComponent(eventId)}`, { method: 'POST' })
      .catch(() => undefined);
  }, [eventId, seenKey]);

  useEffect(() => {
    if (!eventId) return;
    let cancelled = false;

    (async () => {
      try {
        const res = await fetch(`/api/referrals/attribution?event=${encodeURIComponent(eventId)}`);
        if (!res.ok || cancelled) return;
        const data = await res.json();
        const name = typeof data?.business === 'string' ? data.business.trim() : '';
        if (!name || cancelled) return;
        setBusiness(name);
        // Greet them unless either side already has.
        if (!data?.acknowledged && !seenLocally()) setWelcome(true);
      } catch {
        // No badge. The sale still attributes from the cookie at checkout, which does not
        // depend on this request having succeeded.
      }
    })();

    return () => { cancelled = true; };
  }, [eventId, seenLocally]);

  // The welcome bows out on its own. Nobody should have to dismiss a greeting to buy a ticket.
  useEffect(() => {
    if (!welcome) return;
    const t = setTimeout(markSeen, 8000);
    return () => clearTimeout(t);
  }, [welcome, markSeen]);

  if (!business) return null;

  return (
    <>
      <div className="flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
        <Store className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>
          Referred by <strong className="font-semibold text-amber-100">{business}</strong>
        </span>
      </div>

      {welcome && (
        <div
          className="fixed inset-x-4 bottom-4 z-50 mx-auto max-w-sm rounded-2xl border border-amber-500/40 bg-neutral-950/95 p-4 shadow-2xl backdrop-blur sm:inset-x-auto sm:right-6"
          role="status"
        >
          <button
            type="button"
            onClick={markSeen}
            aria-label="Dismiss"
            className="absolute right-2 top-2 rounded-lg p-1 text-neutral-500 transition hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
          <p className="pr-6 text-sm font-semibold text-amber-200">Referred by {business}</p>
          <p className="mt-1 text-sm text-neutral-300">
            Welcome to Puneri Mallus. Book below and {business} gets the credit.
          </p>
        </div>
      )}
    </>
  );
}
