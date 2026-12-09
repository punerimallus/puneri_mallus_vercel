"use client";
import { useEffect, useMemo } from 'react';
import { createBrowserClient } from '@supabase/ssr';

/**
 * Ties a business's QR scan to whoever signs in on this device — wherever on the site they
 * happen to do it.
 *
 * Renders nothing. It exists because of a narrow but real gap: the referral cookie lives in one
 * browser, so the moment somebody scans on their phone and buys on a laptop, the credit is
 * lost. Binding the scan to their ACCOUNT fixes that, but only if we catch the one moment they
 * identify themselves — and that moment is a sign-in, which can happen on any page.
 *
 * The booking page already claims after login, which covers the obvious route. This covers the
 * rest: scan at a shop, wander to the home page, sign in there, come back days later on a
 * laptop. Without it, that sale is credited to nobody.
 *
 * Cheap by construction. The referral cookie is HttpOnly, so the browser genuinely cannot tell
 * whether there is anything to claim — the call has to be made blind. So it is made at most
 * once per tab, and again on a fresh sign-in, which is the only event that can change the
 * answer. A visitor who never scanned anything costs one request that answers
 * `{ claimed: false }`.
 */
export default function ReferralClaim() {
  const supabase = useMemo(
    () => createBrowserClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    ),
    [],
  );

  useEffect(() => {
    // Per tab, not per page: this sits in the root layout, so without a guard it would fire on
    // every client-side navigation.
    const GUARD = 'pm_ref_claim_tried';

    const tried = () => {
      try { return sessionStorage.getItem(GUARD) === '1'; } catch { return false; }
    };
    const remember = () => {
      try { sessionStorage.setItem(GUARD, '1'); } catch { /* private window, blocked storage */ }
    };
    const forget = () => {
      try { sessionStorage.removeItem(GUARD); } catch { /* as above */ }
    };

    let cancelled = false;

    const claim = async () => {
      if (cancelled) return;
      try {
        const res = await fetch('/api/referrals/claim', { method: 'POST' });
        // Only a definitive answer stops us asking again. A 401 or a network blip must not,
        // or a slow session restore on first paint would cost somebody their attribution.
        if (res.ok) remember();
      } catch {
        /* Offline or blocked. Checkout still reads the cookie directly, so nothing is lost
           for anyone buying on this device; only the cross-device case needs this to land. */
      }
    };

    // On arrival: claim if they are already signed in. Covers the common case of a returning
    // visitor whose phone is still logged in.
    (async () => {
      if (tried()) return;
      const { data: { session } } = await supabase.auth.getSession();
      if (session?.user) await claim();
    })();

    // And on every sign-in from here on. THIS is the one that matters — it is the first moment
    // an anonymous scanner becomes somebody we can record a claim against.
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_IN' && session?.user) {
        // Clear the guard first: a different person signing in on this device is a new
        // question, and the previous "already asked" answer was about somebody else.
        forget();
        void claim();
      }
      if (event === 'SIGNED_OUT') forget();
    });

    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, [supabase]);

  return null;
}
