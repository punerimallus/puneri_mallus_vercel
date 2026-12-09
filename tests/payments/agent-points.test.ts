// An agent sale must earn nobody loyalty points.
//
// The order is in the VOLUNTEER's name, because they are the one who paid. Everything downstream
// that asks "who bought this" therefore gets their answer — and loyalty points are the one place
// where that answer quietly turns into money. A volunteer selling fifty passes would otherwise
// accrue fifty purchases' worth of points for tickets they never owned, which is a commission we
// decided agents do not get; and a volunteer who is a lifetime member would accrue at the HIGHER
// member rate, because is_member_at_order records the payer's status.

import { describe, expect, it } from 'vitest';
import { earnedPoints } from '@/lib/payments/fulfil';
import type { PaymentOrder } from '@/lib/payments/types';

const order = (over: Partial<PaymentOrder> = {}) => ({
  razorpay_order_id: 'order_1',
  payment_type: 'EVENT_TICKET',
  status: 'FULFILLED',
  is_member_at_order: false,
  event_snapshot: { memberPoints: 100, nonMemberPoints: 40 },
  ...over,
}) as unknown as PaymentOrder;

describe('loyalty points on an agent sale', () => {
  it('awards the ordinary buyer their points, as before', () => {
    expect(earnedPoints(order())).toBe(40);
    expect(earnedPoints(order({ is_member_at_order: true }))).toBe(100);
  });

  it('awards NOTHING when a volunteer agent sold it', () => {
    expect(earnedPoints(order({ agent_email: 'ravi@x.com' }))).toBe(0);
  });

  it('awards nothing even when the volunteer is a lifetime member', () => {
    // The worst version: without the check this would credit at the member rate, for a pass
    // the volunteer does not own.
    expect(earnedPoints(order({ agent_email: 'ravi@x.com', is_member_at_order: true }))).toBe(0);
  });

  it('reverses nothing on a refund either, because it is the same function', () => {
    // fulfil.ts awards and claws back through this one call, so the two cannot disagree about
    // what an agent sale was worth. If they could, a refunded agent sale would deduct points
    // that were never granted and drive a volunteer's balance negative.
    const sale = order({ agent_email: 'ravi@x.com' });
    expect(earnedPoints(sale)).toBe(0);
    expect(earnedPoints(sale)).toBe(earnedPoints(sale));
  });

  it('treats a blank agent_email as an ordinary sale, not an agent one', () => {
    // Columns default to null on every existing order, and an empty string is not an agent.
    expect(earnedPoints(order({ agent_email: null }))).toBe(40);
    expect(earnedPoints(order({ agent_email: '' }))).toBe(40);
    expect(earnedPoints(order({ agent_email: undefined }))).toBe(40);
  });
});
