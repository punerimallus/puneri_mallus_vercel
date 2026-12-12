import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft, Ticket, ShieldCheck } from 'lucide-react';
import { TERMS, TERMS_VERSION, termsNumber } from '@/lib/events/terms';

export const metadata: Metadata = {
  title: 'Ticket Terms & Conditions | Puneri Mallus',
  description: 'The terms you accept when you book a ticket for a Puneri Mallus event.',
};

/**
 * The ticket terms, on a page of their own.
 *
 * Linked from the box office, where they are now accepted in a popup rather than read in full on
 * the way past. A popup is the right shape for the GATE — it is one decision, and burying it in a
 * scroll makes people click through without looking — but it is the wrong shape for the TEXT,
 * which somebody may want to read properly, send to a friend, or come back to after they have
 * paid. So the popup holds the decision and this page holds the words.
 *
 * Rendered from lib/events/terms.ts, which is the same list the printed PDF uses. There is
 * deliberately no second copy: a pass that contradicts what the buyer agreed to is the version
 * that loses an argument at the door.
 */
export default function TicketTermsPage() {
  return (
    <div className="min-h-screen bg-black text-white pt-28 sm:pt-36 pb-24 px-5 sm:px-6 selection:bg-brandRed/30">
      <div className="max-w-2xl mx-auto">

        <Link
          href="/events"
          className="inline-flex items-center gap-2 text-zinc-600 hover:text-white uppercase font-black text-[10px] tracking-[0.3em] transition-colors mb-10"
        >
          <ArrowLeft size={13} /> Events
        </Link>

        <header className="space-y-4 mb-10">
          <Ticket className="text-brandRed" size={34} />
          <h1 className="text-4xl sm:text-6xl font-black italic uppercase tracking-tighter leading-[0.9]">
            Ticket <span className="text-brandRed">Terms</span>
          </h1>
          <p className="text-xs sm:text-sm text-zinc-400 font-medium leading-relaxed">
            These apply to every ticket bought for a Puneri Mallus event. You accept them when you
            book, and they are printed on your pass.
          </p>
          <p className="text-[10px] font-black uppercase tracking-[0.25em] text-zinc-600">
            Version {TERMS_VERSION}
          </p>
        </header>

        <ol className="space-y-3">
          {TERMS.map((term, i) => (
            <li
              key={i}
              className="flex gap-4 rounded-2xl border border-white/10 bg-zinc-950/60 p-4 sm:p-5"
            >
              <span className="shrink-0 font-black text-brandRed tabular-nums text-sm">{termsNumber(i)}</span>
              <span className="text-[13px] sm:text-sm text-zinc-300 font-medium leading-relaxed">{term}</span>
            </li>
          ))}
        </ol>

        <div className="mt-10 rounded-2xl border border-white/10 bg-zinc-950/60 p-5 flex gap-3.5">
          <ShieldCheck className="text-brandRed shrink-0 mt-0.5" size={18} />
          <p className="text-[12px] text-zinc-400 font-medium leading-relaxed">
            Questions before you book? The{' '}
            <Link href="/contact" className="text-white underline underline-offset-2 hover:text-brandRed transition-colors">
              contact page
            </Link>{' '}
            takes a written query, which is what a problem with a booking usually needs.
          </p>
        </div>

        <p className="mt-10 text-center text-[10px] font-black uppercase tracking-[0.3em] text-zinc-800">
          Puneri Mallus
        </p>
      </div>
    </div>
  );
}
