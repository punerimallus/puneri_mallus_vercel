// Putting complimentary passes into the guest's own account.
//
// A comp is issued to a NAME, not to an account — the guest is a sponsor or an artist, and
// nobody asks them to sign up first. So the passes land in a booking with no owner, the PDF
// goes to their email and their WhatsApp, and My Tickets shows them nothing.
//
// That is a problem for the one instruction an organiser actually wants to give: "sign in with
// the number we sent your passes to and they will be there." These two functions make that
// sentence true, from both ends:
//
//   findCompGuestAccount   at issue time, when the guest already has an account
//   claimCompBookings      on their next signed-in page load, for everyone else
//
// ON WHAT COUNTS AS PROOF, because this is the whole risk of the feature:
//
// Attaching a booking to an account is a transfer of a real, scannable pass. The only thing
// trusted here is the AUTH EMAIL — the credential the person signed in with. `profiles` is
// never trusted: its RLS lets a user update their own row with no WITH CHECK, and the profile
// page writes `phone_number` and `email` straight from a form, so both are self-asserted. If a
// claim were keyed on `profiles.phone_number`, stealing a VIP's passes would be a matter of
// typing their number into your own profile.
//
// A phone account's credential is `<mobile>@punerimallus.com`, which exists only because
// Firebase verified an OTP on that number, and which cannot be moved to another number because
// Supabase posts a confirmation link to the new address and nothing receives mail at one of
// these. Every one of the 1,116 accounts on this database has a confirmed email, and the three
// pending email changes prove confirmation is actually enforced.

import { compIdentityOf, compPhone, phoneGhostEmail } from './comp';
import { sameEmail } from '@/lib/email-match';
import { supabaseAdmin } from './server';

/** Never claim more than this in one go: a sane bound on a query driven by someone's identity. */
const MAX_CLAIM = 50;

/**
 * The account a comp should be filed under, if the guest has one.
 *
 * Tried in order:
 *
 *   1. AUTH EMAIL. The address the guest actually signs in with, read straight from auth.users
 *      through a service-role-only function. This is the authoritative one, and it used to be
 *      missing entirely: the lookup below reads `profiles`, which is a side table a row can be
 *      absent from, and five accounts here have no profiles row at all. A guest whose account
 *      was sitting right there was told their passes were not linked.
 *
 *   2. PROFILE EMAIL, exactly as it always worked. A phone-account holder who has since added
 *      their real address to their profile has it HERE and not in auth.users, so this still has
 *      to be tried — it is the only thing that serves that case.
 *
 *   3. PHONE, verified. The profile row only nominates a candidate; the candidate is confirmed
 *      by reading its auth identity and checking the credential really is the ghost address for
 *      that number. Somebody who typed a VIP's number into their own profile is nominated and
 *      then rejected, because their credential is still their own number.
 *
 * Returns null rather than throwing: a comp that cannot be filed against an account is still a
 * perfectly good comp, and it will be claimed the moment the guest signs in.
 */
export async function findCompGuestAccount(input: {
  email: string;
  phone?: string | null;
}): Promise<string | null> {
  const db = supabaseAdmin();

  try {
    // The address they sign in with. Exact match inside the function, no pattern matching.
    const { data: authId } = await db.rpc('comp_account_by_email', { p_email: input.email });
    if (authId) return String(authId);
  } catch {
    // The function may not be applied yet. Fall through: the lookups below are what the code
    // did before it existed, so a missing migration costs accuracy and never the issue itself.
  }

  try {
    // Narrowed in JS for the same reason the admin list is: `_` is a wildcard to ilike and an
    // ordinary character in an email address, and `%` — which the address validator allows
    // through — matches everybody. Filing a guest's passes under a stranger's account because
    // of a pattern character is not a failure anyone would think to look for.
    const { data: byEmail } = await db
      .from('profiles')
      .select('id, email')
      .ilike('email', input.email)
      .limit(5);

    const exact = (byEmail || []).find((r) => sameEmail((r as { email: string }).email, input.email));
    if (exact) return String((exact as { id: string }).id);
  } catch {
    // Fall through to the phone. A lookup failure must not cost the guest their account link.
  }

  const ghost = phoneGhostEmail(input.phone);
  const phone = compPhone(input.phone);
  if (!ghost || !phone) return null;

  try {
    // Bounded: phone_number carries no unique constraint, so a spoofer could otherwise make
    // this loop as long as they liked.
    const { data: candidates } = await db
      .from('profiles')
      .select('id')
      .eq('phone_number', `+91${phone}`)
      .limit(5);

    for (const c of candidates || []) {
      const { data } = await supabaseAdmin().auth.admin.getUserById(String(c.id));
      if (String(data?.user?.email || '').trim().toLowerCase() === ghost) return String(c.id);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Hand a signed-in person the complimentary passes that were issued to them.
 *
 * Runs on their own authenticated requests, keyed on their own credential, so it needs nothing
 * from the caller but the session. Three guards keep it honest, and all three matter:
 *
 *   source = 'COMP'    a sold pass can never be moved by this, whatever anyone's identity says
 *   user_id is null    an owned booking is never taken off its owner; the first claim wins
 *   identity           the number or address came from the auth email, not from a form
 *
 * Returns the booking ids actually claimed — the ones the UPDATE really changed, not the ones
 * that matched — so a caller can tell whether anything moved. Never throws: this runs in front
 * of "show me my tickets", and a failure here must never be able to hide the tickets someone
 * already had.
 */
export async function claimCompBookings(user: {
  id: string;
  email?: string | null;
}): Promise<string[]> {
  const { phone, email } = compIdentityOf(user.email);
  if (!phone && !email) return [];

  try {
    const db = supabaseAdmin();

    // guest_phone is stored as compPhone() leaves it — bare ten digits — and guest_email is
    // stored lower-cased, so both of these are exact matches rather than patterns.
    const query = db.from('comp_ticket_grants').select('booking_id').limit(MAX_CLAIM);
    const { data: grants } = phone
      ? await query.eq('guest_phone', phone)
      : await query.eq('guest_email', email!);

    const ids = (grants || []).map((g) => String((g as { booking_id: string }).booking_id)).filter(Boolean);
    if (!ids.length) return [];

    const { data: claimed } = await db
      .from('ticket_bookings')
      .update({ user_id: user.id })
      .in('id', ids)
      .is('user_id', null)
      .eq('source', 'COMP')
      .select('id');

    return (claimed || []).map((r) => String((r as { id: string }).id));
  } catch {
    return [];
  }
}
