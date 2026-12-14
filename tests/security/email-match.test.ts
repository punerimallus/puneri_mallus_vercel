import { describe, expect, it } from 'vitest';
import { sameEmail } from '@/lib/email-match';
import { canScanEvent, canSellEvent, resolveAgentActor, resolveGateActor, type StaffDb, type StaffRow } from '@/lib/payments/staff';

// Email lookups are PATTERN matches, and an email address contains pattern characters.
//
// Several places find a person with PostgREST's `.ilike(...)`, chosen for case-insensitivity.
// The PATTERN is the address of whoever is signing in and the VALUES are the rows on the list,
// so the wildcards belong to the visitor, not to the list. `_` matches any single character and
// `%` matches everything, and both are legal in an email address — so somebody registering
// `gate_ead@x.com` is matched against a volunteer listed as `gatelead@x.com`, and `%@x.com`
// against the entire list.
//
// Nothing in the database carried either character when this was found, so nothing had gone
// wrong yet. These tests exist so it cannot start.

describe('sameEmail', () => {
  it('matches the same address written differently', () => {
    expect(sameEmail('Rohit@Gmail.com', 'rohit@gmail.com')).toBe(true);
    expect(sameEmail('  rohit@gmail.com  ', 'rohit@gmail.com')).toBe(true);
  });

  it('does not match two different addresses', () => {
    expect(sameEmail('rohit@gmail.com', 'rohit@gmail.co')).toBe(false);
    expect(sameEmail('a@b.com', 'c@b.com')).toBe(false);
  });

  // The whole point: these are the comparisons `ilike` got wrong.
  it('treats pattern characters as ordinary characters', () => {
    expect(sameEmail('gate_lead@x.com', 'gateXlead@x.com')).toBe(false);
    expect(sameEmail('gate_lead@x.com', 'gate_lead@x.com')).toBe(true);
    expect(sameEmail('%@x.com', 'anyone@x.com')).toBe(false);
    expect(sameEmail('%', 'admin@punerimallus.com')).toBe(false);
  });

  it('is not an identity when there is no address', () => {
    expect(sameEmail(null, null)).toBe(false);
    expect(sameEmail('', '')).toBe(false);
    expect(sameEmail('   ', '')).toBe(false);
    expect(sameEmail(undefined, 'a@b.com')).toBe(false);
    expect(sameEmail('a@b.com', null)).toBe(false);
  });
});

/**
 * A staff table that matches the way PostgreSQL really does.
 *
 * The existing staff-route fake compares lower-cased strings for `ilike`, which is what we
 * WANTED it to mean — so it could never have caught this. This one translates the pattern the
 * way ILIKE does, so the test is answering the database's question rather than our own.
 */
function staffDb(rows: StaffRow[]): StaffDb {
  const matches = (pattern: string, value: string) => {
    const rx = new RegExp(
      '^' + pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$',
      'i',
    );
    return rx.test(value);
  };
  return {
    from: () => ({
      select: () => ({
        ilike: async (_col: string, val: string) => ({
          data: rows.filter((r) => matches(val, r.email)),
          error: null,
        }),
      }),
    }),
  };
}

const scanner = (email: string): StaffRow =>
  ({ email, role: 'SCANNER', event_id: null, active: true }) as StaffRow;
const agent = (email: string): StaffRow =>
  ({ email, role: 'AGENT', event_id: null, active: true }) as StaffRow;

describe('the gate list, matched the way the database matches', () => {
  it('lets the listed volunteer in', async () => {
    const db = staffDb([scanner('gate_lead@x.com')]);
    const actor = await resolveGateActor(db, { id: 'u1', email: 'gate_lead@x.com' }, false);
    expect(actor?.role).toBe('SCANNER');
    expect(canScanEvent(actor!, 'evt_1')).toBe(true);
  });

  // The bug, in the direction it actually runs: the visitor's address is the pattern, so a `_`
  // they registered stands in for the character the real volunteer has.
  it('refuses a visitor whose address only matches the list as a pattern', async () => {
    const db = staffDb([scanner('gatelead@x.com')]);
    expect(await resolveGateActor(db, { id: 'u2', email: 'gate_ead@x.com' }, false)).toBeNull();
  });

  it('refuses a wildcard address that would otherwise match the whole list', async () => {
    const db = staffDb([scanner('gatelead@x.com'), scanner('door@x.com')]);
    expect(await resolveGateActor(db, { id: 'u3', email: '%@x.com' }, false)).toBeNull();
    expect(await resolveGateActor(db, { id: 'u4', email: '%' }, false)).toBeNull();
  });

  it('still matches case-insensitively, which is why ilike was there', async () => {
    const db = staffDb([scanner('gate_lead@x.com')]);
    const actor = await resolveGateActor(db, { id: 'u5', email: 'Gate_Lead@X.com' }, false);
    expect(actor?.role).toBe('SCANNER');
  });

  it('refuses somebody who is on no list at all', async () => {
    const db = staffDb([scanner('gate_lead@x.com')]);
    expect(await resolveGateActor(db, { id: 'u6', email: 'stranger@x.com' }, false)).toBeNull();
  });
});

describe('the agent list, matched the way the database matches', () => {
  it('lets the listed volunteer sell', async () => {
    const db = staffDb([agent('deskone@x.com')]);
    const actor = await resolveAgentActor(db, { id: 'u1', email: 'deskone@x.com' }, false);
    expect(actor?.role).toBe('AGENT');
    expect(canSellEvent(actor!, 'evt_1')).toBe(true);
  });

  // A near-miss address taking money from the public, in the organiser's name.
  it('refuses a visitor whose address only matches the list as a pattern', async () => {
    const db = staffDb([agent('deskone@x.com')]);
    expect(await resolveAgentActor(db, { id: 'u2', email: 'desk_ne@x.com' }, false)).toBeNull();
    expect(await resolveAgentActor(db, { id: 'u3', email: '%@x.com' }, false)).toBeNull();
  });

  // A scanner is still not an agent, and the wildcard fix must not have blurred that.
  it('does not let a gate volunteer onto a desk', async () => {
    const db = staffDb([scanner('gate_lead@x.com')]);
    expect(await resolveAgentActor(db, { id: 'u4', email: 'gate_lead@x.com' }, false)).toBeNull();
  });
});
