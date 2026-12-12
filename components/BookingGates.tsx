"use client";
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ShieldCheck, ArrowRight, Mail, ExternalLink, Loader2, MessageSquare, Phone, Lock, Check, FileText } from 'lucide-react';
import { TERMS } from '@/lib/events/terms';
import { HELP_NOTE, SUPPORT_PHONE, SUPPORT_TEL_HREF } from '@/lib/events/support';

/**
 * The two things a buyer MUST do, each as its own blocking step.
 *
 * Both are popups rather than pages in a wizard, and both are compulsory — there is no skip, no
 * "maybe later", and no way to reach the passes or the payment without passing through them.
 *
 * ON THE SHAPE, because it is the part that goes wrong on a phone:
 *
 * Each sheet is a column — fixed header, ONE scrolling body, pinned footer. The alternative,
 * which the old terms screen had, is a scroll area inside a scrolling page: on a phone that is
 * miserable, because a thumb drag near the edge scrolls the wrong thing and the button you are
 * reaching for moves. Here the sheet owns the scroll and the button never moves.
 *
 * CENTRED ON EVERY SIZE, phones included. The usual mobile pattern is a bottom sheet glued to
 * the bottom edge, and that is what these were; it is the right shape for a drawer you flick up
 * and dismiss, and the wrong one for a card the whole screen exists to show. Glued down it read
 * as half-open, with dead space above it and its top corners cut off by the screen edge.
 *
 * The height comes from `max-h-full` inside a `fixed inset-0` backdrop rather than from a `vh`
 * figure. That is deliberate: a fixed backdrop is measured against the viewport the browser is
 * ACTUALLY showing and re-measures when the address bar slides away, so the card can never end
 * up with its button under the chrome — which is exactly what `90vh` does on an iPhone, because
 * `vh` is measured against the tallest chrome state.
 */

/**
 * Stops the page behind a sheet scrolling under the thumb, and restores whatever was there
 * before. Takes no argument: each sheet is mounted only while it is open, so being mounted IS
 * being open.
 */
function useLockedScroll() {
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, []);
}

const SHEET =
  'relative w-full sm:max-w-md max-h-full flex flex-col '
  + 'bg-zinc-950 border border-white/10 rounded-3xl shadow-2xl overflow-hidden';

const BACKDROP =
  'fixed inset-0 z-[70] flex items-center justify-center px-4 sm:px-6 bg-black/85 backdrop-blur-sm';

/**
 * The screen edge is out here, on the backdrop, so the notch and the home indicator are kept
 * clear here too — the card then sits in whatever is left, which is what centres it correctly on
 * a notched phone instead of optically high.
 */
const BACKDROP_INSET = {
  paddingTop: 'max(1.25rem, env(safe-area-inset-top))',
  paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))',
};

/** Bottom padding for a pinned footer. Plain: the card no longer touches the screen edge. */
const SAFE_BOTTOM = { paddingBottom: '1.25rem' };

/**
 * Gate 1: the terms.
 *
 * The popup holds the DECISION; /terms/tickets holds the WORDS. The nine points are not repeated
 * in here on purpose: a sheet you have to scroll past nine paragraphs to reach the button is the
 * shape that teaches people to scroll without reading, and on a phone it buries the one thing
 * this popup exists to ask. So the terms get a page where they can actually be read, and the
 * popup gets a link to it.
 *
 * The link opens in a NEW TAB, which is the part that makes this safe to do mid-checkout: going
 * to read the terms costs the buyer nothing, because the box office is still sitting behind it
 * with their cart exactly as they left it.
 */
export function TermsGate({ onAccept }: { onAccept: () => void }) {
  const [agreed, setAgreed] = useState(false);
  useLockedScroll();

  return (
    <div className={BACKDROP} style={BACKDROP_INSET} role="dialog" aria-modal="true" aria-labelledby="terms-gate-title">
      <div className={SHEET}>

        <header className="shrink-0 px-6 pt-7 pb-5 text-center border-b border-white/5">
          <ShieldCheck className="mx-auto text-brandRed mb-3" size={26} />
          <h2 id="terms-gate-title" className="text-lg font-black uppercase tracking-widest text-white">
            Terms &amp; Conditions
          </h2>
          <p className="text-[11px] text-zinc-500 font-semibold leading-relaxed mt-2">
            Please read and accept these to book. They are printed on your pass too.
          </p>
        </header>

        {/* Short enough to need no scrolling on any phone; still scrollable on a tiny screen
            in landscape, which is the one case where even this much does not fit. */}
        <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-6 py-5 space-y-3">

          <Link
            href="/terms/tickets"
            target="_blank"
            rel="noopener noreferrer"
            className="group flex items-center gap-4 rounded-2xl border border-white/15 bg-white/[0.04] p-4 hover:border-brandRed/50 hover:bg-brandRed/[0.06] transition-all"
          >
            <span className="shrink-0 inline-flex items-center justify-center w-11 h-11 rounded-xl border border-brandRed/30 bg-brandRed/10">
              <FileText className="text-brandRed" size={18} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[11px] font-black uppercase tracking-widest text-white">
                Read the full terms
              </span>
              {/* Counted off the list rather than typed, so adding a tenth term does not leave
                  the popup quietly telling people there are nine. */}
              <span className="block text-[10.5px] text-zinc-500 font-semibold tracking-wide mt-1">
                {TERMS.length} points &middot; opens in a new tab
              </span>
            </span>
            <ExternalLink className="shrink-0 text-zinc-600 group-hover:text-white transition-colors" size={14} />
          </Link>

          {/* Still the first thing a buyer sees, which is where somebody about to get stuck
              still is. In the body rather than the footer: the footer holds the one decision,
              and on a phone anything else there pushes the button off. */}
          <div className="rounded-2xl border border-white/10 bg-black/40 p-4 text-center">
            <p className="text-[10px] font-black uppercase tracking-widest text-zinc-300">{HELP_NOTE.title}</p>
            <p className="text-[11px] text-zinc-500 font-medium leading-relaxed mt-1.5">{HELP_NOTE.body}</p>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
              <a
                href="/contact"
                className="inline-flex items-center gap-1.5 text-[10px] font-black uppercase tracking-widest text-white border border-white/15 bg-white/5 rounded-xl px-3.5 py-2.5 hover:bg-white hover:text-black transition-all"
              >
                <MessageSquare size={12} /> Contact page
              </a>
              <a
                href={SUPPORT_TEL_HREF}
                className="inline-flex items-center gap-1.5 text-[10px] font-black uppercase tracking-widest text-brandRed border border-brandRed/30 bg-brandRed/10 rounded-xl px-3.5 py-2.5 hover:bg-brandRed hover:text-white transition-all"
              >
                <Phone size={12} /> {SUPPORT_PHONE}
              </a>
            </div>
          </div>
        </div>

        <footer className="shrink-0 border-t border-white/5 px-6 pt-5 space-y-4" style={SAFE_BOTTOM}>
          <label className="flex items-start gap-3 cursor-pointer rounded-2xl border border-white/10 bg-white/[0.03] p-4 hover:border-white/25 transition-all">
            <input
              type="checkbox"
              className="mt-0.5 accent-brandRed w-4 h-4 shrink-0"
              checked={agreed}
              onChange={(e) => setAgreed(e.target.checked)}
            />
            <span className="text-[11px] font-bold tracking-wide text-zinc-300 leading-snug">
              I have read and agree to the terms and conditions.
            </span>
          </label>

          <button
            type="button"
            onClick={onAccept}
            disabled={!agreed}
            className={`w-full py-4.5 min-h-[54px] font-black uppercase tracking-[0.2em] rounded-2xl flex justify-center items-center gap-3 transition-all text-xs ${
              agreed
                ? 'bg-brandRed text-white shadow-[0_0_30px_rgba(255,0,0,0.3)] active:scale-95'
                : 'bg-white/5 text-zinc-600 border border-white/5 cursor-not-allowed'
            }`}
          >
            Accept &amp; Book <ArrowRight size={16} />
          </button>
        </footer>
      </div>
    </div>
  );
}

/**
 * Gate 2: where the passes go.
 *
 * Asked at the moment of payment rather than before the prices, because that is when it is
 * obviously relevant — somebody who has not yet decided what to buy has no reason to be handing
 * over an address, and being asked too early reads as a sign-up wall.
 */
export function EmailGate({
  initial, busy, passCount, amountLabel, onCancel, onConfirm,
}: {
  /** Whatever we already knew — a returning buyer's own address — so most confirm with one tap. */
  initial: string;
  busy: boolean;
  /** Shown back to them, so the last screen before paying still says what they are buying. */
  passCount: number;
  amountLabel: string;
  onCancel: () => void;
  onConfirm: (email: string) => void;
}) {
  // Seeded once, because the parent mounts this only while the gate is open: every opening is a
  // fresh mount. That is also why there is no effect copying `initial` into state — resetting
  // state from an effect is the pattern the react-hooks rules exist to stop.
  const [value, setValue] = useState(initial);
  useLockedScroll();

  const clean = value.trim().toLowerCase();
  // Stricter than the old step's `includes('@')`, and deliberately so. Back then a bad address
  // only moved you to the next step and the real check happened at the order route; now the very
  // next thing is Razorpay, so a typo would be caught after the buyer had committed to paying.
  // This matches the EMAIL_RE the server itself applies.
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);

  return (
    <div className={BACKDROP} style={BACKDROP_INSET} role="dialog" aria-modal="true" aria-labelledby="email-gate-title">
      {/*
        Still one field, and still the same address it always collected. What changed is the
        shape: this is no longer a step on the way to the prices, it is the last thing between a
        decided buyer and Razorpay. So it carries what they are about to pay for, and the button
        says the amount — the same two figures as the Pay button they just pressed, because a
        popup that appears at that moment and does NOT repeat them reads as an interruption.
      */}
      <form
        className={SHEET + ' overflow-y-auto'}
        onSubmit={(e) => { e.preventDefault(); if (valid && !busy) onConfirm(clean); }}
      >
        {/* A wash of brand red behind the icon, so the sheet reads as part of the box office
            rather than a browser dialog that happened to appear. */}
        <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-40 bg-gradient-to-b from-brandRed/20 via-brandRed/5 to-transparent" />

        <div className="relative px-6 pt-9 space-y-7" style={SAFE_BOTTOM}>

          <div className="text-center space-y-3.5">
            <span className="inline-flex items-center justify-center w-14 h-14 rounded-2xl border border-brandRed/30 bg-brandRed/10 shadow-[0_0_30px_rgba(255,0,0,0.25)]">
              <Mail className="text-brandRed" size={24} />
            </span>
            <h2
              id="email-gate-title"
              className="text-3xl font-black uppercase italic tracking-tighter text-white leading-none"
            >
              Digital <span className="text-brandRed">Delivery</span>
            </h2>
            <p className="text-[11.5px] text-zinc-400 font-medium leading-relaxed px-2">
              Your PDF passes and payment receipt are sent here. Please check it carefully.
            </p>
          </div>

          <div className="relative group">
            <Mail className="absolute left-5 top-1/2 -translate-y-1/2 text-zinc-500 group-focus-within:text-brandRed transition-colors" size={18} />
            <input
              type="email" placeholder="ENTER YOUR EMAIL"
              inputMode="email" autoComplete="email" autoFocus
              value={value} onChange={e => setValue(e.target.value)}
              className="w-full bg-black/60 border border-white/10 p-5 pl-14 rounded-2xl text-sm font-bold outline-none focus:border-brandRed focus:ring-1 focus:ring-brandRed/50 transition-all text-white uppercase tracking-widest shadow-inner placeholder:text-zinc-700"
            />
            {/* A tick the moment the address is usable, so nobody taps a dead button wondering
                what is wrong with it. */}
            {valid && (
              <Check className="absolute right-5 top-1/2 -translate-y-1/2 text-green-500" size={18} />
            )}
          </div>

          <div className="flex items-center justify-center gap-2 text-[10px] font-black uppercase tracking-widest text-zinc-600">
            <Lock size={11} /> Only used for your passes
          </div>

          <div className="space-y-3 pt-1">
            <button
              type="submit" disabled={!valid || busy}
              className={`w-full rounded-2xl font-black uppercase tracking-widest flex justify-between items-center gap-3 px-5 sm:px-6 py-4 sm:py-5 text-xs transition-all duration-300 ${valid && !busy ? 'bg-brandRed text-white shadow-[0_0_40px_rgba(255,0,0,0.3)] hover:shadow-[0_0_60px_rgba(255,0,0,0.5)] active:scale-[0.98]' : 'bg-white/5 text-zinc-600 border border-white/5 cursor-not-allowed'}`}
            >
              {busy ? <Loader2 className="animate-spin mx-auto" size={18} /> : (
                <>
                  {/* Laid out like the Pay button they pressed to get here, on purpose: the same
                      two figures in the same places reads as continuing, not starting over. */}
                  <span className="min-w-0 flex flex-col items-start text-left">
                    <span className="text-[10px] tracking-widest opacity-80">
                      {passCount} Ticket{passCount > 1 ? 's' : ''}
                    </span>
                    <span className="text-sm truncate">{amountLabel}</span>
                  </span>
                  <span className="flex items-center gap-2 shrink-0">Continue <ArrowRight size={16} /></span>
                </>
              )}
            </button>

            {/* A step could be a dead end; a popup cannot. This returns them to their cart,
                exactly as they left it. It is not a way to skip the address — the only route to
                Razorpay still runs through the button above. */}
            <button
              type="button"
              onClick={onCancel}
              disabled={busy}
              className="w-full py-3 text-[10px] font-black uppercase tracking-widest text-zinc-500 hover:text-white transition-colors disabled:opacity-40"
            >
              Back to passes
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
