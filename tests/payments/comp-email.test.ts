// The passes email for a pass that was GIVEN rather than sold.
//
// A comp costs nothing, so the email carried a "Total paid ₹0" line and a row of zeroes under
// it — a bill for nothing, handed to a guest of honour. It reads either as a mistake or as a
// hint that they were supposed to pay something, and it is the first thing in the email the eye
// lands on. The PDF already stopped printing its receipt page for the same reason; this is the
// other half.
//
// The line that keeps this honest is the LAST describe block: a purchase that reaches zero —
// a hundred-per-cent coupon — is still a purchase, with an order id and a gateway record, and
// "Total paid ₹0" is the true and useful thing to print on that one. The difference is the
// booking's source, never the amount.

import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The shape of a Resend payload, to the extent these tests read it. */
interface SentEmail {
  subject?: string;
  text?: string;
  html?: string;
  attachments?: { filename?: string; content?: string }[];
}

/** Every payload handed to Resend during a test. */
const sent: SentEmail[] = [];

vi.mock('resend', () => ({
  Resend: class {
    emails = {
      send: async (payload: SentEmail) => {
        sent.push(payload);
        return { data: { id: 'email_test' }, error: null };
      },
    };
  },
}));

process.env.RESEND_API_KEY = 'test-key';

const { freePassLabel, passLinesHtml, sendEventTicketEmail } = await import('@/lib/mail');

const PASSES = [
  { categoryName: 'ACCESS PASS', ticketNumber: 'AP-004', free: true },
  { categoryName: 'ACCESS PASS', ticketNumber: 'AP-005', free: true },
];

const BOOKING = '7f3c2a10-5b9e-4c1d-9a6e-2d8f0b1c4e77';
const EVENT = { title: 'Onam Night 2026', location: 'Balewadi' };

/** Send one and hand back what Resend was given. */
const send = async (opts: { adminGenerated: boolean; total?: number; passes?: unknown[] }) => {
  sent.length = 0;
  await sendEventTicketEmail(
    'guest@example.com',
    BOOKING,
    (opts.passes ?? PASSES) as never,
    opts.total ?? 0,
    'cGRm',
    EVENT,
    opts.adminGenerated,
  );
  expect(sent).toHaveLength(1);
  return sent[0];
};

beforeEach(() => { sent.length = 0; });

// ==========================================================================================
describe('a given pass', () => {
  it('states no total anywhere in the email', async () => {
    const mail = await send({ adminGenerated: true });
    expect(mail.html).not.toMatch(/Total paid/i);
    expect(mail.text).not.toMatch(/Total paid/i);
    // and not merely the words — the figure goes too
    expect(mail.html).not.toMatch(/₹0\b/);
    expect(mail.text).not.toMatch(/₹0\b/);
  });

  it('still carries everything the guest actually needs', async () => {
    // Removing the money must not quietly remove the email's purpose with it.
    const mail = await send({ adminGenerated: true });
    expect(mail.html).toContain('AP-004');
    expect(mail.html).toContain('AP-005');
    expect(mail.text).toContain('AP-004');
    expect(mail.html).toMatch(/calendar\.google\.com/);
    expect(mail.html).toMatch(/profile/);
    expect(mail.attachments?.[0]?.content).toBe('cGRm');
    expect(mail.subject).toMatch(/Onam Night 2026/);
  });

  it('calls the passes admin generated rather than complimentary', async () => {
    const mail = await send({ adminGenerated: true });
    expect(mail.html).toContain('admin generated');
    expect(mail.html).not.toMatch(/complimentary/i);
  });

  it('leaves no empty table or stray markup where the total used to be', async () => {
    const mail = await send({ adminGenerated: true });
    expect(mail.html).not.toMatch(/<td[^>]*>\s*<\/td>/);
    expect(mail.html).not.toMatch(/undefined|NaN|\[object/);
    // the text part must not end up with a double space where the sentence was removed
    expect(mail.text).not.toMatch(/ {2}/);
  });
});

describe('an ordinary sale is untouched', () => {
  it('still states the total, in both parts of the email', async () => {
    const mail = await send({
      adminGenerated: false,
      total: 2098,
      passes: [{ categoryName: 'REGULAR', ticketNumber: 'REGULAR-061' }],
    });
    expect(mail.html).toMatch(/Total paid/);
    expect(mail.html).toMatch(/₹2,098/);
    expect(mail.text).toMatch(/Total paid: ₹2,098/);
  });

  it('defaults to stating it when nothing is said either way', async () => {
    // buildAndSendTickets passes the flag only on the comp path, so an ordinary sale arrives
    // here with it undefined. Failing open is the right default: the worst case is a receipt
    // line on a booking that has one.
    sent.length = 0;
    await sendEventTicketEmail(
      'buyer@example.com', BOOKING,
      [{ categoryName: 'REGULAR', ticketNumber: 'REGULAR-061' }] as never,
      1049, 'cGRm', EVENT,
    );
    expect(sent[0].html).toMatch(/Total paid/);
    expect(sent[0].text).toMatch(/Total paid: ₹1,049/);
  });
});

describe('a purchase that reaches zero', () => {
  it('KEEPS its total, because it is a sale that happened to cost nothing', async () => {
    // A hundred-per-cent coupon. There is an order id and a gateway record behind this, and
    // "Total paid ₹0" is the honest line to print. Keyed on the source, never on the amount —
    // which is exactly the mistake this test exists to catch.
    const mail = await send({
      adminGenerated: false,
      total: 0,
      passes: [{ categoryName: 'REGULAR', ticketNumber: 'REGULAR-062', free: true, couponCode: 'FORPRIYA' }],
    });
    expect(mail.html).toMatch(/Total paid/);
    expect(mail.text).toMatch(/Total paid: ₹0/);
  });

  it('calls its free pass complimentary and names the code', async () => {
    const mail = await send({
      adminGenerated: false,
      total: 0,
      passes: [{ categoryName: 'REGULAR', ticketNumber: 'REGULAR-062', free: true, couponCode: 'FORPRIYA' }],
    });
    expect(mail.html).toContain('complimentary - FORPRIYA');
    expect(mail.html).not.toMatch(/admin generated/i);
  });
});

describe('the wording itself', () => {
  it('names an admin grant, a coupon gift and a plain free pass differently', () => {
    expect(freePassLabel(true)).toBe('admin generated');
    expect(freePassLabel(true, 'FORPRIYA')).toBe('admin generated');
    expect(freePassLabel(false, 'FORPRIYA')).toBe('complimentary - FORPRIYA');
    expect(freePassLabel(false)).toBe('complimentary');
    expect(freePassLabel(undefined)).toBe('complimentary');
  });

  it('escapes a code, so a coupon name can never inject markup into the email', () => {
    const html = passLinesHtml(
      [{ categoryName: 'REGULAR', ticketNumber: 'REGULAR-062', free: true, couponCode: '<b>x</b>' }] as never,
      false,
    );
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('&lt;');
  });

  it('says nothing at all on a pass that was paid for', () => {
    // An ordinary single pass gets its category and no second line — its number is listed under
    // "Pass identifiers" further down. What matters here is that marking the BOOKING as a grant
    // cannot put "admin generated" against a pass that was not free.
    const html = passLinesHtml([{ categoryName: 'VIP', ticketNumber: 'VIP011' }] as never, true);
    expect(html).not.toMatch(/admin generated|complimentary/i);
    expect(html).toContain('VIP');
  });

  it('still says what a GROUP pass admits, grant or not', () => {
    // The group line wins over the free mark on purpose: "one scan admits all 8" is the thing
    // a holder has to know at the gate, and a comp can be a group pass too.
    const html = passLinesHtml(
      [{ categoryName: 'REGULAR', ticketNumber: 'REGULAR-001', groupSize: 8, free: true }] as never,
      true,
    );
    expect(html).toMatch(/admits all 8/);
  });
});
