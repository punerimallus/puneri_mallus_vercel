// Personal coupons, executed for real against an in-process PostgreSQL.
//
// The claim this file has to stand up: a coupon bound to one phone number is spendable by that
// number and by nobody else, whatever the caller does. That is a security property, so it is
// tested where it is enforced — inside claim_coupon, under the same row lock as the usage cap —
// rather than reasoned about from the application side.
//
// The second claim is quieter and matters just as much: an UNBOUND coupon must behave exactly
// as it did before this migration existed. Most of the codes in circulation are unbound, and a
// migration that tightened them by accident would break a live sale.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freshDb, seedCategory, seedUser, type Fixture } from './pg';

const MIGRATIONS = join(import.meta.dirname ?? __dirname, '..', '..', 'supabase', 'migrations');
const couponSql = () => readFileSync(join(MIGRATIONS, '20261114_coupons.sql'), 'utf8');
const bindingSql = () => readFileSync(join(MIGRATIONS, '20261218_coupon_phone_binding.sql'), 'utf8');

const MINE = '9890122274';
const THEIRS = '8669865623';

let f: Fixture;

beforeEach(async () => {
  f = await freshDb();
  await f.db.exec(couponSql());
  await f.db.exec(bindingSql());
});

afterEach(async () => {
  await f.close();
});

/** A coupon, with sensible defaults for whatever the test is not about. */
const makeCoupon = async (over: Record<string, unknown> = {}): Promise<string> =>
  f.val<string>(
    `insert into coupons (code, event_id, kind, discount_type, discount_value,
                          max_uses, per_account_uses, active, expires_at, phone_number)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [
      over.code ?? 'FORPRIYA',
      over.event_id ?? null,
      over.kind ?? 'DISCOUNT',
      over.discount_type ?? 'PERCENT',
      over.discount_value ?? 20,
      over.max_uses ?? null,
      over.per_account_uses ?? 1,
      over.active ?? true,
      over.expires_at ?? null,
      over.phone_number ?? null,
    ],
  );

/** Claim through the six-argument form, which is what the application now calls. */
const claim = (code: string, resId: string, phone: string | null, userId: string | null = null) =>
  f.val(`select claim_coupon($1,$2,$3,$4,null,$5) as c`, [code, resId, userId, 'evt_test', phone]);

const claimFails = (code: string, resId: string, phone: string | null, userId: string | null = null) =>
  f.fails(`select claim_coupon($1,$2,$3,$4,null,$5)`, [code, resId, userId, 'evt_test', phone]);

const usesOf = (id: string) => f.val<number>('select uses from coupons where id = $1', [id]);

// ==========================================================================================
describe('the migration', () => {
  it('applies and leaves its marker', async () => {
    expect(await f.val<number>(
      `select count(*) from app_schema_markers where name = 'coupon_phone_binding_v1'`,
    )).toBe(1);
  });

  it('can be run again without complaint, and does not duplicate its constraint', async () => {
    await f.db.exec(bindingSql());
    await f.db.exec(bindingSql());
    expect(await f.val<number>(
      `select count(*) from pg_constraint where conname = 'coupons_phone_shape'`,
    )).toBe(1);
  });

  it('leaves exactly ONE claim_coupon behind', async () => {
    // Two of them — the old five-argument form beside the new six — is an ambiguous call for
    // PostgREST, and the failure mode is every checkout carrying a coupon erroring at once.
    expect(await f.val<number>(`select count(*) from pg_proc where proname = 'claim_coupon'`)).toBe(1);
  });

  it('binds nothing that already existed', async () => {
    expect(await f.val<number>(`select count(*) from coupons where phone_number is not null`)).toBe(0);
  });
});

describe('what the database refuses to store', () => {
  it('refuses a number that is not an Indian mobile', async () => {
    for (const bad of ['123', '1234567890', '5890122274', '98901222741', '+919890122274', 'nine']) {
      expect(await f.fails(
        `insert into coupons (code, kind, discount_type, discount_value, phone_number)
         values ('BAD','DISCOUNT','PERCENT',10,$1)`, [bad],
      )).toMatch(/coupons_phone_shape/);
    }
  });

  it('accepts every Indian mobile prefix', async () => {
    for (const first of ['6', '7', '8', '9']) {
      const id = await makeCoupon({ code: `OK${first}`, phone_number: `${first}890122274` });
      expect(await f.val<string>('select phone_number from coupons where id = $1', [id]))
        .toBe(`${first}890122274`);
    }
  });

  it('lets ONE person hold several personal coupons', async () => {
    // A goodwill code and a sponsor code are different offers to the same guest. A unique index
    // here would refuse the second with a message about a database constraint.
    await makeCoupon({ code: 'GOODWILL', phone_number: MINE });
    await makeCoupon({ code: 'SPONSOR', phone_number: MINE });
    expect(await f.val<number>('select count(*) from coupons where phone_number = $1', [MINE])).toBe(2);
  });
});

describe('an unbound coupon is untouched', () => {
  it('is claimable by somebody signed in with a phone', async () => {
    const id = await makeCoupon({ code: 'WELCOME10' });
    await claim('WELCOME10', 'res-1', MINE);
    expect(await usesOf(id)).toBe(1);
  });

  it('is claimable by somebody with NO phone at all', async () => {
    // An account that signed in with a real address. It must keep working on ordinary codes:
    // every admin and every pre-phone-login membership account is one of these.
    const id = await makeCoupon({ code: 'WELCOME10' });
    await claim('WELCOME10', 'res-1', null);
    expect(await usesOf(id)).toBe(1);
  });

  it('still refuses everything it refused before', async () => {
    await makeCoupon({ code: 'OFF', active: false });
    expect(await claimFails('OFF', 'res-1', MINE)).toMatch(/COUPON_INACTIVE/);

    await makeCoupon({ code: 'OLD', expires_at: new Date(Date.now() - 60_000).toISOString() });
    expect(await claimFails('OLD', 'res-2', MINE)).toMatch(/COUPON_EXPIRED/);

    await makeCoupon({ code: 'ELSEWHERE', event_id: 'evt_other' });
    expect(await claimFails('ELSEWHERE', 'res-3', MINE)).toMatch(/COUPON_WRONG_EVENT/);

    expect(await claimFails('NOSUCH', 'res-4', MINE)).toMatch(/COUPON_UNKNOWN/);
  });

  it('still counts its uses under the cap', async () => {
    const id = await makeCoupon({ code: 'TWICE', max_uses: 2 });
    await claim('TWICE', 'res-1', MINE);
    await claim('TWICE', 'res-2', THEIRS);
    expect(await claimFails('TWICE', 'res-3', MINE)).toMatch(/COUPON_EXHAUSTED/);
    expect(await usesOf(id)).toBe(2);
  });
});

describe('a personal coupon', () => {
  it('is claimable by the number it was issued to', async () => {
    const id = await makeCoupon({ code: 'FORPRIYA', phone_number: MINE });
    await claim('FORPRIYA', 'res-1', MINE);
    expect(await usesOf(id)).toBe(1);
  });

  it('is refused for every other number, and spends nothing', async () => {
    const id = await makeCoupon({ code: 'FORPRIYA', phone_number: MINE });
    expect(await claimFails('FORPRIYA', 'res-1', THEIRS)).toMatch(/COUPON_NOT_YOURS/);
    // The use must not be burned by the refusal, or a stranger typing it twice would spend a
    // one-time coupon its owner has not even seen yet.
    expect(await usesOf(id)).toBe(0);
    expect(await f.val<number>('select count(*) from coupon_redemptions')).toBe(0);
  });

  it('is refused for an account with no phone credential at all', async () => {
    // Null must not slip through on null-comparison. An email credential proves nothing about
    // which phone its owner holds, so it cannot satisfy a binding.
    await makeCoupon({ code: 'FORPRIYA', phone_number: MINE });
    expect(await claimFails('FORPRIYA', 'res-1', null)).toMatch(/COUPON_NOT_YOURS/);
  });

  it('is refused for an empty string, which is how a careless caller spells "none"', async () => {
    await makeCoupon({ code: 'FORPRIYA', phone_number: MINE });
    expect(await claimFails('FORPRIYA', 'res-1', '')).toMatch(/COUPON_NOT_YOURS/);
  });

  it('matches however the number is punctuated on the way in', async () => {
    // The application normalises first, but the database must not depend on that being the only
    // caller it ever has.
    const id = await makeCoupon({ code: 'FORPRIYA', phone_number: MINE });
    await claim('FORPRIYA', 'res-1', '+91 98901 22274');
    expect(await usesOf(id)).toBe(1);
  });

  it('tells a stranger it is not theirs BEFORE it tells them it is used up', async () => {
    // Order matters. "Fully used up" confirms to somebody who guessed a code that the code is
    // real; "issued to a different number" is both true and what its owner needs to hear when
    // they hit it from the wrong account.
    const id = await makeCoupon({ code: 'FORPRIYA', phone_number: MINE, max_uses: 1 });
    await claim('FORPRIYA', 'res-1', MINE);
    expect(await usesOf(id)).toBe(1);
    expect(await claimFails('FORPRIYA', 'res-2', THEIRS)).toMatch(/COUPON_NOT_YOURS/);
  });

  it('still refuses its owner a second go at a one-time code', async () => {
    const user = await seedUser(f);
    await makeCoupon({ code: 'FORPRIYA', phone_number: MINE, max_uses: 1, per_account_uses: 1 });
    await claim('FORPRIYA', 'res-1', MINE, user);
    expect(await claimFails('FORPRIYA', 'res-2', MINE, user)).toMatch(/COUPON_EXHAUSTED|COUPON_ALREADY_USED/);
  });

  it('is given back with the seats, and can then be used again by its owner', async () => {
    const id = await makeCoupon({ code: 'FORPRIYA', phone_number: MINE, max_uses: 1 });
    await claim('FORPRIYA', 'res-1', MINE);
    expect(await usesOf(id)).toBe(1);

    expect(await f.val<boolean>(`select release_coupon('res-1')`)).toBe(true);
    expect(await usesOf(id)).toBe(0);

    // An abandoned checkout must not cost its owner the only use they had.
    await claim('FORPRIYA', 'res-2', MINE);
    expect(await usesOf(id)).toBe(1);
  });

  it('stays idempotent per reservation, without re-checking the phone', async () => {
    // A replayed checkout call returns the same answer and takes no second use. It must not
    // start failing on the replay either — the claim already happened and was allowed.
    const id = await makeCoupon({ code: 'FORPRIYA', phone_number: MINE });
    await claim('FORPRIYA', 'res-1', MINE);
    await claim('FORPRIYA', 'res-1', MINE);
    expect(await usesOf(id)).toBe(1);
  });
});

describe('the grants', () => {
  it('lets nobody but service_role run claim_coupon', async () => {
    // The function is security definer and writes the coupon ledger. A browser that could call
    // it directly could spend every code in the table.
    const sig = 'public.claim_coupon(text,text,uuid,text,text,text)';
    expect(await f.val<boolean>(`select has_function_privilege('anon', $1, 'execute')`, [sig])).toBe(false);
    expect(await f.val<boolean>(`select has_function_privilege('authenticated', $1, 'execute')`, [sig])).toBe(false);
    expect(await f.val<boolean>(`select has_function_privilege('service_role', $1, 'execute')`, [sig])).toBe(true);
  });

  it('leaves no PUBLIC grant behind after the drop and recreate', async () => {
    // A recreated function is born executable by PUBLIC. Losing the revoke is the one mistake
    // in this migration that would be completely silent.
    const acl = await f.val<string | null>(
      `select array_to_string(proacl, ' ') from pg_proc where proname = 'claim_coupon'`,
    );
    expect(acl ?? '').not.toMatch(/(^|\s)=X/);
  });
});

describe('the discount still reaches the cart', () => {
  it('returns the whole coupon row, so the caller can price the offer', async () => {
    await seedCategory(f, { capacity: 10 });
    await makeCoupon({ code: 'FORPRIYA', phone_number: MINE, discount_value: 25 });
    const row = await f.one<{ c: string }>(
      `select claim_coupon('FORPRIYA','res-1',null,'evt_test',null,$1) as c`, [MINE],
    );
    // The row is what the order route hands to quoteEventCart; without the percentage in it the
    // buyer would be charged full price after being told the code worked.
    expect(String(row?.c)).toMatch(/FORPRIYA/);
    expect(String(row?.c)).toMatch(/25/);
  });
});

describe('the deploy window', () => {
  // The riskiest thing in this migration. It DROPS the five-argument claim_coupon and creates a
  // six-argument one, while a live site is calling the old signature through PostgREST. If the
  // currently-deployed code cannot reach the new function, every checkout carrying ANY coupon
  // starts failing the moment the migration is applied — and it would be applied by hand,
  // minutes before anyone noticed.
  //
  // PostgREST invokes by NAMED arguments, so these mimic exactly what it emits.
  it('still answers the call the DEPLOYED code makes, with no p_phone', async () => {
    const id = await makeCoupon({ code: 'WELCOME10' });
    await f.val(
      `select claim_coupon(
         p_code => $1, p_reservation_id => $2, p_user_id => $3,
         p_event_id => $4, p_email => $5)`,
      ['WELCOME10', 'res-old', null, 'evt_test', 'buyer@example.com'],
    );
    expect(await usesOf(id)).toBe(1);
  });

  it('refuses a PERSONAL coupon to old code rather than handing it to anyone', async () => {
    // The one behaviour that genuinely differs during the window: old code sends no phone, so
    // p_phone defaults to null, and a bound coupon refuses null. It fails CLOSED — the coupon
    // simply does not work until the deploy lands, which is the right way round for a code that
    // is somebody's personal property. No personal coupon can exist before the migration that
    // creates the column, so nothing in circulation is affected.
    await makeCoupon({ code: 'FORPRIYA', phone_number: MINE });
    expect(await f.fails(
      `select claim_coupon(p_code => $1, p_reservation_id => $2, p_user_id => $3,
                           p_event_id => $4, p_email => $5)`,
      ['FORPRIYA', 'res-old', null, 'evt_test', null],
    )).toMatch(/COUPON_NOT_YOURS/);
  });

  it('answers a positional five-argument call too', async () => {
    // Belt and braces for any caller that is not PostgREST — the existing SQL tests call it
    // this way, and a stored procedure or a psql session would too.
    const id = await makeCoupon({ code: 'WELCOME10' });
    await f.val(`select claim_coupon($1,$2,$3,$4,$5)`, ['WELCOME10', 'res-old', null, 'evt_test', null]);
    expect(await usesOf(id)).toBe(1);
  });
});
