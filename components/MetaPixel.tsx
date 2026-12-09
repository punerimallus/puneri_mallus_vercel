"use client";
import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';

/**
 * Meta Pixel events that the inline snippet in the root layout cannot fire for itself.
 *
 * The snippet handles `init` and the FIRST PageView, because it runs in the page and can read
 * `location.pathname` synchronously — no waiting for React, and no window where fbq exists but
 * nobody has told it what page this is. What it cannot do is notice a route change: this is a
 * single-page app, so moving from the events list to a booking page never reloads the document
 * and Meta would otherwise record one page view per session.
 */

/** Pages that must never reach Meta. */
const PRIVATE_PATHS = /^\/(admin|gate|agent)(\/|$)/;

/**
 * Kept in step with the regex inside the layout's snippet, and exported so a test can hold the
 * two to the same answer.
 *
 * `/admin` is excluded because our own staff clicking around the box office all day would teach
 * Meta's optimiser that our best audience is us, and because an admin URL can carry a booking or
 * an event id we have no business sending to an ad network. `/gate` is the volunteer scanner at
 * the door and `/agent` the volunteer selling desk: same reasoning, plus both run all evening on
 * a shared phone at an event, which is the single worst signal we could hand an ad network.
 */
export function isTrackedPath(pathname: string): boolean {
  return Boolean(pathname) && !PRIVATE_PATHS.test(pathname);
}

type Fbq = (...args: unknown[]) => void;

/** The pixel, or null when it has not loaded — blocked, offline, or an ad blocker. */
function pixel(): Fbq | null {
  if (typeof window === 'undefined') return null;
  const f = (window as unknown as { fbq?: Fbq }).fbq;
  return typeof f === 'function' ? f : null;
}

/**
 * Orders already reported, so a Purchase is counted once.
 *
 * Module scope, which outlives any component but not a full page load — exactly the lifetime of
 * one shopping session. Double-counting here is not cosmetic: it inflates the conversion numbers
 * Meta optimises against, and every rupee of ad spend after that is being steered by a lie.
 */
const reported = new Set<string>();

/**
 * Tell Meta a ticket was actually bought. Called at the two points the app knows a booking
 * exists: a verified payment, and a poll that comes back FULFILLED.
 *
 * Never throws and never blocks. It is called while a buyer is being shown their passes, and an
 * ad pixel must not be able to spoil that moment.
 */
export function trackPurchase(orderId: string, amountPaise: number): void {
  try {
    const id = String(orderId || '');
    if (!id || reported.has(id)) return;
    const fbq = pixel();
    if (!fbq) return;

    const value = Math.max(0, Number(amountPaise) || 0) / 100;
    reported.add(id);
    fbq('track', 'Purchase', { value, currency: 'INR' });
  } catch {
    /* An ad pixel is never worth an error on the confirmation screen. */
  }
}

/** No UI. Reports a PageView whenever the route changes to a page we are willing to report. */
export default function MetaPixelEvents() {
  const pathname = usePathname();

  // The landing page has already been reported by the inline snippet. Firing again here would
  // double every session's first page view.
  const firstSeen = useRef<string | null>(pathname);

  useEffect(() => {
    if (!pathname) return;
    if (firstSeen.current === pathname) return;
    firstSeen.current = pathname;
    if (!isTrackedPath(pathname)) return;
    pixel()?.('track', 'PageView');
  }, [pathname]);

  return null;
}
