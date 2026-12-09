"use client";
import { LogIn, ScanLine, Store } from 'lucide-react';

/**
 * Shown at the gate when nobody is signed in.
 *
 * The site-wide entry gate (GlobalEntryGate, mounted in the root layout) renders on this page
 * and opens its phone sign-in the moment anything is clicked. So the button below does not need
 * to navigate anywhere — clicking it is what brings up the sign-in everyone else uses. Sending
 * them to /auth/login instead would be a dead end: that page is admin-only and signs a volunteer
 * straight back out.
 *
 * Serves both volunteer desks. `variant` only changes the wording and the icon — the sign-in
 * itself is the same one every member uses, and which list they are on is decided server-side
 * by the layout that renders this.
 */
const COPY = {
  gate: {
    title: 'Gate scanner',
    hint: 'Sign in with the phone number the organisers added to the gate list, then scan the pass again.',
    cta: 'Sign in to scan',
    where: 'Admin → Gate Volunteers',
  },
  agent: {
    title: 'Agent desk',
    hint: 'Sign in with the phone number the organisers added to the agent list, then start selling.',
    cta: 'Sign in to sell',
    where: 'Admin → Gate Volunteers → Agents',
  },
} as const;

export default function GateSignIn({ variant = 'gate' }: { variant?: 'gate' | 'agent' }) {
  const copy = COPY[variant];
  return (
    <div className="min-h-screen flex items-center justify-center px-6">
      <div className="max-w-sm w-full text-center space-y-7">
        {variant === 'agent'
          ? <Store size={56} className="text-brandRed mx-auto" />
          : <ScanLine size={56} className="text-brandRed mx-auto" />}

        <div className="space-y-2">
          <h1 className="text-2xl font-black uppercase tracking-widest">{copy.title}</h1>
          <p className="text-sm text-zinc-400 leading-relaxed">{copy.hint}</p>
        </div>

        {/* Any click opens the site-wide phone sign-in. */}
        <button
          type="button"
          className="w-full bg-brandRed text-white py-5 rounded-2xl font-black uppercase tracking-widest text-xs active:scale-95 transition-all flex items-center justify-center gap-2 shadow-[0_0_30px_rgba(255,0,0,0.25)]"
        >
          <LogIn size={15} /> {copy.cta}
        </button>

        <p className="text-[11px] text-zinc-600 leading-relaxed">
          Not on the list yet? Ask an organiser to add you in {copy.where}.
        </p>
      </div>
    </div>
  );
}
