import { beforeEach, describe, expect, it, vi } from 'vitest';

// Tickets are private: only the booking's owner or an admin can read a booking or download its PDF.

let user: { id: string; email?: string } | null = null;
let isAdmin = false;
/** Either a fixed view, or a function of the booking id so a test can read live state. */
let booking: any = null;

/**
 * The smallest database that still enforces what matters. Backs the fake Supabase client below,
 * so the REAL claimCompBookings runs against it — filters, guards and all — rather than a test
 * re-stating what it believes the function does.
 */
type Row = Record<string, string | null>;
const store: { comp_ticket_grants: Row[]; ticket_bookings: Row[]; profiles: Row[] } = { comp_ticket_grants: [], ticket_bookings: [], profiles: [] };

class FakeQuery {
  private op: 'select' | 'update' = 'select';
  private patch: Row = {};
  private tests: ((r: Row) => boolean)[] = [];
  constructor(private table: 'comp_ticket_grants' | 'ticket_bookings' | 'profiles') {}
  select() { return this; }
  limit() { return this; }
  update(p: Row) { this.op = 'update'; this.patch = p; return this; }
  eq(col: string, val: string | null) { this.tests.push((r) => r[col] === val); return this; }
  in(col: string, vals: string[]) { this.tests.push((r) => vals.includes(String(r[col]))); return this; }
  is(col: string, val: string | null) { this.tests.push((r) => (r[col] ?? null) === val); return this; }
  ilike(col: string, val: string) {
    this.tests.push((r) => String(r[col] ?? '').toLowerCase() === String(val).toLowerCase());
    return this;
  }
  private rows() {
    const rows = store[this.table].filter((r) => this.tests.every((t) => t(r)));
    if (this.op === 'update') for (const r of rows) Object.assign(r, this.patch);
    return rows.map((r) => ({ ...r }));
  }
  async maybeSingle() { return { data: this.rows()[0] ?? null, error: null }; }
  then(resolve: (v: { data: Row[]; error: null }) => void) { resolve({ data: this.rows(), error: null }); }
}

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock('@supabase/ssr', () => ({ createServerClient: () => ({ auth: { getUser: async () => ({ data: { user } }) } }) }));
vi.mock('@/lib/admin', () => ({ checkAdminAccess: async () => ({ isAdmin, user }) }));
vi.mock('@/lib/payments/server', () => ({
  loadBookingView: vi.fn(async (id: string) => (typeof booking === 'function' ? booking(id) : booking)),
  renderBookingPdf: vi.fn(async () => ({ base64: Buffer.from('%PDF-x').toString('base64'), filename: 'x.pdf' })),
  supabaseAdmin: () => ({ from: (t: 'comp_ticket_grants' | 'ticket_bookings' | 'profiles') => new FakeQuery(t) }),
}));
vi.mock('@/lib/mongodb', () => ({ default: Promise.resolve({ db: () => ({ collection: () => ({ findOne: async () => ({ image: 'p.png' }) }) }) }) }));

const mkBooking = (userId: string | null) => ({ id: 'b1', userId, email: 'a@b.c', status: 'CONFIRMED', createdAt: null, eventId: '507f1f77bcf86cd799439011', tickets: [], event: null, pointsApplied: 0, totalPaidPaise: null, payment: { orderId: null, paymentId: null, paidAt: null } });

beforeEach(() => {
  user = null; isAdmin = false; booking = mkBooking('owner');
  store.comp_ticket_grants = []; store.ticket_bookings = []; store.profiles = [];
});

describe('ticket booking + pdf access', () => {
  it('refuses a logged-out visitor on both endpoints', async () => {
    const { GET: bookingGet } = await import('@/app/api/tickets/booking/route');
    const { GET: pdfGet } = await import('@/app/api/tickets/pdf/route');
    expect((await bookingGet(new Request('http://x/api/tickets/booking?bid=b1'))).status).toBe(401);
    expect((await pdfGet(new Request('http://x/api/tickets/pdf?bid=b1'))).status).toBe(401);
  });

  it("hides another customer's booking as 'not found'", async () => {
    user = { id: 'someone-else' };
    const { GET } = await import('@/app/api/tickets/booking/route');
    const { GET: pdfGet } = await import('@/app/api/tickets/pdf/route');
    expect((await GET(new Request('http://x/api/tickets/booking?bid=b1'))).status).toBe(404);
    expect((await pdfGet(new Request('http://x/api/tickets/pdf?bid=b1'))).status).toBe(404);
  });

  it('lets the owner read it, without leaking the user id', async () => {
    user = { id: 'owner' };
    const { GET } = await import('@/app/api/tickets/booking/route');
    const res = await GET(new Request('http://x/api/tickets/booking?bid=b1'));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.booking.email).toBe('a@b.c');
    expect(body.booking).not.toHaveProperty('userId');
    expect(body.image).toBe('p.png');
  });

  it('lets an admin read any booking and serves the PDF with the right headers', async () => {
    user = { id: 'admin-1' }; isAdmin = true;
    const { GET: pdfGet } = await import('@/app/api/tickets/pdf/route');
    const res = await pdfGet(new Request('http://x/api/tickets/pdf?bid=b1'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toContain('attachment');
  });

  it('refuses a PDF for a refunded booking and a missing bid', async () => {
    user = { id: 'owner' };
    booking = { ...mkBooking('owner'), status: 'REFUNDED' };
    const { GET: pdfGet } = await import('@/app/api/tickets/pdf/route');
    expect((await pdfGet(new Request('http://x/api/tickets/pdf?bid=b1'))).status).toBe(409);
    expect((await pdfGet(new Request('http://x/api/tickets/pdf'))).status).toBe(400);
  });
});

/**
 * The guest-of-honour journey, end to end.
 *
 * A comp is issued to a name, an email and a phone number. The guest has no account. They tap
 * the link in the WhatsApp message, sign in with the number the passes were sent to, and have
 * to land on their passes — not on "Booking not found".
 *
 * This runs the REAL loadOwnedBooking and the REAL claimCompBookings against a small in-memory
 * database, so the claim's three guards are the ones actually being exercised.
 */
describe('a comp guest signing in with the number their passes went to', () => {
  const PHONE = '8669865623';
  const GHOST = `${PHONE}@punerimallus.com`;

  /** The state the comp route leaves behind: an unowned COMP booking plus its register row. */
  const issueComp = (over: { phone?: string | null; email?: string; source?: string } = {}) => {
    store.ticket_bookings.push({ id: 'b1', user_id: null, source: over.source ?? 'COMP' });
    store.comp_ticket_grants.push({
      booking_id: 'b1',
      guest_email: over.email ?? 'vip@gmail.com',
      guest_phone: over.phone === undefined ? PHONE : over.phone,
    });
    // The page reads whatever the store now says, so a successful claim is visible to it.
    booking = (id: string) => {
      const row = store.ticket_bookings.find((b) => b.id === id);
      return row ? { ...mkBooking(row.user_id), id: row.id } : null;
    };
  };

  const open = async (bid = 'b1') => {
    const { GET } = await import('@/app/api/tickets/booking/route');
    return GET(new Request(`http://x/api/tickets/booking?bid=${bid}`));
  };

  it('shows them the passes, and files the booking under their account', async () => {
    issueComp();
    user = { id: 'guest-account', email: GHOST };

    expect((await open()).status).toBe(200);
    expect(store.ticket_bookings[0].user_id).toBe('guest-account');
  });

  // The email on a comp is only an address to send passes to. The number is what they sign in
  // with, so a comp issued with no number cannot be claimed this way — the one case an
  // organiser needs to know about.
  it('cannot be claimed by phone when no number was given', async () => {
    issueComp({ phone: null });
    user = { id: 'guest-account', email: GHOST };

    expect((await open()).status).toBe(404);
    expect(store.ticket_bookings[0].user_id).toBeNull();
  });

  it('works for a membership account too, by the number on its profile', async () => {
    // These twelve have a real address and no ghost, but they sign in by phone like everybody
    // else, so the number on their profile is what their passes are matched against. Their
    // address is NOT consulted: there is no email login for it to prove anything about.
    issueComp({ email: 'vip@gmail.com' });
    store.profiles.push({ id: 'guest-account', phone_number: `+91${PHONE}` });
    user = { id: 'guest-account', email: 'vip@gmail.com' };

    expect((await open()).status).toBe(200);
    expect(store.ticket_bookings[0].user_id).toBe('guest-account');
  });

  it('gives a membership account nothing when its profile holds a different number', async () => {
    issueComp({ email: 'vip@gmail.com' });
    store.profiles.push({ id: 'guest-account', phone_number: '+919876543210' });
    user = { id: 'guest-account', email: 'vip@gmail.com' };

    expect((await open()).status).toBe(404);
    expect(store.ticket_bookings[0].user_id).toBeNull();
  });

  it('gives nothing on the address alone, however exactly it matches', async () => {
    // The regression that put a real guest's pass into an account no phone login could open.
    issueComp({ email: 'vip@gmail.com' });
    user = { id: 'guest-account', email: 'vip@gmail.com' };

    expect((await open()).status).toBe(404);
    expect(store.ticket_bookings[0].user_id).toBeNull();
  });

  it('reads a ghost credential whatever case it is stored in', async () => {
    issueComp();
    user = { id: 'guest-account', email: `${PHONE}@PuneriMallus.com` };

    expect((await open()).status).toBe(200);
  });

  it('gives nothing to somebody signing in with a different number', async () => {
    issueComp();
    user = { id: 'stranger', email: '9876543210@punerimallus.com' };

    expect((await open()).status).toBe(404);
    expect(store.ticket_bookings[0].user_id).toBeNull();
  });

  it('gives nothing to a colleague on our own domain', async () => {
    issueComp();
    user = { id: 'staff', email: 'admin@punerimallus.com' };

    expect((await open()).status).toBe(404);
    expect(store.ticket_bookings[0].user_id).toBeNull();
  });

  // The guard that protects every real sale: whatever an identity appears to prove, a booking
  // somebody PAID for can never be moved by this.
  it('cannot claim a sold booking, even one with no owner on it', async () => {
    issueComp({ source: 'SALE' });
    user = { id: 'opportunist', email: GHOST };

    expect((await open()).status).toBe(404);
    expect(store.ticket_bookings[0].user_id).toBeNull();
  });

  it('never takes a comp off the account that already claimed it', async () => {
    issueComp();
    store.ticket_bookings[0].user_id = 'first-guest';
    user = { id: 'second-guest', email: GHOST };

    expect((await open()).status).toBe(404);
    expect(store.ticket_bookings[0].user_id).toBe('first-guest');
  });

  it('is idempotent — opening the link twice changes nothing the second time', async () => {
    issueComp();
    user = { id: 'guest-account', email: GHOST };

    expect((await open()).status).toBe(200);
    expect((await open()).status).toBe(200);
    expect(store.ticket_bookings.filter((b) => b.user_id === 'guest-account')).toHaveLength(1);
  });

  it('does not run the claim at all for a booking that already has an owner', async () => {
    issueComp();
    store.ticket_bookings[0].user_id = 'guest-account';
    user = { id: 'guest-account', email: GHOST };

    expect((await open()).status).toBe(200);
  });
});
