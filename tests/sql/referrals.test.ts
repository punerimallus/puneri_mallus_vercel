// The referrals migration, run against a real PostgreSQL.
//
// Every guarantee this feature leans on is a database constraint, so every one of them is
// tested here rather than reviewed by eye: a business cannot be paid twice for the same ticket,
// a fat-fingered 90% cannot be stored, a switched-off business earns nothing, and deleting a
// deal cannot quietly erase the sales made through it.
//
// The one that matters most on a live site is the LAST test: adding these columns to
// payment_orders must not disturb a sale already in flight.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freshDb, type Fixture } from './pg';

const MIGRATIONS = join(import.meta.dirname ?? __dirname, '..', '..', 'supabase', 'migrations');
const REFERRALS = readFileSync(join(MIGRATIONS, '20261207_referrals.sql'), 'utf8');

let f: Fixture;

beforeEach(async () => {
  f = await freshDb();
  await f.db.exec(REFERRALS);
});

afterEach(async () => {
  await f.close();
});

const partner = async (name = 'Cafe Mocha', active = true) =>
  f.val<string>(
    'insert into referral_partners (business_name, active) values ($1, $2) returning id',
    [name, active],
  );

const link = async (
  partnerId: string,
  opts: { code?: string; eventId?: string; percent?: number; active?: boolean } = {},
) =>
  f.val<string>(
    `insert into referral_links (partner_id, code, event_id, commission_percent, active)
     values ($1, $2, $3, $4, $5) returning id`,
    [partnerId, opts.code ?? 'JOBKUR-MOCHA', opts.eventId ?? 'ev1', opts.percent ?? 10, opts.active ?? true],
  );

const order = async (over: { id?: string; linkId?: string | null; status?: string; percent?: number; base?: number } = {}) => {
  const id = over.id ?? `order_${Math.random().toString(36).slice(2, 10)}`;
  await f.db.query(
    `insert into payment_orders
       (razorpay_order_id, payment_type, status, base_amount, amount_paise,
        referral_link_id, referral_code, referral_percent, referral_base)
     values ($1, 'EVENT_TICKET', $2, 1400, 143384, $3, 'JOBKUR-MOCHA', $4, $5)`,
    [id, over.status ?? 'FULFILLED', over.linkId ?? null, over.percent ?? 10, over.base ?? 1700],
  );
  return id;
};

describe('applying the migration', () => {
  it('is safe to run twice', async () => {
    // The real deploy may well run it again. A second run must be a no-op, not an error.
    await f.db.exec(REFERRALS);
    expect(await f.val<number>('select count(*) from referral_partners')).toBe(0);
  });

  it('records its marker without touching the one that gates ticket sales', async () => {
    expect(await f.val<number>(`select count(*) from app_schema_markers where name = 'referrals_v1'`)).toBe(1);
    // checkSchema() refuses to take money unless this exact row is present. If the referrals
    // migration had disturbed it, every ticket sale on the site would stop.
    expect(
      await f.val<number>(`select count(*) from app_schema_markers where name = 'ticketing_integrity_v1'`),
    ).toBe(1);
  });

  it('turns row level security on for every new table', async () => {
    const rows = await f.all<{ relname: string; relrowsecurity: boolean }>(
      `select relname, relrowsecurity from pg_class
        where relnamespace = 'public'::regnamespace and relname like 'referral%' and relkind = 'r'
        order by relname`,
    );
    expect(rows.map((r) => r.relname)).toEqual([
      'referral_claims', 'referral_links', 'referral_partners', 'referral_payout_items', 'referral_payouts',
    ]);
    // The anon key ships in the browser bundle. Without RLS, anyone could set their own
    // commission to 50%, read every partner's bank details, or bind their own account to
    // whichever deal pays most.
    expect(rows.every((r) => r.relrowsecurity)).toBe(true);
  });
});

describe('what the database refuses to store', () => {
  it('refuses a commission above the cap, so a typed 90 never reaches a payout', async () => {
    const p = await partner();
    const msg = await f.fails(
      `insert into referral_links (partner_id, code, event_id, commission_percent)
       values ($1, 'BIG', 'ev1', 90)`,
      [p],
    );
    expect(msg).toMatch(/commission_percent/);
  });

  it('refuses a zero or negative commission', async () => {
    const p = await partner();
    expect(await f.fails(
      `insert into referral_links (partner_id, code, event_id, commission_percent) values ($1, 'ZERO', 'ev1', 0)`, [p],
    )).toMatch(/commission_percent/);
    expect(await f.fails(
      `insert into referral_links (partner_id, code, event_id, commission_percent) values ($1, 'NEG', 'ev1', -5)`, [p],
    )).toMatch(/commission_percent/);
  });

  it('refuses a lower-case code, which would never match a lookup', async () => {
    const p = await partner();
    expect(await f.fails(
      `insert into referral_links (partner_id, code, event_id, commission_percent) values ($1, 'mocha', 'ev1', 10)`, [p],
    )).toMatch(/code/);
  });

  it('refuses a code with characters that would not survive a URL', async () => {
    const p = await partner();
    for (const bad of ['AB', 'A B', 'A@B', '-ABC', '']) {
      expect(await f.fails(
        `insert into referral_links (partner_id, code, event_id, commission_percent) values ($1, $2, 'ev1', 10)`,
        [p, bad],
      ), bad).toMatch(/code/);
    }
  });

  it('refuses a QR with no event: a code that earned on every future show is how you overpay', async () => {
    const p = await partner();
    expect(await f.fails(
      `insert into referral_links (partner_id, code, event_id, commission_percent) values ($1, 'NOEV', null, 10)`, [p],
    )).toMatch(/event_id/);
  });

  it('refuses the same code twice, even across two businesses', async () => {
    const a = await partner('Cafe Mocha');
    const b = await partner('Salon Nine');
    await link(a, { code: 'SHARED' });
    expect(await f.fails(
      `insert into referral_links (partner_id, code, event_id, commission_percent) values ($1, 'SHARED', 'ev2', 10)`, [b],
    )).toMatch(/code/);
  });

  it('refuses a second QR for the same business and event', async () => {
    const p = await partner();
    await link(p, { code: 'FIRST', eventId: 'ev1' });
    const msg = await f.fails(
      `insert into referral_links (partner_id, code, event_id, commission_percent) values ($1, 'SECOND', 'ev1', 10)`, [p],
    );
    // Two rows would split one business's earnings across two payout lines for no reason.
    expect(msg).toMatch(/referral_links_partner_event_unique/);
  });

  it('allows the same business a QR on a different event, at a different rate', async () => {
    const p = await partner();
    await link(p, { code: 'EV-ONE', eventId: 'ev1', percent: 10 });
    await link(p, { code: 'EV-TWO', eventId: 'ev2', percent: 20 });
    expect(await f.val<number>('select count(*) from referral_links where partner_id = $1', [p])).toBe(2);
  });
});

describe('counting a scan', () => {
  it('increments the count and hands back everything /r/<code> needs', async () => {
    const p = await partner();
    const l = await link(p, { code: 'JOBKUR-MOCHA', eventId: 'ev99', percent: 12.5 });

    const row = await f.one<{
      link_id: string; partner_id: string; business_name: string;
      event_id: string; commission_percent: string; code: string;
    }>(`select * from record_referral_scan('JOBKUR-MOCHA')`);

    expect(row?.link_id).toBe(l);
    expect(row?.business_name).toBe('Cafe Mocha');
    expect(row?.event_id).toBe('ev99');
    expect(Number(row?.commission_percent)).toBe(12.5);
    expect(await f.val<number>('select scans from referral_links where id = $1', [l])).toBe(1);
  });

  it('is case and whitespace forgiving, because these get read off posters', async () => {
    const p = await partner();
    const l = await link(p, { code: 'MOCHA1' });
    await f.db.query(`select * from record_referral_scan('  mocha1 ')`);
    expect(await f.val<number>('select scans from referral_links where id = $1', [l])).toBe(1);
  });

  it('counts every scan, not just the first', async () => {
    const p = await partner();
    const l = await link(p, { code: 'MOCHA1' });
    for (let i = 0; i < 5; i += 1) await f.db.query(`select * from record_referral_scan('MOCHA1')`);
    expect(await f.val<number>('select scans from referral_links where id = $1', [l])).toBe(5);
    expect(await f.val<string>('select last_scan_at is not null::text from referral_links where id = $1', [l])).toBeTruthy();
  });

  it('returns nothing for an unknown code rather than raising', async () => {
    // A QR outlives the deal that paid for it. Somebody scanning last season's sticker should
    // land on the events page, not on an error.
    expect(await f.all(`select * from record_referral_scan('NOSUCHCODE')`)).toHaveLength(0);
  });

  it('returns nothing for a switched-off QR', async () => {
    const p = await partner();
    const l = await link(p, { code: 'OFF1', active: false });
    expect(await f.all(`select * from record_referral_scan('OFF1')`)).toHaveLength(0);
    // And does not count the scan either.
    expect(await f.val<number>('select scans from referral_links where id = $1', [l])).toBe(0);
  });

  it('returns nothing when the BUSINESS is switched off, however live its QR is', async () => {
    // One switch pauses every QR a business has, which is what you want when a deal ends.
    const p = await partner('Cafe Mocha', false);
    await link(p, { code: 'LIVE1', active: true });
    expect(await f.all(`select * from record_referral_scan('LIVE1')`)).toHaveLength(0);
  });
});

describe('resolving a code at checkout', () => {
  const resolve = (code: string, eventId: string) =>
    f.all<{ link_id: string; partner_id: string; code: string; commission_percent: string }>(
      'select * from resolve_referral_link($1, $2)', [code, eventId],
    );

  it('returns the deal and its rate for the right event', async () => {
    const p = await partner();
    const l = await link(p, { code: 'MOCHA1', eventId: 'ev1', percent: 5 });
    const rows = await resolve('MOCHA1', 'ev1');
    expect(rows).toHaveLength(1);
    expect(rows[0].link_id).toBe(l);
    expect(Number(rows[0].commission_percent)).toBe(5);
  });

  it('refuses to earn on a DIFFERENT event than the QR was agreed for', async () => {
    // The cookie outlives the visit. A QR for a ₹300 show must not quietly earn 5% on a
    // ₹5,000 show the business never promoted.
    const p = await partner();
    await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    expect(await resolve('MOCHA1', 'ev2')).toHaveLength(0);
  });

  it('earns nothing once the QR is switched off', async () => {
    const p = await partner();
    await link(p, { code: 'MOCHA1', eventId: 'ev1', active: false });
    expect(await resolve('MOCHA1', 'ev1')).toHaveLength(0);
  });

  it('earns nothing once the BUSINESS is switched off', async () => {
    const p = await partner('Cafe Mocha', false);
    await link(p, { code: 'MOCHA1', eventId: 'ev1', active: true });
    expect(await resolve('MOCHA1', 'ev1')).toHaveLength(0);
  });

  it('is case and whitespace forgiving, like the scan path', async () => {
    const p = await partner();
    await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    expect(await resolve('  mocha1 ', 'ev1')).toHaveLength(1);
  });

  it('returns nothing for an unknown code', async () => {
    expect(await resolve('NOSUCHCODE', 'ev1')).toHaveLength(0);
  });

  it('needs no foreign-key relationship inference to work', async () => {
    // The whole reason this is a function: it joins in SQL, so it cannot be defeated by a stale
    // PostgREST schema cache the way an embedded-resource query can.
    const p = await partner();
    await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    const rows = await resolve('MOCHA1', 'ev1');
    expect(rows[0].partner_id).toBe(p);
  });
});

describe('binding a scan to an account', () => {
  const user = async () =>
    f.val<string>(
      'insert into profiles (id, email) values (gen_random_uuid(), $1) returning id',
      [`buyer-${Math.random().toString(36).slice(2)}@example.com`],
    );

  const claim = (userId: string, code: string, eventId: string) =>
    f.val<string | null>('select claim_referral($1, $2, $3)', [userId, code, eventId]);

  const resolveClaim = (userId: string, eventId: string, maxAge = 30 * 24 * 60 * 60) =>
    f.all<{ link_id: string; code: string; commission_percent: string; claimed_at: string }>(
      'select * from resolve_referral_claim($1, $2, $3)', [userId, eventId, maxAge],
    );

  it('records the claim and reads it straight back', async () => {
    const p = await partner();
    const l = await link(p, { code: 'MOCHA1', eventId: 'ev1', percent: 5 });
    const u = await user();

    expect(await claim(u, 'MOCHA1', 'ev1')).toBe(l);
    const rows = await resolveClaim(u, 'ev1');
    expect(rows).toHaveLength(1);
    expect(rows[0].link_id).toBe(l);
    expect(Number(rows[0].commission_percent)).toBe(5);
  });

  it('is what makes a different device work: no cookie needed to find it again', async () => {
    // The whole point. The laptop has never seen this QR, but the account has.
    const p = await partner();
    const l = await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    const u = await user();
    await claim(u, 'MOCHA1', 'ev1');
    expect((await resolveClaim(u, 'ev1'))[0].link_id).toBe(l);
  });

  it('lets the last scan win, replacing an earlier business', async () => {
    const a = await partner('Cafe Mocha');
    const b = await partner('Salon Nine');
    await link(a, { code: 'MOCHA1', eventId: 'ev1' });
    const second = await link(b, { code: 'SALON1', eventId: 'ev1' });
    const u = await user();

    await claim(u, 'MOCHA1', 'ev1');
    await claim(u, 'SALON1', 'ev1');

    const rows = await resolveClaim(u, 'ev1');
    expect(rows).toHaveLength(1);           // not two competing claims
    expect(rows[0].link_id).toBe(second);   // the one in front of them when they decided
  });

  it('keeps one claim per event, so two shows do not fight', async () => {
    const a = await partner('Cafe Mocha');
    const b = await partner('Salon Nine');
    await link(a, { code: 'MOCHA1', eventId: 'ev1' });
    await link(b, { code: 'SALON2', eventId: 'ev2' });
    const u = await user();

    await claim(u, 'MOCHA1', 'ev1');
    await claim(u, 'SALON2', 'ev2');

    expect((await resolveClaim(u, 'ev1'))[0].code).toBe('MOCHA1');
    expect((await resolveClaim(u, 'ev2'))[0].code).toBe('SALON2');
  });

  it('claims nothing for a dead code, so a stale sticker cannot bind an account', async () => {
    const p = await partner();
    await link(p, { code: 'OFF1', eventId: 'ev1', active: false });
    const u = await user();
    expect(await claim(u, 'OFF1', 'ev1')).toBeNull();
    expect(await resolveClaim(u, 'ev1')).toHaveLength(0);
  });

  it('claims nothing for the wrong event', async () => {
    const p = await partner();
    await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    const u = await user();
    expect(await claim(u, 'MOCHA1', 'ev2')).toBeNull();
  });

  it('claims nothing without a user', async () => {
    const p = await partner();
    await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    expect(await claim(null as unknown as string, 'MOCHA1', 'ev1')).toBeNull();
  });

  it('stops honouring a claim once the QR is switched off', async () => {
    // Re-checked on read, not trusted from the claim row: a deal that ended last week must not
    // keep earning because somebody scanned it before it did.
    const p = await partner();
    const l = await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    const u = await user();
    await claim(u, 'MOCHA1', 'ev1');

    await f.db.query('update referral_links set active = false where id = $1', [l]);
    expect(await resolveClaim(u, 'ev1')).toHaveLength(0);
  });

  it('stops honouring a claim once the BUSINESS is switched off', async () => {
    const p = await partner();
    await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    const u = await user();
    await claim(u, 'MOCHA1', 'ev1');

    await f.db.query('update referral_partners set active = false where id = $1', [p]);
    expect(await resolveClaim(u, 'ev1')).toHaveLength(0);
  });

  it('expires a claim, so a scan cannot earn for ever', async () => {
    const p = await partner();
    await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    const u = await user();
    await claim(u, 'MOCHA1', 'ev1');

    // Age the claim by 31 days and ask with a 30-day window.
    await f.db.query(`update referral_claims set claimed_at = now() - interval '31 days' where user_id = $1`, [u]);
    expect(await resolveClaim(u, 'ev1', 30 * 24 * 60 * 60)).toHaveLength(0);
    // Still there inside a wider window, which proves it was the age test and not the row.
    expect(await resolveClaim(u, 'ev1', 60 * 24 * 60 * 60)).toHaveLength(1);
  });

  it('is removed with the QR rather than left dangling', async () => {
    const p = await partner();
    const l = await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    const u = await user();
    await claim(u, 'MOCHA1', 'ev1');

    await f.db.query('delete from referral_links where id = $1', [l]);
    expect(await f.val<number>('select count(*) from referral_claims')).toBe(0);
  });
});

describe('the sale remembers its referral', () => {
  it('stamps the rate and the base onto the order', async () => {
    const p = await partner();
    const l = await link(p);
    const id = await order({ linkId: l, percent: 10, base: 1700 });

    const row = await f.one<{ referral_percent: string; referral_base: string; referral_code: string }>(
      'select referral_percent, referral_base, referral_code from payment_orders where razorpay_order_id = $1',
      [id],
    );
    expect(Number(row?.referral_percent)).toBe(10);
    expect(Number(row?.referral_base)).toBe(1700);
    expect(row?.referral_code).toBe('JOBKUR-MOCHA');
  });

  it('keeps the snapshot when the deal is later re-rated', async () => {
    // THE point of storing the percentage on the order. Raising a rate next month must not
    // change what we already owe for a ticket sold today.
    const p = await partner();
    const l = await link(p, { percent: 10 });
    const id = await order({ linkId: l, percent: 10, base: 1700 });

    await f.db.query('update referral_links set commission_percent = 25 where id = $1', [l]);

    expect(Number(await f.val('select referral_percent from payment_orders where razorpay_order_id = $1', [id]))).toBe(10);
    expect(Number(await f.val('select commission_percent from referral_links where id = $1', [l]))).toBe(25);
  });

  it('survives the QR being deleted, keeping the code for the report', async () => {
    const p = await partner();
    const l = await link(p);
    const id = await order({ linkId: l });

    await f.db.query('delete from referral_links where id = $1', [l]);

    const row = await f.one<{ referral_link_id: string | null; referral_code: string; status: string }>(
      'select referral_link_id, referral_code, status from payment_orders where razorpay_order_id = $1', [id],
    );
    // The sale itself must not vanish with the configuration.
    expect(row?.status).toBe('FULFILLED');
    expect(row?.referral_link_id).toBeNull();
    expect(row?.referral_code).toBe('JOBKUR-MOCHA');
  });

  it('survives the whole business being deleted', async () => {
    const p = await partner();
    const l = await link(p);
    const id = await order({ linkId: l });
    await f.db.query('delete from referral_partners where id = $1', [p]);
    expect(await f.val<string>('select status from payment_orders where razorpay_order_id = $1', [id])).toBe('FULFILLED');
  });
});

describe('paying a business', () => {
  it('cannot settle the same sale twice', async () => {
    // The constraint that makes double-paying impossible rather than merely unlikely.
    const p = await partner();
    const l = await link(p);
    const id = await order({ linkId: l });

    const payout1 = await f.val<string>(
      'insert into referral_payouts (partner_id, amount) values ($1, 170) returning id', [p],
    );
    await f.db.query(
      'insert into referral_payout_items (payout_id, razorpay_order_id, commission) values ($1, $2, 170)',
      [payout1, id],
    );

    const payout2 = await f.val<string>(
      'insert into referral_payouts (partner_id, amount) values ($1, 170) returning id', [p],
    );
    const msg = await f.fails(
      'insert into referral_payout_items (payout_id, razorpay_order_id, commission) values ($1, $2, 170)',
      [payout2, id],
    );
    expect(msg).toMatch(/referral_payout_items_pkey|duplicate key/i);
  });

  it('refuses a negative payout', async () => {
    const p = await partner();
    expect(await f.fails('insert into referral_payouts (partner_id, amount) values ($1, -100)', [p]))
      .toMatch(/amount/);
  });

  it('forgets the settlement lines when a payout is deleted, freeing the sales again', async () => {
    const p = await partner();
    const l = await link(p);
    const id = await order({ linkId: l });
    const payout = await f.val<string>('insert into referral_payouts (partner_id, amount) values ($1, 170) returning id', [p]);
    await f.db.query('insert into referral_payout_items (payout_id, razorpay_order_id, commission) values ($1, $2, 170)', [payout, id]);

    await f.db.query('delete from referral_payouts where id = $1', [payout]);

    expect(await f.val<number>('select count(*) from referral_payout_items')).toBe(0);
    // So an admin who logged a payout by mistake can delete it and settle properly.
    expect(await f.val<string>('select status from payment_orders where razorpay_order_id = $1', [id])).toBe('FULFILLED');
  });
});

describe('not disturbing the live site', () => {
  it('leaves an ordinary sale with no referral entirely alone', async () => {
    // Inserted the way the live code inserts a sale that arrived with no referral cookie:
    // naming none of the four new columns at all. All four must come back null — a default of
    // any kind here would silently attribute every ordinary sale on the site.
    await f.db.query(
      `insert into payment_orders (razorpay_order_id, payment_type, status, base_amount, amount_paise)
       values ('ordinary', 'EVENT_TICKET', 'FULFILLED', 1400, 143384)`,
    );
    const row = await f.one<{
      referral_link_id: null; referral_code: null; referral_percent: null; referral_base: null; status: string;
    }>(
      `select referral_link_id, referral_code, referral_percent, referral_base, status
         from payment_orders where razorpay_order_id = 'ordinary'`,
    );
    expect(row?.referral_link_id).toBeNull();
    expect(row?.referral_code).toBeNull();
    expect(row?.referral_percent).toBeNull();
    expect(row?.referral_base).toBeNull();
    expect(row?.status).toBe('FULFILLED');
  });

  it('accepts an insert that names none of the new columns', async () => {
    // Exactly what the deployed code does today, and what it will keep doing for every sale
    // that arrives without a referral cookie. The new columns must all be nullable.
    await f.db.query(
      `insert into payment_orders (razorpay_order_id, payment_type, status, base_amount, amount_paise)
       values ('plain_order', 'EVENT_TICKET', 'CREATED', 500, 51200)`,
    );
    expect(await f.val<number>(`select count(*) from payment_orders where razorpay_order_id = 'plain_order'`)).toBe(1);
  });

  it('can be applied while orders already exist, without rewriting them', async () => {
    // The migration runs against a table that is actively taking money. Re-applying it here on
    // top of existing rows is the closest this harness gets to that, and it must not fail.
    await order({ linkId: null, id: 'pre_existing' });
    await f.db.exec(REFERRALS);
    expect(await f.val<string>(`select status from payment_orders where razorpay_order_id = 'pre_existing'`)).toBe('FULFILLED');
  });
});

describe('telling the buyer who referred them', () => {
  // The badge on the booking page reads the SAME rows the commission is stamped from. These
  // tests are what hold that promise: if business_name ever stopped travelling with the rate,
  // the page could thank one shop while the payout report paid another.
  const user = async () =>
    f.val<string>(
      'insert into profiles (id, email) values (gen_random_uuid(), $1) returning id',
      [`buyer-${Math.random().toString(36).slice(2)}@example.com`],
    );

  const claim = (userId: string, code: string, eventId: string) =>
    f.val<string | null>('select claim_referral($1, $2, $3)', [userId, code, eventId]);

  const resolveClaim = (userId: string, eventId: string, maxAge = 30 * 24 * 60 * 60) =>
    f.all<{ link_id: string; business_name: string; commission_percent: string; acknowledged_at: string | null }>(
      'select * from resolve_referral_claim($1, $2, $3)', [userId, eventId, maxAge],
    );

  // Exactly what acknowledgeAttribution() does from the server: one nullable column on the
  // caller's own row, touching neither the link nor the rate.
  const ack = (userId: string, eventId: string) =>
    f.all(
      'update referral_claims set acknowledged_at = now() where user_id = $1 and event_id = $2',
      [userId, eventId],
    );

  it('carries the business name alongside the rate, from the cookie path', async () => {
    const p = await partner('Mocha House');
    await link(p, { code: 'MOCHA1', eventId: 'ev1', percent: 5 });
    const rows = await f.all<{ business_name: string; commission_percent: string }>(
      'select * from resolve_referral_link($1, $2)', ['MOCHA1', 'ev1'],
    );
    expect(rows[0].business_name).toBe('Mocha House');
    expect(Number(rows[0].commission_percent)).toBe(5);
  });

  it('carries the business name alongside the rate, from the account path', async () => {
    const p = await partner('Mocha House');
    await link(p, { code: 'MOCHA1', eventId: 'ev1', percent: 5 });
    const u = await user();
    await claim(u, 'MOCHA1', 'ev1');

    const rows = await resolveClaim(u, 'ev1');
    expect(rows[0].business_name).toBe('Mocha House');
    expect(Number(rows[0].commission_percent)).toBe(5);
  });

  it('has not greeted anybody until it has', async () => {
    const p = await partner('Mocha House');
    await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    const u = await user();
    await claim(u, 'MOCHA1', 'ev1');

    expect((await resolveClaim(u, 'ev1'))[0].acknowledged_at).toBeNull();
    await ack(u, 'ev1');
    expect((await resolveClaim(u, 'ev1'))[0].acknowledged_at).not.toBeNull();
  });

  it('does not re-greet somebody who scans the SAME QR again', async () => {
    // A second scan of the same poster is not news. Re-greeting on every scan would make the
    // welcome feel like a popup ad on a page somebody is trying to buy a ticket on.
    const p = await partner('Mocha House');
    await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    const u = await user();
    await claim(u, 'MOCHA1', 'ev1');
    await ack(u, 'ev1');

    await claim(u, 'MOCHA1', 'ev1');
    expect((await resolveClaim(u, 'ev1'))[0].acknowledged_at).not.toBeNull();
  });

  it('DOES greet again when a different business takes over the credit', async () => {
    // Last scan wins, so this person is now earning for Chai Point. A greeting still naming
    // Mocha House would be telling them something untrue about who gets paid.
    const mocha = await partner('Mocha House');
    const chai = await partner('Chai Point');
    await link(mocha, { code: 'MOCHA1', eventId: 'ev1' });
    const chaiLink = await link(chai, { code: 'CHAI1', eventId: 'ev1' });
    const u = await user();

    await claim(u, 'MOCHA1', 'ev1');
    await ack(u, 'ev1');
    await claim(u, 'CHAI1', 'ev1');

    const rows = await resolveClaim(u, 'ev1');
    expect(rows[0].link_id).toBe(chaiLink);
    expect(rows[0].business_name).toBe('Chai Point');
    expect(rows[0].acknowledged_at).toBeNull();
  });

  it('keeps the greeting per event, not per person', async () => {
    const p = await partner('Mocha House');
    await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    await link(p, { code: 'MOCHA2', eventId: 'ev2' });
    const u = await user();
    await claim(u, 'MOCHA1', 'ev1');
    await claim(u, 'MOCHA2', 'ev2');
    await ack(u, 'ev1');

    expect((await resolveClaim(u, 'ev1'))[0].acknowledged_at).not.toBeNull();
    expect((await resolveClaim(u, 'ev2'))[0].acknowledged_at).toBeNull();
  });
});

describe('the middle of the funnel', () => {
  const user = async () =>
    f.val<string>(
      'insert into profiles (id, email) values (gen_random_uuid(), $1) returning id',
      [`buyer-${Math.random().toString(36).slice(2)}@example.com`],
    );

  const counts = () =>
    f.all<{ link_id: string; claims: number }>('select * from referral_claim_counts()');

  it('counts how many people a QR actually signed in', async () => {
    const p = await partner();
    const l = await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    for (let i = 0; i < 3; i += 1) {
      const u = await user();
      await f.val('select claim_referral($1, $2, $3)', [u, 'MOCHA1', 'ev1']);
    }

    const rows = await counts();
    expect(rows).toHaveLength(1);
    expect(rows[0].link_id).toBe(l);
    expect(Number(rows[0].claims)).toBe(3);
  });

  it('counts one person once, however often they re-scan', async () => {
    // The claim is keyed on (user, event), so a re-scan replaces rather than adds. Counting
    // scans twice would make the funnel look healthier than it is.
    const p = await partner();
    await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    const u = await user();
    await f.val('select claim_referral($1, $2, $3)', [u, 'MOCHA1', 'ev1']);
    await f.val('select claim_referral($1, $2, $3)', [u, 'MOCHA1', 'ev1']);

    expect(Number((await counts())[0].claims)).toBe(1);
  });

  it('says nothing at all about a QR nobody has signed in through', async () => {
    // Scanned forty times, nobody logged in. The report seeds its rows from the links, so an
    // absent entry has to read zero there rather than hiding the deal.
    const p = await partner();
    await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    expect(await counts()).toHaveLength(0);
  });

  it('keeps each QR separate', async () => {
    const p = await partner();
    const a = await link(p, { code: 'MOCHA1', eventId: 'ev1' });
    const b = await link(p, { code: 'MOCHA2', eventId: 'ev2' });
    const u1 = await user();
    const u2 = await user();
    await f.val('select claim_referral($1, $2, $3)', [u1, 'MOCHA1', 'ev1']);
    await f.val('select claim_referral($1, $2, $3)', [u2, 'MOCHA1', 'ev1']);
    await f.val('select claim_referral($1, $2, $3)', [u1, 'MOCHA2', 'ev2']);

    const rows = await counts();
    const byLink = new Map(rows.map((r) => [r.link_id, Number(r.claims)]));
    expect(byLink.get(a)).toBe(2);
    expect(byLink.get(b)).toBe(1);
  });
});
