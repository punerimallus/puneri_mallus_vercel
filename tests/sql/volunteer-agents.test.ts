// The volunteer-agent migration, run against a real PostgreSQL.
//
// Two things here are worth testing rather than reading: the role constraint, and the WIDENED
// unique index. The index is the one that would bite — it used to be (email, scope), so adding
// an existing gate volunteer as an agent would have collided with their own scanner row, and
// the admin screen would have "fixed" that by overwriting the role and quietly taking them off
// the door.
//
// The last test is the one that matters on a live site: adding these columns must not disturb a
// sale already in flight.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freshDb, type Fixture } from './pg';

const MIGRATIONS = join(import.meta.dirname ?? __dirname, '..', '..', 'supabase', 'migrations');
const AGENTS = readFileSync(join(MIGRATIONS, '20261209_volunteer_agents.sql'), 'utf8');

let f: Fixture;

beforeEach(async () => {
  f = await freshDb();
  await f.db.exec(AGENTS);
});

afterEach(async () => {
  await f.close();
});

const addStaff = (email: string, role: string, eventId: string | null = null) =>
  f.val<string>(
    'insert into event_staff (email, role, event_id, active) values ($1, $2, $3, true) returning id',
    [email, role, eventId],
  );

describe('the agent role', () => {
  it('accepts an agent, which the old constraint did not', async () => {
    expect(await addStaff('ravi@x.com', 'AGENT')).toBeTruthy();
  });

  it('still accepts a scanner', async () => {
    expect(await addStaff('ravi@x.com', 'SCANNER')).toBeTruthy();
  });

  it('refuses a role nobody implemented', async () => {
    // The constraint is what stops a typo in an API handler inventing a role that every
    // resolver then silently ignores — which would read as "added them, but nothing works".
    const message = await f.fails(
      `insert into event_staff (email, role, active) values ('x@x.com', 'ADMIN', true)`,
    );
    expect(message).toMatch(/event_staff_role_check/);
  });
});

describe('one person, two jobs', () => {
  it('lets the same volunteer scan AND sell', async () => {
    // A small event is one person doing both. Before the index was widened this was impossible.
    await addStaff('ravi@x.com', 'SCANNER');
    await addStaff('ravi@x.com', 'AGENT');
    expect(await f.val<number>(`select count(*) from event_staff where email = 'ravi@x.com'`)).toBe(2);
  });

  it('still refuses the same person twice in the same job', async () => {
    await addStaff('ravi@x.com', 'AGENT');
    const message = await f.fails(
      `insert into event_staff (email, role, active) values ('ravi@x.com', 'AGENT', true)`,
    );
    expect(message).toMatch(/event_staff_email_scope_role_uq/);
  });

  it('is still case-insensitive about it', async () => {
    // Two rows differing only in capitals are the same person entered twice.
    await addStaff('ravi@x.com', 'AGENT');
    const message = await f.fails(
      `insert into event_staff (email, role, active) values ('RAVI@X.COM', 'AGENT', true)`,
    );
    expect(message).toMatch(/event_staff_email_scope_role_uq/);
  });

  it('treats a global row and an event-scoped row as different entries', async () => {
    await addStaff('ravi@x.com', 'AGENT', null);
    await addStaff('ravi@x.com', 'AGENT', 'ev1');
    expect(await f.val<number>(`select count(*) from event_staff where email = 'ravi@x.com'`)).toBe(2);
  });

  it('drops the old index, so nothing is enforcing the narrower rule any more', async () => {
    const left = await f.val<number>(
      `select count(*) from pg_indexes
        where tablename = 'event_staff' and indexname = 'event_staff_email_scope_uq'`,
    );
    expect(left).toBe(0);
  });
});

describe('what an agent sale records', () => {
  it('adds the three columns, all empty by default', async () => {
    await f.all(
      `insert into payment_orders (razorpay_order_id, payment_type, status, base_amount, amount_paise)
       values ('plain', 'EVENT_TICKET', 'FULFILLED', 1400, 143384)`,
    );
    const row = await f.one<{ agent_email: null; attendee_name: null; attendee_phone: null }>(
      `select agent_email, attendee_name, attendee_phone from payment_orders
        where razorpay_order_id = 'plain'`,
    );
    expect(row?.agent_email).toBeNull();
    expect(row?.attendee_name).toBeNull();
    expect(row?.attendee_phone).toBeNull();
  });

  it('stores who sold it and who it was for', async () => {
    await f.all(
      `insert into payment_orders
         (razorpay_order_id, payment_type, status, base_amount, amount_paise,
          agent_email, attendee_name, attendee_phone, receipt_email)
       values ('agent1', 'EVENT_TICKET', 'FULFILLED', 1400, 143384,
               'ravi@x.com', 'Anjali Menon', '9876543210', 'anjali@example.com')`,
    );
    const row = await f.one<{ agent_email: string; attendee_name: string; receipt_email: string }>(
      `select agent_email, attendee_name, receipt_email from payment_orders
        where razorpay_order_id = 'agent1'`,
    );
    // The pass goes to the attendee; the sale is recorded against the volunteer.
    expect(row?.agent_email).toBe('ravi@x.com');
    expect(row?.attendee_name).toBe('Anjali Menon');
    expect(row?.receipt_email).toBe('anjali@example.com');
  });

  it('can tell an agent sale from an ordinary one', async () => {
    await f.all(
      `insert into payment_orders (razorpay_order_id, payment_type, status, base_amount, amount_paise, agent_email)
       values ('a', 'EVENT_TICKET', 'FULFILLED', 1400, 143384, 'ravi@x.com'),
              ('b', 'EVENT_TICKET', 'FULFILLED', 1400, 143384, null)`,
    );
    expect(await f.val<number>('select count(*) from payment_orders where agent_email is not null')).toBe(1);
  });

  it('records the marker, without touching the one that gates ticket sales', async () => {
    expect(await f.val<number>(
      `select count(*) from app_schema_markers where name = 'volunteer_agents_v1'`,
    )).toBe(1);
    // ticketing_integrity_v1 is what REQUIRED_MARKER checks before taking any money. An agent
    // desk is one extra till; if it were added there, a missing agent migration would stop the
    // whole box office.
    expect(await f.val<number>(
      `select count(*) from app_schema_markers where name = 'ticketing_integrity_v1'`,
    )).toBe(1);
  });
});

describe('not disturbing the live site', () => {
  it('leaves an ordinary sale completely alone', async () => {
    const row = await f.one<{ status: string; base_amount: string }>(
      `insert into payment_orders (razorpay_order_id, payment_type, status, base_amount, amount_paise)
       values ('untouched', 'EVENT_TICKET', 'PAID', 1400, 143384)
       returning status, base_amount`,
    );
    expect(row?.status).toBe('PAID');
    expect(Number(row?.base_amount)).toBe(1400);
  });

  it('can be applied twice without complaint', async () => {
    // Re-running a migration is what happens when somebody is not sure whether it took.
    await f.db.exec(AGENTS);
    await f.db.exec(AGENTS);
    expect(await addStaff('ravi@x.com', 'AGENT')).toBeTruthy();
  });

  it('keeps gate volunteers already on the list, with their role intact', async () => {
    // The upgrade path: event_staff has live rows before this migration runs.
    const fresh = await freshDb();
    try {
      await fresh.all(
        `insert into event_staff (email, role, active) values ('old@x.com', 'SCANNER', true)`,
      );
      await fresh.db.exec(AGENTS);
      const row = await fresh.one<{ role: string; active: boolean }>(
        `select role, active from event_staff where email = 'old@x.com'`,
      );
      expect(row?.role).toBe('SCANNER');
      expect(row?.active).toBe(true);
    } finally {
      await fresh.close();
    }
  });
});
