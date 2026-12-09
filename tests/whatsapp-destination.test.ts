// Which phone receives the passes.
//
// This decides where our Meta-approved template is sent. The two cases are asymmetric on
// purpose, and the asymmetry is the whole point: a public buyer can only ever be sent to their
// own VERIFIED number, while an agent sale is sent to a number somebody typed — because the
// attendee is standing at a desk and has no account here to hold a verified one.
//
// Getting this wrong does not fail loudly. It sends one person's tickets to another person's
// phone, which is why the rule is a pure function with tests rather than a ternary on the
// money path.

import { describe, expect, it } from 'vitest';
import { greetingFirstName, whatsappDestination } from '@/lib/whatsapp';

const BUYER = '9890122274';
const ATTENDEE = '9876543210';

describe('a public sale', () => {
  it('sends to the buyer\'s own verified number when they opt in', () => {
    expect(whatsappDestination({
      enabled: true, agentSale: false, optIn: true, profilePhone: BUYER,
    })).toBe(`91${BUYER}`);
  });

  it('sends nothing when they did not opt in', () => {
    expect(whatsappDestination({
      enabled: true, agentSale: false, optIn: false, profilePhone: BUYER,
    })).toBeNull();
  });

  it('IGNORES a number supplied in the request, even if one is there', () => {
    // The rule that matters for the public path. If a typed number could win here, anyone could
    // send our approved template to any number by posting a checkout request.
    expect(whatsappDestination({
      enabled: true, agentSale: false, optIn: true, profilePhone: BUYER, typedPhone: ATTENDEE,
    })).toBe(`91${BUYER}`);
  });

  it('sends nothing when the buyer has no usable number on file', () => {
    expect(whatsappDestination({
      enabled: true, agentSale: false, optIn: true, profilePhone: null,
    })).toBeNull();
    expect(whatsappDestination({
      enabled: true, agentSale: false, optIn: true, profilePhone: '020 2555 1234',
    })).toBeNull();
  });
});

describe('an agent sale', () => {
  it('sends to the attendee, not to the volunteer who paid', () => {
    // The volunteer's profile number is present and must lose. Sending there would WhatsApp a
    // stranger's passes to the person who sold them.
    expect(whatsappDestination({
      enabled: true, agentSale: true, optIn: false, typedPhone: ATTENDEE, profilePhone: BUYER,
    })).toBe(`91${ATTENDEE}`);
  });

  it('does not need an opt-in tick, because typing the number IS the opt-in', () => {
    expect(whatsappDestination({
      enabled: true, agentSale: true, optIn: false, typedPhone: ATTENDEE,
    })).toBe(`91${ATTENDEE}`);
  });

  it('skips WhatsApp on a typo rather than failing the sale', () => {
    // A busy desk will mistype. The passes still go by email; only the WhatsApp copy is lost.
    for (const typo of ['98765', '98765432100000', 'dunno', '', null, undefined]) {
      expect(whatsappDestination({
        enabled: true, agentSale: true, optIn: false, typedPhone: typo,
      }), String(typo)).toBeNull();
    }
  });

  it('never falls back to the volunteer when the attendee gave no number', () => {
    // The dangerous fallback. Blank must mean "no WhatsApp", never "send it to the agent".
    expect(whatsappDestination({
      enabled: true, agentSale: true, optIn: true, typedPhone: null, profilePhone: BUYER,
    })).toBeNull();
  });

  it('accepts the ways a number is really typed at a counter', () => {
    for (const written of ['98765 43210', '+91 98765 43210', '09876543210', '919876543210']) {
      expect(whatsappDestination({
        enabled: true, agentSale: true, optIn: false, typedPhone: written,
      }), written).toBe(`91${ATTENDEE}`);
    }
  });
});

describe('when WhatsApp is switched off entirely', () => {
  it('sends nothing, by either route', () => {
    expect(whatsappDestination({
      enabled: false, agentSale: false, optIn: true, profilePhone: BUYER,
    })).toBeNull();
    expect(whatsappDestination({
      enabled: false, agentSale: true, optIn: true, typedPhone: ATTENDEE,
    })).toBeNull();
  });
});


// And who the message greets.
//
// Same root cause as the destination: on an agent sale the order belongs to the VOLUNTEER who
// paid, so anything read off that account is theirs and not the attendee's. Here it produced
// "Hi Ravi" on a message going to Anjali — which is worse than no name at all, because it reads
// as somebody else's ticket.
describe('who the ticket message greets', () => {
  it('uses the attendee the agent typed in, not the volunteer who paid', () => {
    expect(greetingFirstName('Anjali Menon', 'Ravi Kumar')).toBe('Anjali');
  });

  it('falls back to the profile of whoever paid, on an ordinary sale', () => {
    // No attendee: a public buyer paying for themselves.
    expect(greetingFirstName(null, 'Ravi Kumar')).toBe('Ravi');
    expect(greetingFirstName(undefined, 'Ravi Kumar')).toBe('Ravi');
  });

  it('greets by FIRST name only', () => {
    expect(greetingFirstName('Anjali Priya Menon', null)).toBe('Anjali');
  });

  it('says "there" rather than guessing, when nobody is named', () => {
    // "Hi there" is fine. "Hi <wrong person>" is not, which is why there is no cleverer fallback.
    expect(greetingFirstName(null, null)).toBe('there');
    expect(greetingFirstName('', '')).toBe('there');
    expect(greetingFirstName('   ', null)).toBe('there');
  });

  it('copes with the spacing people actually type at a desk', () => {
    expect(greetingFirstName('  Anjali   Menon  ', null)).toBe('Anjali');
  });

  it('greets a NAMELESS agent sale as "there", never as the seller', () => {
    // The name is optional at the desk, so this is a real path. server.ts does not read the
    // payer's profile at all when the order carries an agent_email, so profileFullName arrives
    // null here and the greeting degrades to "there" instead of naming the wrong person.
    expect(greetingFirstName(null, null)).toBe('there');
  });

  it('still uses the payer profile for a PUBLIC sale with no name given', () => {
    // Same function, opposite case: here the payer IS the attendee, so their name is correct.
    expect(greetingFirstName('', 'Ravi Kumar')).toBe('Ravi');
  });
});
