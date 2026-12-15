// Validating a complimentary-pass grant.
//
// A comp takes real seats out of a real category, so getting this wrong is not a cosmetic bug:
// it either hands out stock that was sold, or refuses a VIP at the one moment it matters. The
// database enforces the same rules when the seats are reserved; this exists so an admin gets a
// sentence rather than a raised Postgres exception.

import { describe, expect, it } from 'vitest';
import { ACCESS_PASS, GHOST_EMAIL_DOMAIN, MAX_COMP_PASSES, checkCompDeletable, checkCompRequest, compAdmits, compDeliveryMessage, compIdentityOf, compPhone, compReservationId, isAccessPass, isComp, isCompReservation, phoneGhostEmail, publiclyListed, type CompCategory } from '@/lib/payments/comp';
import { normalizeWhatsAppNumber } from '@/lib/whatsapp';
import { PaymentInputError, type Allocation, type PaymentOrder } from '@/lib/payments/types';
import { buildIssuedTickets } from '@/lib/payments/fulfil';
import { passPriceLookup } from '@/lib/payments/pricing';

const CATS: CompCategory[] = [
  { id: 'gen', name: 'GENERAL', prefix: 'GEN-', price: 500, capacity: 100, active: true },
  { id: 'vip', name: 'VIP', prefix: 'VIP-', price: 2000, capacity: 20, active: true },
  { id: 'grp', name: 'FRIENDS GROUP', prefix: 'GRP-', price: 2000, capacity: 1000, active: true },
  { id: 'paused', name: 'BALCONY', prefix: 'BAL-', price: 800, capacity: 50, active: false },
  { id: 'ap', name: 'ACCESS PASS', prefix: 'AP-', price: 0, capacity: 100, active: true, comp_only: true },
];

const ask = (over: Record<string, unknown> = {}) =>
  checkCompRequest({ guestName: 'Job Kurian', guestEmail: 'guest@example.com', reason: 'VIP', items: { gen: 2 }, ...over }, CATS);

const refusal = (over: Record<string, unknown>) => {
  try {
    ask(over);
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected this to be refused');
};

describe('who the passes are for', () => {
  it('accepts a complete request', () => {
    const clean = ask();
    expect(clean.guestName).toBe('Job Kurian');
    expect(clean.guestEmail).toBe('guest@example.com');
    expect(clean.reason).toBe('VIP');
    expect(clean.passes).toBe(2);
  });

  it('insists on a name', () => {
    expect(refusal({ guestName: '   ' }).message).toMatch(/name/i);
  });

  it('insists on an email that could actually receive the passes', () => {
    // There is no other delivery route for a comp: no account, no payment receipt. A typo here
    // is a guest who arrives with nothing.
    for (const bad of ['', 'nope', 'a@b', 'a b@c.com', '@example.com']) {
      expect(refusal({ guestEmail: bad }).message).toMatch(/email/i);
    }
  });

  it('lower-cases the email so the same guest is one guest', () => {
    expect(ask({ guestEmail: '  Guest@Example.COM ' }).guestEmail).toBe('guest@example.com');
  });

  it('files an unrecognised reason under OTHER rather than refusing the grant', () => {
    expect(ask({ reason: 'BECAUSE' }).reason).toBe('OTHER');
    expect(ask({ reason: undefined }).reason).toBe('OTHER');
    expect(ask({ reason: 'sponsor' }).reason).toBe('SPONSOR');
  });

  it('keeps a note, trimmed and capped', () => {
    expect(ask({ note: '  Chief guest  ' }).note).toBe('Chief guest');
    expect(ask({ note: null }).note).toBeNull();
    expect(ask({ note: 'x'.repeat(500) }).note).toHaveLength(200);
  });
});

describe('the phone number', () => {
  it('keeps a real Indian mobile, however it was typed', () => {
    expect(compPhone('8669865623')).toBe('8669865623');
    expect(compPhone('+91 86698 65623')).toBe('8669865623');
    expect(compPhone('91-8669865623')).toBe('8669865623');
  });

  it('is null for anything we would not try to message', () => {
    expect(compPhone('')).toBeNull();
    expect(compPhone(null)).toBeNull();
    expect(compPhone('1234567890')).toBeNull();   // does not start 6-9
    expect(compPhone('86698656')).toBeNull();     // too short
    expect(compPhone('866986562312')).toBeNull(); // too long, no 91 prefix
  });

  it('is optional', () => {
    expect(ask({ guestPhone: undefined }).guestPhone).toBeNull();
  });

  // The handover the comp route depends on. compPhone yields a BARE ten-digit number and the
  // WhatsApp API wants a country code, so the route runs the one through the other. If either
  // side ever changes shape, a VIP's passes stop going out and nothing else fails.
  it('survives the handover to WhatsApp', () => {
    expect(normalizeWhatsAppNumber(compPhone('8669865623'))).toBe('918669865623');
    expect(normalizeWhatsAppNumber(compPhone('+91 86698 65623'))).toBe('918669865623');
    expect(normalizeWhatsAppNumber(compPhone('91-8669865623'))).toBe('918669865623');
  });

  it('cannot turn a rejected number into a destination', () => {
    for (const bad of ['', '1234567890', '86698656', 'not a phone']) {
      expect(normalizeWhatsAppNumber(compPhone(bad))).toBeNull();
    }
  });
});

describe('what the admin is told after issuing', () => {
  const base = { passes: 2, email: 'vip@example.com', emailStatus: 'SENT', whatsappStatus: 'SKIPPED' };

  it('names both deliveries when both worked', () => {
    const said = compDeliveryMessage({ ...base, whatsappStatus: 'SENT' });
    expect(said.text).toContain('emailed to vip@example.com');
    expect(said.text).toContain('sent on WhatsApp');
    expect(said.tone).toBe('success');
  });

  it('does not mention WhatsApp when no number was given', () => {
    const said = compDeliveryMessage(base);
    expect(said.text).not.toMatch(/whatsapp/i);
    expect(said.tone).toBe('success');
  });

  it('says WhatsApp failed without calling the whole grant a failure', () => {
    const said = compDeliveryMessage({ ...base, whatsappStatus: 'FAILED' });
    expect(said.text).toContain('emailed to vip@example.com');
    expect(said.text).toMatch(/WhatsApp did not go through/);
    expect(said.tone).toBe('info');
  });

  // The one wording this must never produce: a cheerful "passes issued" over a guest who got
  // nothing. The email is the delivery that matters, so it is reported before anything else.
  it('leads with the email when the email failed, whatever WhatsApp did', () => {
    for (const whatsappStatus of ['SENT', 'FAILED', 'SKIPPED']) {
      const said = compDeliveryMessage({ ...base, emailStatus: 'FAILED', whatsappStatus });
      expect(said.text).toContain('the email did not send');
      expect(said.tone).toBe('info');
    }
  });

  it('counts one pass as a pass', () => {
    expect(compDeliveryMessage({ ...base, passes: 1 }).text).toMatch(/^1 pass /);
    expect(compDeliveryMessage({ ...base, passes: 2 }).text).toMatch(/^2 passes /);
  });
});

describe('which passes', () => {
  it('prices every comp at zero whatever the category costs', () => {
    // This is what the PDF receipt prints. A comp showing Rs.2000 paid would be a receipt for
    // money nobody handed over.
    const clean = ask({ items: { gen: 1, vip: 1 } });
    expect(clean.lines.every((l) => l.unitPrice === 0)).toBe(true);
  });

  it('still records what the seats were worth', () => {
    // So the guest list has a cost. 2 x 500 + 1 x 2000.
    expect(ask({ items: { gen: 2, vip: 1 } }).faceValue).toBe(3000);
  });

  it('carries the prefix and number width the paying flow uses', () => {
    // Same numbering as a sale, because the seats come from the same reservation: capacity 100
    // means three digits, so a comp reads GEN-001 exactly like a sold pass.
    const line = ask({ items: { gen: 1 } }).lines[0];
    expect(line.prefix).toBe('GEN-');
    expect(line.numberWidth).toBe(3);
  });

  it('counts a grant across categories as one head per pass', () => {
    const clean = ask({ items: { gen: 3, vip: 1 } });
    expect(clean.passes).toBe(4);
    expect(compAdmits(clean.lines)).toBe(4);
  });

  it('ignores a category set to zero', () => {
    expect(ask({ items: { gen: 2, vip: 0 } }).lines).toHaveLength(1);
  });

  it('needs at least one pass', () => {
    expect(refusal({ items: {} }).message).toMatch(/at least one/i);
    expect(refusal({ items: { gen: 0 } }).message).toMatch(/at least one/i);
    expect(refusal({ items: undefined }).message).toMatch(/at least one/i);
    expect(refusal({ items: [] }).message).toMatch(/at least one/i);
  });

  it('refuses a quantity that is not a whole positive number', () => {
    for (const bad of [-1, 1.5, NaN, 'two']) {
      expect(refusal({ items: { gen: bad } }).message).toMatch(/invalid/i);
    }
  });

  it('refuses a category that is not this event', () => {
    expect(refusal({ items: { nope: 1 } }).message).toMatch(/no longer exists/i);
  });

  it('explains a paused category instead of letting it read as sold out', () => {
    // reserve_order_inventory raises SOLD_OUT for an inactive category, which would send an
    // admin hunting for seats that are sitting right there.
    const e = refusal({ items: { paused: 1 } });
    expect(e.message).toMatch(/paused/i);
    expect(e.message).toMatch(/BALCONY/);
  });

  it('caps one grant so a mistyped quantity cannot empty the house', () => {
    expect(ask({ items: { gen: MAX_COMP_PASSES } }).passes).toBe(MAX_COMP_PASSES);
    expect(refusal({ items: { gen: MAX_COMP_PASSES + 1 } }).message).toMatch(/at most/i);
    expect(refusal({ items: { gen: 30, vip: 21 } }).message).toMatch(/at most/i);
  });

  it('raises errors the API knows how to turn into a status code', () => {
    expect(refusal({ guestName: '' })).toBeInstanceOf(PaymentInputError);
  });
});

describe('compReservationId', () => {
  it('marks a comp hold so it is obvious in the reservations table', () => {
    expect(compReservationId('abc')).toBe('comp_abc');
  });
});


describe('the access pass', () => {
  it('is a free, general-entry category', () => {
    expect(ACCESS_PASS.name).toBe('ACCESS PASS');
    expect(ACCESS_PASS.price).toBe(0);
    expect(ACCESS_PASS.prefix).toBe('AP-');
  });

  it('is recognised by the flag and the name together', () => {
    expect(isAccessPass({ name: 'ACCESS PASS', comp_only: true })).toBe(true);
    expect(isAccessPass({ name: '  access pass  ', comp_only: true })).toBe(true);
  });

  it('is not recognised from the name alone', () => {
    // Otherwise a category an admin happened to call "Access Pass" would quietly become free
    // and disappear from the public list.
    expect(isAccessPass({ name: 'ACCESS PASS', comp_only: false })).toBe(false);
    expect(isAccessPass({ name: 'ACCESS PASS' })).toBe(false);
    expect(isAccessPass({ name: 'VIP', comp_only: true })).toBe(false);
    expect(isAccessPass(null)).toBe(false);
  });

  it('can be issued as a comp like any other category', () => {
    const clean = checkCompRequest(
      { guestName: 'Chief Guest', guestEmail: 'vip@example.com', reason: 'VIP', items: { ap: 2 } },
      CATS,
    );
    expect(clean.passes).toBe(2);
    expect(clean.lines[0].prefix).toBe('AP-');
    // Zero face value: nothing was given away in money terms, only a seat.
    expect(clean.faceValue).toBe(0);
  });
});

describe('publiclyListed', () => {
  it('keeps everything a buyer is allowed to see', () => {
    expect(publiclyListed({ comp_only: false })).toBe(true);
    expect(publiclyListed({})).toBe(true);           // older rows have no column
    expect(publiclyListed({ comp_only: null })).toBe(true);
  });

  it('hides a comp-only category completely', () => {
    // Not "coming soon" — it is never coming. A free category on the public page is free
    // tickets for anyone who finds it.
    expect(publiclyListed({ comp_only: true })).toBe(false);
  });

  it('keeps the access pass off the booking page', () => {
    expect(CATS.filter(publiclyListed).map((c) => c.id)).not.toContain('ap');
    expect(CATS.filter(publiclyListed)).toHaveLength(CATS.length - 1);
  });
});


describe('isComp', () => {
  // Two things read this now: deleting a grant, and whether the PDF prints a receipt page.
  it('is true only for a booking marked COMP', () => {
    expect(isComp('COMP')).toBe(true);
    expect(isComp('comp')).toBe(true);
    expect(isComp(' COMP')).toBe(false); // the column is checked against exactly these two words
  });

  it('fails closed on anything it cannot read', () => {
    // A sale read as a comp loses its receipt and becomes deletable. A comp read as a sale
    // prints one page too many. Only one of those is worth risking.
    for (const source of [undefined, null, '', 'SALE', 'Sale', 'anything']) {
      expect(isComp(source)).toBe(false);
    }
  });
});

describe('checkCompDeletable', () => {
  const pass = (over: Record<string, unknown> = {}) => ({ categoryId: 'cat1', ticketNumber: 'AP-001', status: 'ISSUED', ...over });

  it('sorts the passes into what has to be done to each', () => {
    const plan = checkCompDeletable({
      source: 'COMP',
      tickets_data: [
        pass({ ticketNumber: 'AP-001' }),
        pass({ ticketNumber: 'AP-002', status: 'CHECKED_IN' }),
        pass({ ticketNumber: 'AP-003', status: 'REFUNDED' }),
      ],
    });
    expect(plan.live).toBe(2);
    expect(plan.alreadyVoided).toBe(1);
    expect(plan.admitted).toBe(1);
    expect(plan.freeable.map((f) => f.number)).toEqual([1, 2]);
  });

  it('counts a scanned-in pass as live, because its seat is still taken', () => {
    const plan = checkCompDeletable({ source: 'COMP', tickets_data: [pass({ status: 'CHECKED_IN' })] });
    expect(plan.live).toBe(1);
    expect(plan.freeable).toHaveLength(1);
  });

  it('reads the number off the pass however it is written', () => {
    const plan = checkCompDeletable({
      source: 'COMP',
      tickets_data: [pass({ ticketNumber: 'AP-007' }), pass({ ticketNumber: 'EB-GEN-120' }), pass({ ticketNumber: '9' })],
    });
    expect(plan.freeable.map((f) => f.number)).toEqual([7, 120, 9]);
  });

  it('sets aside a pass whose seat cannot be returned without guessing', () => {
    const plan = checkCompDeletable({
      source: 'COMP',
      tickets_data: [
        pass({ categoryId: undefined }),               // nothing says which category to credit
        pass({ ticketNumber: 'COMPLIMENTARY' }),        // no number anywhere in it
        pass({ ticketNumber: 'AP-004' }),
      ],
    });
    expect(plan.unfreeable).toEqual(['AP-001', 'COMPLIMENTARY']);
    expect(plan.freeable).toHaveLength(1);
    // Still counted as live: they were real passes and they are being killed.
    expect(plan.live).toBe(3);
  });

  it('refuses a paid booking', () => {
    expect(() => checkCompDeletable({ source: 'SALE', tickets_data: [pass()] })).toThrow(/void button/i);
  });

  it('treats an unreadable source as a sale', () => {
    // Fail closed. An older deployment without the column reports undefined, and reading that
    // as a comp would make every paid booking deletable exactly where the code is behind.
    for (const source of [undefined, null, '', 'Sale', 'anything']) {
      expect(() => checkCompDeletable({ source, tickets_data: [pass()] })).toThrow(/paid booking/i);
    }
  });

  it('refuses a booking that is not there', () => {
    expect(() => checkCompDeletable(null)).toThrow(/no longer exists/i);
    expect(() => checkCompDeletable(undefined)).toThrow(/no longer exists/i);
  });

  it('has nothing to do for a grant with no passes', () => {
    const plan = checkCompDeletable({ source: 'COMP', tickets_data: [] });
    expect(plan).toMatchObject({ live: 0, alreadyVoided: 0, admitted: 0, freeable: [], unfreeable: [] });
    expect(checkCompDeletable({ source: 'COMP', tickets_data: null }).live).toBe(0);
  });

  it('raises errors the API knows how to turn into a status code', () => {
    try {
      checkCompDeletable({ source: 'SALE' });
    } catch (e) {
      expect(e).toBeInstanceOf(PaymentInputError);
      expect((e as PaymentInputError).status).toBe(409);
    }
  });
});


describe('isCompReservation', () => {
  it('recognises a hold the comp screen created', () => {
    expect(isCompReservation(compReservationId('abc'))).toBe(true);
    expect(isCompReservation('comp_2edf3271-a5bc-4d31-ae7e-27219948304c')).toBe(true);
  });

  it('does not recognise a paid checkout, a legacy backfill or nothing at all', () => {
    // This is what stops a stale delete freeing a seat somebody has since paid for: a sale
    // reserves under a bare UUID, and the backfill under `legacy-`.
    expect(isCompReservation('acf649bb-39db-40e3-bbf3-b5298dfc7432')).toBe(false);
    expect(isCompReservation('legacy-0ab8e020')).toBe(false);
    expect(isCompReservation('')).toBe(false);
    expect(isCompReservation(null)).toBe(false);
    expect(isCompReservation(undefined)).toBe(false);
  });

  it('is not fooled by a reservation that merely mentions comp', () => {
    expect(isCompReservation('not_comp_abc')).toBe(false);
    expect(isCompReservation('COMP_abc')).toBe(false);
  });
});

/**
 * Who an account is allowed to claim to be.
 *
 * This is the security boundary of the whole comp-claiming feature. Attaching a booking to an
 * account hands over a real, scannable pass, so the only thing it may read is the credential
 * the person actually signed in with — never a field they can type into their own profile.
 */
describe('proving who a signed-in account belongs to', () => {
  it('reads the phone out of a phone account credential', () => {
    expect(compIdentityOf('8669865623@punerimallus.com')).toEqual({ phone: '8669865623', email: null });
  });

  it('is case and whitespace insensitive, as a credential may be stored either way', () => {
    expect(compIdentityOf('  8669865623@PUNERIMALLUS.COM ').phone).toBe('8669865623');
  });

  it('treats an ordinary address as an email and never as a phone', () => {
    expect(compIdentityOf('vip@gmail.com')).toEqual({ phone: null, email: 'vip@gmail.com' });
  });

  // Our own staff addresses live on this domain. Reading "admin" as a phone number, or letting
  // a colleague's credential match a grant, is exactly the confusion the mobile shape prevents.
  it('does not mistake a staff address on our own domain for a phone account', () => {
    expect(compIdentityOf('admin@punerimallus.com').phone).toBeNull();
    expect(compIdentityOf('hello@punerimallus.com').phone).toBeNull();
    expect(compIdentityOf('admin@punerimallus.com').email).toBe('admin@punerimallus.com');
  });

  it('refuses anything that is not a real mobile in the local part', () => {
    // Landline-shaped, too short, too long, and a leading digit no Indian mobile starts with.
    for (const bad of ['1234567890@punerimallus.com', '866986562@punerimallus.com', '86698656231@punerimallus.com']) {
      expect(compIdentityOf(bad).phone).toBeNull();
    }
  });

  // The attack this exists to stop: a lookalike domain, or our domain tacked onto the end of
  // something else, must not be read as proof of a number.
  it('cannot be fooled by a lookalike or a suffix', () => {
    for (const bad of [
      '8669865623@punerimallus.com.evil.com',
      '8669865623@notpunerimallus.com',
      'x8669865623@punerimallus.com',
      '8669865623@punerimallusXcom',
    ]) {
      expect(compIdentityOf(bad).phone).toBeNull();
    }
  });

  it('proves nothing when there is no credential', () => {
    expect(compIdentityOf(null)).toEqual({ phone: null, email: null });
    expect(compIdentityOf('')).toEqual({ phone: null, email: null });
    expect(compIdentityOf('   ')).toEqual({ phone: null, email: null });
  });

  // One identity, never two. A claim matches on the phone OR the address, and an account that
  // appeared to prove both could claim grants belonging to two different people.
  it('never proves both at once', () => {
    for (const e of ['8669865623@punerimallus.com', 'vip@gmail.com', 'admin@punerimallus.com', '']) {
      const id = compIdentityOf(e);
      expect(id.phone && id.email).toBeFalsy();
    }
  });
});

describe('the address a phone account has', () => {
  it('builds the credential from a number however it was typed', () => {
    expect(phoneGhostEmail('8669865623')).toBe('8669865623@punerimallus.com');
    expect(phoneGhostEmail('+91 86698 65623')).toBe('8669865623@punerimallus.com');
    expect(phoneGhostEmail('91-8669865623')).toBe('8669865623@punerimallus.com');
  });

  it('is null for a number we would not message either', () => {
    for (const bad of ['', null, '1234567890', '86698656']) {
      expect(phoneGhostEmail(bad)).toBeNull();
    }
  });

  // Keeps the hand-written regex in compIdentityOf in step with GHOST_EMAIL_DOMAIN. If either
  // side drifts, every phone guest silently stops being able to claim their passes.
  it('round-trips through the identity check', () => {
    const built = phoneGhostEmail('8669865623');
    expect(built).toContain(`@${GHOST_EMAIL_DOMAIN}`);
    expect(compIdentityOf(built).phone).toBe('8669865623');
  });

  // The pair the comp route relies on: what is STORED on the grant and what is PROVEN at login
  // have to be the same string, or nothing ever matches.
  it('agrees with what the grant stores', () => {
    const typed = '+91 86698 65623';
    expect(compIdentityOf(phoneGhostEmail(typed)).phone).toBe(compPhone(typed));
  });
});

/**
 * A given pass has to SAY it was given.
 *
 * Costing nothing and being marked free are different things, and the app keys off the mark,
 * not the price. A comp carried `unitPrice: 0` but no flag, and was therefore read as a
 * purchase everywhere the flag is what gets checked — which is everywhere that matters.
 */
describe('a complimentary pass is marked as one', () => {
  const comp = (qty = 2) => ask({ items: { vip: qty } });

  it('marks the cart line free, not merely free of charge', () => {
    const line = comp().lines[0];
    expect(line.unitPrice).toBe(0);
    expect(line.free).toBe(true);
  });

  it('carries the mark onto every issued pass', () => {
    const { lines } = comp(3);
    const allocated: Allocation[] = [{ categoryId: 'vip', qty: 3, numbers: [1, 2, 3], endSold: 3 }];
    const tickets = buildIssuedTickets({ cart: lines, allocated_tickets: allocated } as unknown as PaymentOrder, allocated);

    expect(tickets).toHaveLength(3);
    for (const t of tickets) expect(t.free).toBe(true);
  });

  // The green chip on the PDF reads "COMPLIMENTARY - <code>" when a coupon gave the pass. A
  // comp has no coupon, so it must read plain COMPLIMENTARY rather than trailing an "undefined".
  it('names no coupon, because no coupon gave it', () => {
    const { lines } = comp(1);
    const allocated: Allocation[] = [{ categoryId: 'vip', qty: 1, numbers: [1], endSold: 1 }];
    const [t] = buildIssuedTickets({ cart: lines, allocated_tickets: allocated } as unknown as PaymentOrder, allocated);
    expect(t.couponCode).toBeUndefined();
  });

  // Was: the PDF is rebuilt from the booking, which has no cart, so the category price was
  // looked up again and a guest's free pass printed at ₹2,000.
  it('prices at zero even when the category price is looked up again', () => {
    const { lines } = comp(1);
    const allocated: Allocation[] = [{ categoryId: 'vip', qty: 1, numbers: [1], endSold: 1 }];
    const [t] = buildIssuedTickets({ cart: lines, allocated_tickets: allocated } as unknown as PaymentOrder, allocated);

    // No cart at all, exactly as resendBooking rebuilds it, with the event's own prices behind.
    const price = passPriceLookup(null, [{ id: 'vip', name: 'VIP', price: 2000 }]);
    expect(price(t)).toBe(0);
  });

  // Was: comps claimed into a guest's account ate their seven-pass purchase allowance, a
  // refusal the database would never have made — comp seats are held against no account.
  it('does not count against what the guest may still buy', () => {
    const { lines } = comp(5);
    const allocated: Allocation[] = [{ categoryId: 'vip', qty: 5, numbers: [1, 2, 3, 4, 5], endSold: 5 }];
    const tickets = buildIssuedTickets({ cart: lines, allocated_tickets: allocated } as unknown as PaymentOrder, allocated);

    // The predicate the order route counts with.
    const previouslyBought = tickets.filter((t) => t.free !== true && t.group !== true).length;
    expect(previouslyBought).toBe(0);
  });

  it('still takes real seats, which is the part that must not change', () => {
    const c = comp(5);
    expect(c.passes).toBe(5);
    expect(compAdmits(c.lines)).toBe(5);
    // Face value is what the seats WOULD have sold for, and is unaffected by the free mark.
    expect(c.faceValue).toBe(5 * 2000);
  });
});
