// Which account a complimentary pass belongs to, and who may claim one.
//
// The phone number is the only thing a guest can sign in with, so it is the only thing that can
// decide where their passes appear. This file exists because that was got wrong in production:
// a lookup that preferred the email address on the grant filed a real guest's pass into an
// account that no phone login could open, and the pass was invisible to everybody.
//
// The REAL functions run here, against a small fake database, so the lookup order and the three
// claim guards are tested rather than restated.

import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, string | null>;

const store: { profiles: Row[]; comp_ticket_grants: Row[]; ticket_bookings: Row[] } = {
  profiles: [],
  comp_ticket_grants: [],
  ticket_bookings: [],
};

/** Accounts as auth.users holds them, keyed by the address they sign in with. */
let authUsers: Record<string, string> = {};
/** Every address comp_account_by_email was asked about, so a test can assert what was looked up. */
let rpcCalls: string[] = [];
/** Set to make the lookup function fail, as a database without the migration would. */
let rpcThrows = false;

type Table = keyof typeof store;

class FakeQuery {
  private op: 'select' | 'update' = 'select';
  private patch: Row = {};
  private tests: ((r: Row) => boolean)[] = [];
  private sortAsc: string | null = null;
  constructor(private table: Table) {}
  select() { return this; }
  limit() { return this; }
  order(col: string, opts?: { ascending?: boolean }) {
    if (opts?.ascending !== false) this.sortAsc = col;
    return this;
  }
  update(p: Row) { this.op = 'update'; this.patch = p; return this; }
  eq(col: string, val: string | null) { this.tests.push((r) => r[col] === val); return this; }
  in(col: string, vals: string[]) { this.tests.push((r) => vals.includes(String(r[col]))); return this; }
  is(col: string, val: string | null) { this.tests.push((r) => (r[col] ?? null) === val); return this; }
  private rows() {
    const rows = store[this.table].filter((r) => this.tests.every((t) => t(r)));
    if (this.sortAsc) rows.sort((a, b) => String(a[this.sortAsc!]).localeCompare(String(b[this.sortAsc!])));
    if (this.op === 'update') for (const r of rows) Object.assign(r, this.patch);
    return rows.map((r) => ({ ...r }));
  }
  async maybeSingle() { return { data: this.rows()[0] ?? null, error: null }; }
  then(resolve: (v: { data: Row[]; error: null }) => void) { resolve({ data: this.rows(), error: null }); }
}

vi.mock('@/lib/payments/server', () => ({
  supabaseAdmin: () => ({
    from: (t: Table) => new FakeQuery(t),
    rpc: async (fn: string, args: { p_email: string }) => {
      if (fn !== 'comp_account_by_email') throw new Error(`unexpected rpc ${fn}`);
      rpcCalls.push(args.p_email);
      if (rpcThrows) throw new Error('function does not exist');
      return { data: authUsers[args.p_email.trim().toLowerCase()] ?? null, error: null };
    },
  }),
}));

const { findCompGuestAccount, claimCompBookings } = await import('@/lib/payments/comp-claim');

/** A grant as the register stores it: bare ten digits, lower-cased address. */
const grant = (bookingId: string, phone: string, email: string, owner: string | null = null) => {
  store.comp_ticket_grants.push({ booking_id: bookingId, guest_phone: phone, guest_email: email });
  store.ticket_bookings.push({ id: bookingId, user_id: owner, source: 'COMP' });
};

beforeEach(() => {
  store.profiles = []; store.comp_ticket_grants = []; store.ticket_bookings = [];
  authUsers = {}; rpcCalls = []; rpcThrows = false;
});

describe('which account a comp is filed under', () => {
  it('finds the ghost account the number already signs in as', async () => {
    authUsers['9890122274@punerimallus.com'] = 'ghost-acct';
    expect(await findCompGuestAccount({ phone: '9890122274' })).toBe('ghost-acct');
  });

  it('looks up the GHOST address, never the address on the grant', async () => {
    // The regression this file was written for. Asking for the guest's own email found an
    // account reachable only by an email login, which guests do not have.
    authUsers['guest@example.com'] = 'unreachable-by-phone';
    authUsers['9890122274@punerimallus.com'] = 'ghost-acct';
    expect(await findCompGuestAccount({ phone: '9890122274' })).toBe('ghost-acct');
    expect(rpcCalls).toEqual(['9890122274@punerimallus.com']);
    expect(rpcCalls).not.toContain('guest@example.com');
  });

  it('finds a membership account by the number on its profile', async () => {
    // The twelve accounts with a real address. No ghost exists for them, and a phone login
    // reaches them through exactly this column, so a comp has to reach them the same way.
    store.profiles.push({ id: 'member-acct', phone_number: '+919890122274', created_at: '2026-01-01' });
    expect(await findCompGuestAccount({ phone: '9890122274' })).toBe('member-acct');
  });

  it('prefers the ghost when both exist', async () => {
    authUsers['9890122274@punerimallus.com'] = 'ghost-acct';
    store.profiles.push({ id: 'member-acct', phone_number: '+919890122274', created_at: '2026-01-01' });
    expect(await findCompGuestAccount({ phone: '9890122274' })).toBe('ghost-acct');
  });

  it('takes the oldest profile when several claim the same number', async () => {
    // phone_number has no unique constraint and anyone can type anything into it. Oldest first
    // means a late arrival typing someone else's number cannot jump ahead of the real holder.
    store.profiles.push({ id: 'latecomer', phone_number: '+919890122274', created_at: '2026-06-01' });
    store.profiles.push({ id: 'real-holder', phone_number: '+919890122274', created_at: '2026-01-01' });
    expect(await findCompGuestAccount({ phone: '9890122274' })).toBe('real-holder');
  });

  it('still tries the profile when the lookup function is missing', async () => {
    rpcThrows = true;
    store.profiles.push({ id: 'member-acct', phone_number: '+919890122274', created_at: '2026-01-01' });
    expect(await findCompGuestAccount({ phone: '9890122274' })).toBe('member-acct');
  });

  it('returns null rather than guessing', async () => {
    expect(await findCompGuestAccount({ phone: '9890122274' })).toBeNull();
    expect(await findCompGuestAccount({ phone: null })).toBeNull();
    expect(await findCompGuestAccount({ phone: '' })).toBeNull();
    expect(await findCompGuestAccount({ phone: 'not-a-number' })).toBeNull();
  });
});

describe('claiming a comp on sign-in', () => {
  it('gives a ghost session the passes issued to its number', async () => {
    grant('b1', '9890122274', 'guest@example.com');
    const claimed = await claimCompBookings({ id: 'ghost-acct', email: '9890122274@punerimallus.com' });
    expect(claimed).toEqual(['b1']);
    expect(store.ticket_bookings.find((b) => b.id === 'b1')?.user_id).toBe('ghost-acct');
  });

  it('gives a membership session the passes issued to the number on its profile', async () => {
    store.profiles.push({ id: 'member-acct', phone_number: '+919890122274' });
    grant('b1', '9890122274', 'guest@example.com');
    expect(await claimCompBookings({ id: 'member-acct', email: 'member@example.com' })).toEqual(['b1']);
  });

  it('never matches on the address, however well it matches', async () => {
    // There is no email login, so an address proves nothing about who is asking.
    grant('b1', '9890122274', 'member@example.com');
    expect(await claimCompBookings({ id: 'member-acct', email: 'member@example.com' })).toEqual([]);
    expect(store.ticket_bookings.find((b) => b.id === 'b1')?.user_id).toBeNull();
  });

  it('claims nothing for a session with no number anywhere', async () => {
    grant('b1', '9890122274', 'guest@example.com');
    expect(await claimCompBookings({ id: 'no-phone-acct', email: 'someone@example.com' })).toEqual([]);
  });

  it('never takes an owned booking off its owner', async () => {
    grant('b1', '9890122274', 'guest@example.com', 'someone-else');
    expect(await claimCompBookings({ id: 'ghost-acct', email: '9890122274@punerimallus.com' })).toEqual([]);
    expect(store.ticket_bookings.find((b) => b.id === 'b1')?.user_id).toBe('someone-else');
  });

  it('never moves a sold booking, whatever the number says', async () => {
    grant('b1', '9890122274', 'guest@example.com');
    store.ticket_bookings[0].source = 'SALE';
    expect(await claimCompBookings({ id: 'ghost-acct', email: '9890122274@punerimallus.com' })).toEqual([]);
    expect(store.ticket_bookings[0].user_id).toBeNull();
  });

  it('claims every pass issued to that number, not just the first', async () => {
    grant('b1', '9890122274', 'guest@example.com');
    grant('b2', '9890122274', 'guest@example.com');
    grant('b3', '9999999999', 'other@example.com');
    const claimed = await claimCompBookings({ id: 'ghost-acct', email: '9890122274@punerimallus.com' });
    expect(claimed.sort()).toEqual(['b1', 'b2']);
    expect(store.ticket_bookings.find((b) => b.id === 'b3')?.user_id).toBeNull();
  });

  it('is not fooled by an admin account at the ghost domain', async () => {
    // compIdentityOf requires the mobile shape: "admin@punerimallus.com" is a colleague.
    grant('b1', '9890122274', 'guest@example.com');
    expect(await claimCompBookings({ id: 'admin-acct', email: 'admin@punerimallus.com' })).toEqual([]);
  });
});
