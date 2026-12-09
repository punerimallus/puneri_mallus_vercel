"use client";
import { useEffect, useSyncExternalStore } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { PartyPopper } from 'lucide-react';

/**
 * The little burst of firecrackers when a coupon lands.
 *
 * Applying a coupon used to be reported by a toast and a green line in the summary. Both are
 * accurate and neither feels like anything — which is a waste, because getting money off is the
 * one genuinely happy moment in a checkout. This is the bit that says "yes, it worked" before
 * the buyer has read a word.
 *
 * Deliberately small:
 *
 *   * Fires ONLY on a buyer's own Apply. The coupon is silently re-priced every time the cart
 *     changes (a coupon is a percentage of THIS cart), and celebrating that would set off
 *     fireworks every time somebody added a pass.
 *   * No new dependency. framer-motion is already here for the rest of the site.
 *   * Honours prefers-reduced-motion. Somebody who has asked their device for less movement
 *     still gets the message, just without the confetti — and people who set that flag often do
 *     so because motion makes them ill, so it is not a detail to skip.
 *   * pointer-events-none throughout, and it unmounts itself. It must be impossible for a
 *     decoration to sit on top of the Pay button.
 */

/** Festive, but the site's own palette rather than a party-shop one. */
const COLOURS = ['#FF0000', '#FBBF24', '#FFFFFF', '#34D399', '#F472B6'];

const PARTICLES = 28;

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

/**
 * Does this person want less movement?
 *
 * Read through useSyncExternalStore rather than copied into state by an effect. That is not
 * ceremony: a media query is external, mutable state that React does not own, and setting state
 * from an effect to mirror it is the pattern the react-hooks rules exist to stop. This also
 * picks up a change made WHILE the page is open, which the effect version did only by accident.
 */
function subscribe(onChange: () => void): () => void {
  try {
    const q = window.matchMedia(REDUCED_MOTION);
    q.addEventListener('change', onChange);
    return () => q.removeEventListener('change', onChange);
  } catch {
    // Ancient browser, or matchMedia blocked. Nothing to subscribe to.
    return () => undefined;
  }
}

function getSnapshot(): boolean {
  try {
    return window.matchMedia(REDUCED_MOTION).matches;
  } catch {
    return false;
  }
}

/**
 * Full motion while rendering on the server.
 *
 * Safe because nothing is drawn until `show` turns true, which only happens from a click long
 * after hydration — so this value never reaches the markup and cannot cause a mismatch.
 */
const getServerSnapshot = () => false;

/**
 * What the burst actually says.
 *
 * Exported and pure because of one case that is easy to get wrong: a coupon whose whole value is
 * FREE PASSES discounts nothing, so leading with the money would announce "₹0 off" in a box
 * covered in confetti. The rupees lead when there are rupees; otherwise the passes do.
 */
export function couponWinText(amount: number, freePasses: number): { headline: string; sub: string } {
  const off = Math.round(Number(amount) || 0);
  const passes = Math.max(0, Math.floor(Number(freePasses) || 0));
  const passWord = `${passes} free ${passes === 1 ? 'pass' : 'passes'}`;

  if (off > 0) {
    return {
      headline: `₹${off.toLocaleString('en-IN')} off`,
      sub: passes > 0 ? `plus ${passWord}` : 'Coupon applied',
    };
  }
  if (passes > 0) return { headline: passWord, sub: 'Coupon applied' };
  // A coupon that resolved to nothing at all. Should not reach here — the caller only fires on a
  // successful apply — but saying something true beats an empty box.
  return { headline: 'Coupon applied', sub: 'Applied to your order' };
}

interface Particle {
  id: number;
  angle: number;
  distance: number;
  colour: string;
  size: number;
  delay: number;
  spin: number;
}

/**
 * The burst, worked out once when this module loads.
 *
 * Deterministic rather than random, for two reasons. Randomness during render is impure and the
 * React Compiler lint rules rightly refuse it — and a seeded pattern is no worse to look at,
 * because the whole thing is over in about a second and a buyer sees it once.
 *
 * Angles are spread evenly around the circle and then nudged by a hash of the index. Purely
 * random angles clump together and leave bald patches, which reads as a glitch rather than a
 * celebration; an even spread with jitter reads as fireworks.
 */
const SPARKS: Particle[] = Array.from({ length: PARTICLES }, (_, i) => {
  const base = (i / PARTICLES) * Math.PI * 2;
  const jitter = Math.sin(i * 49297.13) * 0.22;
  return {
    id: i,
    angle: base + jitter,
    distance: 70 + Math.abs(Math.cos(i * 3.7)) * 90,
    colour: COLOURS[i % COLOURS.length],
    size: i % 4 === 0 ? 10 : 6,
    delay: (i % 5) * 0.025,
    spin: i % 2 === 0 ? 220 : -220,
  };
});

export default function CouponWin({
  show, amount, freePasses, onDone,
}: {
  show: boolean;
  /** Rupees off. May be 0 when the coupon's value is free passes instead. */
  amount: number;
  freePasses: number;
  onDone: () => void;
}) {
  const reduced = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  useEffect(() => {
    if (!show) return;
    // Clears itself. The parent only has to say "go".
    const t = setTimeout(onDone, reduced ? 1400 : 1900);
    return () => clearTimeout(t);
  }, [show, reduced, onDone]);


  const { headline, sub } = couponWinText(amount, freePasses);

  return (
    <AnimatePresence>
      {show && (
        <div className="fixed inset-0 z-[60] pointer-events-none flex items-center justify-center">
          {!reduced && SPARKS.map((p) => (
            <motion.span
              key={p.id}
              className="absolute rounded-full"
              style={{ width: p.size, height: p.size, backgroundColor: p.colour }}
              initial={{ x: 0, y: 0, opacity: 1, scale: 0.4, rotate: 0 }}
              animate={{
                x: Math.cos(p.angle) * p.distance,
                // Pulled down on the way out, so it falls like confetti instead of floating
                // outward like a diagram.
                y: Math.sin(p.angle) * p.distance + 60,
                opacity: 0,
                scale: 1,
                rotate: p.spin,
              }}
              transition={{ duration: 1.1, delay: p.delay, ease: [0.17, 0.67, 0.35, 1] }}
            />
          ))}

          <motion.div
            className="relative flex flex-col items-center gap-2 px-7 py-5 rounded-3xl border border-amber-400/40 bg-black/85 backdrop-blur-sm shadow-[0_0_60px_rgba(251,191,36,0.25)]"
            initial={reduced ? { opacity: 0 } : { scale: 0.6, opacity: 0 }}
            animate={reduced ? { opacity: 1 } : { scale: 1, opacity: 1 }}
            exit={{ opacity: 0, scale: 0.9 }}
            transition={reduced ? { duration: 0.2 } : { type: 'spring', stiffness: 420, damping: 18 }}
          >
            <PartyPopper className="text-amber-400" size={26} />
            <p className="text-2xl font-black uppercase italic tracking-tighter text-white leading-none">
              {headline}
            </p>
            <p className="text-[10px] font-black uppercase tracking-[0.25em] text-amber-400/90">{sub}</p>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
