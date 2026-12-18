// Who a signed-in account belongs to, read from the credential and nothing else.
//
// This lives on its own, below everything, because two unrelated features need exactly the same
// answer and must never drift apart:
//
//   complimentary passes   filed against the guest's number at issue time, and claimed by
//                          whoever signs in holding it (lib/payments/comp-claim.ts)
//   personal coupons       a code bound to one phone number, usable only by the person who
//                          signs in with it (lib/payments/coupons.ts)
//
// It has no imports on purpose. `coupons.ts` cannot reach `comp.ts` — pricing.ts already imports
// coupons.ts, so coupons -> comp -> pricing -> coupons is a cycle — and copying the phone rules
// into both was the alternative. Two copies of a security check that are supposed to agree are
// two copies that eventually do not: a comp filed under "9890122274" and a coupon bound to
// "+919890122274" would quietly stop matching the same person.

/** The domain a phone sign-in's account is created under. The number IS the local part. */
export const GHOST_EMAIL_DOMAIN = 'punerimallus.com';

/**
 * Digits only, Indian mobile. Null for anything that is not one.
 *
 * Accepts the handful of shapes a number is really typed and stored in — 9890122274,
 * +919890122274, 919890122274, with spaces or dashes anywhere — and reduces them all to the
 * ten digits. Everything that compares two numbers compares the output of this, so a coupon
 * bound by an admin typing "+91 98901 22274" matches an account created as "9890122274".
 */
export function compPhone(v: unknown): string | null {
  const digits = String(v ?? '').replace(/\D/g, '');
  const local = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  return /^[6-9]\d{9}$/.test(local) ? local : null;
}

/**
 * The address the account of a given phone number really has.
 *
 * A phone sign-in has no mailbox, so the entry gate creates the account as
 * `<10-digit mobile>@punerimallus.com` (see GlobalEntryGate). That address is the LOGIN
 * CREDENTIAL, which is what makes it worth matching on: it exists only because Firebase
 * verified an OTP on that number, and it cannot be changed to somebody else's because Supabase
 * posts a confirmation link to the new address and nothing can receive mail at one of these.
 */
export function phoneGhostEmail(phone: unknown): string | null {
  const p = compPhone(phone);
  return p ? `${p}@${GHOST_EMAIL_DOMAIN}` : null;
}

/**
 * What a signed-in account PROVES about who its owner is.
 *
 * Read from the auth email — the credential they signed in with — and deliberately never from
 * `profiles.phone_number` or `profiles.email`. Both of those are self-asserted: the profile
 * page writes them straight from a form, RLS allows a user to update their own row and carries
 * no WITH CHECK, so anyone can set either to anything. Claiming a VIP's complimentary passes,
 * or spending a coupon issued to somebody else, would otherwise be a matter of typing their
 * number into the profile form.
 *
 * Returns the phone for a phone account and the email for an email one, never both: an account
 * has exactly one credential, and matching on a field it did not prove is the bug this function
 * exists to prevent.
 */
export function compIdentityOf(authEmail: string | null | undefined): { phone: string | null; email: string | null } {
  const raw = String(authEmail || '').trim().toLowerCase();
  if (!raw) return { phone: null, email: null };
  // Anchored, and the mobile shape is required: "admin@punerimallus.com" is a colleague, not a
  // phone account, and must not be read as the phone number "admin". Written out rather than
  // built from GHOST_EMAIL_DOMAIN because a regex assembled from a string is the kind of thing
  // that silently stops anchoring; a test round-trips phoneGhostEmail through here to keep the
  // two in step.
  const ghost = /^([6-9]\d{9})@punerimallus\.com$/.exec(raw);
  if (ghost) return { phone: ghost[1], email: null };
  return { phone: null, email: raw };
}

/**
 * The phone number this signed-in account may spend a phone-bound offer as, or null.
 *
 * Just `compIdentityOf(...).phone` under a name that says what it is for. An account that signs
 * in with a real address — an admin, a membership account from before phone login — returns
 * null here and can use no phone-bound coupon at all. That is the intended answer rather than a
 * gap: the binding promises the code works for one PHONE, and an email credential proves
 * nothing about which phone its owner holds.
 */
export const credentialPhone = (authEmail: string | null | undefined): string | null =>
  compIdentityOf(authEmail).phone;
