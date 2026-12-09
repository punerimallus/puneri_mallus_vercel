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
import { whatsappDestination } from '@/lib/whatsapp';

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
