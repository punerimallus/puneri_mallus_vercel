// Comparing two email addresses, exactly.
//
// This exists because of how the addresses are looked up. Several places find a person with
// PostgREST's `.ilike(...)`, which was chosen to be case-insensitive — but `ilike` is a PATTERN
// match, and `_` and `%` are wildcards in it. `_` is an ordinary character in an email address
// and a common one, so `event_lead@gmail.com` on a list also matches `eventXlead@gmail.com`
// signing in, and `%` in the needle matches everybody.
//
// Nothing in the database carries either character today, so nothing is currently wrong. But
// the tables this guards are the admin list and the gate list: the first volunteer with an
// underscore in their address turns a near-miss address into a pass through the door.
//
// The lookups are deliberately NOT changed to `.eq`. The rows happen to be stored lower-cased
// today, and if that ever stopped being true an exact match would quietly lock a real admin
// out — on event night, of all nights. So the query stays as permissive as it was and the
// result is narrowed here instead: this can only ever reject a row the old code would have
// accepted, never lose one it would have found.

/**
 * Do these two addresses identify the same account?
 *
 * Case-insensitive and whitespace-trimmed, which is how the lookups already behaved, but with
 * no pattern matching whatsoever. Null, undefined and blank match nothing — including each
 * other, because "no address" is not an identity.
 */
export function sameEmail(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = String(a ?? '').trim().toLowerCase();
  const right = String(b ?? '').trim().toLowerCase();
  return left.length > 0 && left === right;
}
