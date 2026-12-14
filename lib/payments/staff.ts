// Who may scan a pass at the gate.
//
// Scanning used to require being in `authorized_admins`, which meant every volunteer on the
// door was handed the whole admin panel: pricing, payments, members, everyone's data. This adds
// a role that can do exactly one thing — admit people — and nothing else.
//
// An admin may scan any event. A volunteer is either global (event_id null) or tied to a single
// event, so someone helping at one show cannot wave people into another.

export type GateRole = 'ADMIN' | 'SCANNER';

/**
 * The two jobs a volunteer can be given.
 *
 *   SCANNER  admits people at the door
 *   AGENT    sells passes at a desk, paying with their own money and collecting cash
 *
 * Kept apart deliberately. Selling handles money and admitting does not, so nobody should end
 * up able to sell because somebody put them on the door list. A volunteer doing both jobs at a
 * small event has two rows, which the unique index allows since 20261209_volunteer_agents.sql
 * widened it to include the role.
 */
import { sameEmail } from '@/lib/email-match';

export type StaffRole = 'SCANNER' | 'AGENT';

/**
 * Members sign in with their phone, and the entry gate creates their account as
 * `<phone>@punerimallus.com`. That ghost address — not their personal one — is the email the
 * gate sees, so a volunteer added as "them@gmail.com" would never match.
 *
 * So the gate list is keyed on the same ghost address. An organiser can type either a phone
 * number or an email, and a 10-digit number is turned into the identifier the account really
 * has. Anyone who signed up with a real email address is unaffected.
 */
export function gateIdentifier(input: string): string | null {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) return null;

  // A phone number, however it was typed: +91 98901 22274, 09890122274, 9890122274.
  const digits = raw.replace(/[\s()+-]/g, '');
  const tenDigits = /^(?:\+?91)?0?(\d{10})$/.exec(digits);
  if (tenDigits) return `${tenDigits[1]}@punerimallus.com`;

  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return raw;
  return null;
}

/** How to show a gate-list entry back to an organiser: a ghost address reads as the phone. */
export function gateIdentifierLabel(email: string): string {
  const ghost = /^(\d{10})@punerimallus\.com$/.exec(String(email || '').toLowerCase());
  return ghost ? ghost[1] : email;
}

export interface GateActor {
  role: GateRole;
  email: string;
  userId: string | null;
  /** null for an admin or a global volunteer; otherwise the one event they may scan. */
  eventId: string | null;
}

export interface StaffRow {
  email: string;
  role: string;
  event_id: string | null;
  active: boolean;
}

export interface StaffDb {
  from(table: string): {
    select(cols: string): {
      ilike(col: string, val: string): PromiseLike<{ data: StaffRow[] | null; error: { message: string } | null }>;
    };
  };
}

/**
 * The one database read both roles share: this person's active rows for the role being asked
 * about, and which event (if any) they are limited to.
 *
 * Returns null for "not staff", including when the lookup FAILED. Never falling open is the
 * point: if we cannot tell whether somebody is on a list, they are not on it.
 */
async function staffScope(
  db: StaffDb,
  email: string,
  want: StaffRole,
): Promise<{ eventId: string | null } | null> {
  const { data, error } = await db.from('event_staff').select('email, role, event_id, active').ilike('email', email);
  if (error) return null;

  // `sameEmail` and not just the ilike: `_` is a wildcard to ilike and an ordinary character in
  // an address, so a volunteer listed as `gate_lead@x.com` would otherwise also admit
  // `gateXlead@x.com`. The query stays as it was; this narrows what it returned.
  const rows = (data || []).filter((r) => r.active && r.role === want && sameEmail(r.email, email));
  if (rows.length === 0) return null;

  // A global row beats an event-scoped one.
  const global = rows.find((r) => !r.event_id);
  return { eventId: global ? null : rows[0].event_id };
}

/**
 * Decide what this signed-in person may scan.
 *
 * `isAdmin` comes from the existing admin check. Volunteer rows are matched on the email
 * case-insensitively, the same way admins are.
 *
 * Only ever returns ADMIN or SCANNER. An agent is not a scanner: being trusted to take money at
 * a desk says nothing about being on the door, and this function is what the gate's own
 * authorisation rests on.
 */
export async function resolveGateActor(
  db: StaffDb,
  user: { id: string; email?: string } | null,
  isAdmin: boolean,
): Promise<GateActor | null> {
  if (!user) return null;
  if (isAdmin) return { role: 'ADMIN', email: user.email || '', userId: user.id, eventId: null };
  if (!user.email) return null;

  const scope = await staffScope(db, user.email, 'SCANNER');
  if (!scope) return null;

  return { role: 'SCANNER', email: user.email, userId: user.id, eventId: scope.eventId };
}

/** Who is at the agent desk, and which event they may sell for. */
export interface AgentActor {
  role: 'ADMIN' | 'AGENT';
  email: string;
  userId: string | null;
  /** null for an admin or a global agent; otherwise the one event they may sell. */
  eventId: string | null;
}

/**
 * Decide whether this signed-in person may sell a pass to somebody else.
 *
 * A separate type from GateActor on purpose, rather than another value in GateRole. If AGENT
 * were a GateRole then an agent actor would type-check everywhere a scanner is expected, and
 * canScanEvent() would happily wave one through the door. Keeping the types apart means the
 * compiler refuses that rather than a reviewer having to notice it.
 */
export async function resolveAgentActor(
  db: StaffDb,
  user: { id: string; email?: string } | null,
  isAdmin: boolean,
): Promise<AgentActor | null> {
  if (!user) return null;
  if (isAdmin) return { role: 'ADMIN', email: user.email || '', userId: user.id, eventId: null };
  if (!user.email) return null;

  const scope = await staffScope(db, user.email, 'AGENT');
  if (!scope) return null;

  return { role: 'AGENT', email: user.email, userId: user.id, eventId: scope.eventId };
}

/**
 * May this agent sell for `eventId`?
 *
 * Checked on the server at the moment the order is created, not merely used to draw the screen.
 * An event-scoped agent who hand-edits the event id in the request gets a 403, because this is
 * the function the order route calls.
 */
export function canSellEvent(actor: AgentActor, eventId: string | null | undefined): boolean {
  if (actor.role === 'ADMIN') return true;
  if (!actor.eventId) return true;
  return !!eventId && actor.eventId === eventId;
}

/** Which events an agent is limited to, for display. */
export function agentScopeLabel(actor: AgentActor): string {
  if (actor.role === 'ADMIN') return 'All events (admin)';
  return actor.eventId ? 'One event' : 'All events';
}

/** May this actor scan a pass belonging to `eventId`? */
export function canScanEvent(actor: GateActor, eventId: string | null | undefined): boolean {
  if (actor.role === 'ADMIN') return true;
  if (!actor.eventId) return true;
  return !!eventId && actor.eventId === eventId;
}

/**
 * May this actor let part of a group in and leave the rest outside?
 *
 * Admins only. See ScanOptions.allowPartial in scan.ts for why.
 */
export function partialAdmitAllowed(actor: Pick<GateActor, 'role'>): boolean {
  return actor.role === 'ADMIN';
}

/** Which events an event-scoped volunteer is limited to, for display. */
export function scopeLabel(actor: GateActor): string {
  if (actor.role === 'ADMIN') return 'All events (admin)';
  return actor.eventId ? 'One event' : 'All events';
}
