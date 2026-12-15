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
// THE PHONE NUMBER IS THE IDENTITY. There is no email login for a guest: the gate takes a
// number, resolves it to an account and signs in. An address on a grant is a delivery detail
// for the PDF and proves nothing about who is asking, so neither function below consults one.
// Keying on an address put passes into accounts that no phone login could ever open.
//
// A number resolves to an account two ways, and both are honoured:
//
//   the ghost    `<mobile>@punerimallus.com`, the credential the gate creates the first time a
//                number is used, which exists only because Firebase verified an OTP on it.
//                1,119 of the 1,135 accounts here are this.
//   the profile  `profiles.phone_number`, the column `get_auth_email_by_phone` reads to decide
//                where a phone login lands. The twelve accounts with a real address are
//                reachable only this way.
//
// The second is self-asserted — no WITH CHECK, written straight from the profile form. That is
// a real hole, and it is the LOGIN's hole: typing a number already signs you in as whatever
// account the column names, so anyone who can steal passes this way can steal the account
// outright. Being stricter here than the front door protected nothing and only hid passes from
// the guests they were issued to. It closes by verifying the OTP server-side, not here.

import { compIdentityOf, compPhone, phoneGhostEmail } from './comp';
import { supabaseAdmin } from './server';

/** Never claim more than this in one go: a sane bound on a query driven by someone's identity. */
const MAX_CLAIM = 50;

/**
 * The account a comp should be filed under, if the guest has one.
 *
 * KEYED ON THE PHONE, AND ONLY THE PHONE, because the phone number is the only thing anybody
 * can sign in with. The gate takes a number, resolves it to an account and signs in; there is
 * no email login for a guest. An address on a grant is a delivery detail for the PDF, nothing
 * more, so it must not decide who owns a pass: filing passes under an address would put them in
 * an account the guest cannot reach, which is exactly what happened before this was rewritten.
 *
 * Tried in order, and both of these are "the account that number logs into":
 *
 *   1. THE GHOST. `<mobile>@punerimallus.com` is the credential the gate creates for a number
 *      the first time it is used, and it exists only because Firebase verified an OTP on that
 *      number. 1,119 of the 1,135 accounts here are this. Read from auth.users through a
 *      service-role-only function, matched exactly.
 *
 *   2. THE PROFILE THAT HOLDS THE NUMBER. The remaining accounts that a phone login can reach
 *      are the twelve with a real address, whose number lives in `profiles.phone_number` — the
 *      column `get_auth_email_by_phone` reads to decide where a phone login lands. Matched here
 *      for the same reason: wherever that number signs in, that is where its passes belong.
 *
 * ON TRUSTING `profiles.phone_number`, which the previous version refused to do:
 *
 * It is self-asserted. Its RLS has no WITH CHECK and the profile page writes it straight from a
 * form, so somebody can type a VIP's number into their own row. The previous version therefore
 * nominated a candidate from it and then rejected any whose credential was not the ghost — and
 * so could never find those twelve at all.
 *
 * That strictness bought nothing. THE LOGIN ALREADY TRUSTS THIS COLUMN: typing a number sends
 * the gate to `get_auth_email_by_phone`, which reads `profiles.phone_number` and signs the
 * caller in as whatever account it names. Anyone able to steal passes this way can already
 * steal the whole account, so a comp lookup that is stricter than the front door protects
 * nothing and hides passes from the people they were issued to. The hole is in the login, and
 * it closes by verifying the OTP server-side — not here.
 *
 * Returns null rather than throwing: a comp that cannot be filed against an account is still a
 * perfectly good comp, and claimCompBookings attaches it the moment that number signs in.
 */
export async function findCompGuestAccount(input: {
  phone?: string | null;
}): Promise<string | null> {
  const db = supabaseAdmin();
  const ghost = phoneGhostEmail(input.phone);
  const phone = compPhone(input.phone);
  if (!ghost || !phone) return null;

  try {
    // Exact match inside the function, no pattern matching.
    const { data: authId } = await db.rpc('comp_account_by_email', { p_email: ghost });
    if (authId) return String(authId);
  } catch {
    // Fall through. A lookup failure must not cost the guest their link, and the claim on their
    // next sign-in catches anything missed here.
  }

  try {
    // Bounded: phone_number carries no unique constraint, so a spoofer could otherwise make
    // this list as long as they liked. Oldest first, so a late arrival typing someone else's
    // number cannot jump the queue for passes already issued to the real holder.
    const { data: candidates } = await db
      .from('profiles')
      .select('id, created_at')
      .eq('phone_number', `+91${phone}`)
      .order('created_at', { ascending: true })
      .limit(5);

    const first = (candidates || [])[0] as { id: string } | undefined;
    if (first) return String(first.id);
  } catch {
    return null;
  }
  return null;
}

/**
 * Hand a signed-in person the complimentary passes that were issued to them.
 *
 * Runs on their own authenticated requests, keyed on their own session. Three guards keep it
 * honest, and all three matter:
 *
 *   source = 'COMP'    a sold pass can never be moved by this, whatever anyone's identity says
 *   user_id is null    an owned booking is never taken off its owner; the first claim wins
 *   the phone          matched against the number the grant was issued to, never an address
 *
 * THE SESSION IS RESOLVED TO A PHONE NUMBER, two ways, because a phone login can land in two
 * kinds of account:
 *
 *   a ghost session    the number is the credential itself, `<mobile>@punerimallus.com`
 *   any other session  the number is read from this user's own profile row
 *
 * The second is read by id — this person's own row, the one their session already entitles
 * them to write — so it adds no reachable surface: they could put any number there themselves.
 * See findCompGuestAccount for why that is acceptable, and where the real hole is.
 *
 * Email is deliberately not consulted. There is no email login, so an address proves nothing
 * about who is asking, and keying on one filed passes into accounts nobody could open.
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
  try {
    const db = supabaseAdmin();

    // The ghost carries the number in the credential. Anything else is a real address, so ask
    // that account's own profile for the number its phone login resolves through.
    let { phone } = compIdentityOf(user.email);
    if (!phone) {
      const { data: profile } = await db
        .from('profiles')
        .select('phone_number')
        .eq('id', user.id)
        .maybeSingle();
      phone = compPhone((profile as { phone_number?: string | null } | null)?.phone_number);
    }
    if (!phone) return [];

    // guest_phone is stored as compPhone() leaves it — bare ten digits — so this is an exact
    // match rather than a pattern.
    const { data: grants } = await db
      .from('comp_ticket_grants')
      .select('booking_id')
      .eq('guest_phone', phone)
      .limit(MAX_CLAIM);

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
